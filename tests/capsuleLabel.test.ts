/**
 * 对话输入区「文本胶囊」可见文案（src/lib/capsuleLabel.ts）。
 *
 * 回归背景：输入区 `.ai-chat-editor` 是 `white-space: pre-wrap`，选中文本里的换行
 * 会让胶囊内部真换行、把胶囊撑成多行（首行短的选段最明显）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { capsuleLabel } from '../src/lib/capsuleLabel.ts'

test('换行 / 制表符 / 连续空格压成单个空格', () => {
  const flat = (s: string) => capsuleLabel(s, 100)
  assert.equal(flat('# 标题\n\n正文第一段'), '# 标题 正文第一段')
  assert.equal(flat('a\t\tb   c'), 'a b c')
  assert.equal(flat('  \n  前导与尾随  \n '), '前导与尾随')
})

test('空内容返回空串（不留一个孤立空格）', () => {
  assert.equal(capsuleLabel(''), '')
  assert.equal(capsuleLabel('   \n\t '), '')
})

test('超过上限时按压平后的文本截断并加省略号（默认 8 字符）', () => {
  const long = 'x'.repeat(80)
  const out = capsuleLabel(long)
  assert.equal(out, 'x'.repeat(8) + '…')
  assert.equal(capsuleLabel('短文本'), '短文本')
  assert.equal(capsuleLabel('一二三四五六七八九十'), '一二三四五六七八…')
  assert.equal(capsuleLabel(long, 5), 'xxxxx…')
})

test('截断后的文案里不会残留换行', () => {
  const out = capsuleLabel('第一行很短\n' + '长正文'.repeat(20), 10)
  assert.ok(!out.includes('\n'))
  assert.equal(out, '第一行很短 长正文长…')
})
