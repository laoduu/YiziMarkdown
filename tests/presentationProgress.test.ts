/**
 * 演示进度记忆的单元测试。
 *
 * 用 Node 内置测试运行器（无需依赖）：
 *   npm test
 *
 * 覆盖点：
 * - 文档身份 → 键（远程优先 / 路径归一化 / 无路径退回 tab id）
 * - 存取往返、坏数据容错
 * - 「值不值得续播」与页数变化后的夹取
 * - 过期记录在保存时清理
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PROGRESS_STORAGE_PREFIX,
  PROGRESS_MAX_AGE_MS,
  presentationProgressKey,
  parsePresentationProgress,
  hasResumableProgress,
  clampPresentationProgress,
  loadPresentationProgress,
  savePresentationProgress,
  clearPresentationProgress,
  type ProgressStorage,
} from '../src/lib/presentationProgress.ts'

/** 内存版 Storage：Node 里没有 localStorage，用这个模拟 */
function memoryStorage(seed: Record<string, string> = {}): ProgressStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed))
  return {
    data,
    get length() { return data.size },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v) },
    removeItem: (k: string) => { data.delete(k) },
  }
}

test('presentationProgressKey 远程优先、路径归一化', () => {
  assert.equal(
    presentationProgressKey({ filePath: 'C:\\cache\\a.md', remote: { path: '/Notes/a.md' } }),
    'remote:/Notes/a.md',
  )
  assert.equal(
    presentationProgressKey({ filePath: 'C:\\Docs\\lesson.md' }),
    'file:C:/Docs/lesson.md',
  )
  // 尾部反斜杠 / 多余斜杠归一到同一条记录
  assert.equal(
    presentationProgressKey({ filePath: 'C:\\Docs\\lesson.md\\' }),
    presentationProgressKey({ filePath: 'C:/Docs/lesson.md/' }),
  )
})

test('presentationProgressKey 无路径时退回 tab id，完全无身份返回 null', () => {
  assert.equal(presentationProgressKey({ id: 'tab-1', filePath: null }), 'tab:tab-1')
  assert.equal(presentationProgressKey({ filePath: '   ' }), null)
  assert.equal(presentationProgressKey(null), null)
})

test('save / load 往返，并按前缀隔离', () => {
  const storage = memoryStorage()
  const progress = { index: 4, fragment: 2, total: 12, updatedAt: 1700000000000 }
  savePresentationProgress('file:/a.md', progress, storage)
  assert.deepEqual(loadPresentationProgress('file:/a.md', storage), progress)
  assert.equal(loadPresentationProgress('file:/b.md', storage), null)
  assert.ok(storage.data.has(`${PROGRESS_STORAGE_PREFIX}file:/a.md`))
})

test('坏数据当作没有进度', () => {
  const storage = memoryStorage({ [`${PROGRESS_STORAGE_PREFIX}k`]: '{oops' })
  assert.equal(loadPresentationProgress('k', storage), null)
  assert.equal(parsePresentationProgress('null'), null)
  assert.equal(parsePresentationProgress('"x"'), null)
  // 字段类型不对时收敛为 0，而不是抛错
  assert.deepEqual(parsePresentationProgress('{"index":"3","fragment":-1,"total":5}'), {
    index: 0, fragment: 0, total: 5, updatedAt: 0,
  })
})

test('只在真正讲了一半时提示续播', () => {
  assert.equal(hasResumableProgress(null), false)
  assert.equal(hasResumableProgress({ index: 0, fragment: 0, total: 9, updatedAt: 0 }), false)
  assert.equal(hasResumableProgress({ index: 0, fragment: 2, total: 9, updatedAt: 0 }), true)
  assert.equal(hasResumableProgress({ index: 3, fragment: 0, total: 9, updatedAt: 0 }), true)
})

test('页数变少时夹回最后一页并清掉片段进度', () => {
  const saved = { index: 9, fragment: 3, total: 12, updatedAt: 1 }
  assert.deepEqual(clampPresentationProgress(saved, 20), { ...saved, total: 20 })
  assert.deepEqual(clampPresentationProgress(saved, 5), {
    index: 4, fragment: 0, total: 5, updatedAt: 1,
  })
  assert.deepEqual(clampPresentationProgress(saved, 0), {
    index: 0, fragment: 0, total: 0, updatedAt: 1,
  })
})

test('clear 删除对应的键', () => {
  const storage = memoryStorage()
  savePresentationProgress('k', { index: 2, fragment: 0, total: 5, updatedAt: 1 }, storage)
  clearPresentationProgress('k', storage)
  assert.equal(loadPresentationProgress('k', storage), null)
})

test('保存时清理过期与损坏的记录，不碰其他键', () => {
  const now = 1_800_000_000_000
  const storage = memoryStorage({
    'other-key': 'keep-me',
    [`${PROGRESS_STORAGE_PREFIX}old`]: JSON.stringify({ index: 3, fragment: 0, total: 9, updatedAt: now - PROGRESS_MAX_AGE_MS - 1 }),
    [`${PROGRESS_STORAGE_PREFIX}fresh`]: JSON.stringify({ index: 1, fragment: 0, total: 9, updatedAt: now - 1000 }),
    [`${PROGRESS_STORAGE_PREFIX}broken`]: 'not-json',
  })
  savePresentationProgress('new', { index: 1, fragment: 0, total: 9, updatedAt: now }, storage)
  assert.equal(storage.data.has(`${PROGRESS_STORAGE_PREFIX}old`), false)
  assert.equal(storage.data.has(`${PROGRESS_STORAGE_PREFIX}broken`), false)
  assert.equal(storage.data.has(`${PROGRESS_STORAGE_PREFIX}fresh`), true)
  assert.equal(storage.data.get('other-key'), 'keep-me')
  assert.ok(storage.data.has(`${PROGRESS_STORAGE_PREFIX}new`))
})
