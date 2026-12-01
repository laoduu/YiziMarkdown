/**
 * fullscreen.ts — 跨平台全屏切换。
 *
 * 策略：优先使用 HTML5 Fullscreen API（从用户手势调用完全合法），
 * 降级到 Tauri window API。HTML5 fullscreen 在 WebView2（Edge 内核）上
 * 表现可靠，能覆盖整个屏幕（含任务栏），且 enter/exit 都能正常工作。
 *
 * 窗口状态（fullscreen/maximized/进入前快照）由 windowStateStore 统一持有：
 * 这里只负责「怎么进/怎么出」，退出后「还原成什么」由 store 的
 * 「全屏 → 非全屏」转移钩子消费快照完成（按钮 / Esc / 演示卸载等所有
 * 退出路径都会经过该钩子）。
 */
import { useWindowStateStore } from '../stores/windowStateStore.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 平台检测（缓存）：macOS 需要额外的全屏退路，见 enterFullscreen */
type AppPlatform = 'macos' | 'windows' | 'linux' | 'other'
let platformCache: Promise<AppPlatform> | null = null

function getAppPlatform(): Promise<AppPlatform> {
  if (!platformCache) {
    platformCache = (async (): Promise<AppPlatform> => {
      const internals = (window as any).__TAURI_INTERNALS__
      if (!internals?.invoke) return 'other'
      try {
        const p = String(await internals.invoke('get_platform'))
        return p === 'macos' || p === 'windows' || p === 'linux' ? p : 'other'
      } catch {
        return 'other'
      }
    })()
  }
  return platformCache
}

/** 启动时预热平台检测：把 `get_platform` 的 IPC 挪出「点演示」的关键路径 */
export function prewarmFullscreenPlatform(): void {
  void getAppPlatform()
}

/**
 * 退出「全屏覆盖层」（演示 / 阅读）时是否应该保持全屏。
 *
 * 语义：进入覆盖层前窗口本来就是全屏（原生或 HTML5）⇒ 退出时只关覆盖层、不要退出全屏，
 * 让用户回到「进入前的全屏窗口」；否则才走 exitFullscreen() 让系统还原窗口 frame。
 *
 * 为什么不能一律先退出再靠快照还原：macOS 的原生全屏进出各有一段 ~0.5s 的动画，
 * 先退再进会看到「缩回窗口 → 又全屏」，中途还可能因为异步状态回读失败而停在小窗口。
 */
export function shouldKeepFullscreenOnExit(snap: { fullscreen: boolean } | null): boolean {
  return !!snap?.fullscreen
}

/** 轮询等待原生全屏状态变成目标值（macOS 的全屏切换是 ~0.5s 的异步动画） */
async function waitNativeFullscreen(
  internals: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } | null,
  label: string,
  want: boolean,
  tries = 12,
): Promise<boolean> {
  if (!internals) return false
  for (let i = 0; i < tries; i++) {
    await sleep(100)
    try {
      const fs = !!(await internals.invoke('plugin:window|is_fullscreen', { label }))
      if (fs === want) return true
    } catch {}
  }
  return false
}

/** 当前是否处于全屏（HTML5 或原生）。
 *  HTML5 全屏时原生 is_fullscreen 不置位，必须先查 DOM 再查原生。 */
export async function isFullscreenActive(): Promise<boolean> {
  if (useWindowStateStore.getState().simpleFullscreen) return true
  if (document.fullscreenElement) return true
  try {
    const internals = (window as any).__TAURI_INTERNALS__
    if (internals?.invoke) {
      const label = internals.metadata?.currentWindow?.label || 'main'
      return !!(await internals.invoke('plugin:window|is_fullscreen', { label }))
    }
  } catch {}
  return false
}

/** 进入全屏。
 *  进入前把当前窗口状态（最大化/全屏）拍进 windowStateStore 的快照，
 *  退出后由 store 统一还原——所有退出路径（按钮 / Esc / 卸载）共享同一份快照。 */
export async function enterFullscreen(): Promise<boolean> {
  const internals = (window as any).__TAURI_INTERNALS__
  const label = internals?.metadata?.currentWindow?.label || 'main'

  // 必须在取消最大化之前拍快照（store 内部幂等，叠加进入时保留最早的快照）
  await useWindowStateStore.getState().snapshotForFullscreen()

  // macOS：用系统级「简易全屏」（Tauri `set_simple_fullscreen`，即 pre-Lion 全屏）：
  // 铺满屏幕 + 自动隐藏菜单栏和程序坞，没有系统原生全屏那段 Space 切换动画，
  // 也不需要窗口有标题栏（本应用是 decorations:false 的无边框窗口）。
  // 对比：WKWebView 不支持 HTML5 元素全屏（requestFullscreen 为 undefined）；
  // 无边框窗口的原生 toggleFullScreen 也不可靠（tao 会临时补 titled 掩码，实测仍不生效）。
  if ((await getAppPlatform()) === 'macos' && internals?.invoke) {
    try {
      await internals.invoke('plugin:window|set_simple_fullscreen', { label, value: true })
      useWindowStateStore.getState().setSimpleFullscreen(true)
      // 简易全屏会改窗口样式掩码（去掉 titled），有概率让 WKWebView 不是第一响应者：
      // 表现就是「滚轮能翻页、方向键没反应」。这里把焦点还给窗口与网页层。
      try { await internals.invoke('plugin:window|set_focus', { label }) } catch {}
      try { window.focus() } catch {}
      void useWindowStateStore.getState().refresh()
      return true
    } catch (e) {
      console.warn('[fullscreen] macOS 简易全屏失败：', e)
      return false
    }
  }

  // 最大化窗口优先走原生全屏：直接从最大化进入，不会先缩回普通窗口。
  // HTML5 fullscreen 从最大化触发只能覆盖 WebView 区域（假全屏），所以只有
  // 原生全屏失败时才取消最大化再走 HTML5。
  let maximized = false
  if (internals?.invoke) {
    try {
      maximized = !!(await internals.invoke('plugin:window|is_maximized', { label }))
    } catch {}
  }
  if (maximized && internals?.invoke) {
    try {
      await internals.invoke('plugin:window|set_fullscreen', { label, fullscreen: true })
      await sleep(180)
      if (await internals.invoke('plugin:window|is_fullscreen', { label })) {
        await useWindowStateStore.getState().refresh()
        return true
      }
    } catch {}
    // 原生全屏没成功：再按旧方案取消最大化，给 HTML5 全屏让路。
    try {
      await internals.invoke('plugin:window|unmaximize', { label })
      await sleep(150)
    } catch {}
  }

  // HTML5 Fullscreen（从用户手势触发，WebView2 支持）
  let domFullscreen = false
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen()
      await sleep(100)
      domFullscreen = !!document.fullscreenElement
    } else {
      domFullscreen = true
    }
  } catch {
    domFullscreen = false
  }
  if (domFullscreen) {
    await useWindowStateStore.getState().refresh()
    return true
  }

  // Tauri window API 降级。注意：HTML5 fullscreen 可能“成功返回但没有真正进入全屏”
  // （例如打开 EPUB 这种经过原生文件对话框/异步解析、已丢失手势上下文的路径），
  // 不能直接 return false，否则会留下一个“已取消最大化、但没全屏”的普通窗口。
  if (internals?.invoke) {
    try {
      await internals.invoke('plugin:window|set_fullscreen', { label, fullscreen: true })
      await sleep(150)
      if (await internals.invoke('plugin:window|is_fullscreen', { label })) {
        await useWindowStateStore.getState().refresh()
        return true
      }
    } catch {}
  }

  // 两种全屏都没成功：把进入前取消掉的最大化还原，别让窗口卡在普通尺寸。
  const snap = useWindowStateStore.getState().preFullscreen
  if (snap) {
    useWindowStateStore.setState({ preFullscreen: null })
    if (internals?.invoke) {
      try {
        if (snap.fullscreen) {
          await internals.invoke('plugin:window|set_fullscreen', { label, fullscreen: true })
        } else if (snap.maximized) {
          await internals.invoke('plugin:window|maximize', { label })
        }
      } catch {}
    }
    await useWindowStateStore.getState().refresh()
  }
  return false
}

/** 退出全屏 */
export async function exitFullscreen(): Promise<boolean> {
  // macOS 简易全屏：交给 Tauri 还原窗口 frame 与菜单栏/程序坞
  if (useWindowStateStore.getState().simpleFullscreen) {
    try {
      const internals = (window as any).__TAURI_INTERNALS__
      const label = internals?.metadata?.currentWindow?.label || 'main'
      if (internals?.invoke) {
        await internals.invoke('plugin:window|set_simple_fullscreen', { label, value: false })
      }
    } catch {}
    useWindowStateStore.getState().setSimpleFullscreen(false)
    await useWindowStateStore.getState().refresh()
    return true
  }
  // 方法一：HTML5 Fullscreen
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen()
      await sleep(100)
      if (!document.fullscreenElement) {
        await useWindowStateStore.getState().refresh()
        return true
      }
    }
  } catch {}

  // 方法二：Tauri window API 降级
  try {
    const internals = (window as any).__TAURI_INTERNALS__
    if (internals?.invoke) {
      const label = internals.metadata?.currentWindow?.label || 'main'
      await internals.invoke('plugin:window|set_fullscreen', { label, fullscreen: false })
      // macOS 的退出全屏同样是异步动画：轮询确认，别在窗口还在动画里就返回，
      // 否则上层会以为「没退出」、或者窗口状态快照还原抢在动画中途执行。
      const done = await waitNativeFullscreen(internals, label, false)
      if (done || !(await internals.invoke('plugin:window|is_fullscreen', { label }))) {
        await useWindowStateStore.getState().refresh()
        return true
      }
    }
  } catch {}
  return false
}

/** 切换全屏。
 *  修复（v0.3.4）：从最大化进入时必须先取消最大化——WebView2 的 HTML5 fullscreen
 *  从最大化窗口触发只能「小窗全屏」（表现为任务栏变黑但窗口底部不顶满，即实测的假全屏）。
 *  进入前快照与退出后还原都走 windowStateStore（enterFullscreen 内部拍快照，
 *  store 的「全屏 → 非全屏」转移钩子消费快照还原最大化）。 */
export async function toggleFullscreen(): Promise<boolean> {
  if (await isFullscreenActive()) return exitFullscreen()
  return enterFullscreen()
}
