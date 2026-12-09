/**
 * `splitMessages` 把旧的 system/user/assistant 数组拆成 `ai_step` 要的
 * `system` + `turns`。改造前后语义要一致：多条 system 拼成一条，
 * 顺序不变，空白的丢掉。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { splitMessages } from '../src/lib/aiTurns.ts'

test('多条 system 按原顺序拼成一条', () => {
  const { system, turns } = splitMessages([
    { role: 'system', content: '基础提示' },
    { role: 'user', content: '你好' },
    { role: 'system', content: '技能提示' },
    { role: 'system', content: '文档上下文' },
    { role: 'user', content: '改写这段' },
  ])

  assert.equal(system, '基础提示\n\n技能提示\n\n文档上下文')
  assert.deepEqual(turns, [
    { kind: 'user', text: '你好' },
    { kind: 'user', text: '改写这段' },
  ])
})

test('空白 system 不进 system，也不留空 turn', () => {
  const { system, turns } = splitMessages([
    { role: 'system', content: '   ' },
    { role: 'system', content: '' },
    { role: 'user', content: 'hi' },
  ])

  assert.equal(system, null)
  assert.deepEqual(turns, [{ kind: 'user', text: 'hi' }])
})

test('assistant 历史转成 assistant turn，顺序保持', () => {
  const { system, turns } = splitMessages([
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '第二问' },
  ])

  assert.equal(system, null)
  assert.deepEqual(turns, [
    { kind: 'user', text: '第一问' },
    { kind: 'assistant', text: '第一答' },
    { kind: 'user', text: '第二问' },
  ])
})

test('内联 AI 的典型形状：system + user，没有历史', () => {
  const { system, turns } = splitMessages([
    { role: 'system', content: '只输出改写后的 Markdown' },
    { role: 'user', content: '指令：润色\n\n待处理内容：\n"""\n原文\n"""' },
  ])

  assert.equal(system, '只输出改写后的 Markdown')
  assert.equal(turns.length, 1)
  assert.equal(turns[0].kind, 'user')
})

test('全空数组给出 null 与空 turns', () => {
  assert.deepEqual(splitMessages([]), { system: null, turns: [] })
})
