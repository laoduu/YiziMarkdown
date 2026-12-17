/**
 * 文本形式的工具调用（LongCat 等模型把 propose_edit 写成正文里的 XML）解析。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractTextToolCalls, normalizeTextToolCalls } from '../src/agent/textToolCalls.ts'

test('解析 LongCat XML 工具调用并从正文中剥离', () => {
  const text = `改错段了——第三段是「外婆做饭不看钟」。
<longcat_tool_call>propose_edit
<longcat_arg_key>edits</longcat_arg_key>
<longcat_arg_value>[{"action":"replace","block":"1w2m","reason":"收紧第三段","sentences":[{"id":"1w2m.3","text":"早炊要看雾：雾贴在地面，是晴天。"}]}]</longcat_arg_value>
</longcat_tool_call>`
  const { text: prose, calls } = extractTextToolCalls(text, 'p')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'toolCall')
  assert.equal(calls[0].kind === 'toolCall' ? calls[0].name : '', 'propose_edit')
  assert.equal(calls[0].kind === 'toolCall' ? calls[0].callId : '', 'p_0')
  const args = JSON.parse(calls[0].kind === 'toolCall' ? calls[0].arguments : '{}')
  assert.equal(args.edits[0].action, 'replace')
  assert.equal(args.edits[0].block, '1w2m')
  assert.equal(args.edits[0].sentences[0].id, '1w2m.3')
  assert.match(prose, /第三段是/)
  assert.ok(!prose.includes('<longcat_tool_call'))
  assert.ok(!prose.includes('longcat_arg'))
})

test('支持多个参数键与多个工具调用', () => {
  const text = `<longcat_tool_call>write_document
<longcat_arg_key>document</longcat_arg_key>
<longcat_arg_value>doc2</longcat_arg_value>
<longcat_arg_key>text</longcat_arg_key>
<longcat_arg_value>追加内容</longcat_arg_value>
</longcat_tool_call>
<longcat_tool_call>list_documents</longcat_tool_call>`
  const { calls } = extractTextToolCalls(text, 'x')
  assert.equal(calls.length, 2)
  const first = calls[0]
  assert.equal(first.kind === 'toolCall' ? first.name : '', 'write_document')
  const args = JSON.parse(first.kind === 'toolCall' ? first.arguments : '{}')
  assert.deepEqual(args, { document: 'doc2', text: '追加内容' })
  const second = calls[1]
  assert.equal(second.kind === 'toolCall' ? second.name : '', 'list_documents')
  assert.equal(second.kind === 'toolCall' ? second.arguments : '', '{}')
})

test('普通正文不解析，保持原样', () => {
  const { text, calls } = extractTextToolCalls('普通回答，没有工具调用。')
  assert.equal(text, '普通回答，没有工具调用。')
  assert.deepEqual(calls, [])
})

test('normalizeTextToolCalls 把 done 结果转成 toolCalls，并保留正文', () => {
  const step = normalizeTextToolCalls({
    kind: 'done',
    text: `准备修改。
<longcat_tool_call>propose_edit
<longcat_arg_key>edits</longcat_arg_key>
<longcat_arg_value>[{"action":"delete","block":"b1"}]</longcat_arg_value>
</longcat_tool_call>`,
  }, 't')
  assert.equal(step.kind, 'toolCalls')
  if (step.kind !== 'toolCalls') return
  assert.equal(step.turns.length, 2)
  assert.equal(step.turns[0].kind, 'assistant')
  assert.equal(step.turns[1].kind, 'toolCall')
  assert.equal(step.turns[1].kind === 'toolCall' ? step.turns[1].name : '', 'propose_edit')
})
