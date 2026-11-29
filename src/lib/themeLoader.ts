/**
 * 主题样式的**唯一注入入口**。
 *
 * 为什么必须唯一：启动加载与「保存自定义 CSS」两条路径曾经各写一份注入逻辑，
 * 保存路径漏了提权 ⇒ 改了自定义 CSS 保存后毫无反应、必须重启（真实 bug）。
 *
 * 「自定义主题」= **基底主题 + user.css**：
 *   · 基底主题（`customCssBase`，保存时的当前主题）提供完整外观；
 *   · user.css 作为覆盖层叠在其上 —— 既可以粘贴整份新主题，也可以只改几个变量。
 * 两者都归一到 `theme-custom`，因此 `<html class="theme-custom">` 与观感永远一致
 * （不会出现「主题菜单里激活的是原主题、看到的却是被覆盖后的样式」）。
 */
import { invokeTauri } from './tauri'
import { THEME_CSS_STYLE_ID, USER_CSS_STYLE_ID, retargetThemeCss, normalizeUserCss } from './userCss'
import { DEFAULT_THEME } from './themeOrder'

/** 合成主题 id：内容 = 基底主题 + user.css（见模块头注释） */
export const CUSTOM_THEME = 'custom'

/** 写入（或移除）一个 `<style>`；始终 append 到 head 末尾，保证排在既有样式之后 */
function setStyle(id: string, css: string): void {
  const existing = document.getElementById(id)
  if (!css) { existing?.remove(); return }
  const el = (existing as HTMLStyleElement | null) ?? document.createElement('style')
  el.id = id
  el.textContent = css
  document.head.appendChild(el)
}

/** 读 user.css（不存在时 Rust 侧返回空串） */
export async function readUserCss(): Promise<string> {
  return (await invokeTauri<string>('read_user_css')) || ''
}

/** 预读好的主题样式：在旧主题仍生效时读完，再一次性提交（避免中间态闪主题） */
export interface PreparedThemeStyles {
  theme: string
  themeCss: string
  userCss: string
}

/**
 * 读取并归一主题 CSS（不落盘、不改 DOM）。
 * 自定义主题 = 基底主题 + user.css，二者都归一到 theme-custom。
 */
export async function prepareThemeStyles(theme: string, base: string, userCss?: string): Promise<PreparedThemeStyles> {
  const isCustom = theme === CUSTOM_THEME
  const baseName = isCustom ? (base || DEFAULT_THEME) : theme

  const themeCss = (await invokeTauri<string>('read_theme_css', { name: `${baseName}.css` })) || ''
  let finalUserCss = ''
  if (isCustom) {
    const raw = userCss ?? (await readUserCss())
    finalUserCss = raw.trim() ? normalizeUserCss(raw, CUSTOM_THEME) : ''
  }
  return {
    theme,
    themeCss: themeCss ? retargetThemeCss(themeCss, theme) : '',
    userCss: finalUserCss,
  }
}

/**
 * 提交主题样式：写 <style> 与切换 `<html>` 上的 theme-* 类必须在**同一个同步块**里完成。
 * 只换 class 不换样式（或反过来）都会让页面短暂匹配不到任何主题，回落到 globals 默认配色；
 * 再叠加 `.theme-transition` 的全局颜色过渡，就会看到「中间过渡了另一个主题」。
 */
export function commitThemeStyles(prepared: PreparedThemeStyles): void {
  setStyle(THEME_CSS_STYLE_ID, prepared.themeCss)
  setStyle(USER_CSS_STYLE_ID, prepared.userCss)

  const root = document.documentElement
  for (const cls of [...root.classList]) {
    if (cls.startsWith('theme-')) root.classList.remove(cls)
  }
  root.classList.add(`theme-${prepared.theme}`)

  // 主题/用户 CSS 落位完成：通知依赖 computed 主题色的渲染器（Mermaid 等）重新取色。
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('yizi-theme-css-ready'))
}

/**
 * 应用主题样式（读 + 提交）。先 `#theme` 后 `#user` 落位，用户规则才能在同特异性下胜出。
 * @param userCss 显式传入用户 CSS（保存路径用它免去一次磁盘往返）；省略则从磁盘读
 */
export async function applyThemeStyles(theme: string, base: string, userCss?: string): Promise<void> {
  commitThemeStyles(await prepareThemeStyles(theme, base, userCss))
}
