// Capy 线程面板：可视化列出线程、查看详情、观察事件、打断、归档
import { loadConfig } from './config.mjs'
import {
  listThreads,
  getThread,
  listMessages,
  archiveThread,
  getBalance,
  interruptThread,
  watchThread,
} from './capy-api.mjs'

const CACHE_MS = 20000
const state = new Map()

function getState() {
  if (!state.has('main')) {
    state.set('main', {
      threadId: null, detail: null, messages: null,
      error: '', archived: '', threads: [], limit: 30, hasMore: false,
      balance: undefined, balanceTone: 'info', watching: false, watchResult: null,
    })
  }
  return state.get('main')
}

const fmt = (s) => (s ? String(s).replace('T', ' ').slice(5, 16) : '—')

export function registerThreadsPanel(ctx) {
  ctx.dshGo.panel('capy-threads-panel', {
    view: (scope, caps) => {
      const en = String(caps?.locale || '').startsWith('en')
      const t = getState()

      // 详情视图
      if (t.threadId) {
        const d = t.detail
        return {
          v: 1,
          type: 'stack',
          title: en ? 'Thread detail' : '线程详情',
          children: [
            { type: 'text', text: d?.id || t.threadId, tone: 'muted' },
            { type: 'keyValue', items: [
              [en ? 'Title' : '标题', d?.title || (en ? '(untitled)' : '(无标题)')],
              [en ? 'Status' : '状态', (d?.status || '…') + (d?.archived ? (en ? ' · archived' : ' · 已归档') : '')],
              [en ? 'Model' : '模型', d?.lastModelId || '—'],
              [en ? 'Updated' : '更新时间', fmt(d?.updatedAt)],
              [en ? 'Pending' : '待处理', d?.ask ? d.ask.key : (en ? 'none' : '无')],
            ] },
            ...(t.messages?.length ? [{
              type: 'list',
              items: t.messages.slice(-8).map((m) => ({
                title: String(m.text || '').slice(0, 60) || '…',
                subtitle: `${m.from} · ${fmt(m.at)}`,
              })),
            }] : []),
            ...(t.watching ? [{ type: 'callout', text: en ? 'Watching event stream…' : '正在观察事件流…', tone: 'info' }] : []),
            ...(t.watchResult?.length ? [{
              type: 'list',
              items: t.watchResult.slice(0, 6).map((e) => ({
                title: `[${e.event}] ${String(e.data).slice(0, 50)}`,
                subtitle: String(e.data).slice(50, 110) || undefined,
              })),
            }] : []),
            { type: 'actions', items: [
              { label: en ? 'Back' : '返回', action: 'back' },
              { label: en ? 'Watch' : '看事件', action: 'watch' },
              { label: en ? 'Stop' : '打断', action: 'interrupt' },
            ] },
            { type: 'actions', items: [
              { label: en ? 'Archive' : '归档', action: 'archive', style: 'primary' },
            ] },
            ...(t.error ? [{ type: 'callout', text: t.error, tone: 'bad' }] : []),
          ],
        }
      }

      // 列表视图
      const items = (t.threads || []).map((x) => ({
        title: (x.title || (en ? '(untitled)' : '(无标题)')).slice(0, 50),
        subtitle: `${x.status}${x.archived ? (en ? ' · archived' : ' · 已归档') : ''} · ${fmt(x.updatedAt)}`,
        trailing: x.id.slice(-6),
        action: { id: 'open', args: { threadId: x.id } },
      }))

      return {
        v: 1,
        type: 'stack',
        title: en ? 'Capy threads' : 'Capy 线程',
        children: [
          { type: 'metric', label: en ? 'Threads' : '线程数', value: String((t.threads || []).length) },
          { type: 'metric', label: en ? 'Balance' : '余额', value: t.balance === null || t.balance === undefined ? '—' : String(t.balance), tone: t.balanceTone || 'info' },
          ...(items.length ? [{ type: 'list', items }] : [{ type: 'callout', text: en ? 'No threads yet.' : '暂无线程。', tone: 'info' }]),
          { type: 'actions', items: [
            { label: en ? 'Refresh' : '刷新', action: 'refresh' },
            ...(t.hasMore ? [{ label: en ? 'Load more' : '加载更多', action: 'more' }] : []),
          ] },
          ...(t.hasMore ? [{ type: 'text', text: en ? `Showing ${t.threads?.length || 0}, more available` : `已显示 ${t.threads?.length || 0} 条，还有更多`, tone: 'muted' }] : []),
          ...(t.error ? [{ type: 'callout', text: t.error, tone: 'bad' }] : []),
          ...(t.archived ? [{ type: 'callout', text: t.archived, tone: 'good' }] : []),
        ],
      }
    },

    data: (scope, emit, caps) => {
      const en = String(caps?.locale || '').startsWith('en')
      let cancelled = false

      const push = async () => {
        const t = getState()
        if (t.threadId) {
          try {
            const [detail, msgs] = await Promise.all([
              getThread({ threadId: t.threadId }),
              listMessages({ threadId: t.threadId, limit: 10 }),
            ])
            if (cancelled) return
            t.detail = detail
            t.messages = msgs
            t.error = ''
          } catch (e) {
            if (cancelled) return
            t.error = e.message.slice(0, 120)
          }
          emit({})
          return
        }
        try {
          const cfg = loadConfig()
          if (!cfg.apiKey) {
            t.error = en ? 'Capy API key not configured.' : '未配置 Capy API Key。'
            emit({}); return
          }
          const want = Math.min(Math.max(t.limit || 30, 1), 100)
          const [threads, bal] = await Promise.all([
            listThreads({ limit: Math.min(want + 1, 100) }),
            getBalance().catch(() => null),
          ])
          if (cancelled) return
          t.hasMore = threads.length > want
          t.threads = t.hasMore ? threads.slice(0, want) : threads
          t.balance = bal?.unlimited ? (en ? 'unlimited' : '不限量') : (bal?.remaining ?? null)
          t.balanceTone = bal?.unlimited ? 'good' : (bal?.remaining === null || bal?.remaining === undefined ? 'warn' : 'good')
          t.error = ''
        } catch (e) {
          if (cancelled) return
          t.error = e.message.slice(0, 120)
        }
        emit({})
      }

      push()
      const timer = setInterval(push, CACHE_MS)
      return () => { cancelled = true; clearInterval(timer) }
    },

    actions: {
      more: async () => {
        const t = getState()
        t.limit = Math.min((t.limit || 30) + 30, 100)
        return { refresh: true }
      },
      refresh: async () => {
        return { refresh: true, toast: '已刷新' }
      },
      open: async (scope, event) => {
        const t = getState()
        const tid = event?.value?.threadId
        if (!tid) return { toast: '缺少线程 id' }
        t.threadId = tid
        t.detail = null
        t.messages = []
        t.watchResult = null
        t.error = ''
        return { refresh: true }
      },
      back: async () => {
        const t = getState()
        t.threadId = null
        t.detail = null
        t.messages = []
        t.watchResult = null
        t.error = ''
        return { refresh: true }
      },
      watch: async () => {
        const t = getState()
        if (!t.threadId) return { toast: '没有选中的线程' }
        t.watching = true
        t.watchResult = null
        try {
          const r = await watchThread({ threadId: t.threadId, maxSeconds: 10 })
          t.watchResult = r.events
          t.watching = false
          return { refresh: true, toast: `收到 ${r.count} 个事件` }
        } catch (e) {
          t.watching = false
          t.error = e.message.slice(0, 120)
          return { refresh: true, toast: '观察失败' }
        }
      },
      interrupt: async () => {
        const t = getState()
        if (!t.threadId) return { toast: '没有选中的线程' }
        try {
          await interruptThread({ threadId: t.threadId })
          return { refresh: true, toast: '已发送打断' }
        } catch (e) {
          t.error = e.message.slice(0, 120)
          return { refresh: true, toast: '打断失败' }
        }
      },
      archive: async () => {
        const t = getState()
        if (!t.threadId) return { toast: '没有选中的线程' }
        try {
          await archiveThread({ threadId: t.threadId })
          const tid = t.threadId
          t.threadId = null
          t.detail = null
          t.messages = []
          t.watchResult = null
          t.archived = `已归档 ${tid.slice(-6)}`
          return { refresh: true, toast: '已归档' }
        } catch (e) {
          t.error = e.message.slice(0, 120)
          return { refresh: true, toast: '归档失败' }
        }
      },
    },
  })
}
