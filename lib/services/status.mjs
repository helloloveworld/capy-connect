// 服务状态检测：通过进程与端口判断
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, DATA_DIR } from '../config.mjs'

const CFG = loadConfig()

function readPid(name) {
  try {
    const pid = Number(readFileSync(join(DATA_DIR, name + '.pid'), 'utf8').trim())
    if (!Number.isFinite(pid) || pid <= 0) return null
    process.kill(pid, 0)  // 存活检查
    return String(pid)
  } catch { return null }
}

export function writePid(name, pid) {
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(join(DATA_DIR, name + '.pid'), String(pid))
}

function pgrep(pattern) {
  try {
    const out = execFileSync('/bin/sh', ['-c', `pgrep -f "${pattern}" | head -1`], { encoding: 'utf8' }).trim()
    return out || null
  } catch { return null }
}

export async function probeGateway() {
  try {
    const r = await fetch(`http://127.0.0.1:${CFG.port}/health`, {
      headers: { Authorization: `Bearer ${CFG.proxyKey}` },
      signal: AbortSignal.timeout(2500),
    })
    if (!r.ok) return false
    await r.json()
    return true
  } catch { return false }
}

export function gatewayPid() { return pgrep('node .*gateway\\.mjs') }
export function daemonPid() { return pgrep('node .*daemon\\.mjs') }
