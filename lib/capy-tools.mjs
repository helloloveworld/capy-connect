// Capy 管理工具：让 agent 直接查询/管理 Capy 账号里的项目、线程、消息
// 读取默认开放；归档和打断是不可逆操作，必须显式 confirm: true
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  listProjects,
  listThreads,
  getThread,
  listMessages,
  archiveThread,
  getBalance,
  interruptThread,
  watchThread,
} from './capy-api.mjs'

const fmtTime = (s) => (s ? String(s).replace('T', ' ').slice(0, 19) : '—')

function textOut() {
  return { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] }
}

export function registerCapyTools(ctx) {
  const tools = []

  tools.push(defineTool({
    name: 'capy_list_projects',
    description: '列出当前 Capy 账号可见的项目（id 与名称）。用于拿到 projectId 供其他 capy_* 工具使用。',
    parameters: {},
    output: textOut(),
    async execute(_args, exec) {
      const items = await listProjects({ signal: exec.signal })
      if (!items.length) return '没有可见项目。'
      return items.map((p) => `- ${p.id}  ${p.name || '(未命名)'}`).join('\n')
    },
  }))

  tools.push(defineTool({
    name: 'capy_list_threads',
    description: '列出 Capy 项目下的线程（对话）。默认用配置里的 projectId。可用于发现 App 对话产生的线程、检查是否有遗留线程需要归档。',
    parameters: {
      projectId: { type: 'string', description: '项目 id，省略则用配置里的默认项目' },
      limit: { type: 'number', description: '返回条数，默认 20，最大 100' },
    },
    output: textOut(),
    async execute(args, exec) {
      const items = await listThreads({
        projectId: args.projectId,
        limit: Math.min(Math.max(Number(args.limit) || 20, 1), 100),
        signal: exec.signal,
      })
      if (!items.length) return '该项目下没有线程。'
      return items
        .map((t) => [
          `- ${t.id}`,
          `  标题: ${t.title || '(无标题)'}`,
          `  状态: ${t.status}${t.archived ? ' [已归档]' : ''}${t.needsYou ? ' [待你处理]' : ''}`,
          `  更新: ${fmtTime(t.updatedAt)}`,
        ].join('\n'))
        .join('\n')
    },
  }))

  tools.push(defineTool({
    name: 'capy_get_thread',
    description: '查看单条 Capy 线程的详情：标题、状态、是否归档、最后使用的模型、是否有待处理请求。',
    parameters: { threadId: { type: 'string', required: true, description: '线程 id' } },
    output: textOut(),
    async execute(args, exec) {
      const t = await getThread({ threadId: args.threadId, signal: exec.signal })
      return [
        `线程: ${t.id}`,
        `标题: ${t.title || '(无标题)'}`,
        `状态: ${t.status}${t.archived ? ' [已归档]' : ''}`,
        `模型: ${t.lastModelId || '—'}`,
        `创建: ${fmtTime(t.createdAt)}`,
        `更新: ${fmtTime(t.updatedAt)}`,
        t.ask ? `待处理: ${t.ask.key} — ${t.ask.text || ''}` : '待处理: 无',
      ].join('\n')
    },
  }))

  tools.push(defineTool({
    name: 'capy_thread_messages',
    description: '读取一条 Capy 线程的消息记录（按时间正序，含用户与助手消息）。用于回看某次对话做了什么。',
    parameters: {
      threadId: { type: 'string', required: true, description: '线程 id' },
      limit: { type: 'number', description: '返回最后 N 条，默认 30，最大 200' },
    },
    output: textOut(),
    async execute(args, exec) {
      const items = await listMessages({
        threadId: args.threadId,
        limit: Math.min(Math.max(Number(args.limit) || 30, 1), 200),
        signal: exec.signal,
      })
      if (!items.length) return '这条线程没有消息。'
      return items.map((m) => `[${fmtTime(m.at)}] ${m.from}: ${m.text}`).join('\n\n')
    },
  }))

  tools.push(defineTool({
    name: 'capy_balance',
    description: '查询 Capy API 余额与计费周期，用于判断额度是否够用。',
    parameters: {},
    output: textOut(),
    async execute(_args, exec) {
      const b = await getBalance({ signal: exec.signal })
      if (b.unlimited) return '账户额度：不限量。'
      return [
        `剩余额度: ${b.remaining ?? '未知'} ${b.currency || ''}`,
        `计费周期: ${fmtTime(b.periodStart)} → ${fmtTime(b.periodEnd)}`,
      ].join('\n')
    },
  }))

  tools.push(defineTool({
    name: 'capy_archive_thread',
    description: '归档一条 Capy 线程。这是不可逆操作，必须传 confirm=true 才会执行；调用前应先向用户确认要归档哪个线程。',
    parameters: {
      threadId: { type: 'string', required: true, description: '要归档的线程 id' },
      confirm: { type: 'boolean', required: true, description: '必须为 true 表示用户已确认归档' },
    },
    output: textOut(),
    async execute(args, exec) {
      if (args.confirm !== true) {
        throw new Error('归档需要 confirm: true（请先向用户确认要归档这条线程）')
      }
      const r = await archiveThread({ threadId: args.threadId, signal: exec.signal })
      return `已归档线程 ${r.threadId}`
    },
  }))

  tools.push(defineTool({
    name: 'capy_interrupt_thread',
    description: '打断一条正在运行的 Capy 线程。当 agent 卡住、跑偏或用户想让它停下时使用。需要 confirm=true。',
    parameters: {
      threadId: { type: 'string', required: true, description: '要打断的线程 id' },
      confirm: { type: 'boolean', required: true, description: '必须为 true 表示用户已确认打断' },
    },
    output: textOut(),
    async execute(args, exec) {
      if (args.confirm !== true) {
        throw new Error('打断需要 confirm: true（请先向用户确认要停这条线程）')
      }
      const r = await interruptThread({ threadId: args.threadId, signal: exec.signal })
      return `已发送打断请求：${r.threadId}`
    },
  }))

  tools.push(defineTool({
    name: 'capy_watch_thread',
    description: '实时观察一条 Capy 线程的 SSE 事件流，最多 20 秒（可调至 40 秒）、200 个事件。用于看线程正在做什么、进度如何。',
    parameters: {
      threadId: { type: 'string', required: true, description: '线程 id' },
      seconds: { type: 'number', description: '观察秒数，默认 20，最大 40' },
      maxEvents: { type: 'number', description: '最多收集事件数，默认 200，最大 500' },
    },
    output: textOut(),
    async execute(args, exec) {
      const r = await watchThread({
        threadId: args.threadId,
        maxSeconds: args.seconds,
        maxEvents: args.maxEvents,
        signal: exec.signal,
      })
      const head = `观察结束（原因 ${r.reason}，${r.count} 个事件，${Math.round(r.bytes / 1024)}KB，上限 ${r.seconds}s）`
      if (!r.count) return head + '\n没有收到事件（线程可能空闲或已结束）。'
      return head + '\n\n' + r.events.map((e) => `[${e.event}] ${e.data}`).join('\n')
    },
  }))

  for (const t of tools) ctx.tools.register(t)
  return tools.length
}
