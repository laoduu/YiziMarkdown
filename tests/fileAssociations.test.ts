/**
 * 文件关联清单一致性测试。
 *
 * 同一份「Markdown 扩展名」清单散落在四个地方，任何一处漏改都会让用户觉得
 * 「关联了但双击打不开」：
 *   · src-tauri/tauri.conf.json  → 安装包（deb 的 MimeType / macOS Info.plist / NSIS）
 *   · src-tauri/src/main.rs      → Windows 注册表逐个写 HKCU\Software\Classes\.<ext>
 *   · src/components/Sidebar.tsx → 侧栏是否列出这类文件
 *   · 打开对话框 / 模板列表      → 直接复用 main.rs 的 MD_EXTENSIONS
 *
 * 这里只锁前三处（模板与对话框是复用，不单独维护）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(p, 'utf8')

/** 从 `[...]` 源码片段里抽出带引号的字符串 */
const quoted = (source: string): string[] =>
  [...source.matchAll(/["']([^"']+)["']/g)].map((m) => m[1])

const conf = JSON.parse(read('src-tauri/tauri.conf.json')) as {
  bundle: { fileAssociations: Array<{ ext: string[]; mimeType?: string }> }
}
const fromConf = conf.bundle.fileAssociations
  .find((a) => a.mimeType === 'text/markdown')
  ?.ext ?? []

const mdConst = /const MD_EXTENSIONS: &\[&str\] = &\[([^\]]+)\]/.exec(read('src-tauri/src/main.rs'))
const fromRust = mdConst ? quoted(mdConst[1]) : []

const sidebarConst = /const MARKDOWN_EXTS = \[([^\]]+)\]/.exec(read('src/components/Sidebar.tsx'))
// 侧栏还列 .txt / .epub，这里只比 Markdown 一系
const NON_MD = new Set(['.txt', '.epub'])
const fromSidebar = (sidebarConst ? quoted(sidebarConst[1]) : [])
  .filter((ext) => !NON_MD.has(ext))
  .map((ext) => ext.replace(/^\./, ''))

test('Markdown 扩展名清单三处一致（安装包 / Windows 注册表 / 侧栏）', () => {
  assert.ok(fromConf.length > 0, 'tauri.conf.json 里找不到 text/markdown 的 ext 列表')
  assert.ok(fromRust.length > 0, 'main.rs 里找不到 MD_EXTENSIONS')
  assert.ok(fromSidebar.length > 0, 'Sidebar.tsx 里找不到 MARKDOWN_EXTS')
  assert.deepEqual([...fromConf].sort(), [...fromRust].sort())
  assert.deepEqual([...fromSidebar].sort(), [...fromRust].sort())
})

test('清单包含 .md 与 .markdown（常见扩展名不得缺席）', () => {
  for (const ext of ['md', 'markdown']) {
    assert.ok(fromRust.includes(ext), `MD_EXTENSIONS 缺少 ${ext}`)
  }
})
