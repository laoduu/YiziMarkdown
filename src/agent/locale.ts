/**
 * 当前界面语言，给「用哪种语言回复」用。
 *
 * 从 `document.documentElement.lang` 读 —— 应用切换语言时它会被更新，
 * 而这里不需要知道语言是怎么存下来的。
 */

/** 当前的 BCP 47 语言标记；读不到时 `'en'`。 */
export function currentLocale(): string {
  const lang =
    typeof document !== 'undefined' ? document.documentElement.lang : ''
  return lang.trim() || 'en'
}
