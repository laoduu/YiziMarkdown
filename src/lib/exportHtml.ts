/**
 * 将当前文档导出为 HTML / PDF 打印版。
 *
 * 为什么要把这块单独拆出来：
 *   · 导出、预览、PDF 共用同一套排版，但用户看不到导出结果，只能靠测试；
 *   · 把 CSS / 文档元信息 / 屏幕版 UI 集中在这里，测试可以覆盖。
 *
 * 屏幕版和打印版是两个不同的东西：
 *   · HTML（屏幕）：响应式外壳、目录抽屉、页面搜索、阅读工具栏、品牌 footer、OG 元数据；
 *   · PDF / 打印：纯内容 + 打印分页规则，不出现搜索/工具栏/品牌 footer。
 */

import { EXPORT_SCREEN_SCRIPT } from './exportHtmlScript.ts'
import type { ThemePalette } from './themePalette.ts'

export interface ExportOutlineItem {
  level: number
  id: string
  text: string
}

export interface ExportDocInput {
  /** 完整文档样式（预览同源：同一份 id 的样式元素） */
  css: {
    /** globals.css（含 Tailwind prose / 编辑器排版） */
    base: string
    /** KaTeX（字体已内联，避免外部资源） */
    math: string
    /** 当前主题 CSS */
    theme: string
    /** 用户自定义 CSS */
    user: string
    /** 目录卡片样式（仅 HTML 用得上） */
    outline: string
    /** 屏幕阅读 UI：搜索、工具栏、品牌 footer、移动端（仅 HTML） */
    reader: string
  }
  /** 预览的文档 innerHTML；图片已转 data URL */
  bodyHtml: string
  /** 预览根元素的 class（theme-x / prose / max-w-none） */
  bodyClass: string
  /** 预览根元素的行内样式（字体、字号、行高、最大宽度） */
  bodyStyle: string
  /** `<html>` 的行内样式（主题变量 --font-preview / --preview-font-size 等） */
  rootStyle: string
  /** 文档标题（用于 <title> / OG） */
  title?: string
  /** 文档摘要（用于 description / OG） */
  description?: string
  /** BCP 47 语言标签，如 zh-CN / en */
  lang?: string
  /** 主题 id，不加 theme- 前缀 */
  theme: string
  /** 当前是否暗色 */
  isDark: boolean
  /** 目录；省略或空数组时不生成 */
  outline?: { title: string; items: ExportOutlineItem[] }
  /** true = PDF / 打印版 */
  print?: boolean
  /** [toc] 边框/背景开关 */
  tocFrame?: boolean
  /** 代码行号开关 */
  codeBlockLineNumbers?: boolean
  /** 微信兼容模式：逐元素内联样式、无脚本、静态目录 */
  compat?: boolean
  /** 兼容模式使用的实色主题（由 renderExportBody 读取） */
  compatPalette?: ThemePalette
}

function attr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function text(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * 过滤根元素内联样式里的游标变量。
 *
 * 应用会把自绘光标的 SVG data URL 写进 `<html style>`，单个值可达数百字节；
 * 导出 HTML 不需要这些光标，留着会把 `<meta charset>` 推到文件 1024 字节之后
 * （浏览器只预扫描前 1024 字节，微信等内置查看器可能因此按 GBK 解码）。
 */
export function filterExportRootStyle(style: string): string {
  if (!style) return ''
  const out: string[] = []
  let start = 0
  let quote = ''
  let depth = 0
  for (let i = 0; i <= style.length; i++) {
    const ch = i < style.length ? style[i] : ';'
    if (quote) {
      if (ch === quote && style[i - 1] !== '\\') quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue }
    if (ch !== ';' || depth > 0) continue
    const decl = style.slice(start, i).trim()
    start = i + 1
    if (!decl) continue
    const colon = decl.indexOf(':')
    const prop = colon >= 0 ? decl.slice(0, colon).trim() : ''
    if (prop.startsWith('--cursor-')) continue
    out.push(decl)
  }
  if (!out.length) return ''
  return out.join('; ') + (/;\s*$/.test(style) ? ';' : '')
}

const BRAND_URL =
  'https://md.yizigpt.com/?utm_source=html_export&utm_medium=document&utm_campaign=shared_doc'

/**
 * 打印版：A4 / 18mm 页边距，与 Rust 侧 PrintToPdf 的 PrintSettings 对齐。
 * 打印时强制白纸 + 去掉屏幕版外壳，搜索/品牌/工具栏不会进入 PDF。
 */
const PRINT_CSS = [
  '@page{size:A4;margin:18mm}',
  'html,body{height:auto!important;overflow:visible!important;background:#fff!important;color:var(--editor-text);-webkit-print-color-adjust:exact;print-color-adjust:exact}',
  '.editor-content{padding:0!important;max-width:none!important;margin:0!important;height:auto!important;background:none!important;border:none!important;box-shadow:none!important;outline:none!important;border-radius:0!important}',
  '.code-block-actions,.code-block-lang,.code-block-lang-input{display:none!important}',
  '.editor-content pre,.editor-content pre code{overflow:visible!important;white-space:pre-wrap!important;overflow-wrap:anywhere}',
  '.editor-content h1,.editor-content h2,.editor-content h3,.editor-content h4,.editor-content h5,.editor-content h6{break-after:avoid;page-break-after:avoid;break-inside:avoid}',
  '.editor-content pre,.editor-content table,.editor-content blockquote,.editor-content figure,.editor-content img,.editor-content .katex-display{break-inside:avoid;page-break-inside:avoid}',
  '.editor-content tr,.editor-content li{break-inside:avoid}',
  '.editor-content p{orphans:3;widows:3}',
  '.editor-content thead{display:table-header-group}',
].join('')

const SCREEN_CSS = [
  'html,body{height:auto!important;overflow:visible!important}',
  'html,body{width:auto!important;-webkit-text-size-adjust:100%!important;text-size-adjust:100%!important}',
  '.toc-frame-actions{display:none!important}',
  // 目录当前章节：把关键样式再放进最后的 SCREEN_CSS，避免 ?inline CSS 在 dev HMR
  // 下没有刷新时，脚本已经加了 is-active 类但页面上看不到任何高亮。
  '.export-toc a.is-active{background:var(--editor-hover)!important;background:color-mix(in srgb,var(--editor-accent) 12%,var(--editor-hover))!important;color:var(--editor-text)!important;font-weight:500!important;box-shadow:inset 2px 0 0 var(--editor-accent)!important}',
].join('')

const ICON_SEARCH =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>'
const ICON_TOC =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M4 6h16M4 12h16M4 18h10"/></svg>'
const ICON_UP =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m6 15 6-6 6 6"/></svg>'
const ICON_DOWN =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"/></svg>'
const ICON_CLOSE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="m6 6 12 12M18 6 6 18"/></svg>'
const ICON_TOP =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 19V5M5 12l7-7 7 7"/></svg>'
const ICON_SUN =
  '<svg class="export-icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/></svg>'
const ICON_MOON =
  '<svg class="export-icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20 14.5A7.5 7.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z"/></svg>'

function labelsFor(lang: string) {
  const isZh = lang.toLowerCase().startsWith('zh')
  return isZh
    ? {
        search: '搜索全文…',
        toc: '目录',
        close: '关闭',
        prev: '上一个',
        next: '下一个',
        top: '回到顶部',
        theme: '切换明暗',
        fontUp: '增大字号',
        fontDown: '减小字号',
        toolbar: '阅读工具',
      }
    : {
        search: 'Search…',
        toc: 'Contents',
        close: 'Close',
        prev: 'Previous',
        next: 'Next',
        top: 'Back to top',
        theme: 'Toggle theme',
        fontUp: 'Increase font size',
        fontDown: 'Decrease font size',
        toolbar: 'Reading tools',
      }
}

function buildCompatToc(title: string, items: ExportOutlineItem[], p: ThemePalette): string {
  const links = items
    .map((it) => `<div style="margin:4px 0 4px ${Math.max(0, it.level - 1) * 14}px;line-height:1.6"><a href="#${attr(it.id)}" style="color:${attr(p.accent)};text-decoration:none;font-family:${attr(p.fontFamily)};font-size:14px">${text(it.text)}</a></div>`)
    .join('')
  return `<details style="margin:0 0 24px;padding:10px 14px;border:1px solid ${attr(p.border)};border-radius:8px;background-color:${attr(p.surface)};color:${attr(p.text)};font-family:${attr(p.fontFamily)};font-size:14px"><summary style="cursor:pointer;font-weight:600;color:${attr(p.accent)}">${text(title)}</summary><div style="margin-top:8px">${links}</div></details>`
}

export function buildExportHtml(input: ExportDocInput): string {
  const { css, print } = input
  const lang = input.lang?.trim() || 'zh-CN'
  const ui = labelsFor(lang)
  const title = input.title?.trim() || 'YiziMarkdown'
  const description = input.description?.trim() || ''
  const outlineItems = input.outline?.items ?? []
  const wantToc = !print && outlineItems.length > 0 && input.outline !== undefined
  const tocTitle = input.outline?.title || ui.toc

  // 打印版去掉 dark 类：PDF 统一白纸，避免彩色纸面导出。
  const themeClass = `theme-${input.theme}${input.isDark && !print ? ' dark' : ''}${
    input.tocFrame === false ? ' toc-frame-off' : ''
  }${input.codeBlockLineNumbers ? ' code-block-line-numbers' : ''}`

  const tocLinks = outlineItems
    .map((it) => `<a href="#${attr(it.id)}" style="--lv:${it.level}">${text(it.text)}</a>`)
    .join('')

  const tocHtml = wantToc
    ? `<nav class="export-toc" id="export-toc" aria-label="${attr(tocTitle)}"><div class="export-toc-head"><div class="export-toc-title">${text(
        tocTitle,
      )}</div><button type="button" class="export-toc-close" data-action="toc-close" aria-label="${attr(
        ui.close,
      )}">×</button></div><div class="export-toc-body">${tocLinks}<div class="export-toc-brand"><a href="${BRAND_URL}" target="_blank" rel="noopener noreferrer">YiziMarkdown</a></div></div></nav><div class="export-toc-backdrop" id="export-toc-backdrop" hidden></div>`
    : ''

  const brandHtml = print
    ? ''
    : `<footer class="export-brand"><a href="${BRAND_URL}" target="_blank" rel="noopener noreferrer">YiziMarkdown</a></footer>`

  const readerbarHtml = print
    ? ''
    : `<div class="export-readerbar" role="toolbar" aria-label="${attr(
        ui.toolbar,
      )}"><button type="button" data-action="search" aria-label="${attr(ui.search)}" title="${attr(
        ui.search,
      )}">${ICON_SEARCH}</button>${
        wantToc
          ? `<button type="button" data-action="toc" aria-label="${attr(ui.toc)}" title="${attr(
              ui.toc,
            )}">${ICON_TOC}</button>`
          : ''
      }<button type="button" data-action="font-dec" aria-label="${attr(
        ui.fontDown,
      )}" title="${attr(ui.fontDown)}">A-</button><button type="button" data-action="font-inc" aria-label="${attr(
        ui.fontUp,
      )}" title="${attr(ui.fontUp)}">A+</button><button type="button" data-action="theme" aria-label="${attr(
        ui.theme,
      )}" title="${attr(ui.theme)}">${ICON_MOON}${ICON_SUN}</button><button type="button" data-action="top" aria-label="${attr(
        ui.top,
      )}" title="${attr(ui.top)}">${ICON_TOP}</button></div>`

  const searchHtml = print
    ? ''
    : `<div class="export-search" id="export-search" hidden><div class="export-search-box"><input id="export-search-input" type="search" autocomplete="off" spellcheck="false" placeholder="${attr(
        ui.search,
      )}" aria-label="${attr(ui.search)}"><span class="export-search-count" aria-live="polite"></span><button type="button" data-action="search-prev" aria-label="${attr(
        ui.prev,
      )}" title="${attr(ui.prev)}">${ICON_UP}</button><button type="button" data-action="search-next" aria-label="${attr(
        ui.next,
      )}" title="${attr(ui.next)}">${ICON_DOWN}</button><button type="button" data-action="search-close" aria-label="${attr(
        ui.close,
      )}" title="${attr(ui.close)}">${ICON_CLOSE}</button></div></div>`

  // 目录卡片从正文第一个标题底部开始：不同主题标题行高不同，用脚本测量后写入 --toc-top。
  const tocScript =
    wantToc && !print
      ? '<script>(function(){var h=document.querySelector(".editor-content h1,.editor-content h2,.editor-content h3,.editor-content h4");if(!h)return;document.documentElement.style.setProperty("--toc-top",Math.round(h.getBoundingClientRect().bottom+16)+"px")})()</script>'
      : ''

  const viewport = print
    ? ''
    : '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">'
  const metaDescription = description ? `<meta name="description" content="${attr(description)}">` : ''
  const social = print
    ? ''
    : `<meta property="og:title" content="${attr(title)}">${
        description ? `<meta property="og:description" content="${attr(description)}">` : ''
      }<meta property="og:site_name" content="YiziMarkdown"><meta property="og:type" content="article"><meta name="twitter:card" content="summary">`

  // 主题变量选择器原本是 `:root.theme-x`。微信等查看器可能清掉 <html> 的 class，
  // 但 body 上同样带主题类；改成 `html.theme-x, body.theme-x` 后两层都能命中变量。
  // 不能直接改成 `.theme-x`：正文容器也带 theme 类，浅色变量会落到容器上，
  // 暗色模式下覆盖掉从 body 继承的深色令牌（加粗文字会变回浅色主题的深色）。
  const themeCss = css.theme.replace(
    /:root(\.theme-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)/g,
    'html$1, body$1',
  )
  // 旧引擎不支持 color-mix() 时，主题里依赖它的令牌会计算失效；用实色兜底。
  const themeCompatCss = `@supports not (color: color-mix(in srgb, red 10%, blue)){.theme-${input.theme}{--toc-bg:var(--editor-surface);--quote-bg:var(--editor-surface);--inline-code-bg:var(--editor-surface);--table-head-bg:var(--editor-surface);--editor-selection-bg:rgba(128,128,128,.28)}}`
  const styleTag = (value: string | undefined) => (value ? `<style>${value}</style>` : '')
  const styles = [
    styleTag(css.base),
    styleTag(css.math),
    styleTag(themeCss),
    styleTag(css.user),
    print ? '' : styleTag(wantToc ? css.outline : ''),
    print ? '' : styleTag(css.reader),
    styleTag(print ? PRINT_CSS : SCREEN_CSS),
    print ? '' : styleTag(themeCompatCss),
  ].join('')

  const pageTitle = title === 'YiziMarkdown' ? title : `${title} · YiziMarkdown`
  const meta = `<meta charset="utf-8">${viewport}<meta name="generator" content="YiziMarkdown"><meta name="yizimarkdown-export-version" content="3"><meta name="application-name" content="YiziMarkdown"><meta name="color-scheme" content="light dark"><title>${text(
    pageTitle,
  )}</title>${metaDescription}${social}`
  const head = `<head>${meta}${styles}</head>`

  // 预览根元素的 class / 行内样式原样保留：字体、字号、行高、列宽全部沿用预览。
  // 游标 SVG 变量会撑大 <html> 标签，把 <meta charset> 挤出前 1024 字节，导出时去掉。
  const bodyClass = input.bodyClass || 'editor-content prose prose-lg max-w-none'
  const bodyStyle = input.bodyStyle ? ` style="${attr(input.bodyStyle)}"` : ''
  const rootStyleText = filterExportRootStyle(input.rootStyle || '')
  const rootStyle = rootStyleText ? ` style="${attr(rootStyleText)}"` : ''
  const htmlOpen = `<html class="${attr(themeClass)}" lang="${attr(lang)}"${rootStyle}>`
  const contentHtml = `<div class="${attr(bodyClass)}"${bodyStyle}>${input.bodyHtml}</div>`

  if (input.compat) {
    const p: ThemePalette = input.compatPalette || {
      bg: '#ffffff', text: '#222222', accent: '#0066cc', surface: '#f5f5f5', border: '#dddddd',
      secondaryText: '#666666', fontFamily: 'sans-serif', fontMono: 'monospace', isDark: false,
    }
    const compatStyle = input.bodyStyle ||
      `font-family:${p.fontFamily};font-size:20px;line-height:1.8;max-width:900px;margin:0 auto;padding:24px 16px;box-sizing:border-box;background-color:${p.bg};color:${p.text};`
    const compatToc = wantToc ? buildCompatToc(tocTitle, outlineItems, p) : ''
    const topLink = `<div style="margin-top:40px;padding:16px 0;border-top:1px solid ${attr(p.border)};text-align:center"><a href="#export-top" style="color:${attr(p.accent)};text-decoration:none;font-family:${attr(p.fontFamily)};font-size:14px">↑ ${text(ui.top)}</a></div>`
    const compatBrand = `<div style="margin-top:16px;padding:8px 0 4px;text-align:center;font-family:${attr(p.fontFamily)};font-size:12px;line-height:1.5"><a href="${BRAND_URL}" target="_blank" rel="noopener noreferrer" style="color:${attr(p.secondaryText)};text-decoration:none">YiziMarkdown</a></div>`
    const compatHtmlOpen = `<html class="${attr(themeClass)}" lang="${attr(lang)}">`
    return `<!DOCTYPE html>${compatHtmlOpen}<head>${meta}</head><body style="margin:0;background-color:${attr(p.bg)};color:${attr(p.text)};"><div class="${attr(bodyClass)}" style="${attr(compatStyle)}"><a id="export-top"></a>${compatToc}${input.bodyHtml}${topLink}${compatBrand}</div></body></html>`
  }

  if (print) {
    return `<!DOCTYPE html>${htmlOpen}${head}<body class="${attr(
      themeClass,
    )}">${contentHtml}</body></html>`
  }

  return `<!DOCTYPE html>${htmlOpen}${head}<body class="${attr(
    themeClass,
  )}"><div class="export-shell">${tocHtml}<main class="export-main">${contentHtml}${brandHtml}</main></div>${readerbarHtml}${searchHtml}${tocScript}<script>${EXPORT_SCREEN_SCRIPT}</script></body></html>`
}
