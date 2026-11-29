// 执行护栏：路径限制 + 命令 denylist + 环境最小化
// 设计原则：任何来自云端的参数都视为不可信输入，先过护栏再执行。
import { resolve, sep, dirname } from 'node:path'
import { homedir } from 'node:os'

/** 需要保护的敏感路径前缀（任何写/读都不许碰） */
const SENSITIVE_PREFIXES = [
  `${homedir()}/.ssh`,
  `${homedir()}/.gnupg`,
  `${homedir()}/.aws`,
  `${homedir()}/.config`,
  `${homedir()}/.dsh/.credentials.yaml`,
  `${homedir()}/.dsh/capy-connect/config.json`,
  `${homedir()}/.dsh/capy-connect/device.json`,
  '/etc/passwd',
  '/etc/shadow',
  '/etc/sudoers',
  '/etc/crontab',
  '/root/.ssh',
  '/root/.gnupg',
]

/** 明显破坏性的命令模式（denylist，非穷举，纵深防御的一层） */
const DANGEROUS_COMMANDS = [
  /\brm\s+(-[a-zA-Z]*\s+)*\/\*?\s*(;|&|\||$)/,      // rm -rf / 或 /*
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/\*?/,
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+\/\s/,              // rm -r /
  /\bfind\s+\/\s+.*-delete/,                          // find / -delete
  /\bmkfs(\.\w+)?\b/,
  /\bdd\s+.*of=\/dev\//,
  />\s*\/dev\/sd[a-z]/,
  /\bchmod\s+(-R\s+)?777\s+\/(\s|$)/,
  /\b(curl|wget)\b[^|;]*\|\s*(ba)?sh\b/,            // curl | sh
  /\bshutdown\b|\breboot\b|\bpoweroff\b/,
  /:\s*\(\s*\)\s*\{.*\|.*&.*\}/,                   // fork bomb
  /\bcrontab\s+-[re]\b/,
  />>?\s*~?\/?\.ssh\//,
  /\bhistory\s+-c\b/,
]

/** 把路径解析成绝对路径并做越界检查 */
export function resolveWithin(rootDir, candidate, { mustExist = false } = {}) {
  const root = resolve(rootDir)
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    return { ok: false, reason: '路径为空' }
  }
  // 拒绝包含 NUL 的路径
  if (candidate.includes('\0')) return { ok: false, reason: '路径含非法字符' }

  // 允许 ~ 展开，但展开后仍需通过 root 检查
  let target = candidate
  if (target === '~') target = homedir()
  else if (target.startsWith('~/')) target = homedir() + target.slice(1)

  const abs = resolve(root, target)

  // 1) 必须在 root 子树内
  const within = abs === root || abs.startsWith(root + sep)
  if (!within) return { ok: false, reason: `路径越界：只允许 ${root} 之下` }

  // 2) 不得触碰敏感路径
  for (const p of SENSITIVE_PREFIXES) {
    const sp = resolve(p)
    if (abs === sp || abs.startsWith(sp + sep)) {
      return { ok: false, reason: '禁止访问敏感路径' }
    }
  }
  return { ok: true, abs }
}

/** 检查命令是否命中危险模式；返回 null 表示通过 */
export function inspectCommand(cmd) {
  if (typeof cmd !== 'string' || cmd.trim() === '') return '命令为空'
  if (cmd.length > 64 * 1024) return '命令过长'
  if (cmd.includes('\0')) return '命令含非法字符'
  for (const re of DANGEROUS_COMMANDS) {
    if (re.test(cmd)) return '命令命中危险模式（破坏性操作被拒绝）'
  }
  return null
}

/** 子进程环境最小化：只保留白名单变量，绝不透传宿主全量 env */
export function minimalEnv(extra = {}) {
  const keep = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'SHELL', 'TMPDIR', 'USER']
  const env = {}
  for (const k of keep) {
    if (process.env[k] !== undefined) env[k] = process.env[k]
  }
  // 只放行 CAPY_ 前缀（插件的自有配置），其余一概不传
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('CAPY_') && !/KEY|TOKEN|SECRET|PASSWORD/i.test(k)) env[k] = v
  }
  return { ...env, ...extra }
}
