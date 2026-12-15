/**
 * 请求判定：先回答「产出什么、落在哪、何时生效」，再决定走哪条通道。
 *
 * 这不是另一个路由模型调用，而是一组保守、可测试的规则：写作场景里大多
 * 数请求都能从措辞和文档状态看出类型。判错时退回原来的 agent 通道，而
 * 不是把内容写进错误的位置。
 *
 * 纯逻辑，不引 Tauri / DOM，`node --test` 能直接跑。
 */

import type { DocContext } from './tools/context.ts'
import type { RouteDecision } from './route.ts'
import { needsPlan } from './planning.ts'

/** 任务大类。 */
export type TaskKind = 'answer' | 'compose' | 'revise' | 'research' | 'structure'

/** 产出落在哪、何时生效。 */
export type TaskStyle = 'reply' | 'direct' | 'review'

/** 写入/回答的目标位置。 */
export type TaskTarget = 'chat' | 'cursor' | 'end' | 'document' | 'selection'

/** 一次任务可完成还是需要多步。 */
export type TaskScale = 'single' | 'multi'

/** 给用户看、也决定执行通道的任务约定。 */
export interface TaskContract {
  kind: TaskKind
  style: TaskStyle
  target: TaskTarget
  scale: TaskScale
  /** 结构化长篇：先提供提纲（Phase B 落地；Phase A 记为长篇并保留选项）。 */
  outlineFirst: boolean
  /** 判定依据，写进诊断/测试，不展示给用户。 */
  reason: string
}

const RESEARCH =
  /(核实|核对|查证|事实核查|求证|查找?资料|查资料|检索|对比来源|fact[\s-]?check|verify|research|look\s+up)/i

const REVISE =
  /(润色|改写|重写|精简|压缩|收紧|改短|写短|缩短|简洁|精炼|翻译|校对|修正|修改|调整|删除|删掉|去掉|替换|整理|统一.{0,4}(语气|风格|格式)|polish|rewrite|shorten|tighten|translate|proofread|revise|fix|delete|remove)/i

const COMPOSE =
  /(写|撰写|起草|创作|生成|续写|继续写|接着写|扩写|补充|添加|插入|来一段|列.{0,2}提纲|大纲|draft|write|compose|continue|generate|add|insert)/i

const APPEND =
  /(续写|继续写|接着写|文末|末尾|结尾处?|追加|另起一段|append|continue|at the end)/i

const INSERT =
  /(插入|添加|补充|加一段|另起一段|光标|这里|insert|add)/i

const SELECTION = /(选中|这段|这句|这一句|这一段|该段|本节|这一节|第.{1,4}[节段章]|selection|this\s+(paragraph|section|sentence))/i

/** 需要工具才能回答的线索：给了 URL / 要读网页或来源。 */
const LINK = /(https?:\/\/|www\.|链接|网址|网页|url|link)/i

const QUESTION =
  /([?？]\s*$|吗\s*$|吗[，。,.!！\s]|什么|为什么|怎么|如何|哪(里|儿|些)?|是否|是不是|能不能|可不可以|讲讲|解释|总结|概括|梳理|what\b|why\b|how\b|explain|summarize|summarise|is it|does it|can you tell)/i

const LONG_FORM_WORDS =
  /(提纲|大纲|目录|分章节|分章|多章|章节|长篇|长文|论文|报告|方案|计划书|第一卷|第[一二三四五六七八九十\d]+卷|outline|chapters?|sections?|multi[\s-]?part)/i

/** 从请求文字里读出明确的目标字数/章数。 */
export function requestedSize(message: string): { chars: number; chapters: number } {
  let chars = 0
  let chapters = 0
  const unit = /(\d+|[一二三四五六七八九十百千万]+)\s*(字|章|节|回|words?|chapters?)/gi
  for (const match of message.matchAll(unit)) {
    const value = parseNumber(match[1])
    const label = match[2].toLowerCase()
    if (label === '章' || label === '节' || label === '回' || label.startsWith('chapter')) {
      chapters = Math.max(chapters, value)
    } else {
      chars = Math.max(chars, value)
    }
  }
  return { chars, chapters }
}

function parseNumber(text: string): number {
  if (/^\d+$/.test(text)) return Number(text)
  // 中文数字只用到常见量级（足够判断「千字以上」）。
  const digits: Record<string, number> = {
    零: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  }
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 }
  let total = 0
  let section = 0
  let number = 0
  for (const char of text) {
    if (char in digits) {
      number = digits[char]
    } else if (char in units) {
      const unit = units[char]
      if (number === 0) number = 1
      section += number * unit
      number = 0
    }
  }
  total += section + number
  return total
}

/** 判断是不是结构化长篇，需要先给提纲。 */
export function isLongForm(message: string): boolean {
  const { chars, chapters } = requestedSize(message)
  if (chars >= 1000 || chapters >= 3) return true
  return LONG_FORM_WORDS.test(message)
}

/** 判定一次请求的任务约定。 */
export function classifyTask(input: {
  message: string
  mode: 'ask' | 'edit'
  document: DocContext
}): TaskContract {
  const { message, mode, document } = input
  const text = message.trim()
  const emptyDocument = document.blocks.length === 0 || document.text.trim() === ''
  const multi = needsPlan(text)

  if (text === '') {
    return {
      kind: 'answer',
      style: 'reply',
      target: 'chat',
      scale: 'single',
      outlineFirst: false,
      reason: 'empty message',
    }
  }

  const reviseIntent = REVISE.test(text) && !APPEND.test(text)
  const appendIntent = APPEND.test(text)
  const composeIntent = COMPOSE.test(text)
  const question = QUESTION.test(text)

  // 明确要写/改文档时，不因为提到「引用」「来源」或带链接就当成核查：
  // 「写一篇论文，要有文献引用」是创作，不是去抓网页。
  if ((RESEARCH.test(text) || LINK.test(text)) && !composeIntent && !reviseIntent) {
    return {
      kind: 'research',
      style: 'reply',
      target: 'chat',
      scale: 'multi',
      outlineFirst: false,
      reason: 'research wording',
    }
  }

  // 只读模式（未开启修改 / 预览）永远不写文档。
  if (mode === 'ask') {
    return {
      kind: 'answer',
      style: 'reply',
      target: 'chat',
      scale: multi ? 'multi' : 'single',
      outlineFirst: false,
      reason: 'ask mode',
    }
  }

  if (!emptyDocument && reviseIntent) {
    return {
      kind: 'revise',
      style: 'review',
      target: SELECTION.test(text) ? 'selection' : 'document',
      scale: multi ? 'multi' : 'single',
      outlineFirst: false,
      reason: 'revise existing text',
    }
  }

  if (appendIntent || (composeIntent && !question)) {
    const longForm = isLongForm(text)
    const target: TaskTarget = emptyDocument
      ? 'document'
      : appendIntent
        ? 'end'
        : INSERT.test(text)
          ? 'cursor'
          : 'cursor'
    return {
      kind: 'compose',
      style: 'direct',
      target,
      scale: longForm || multi ? 'multi' : 'single',
      outlineFirst: longForm,
      reason: longForm ? 'structured long-form' : 'compose',
    }
  }

  // 「润色」等改写词出现在空白文档里没有意义：按生成处理过了；其余是问答。
  return {
    kind: 'answer',
    style: 'reply',
    target: 'chat',
    scale: multi ? 'multi' : 'single',
    outlineFirst: false,
    reason: question ? 'question' : 'default answer',
  }
}

/** 单次运行的能力上限：一次生成超过这个量基本做不到，提前说清楚。 */
export const MAX_CHAPTERS_PER_RUN = 20
export const MAX_CHARS_PER_RUN = 30_000

/** 请求是否明显超出一次运行的能力；返回给用户看的说明，没问题返回 null。 */
export function capabilityProblem(message: string): string | null {
  const text = message.trim()
  const { chars, chapters } = requestedSize(text)
  const endless = /(永不完结|无限(连载|续写|展开)|endless|never[\s-]?ending|infinite\s+(novel|book|story))/i.test(
    text,
  )
  if (!endless && chapters <= MAX_CHAPTERS_PER_RUN && chars <= MAX_CHARS_PER_RUN) return null
  const asked = endless
    ? 'an endless document'
    : chapters > 0
      ? `${chapters} chapters`
      : `${chars} characters`
  return (
    `This request is too large for one run: it asks for ${asked}. ` +
    `One run can produce at most ${MAX_CHAPTERS_PER_RUN} chapters or ${MAX_CHARS_PER_RUN.toLocaleString()} characters. ` +
    'Options: (1) generate an outline first and fill it in section by section, ' +
    '(2) ask for one section (a chapter or a few paragraphs) now, or ' +
    '(3) shorten the request.'
  )
}

/** 模型路由给出的任务约定 → 可执行的 TaskContract。
 *
 *  模型负责判断意图；本地只做安全校正：只读模式永不写文档、改写已有文本
 *  必须走修订、研究类必须走工具循环、空文档上没有「选区」。
 *  路由字段缺失或无效时退回本地规则。 */
export function contractFromDecision(
  decision: RouteDecision | null,
  input: { message: string; mode: 'ask' | 'edit'; document: DocContext },
): TaskContract {
  if (!decision?.contract) return classifyTask(input)
  const model = decision.contract
  const emptyDocument = input.document.blocks.length === 0 || input.document.text.trim() === ''
  const scale: TaskScale = decision.mode === 'direct' && !model.outlineFirst ? 'single' : 'multi'
  const reason = decision.reason || 'model decision'

  if (input.mode === 'ask') {
    return {
      kind: 'answer',
      style: 'reply',
      target: 'chat',
      scale,
      outlineFirst: false,
      reason,
    }
  }

  const kind = model.kind
  const style =
    kind === 'answer' || kind === 'research'
      ? 'reply'
      : kind === 'revise' || kind === 'structure'
        ? 'review'
        : model.style
  const target: TaskTarget =
    kind === 'answer' || kind === 'research'
      ? 'chat'
      : model.target === 'selection' && emptyDocument
        ? 'document'
        : model.target
  return {
    kind,
    style,
    target,
    // 研究与多步请求必须走工具循环，不能因为 mode=direct 就退化成单步直出。
    scale: kind === 'research' ? 'multi' : scale,
    outlineFirst: kind === 'answer' || kind === 'research' ? false : model.outlineFirst,
    reason,
  }
}

/** 用户是否已经确认提纲方向（按提纲写 / 直接写，不再先生成提纲）。 */
export function isOutlineConfirmation(message: string): boolean {
  return /(按提纲|根据提纲|照着提纲|按上面的提纲|按大纲|按(?:这个|此|这版|上面的)写|照着写|就这么写|开始写吧|^(?:好|好的|可以|确认|行)[，,。!！\s]|use the outline|from the outline|follow the outline|skip the outline|直接写|不用提纲|跳过提纲|write (it |the draft )?directly|go ahead)/i.test(
    message.trim(),
  )
}

/** 是否走单步直出通道：只有单步的 reply / 短 compose 才走。 */
export function usesDirectChannel(contract: TaskContract): boolean {
  if (contract.scale !== 'single') return false
  if (contract.outlineFirst) return false
  return contract.style === 'reply' || contract.style === 'direct'
}
