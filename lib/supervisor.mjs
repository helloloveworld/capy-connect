// 服务监督：启动/停止/自愈 gateway 与 tunnel daemon
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { PKG_ROOT, DATA_DIR, loadConfig } from './config.mjs'
import { gatewayPid, daemonPid, writePid } from './services/status.mjs'
import { minimalEnv } from './services/guard.mjs'

const GW = join(PKG_ROOT, 'lib/services/gateway.mjs')
const DM = join(PKG_ROOT, 'lib/services/daemon.mjs')
const connFile = join(DATA_DIR, '.conn')

/**
 * 连接总开关。
 * 默认 false（opt-in）：装好插件不会自动起服务，等用户在面板点「开启」。
 */
export function connEnabled() {
  try {
    return readFileSync(connFile, 'utf8').trim() === 'on'
  } catch {
    return false   // 文件不存在 = 未开启
  }
}

export function setConn(on) {
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(connFile, on ? 'on\n' : 'off\n')
}

function start(script, name) {
  const child = spawn(process.execPath, [script], {
    detached: true,
    stdio: 'ignore',
    // 只传白名单环境，绝不透传宿主全量 env（含平台注入的密钥）
    env: minimalEnv({ DSH_HOME: process.env.DSH_HOME || '' }),
  })
  child.unref()
  writePid(name, child.pid)
  return child.pid
}

/** 确保两个服务在跑；未开启连接时直接跳过 */
export async function ensureServices() {
  if (!connEnabled()) return { started: [], skipped: true }
  const started = []

  // gateway：端口探测比 pid 文件更可靠
  let gwUp = false
  try {
    const cfg = loadConfig()
    const r = await fetch(`http://127.0.0.1:${cfg.port}/health`, {
      headers: { Authorization: `Bearer ${cfg.proxyKey}` },
      signal: AbortSignal.timeout(2000),
    })
    gwUp = r.ok
  } catch {
    gwUp = false
  }
  if (!gwUp && !gatewayPid()) { start(GW, 'gateway'); started.push('gateway') }
  if (!daemonPid()) { start(DM, 'daemon'); started.push('daemon') }
  return { started, skipped: false }
}

/** 优雅关停：先 SIGTERM，等一会儿再 SIGKILL */
export async function stopAll({ graceMs = 3000 } = {}) {
  const pids = [gatewayPid(), daemonPid()].filter(Boolean).map(Number)
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM') } catch {}
  }
  if (pids.length === 0) return
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    const alive = pids.filter((pid) => {
      try { process.kill(pid, 0); return true } catch { return false }
    })
    if (alive.length === 0) return
    await new Promise((r) => setTimeout(r, 150))
  }
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}
