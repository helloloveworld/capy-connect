// Capy 设备配对：device code 流程（无需密码）
import { loadConfig, saveDeviceCred } from './config.mjs'

const API = 'https://api.capy.ai'

async function post(path, body, key) {
  const r = await fetch(API + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await r.text()
  if (!r.ok) throw new Error(`${r.status}: ${text.slice(0, 200)}`)
  return JSON.parse(text)
}

/** 第一步：申请设备码，返回用户需要打开的授权链接 */
export async function startPairing({ hostname, os = 'linux', arch = 'arm64', name = 'dsh-device' }) {
  const d = await post('/app/devices/code', { hostname, os, arch, name })
  return { userCode: d.userCode, deviceCode: d.deviceCode, verificationUrl: d.verificationUrl, expiresInSeconds: d.expiresInSeconds }
}

/** 第二步：轮询授权结果，成功后保存设备凭据 */
export async function pollPairing(deviceCode, { intervalMs = 5000, timeoutMs = 300000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const d = await post('/app/devices/code/poll', { deviceCode })
    if (d.status === 'approved') {
      saveDeviceCred(d)
      const cfg = loadConfig()
      return { ok: true, orgId: d.enrolled?.orgId, deviceId: d.enrolled?.device?.id, cfg }
    }
    if (d.status === 'expired' || d.status === 'denied') return { ok: false, status: d.status }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return { ok: false, status: 'timeout' }
}
