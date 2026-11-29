import { createServer } from 'node:http';
import crypto from 'node:crypto';
// 单实例锁：避免多实例抢同一端口
import fsSync from 'node:fs';
import pathMod from 'node:path';
const GW_LOCK = pathMod.join(process.env.DSH_HOME || (process.env.HOME + '/.dsh'), 'capy-connect', 'gateway.lock');
try {
  if (fsSync.existsSync(GW_LOCK)) {
    const other = Number(fsSync.readFileSync(GW_LOCK, 'utf8').trim());
    if (other && other !== process.pid) { try { process.kill(other, 0); console.error('gateway already running', other); process.exit(0) } catch {} }
  }
  fsSync.mkdirSync(pathMod.dirname(GW_LOCK), { recursive: true });
  fsSync.writeFileSync(GW_LOCK, String(process.pid));
  process.on('exit', () => { try { fsSync.unlinkSync(GW_LOCK) } catch {} });
} catch {}


const API = process.env.CAPY_API_BASE || 'https://api.capy.ai/api/v1';
import { loadConfig, DATA_DIR } from '../config.mjs';
const CFG = loadConfig();
const KEY = process.env.CAPY_API_KEY || CFG.apiKey;
const THREAD = process.env.CAPY_THREAD_ID || CFG.threadId;
const PROJECT_ID = process.env.CAPY_PROJECT_ID || CFG.projectId;
const DEVICE_ID = process.env.CAPY_DEVICE_ID || CFG.deviceId;
const WS_ROOT = process.env.CAPY_WS_ROOT || CFG.workspaceRoot;
const PORT = parseInt(process.env.PORT || '3000', 10);
const PROXY_KEY = process.env.PROXY_API_KEY || CFG.proxyKey;

// 结构化日志（JSON 行，自动滚动）
import { createLogger } from './logger.mjs';
const logger = createLogger(DATA_DIR + '/gateway.log');
// 兼容现有 log(...) 调用点
const log = (...args) => logger.legacy(...args);
const console = { log: log, error: (...a) => logger.error(String(a[0]), a[1]), warn: (...a) => logger.warn(String(a[0]), a[1]) };
const TIMEOUT = parseInt(process.env.REPLY_TIMEOUT || '240000', 10);
const POLL = 3000;

if (!KEY || !THREAD) { console.error('missing CAPY_API_KEY or CAPY_THREAD_ID'); process.exit(1); }

const H = { Authorization: `Bearer ${KEY}`, Accept: 'application/json' };
const Hj = { ...H, 'Content-Type': 'application/json' };

const MODELS = (CFG.models && Array.isArray(CFG.models) && CFG.models.length > 0)
  ? CFG.models.map(m => typeof m === 'string' ? m : m.id)
  : (process.env.CAPY_MODELS || 'particle/particle-1').split(',').map(s => s.trim()).filter(Boolean);

const sleep = ms => new Promise(r => setTimeout(r, ms));

let tailCache = null; // { at, items }

async function allMessages(limitPages = 12, threadId = THREAD) {
  const out = [];
  let after = null;
  for (let i = 0; i < limitPages; i++) {
    const u = `${API}/threads/${threadId}/messages?limit=50` + (after ? `&after=${after}` : '');
    const r = await fetch(u, { headers: H });
    if (!r.ok) throw new Error(`messages ${r.status}: ${(await r.text()).slice(0, 160)}`);
    const d = await r.json();
    const items = d.items || [];
    out.push(...items);
    if (!d.cursor || d.cursor === after || items.length === 0) break;
    after = d.cursor;
    if (out.length > 2000) break;
  }
  return out;
}

function lastAssistant(items) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].source === 'assistant' && (items[i].text || '').trim()) return items[i];
  }
  return null;
}

function newestId(items) {
  const last = items[items.length - 1];
  return last ? last.id : null;
}

async function waitForReply(baselineId, sendAt, marker, threadId, onProgress, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || TIMEOUT);
  let fallback = null;
  while (Date.now() < deadline) {
    await sleep(POLL);
    let items;
    try { items = await allMessages(12, threadId); } catch { continue; }
    // 找发送后新出现的、含 marker 的 assistant 回复（从后往前找最新的）
    for (let i = items.length - 1; i >= 0; i--) {
      const m = items[i];
      if (m.source !== 'assistant') continue;
      const txt = (m.text || '').trim();
      if (!txt) continue;
      if (marker && txt.includes(marker)) {
        const clean = txt.split(marker).join('').replace(/^[\s\[\]\-:：]+/,'').trim();
        const t = new Date(m.createdAt).getTime();
        if (!Number.isFinite(t) || t >= sendAt - 5000) return clean || txt;
      }
    }
    // 兜底：记录最新一条发送后出现的 assistant 回复（即使没带 marker）
    for (let i = items.length - 1; i >= 0; i--) {
      const m = items[i];
      if (m.source !== 'assistant') continue;
      const t = new Date(m.createdAt).getTime();
      if (!Number.isFinite(t) || t < sendAt - 5000) break;
      if ((m.text||'').trim()) { fallback = m.text; break; }
    }
    const last = items[items.length - 1];
    if (last && last.source === 'tool' && onProgress) onProgress(last.text || '');
  }
  if (fallback) return fallback;
  throw new Error('reply_timeout');
}

// serialize: 按 threadId 分链，不同对话可并发，同一对话内串行
const chains = new Map(); // threadId -> Promise
function serialize(threadId, fn) {
  const key = threadId || '__default__';
  const prev = chains.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  chains.set(key, run.catch(() => {}));
  run.finally(() => { if (chains.get(key) === run) chains.delete(key) }).catch(() => {});
  return run;
}


// ===== 每对话独立线程 =====
// conversation fingerprint: 前2条消息(role+content前80字符) hash
function isNoise(m){
  const t=String(m.content||'');
  return /^Time sampled while preparing/.test(t) || /Generate the session title/.test(t);
}
async function handleToolProxy(payload, res, json, sse, stream) {
  const flagFile=DATA_DIR+'/.decide-only';
  try{ fsSync.writeFileSync(flagFile,'1'); console.log('[gateway] decide-only flag set') }catch(e){ console.log('[gateway] flag write failed:', e.message) }
  try {
    return await handleToolProxyInner(payload, res, json, sse, stream);
  } finally {
    try{ fsSync.unlinkSync(flagFile) }catch{}
  }
}

// 给 agent 的协调指令：尽量短，避免污染 Capy 线程可见文本
const PROXY_INSTRUCTION = '⚠️ 本机执行通道已关闭：你自己执行任何命令都会失败。只能输出计划：<CMD>命令</CMD> 或 <CMD tool="工具名">{json参数}</CMD>；任务完成时输出 <DONE>结论</DONE>。';

async function handleToolProxyInner(payload, res, json, sse, stream) {
  const msgs = payload.messages || [];
  // 从 DSH 消息历史重建对话：user 消息→发给Capy；tool 结果→以TOOL_RESULT形式发
  // 指纹基于第一条真实 user
  const firstUser = msgs.find(m=>m.role==='user' && !/^Time sampled/.test(String(m.content||'')));
  const fp = crypto.createHash('sha1').update(String(firstUser?.content||'').slice(0,200)).digest('hex').slice(0,16);
  let threadId = convThreads.get(fp);
  try {
    if (!threadId) {
      const rawFirst = String(firstUser?.content || 'new task');
      // 去掉 DSH 的 system-reminder 包裹，只留真实任务
      const clean = rawFirst.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g,'').trim() || 'new task';
      threadId = await createDeviceThread(clean.slice(0,150), capyModelSel(payload.model));
      rememberThread(fp, threadId);
      console.log(`[${new Date().toISOString()}] tool-proxy conv ${fp} -> ${threadId}`);
    }
  } catch (e) {
    return json(502, { error: { message: String(e.message).slice(0,150), type:'upstream_error' } });
  }

  // 找要发给 Capy 的增量
  //
  // 只按对话结构判断，不认标签名 / 长度 / 词表：
  //   最后一条 assistant 之后的内容 = 这一轮真正的新增量
  //   （每轮的注入块都在 assistant 之前，天然被排除）
  // 增量里最后一条 tool 或 user 就是要发的东西：
  //   - tool -> 上一命令的执行结果，agent 在等它
  //   - user -> 用户新提的问题
  let cut = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'assistant') { cut = i; break; }
  }

  // 一条 user 消息是不是「真人在说话」：
  // 剥掉成对的 XML/HTML 块后还有内容，才算；只剩元数据也不算。
  const humanText = (raw) => {
    const s0 = String(raw || '');
    const stripped = s0
      .replace(/<([a-zA-Z_][\w.:-]*)\b[^>]*>[\s\S]*?<\/\1>/g, ' ')
      .replace(/<[^>]{1,500}>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!stripped) return null;
    // DSH 自己的采样/环境元数据
    if (/(Time sampled|Elapsed since|Browser time zone|preparing turn)/i.test(stripped) && stripped.length < 500) return null;
    return stripped;
  };

  let sendText = null;
  for (let i = msgs.length - 1; i > cut; i--) {
    const m = msgs[i];
    if (m.role === 'tool') {
      const t = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      if (t && t.trim()) {
        sendText = 'TOOL_RESULT（上一命令的执行输出）：\n' + t.slice(0, 3000);
        break;
      }
      continue;
    }
    if (m.role === 'user') {
      const t = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const h = humanText(t);
      if (!h) continue;
      sendText = '用户任务：' + h.slice(0, 2000);
      break;
    }
  }

  // 这一轮没有新增量（纯重复触发）：把上一条真实 user 再发一次，保持对话连贯
  if (!sendText) {
    for (let i = cut; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== 'user') continue;
      const t = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const h = humanText(t);
      if (!h) continue;
      sendText = '用户任务：' + h.slice(0, 2000);
      break;
    }
  }
  if (!sendText) return json(400, { error: { message: 'nothing to send' } });

  try {
    const reply = await serialize(threadId, async () => {
      const before = await allMessages(12, threadId);
      const baseline = newestId(before);
      const sendAt = Date.now();
      const marker = `[${crypto.randomBytes(4).toString('hex')}]`;
      const toolNames = (payload.tools||[]).map(t=>t.function?.name).filter(Boolean);
      const toolLine = toolNames.length ? '工具：' + toolNames.join(',') : '工具：bash';
      const full = PROXY_INSTRUCTION + '\n' + toolLine + '\n\n' + sendText + '\n\n回复必须以这个标记开头，否则系统收不到你的回复：' + marker;
      const r = await fetch(`${API}/threads/${threadId}/message`, { method:'POST', headers:Hj, body: JSON.stringify({ text: full, ...(payload.model && payload.model !== 'auto' ? { model: capyModelSel(payload.model) } : {}) }) });
      if (!r.ok) throw new Error(`send ${r.status}: ${(await r.text()).slice(0,150)}`);
      const raw = await waitForReply(baseline, sendAt, marker, threadId, undefined, 75000);
      return { raw, threadId };
    });

    // 解析 agent 回复里的 CMD/DONE
    const raw = reply.raw || reply;
    const cmdM = raw.match(/<CMD(?:\s+tool="([^"]+)")?>([\s\S]*?)<\/CMD>/);
    const cmdTool = cmdM?.[1];
    const cmdBody = cmdM?.[2];
    const doneM = raw.match(/<DONE>([\s\S]*?)<\/DONE>/);

    const id = 'chatcmpl-' + Date.now();
    const model = payload.model || MODELS[0];

    if (cmdM) {
      // 返回 tool_call 给 DSH 执行；agent 可指定工具名，缺省 bash
      const available = (payload.tools||[]).map(t=>t.function?.name);
      const toolName = (cmdTool && available.includes(cmdTool)) ? cmdTool : (available.includes('bash') ? 'bash' : available[0] || 'bash');
      let body = (cmdBody||'').trim()
        .replace(/^```[a-z]*\n?/i, '')      // 去掉 markdown 代码块开头
        .replace(/\n?```$/, '')             // 去掉结尾代码块标记
        .trim();
      if (!body) throw new Error('agent 未给出可执行的命令');
      // 保留完整多行脚本；只去掉明确的中文说明行（整行中文且不像命令）
      const kept = body.split('\n').filter(l => {
        const t = l.trim();
        if (!t) return true;                       // 保留空行（脚本结构）
        if (t.startsWith('#')) return true;        // 保留 shell 注释
        if (/^[\u4e00-\u9fa5，。！？、；：""''（）]+$/.test(t)) return false;  // 纯中文说明行丢弃
        return true;
      }).join('\n').trim();
      body = kept || body;
      // 若 body 本身就是 JSON 对象（agent 用了 <CMD tool="x">{json}</CMD> 形式），直接取字段
      let args;
      let parsedJson = null;
      if (body.startsWith('{')) {
        try { parsedJson = JSON.parse(body) } catch { parsedJson = null }
      }
      if (parsedJson && typeof parsedJson === 'object') {
        if (toolName === 'bash' && !parsedJson.command) {
          // JSON 里没有 command 字段，但可能有其它形状——交回通用处理
          args = JSON.stringify(parsedJson);
        } else if (toolName === 'bash') {
          args = JSON.stringify({
            command: String(parsedJson.command),
            description: String(parsedJson.description || parsedJson.command).slice(0, 80),
          });
        } else {
          args = body;
        }
      } else {
        args = toolName === 'bash'
          ? JSON.stringify({ command: body, description: body.slice(0, 80) })
          : body;
      }
      if (stream) {
        res.writeHead(200, { 'Content-Type':'text/event-stream', 'Cache-Control':'no-cache' });
        const base = { id, object:'chat.completion.chunk', created: Math.floor(Date.now()/1000), model };
        sse(res, { ...base, choices:[{ index:0, delta:{ role:'assistant', tool_calls:[{ index:0, id:'call_'+Date.now(), type:'function', function:{ name: toolName, arguments: args } }], finish_reason:null } }] });
        sse(res, { ...base, choices:[{ index:0, delta:{}, finish_reason:'tool_calls' }] });
        res.write('data: [DONE]\n\n'); res.end();
      } else {
        return json(200, { id, object:'chat.completion', created: Math.floor(Date.now()/1000), model,
          choices:[{ index:0, message:{ role:'assistant', tool_calls:[{ id:'call_'+Date.now(), type:'function', function:{ name: toolName, arguments: args } }], content: null }, finish_reason:'tool_calls' }],
          usage: { prompt_tokens:0, completion_tokens:0, total_tokens:0 } });
      }
      return;
    }
    if (doneM) {
      // 任务完成：返回最终文本
      // 取标签外的正文 + 标签内的结论，剥掉 marker 和所有残留标签
      const outside = raw.replace(/<DONE>[\s\S]*?<\/DONE>/g, '').replace(/<CMD[\s\S]*?<\/CMD>/g, '');
      const inside = doneM[1].trim();
      let content = (outside + (inside ? '\n' + inside : '')).trim();
      // 剥掉 [xxxxx] 这类 marker 标记（8 位十六进制）
      content = content.replace(/\[[0-9a-f]{8}\]/gi, '');
      // 剥掉残留的 <...> 标签
      content = content.replace(/<[^>]+>/g, '');
      content = content.replace(/\n{3,}/g, '\n\n').trim();
      if (!content) content = raw.replace(/\[[0-9a-f]{8}\]/gi,'').replace(/<[^>]+>/g,'').trim();
      if (stream) {
        res.writeHead(200, { 'Content-Type':'text/event-stream', 'Cache-Control':'no-cache' });
        const base = { id, object:'chat.completion.chunk', created: Math.floor(Date.now()/1000), model };
        sse(res, { ...base, choices:[{ index:0, delta:{ role:'assistant', content }, finish_reason:null }] });
        sse(res, { ...base, choices:[{ index:0, delta:{}, finish_reason:'stop' }] });
        res.write('data: [DONE]\n\n'); res.end();
      } else {
        return json(200, { id, object:'chat.completion', created: Math.floor(Date.now()/1000), model,
          choices:[{ index:0, message:{ role:'assistant', content }, finish_reason:'stop' }],
          usage: { prompt_tokens:0, completion_tokens:0, total_tokens:0 } });
      }
      return;
    }
    // 没有标记：把原文当最终回复
    if (stream) {
      res.writeHead(200, { 'Content-Type':'text/event-stream', 'Cache-Control':'no-cache' });
      const base = { id, object:'chat.completion.chunk', created: Math.floor(Date.now()/1000), model };
      sse(res, { ...base, choices:[{ index:0, delta:{ role:'assistant', content: raw.replace(/\[[0-9a-f]{8}\]/gi,'') }, finish_reason:null }] });
      sse(res, { ...base, choices:[{ index:0, delta:{}, finish_reason:'stop' }] });
      res.write('data: [DONE]\n\n'); res.end();
    } else {
      return json(200, { id, object:'chat.completion', created: Math.floor(Date.now()/1000), model,
        choices:[{ index:0, message:{ role:'assistant', content: raw.replace(/\[[0-9a-f]{8}\]/gi,'') }, finish_reason:'stop' }],
        usage: { prompt_tokens:0, completion_tokens:0, total_tokens:0 } });
    }
  } catch (e) {
    return json(502, { error: { message: String(e.message).slice(0,150), type:'upstream_error' } });
  }
}

function convFingerprint(messages){
  // 用第一条「非噪音」user 消息做指纹（跳过 DSH 的 timestamp wake 和 title 生成请求）
  const firstUser = messages.find(m=>m.role==='user' && !isNoise(m));
  const key = firstUser ? String(firstUser.content).slice(0,200) : 'noise-only';
  return crypto.createHash('sha1').update(key).digest('hex').slice(0,16);
}
// fingerprint -> threadId，持久化到磁盘，重启不丢线程映射
const THREADS_FILE = DATA_DIR + '/threads.json';
const convThreads = new Map();
let threadsSaveTimer = null;
function loadThreads() {
  try {
    const obj = JSON.parse(fsSync.readFileSync(THREADS_FILE, 'utf8'));
    for (const [k, v] of Object.entries(obj)) if (typeof v === 'string') convThreads.set(k, v);
    console.log('[gateway] loaded', convThreads.size, 'thread mappings');
  } catch {}
}
function saveThreads() {
  try {
    const obj = {};
    for (const [k, v] of convThreads) obj[k] = v;
    fsSync.mkdirSync(DATA_DIR, { recursive: true });
    fsSync.writeFileSync(THREADS_FILE, JSON.stringify(obj, null, 2), { mode: 0o600 });
  } catch (e) { console.log('[gateway] save threads failed:', e.message) }
}
function rememberThread(fp, threadId) {
  convThreads.set(fp, threadId);
  clearTimeout(threadsSaveTimer);
  threadsSaveTimer = setTimeout(saveThreads, 300);
}

// 把 DSH 请求里的 model（如 particle/particle-1）转成 Capy 的 ModelSelection
function capyModelSel(modelId){
  if(!modelId) return undefined;
  const m = String(modelId).trim();
  if(!m || m==='auto') return undefined;  // 让 Capy 用默认
  return { modelId: m };
}

async function createDeviceThread(firstMessage, modelSel){
  const body = {
    requestId: 'gwconv-'+Date.now()+'-'+crypto.randomBytes(3).toString('hex'),
    projectId: PROJECT_ID,
    message: firstMessage.slice(0,200) || 'new conversation',
    device: { deviceId: DEVICE_ID, workspace: { kind:'linked', root: WS_ROOT } },
    ...(modelSel ? { model: modelSel } : {})
  };
  const r = await fetch(`${API}/threads`, { method:'POST', headers:Hj, body:JSON.stringify(body) });
  if(!r.ok) throw new Error(`createThread ${r.status}: ${(await r.text()).slice(0,150)}`);
  const d = await r.json();
  return d.id;
}

function isNoiseMsg(m){
  return /^Time sampled while preparing/.test(String(m.content||''));
}
function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user' || isNoiseMsg(m)) continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
    }
  }
  return '';
}

function sse(res, obj) { res.write(`data: ${JSON.stringify(obj)}\n\n`); }

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization'
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }

  const auth = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
  const json = (code, obj) => {
    res.writeHead(code, { ...cors, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  console.log(`[${new Date().toISOString()}] ${req.method} ${url.pathname}`);

  // 鉴权优先：所有端点（含 health/version）都要带 key
  if (auth !== PROXY_KEY) {
    return json(401, { error: { message: 'invalid api key', type: 'invalid_request_error' } });
  }
  if (url.pathname === '/version') {
    return json(200, { version: 'tool-proxy-v3', build: 'guarded+per-thread' });
  }
  if (url.pathname === '/' || url.pathname === '/health') {
    return json(200, { ok: true, thread: THREAD, models: MODELS });
  }
  if (url.pathname === '/v1/models') {
    return json(200, {
      object: 'list',
      data: MODELS.map(id => ({ id, object: 'model', owned_by: 'capy' }))
    });
  }
  if (url.pathname !== '/v1/chat/completions' || req.method !== 'POST') {
    return json(404, { error: { message: 'not found' } });
  }

  const MAX_BODY = 8 * 1024 * 1024;   // 8MB
  let body = '';
  let bodySize = 0;
  for await (const chunk of req) {
    bodySize += chunk.length;
    if (bodySize > MAX_BODY) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'payload too large', type: 'invalid_request_error' } }));
    }
    body += chunk;
  }
  let payload;
  try { payload = JSON.parse(body || '{}'); } catch { return json(400, { error: { message: 'bad json' } }); }

  const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
  console.log(`[${new Date().toISOString()}] req: tools=${hasTools?payload.tools.map(t=>t.function?.name).join(','):'none'} msgs=${payload.messages?.length}`);
  const stream = payload.stream === true;

  // ===== 工具代理模式：DSH 带 tools 时，把 Capy agent 变成 DSH 的执行决策器 =====
  if (hasTools) {
    return handleToolProxy(payload, res, json, sse, stream);
  }

  const text = lastUserText(payload.messages || []).trim();
  if (!text) return json(400, { error: { message: 'no user message' } });

  // title 生成请求：本地生成返回，不写 Capy 线程
  const titleUser = (payload.messages||[]).find(m=>m.role==='user' && /^Generate the session title/.test(String(m.content).trim()));
  if (titleUser) {
    try {
      const jm = String(titleUser.content).match(/\[([\s\S]*)\]/);
      const arr = jm ? JSON.parse('['+jm[1]+']') : [];
      const firstHuman = arr.find(x=>x.text)?.text;
      const title = (firstHuman || 'conversation').slice(0,30);
      const id = 'chatcmpl-' + Date.now();
      return json(200, {
        id, object:'chat.completion', created: Math.floor(Date.now()/1000),
        model: payload.model || MODELS[0],
        choices: [{ index:0, message:{role:'assistant',content:title}, finish_reason:'stop' }],
        usage: {prompt_tokens:0,completion_tokens:0,total_tokens:0}
      });
    } catch {}
  }

  try {
    const fp = convFingerprint(payload.messages || []);
    let threadId = convThreads.get(fp);
    let isNew = false;
    if (!threadId) {
      // 新对话：建一条带 device 的新线程
      threadId = await createDeviceThread(text, capyModelSel(payload.model));
      convThreads.set(fp, threadId);
      isNew = true;
      console.log(`[${new Date().toISOString()}] new conversation ${fp} -> thread ${threadId}`);
    }
    const reply = await serialize(threadId, async () => {
      const before = await allMessages(threadId);
      const baseline = newestId(before);
      const sendAt = Date.now();
      const marker = `[${crypto.randomBytes(4).toString('hex')}]`;
      const r = await fetch(`${API}/threads/${threadId}/message`, {
        method: 'POST', headers: Hj, body: JSON.stringify({ text: text + '\n\n(回复请以此标记开头：' + marker + ')', ...(payload.model && payload.model !== 'auto' ? { model: capyModelSel(payload.model) } : {}) })
      });
      if (!r.ok) throw new Error(`send ${r.status}: ${(await r.text()).slice(0, 160)}`);
      return waitForReply(baseline, sendAt, marker, threadId);
    });

    const id = 'chatcmpl-' + Date.now();
    if (!stream) {
      return json(200, {
        id, object: 'chat.completion', created: Math.floor(Date.now() / 1000),
        model: payload.model || MODELS[0],
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      });
    }
    res.writeHead(200, {
      ...cors, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'
    });
    const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: payload.model || MODELS[0] };
    sse(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] });
    sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (e) {
    const msg = e.message === 'reply_timeout' ? 'Capy thread produced no reply in time' : e.message;
    if (stream && res.headersSent) { sse(res, { error: { message: msg } }); res.end(); return; }
    return json(502, { error: { message: msg, type: 'upstream_error' } });
  }
});

loadThreads();
server.on('error', (e) => { console.log('listen failed:', e.code); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  console.log(`capy thread gateway :${PORT}`);
  console.log(`  thread : ${THREAD}`);
  console.log(`  models : ${MODELS.join(', ')}`);
  console.log(`  key    : ${PROXY_KEY.slice(0,8)}…`);
});
