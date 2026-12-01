/**
 * cssFeatures.ts — 运行时 CSS 能力检测
 *
 * macOS 12 的 WKWebView 实测是 WebKit 15.6 级别（不是 Safari.app 的 17.6）：
 * 不支持 `color-mix()`、容器查询、`Selection.getComposedRanges()` 等。
 *
 * 为什么需要 JS 判断而不是 CSS 层叠兜底：
 *   `background: rgba(…); background: color-mix(in srgb, var(--x) 18%, transparent);`
 *   第二条里带了 `var()`，属于「计算后才无效」。按 CSS 变量规范，该属性会被重置为
 *   初始值（transparent），而不是回退到前一条声明 —— 兜底会被一起吃掉。
 *   所以散落在 CodeMirror 主题对象、内联 style 里的 color-mix 只能在 JS 里二选一；
 *   Shadow DOM 里成块的样式则用 `@supports not (color: color-mix(…))` 整块替换。
 */

let colorMixSupported: boolean | null = null

/** 当前引擎是否支持 color-mix()（结果缓存；同一次运行内不会变） */
export function supportsColorMix(): boolean {
  if (colorMixSupported === null) {
    try {
      colorMixSupported = typeof CSS !== 'undefined'
        && typeof CSS.supports === 'function'
        && CSS.supports('color', 'color-mix(in srgb, red, blue)')
    } catch {
      colorMixSupported = false
    }
  }
  return colorMixSupported
}
