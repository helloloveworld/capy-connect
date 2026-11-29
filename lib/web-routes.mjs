// 桌面端设置卡的数据接口：状态读取 + 动作执行
import { loadConfig, saveConfig, isConfigured } from './config.mjs'
import { ensureServices, stopAll, connEnabled, setConn } from './supervisor.mjs'
import { probeGateway, daemonPid } from './services/status.mjs'
import { startPairing, pollPairing } from './pair.mjs'

const BASE = '/plugins/capy-connect'

/** 配对状态（进程内单例） */
export const pairingState = { state: 'idle', userCode: '', url: '', message: '' }

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function loopback(req) {
  const a = req.socket?.remoteAddress || ''
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}

export function registerWebRoutes(ctx) {
  const add = (path, handler) => {
    try {
      // 与 dsh-purge-community 一致：不带 auth 字段，用 effect 包 register
      ctx.effect(() =>
        ctx.webServer.register({
          kind: 'exact',
          path,
          handler: async (req, res) => {
            if (!loopback(req)) return send(res, 403, { error: 'loopback only' })
            try {
              await handler(req, res)
            } catch (e) {
              send(res, 500, { error: String(e?.message || e).slice(0, 200) })
            }
          },
        }),
      )
    } catch (e) {
      console.warn(`[capy-connect] route ${path} register failed:`, e?.message || e)
    }
  }

  // 状态
  add(BASE + '/status', async (_req, res) => {
    const cfg = loadConfig()
    let gwOk = false
    try {
      gwOk = await probeGateway()
    } catch {}
    let models = cfg.models
    if (!Array.isArray(models) || models.length === 0) models = ['particle/particle-1']
    send(res, 200, {
      connEnabled: connEnabled(),
      gatewayOk: gwOk,
      deviceOnline: !!daemonPid(),
      configured: isConfigured(),
      apiKeySet: !!(cfg.apiKey && String(cfg.apiKey).trim()),
      projectId: cfg.projectId || '',
      workspaceRoot: cfg.workspaceRoot || '',
      port: cfg.port || 3000,
      modelCount: models.length,
      pairing: { ...pairingState },
    })
  })

  // 开关连接
  add(BASE + '/toggle', async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' })
    const body = await readJson(req)
    if (body === null) return send(res, 400, { error: 'bad json' })
    const next = typeof body.enabled === 'boolean' ? body.enabled : !connEnabled()
    setConn(next)
    if (next) await ensureServices().catch(() => {})
    else await stopAll().catch(() => {})
    await new Promise((r) => setTimeout(r, 1200))
    send(res, 200, { ok: true, connEnabled: connEnabled() })
  })

  // 检测修复
  add(BASE + '/heal', async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' })
    await ensureServices().catch(() => {})
    await new Promise((r) => setTimeout(r, 1800))
    let gwOk = false
    try {
      gwOk = await probeGateway()
    } catch {}
    const dev = !!daemonPid()
    send(res, 200, {
      ok: true,
      gatewayOk: gwOk,
      deviceOnline: dev,
      message: `网关${gwOk ? '正常' : '异常'}，设备${dev ? '在线' : '离线'}`,
    })
  })

  // 配对
  add(BASE + '/pair', async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' })
    if (pairingState.state === 'waiting') {
      return send(res, 200, { ok: true, message: `请先完成授权：${pairingState.userCode}`, pairing: { ...pairingState } })
    }
    pairingState.state = 'waiting'
    pairingState.message = ''
    const p = await startPairing({ hostname: 'dsh-device' })
    pairingState.userCode = p.userCode
    pairingState.url = p.verificationUrl
    pollPairing(p.deviceCode)
      .then(async (r) => {
        if (r.ok) {
          pairingState.state = 'done'
          pairingState.message = '配对成功'
          saveConfig({ deviceId: r.deviceId })
          await ensureServices().catch(() => {})
        } else {
          pairingState.state = 'failed'
          pairingState.message = r.message || '配对失败'
        }
      })
      .catch((e) => {
        pairingState.state = 'failed'
        pairingState.message = String(e?.message || e)
      })
    send(res, 200, {
      ok: true,
      message: `打开 ${p.verificationUrl} 授权（验证码 ${p.userCode}）`,
      pairing: { ...pairingState },
    })
  })

  // 配置
  add(BASE + '/config', async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' })
    const body = await readJson(req)
    if (body === null) return send(res, 400, { error: 'bad json' })
    const patch = {}
    for (const k of ['apiKey', 'projectId', 'workspaceRoot']) {
      if (typeof body[k] === 'string' && body[k].trim()) patch[k] = body[k].trim()
    }
    if (Object.keys(patch).length === 0) return send(res, 400, { error: '没有要保存的字段' })
    saveConfig(patch)

    // 工作区路径是进程启动时读入的，改了要重启服务才生效
    let restarted = false
    if (patch.workspaceRoot !== undefined) {
      try {
        await stopAll()
        await new Promise((r) => setTimeout(r, 800))
        await ensureServices()
        await new Promise((r) => setTimeout(r, 1500))
        restarted = true
      } catch {}
    }

    send(res, 200, { ok: true, saved: Object.keys(patch), restarted })
  })
}
