/**
 * 导出正文渲染：不依赖当前视图模式，直接从 Markdown 源码渲染出与预览同源的 HTML。
 *
 * 此前 HTML / PDF 导出直接读 `.editor-content` 的 innerHTML，但预览只在
 * preview / split 模式下才渲染正文（源码 / 实时模式里该节点是空的），
 * 于是从源码或实时模式导出会得到一份只有外壳、正文空白的文件。
 * 这里在离屏容器里走一遍与预览相同的渲染流程（插件、公式、Mermaid、
 * 代码行号、本地图片转 data URL），再交给 exportHtml 组装。
 */
import type MarkdownIt from 'markdown-it'
import { renderMarkdown } from './markdownRenderer.ts'
import { postRenderCore } from '../renderers/index.ts'
import { extendMarkdownIt, getMarkdownPluginIds, postRender as pluginPostRender } from '../plugins/registry'
import { withCodeLineNumbers } from './codeBlockLines.ts'
import { resolveLocalImageSrc } from './localImages.ts'
import { getCurrentLang, translate } from '../i18n'
import { readThemePalette, type ThemePalette } from './themePalette.ts'
import type { ExportOutlineItem } from './exportHtml.ts'

export interface RenderExportBodyInput {
  content: string
  theme: string
  enabledPlugins?: string[]
  pluginConfigs?: Record<string, Record<string, unknown>>
  docBaseDir?: string | null
  /** 微信兼容模式：强制亮色、把计算样式逐元素内联，不依赖样式表与脚本 */
  compat?: boolean
}

export interface RenderExportBodyResult {
  html: string
  outline: ExportOutlineItem[]
  text: string
  /** 兼容模式下离屏容器的实色主题（供外壳 / 静态目录使用） */
  palette?: ThemePalette
}

function replaceBrokenImage(img: HTMLImageElement): void {
  if (!img.isConnected) return
  const alt = (img.getAttribute('alt') || '').trim()
  const span = document.createElement('span')
  span.className = 'img-broken'
  span.textContent = alt || `[${translate(getCurrentLang(), 'live.imageLoadFailed')}]`
  span.title = img.getAttribute('src') || ''
  img.replaceWith(span)
}

/** 与预览的图片 effect 同口径：本地相对 / 绝对路径经 Tauri 读成 data URL 内嵌。 */
async function inlineLocalImages(host: HTMLElement, docBaseDir?: string | null): Promise<void> {
  const tauri = (window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> }
  }).__TAURI_INTERNALS__
  if (!tauri || typeof tauri.invoke !== 'function') return

  const imgs = Array.from(host.querySelectorAll<HTMLImageElement>('img'))
  await Promise.all(imgs.map(async (img) => {
    const src = img.getAttribute('src') || ''
    const isLocal = !!src && !src.startsWith('http') && !src.startsWith('data:') &&
      !src.startsWith('asset://') && !src.startsWith('blob:')
    if (!isLocal) return
    try {
      const path = await resolveLocalImageSrc(src, docBaseDir)
      if (!path) { replaceBrokenImage(img); return }
      const dataUrl = await tauri.invoke!('read_image_base64', { path }) as string
      if (dataUrl) img.setAttribute('src', dataUrl)
      else replaceBrokenImage(img)
    } catch {
      replaceBrokenImage(img)
    }
  }))
}

function forceExternalLinks(host: HTMLElement): void {
  for (const a of Array.from(host.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    const href = a.getAttribute('href') || ''
    if (!/^(https?:)?\/\//i.test(href)) continue
    a.setAttribute('target', '_blank')
    a.setAttribute('rel', 'noopener noreferrer')
  }
}

/** 兼容导出面向手机屏幕：正文固定 16px，标题按比例收敛，不跟随桌面预览字号。 */
export const COMPAT_BASE_FONT_SIZE = 16

const COMPAT_HEADING_CAPS: Record<string, number> = {
  H1: 28,
  H2: 22,
  H3: 19,
  H4: 17,
  H5: 16,
  H6: 16,
}

/**
 * 兼容导出的核心：把 getComputedStyle 解析后的值写到每个元素的 style 上。
 * 只保留排版相关、且内联后不会破坏结构的属性；`var()` / `color-mix()` / `:where()`
 * 这些老 X5 不支持的东西在这一步全部变成实色与具体像素值。
 *
 * 同时做手机端字号优化：以容器当前字号为基准缩放到 16px，标题再按上限收敛；
 * 行高、字距、内外边距按同一元素的实际缩放比例同步缩小，避免「字小了间距还很大」。
 */
function flattenComputedStyles(host: HTMLElement, targetBaseFontSize = COMPAT_BASE_FONT_SIZE): void {
  const hostFontSize = parseFloat(window.getComputedStyle(host).fontSize) || COMPAT_BASE_FONT_SIZE
  const baseScale = targetBaseFontSize / hostFontSize
  const roundPx = (n: number) => Math.round(n * 10) / 10
  const scalePx = (value: string, scale: number): string => {
    if (!value || scale === 1) return value
    return value.replace(/(-?\d*\.?\d+)px/g, (_, n: string) => `${roundPx(parseFloat(n) * scale)}px`)
  }
  const BLOCK_DEFAULT_DISPLAY = new Set([
    'block', 'inline', 'list-item', 'table', 'inline-table', 'table-row',
    'table-cell', 'table-row-group', 'table-header-group', 'table-footer-group',
  ])
  const BLOCK_TAGS = new Set([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE',
    'PRE', 'FIGURE', 'TABLE', 'HR', 'DIV', 'SECTION', 'ARTICLE',
  ])
  const borderSides = ['Top', 'Right', 'Bottom', 'Left'] as const
  const marginSides = ['Top', 'Right', 'Bottom', 'Left'] as const
  // 先读完所有元素的 computed style，再统一写回 inline style。
  // 如果边读边写，父元素先被改成 16px，子元素再读 computed 时继承到的就是缩放后的值，
  // 会被二次缩放（strong / li / td 等出现 12.9px、10.4px、8.4px 的根因）。
  const pending: Array<{ el: HTMLElement; style: string }> = []

  for (const el of Array.from(host.querySelectorAll<HTMLElement>('*'))) {
    if (el.closest('svg')) continue
    const tag = el.tagName
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue
    const cs = window.getComputedStyle(el)
    const decls: string[] = []
    const add = (prop: string, value: string) => {
      if (!value || value === 'none' || value === 'normal' || value === 'auto') return
      decls.push(`${prop}:${value}`)
    }
    const rawFontSize = parseFloat(cs.fontSize) || hostFontSize
    let fontPx = rawFontSize * baseScale
    const cap = COMPAT_HEADING_CAPS[tag]
    if (cap && fontPx > cap) fontPx = cap
    // 行内代码与周围文字同字号，避免一句话里突然变小；代码块仍保留略小字号。
    if (tag === 'CODE' && !el.closest('pre')) {
      const parent = el.parentElement
      const parentRaw = parent ? parseFloat(window.getComputedStyle(parent).fontSize) || rawFontSize : rawFontSize
      let parentPx = parentRaw * baseScale
      const parentCap = parent ? COMPAT_HEADING_CAPS[parent.tagName] : undefined
      if (parentCap && parentPx > parentCap) parentPx = parentCap
      fontPx = parentPx
    } else if (tag === 'CODE' && el.closest('pre')) {
      // 代码块可略小于正文，但手机端不小于 14px
      fontPx = Math.max(14, fontPx)
    }
    const elementScale = rawFontSize > 0 ? fontPx / rawFontSize : baseScale

    add('color', cs.color)
    if (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') {
      decls.push(`background-color:${cs.backgroundColor}`)
    }
    if (cs.backgroundImage && cs.backgroundImage !== 'none') {
      decls.push(`background-image:${cs.backgroundImage}`)
    }
    add('font-family', cs.fontFamily)
    decls.push(`font-size:${roundPx(fontPx)}px`)
    add('font-weight', cs.fontWeight)
    add('font-style', cs.fontStyle)
    add('line-height', scalePx(cs.lineHeight, elementScale))
    if (cs.letterSpacing && cs.letterSpacing !== 'normal') {
      decls.push(`letter-spacing:${scalePx(cs.letterSpacing, elementScale)}`)
    }
    add('text-align', cs.textAlign)
    if (cs.textDecorationLine && cs.textDecorationLine !== 'none') {
      decls.push(`text-decoration:${cs.textDecorationLine}`)
    }
    if (cs.whiteSpace) {
      if (tag === 'PRE' || tag === 'CODE') decls.push('white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word')
      else if (cs.whiteSpace !== 'normal') decls.push(`white-space:${cs.whiteSpace}`)
    }
    if (cs.wordBreak && cs.wordBreak !== 'normal') decls.push(`word-break:${cs.wordBreak}`)
    if (cs.overflowWrap && cs.overflowWrap !== 'normal') decls.push(`overflow-wrap:${cs.overflowWrap}`)

    if (BLOCK_TAGS.has(tag) || (cs.display && !BLOCK_DEFAULT_DISPLAY.has(cs.display))) {
      for (const side of marginSides) {
        const v = cs[`margin${side}` as 'marginTop']
        if (v) decls.push(`margin-${side.toLowerCase()}:${scalePx(v, elementScale)}`)
      }
      for (const side of marginSides) {
        const v = cs[`padding${side}` as 'paddingTop']
        if (v) decls.push(`padding-${side.toLowerCase()}:${scalePx(v, elementScale)}`)
      }
    } else {
      // 行内元素通常没有盒模型留白；有值时仍要带上
      for (const side of marginSides) {
        const v = cs[`margin${side}` as 'marginTop']
        if (v && v !== '0px') decls.push(`margin-${side.toLowerCase()}:${scalePx(v, elementScale)}`)
        const p = cs[`padding${side}` as 'paddingTop']
        if (p && p !== '0px') decls.push(`padding-${side.toLowerCase()}:${scalePx(p, elementScale)}`)
      }
    }

    for (const side of borderSides) {
      const width = cs[`border${side}Width` as 'borderTopWidth']
      const style = cs[`border${side}Style` as 'borderTopStyle']
      const color = cs[`border${side}Color` as 'borderTopColor']
      if (width && style && style !== 'none' && parseFloat(width) > 0) {
        decls.push(`border-${side.toLowerCase()}:${width} ${style} ${color}`)
      }
    }
    if (cs.borderRadius && cs.borderRadius !== '0px') decls.push(`border-radius:${cs.borderRadius}`)
    if (cs.display && !BLOCK_DEFAULT_DISPLAY.has(cs.display)) decls.push(`display:${cs.display}`)
    if (cs.opacity && cs.opacity !== '1') decls.push(`opacity:${cs.opacity}`)
    if (cs.verticalAlign && cs.verticalAlign !== 'baseline') decls.push(`vertical-align:${cs.verticalAlign}`)
    if ((tag === 'LI' || tag === 'UL' || tag === 'OL') && cs.listStyleType) {
      decls.push(`list-style-type:${cs.listStyleType};list-style-position:${cs.listStylePosition || 'outside'}`)
    }
    if (tag === 'IMG') decls.push('max-width:100%;height:auto')
    if (tag === 'TABLE') decls.push('border-collapse:collapse;width:100%')
    if (tag === 'TH' || tag === 'TD') decls.push('vertical-align:top')

    pending.push({ el, style: decls.join(';') })
  }

  for (const item of pending) item.el.setAttribute('style', item.style)
}

export async function renderExportBody(input: RenderExportBodyInput): Promise<RenderExportBodyResult> {
  const enabledPlugins = input.enabledPlugins ?? []
  const pluginConfigs = input.pluginConfigs ?? {}
  const pluginIds = getMarkdownPluginIds(enabledPlugins)
  const pluginExtenders = pluginIds.length
    ? [(md: MarkdownIt) => extendMarkdownIt(md, pluginIds, pluginConfigs)]
    : undefined

  const host = document.createElement('div')
  host.className = `editor-content prose prose-lg max-w-none theme-${input.theme}`
  // 离屏但仍参与布局：Mermaid / 主题变量求值都需要真实的 computed style。
  host.style.cssText = 'position:fixed;left:-10000px;top:0;width:900px;visibility:hidden;pointer-events:none'
  host.innerHTML = renderMarkdown(input.content, pluginExtenders)
  document.body.appendChild(host)

  const root = document.documentElement
  const body = document.body
  const rootDark = root.classList.contains('dark')
  const bodyDark = body.classList.contains('dark')
  // 兼容模式固定亮色：内联的是静态颜色，暗色在微信白底页面上不可读。
  if (input.compat) {
    root.classList.remove('dark')
    body.classList.remove('dark')
  }

  try {
    await postRenderCore(host)
    if (enabledPlugins.length > 0) {
      await pluginPostRender(host, enabledPlugins, pluginConfigs)
    }

    // 与预览 effect 一致：代码块先拆好逻辑行与行号，是否显示由根类决定。
    for (const pre of Array.from(host.querySelectorAll<HTMLElement>('pre.hljs'))) {
      const code = pre.querySelector('code')
      if (code) code.innerHTML = withCodeLineNumbers(code.innerHTML)
    }

    // 段落里只有图片时按块级排版（与预览的 img-para 规则一致）。
    for (const p of Array.from(host.querySelectorAll<HTMLElement>('p'))) {
      if (!p.querySelector('img')) continue
      if ((p.textContent || '').trim()) p.classList.remove('img-para')
      else p.classList.add('img-para')
    }

    await inlineLocalImages(host, input.docBaseDir)

    const outline: ExportOutlineItem[] = Array.from(
      host.querySelectorAll<HTMLElement>('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]'),
    )
      .map((el) => ({
        level: Number(el.tagName.charAt(1)),
        id: el.id,
        text: (el.textContent || '').trim(),
      }))
      .filter((it) => it.id && it.text)

    const palette = input.compat ? readThemePalette(host) : undefined
    if (input.compat) {
      forceExternalLinks(host)
      flattenComputedStyles(host)
    }

    return {
      html: host.innerHTML,
      outline,
      text: host.textContent || '',
      palette,
    }
  } finally {
    if (input.compat) {
      root.classList.toggle('dark', rootDark)
      body.classList.toggle('dark', bodyDark)
    }
    host.remove()
  }
}
