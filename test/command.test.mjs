// 命令解析与多行支持的单测（从 gateway 提取的纯逻辑）
import { test } from 'node:test'
import assert from 'node:assert/strict'

// 与 gateway.mjs 中保持一致的清洗逻辑
function cleanCommand(raw) {
  let body = (raw || '').trim()
    .replace(/^```[a-z]*\n?/i, '')
    .replace(/\n?```$/, '')
    .trim()
  if (!body) return ''
  const kept = body.split('\n').filter((l) => {
    const t = l.trim()
    if (!t) return true
    if (t.startsWith('#')) return true
    if (/^[\u4e00-\u9fa5，。！？、；：""''（）]+$/.test(t)) return false
    return true
  }).join('\n').trim()
  return kept || body
}

test('多行脚本完整保留', () => {
  const input = 'cd /tmp\nls -la\necho done'
  assert.equal(cleanCommand(input), input)
})

test('剥掉 markdown 代码块标记', () => {
  assert.equal(cleanCommand('```bash\nls -la\n```'), 'ls -la')
  assert.equal(cleanCommand('```\necho hi\n```'), 'echo hi')
})

test('纯中文说明行被丢弃，命令保留', () => {
  const input = '先看看目录\nls -la\n这样就完成了'
  assert.equal(cleanCommand(input), 'ls -la')
})

test('shell 注释与空行保留（脚本结构）', () => {
  const input = '# 初始化\nmkdir -p a\n\nls'
  assert.equal(cleanCommand(input), input)
})

test('空输入返回空', () => {
  assert.equal(cleanCommand(''), '')
  assert.equal(cleanCommand('   '), '')
})
