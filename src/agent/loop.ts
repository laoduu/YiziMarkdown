/**
 * The agent loop: a step, its tool calls run, their results sent back, until
 * the model replies or the steps run out.
 *
 * The decisions here are the ones that were measured, not guessed (see
 * AGENT-PLAN.md §4.2): a garbled step is retried once per request, reads run
 * together while writes stay in order, a step can settle the request, and the
 * last steps carry a note so the model delivers instead of running out.
 *
 * Nothing in this file touches the DOM, Tauri or a provider - tests drive it
 * with a scripted `step`.
 */

import type {
  AgentTurn,
  LoopEvent,
  StepResult,
  ToolCallTurn,
  ToolOutput,
  ToolRun,
} from './types'

/** The reply of an exchange that ran out of steps; the model reads it when
 *  asked to go on. */
export const OUT_OF_STEPS =
  '(Stopped at the step limit before finishing. Ask me to continue, or narrow the request.)'

/** Told to the model when it ends a step with no text at all (some reasoning
 *  models emit only thinking); retried once so the user does not get a blank bubble. */
export const EMPTY_REPLY_NUDGE =
  '[Your last response contained no text. Answer the user in plain text, or call a tool if you still need to do work.]'

/** 内部记账用的助手标记（直接写入 / 批量写入），不是给用户看的回复。
 *  它们会留在历史里，模型偶尔会原样抄回来，需要当作空回复重试。 */
export function isInternalMarker(text: string): boolean {
  const value = text.trim()
  return (
    /^\[Wrote the requested text into the document \(\d+ characters\)\.\]$/.test(value) ||
    /^\[Wrote \d+ sections into the document\.\]$/.test(value) ||
    /^\[Revised \d+ sections; changes are pending review in the document\.\]$/.test(value)
  )
}

/** How many read-only calls of one step run at once. */
export const MAX_CONCURRENT_TOOLS = 4

export interface LoopOptions {
  /** The conversation before this request, oldest first. */
  history: AgentTurn[]
  /** What the user just sent. */
  userTurn: AgentTurn
  /** Steps this request may take. */
  maxSteps: number
  /** One model step: the whole history in, what it produced out. */
  step: (turns: AgentTurn[]) => Promise<StepResult>
  /** Runs one call. */
  executeTool: (call: ToolCallTurn) => Promise<ToolOutput>
  /** How a named tool's calls are run. */
  howToRun: (name: string) => ToolRun
  onEvent: (event: LoopEvent) => void
  /** Whether the user stopped the request. Checked before each step. */
  cancelled?: () => boolean
  /** Whether a plan must exist before a final answer. While true, a text-only
   *  step is rejected: the model is told to plan first, instead of answering
   *  everything in one long chain. */
  planRequired?: () => boolean
  /** Whether a visible plan still has open steps. When it does, a step that
   *  would otherwise end the request continues instead — a general agent
   *  finishes the plan, not just its current step. */
  unfinished?: () => boolean
  /** Messages the user sent into the running request: read after each step's
   *  tool results, and put on as user turns so the next step sees them. */
  steer?: () => AgentTurn[]
}

/** What the model is told when it tries to finish while the plan still has
 *  open steps. Appended to the last tool result so role alternation stays
 *  valid; a `done` step gets it as a user turn. */
export const CONTINUE_PLAN =
  '[The request has several parts and the plan still has open steps. If you have not made a plan yet, call update_plan first with one step per part. Otherwise continue now with the current step: do its work (read, search or propose as needed), then call update_plan marking it done and the next one in progress. Do not repeat work already done. Give your final reply only after every step is done.]'

/** Told to the model when it answers before making the required plan. */
export const PLAN_FIRST =
  '[Do not answer yet. This request has several parts: call update_plan first, with one step per part, and do no other work in this step. The answer starts after the plan exists.]'

/** Runs the tool-calling loop until the model gives a final answer or
 *  `maxSteps` is hit. Returns the new turns only - what the frontend adds to
 *  its history.
 *
 *  A step whose calls are all settled and that came with text ends the
 *  exchange, that text being the reply.
 *
 *  A step's turns are recorded as all its calls, then all their results, so a
 *  ToolCall right after a ToolResult always starts a new step; grouping calls
 *  by step is how every provider's wire format expects them.
 *
 *  Results are recorded in call order whatever order they finish in.
 */
export async function runAgentLoop(options: LoopOptions): Promise<AgentTurn[]> {
  const { maxSteps, step, executeTool, howToRun, onEvent } = options
  const turns: AgentTurn[] = [...options.history]
  const added: AgentTurn[] = [options.userTurn]
  turns.push(options.userTurn)
  let retried = false
  let emptyRetried = false
  /** How many text-only steps were rejected for skipping the plan. Capped so
   *  a model that refuses to plan cannot loop for the whole budget. */
  let planRejections = 0

  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex++) {
    if (options.cancelled?.()) return added

    let result = await step(turns)
    // A garbled step is retried once per request: it is usually a sampling
    // accident, but text that really contains U+FFFD must not cost a retry on
    // every step.
    if (!retried && garbled(result)) {
      retried = true
      onEvent({ type: 'retry' })
      if (options.cancelled?.()) return added
      result = await step(turns)
    }

    if (result.kind === 'done') {
      // A multi-part request must not be answered in one long chain: reject
      // the text-only step and make the model plan first. The streamed text
      // is replaced by the final reply when the loop settles.
      if (options.planRequired?.() && planRejections < 2) {
        planRejections++
        appendNudge(turns, PLAN_FIRST)
        continue
      }
      // 空回复（只有思考、没有正文）或模型把内部写入标记抄回来时重试一次，
      // 避免用户只看到一个空白气泡或 `[Wrote ...]` 这种内部文字。
      if ((result.text.trim() === '' || isInternalMarker(result.text)) && !emptyRetried) {
        emptyRetried = true
        appendNudge(turns, EMPTY_REPLY_NUDGE)
        continue
      }
      const turn: AgentTurn = { kind: 'assistant', text: result.text }
      turns.push(turn)
      added.push(turn)
      // A reply is not the end while the plan still has open steps: the model
      // answers one step, then stops. Continue with a nudge the panel does not
      // show as a user message.
      if (options.unfinished?.()) {
        turns.push({ kind: 'user', text: CONTINUE_PLAN })
        continue
      }
      return added
    }

    const calls = result.turns.filter(
      (turn): turn is ToolCallTurn => turn.kind === 'toolCall',
    )
    // Prose written with the calls is the reply when the step settles.
    const reply = result.turns.find(
      (turn): turn is Extract<AgentTurn, { kind: 'assistant' }> =>
        turn.kind === 'assistant' && turn.text.trim() !== '',
    )

    const amends = calls.some((call) => howToRun(call.name) === 'amending')
    // Reported once their arguments are final, so the UI never shows the
    // model's version of a call the tool corrected.
    if (!amends) for (const call of calls) onEvent({ type: 'turn', turn: call })

    const outputs = await runCalls(calls, executeTool, howToRun, options.cancelled)
    for (const [index, output] of outputs.entries()) {
      if (output.callArguments !== undefined) calls[index].arguments = output.callArguments
    }

    for (const call of calls) {
      if (amends) onEvent({ type: 'turn', turn: call })
      turns.push(call)
      added.push(call)
    }

    const remaining = maxSteps - stepIndex - 1
    const count = calls.length
    const settled =
      count > 0 &&
      outputs.every((output) => output.settled) &&
      !(count === 1 && outputs[0].settlesWithOthers)

    for (const [index, call] of calls.entries()) {
      const output = outputs[index]
      const resultTurn: AgentTurn = {
        kind: 'toolResult',
        callId: call.callId,
        output: output.text,
        ...(output.refused === undefined ? {} : { refused: output.refused }),
      }
      onEvent({ type: 'turn', turn: resultTurn })
      added.push(resultTurn)
      // The budget note goes on the step's last result only, and only when
      // first sent, so earlier turns (and their prompt cache) stay unchanged.
      const note = index + 1 === count ? budgetNote(remaining) : null
      turns.push(note ? withNote(resultTurn, note) : resultTurn)
    }

    if (reply && settled) {
      added.push(reply)
      if (options.unfinished?.()) {
        // Keep the model's line in this request's history, then ask it to
        // continue. `reply` is an assistant turn, so the nudge as a user turn
        // keeps Anthropic's role alternation valid.
        turns.push(reply)
        turns.push({ kind: 'user', text: CONTINUE_PLAN })
        continue
      }
      return added
    }

    for (const turn of options.steer?.() ?? []) {
      onEvent({ type: 'turn', turn })
      turns.push(turn)
      added.push(turn)
    }
  }

  // Out of steps while the model still wanted tools: without a reply the UI
  // would show the previous exchange's answer as this one's.
  const exhausted: AgentTurn = { kind: 'assistant', text: OUT_OF_STEPS }
  added.push(exhausted)
  return added
}

/** Runs one step's calls and returns their outputs in call order: a run of
 *  `concurrent` calls together (bounded), every other call on its own once
 *  the calls before it are done. */
async function runCalls(
  calls: ToolCallTurn[],
  executeTool: (call: ToolCallTurn) => Promise<ToolOutput>,
  howToRun: (name: string) => ToolRun,
  cancelled?: () => boolean,
): Promise<ToolOutput[]> {
  const outputs: ToolOutput[] = []
  let at = 0
  while (at < calls.length) {
    if (cancelled?.()) break
    if (howToRun(calls[at].name) !== 'concurrent') {
      outputs.push(await executeTool(calls[at]))
      at++
      continue
    }
    let end = at
    while (end < calls.length && howToRun(calls[end].name) === 'concurrent') end++
    const batch = calls.slice(at, end)
    // Bounded concurrency rather than all at once: a step can name more reads
    // than the network or the disk wants open at the same time.
    outputs.push(...(await mapBounded(batch, MAX_CONCURRENT_TOOLS, executeTool)))
    at = end
  }
  return outputs
}

/** `items` mapped by `run`, at most `limit` at a time, in order. */
async function mapBounded<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await run(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

/** Whether a step came back with U+FFFD in its text or a tool call's
 *  arguments. Some servers decode byte-level tokens one at a time and send a
 *  replacement character for each byte of a split character; the escaped form
 *  comes from servers that JSON-encode with ASCII escapes. */
export function garbled(result: StepResult): boolean {
  const broken = (text: string) =>
    text.includes('\uFFFD') || text.includes('\\ufffd') || text.includes('\\uFFFD')
  if (result.kind === 'done') return broken(result.text)
  return result.turns.some((turn) =>
    turn.kind === 'toolCall'
      ? broken(turn.arguments)
      : turn.kind === 'assistant'
        ? broken(turn.text)
        : false,
  )
}

/** What the model is told after a step with `remaining` steps still to come,
 *  when they are few, so it delivers instead of running out mid-task. */
export function budgetNote(remaining: number): string | null {
  if (remaining !== 1 && remaining !== 2) return null
  const steps = remaining === 1 ? '1 step' : '2 steps'
  return `[Only ${steps} left in this request: stop gathering or checking and deliver your result now - send any edit proposals, then give your final reply, saying what is done and what is left if you didn't get through it all.]`
}

/** A tool result with `note` after its output. */
function withNote(turn: AgentTurn, note: string): AgentTurn {
  if (turn.kind !== 'toolResult') return turn
  return { ...turn, output: `${turn.output}\n\n${note}` }
}

/** Put a nudge into the history without creating two user turns in a row:
 *  merge it into the last user turn or tool result, else add one. */
function appendNudge(turns: AgentTurn[], note: string): void {
  const last = turns[turns.length - 1]
  if (last?.kind === 'user') {
    turns[turns.length - 1] = last.text.includes(note)
      ? last
      : { ...last, text: `${last.text}\n\n${note}` }
    return
  }
  if (last?.kind === 'toolResult') {
    turns[turns.length - 1] = withNote(last, note)
    return
  }
  turns.push({ kind: 'user', text: note })
}
