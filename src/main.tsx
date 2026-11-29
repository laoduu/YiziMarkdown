import React from 'react'
import ReactDOM from 'react-dom/client'
// Constructable Stylesheets polyfill：支持 macOS < 13.3 的旧 WebKit（mermaid 依赖它）
import 'construct-style-sheets-polyfill'
// highlight.js 代码高亮样式：变量化版本，跟随主题（取代写死的浅色 github.css）
import './styles/hljs-theme.css'
import App from './App'
import PresentationWindow from './components/PresentationWindow'
import './styles/globals.css'
import { applyInstallLanguage, applySystemLanguageOnFirstRun } from './lib/installLanguage'

/** 独立演示窗口（多屏演示）只渲染幻灯片，不启动编辑器。
 *  以窗口 label 为准（创建窗口时 URL 不带 query，避免 Tauri 把 ?present=1 当成路径）；
 *  保留 query 判断便于在普通浏览器里手动调试。 */
const isPresentationWindow = (() => {
  try {
    const label = (window as any).__TAURI_INTERNALS__?.metadata?.currentWindow?.label
    if (label === 'presentation') return true
  } catch {}
  return new URLSearchParams(window.location.search).has('present')
})()

/**
 * 先交接「安装时选的语言」，再渲染首帧。
 *
 * 顺序很重要：设置默认语言是简体中文，若先渲染再改语言，非中文用户会看到
 * 一帧中文闪一下。这里 await 一次 IPC（注册表/命令行读取，微秒级）换取
 * 「打开即是安装语言」的正确观感；失败（非 Tauri 环境、读不到）就按默认继续。
 *
 * 没有安装器语言时（便携版 / macOS / Linux / 浏览器预览），首次启动按系统语言
 * 初始化；系统语言不在支持列表内则回退英文，避免不懂中文的用户卡在中文界面。
 */
async function bootstrap() {
  // 演示窗口：界面只是一层幻灯片，语言/主题都已随快照或本地设置就绪，直接渲染
  if (isPresentationWindow) {
    ReactDOM.createRoot(document.getElementById('root')!).render(
      <React.StrictMode>
        <PresentationWindow />
      </React.StrictMode>,
    )
    return
  }

  let installLanguageApplied = false
  try {
    installLanguageApplied = await applyInstallLanguage()
  } catch (e) {
    console.error('[boot] apply install language failed:', e)
  }
  if (!installLanguageApplied) {
    try {
      applySystemLanguageOnFirstRun()
    } catch (e) {
      console.error('[boot] apply system language failed:', e)
    }
  }
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
}

void bootstrap()
