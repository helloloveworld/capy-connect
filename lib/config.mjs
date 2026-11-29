// 统一配置：从 $DSH_HOME/capy-connect/config.json 读取
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const PKG_ROOT = join(__dirname, '..')
// 运行时数据放在 DSH_HOME 下的独立目录：绝不放插件包内，避免随插件被分发/打包
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
export const DATA_DIR = join(DSH_HOME, 'capy-connect')
export const CONFIG_PATH = join(DATA_DIR, 'config.json')
export const DEVICE_CRED_PATH = join(DATA_DIR, 'device.json')

const DEFAULTS = {
  apiKey: '',
  projectId: '',
  threadId: '',
  deviceId: '',
  workspaceRoot: join(homedir(), 'capy-ws'),
  proxyKey: 'sk-capy-' + randomBytes(9).toString('base64url'),
  port: 3000,
}

export function loadConfig() {
  let raw = {}
  try { raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) } catch {}
  return { ...DEFAULTS, ...raw }
}

export function saveConfig(patch) {
  mkdirSync(DATA_DIR, { recursive: true })
  const next = { ...loadConfig(), ...patch }
  writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  return next
}

export function loadDeviceCred() {
  try { return JSON.parse(readFileSync(DEVICE_CRED_PATH, 'utf8')) } catch { return null }
}

export function saveDeviceCred(data) {
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(DEVICE_CRED_PATH, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
}

export function isConfigured() {
  const c = loadConfig()
  return Boolean(c.apiKey && c.projectId && loadDeviceCred())
}
