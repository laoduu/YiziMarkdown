/**
 * highlight.js 的语言模块没有单独的 .d.ts，统一声明为 LanguageFn。
 */
declare module 'highlight.js/lib/languages/*' {
  import type { LanguageFn } from 'highlight.js'
  const language: LanguageFn
  export default language
}
