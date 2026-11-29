/**
 * 演示进度记忆：退出演示（Esc、被全屏打断、切到别的窗口后关掉）之后再进演示，
 * 能接着上次那一页/那一条列表继续讲，而不是从封面重新来过。
 *
 * 为什么按**文档**而不是按会话存：讲课时同一份教案会被反复打开，进度应当跟着文档走；
 * 同一份文档下一次再演示时，旧进度会被新进度覆盖，不会无限堆积。
 *
 * 这里刻意不依赖 React / zustand / tauri：纯函数 + 可注入的 storage，
 * 方便 `node --test` 直接验证（见 tests/presentationProgress.test.ts）。
 */

export interface PresentationProgress {
  /** 0-based 页索引 */
  index: number
  /** 该页已展开的片段数（列表逐条显示时；没开片段为 0） */
  fragment: number
  /** 保存时的总页数（仅用于展示与越界夹取，文档改短了以新的页数为准） */
  total: number
  /** 保存时间戳（毫秒） */
  updatedAt: number
}

/** localStorage 键前缀：一个文档一条记录 */
export const PROGRESS_STORAGE_PREFIX = 'yizimarkdown.presentation.progress.'

/** 进度记录最长保留时间：过期条目在下次保存时顺手清掉，避免 localStorage 越攒越多 */
export const PROGRESS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** 只用到 Storage 的这几个方法，测试可传内存实现 */
export interface ProgressStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  readonly length?: number
  key?(index: number): string | null
}

/** 文档身份：只要有稳定的 filePath / 远程路径就能跨重启续播 */
export interface ProgressDocRef {
  id?: string | null
  filePath?: string | null
  remote?: { path: string } | null
}

/**
 * 生成进度键。
 *
 * 优先级：远程路径 > 本地路径 > tab id。
 * - 云端文档的 `filePath` 只是本地缓存镜像，换机器/清缓存就会变，远程路径才稳定；
 * - 未保存的新文档没有路径，退回 tab id：同一次运行里切窗口再回来仍能续播。
 */
export function presentationProgressKey(doc: ProgressDocRef | null | undefined): string | null {
  if (!doc) return null
  const remotePath = doc.remote?.path?.trim()
  if (remotePath) return `remote:${normalizeDocPath(remotePath)}`
  const filePath = doc.filePath?.trim()
  if (filePath) return `file:${normalizeDocPath(filePath)}`
  const id = doc.id?.trim()
  if (id) return `tab:${id}`
  return null
}

/** 统一分隔符、去掉尾部斜杠，避免同一路径因写法不同存成两条 */
function normalizeDocPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

function toNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** 宽松解析：坏数据一律当作「没有进度」，绝不让演示入口因为历史垃圾数据而报错 */
export function parsePresentationProgress(raw: string | null | undefined): PresentationProgress | null {
  if (!raw) return null
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const o = data as Record<string, unknown>
  const index = toNonNegativeInt(o.index)
  const fragment = toNonNegativeInt(o.fragment)
  const total = toNonNegativeInt(o.total)
  const updatedAt = toNonNegativeInt(o.updatedAt)
  return { index, fragment, total, updatedAt }
}

/** 页面停在第一页、片段也没展开 ⇒ 没有可续播的内容，别打扰用户 */
export function hasResumableProgress(progress: PresentationProgress | null | undefined): boolean {
  if (!progress) return false
  return progress.index > 0 || progress.fragment > 0
}

/**
 * 文档改过（页数变少）后把旧进度夹回当前范围：
 * 索引越界时落到最后一页，片段数清零（新内容没有对应的展开状态）。
 */
export function clampPresentationProgress(progress: PresentationProgress, total: number): PresentationProgress {
  const nextTotal = toNonNegativeInt(total)
  if (nextTotal === 0) return { ...progress, index: 0, fragment: 0, total: 0 }
  if (progress.index < nextTotal) return { ...progress, total: nextTotal }
  return { ...progress, index: nextTotal - 1, fragment: 0, total: nextTotal }
}

/** localStorage 在 SSR / 测试环境不可用时返回 null，调用方按「没有存储」处理 */
function defaultStorage(): ProgressStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    return null
  }
}

export function loadPresentationProgress(
  key: string | null,
  storage: ProgressStorage | null = defaultStorage(),
): PresentationProgress | null {
  if (!key || !storage) return null
  try {
    return parsePresentationProgress(storage.getItem(PROGRESS_STORAGE_PREFIX + key))
  } catch {
    return null
  }
}

/** 顺手清掉过期条目：只在保存时做，读路径保持零开销 */
function pruneExpired(storage: ProgressStorage, now: number): void {
  if (typeof storage.length !== 'number' || typeof storage.key !== 'function') return
  const stale: string[] = []
  for (let i = 0; i < storage.length; i += 1) {
    const storageKey = storage.key(i)
    if (!storageKey || !storageKey.startsWith(PROGRESS_STORAGE_PREFIX)) continue
    const progress = parsePresentationProgress(storage.getItem(storageKey))
    // 解析失败的条目也一并清掉（来自旧版本/被外部破坏）
    if (!progress || now - progress.updatedAt > PROGRESS_MAX_AGE_MS) stale.push(storageKey)
  }
  for (const storageKey of stale) {
    try {
      storage.removeItem(storageKey)
    } catch {
      // 单个 key 删不掉不影响本次保存
    }
  }
}

export function savePresentationProgress(
  key: string | null,
  progress: PresentationProgress,
  storage: ProgressStorage | null = defaultStorage(),
): void {
  if (!key || !storage) return
  try {
    pruneExpired(storage, progress.updatedAt || Date.now())
    storage.setItem(PROGRESS_STORAGE_PREFIX + key, JSON.stringify(progress))
  } catch {
    // 配额满 / 隐私模式：演示本身继续，只是下次不能续播
  }
}

export function clearPresentationProgress(
  key: string | null,
  storage: ProgressStorage | null = defaultStorage(),
): void {
  if (!key || !storage) return
  try {
    storage.removeItem(PROGRESS_STORAGE_PREFIX + key)
  } catch {
    // 忽略：清不掉最多下次多问一句
  }
}
