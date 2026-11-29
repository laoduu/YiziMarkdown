/**
 * 多屏演示：屏幕信息与默认选择的纯函数。
 *
 * 刻意不 import `@tauri-apps/api`：这里只做纯数据运算，`node --test` 可直接加载验证。
 * 真正调用 Tauri 枚举/创建窗口的部分在 `presentationWindow.ts`。
 */

/** 与 Tauri `Monitor` 结构兼容的最小子集（便于测试时直接构造对象） */
export interface MonitorLike {
  name: string | null
  position: { x: number; y: number }
  size: { width: number; height: number }
  scaleFactor: number
}

export interface PresentationScreen {
  /** 位置 + 分辨率拼成的稳定标识（显示器没有可靠 id，同一块屏不会重复） */
  id: string
  name: string | null
  /** 物理像素坐标与尺寸：建窗口时按这套值摆放，避免缩放换算误差 */
  x: number
  y: number
  width: number
  height: number
  scaleFactor: number
  /** 主窗口当前所在的屏幕 */
  isCurrent: boolean
}

/** 同一块屏幕的标识：左上角 + 分辨率 */
export function monitorId(monitor: MonitorLike): string {
  const { x, y } = monitor.position
  const { width, height } = monitor.size
  return `${Math.round(x)},${Math.round(y)}:${Math.round(width)}x${Math.round(height)}`
}

export function toPresentationScreen(
  monitor: MonitorLike,
  currentMonitorId: string | null,
): PresentationScreen {
  return {
    id: monitorId(monitor),
    name: monitor.name,
    x: monitor.position.x,
    y: monitor.position.y,
    width: monitor.size.width,
    height: monitor.size.height,
    scaleFactor: monitor.scaleFactor,
    isCurrent: monitorId(monitor) === currentMonitorId,
  }
}

/**
 * 默认选中哪块屏。
 *
 * 这个功能的典型用法是「应用留在当前屏、幻灯片放到另一块屏」，所以只要有非当前屏，
 * 就默认选它；只有一块屏时退回第一块。
 */
export function pickDefaultScreenId(screens: PresentationScreen[]): string | null {
  if (screens.length === 0) return null
  const external = screens.find((screen) => !screen.isCurrent)
  return (external ?? screens[0]).id
}
