/**
 * 导出文档组装（`src/lib/exportHtml.ts`）的回归测试。
 *
 * 钉住 0.3.5 里 PDF 导出的两条硬要求：
 * 1. **预览的排版现场必须搬进导出文档** —— 字体/字号/行高/列宽在预览里是内联在
 *    `.editor-content` 上的，设置变量在 `<html style>` 上；漏搬就退回主题默认字体字号。
 * 2. **纸面一律白底、暗色主题按亮色配色导出** —— PDF 不铺主题底色（与 Word 一致），
 *    因此打印时要去掉 `dark` 类，否则主题暗色变量会让正文变成浅色字。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { buildExportHtml, filterExportRootStyle } from '../src/lib/exportHtml.ts'

const base = {
  css: { base: '/* base */', math: '/* math */', theme: '/* theme */', user: '/* user */', outline: '/* outline */', reader: '/* reader */' },
  bodyHtml: '<h1 id="t">标题</h1>',
  bodyClass: 'editor-content prose prose-lg max-w-none theme-tech dark',
  bodyStyle: 'font-family: var(--font-preview); font-size: 20px; line-height: 2; max-width: 900px;',
  rootStyle: '--font-preview: MiSans, "Microsoft YaHei"; --preview-font-size: 20px;',
  theme: 'tech',
  isDark: true,
}

// ---------- 预览现场 ----------

test('把 <html> 上的 CSS 变量原样带进导出文档（设置面板的字体/字号不至于丢失）', () => {
  const html = buildExportHtml({ ...base, print: true })
  assert.match(html, /<html class="theme-tech"[^>]* style="--font-preview/)
  assert.match(html, /--preview-font-size: 20px;/)
  // 属性里的引号必须转义，否则 style 属性会被截断
  assert.match(html, /&quot;Microsoft YaHei&quot;/)
  assert.doesNotMatch(html, /style="[^"]*"Microsoft YaHei"/)
})

test('根元素内联样式去掉游标 data URL，避免 <meta charset> 被挤出前 1024 字节', () => {
  const style = "--font-preview: 'MiSans'; --cursor-text: url(\"data:image/svg+xml;utf8,%3Csvg%3E\") 6 13, text; --preview-font-size: 20px; --cursor-arrow: url(data:image/svg+xml;base64,AAAA) 4 4, default;"
  const filtered = filterExportRootStyle(style)
  assert.equal(filtered, "--font-preview: 'MiSans'; --preview-font-size: 20px;")
  const html = buildExportHtml({ ...base, rootStyle: style })
  const htmlTag = html.match(/<html[^>]*>/)?.[0] || ''
  assert.doesNotMatch(htmlTag, /--cursor-/)
  assert.ok(htmlTag.length < 400)
  // charset 声明必须落在文档前 1024 字节内
  assert.ok(html.indexOf('<meta charset="utf-8">') < 1024)
})

test('主题变量选择器兼容 <html> class 被清除的查看器，并给不支持 color-mix 的引擎兜底', () => {
  const html = buildExportHtml({
    ...base,
    css: { ...base.css, theme: ':root.theme-tech { --editor-bg: #111; } :root.theme-tech.dark { --editor-bg: #000; }' },
  })
  assert.match(html, /html\.theme-tech, body\.theme-tech \{ --editor-bg: #111; \}/)
  assert.match(html, /html\.theme-tech\.dark, body\.theme-tech\.dark \{ --editor-bg: #000; \}/)
  assert.doesNotMatch(html, /:root\.theme-tech/)
  assert.match(html, /@supports not \(color: color-mix\(in srgb, red 10%, blue\)\)\{\.theme-tech\{--toc-bg:var\(--editor-surface\)/)
})

test('没有公式时不注入 KaTeX 样式（370 KB 字体样式不再进入普通文档）', () => {
  const withoutMath = buildExportHtml({ ...base, css: { ...base.css, math: '' } })
  assert.doesNotMatch(withoutMath, /<style>\/\* math \*\/<\/style>/)
  const withMath = buildExportHtml(base)
  assert.match(withMath, /<style>\/\* math \*\/<\/style>/)
})

test('把预览正文元素的内联样式带到导出正文（字号/行高/列宽与预览一致）', () => {
  const html = buildExportHtml({ ...base, print: true })
  assert.match(html, /<div class="editor-content prose prose-lg max-w-none theme-tech dark" style="font-family: var\(--font-preview\); font-size: 20px; line-height: 2; max-width: 900px;">/)
  assert.match(html, /<h1 id="t">标题<\/h1>/)
})

test('主题类同时落在 html 与 body 上（主题选择器两种写法都能命中）', () => {
  const html = buildExportHtml({ ...base })
  assert.match(html, /<html class="theme-tech dark"/)
  assert.match(html, /<body class="theme-tech dark">/)
})

test('目录边框开关关闭时，导出文档带上 toc-frame-off', () => {
  const html = buildExportHtml({ ...base, tocFrame: false })
  assert.match(html, /<html class="theme-tech dark toc-frame-off"/)
  assert.match(html, /<body class="theme-tech dark toc-frame-off">/)
  // 不传 / true 时保持主题默认带框
  const on = buildExportHtml({ ...base, tocFrame: true })
  assert.doesNotMatch(on, /toc-frame-off/)
})

test('代码块行号开关会带到导出文档的根类', () => {
  const html = buildExportHtml({ ...base, codeBlockLineNumbers: true })
  assert.match(html, /<html class="theme-tech dark code-block-line-numbers"/)
  assert.match(html, /<body class="theme-tech dark code-block-line-numbers">/)
  const off = buildExportHtml({ ...base, codeBlockLineNumbers: false })
  assert.doesNotMatch(off, /code-block-line-numbers/)
})

test('静态 HTML 导出隐藏目录右上角开关（没有可用的点击处理器）', () => {
  const html = buildExportHtml({ ...base })
  assert.match(html, /\.toc-frame-actions\{display:none!important\}/)
})

test('打印时去掉 dark 类：暗色主题按主题自己的亮色配色导出（与 Word 一致）', () => {
  const html = buildExportHtml({ ...base, print: true })
  assert.match(html, /<html class="theme-tech"/)
  assert.match(html, /<body class="theme-tech">/)
  assert.doesNotMatch(html, /<html class="theme-tech dark"/)
  assert.doesNotMatch(html, /<body class="theme-tech dark">/)
})

// ---------- 打印样式（PDF） ----------

test('打印去掉页面背景与页面边框（主题把正文做成"卡片"时也不上纸）', () => {
  const html = buildExportHtml({ ...base, print: true })
  // 液态玻璃 Prism / Facebook 这类主题给 .editor-content 加了渐变底 + 圆角 + box-shadow 描边
  assert.match(html, /\.editor-content\{[^}]*background:none!important/)
  assert.match(html, /box-shadow:none!important/)
  assert.match(html, /border:none!important/)
  assert.match(html, /border-radius:0!important/)
  // 只清容器：代码块/表头/引用的局部底色还靠 print-color-adjust 照常打印
  assert.match(html, /print-color-adjust:exact/)
})

test('打印一律白底：亮色主题不铺主题底色，暗色主题也不印深色纸面', () => {
  const html = buildExportHtml({ ...base, print: true })
  assert.match(html, /html,body\{[^}]*background:#fff!important/)
  // 不能再用主题底色当纸面背景
  assert.doesNotMatch(html, /background(-color)?:\s*var\(--editor-bg\)/)
  // 但代码块/表头/引用的**局部**底色仍要照实打印
  assert.match(html, /print-color-adjust:exact/)
})

test('打印用 A4 + 18mm 页边距，与 Rust 侧 PrintSettings 保持一致', () => {
  const html = buildExportHtml({ ...base, print: true })
  assert.match(html, /@page\{size:A4;margin:18mm\}/)
})

test('打印有分页保护：标题不落页尾、代码/表格/公式不跨页断开', () => {
  const html = buildExportHtml({ ...base, print: true })
  assert.match(html, /break-after:avoid/)
  assert.match(html, /\.editor-content pre,\.editor-content table,\.editor-content blockquote/)
  assert.match(html, /break-inside:avoid/)
  assert.match(html, /display:table-header-group/)
})

test('打印时隐藏预览里的悬浮控件，并让代码块长行折行（纸面上没有横向滚动条）', () => {
  const html = buildExportHtml({ ...base, print: true })
  assert.match(html, /\.code-block-actions,\.code-block-lang,\.code-block-lang-input\{display:none!important\}/)
  assert.match(html, /white-space:pre-wrap!important/)
})

test('PDF 不带大纲侧栏，也不注入大纲样式', () => {
  const outline = { title: '目录', items: [{ level: 1, id: 't', text: '标题' }] }
  const html = buildExportHtml({ ...base, print: true, outline })
  assert.doesNotMatch(html, /export-toc/)
  assert.doesNotMatch(html, /\/\* outline \*\//)
})

// ---------- 独立 HTML ----------

test('HTML 导出带大纲侧栏、外壳和阅读 UI，且不做打印专属设置', () => {
  const outline = { title: '目录', items: [{ level: 2, id: 't', text: '标题' }] }
  const html = buildExportHtml({ ...base, outline })
  assert.match(html, /<nav class="export-toc" id="export-toc"/)
  assert.match(html, /<div class="export-toc-title">目录<\/div>/)
  assert.match(html, /class="export-toc-body"/)
  assert.match(html, /<a href="#t" style="--lv:2">标题<\/a>/)
  assert.match(html, /tocActiveId/)
  assert.match(html, /\.export-toc a\.is-active\{[^}]*box-shadow:inset 2px 0 0 var\(--editor-accent\)/)
  assert.match(html, /class="export-shell"/)
  assert.match(html, /class="export-main"/)
  assert.match(html, /class="export-readerbar"/)
  assert.match(html, /id="export-search"/)
  assert.match(html, /class="export-brand"/)
  assert.match(html, /\/\* outline \*\//)
  assert.match(html, /\/\* reader \*\//)
  assert.doesNotMatch(html, /@page\{size:A4/)
  // 屏幕导出同样要解开应用 UI 的视口锁定，否则文档高度锁死、无法滚动
  assert.match(html, /html,body\{height:auto!important;overflow:visible!important\}/)
})

test('HTML 导出补 viewport / title / generator / OG，手机不会按桌面宽度缩小', () => {
  const outline = { title: '目录', items: [{ level: 2, id: 't', text: '标题' }] }
  const html = buildExportHtml({
    ...base,
    outline,
    title: '测试文档',
    description: '这是一段摘要',
    lang: 'zh-CN',
  })
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">/)
  assert.match(html, /<html class="theme-tech dark" lang="zh-CN"/)
  assert.match(html, /<title>测试文档 · YiziMarkdown<\/title>/)
  assert.match(html, /<meta name="generator" content="YiziMarkdown">/)
  assert.match(html, /<meta name="description" content="这是一段摘要">/)
  assert.match(html, /<meta property="og:title" content="测试文档">/)
  assert.match(html, /<meta property="og:site_name" content="YiziMarkdown">/)
})

test('HTML 导出品牌 footer 只保留 YiziMarkdown 文本链接', () => {
  const html = buildExportHtml({ ...base, title: '测试', lang: 'zh-CN' })
  assert.match(html, /<footer class="export-brand"><a [^>]*>YiziMarkdown<\/a><\/footer>/)
  assert.match(html, /https:\/\/md\.yizigpt\.com\/\?utm_source=html_export/)
  assert.match(html, /rel="noopener noreferrer"/)
  assert.doesNotMatch(html, /export-brand-mark|export-brand-tagline|免费开源/)
})

test('打印 / PDF 不出现搜索、工具栏、品牌 footer 和 reader CSS', () => {
  const html = buildExportHtml({ ...base, print: true, title: '测试' })
  assert.doesNotMatch(html, /class="export-readerbar"/)
  assert.doesNotMatch(html, /id="export-search"/)
  assert.doesNotMatch(html, /class="export-brand"/)
  assert.doesNotMatch(html, /\/\* reader \*\//)
  assert.doesNotMatch(html, /meta name="viewport"/)
})

test('没有标题时不生成空大纲', () => {
  const html = buildExportHtml({ ...base, outline: { title: '目录', items: [] } })
  assert.doesNotMatch(html, /id="export-toc"/)
  assert.doesNotMatch(html, /data-action="toc"/)
})

// ---------- 转义 ----------

test('正文内的尖括号/& 不被二次转义（正文本身已是 HTML）', () => {
  const html = buildExportHtml({ ...base, print: true, bodyHtml: '<p>a &amp; b &lt;c&gt;</p>' })
  assert.match(html, /<p>a &amp; b &lt;c&gt;<\/p>/)
})

test('HTML 导出移动端 CSS 保留 900px 断点、阅读工具栏与品牌样式', () => {
  const css = fs.readFileSync('src/styles/export-reader.css', 'utf8')
  assert.match(css, /@media \(max-width: 900px\)/)
  assert.match(css, /\.export-readerbar/)
  assert.match(css, /\.export-brand/)
  assert.match(css, /font-size: max\(17px, var\(--preview-font-size, 20px\)\) !important/)
})

test('阅读工具栏统一底部居中，移动端搜索框限制为视口宽度百分比', () => {
  const css = fs.readFileSync('src/styles/export-reader.css', 'utf8')
  const bar = css.match(/\.export-readerbar \{[\s\S]*?\}/)?.[0] || ''
  assert.match(bar, /left: var\(--export-main-center, 50%\)/)
  assert.match(bar, /right: auto/)
  assert.match(bar, /transform: translateX\(-50%\)/)
  assert.match(bar, /max-width: calc\(100vw - 24px\)/)
  assert.match(css, /\.export-readerbar button \{[\s\S]*?width: 40px/)
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.export-readerbar button \{[^}]*width: 44px/)
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.export-search \{[^}]*width: 92vw/)
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.export-search \{[^}]*max-width: 560px/)
  // 工具栏 / 搜索框以右侧正文列为中心，而不是整个视口
  const search = css.match(/\.export-search \{[\s\S]*?\}/)?.[0] || ''
  assert.match(search, /left: var\(--export-main-center, 50%\)/)
  assert.match(search, /max-width: var\(--export-main-width, calc\(100vw - 32px\)\)/)
})

test('标准导出桌面端底部为固定工具栏留出空间，品牌链接不被遮挡', () => {
  const tocCss = fs.readFileSync('src/styles/export-toc.css', 'utf8')
  assert.match(tocCss, /\.export-shell \{[\s\S]*?padding: 24px 24px calc\(96px \+ env\(safe-area-inset-bottom\)\)/)
})

test('标准导出脚本按右侧正文列计算工具栏居中位置', () => {
  const html = buildExportHtml({ ...base, title: '测试', lang: 'zh-CN' })
  assert.match(html, /--export-main-center/)
  assert.match(html, /--export-main-width/)
  assert.match(html, /syncExportLayout/)
  assert.match(html, /ResizeObserver/)
})

test('HTML 导出脚本强制外部链接在新窗口打开', () => {
  const html = buildExportHtml({ ...base, title: '测试', lang: 'zh-CN' })
  assert.match(html, /isExternalHref/)
  assert.match(html, /setAttribute\('target', '_blank'\)/)
  assert.match(html, /setAttribute\('rel', 'noopener noreferrer'\)/)
  assert.match(html, /window\.open\(href, '_blank', 'noopener,noreferrer'\)/)
  // 老版 X5 / WebView 的兼容兜底
  assert.match(html, /webkitMatchesSelector/)
})

test('微信兼容模式：无脚本、无浮动工具栏，静态目录与回到顶部内联样式', () => {
  const outline = { title: '目录', items: [{ level: 1, id: 't', text: '标题' }] }
  const html = buildExportHtml({
    ...base,
    compat: true,
    compatPalette: {
      bg: '#f2fafb', text: '#132522', accent: '#0e7884', surface: '#e2f4f6', border: '#c9e8ea',
      secondaryText: '#2f6b6f', fontFamily: 'MiSans, sans-serif', fontMono: 'Consolas, monospace', isDark: false,
    },
    bodyStyle: 'font-family:MiSans, sans-serif;font-size:20px;background-color:#f2fafb;color:#132522;',
    outline,
    title: '测试文档',
    lang: 'zh-CN',
  })
  assert.match(html, /<details style="[^"]*"><summary[^>]*>目录<\/summary>/)
  assert.match(html, /href="#t"/)
  assert.match(html, /href="#export-top"/)
  assert.match(html, /https:\/\/md\.yizigpt\.com\/\?utm_source=html_export/)
  assert.match(html, /target="_blank" rel="noopener noreferrer" style="[^"]*">YiziMarkdown<\/a>/)
  assert.match(html, /background-color:#f2fafb/)
  assert.doesNotMatch(html, /export-readerbar/)
  assert.doesNotMatch(html, /export-search/)
  assert.doesNotMatch(html, /<script/)
  assert.doesNotMatch(html, /<style>/)
  assert.match(html, /yizimarkdown-export-version" content="3"/)
})

test('目录过长时限制高度并在卡片内滚动，不一路顶到页面底部', () => {
  const css = fs.readFileSync('src/styles/export-toc.css', 'utf8')
  assert.match(css, /max-height: min\(58vh, calc\(100vh - var\(--toc-top, 96px\) - 32px\), 480px\)/)
  assert.match(css, /\.export-toc-body \{[\s\S]*overflow-y: auto/)
  assert.match(css, /\.export-toc a\.is-active/)
  assert.match(css, /position: sticky/)
})
