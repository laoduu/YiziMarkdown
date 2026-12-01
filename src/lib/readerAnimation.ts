/**
 * 阅读模式翻页动画。
 *
 * 曾经有「书卷翻页」的 3D 弯折书叶动画（`flip`），实测三端（Windows / Linux / macOS）
 * 观感都很差（纸面撕裂、卡顿、翻到一半与落定页错位），**已彻底下线**：
 *   1. READER_ANIMS 不再包含它，HUD 菜单只剩三种柔和型动画；
 *   2. 旧存档与手工改写的值由 settingsStore（v33 迁移）和 Reader.tsx 统一回退到默认；
 *   3. 实现（书叶条带 / 折角 / 逐帧 rotateY 与相关 CSS）已删除，文案键也一并清理。
 *
 * 现有动画（与演示模式对齐）：
 *   - slide 水平滑动：新跨页从翻页方向滑入（默认）
 *   - fade  淡入淡出：新跨页原地淡入，旧页留在下面被覆盖
 *   - zoom  轻微缩放：新跨页从 1.05 倍缩放落定，同时淡入
 */

/** 可选的阅读翻页动画（`flip` 已下线，不再是合法值） */
export type ReaderAnim = 'slide' | 'fade' | 'zoom'

/** 默认动画：水平滑动（方向与翻页一致，最不容易看错前进/后退） */
export const DEFAULT_READER_ANIM: ReaderAnim = 'slide'

/** 菜单顺序：默认项在最前，其余按「柔和型」由动到静排列 */
export const READER_ANIMS: readonly ReaderAnim[] = ['slide', 'fade', 'zoom']

/** 已下线的动画 id：旧存档里出现时由 settingsStore 迁移回默认（不参与类型约束） */
export const RETIRED_READER_ANIMS: readonly string[] = ['flip']

/** 动画 id → i18n 键。三种动画直接复用演示模式已有的译名（水平滑动/淡入淡出/轻微缩放）。 */
export const READER_ANIM_I18N: Record<ReaderAnim, string> = {
  slide: 'slideshow.animSlide',
  fade: 'slideshow.animFade',
  zoom: 'slideshow.animZoom',
}

/** 非 3D 动画的时长（毫秒）；必须与 reader.css 的 .reader-motion animation 时长一致 */
export const READER_MOTION_MS = 460

export function isReaderAnim(value: unknown): value is ReaderAnim {
  return typeof value === 'string' && (READER_ANIMS as readonly string[]).includes(value)
}
