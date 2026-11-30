/**
 * 对话输入区「文本胶囊」（📄 选中文本 / ⚡ 技能）的可见文案。
 *
 * 为什么需要压平空白：胶囊渲染在 `.ai-chat-editor` 里，那个容器是 `white-space: pre-wrap`，
 * 选中文本里的 `\n` 会在胶囊内部变成真换行 —— 首行很短、后面跟着空行或长段落的选段最明显：
 * 胶囊被撑成多行、高度翻倍，挤得输入区很难看。
 *
 * 这里把连续空白（换行 / 制表符 / 缩进）压成单个空格；真正的宽度超限由 CSS 的
 * `max-width` + `text-overflow: ellipsis` 负责省略。默认只留 8 个字符 —— 胶囊是「提示
 * 这段文字是选中内容的载体」，不需要靠它读内容（hover 气泡里有全文），太长反而挤占输入区。
 * 完整文本另存在 capsuleTextMap 里，hover 气泡仍能看到全文。
 */
export function capsuleLabel(text: string, max = 8): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}
