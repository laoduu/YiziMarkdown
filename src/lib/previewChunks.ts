/**
 * 把长 Markdown 切成适合分块预览的段：优先在标题处切，单段过长时在空行处切。
 *
 * 目的不是语义完美，而是让 596k 的文档不要一次性 `markdown-it.render` 把主线程
 * 占满。段与段之间保留原始行号，`data-source-line` 仍然指向整篇的位置。
 *
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 */

export interface PreviewChunk {
  text: string
  /** 这一段第一行在整篇里的 0 基行号。 */
  lineOffset: number
}

/** 默认目标段大小：一个段渲染大约几十毫秒，留出时间响应用户。 */
export const PREVIEW_CHUNK_CHARS = 30_000

export function splitPreviewChunks(
  content: string,
  target = PREVIEW_CHUNK_CHARS,
): PreviewChunk[] {
  if (content === '') return []
  const lines = content.split('\n')
  const chunks: PreviewChunk[] = []
  let start = 0
  let size = 0
  let inFence = false
  let fenceChar = ''

  const push = (end: number) => {
    if (end <= start) return
    const text = lines.slice(start, end).join('\n')
    if (text.trim() !== '') chunks.push({ text, lineOffset: start })
    start = end
    size = 0
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const fence = line.match(/^\s*(`{3,}|~{3,})/)
    if (fence) {
      const char = fence[1][0]
      if (!inFence) {
        inFence = true
        fenceChar = char
      } else if (char === fenceChar) {
        inFence = false
      }
    }

    size += line.length + 1
    const heading = !inFence && /^#{1,6}\s/.test(line)
    // 到标题且当前段已经够大：在标题之前切，标题归下一段。
    if (heading && size >= target && i > start) {
      push(i)
      continue
    }
    // 没有标题可切时，在空行处切；避免一个段无限大。
    if (!inFence && size >= target * 1.5 && line.trim() === '' && i + 1 < lines.length) {
      push(i + 1)
    }
  }
  push(lines.length)
  return chunks.length > 0 ? chunks : [{ text: content, lineOffset: 0 }]
}
