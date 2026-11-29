// Capy 连接插件：把 Capy 模型接进 DSH（工具由 DSH 执行，效果同 workbuddy）
// 组件：gateway（OpenAI 兼容转换 + 工具代理）、tunnel daemon（设备隧道）、面板（状态/配对/开关）
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, saveConfig, isConfigured, loadDeviceCred, DATA_DIR } from './config.mjs'
import { ensureServices, stopAll, connEnabled, setConn } from './supervisor.mjs'
import { probeGateway, gatewayPid, daemonPid } from './services/status.mjs'
import { startPairing, pollPairing } from './pair.mjs'
import { registerCapyTools } from './capy-tools.mjs'
import { registerThreadsPanel } from './threads-panel.mjs'
import { registerWebRoutes } from './web-routes.mjs'

export const name = 'capy-connect'

const pairing = { state: 'idle', userCode: '', url: '', message: '' }

export function apply(ctx) {
  // provider 的 apiKeyEnv 从环境变量取，这里注入本地网关的 proxyKey
  try {
    const cfg = loadConfig()
    if (cfg.proxyKey && !process.env.CAPY_THREAD_API_KEY) {
      process.env.CAPY_THREAD_API_KEY = cfg.proxyKey
    }
  } catch {}

  // 引擎启动时确保服务在跑（尊重连接总开关）
  // 只有用户开启连接时才起服务（connEnabled 默认 false）
  ensureServices().catch(() => {})
  const timer = setInterval(() => { ensureServices().catch(() => {}) }, 60000)
  if (timer.unref) timer.unref()
  // 插件卸载/引擎关闭时清理定时器与服务，避免留下孤儿进程
  ctx?.on?.('dispose', () => {
    try { clearInterval(timer) } catch {}
    stopAll().catch(() => {})
  })

  // 注册 Capy 管理工具（8 个）
  try {
    const n = registerCapyTools(ctx)
    ctx.logger?.info?.(`capy-connect: 已注册 ${n} 个 Capy 工具`)
  } catch (e) {
    ctx.logger?.warn?.(`capy-connect: 工具注册失败 ${e.message}`)
  }

  // 桌面端（web）设置卡数据接口
  // webServer 可能还没就绪，用 ctx.inject 等它
  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["webServer"], (sub) => {
        try {
          registerWebRoutes(sub)
        } catch (e) {
          ctx.logger?.warn?.(`capy-connect: web 路由注册失败 ${e?.message || e}`)
        }
      })
    } else {
      registerWebRoutes(ctx)
    }
  } catch (e) {
    ctx.logger?.warn?.(`capy-connect: webServer 等待失败 ${e?.message || e}`)
  }

  ctx.inject(['dshGo'], (ctx) => {
    // 线程管理面板
    try {
      registerThreadsPanel(ctx)
    } catch (e) {
      ctx.logger?.warn?.(`capy-connect: 线程面板注册失败 ${e.message}`)
    }

    ctx.dshGo.panel('capy-connect-panel', {
      view: () => ({
        v: 1,
        type: 'stack',
        title: 'Capy 连接',
        children: [
          { type: 'metric', label: '网关', value: { $: 'data.gw' }, tone: { $: 'data.gwTone' } },
          { type: 'metric', label: '设备', value: { $: 'data.dev' }, tone: { $: 'data.devTone' } },
          { type: 'keyValue', items: [
            ['线程', { $: 'data.thread' }],
            ['工作区', { $: 'data.ws' }],
            ['状态', { $: 'data.state' }],
          ] },
          { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.noteTone' } },
          { type: 'actions', items: [
            { label: { $: 'data.btnConn' }, action: 'toggle', style: 'primary' },
            { label: '检测与修复', action: 'heal' },
            { label: '重新配对设备', action: 'pair' },
          ] },
        ],
      }),
      data: (scope, emit) => {
        const push = async () => {
          const cfg = loadConfig()
          const ok = await probeGateway()
          const dpid = daemonPid()
          const configured = isConfigured()
          // token 失效标记：daemon 握手收到 401/403 时写入
          let tokenInvalid = false
          try { tokenInvalid = existsSync(join(DATA_DIR, '.token-invalid')) } catch {}
          emit({
            gw: ok ? '正常' : '未运行',
            gwTone: ok ? 'good' : 'bad',
            dev: dpid ? '在线' : '离线',
            devTone: dpid ? 'good' : 'bad',
            thread: cfg.threadId ? cfg.threadId.slice(0, 14) + '…' : '未设置',
            ws: cfg.workspaceRoot,
            state: pairing.state === 'waiting'
              ? `等待授权 ${pairing.userCode}`
              : tokenInvalid
                ? '设备凭据已失效'
                : (configured ? '已配置' : '未配置'),
            note: pairing.state === 'waiting'
              ? `打开 ${pairing.url} 完成授权`
              : tokenInvalid
                ? '设备凭据失效，请点「重新配对设备」'
                : (connEnabled() ? '连接已开启' : '连接已关闭'),
            noteTone: tokenInvalid ? 'bad' : (connEnabled() ? 'info' : 'warn'),
            btnConn: connEnabled() ? '关闭连接' : '开启连接',
          })
        }
        push()
        const t = setInterval(push, 15000)
        return () => clearInterval(t)
      },
      actions: {
        toggle: async () => {
          const next = !connEnabled()
          setConn(next)
          if (next) await ensureServices(); else await stopAll()
          await new Promise((r) => setTimeout(r, 2000))
          return { toast: next ? '已开启' : '已关闭', refresh: true }
        },
        heal: async () => {
          const r = await ensureServices()
          await new Promise((res) => setTimeout(res, 2500))
          const ok = await probeGateway()
          return { toast: `网关${ok ? '正常' : '异常'}，设备${daemonPid() ? '在线' : '离线'}`, refresh: true }
        },
        pair: async () => {
          if (pairing.state === 'waiting') return { toast: `请先完成授权：${pairing.userCode}`, refresh: true }
          try {
            pairing.state = 'waiting'
            const p = await startPairing({ hostname: 'dsh-device' })
            pairing.userCode = p.userCode
            pairing.url = p.verificationUrl
            pollPairing(p.deviceCode).then((res) => {
              pairing.state = res.ok ? 'done' : 'failed'
              if (res.ok) {
                const cfg = loadConfig()
                saveConfig({ deviceId: res.deviceId })
                ensureServices().catch(() => {})
              }
            })
            return { toast: `打开 ${p.verificationUrl} 授权（码 ${p.userCode}）`, refresh: true }
          } catch (e) {
            pairing.state = 'failed'
            return { toast: `配对失败：${e.message}` }
          }
        },
      },
    })
  })
}
