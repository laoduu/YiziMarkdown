/**
 * themeColorMix.ts — 旧引擎上给「值里带 color-mix() 的主题 token」补算真实颜色
 *
 * 背景：macOS 12 的 WKWebView 实测是 WebKit 15.6，不支持 `color-mix()`。
 * 主题文件（src-tauri/themes/*.css）里有不少结构性 token 用它：
 *
 *   --table-head-bg: color-mix(in srgb, #5a7ce3 9%, #131b2e);   // 学术风表格表头
 *   --toc-bg: color-mix(in srgb, var(--editor-surface) 55%, transparent);
 *   --inline-code-bg / --editor-selection-bg …
 *
 * 这些 token 在旧引擎里「代入后才无效」，用到它们的属性会被重置为初始值
 * （表头没有底色、目录块透明…），而且**没法用 CSS 兜底**——主题文件是运行期从
 * 磁盘读进来注入的，不可能给每个主题各写一份 `@supports not`。
 *
 * 所以这里在应用主题之后用 JS 算一遍：把 `color-mix(in srgb, A p%, B)` 按 CSS Color 5
 * 的预乘 alpha 插值算成 `rgba(...)`，再以**内联样式**写到 `:root` 上
 * （内联优先级高于所有主题类选择器，不需要 `!important`）。
 *
 * 只在不支持 `color-mix()` 的引擎上运行；现代引擎上一进来就清空退出。
 * 纯函数（解析 / 插值）与 DOM 部分分开，便于 node --test 覆盖。
 */
import { parseRgba, type Rgba } from './themePalette.ts'
import { supportsColorMix } from './cssFeatures.ts'

/* ------------------------------------------------------------------ */
/* 纯函数                                                              */
/* ------------------------------------------------------------------ */

/** 值里每个 `color-mix(...)` 的位置（含嵌套括号） */
export function findColorMixCalls(value: string): Array<{ start: number; end: number; body: string }> {
  const out: Array<{ start: number; end: number; body: string }> = []
  const lower = value.toLowerCase()
  let i = 0
  while (i < lower.length) {
    const at = lower.indexOf('color-mix(', i)
    if (at < 0) break
    let depth = 0
    let end = -1
    for (let j = at + 'color-mix'.length; j < value.length; j++) {
      const ch = value[j]
      if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0) { end = j; break }
      }
    }
    if (end < 0) break
    out.push({ start: at, end: end + 1, body: value.slice(at + 'color-mix('.length, end) })
    i = end + 1
  }
  return out
}

export interface ColorMixArgs {
  /** 颜色空间；目前只处理 srgb（其它空间算出来也不准，宁可跳过） */
  space: string
  a: string
  /** A 的百分比（0~100） */
  pa: number
  b: string
  pb: number
}

/**
 * 解析 `color-mix` 的参数体：
 *   `in srgb, #fff 9%, transparent` → { space:'srgb', a:'#fff', pa:9, b:'transparent', pb:91 }
 * 百分比缺省时按「二者之和为 100」补齐。
 */
export function parseColorMixArgs(body: string): ColorMixArgs | null {
  let rest = body.trim()
  let space = 'srgb'
  if (/^in\s+/i.test(rest)) {
    const comma = topLevelSplit(rest, ',').shift() ?? ''
    const m = comma.match(/^in\s+([a-z0-9-]+)\s*$/i)
    if (!m) return null
    space = m[1].toLowerCase()
    rest = topLevelSplit(rest, ',').slice(1).join(',')
  }
  const parts = topLevelSplit(rest, ',').map((s) => s.trim()).filter(Boolean)
  if (parts.length !== 2) return null
  const parsed = parts.map(parseColorAndPercent)
  if (!parsed[0] || !parsed[1]) return null
  let pa = parsed[0].percent
  let pb = parsed[1].percent
  if (pa === null && pb === null) { pa = 50; pb = 50 }
  else if (pa === null) pa = 100 - (pb as number)
  else if (pb === null) pb = 100 - pa
  if (pa === null || pb === null) return null
  return { space, a: parsed[0].color, pa, b: parsed[1].color, pb }
}

function parseColorAndPercent(part: string): { color: string; percent: number | null } | null {
  const m = part.match(/^(.*?)(?:\s+([\d.]+)%)?$/)
  if (!m) return null
  const color = m[1].trim()
  if (!color) return null
  const percent = m[2] === undefined ? null : parseFloat(m[2])
  return Number.isFinite(percent as number) || percent === null ? { color, percent } : null
}

/** 按 CSS Color 5 的 srgb 预乘 alpha 插值 */
export function mixColorMix(ca: Rgba, pa: number, cb: Rgba, pb: number): Rgba {
  const ta = Math.max(0, pa)
  const tb = Math.max(0, pb)
  const total = ta + tb
  if (total <= 0) return { r: 0, g: 0, b: 0, a: 0 }
  const wa = ta / total
  const wb = tb / total
  const alpha = ca.a * wa + cb.a * wb
  if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 }
  return {
    r: Math.round((ca.r * ca.a * wa + cb.r * cb.a * wb) / alpha),
    g: Math.round((ca.g * ca.a * wa + cb.g * cb.a * wb) / alpha),
    b: Math.round((ca.b * ca.a * wa + cb.b * cb.a * wb) / alpha),
    a: Math.round(alpha * 1000) / 1000,
  }
}

export function toCssRgba(c: Rgba): string {
  const a = Math.round(c.a * 1000) / 1000
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${a})`
}

/**
 * 把值里所有 `color-mix(...)` 替换成算好的 `rgba(...)`。
 * `resolveColor` 负责把单个颜色字符串（可能含 var() / 嵌套 color-mix）归一成 Rgba。
 * 任何一个颜色解析不出来就整体放弃（返回 null），交给调用方跳过该 token。
 */
export function substituteColorMix(
  value: string,
  resolveColor: (raw: string) => Rgba | null,
): string | null {
  let out = value
  for (let guard = 0; guard < 8; guard++) {
    const calls = findColorMixCalls(out)
    if (calls.length === 0) return out
    const call = calls[0]
    const args = parseColorMixArgs(call.body)
    if (!args || args.space !== 'srgb') return null
    const a = resolveColor(args.a)
    const b = resolveColor(args.b)
    if (!a || !b) return null
    const mixed = toCssRgba(mixColorMix(a, args.pa, b, args.pb))
    out = out.slice(0, call.start) + mixed + out.slice(call.end)
  }
  return null
}

/** 从一段 CSS 文本里找出「值包含 color-mix 的自定义属性」 */
export function collectColorMixTokens(css: string): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = []
  const re = /(--[A-Za-z0-9_-]+)\s*:\s*([^;{}]*color-mix\([^;{}]*?)\s*;/g
  let m: RegExpExecArray | null
  while ((m = re.exec(css))) out.push({ name: m[1], value: m[2].trim() })
  return out
}

/* ------------------------------------------------------------------ */
/* DOM 部分                                                            */
/* ------------------------------------------------------------------ */

/** 顶层逗号切分（忽略括号内的逗号） */
function topLevelSplit(input: string, sep: string): string[] {
  const out: string[] = []
  let depth = 0
  let buf = ''
  for (const ch of input) {
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (ch === sep && depth === 0) { out.push(buf); buf = ''; continue }
    buf += ch
  }
  out.push(buf)
  return out
}

/** 计算出来的「附加 token」：给 CSS 兜底块用的主题色淡色（只保留真正被用到的档位） */
const ACCENT_ALPHAS = [7, 8, 10, 12, 14, 16, 18, 28, 35, 40, 55]
const TEXT_ALPHAS = [6, 7, 8, 10, 12, 22, 30, 35, 55]

let themeCssSource = ''
const applied = new Set<string>()

/** 主题 CSS 注入后调用：记下来源并立刻算一遍 */
export function registerThemeCss(css: string): void {
  themeCssSource = css
  refreshThemeColorMixFallback()
}

/** 重新计算（主题切换 / 明暗切换 / 自定义 CSS 变化后调用） */
export function refreshThemeColorMixFallback(): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  for (const name of applied) root.style.removeProperty(name)
  applied.clear()
  // 现代引擎（含 Windows WebView2、Linux WebKitGTK 2.40+）不需要，也不能改动
  if (supportsColorMix() || !themeCssSource) return

  // ⚠️ 性能：必须「先读完、再统一写」。
  // 旧实现边读 computed 边 setProperty，每次写都会把整份文档标脏，下一次
  // getComputedStyle 又强制全量重算 —— 4000 节点页面实测一次换肤要 1.2 秒。
  // 现在读阶段零写入（只做一次 getComputedStyle），写阶段一次批量，
  // 浏览器只在最后重算一次。
  const normalize = createColorParser()
  const rootStyle = getComputedStyle(root)
  const writes = new Map<string, string>()

  const resolveColor = (raw: string, depth = 0): Rgba | null => {
    if (depth > 6) return null
    let value = raw.trim()
    if (!value) return null
    // currentColor 依赖使用处的 color，算出来会写死成探针的颜色（纹理变黑线），
    // 这类装饰 token 宁可不补。
    if (/currentcolor/i.test(value)) return null
    if (value.includes('var(')) {
      value = value.replace(/var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^()]*))?\)/g, (_all, name: string, fb?: string) => {
        const fromRoot = rootStyle.getPropertyValue(name).trim()
        return fromRoot || (fb ?? '').trim() || 'transparent'
      })
    }
    if (value.includes('color-mix(')) {
      const substituted = substituteColorMix(value, (inner) => resolveColor(inner, depth + 1))
      return substituted ? normalize(substituted) : null
    }
    return normalize(value)
  }

  const seen = new Set<string>()
  for (const token of collectColorMixTokens(themeCssSource)) {
    if (seen.has(token.name)) continue
    seen.add(token.name)
    // ⚠️ 不能直接拿主题 CSS 里的声明文本去算：同一个 token 通常在
    //    `:root.theme-x` 与 `:root.theme-x.dark` 各写一次，文本里最后一条不一定生效。
    //    以浏览器算出的 computed 值为准（var() 已经代入，剩下的 color-mix 才需要我们算）。
    const raw = rootStyle.getPropertyValue(token.name).trim()
    if (!raw || !raw.includes('color-mix(')) continue
    const computed = resolveColor(raw)
    if (computed) writes.set(token.name, toCssRgba(computed))
  }

  // 附带一组「主题色淡色」token：CSS 兜底块（globals / reader / 表格 widget 的阴影样式）
  // 用的是固定 rgba，拿这批 token 就能跟随主题。
  const accent = normalize(rootStyle.getPropertyValue('--editor-accent'))
    || { r: 74, g: 158, b: 255, a: 1 }
  const text = normalize(rootStyle.getPropertyValue('--editor-text'))
    || { r: 0, g: 0, b: 0, a: 1 }
  for (const p of ACCENT_ALPHAS) {
    writes.set(`--compat-accent-${p}`, toCssRgba({ ...accent, a: p / 100 }))
  }
  for (const p of TEXT_ALPHAS) {
    writes.set(`--compat-text-${p}`, toCssRgba({ ...text, a: p / 100 }))
  }

  for (const [name, value] of writes) {
    root.style.setProperty(name, value)
    applied.add(name)
  }
}

/**
 * 颜色归一化：用 canvas 的 `fillStyle` 解析，不碰 DOM（不触发样式/布局重算）。
 * 合法颜色会被归一成 `#rrggbb` / `rgba(...)`；非法赋值会被忽略，用哨兵色识别。
 */
function createColorParser(): (raw: string) => Rgba | null {
  const ctx = typeof document !== 'undefined'
    ? document.createElement('canvas').getContext('2d')
    : null
  if (!ctx) return (raw) => parseRgba(raw.trim())
  const SENTINEL = '#010203'
  return (raw: string): Rgba | null => {
    const value = raw.trim()
    if (!value) return null
    if (value.toLowerCase() === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
    ctx.fillStyle = SENTINEL
    ctx.fillStyle = value
    const out = String(ctx.fillStyle)
    // 赋值被忽略 ⇒ 仍是哨兵色；除非用户给的就是这个颜色
    if ((out === '#010203' || out === 'rgb(1, 2, 3)') && !/^#010203$/i.test(value)) {
      const fallback = parseRgba(value)
      return fallback
    }
    return parseRgba(out) ?? parseRgba(value)
  }
}

/** 监听 `<html>` 的 class 变化（主题切换 / 明暗切换）自动重算 */
let observerInstalled = false
export function installThemeColorMixFallback(): void {
  if (observerInstalled) return
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
  if (supportsColorMix()) return
  observerInstalled = true
  let queued = false
  const observer = new MutationObserver(() => {
    if (queued) return
    queued = true
    requestAnimationFrame(() => {
      queued = false
      refreshThemeColorMixFallback()
    })
  })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] })
}
