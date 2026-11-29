// Capy REST API 客户端：只读查询 + 写入操作
// 所有请求都带 config.json 里的组织 API Key
import { loadConfig } from './config.mjs'

const BASE = 'https://api.capy.ai/api/v1'

function headers() {
  const cfg = loadConfig()
  if (!cfg.apiKey) throw new Error('未配置 Capy API Key（config.json 的 apiKey）')
  return {
    Authorization: `Bearer ${cfg.apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'dsh-capy-connect',
  }
}

async function req(method, path, { query, body, signal } = {}) {
  const url = new URL(BASE + path)
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
  }
  const res = await fetch(url, {
    method,
    headers: { ...headers(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  })
  const text = await res.text()
  if (!res.ok) {
    let detail = text.slice(0, 200)
    try { detail = JSON.parse(text)._tag || JSON.parse(text).message || detail } catch {}
    if (res.status === 401) throw new Error(`凭据无效或已过期（401 ${detail}）`)
    if (res.status === 403) throw new Error(`权限不足（403 ${detail}）`)
    throw new Error(`Capy API ${res.status}: ${detail}`)
  }
  if (!text) return {}
  try { return JSON.parse(text) } catch { return { raw: text } }
}

/** 项目列表 */
export async function listProjects({ signal } = {}) {
  const d = await req('GET', '/projects', { signal })
  return (d.items || []).map((p) => ({ id: p.id, name: p.name, description: p.description }))
}

/** 线程列表（可指定项目，默认用配置里的 projectId） */
export async function listThreads({ projectId, limit = 20, signal } = {}) {
  const cfg = loadConfig()
  const pid = projectId || cfg.projectId
  if (!pid) throw new Error('未配置 projectId')
  const d = await req('GET', '/threads', { query: { projectId: pid, limit }, signal })
  return (d.items || []).map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status,
    archived: t.archived,
    updatedAt: t.updatedAt,
    needsYou: t.needsYou,
  }))
}

/** 单条线程详情 */
export async function getThread({ threadId, signal } = {}) {
  if (!threadId) throw new Error('需要 threadId')
  const t = await req('GET', `/threads/${encodeURIComponent(threadId)}`, { signal })
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    archived: t.archived,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    lastModelId: t.lastModelId,
    ask: t.ask ? { key: t.ask.key, text: t.ask.text } : null,
  }
}

/** 线程消息（按时间正序） */
export async function listMessages({ threadId, limit = 30, signal } = {}) {
  if (!threadId) throw new Error('需要 threadId')
  let after = null
  const all = []
  for (let i = 0; i < 12; i++) {
    const d = await req('GET', `/threads/${encodeURIComponent(threadId)}/messages`, {
      query: { limit: 50, ...(after ? { after } : {}) },
      signal,
    })
    const items = d.items || []
    all.push(...items)
    if (!d.cursor || d.cursor === after || items.length === 0) break
    after = d.cursor
  }
  const tail = all.slice(-Math.max(1, Math.min(limit, 200)))
  return tail.map((m) => ({
    at: m.createdAt,
    from: m.source || m.role || 'unknown',
    text: String(m.text || m.content || '').slice(0, 1500),
  }))
}

/** 归档线程（不可逆操作，调用方必须显式确认） */
export async function archiveThread({ threadId, signal } = {}) {
  if (!threadId) throw new Error('需要 threadId')
  await req('POST', `/threads/${encodeURIComponent(threadId)}/archive`, { body: {}, signal })
  return { archived: true, threadId }
}

/** 打断正在运行的线程 */
export async function interruptThread({ threadId, signal } = {}) {
  if (!threadId) throw new Error('需要 threadId')
  await req('POST', `/threads/${encodeURIComponent(threadId)}/interrupt`, { body: {}, signal })
  return { interrupted: true, threadId }
}

const WATCH_MAX_BYTES = 1024 * 1024
const WATCH_MAX_SECONDS = 40
const WATCH_MAX_EVENTS = 500
const WATCH_DEFAULT_SECONDS = 20
const WATCH_DEFAULT_EVENTS = 200

/**
 * 实时观察线程（SSE），有界：最多 maxSeconds 秒 / maxEvents 个事件 / 1MB
 */
export async function watchThread({ threadId, maxSeconds, maxEvents, signal } = {}) {
  if (!threadId) throw new Error('需要 threadId')
  const secs = Math.min(Math.max(Number(maxSeconds) || WATCH_DEFAULT_SECONDS, 1), WATCH_MAX_SECONDS)
  const limitEvents = Math.min(Math.max(Number(maxEvents) || WATCH_DEFAULT_EVENTS, 1), WATCH_MAX_EVENTS)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), secs * 1000)
  const onAbort = () => controller.abort()
  if (signal) signal.addEventListener('abort', onAbort, { once: true })

  const events = []
  let bytes = 0
  let reason = 'max_events'

  try {
    const res = await fetch(`${BASE}/threads/${encodeURIComponent(threadId)}/stream`, {
      headers: { ...headers(), Accept: 'text/event-stream' },
      signal: controller.signal,
    })
    if (!res.ok) {
      const t = await res.text()
      throw new Error(`stream ${res.status}: ${t.slice(0, 150)}`)
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let evName = ''
    let dataLines = []

    for (;;) {
      const { done, value } = await reader.read()
      if (done) { reason = 'eof'; break }
      bytes += value.byteLength
      if (bytes > WATCH_MAX_BYTES) { reason = 'max_bytes'; break }
      buf += decoder.decode(value, { stream: true })

      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '')
        buf = buf.slice(idx + 1)
        if (line === '') {
          if (dataLines.length) {
            events.push({ event: evName || 'message', data: dataLines.join('\n') })
            evName = ''; dataLines = []
            if (events.length >= limitEvents) { reason = 'max_events'; break }
          }
          continue
        }
        if (line.startsWith(':')) continue
        const c = line.indexOf(':')
        const field = c < 0 ? line : line.slice(0, c)
        const val = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '')
        if (field === 'event') evName = val
        else if (field === 'data') dataLines.push(val)
      }
      if (events.length >= limitEvents) { reason = 'max_events'; break }
    }
  } catch (e) {
    if (e.name === 'AbortError') reason = 'timeout'
    else throw e
  } finally {
    clearTimeout(timeout)
    if (signal) signal.removeEventListener('abort', onAbort)
  }

  return {
    reason,
    count: events.length,
    bytes,
    seconds: secs,
    events: events.slice(-Math.min(events.length, 100)).map((e) => ({
      event: e.event,
      data: e.data.length > 800 ? e.data.slice(0, 800) + '…' : e.data,
    })),
  }
}

/** 用量余额 */
export async function getBalance({ signal } = {}) {
  const d = await req('GET', '/usage/balance', { signal })
  return {
    currency: d.currency,
    remaining: d.remainingDollars,
    unlimited: d.unlimited,
    periodStart: d.periodStart,
    periodEnd: d.periodEnd,
  }
}
