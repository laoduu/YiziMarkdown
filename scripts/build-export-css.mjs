/**
 * 生成 HTML / PDF 标准导出专用的基础样式表。
 *
 * globals.css 同时包含应用界面样式（侧栏、工具栏、AI 面板、设置弹窗等）与正文排版样式；
 * 导出页只需要正文相关的部分。这里按 section 标题抽取所需段落，生成
 * src/styles/export-base.css，再由 Vite + Tailwind 处理。
 *
 * 用法：
 *   node scripts/build-export-css.mjs          # 重新生成
 *   node scripts/build-export-css.mjs --check  # 只检查是否与 globals.css 同步（构建门禁用）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sourceFile = path.join(root, 'src/styles/globals.css')
const targetFile = path.join(root, 'src/styles/export-base.css')

const KEEP_SECTIONS = new Set([
  '主题变量定义',
  '基础样式',
  '主编辑区',
  '选择高亮 - 使用主题色背景，保持文字可读',
  '焦点样式',
  '编辑器内容样式',
  '任务列表',
  'KaTeX 溢出修复',
  '任务列表（markdown-it-task-lists）',
  '[toc] 目录',
  '提示块 `> [!NOTE]`',
])

const HEADER_RE = /^\/\* =+ (.+?) =+ \*\/$/

export function buildExportBaseCss(source) {
  const lines = source.split(/\r?\n/)
  const out = [
    '/* 自动生成，请勿手改：node scripts/build-export-css.mjs */',
    '/* 来源：src/styles/globals.css，只保留正文排版与导出页需要的段落 */',
  ]
  let current = null
  let keep = true
  for (const line of lines) {
    const m = line.match(HEADER_RE)
    if (m) {
      current = m[1]
      keep = KEEP_SECTIONS.has(current)
      if (keep) out.push(line)
      continue
    }
    // 第一个 section 之前是 @tailwind 指令等前言；导出页不需要通用工具类
    // （prose / prose-lg 在 components 层），去掉 utilities 可再省约 25 KB。
    if (current === null) {
      if (line.trim() !== '@tailwind utilities;') out.push(line)
    } else if (keep) out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n') + '\n'
}

const source = fs.readFileSync(sourceFile, 'utf8')
const generated = buildExportBaseCss(source)
const check = process.argv.includes('--check')

if (check) {
  const current = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8') : ''
  if (current !== generated) {
    console.error('src/styles/export-base.css 已过期，请运行：node scripts/build-export-css.mjs')
    process.exit(1)
  }
  console.log(`export-base.css 已同步（${generated.length} 字符）`)
} else {
  fs.writeFileSync(targetFile, generated, 'utf8')
  console.log(`已生成 src/styles/export-base.css（${generated.length} 字符）`)
}
