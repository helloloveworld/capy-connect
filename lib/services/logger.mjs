// 结构化日志：JSON 行，便于机器解析与排障
// 用法：logger.info('event', { k: v })，logger.error(...)
import { appendFileSync, mkdirSync, statSync, renameSync } from 'node:fs'

const MAX_LOG_BYTES = 5 * 1024 * 1024   // 5MB 后滚动

let logPath = null
let ready = false

function ensure(path) {
  if (ready) return
  logPath = path
  try { mkdirSync(path.replace(/\/[^/]+$/, ''), { recursive: true }) } catch {}
  ready = true
}

function rotateIfNeeded() {
  try {
    const st = statSync(logPath)
    if (st.size > MAX_LOG_BYTES) {
      renameSync(logPath, logPath + '.1')
    }
  } catch {}
}

function emit(level, msg, fields) {
  const record = {
    t: new Date().toISOString(),
    level,
    msg,
    ...(fields && typeof fields === 'object' ? fields : {}),
  }
  const line = JSON.stringify(record)
  // stderr 供现场观察；文件供排障
  if (level === 'error' || level === 'warn') process.stderr.write(line + '\n')
  else process.stdout.write(line + '\n')
  if (logPath) {
    try { rotateIfNeeded(); appendFileSync(logPath, line + '\n') } catch {}
  }
}

export function createLogger(path) {
  ensure(path)
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    /** 兼容旧调用：log('a', b, c) 把后续参数序列化进 msg */
    legacy: (...args) => {
      const [first, ...rest] = args
      emit('info', String(first), rest.length ? { args: rest.map(safe) } : undefined)
    },
  }
}

function safe(v) {
  if (typeof v === 'string') return v.length > 300 ? v.slice(0, 300) + '…' : v
  try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
}
