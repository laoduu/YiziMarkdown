/**
 * 独立演示窗口：把幻灯片放到另一块屏幕全屏播放，主窗口继续可用。
 *
 * 跨窗口传数据用 localStorage（两个窗口同源）：文档正文一次性快照写在固定键里，
 * 演示窗口启动时读取。相比 Tauri 事件少了「谁先就绪」的握手，窗口创建后内容
 * 就已在存储里，不会出现空白窗口。正文超过存储配额时直接抛错，由调用方提示。
 */
import { PhysicalPosition, PhysicalSize } from '@tauri-apps/api/dpi'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { availableMonitors, currentMonitor } from '@tauri-apps/api/window'
import { monitorId, toPresentationScreen, type PresentationScreen } from './presentationScreen'

/** 演示窗口的 label：main.tsx 据此判断「只渲染幻灯片」而不是整个编辑器 */
export const PRESENTATION_WINDOW_LABEL = 'presentation'

/** 快照存储键：每次启动前覆盖写 */
export const PRESENTATION_PAYLOAD_KEY = 'yizimarkdown.presentation.window'

export interface PresentationWindowPayload {
  content: string
  title: string
  /** 0-based 起始页与已展开片段数（续播时非零） */
  initialSlide: number
  initialFragment: number
  /** 启动瞬间的主题 / 明暗（演示 HUD 内还能临时切换，不改回主窗口） */
  theme: string
  dark: boolean
  /** 相对路径图片的解析基准目录 */
  baseDir: string | null
  /** 进度记录键（见 lib/presentationProgress.ts），由演示窗口直接写回 */
  progressKey: string | null
}

function hasTauri(): boolean {
  return typeof window !== 'undefined' && !!(window as any).__TAURI_INTERNALS__
}

/** 枚举所有屏幕；非 Tauri 环境（浏览器调试）返回空数组，调用方按单屏处理 */
export async function listPresentationScreens(): Promise<PresentationScreen[]> {
  if (!hasTauri()) return []
  try {
    const [monitors, current] = await Promise.all([availableMonitors(), currentMonitor()])
    const currentId = current ? monitorId(current) : null
    return monitors.map((monitor) => toPresentationScreen(monitor, currentId))
  } catch {
    return []
  }
}

export async function getPresentationWindow(): Promise<WebviewWindow | null> {
  if (!hasTauri()) return null
  try {
    return await WebviewWindow.getByLabel(PRESENTATION_WINDOW_LABEL)
  } catch {
    return null
  }
}

export async function isPresentationWindowOpen(): Promise<boolean> {
  return (await getPresentationWindow()) !== null
}

export function writePresentationPayload(payload: PresentationWindowPayload): void {
  try {
    localStorage.setItem(PRESENTATION_PAYLOAD_KEY, JSON.stringify(payload))
  } catch {
    throw new Error('presentation payload too large')
  }
}

/** 演示窗口启动时读快照；坏数据当作没有（窗口会显示等待提示） */
export function readPresentationPayload(): PresentationWindowPayload | null {
  try {
    const raw = localStorage.getItem(PRESENTATION_PAYLOAD_KEY)
    if (!raw) return null
    const data: unknown = JSON.parse(raw)
    if (!data || typeof data !== 'object') return null
    const o = data as Record<string, unknown>
    if (typeof o.content !== 'string') return null
    const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
    return {
      content: o.content,
      title: typeof o.title === 'string' ? o.title : '',
      initialSlide: int(o.initialSlide),
      initialFragment: int(o.initialFragment),
      theme: typeof o.theme === 'string' ? o.theme : '',
      dark: !!o.dark,
      baseDir: typeof o.baseDir === 'string' ? o.baseDir : null,
      progressKey: typeof o.progressKey === 'string' ? o.progressKey : null,
    }
  } catch {
    return null
  }
}

/**
 * 在指定屏幕创建（但不显示）演示窗口：
 * - 先按物理像素摆到目标屏幕左上角、铺满整块屏；
 * - 窗口内 React 渲染完幻灯片后再自行 show + 全屏（见 PresentationWindow），
 *   避免先白屏再出内容；
 * - 失败（权限/编码/负载过大）统一抛错，由 App 提示，主窗口不受影响。
 */
export async function openPresentationWindow(
  payload: PresentationWindowPayload,
  screen: PresentationScreen,
): Promise<void> {
  if (!hasTauri()) throw new Error('not tauri')

  const existing = await getPresentationWindow()
  if (existing) {
    await existing.setFocus()
    return
  }

  writePresentationPayload(payload)

  const win = new WebviewWindow(PRESENTATION_WINDOW_LABEL, {
    // 不能用带 query 的地址：Tauri 把非 http(s) 串当作 App 内路径，query 可能被当成文件名。
    // 是否为演示窗口由 main.tsx 读 currentWindow.label 判断。
    url: 'index.html',
    title: payload.title || 'YiziMarkdown',
    visible: false,
    decorations: false,
    focus: true,
    skipTaskbar: true,
  })

  // 等待窗口真正创建（失败时 Tauri 会发 tauri://error），再按物理像素定位
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error === undefined) resolve()
      else reject(error instanceof Error ? error : new Error(String(error)))
    }
    const timer = setTimeout(() => finish(new Error('presentation window timeout')), 12000)
    win.once('tauri://created', () => finish())
    win.once('tauri://error', (event) => finish((event as { payload?: unknown })?.payload ?? 'create failed'))
  })

  await win.setPosition(new PhysicalPosition(Math.round(screen.x), Math.round(screen.y)))
  await win.setSize(new PhysicalSize(Math.round(screen.width), Math.round(screen.height)))
}
