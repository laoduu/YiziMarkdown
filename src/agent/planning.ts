/**
 * 这句话是不是「多件事」：需要先列计划，再一件一件做。
 *
 * 保守判断：宁可放过一两个单段编辑，也不要把一整段简单改写拆成计划。
 * 纯逻辑，`node --test` 能直接跑。
 */

/** 需要计划时返回 true。 */
export function needsPlan(message: string): boolean {
  const text = message.trim()
  if (!text) return false

  // 两个以上的问号：多个问题。
  if ((text.match(/[?？]/g) ?? []).length >= 2) return true

  // 编号/项目符号列表里有两项以上。
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  const listed = lines.filter((line) => /^\s*(?:\d+[.)、）]|[-*•])\s+/.test(line)).length
  if (listed >= 2) return true

  // 明确说「几件事 / 多个问题 / 多项」。
  if (/(几件事|两件事|三件事|四件事|几项|多项|多个问题|几个问题|多个操作|几个操作)/.test(text)) {
    return true
  }

  // 通篇核对/检查：范围词 + 核对类动词。
  if (
    /(文章|全文|整篇|全篇|通篇|每一|每个|每一项|每一处|所有|全部)/.test(text) &&
    /(核实|核对|检查|审查|校对|查证|验证|梳理|事实核查)/.test(text)
  ) {
    return true
  }

  // 明确的分步/逐项说法。
  if (/(先.{0,30}再|分两步|分几步|分别|逐一|逐个|逐条|逐项|逐句|每段|每一段|每个部分|各段|全文|整篇|所有章节|各章节)/.test(text)) {
    return true
  }

  // 两个以上的引号标题，并且要求「都/分别/各自/每」处理。
  const quoted = (text.match(/[「“"『][^」”"』]+[」”"』]/g) ?? []).length
  if (quoted >= 2 && /(都|分别|各自|每)/.test(text)) return true

  // 三个以上不同的操作动词，且句子够长：多半是「核实 A、整理 B、再写 C」。
  const verbs = text.match(
    /(改|写|查|核对|核实|整理|删除|添加|翻译|润色|压缩|展开|总结|列出|生成|替换|搜索|比较|检查)/g,
  )
  if ((verbs?.length ?? 0) >= 3 && text.length >= 30) return true

  return false
}
