/**
 * 独立演示窗口（第二块屏幕）的根组件。
 *
 * 由 main.tsx 在 URL 带 `?present=1` 时挂载：不启动编辑器，只把主窗口传来的
 * 文档快照渲染成幻灯片。窗口本身由主窗口创建并摆到目标屏幕，这里负责：
 *   1. 读取快照（localStorage，见 lib/presentationWindow.ts）
 *   2. 预热核心渲染器 + 启动插件（与主窗口一致，避免公式/图表先出源码）
 *   3. 内容就绪后自行 show + 全屏（主窗口创建时是隐藏的，避免白屏闪烁）
 *   4. 把翻页进度写回同一个进度记录（退出后主窗口仍能续播）
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import Slideshow from './Slideshow'
import { useSettingsStore } from '../stores/settingsStore'
import { ensureCoreRenderers } from '../renderers/index'
import { getStartupPluginIds, loadPlugin } from '../plugins/registry'
import { readPresentationPayload, type PresentationWindowPayload } from '../lib/presentationWindow'
import { savePresentationProgress } from '../lib/presentationProgress'

/** 兜底：内容迟迟没就绪也要把窗口显示出来，别留一个看不见的全屏窗口 */
const REVEAL_FALLBACK_MS = 5000

export default function PresentationWindow() {
  const [payload, setPayload] = useState<PresentationWindowPayload | null>(() => readPresentationPayload())
  const [ready, setReady] = useState(false)
  const enabledPlugins = useSettingsStore((s) => s.enabledPlugins)
  const pluginConfigs = useSettingsStore((s) => s.pluginConfigs)
  const revealedRef = useRef(false)

  const reveal = useCallback(() => {
    if (revealedRef.current) return
    revealedRef.current = true
    const win = getCurrentWindow()
    void (async () => {
      // 先全屏再显示：hidden 状态下设置不会被用户看到中间态
      try { await win.setFullscreen(true) } catch {}
      try { await win.show() } catch {}
      // 部分平台对 hidden 窗口的全屏请求无效：显示后再确认一次
      try {
        if (!(await win.isFullscreen())) await win.setFullscreen(true)
      } catch {}
      try { await win.setFocus() } catch {}
    })()
  }, [])

  // 核心公式 / 启动插件加载完再渲染（与 App 的启动顺序一致）
  useEffect(() => {
    if (!payload) return
    let alive = true
    Promise.all([
      ensureCoreRenderers(),
      ...getStartupPluginIds(enabledPlugins).map((id) => loadPlugin(id)),
    ])
      .catch(() => {})
      .finally(() => { if (alive) setReady(true) })
    return () => { alive = false }
    // 插件列表只在窗口启动瞬间取一次；后续主窗口改设置不影响本次演示
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload])

  // 快照理论上在窗口创建前就写好了；极少数时序/读写失败时稍后重试一次
  useEffect(() => {
    if (payload) return
    const timer = setTimeout(() => setPayload(readPresentationPayload()), 300)
    return () => clearTimeout(timer)
  }, [payload])

  // 内容就绪后显示；或超时兜底显示
  useEffect(() => {
    if (!payload || !ready) return
    reveal()
  }, [payload, ready, reveal])

  useEffect(() => {
    const timer = setTimeout(reveal, REVEAL_FALLBACK_MS)
    return () => clearTimeout(timer)
  }, [reveal])

  // 没有快照时只留一块黑屏：Esc 关闭，别让用户困在看不见的窗口里
  useEffect(() => {
    if (payload) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void getCurrentWindow().close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [payload])

  if (!payload) {
    return <div style={{ position: 'fixed', inset: 0, background: '#000' }} />
  }

  if (!ready) {
    return <div style={{ position: 'fixed', inset: 0, background: '#000' }} />
  }

  return (
    <Slideshow
      content={payload.content}
      title={payload.title}
      enabledPlugins={enabledPlugins}
      pluginConfigs={pluginConfigs}
      currentTheme={payload.theme}
      isDark={payload.dark}
      initialSlide={payload.initialSlide}
      initialFragment={payload.initialFragment}
      baseDir={payload.baseDir}
      standalone
      onProgress={(progress) => {
        if (progress.total <= 0) return
        savePresentationProgress(payload.progressKey, { ...progress, updatedAt: Date.now() })
      }}
      onExit={() => { void getCurrentWindow().close() }}
    />
  )
}
