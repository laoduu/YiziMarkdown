/**
 * The agent loop's semantics, driven by a scripted model and fake tools.
 * No provider, no DOM - the point is that these behaviours are fixed before
 * any transport exists.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_CONCURRENT_TOOLS,
  OUT_OF_STEPS,
  budgetNote,
  garbled,
  isInternalMarker,
  runAgentLoop,
} from '../src/agent/loop.ts'
import type {
  AgentTurn,
  LoopEvent,
  StepResult,
  ToolCallTurn,
  ToolOutput,
  ToolRun,
} from '../src/agent/types.ts'

const user = (text: string): AgentTurn => ({ kind: 'user', text })
const call = (callId: string, name: string, args = '{}'): ToolCallTurn => ({
  kind: 'toolCall',
  callId,
  name,
  arguments: args,
})
const done = (text: string): StepResult => ({ kind: 'done', text })
const calls = (...turns: AgentTurn[]): StepResult => ({ kind: 'toolCalls', turns })

const ok = (text: string, extra: Partial<ToolOutput> = {}): ToolOutput => ({
  text,
  settled: false,
  ...extra,
})

/** A model that answers each step from a script, in order.
 *
 *  Each step's history is snapshotted: the loop hands the same array back,
 *  mutating it in place, so holding the reference would show every step the
 *  final state. */
function scripted(steps: StepResult[]) {
  let at = 0
  const seen: AgentTurn[][] = []
  const step = async (turns: AgentTurn[]): Promise<StepResult> => {
    seen.push([...turns])
    const next = steps[at++]
    if (!next) throw new Error(`the model was asked for step ${at}, past its script`)
    return next
  }
  return { step, seen, stepsTaken: () => at }
}

const loop = (
  options: Partial<Parameters<typeof runAgentLoop>[0]> & {
    step: Parameters<typeof runAgentLoop>[0]['step']
  },
) =>
  runAgentLoop({
    history: [],
    userTurn: user('hello'),
    maxSteps: 12,
    executeTool: async () => ok('ran'),
    howToRun: () => 'inOrder',
    onEvent: () => {},
    ...options,
  })

test('a step that is done returns the user turn and the reply', async () => {
  const model = scripted([done('Hi there.')])
  const turns = await loop({ step: model.step })

  assert.deepEqual(turns, [user('hello'), { kind: 'assistant', text: 'Hi there.' }])
})

test('a step with a tool call runs it and sends its result back', async () => {
  const model = scripted([
    calls(call('c1', 'read_document')),
    done('Read it.'),
  ])
  const ran: string[] = []
  const turns = await loop({
    step: model.step,
    executeTool: async (toolCall) => {
      ran.push(toolCall.callId)
      return ok('the document')
    },
  })

  assert.deepEqual(ran, ['c1'])
  assert.deepEqual(turns, [
    user('hello'),
    call('c1', 'read_document'),
    { kind: 'toolResult', callId: 'c1', output: 'the document' },
    { kind: 'assistant', text: 'Read it.' },
  ])
  // The second step saw the call and its result.
  assert.equal(model.seen[1].at(-2)?.kind, 'toolCall')
  assert.equal(model.seen[1].at(-1)?.kind, 'toolResult')
})

test('read-only calls of one step run together, within the concurrency cap', async () => {
  const model = scripted([
    calls(
      call('a', 'read_document'),
      call('b', 'read_document'),
      call('c', 'read_document'),
    ),
    done('did all three'),
  ])

  let running = 0
  let peak = 0
  await loop({
    step: model.step,
    howToRun: () => 'concurrent',
    executeTool: async () => {
      running++
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 5))
      running--
      return ok('read')
    },
  })

  assert.equal(peak, 3, 'all three reads were in flight at once')
  assert.ok(peak <= MAX_CONCURRENT_TOOLS)
})

test('more reads than the cap still finish, capped in flight', async () => {
  const many = Array.from({ length: 9 }, (_, i) => call(`c${i}`, 'read_document'))
  const model = scripted([calls(...many), done('done')])

  let running = 0
  let peak = 0
  const results = await loop({
    step: model.step,
    howToRun: () => 'concurrent',
    executeTool: async (toolCall) => {
      running++
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 2))
      running--
      return ok(toolCall.callId)
    },
  })

  assert.equal(peak, MAX_CONCURRENT_TOOLS)
  // Results stay in call order whatever order they finished in.
  const outputs = results.filter((t) => t.kind === 'toolResult')
  assert.deepEqual(
    outputs.map((t) => (t.kind === 'toolResult' ? t.output : '')),
    many.map((c) => c.callId),
  )
})

test('a write stays in order around a batch of reads', async () => {
  const model = scripted([
    calls(
      call('r1', 'read_document'),
      call('r2', 'read_document'),
      call('w1', 'propose_edit'),
      call('r3', 'read_document'),
    ),
    done('done'),
  ])

  const runs: string[] = []
  const runsOf: Record<string, ToolRun> = {
    read_document: 'concurrent',
    propose_edit: 'inOrder',
  }
  await loop({
    step: model.step,
    howToRun: (name) => runsOf[name] ?? 'inOrder',
    executeTool: async (toolCall) => {
      runs.push(`start:${toolCall.callId}`)
      await new Promise((resolve) => setTimeout(resolve, 3))
      runs.push(`end:${toolCall.callId}`)
      return ok('ok')
    },
  })

  // Both reads begin before either ends; the write's start comes after both
  // reads finished; the last read starts only after the write finished.
  assert.deepEqual(runs.slice(0, 2).sort(), ['start:r1', 'start:r2'])
  assert.ok(runs.indexOf('start:w1') > runs.indexOf('end:r1'))
  assert.ok(runs.indexOf('start:w1') > runs.indexOf('end:r2'))
  assert.ok(runs.indexOf('start:r3') > runs.indexOf('end:w1'))
})

test('every call settled and a reply written with them ends the exchange', async () => {
  const model = scripted([
    calls(
      { kind: 'assistant', text: 'Tightened it.' },
      call('e1', 'propose_edit'),
    ),
  ])

  const turns = await loop({
    step: model.step,
    executeTool: async () => ok('Edit proposed', { settled: true, refused: false }),
  })

  assert.deepEqual(turns.at(-1), { kind: 'assistant', text: 'Tightened it.' })
  assert.equal(model.stepsTaken(), 1, 'no second step was taken')
})

test('unsettled calls keep the loop going even with a reply present', async () => {
  const model = scripted([
    calls({ kind: 'assistant', text: 'Reading…' }, call('r1', 'read_document')),
    calls({ kind: 'assistant', text: 'Tightened it.' }, call('e1', 'propose_edit')),
  ])

  const turns = await loop({
    step: model.step,
    executeTool: async (toolCall) =>
      toolCall.name === 'read_document'
        ? ok('text', { settled: false })
        : ok('Edit proposed', { settled: true }),
  })

  assert.equal(model.stepsTaken(), 2)
  assert.deepEqual(turns.at(-1), { kind: 'assistant', text: 'Tightened it.' })
})

test('a lone call that only settles beside others does not end the step', async () => {
  const model = scripted([
    calls({ kind: 'assistant', text: 'Marked the words.' }, call('n1', 'add_comment')),
    done('Also tightened a sentence.'),
  ])

  const turns = await loop({
    step: model.step,
    executeTool: async () =>
      ok('Comment added', { settled: true, settlesWithOthers: true }),
  })

  assert.equal(model.stepsTaken(), 2, 'a lone comment asked the model on')
  assert.deepEqual(turns.at(-1), { kind: 'assistant', text: 'Also tightened a sentence.' })
})

test('an amending tool rewrites its call arguments in the history', async () => {
  const model = scripted([calls(call('e1', 'propose_edit', '{"block":"old"}')), done('ok')])

  const turns = await loop({
    step: model.step,
    howToRun: () => 'amending',
    executeTool: async () =>
      ok('Edit proposed', {
        settled: true,
        callArguments: '{"block":"k3f9"}',
      }),
  })

  const recorded = turns.find((t) => t.kind === 'toolCall')
  assert.equal(recorded?.kind === 'toolCall' ? recorded.arguments : '', '{"block":"k3f9"}')
  // The next step was sent the corrected arguments, not the model's.
  const sent = model.seen[1].find((t) => t.kind === 'toolCall')
  assert.equal(sent?.kind === 'toolCall' ? sent.arguments : '', '{"block":"k3f9"}')
})

test('running out of steps says so instead of leaving the previous reply', async () => {
  const model = scripted(
    Array.from({ length: 12 }, (_, i) => calls(call(`c${i}`, 'read_document'))),
  )

  const turns = await loop({ step: model.step, maxSteps: 12 })

  assert.equal(model.stepsTaken(), 12)
  assert.deepEqual(turns.at(-1), { kind: 'assistant', text: OUT_OF_STEPS })
})

test('a garbled step is asked for again, and what it streamed is dropped', async () => {
  const model = scripted([done('Broken \uFFFD text'), done('Fine now')])
  const events: LoopEvent[] = []

  const turns = await loop({ step: model.step, onEvent: (e) => events.push(e) })

  assert.deepEqual(events, [{ type: 'retry' }])
  assert.deepEqual(turns.at(-1), { kind: 'assistant', text: 'Fine now' })
  assert.equal(model.stepsTaken(), 2)
})

test('a second garbled step is not retried again', async () => {
  const model = scripted([
    done('Broken \uFFFD one'),
    done('Broken \uFFFD two'),
    done('never reached'),
  ])

  const turns = await loop({ step: model.step })

  assert.equal(model.stepsTaken(), 2, 'the second garbled step was kept as it was')
  assert.deepEqual(turns.at(-1), {
    kind: 'assistant',
    text: 'Broken \uFFFD two',
  })
})

test('garbled arguments of a tool call count as garbled', async () => {
  const model = scripted([
    calls(call('e1', 'propose_edit', '{"text":"\\ufffd"}')),
    done('ok'),
  ])

  await loop({ step: model.step })
  assert.equal(model.stepsTaken(), 2)
})

test('the budget note lands on the last result only, and only when steps are few', async () => {
  let sawNote = false
  const model = scripted([
    calls(call('a', 'read_document'), call('b', 'read_document')),
    done('ok'),
  ])

  await loop({
    step: async (turns) => {
      if (turns.length > 2) {
        const results = turns.filter((t) => t.kind === 'toolResult')
        sawNote =
          results.length === 2 &&
          results[0].kind === 'toolResult' &&
          !results[0].output.includes('left in this request') &&
          results[1].kind === 'toolResult' &&
          results[1].output.includes('Only 1 step left')
        return done('ok')
      }
      return model.step(turns)
    },
    maxSteps: 2,
  })

  assert.ok(sawNote, 'the note went on the last result of the step, not the first')
})

test('the note is worded by how many steps are left', () => {
  assert.equal(budgetNote(3), null)
  assert.equal(budgetNote(0), null)
  assert.match(budgetNote(2) ?? '', /Only 2 steps left/)
  assert.match(budgetNote(1) ?? '', /Only 1 step left/)
  assert.match(budgetNote(1) ?? '', /deliver your result now/)
})

test('a cancelled request stops before the next step and keeps what it has', async () => {
  const model = scripted([calls(call('c1', 'read_document')), done('never')])

  let cancel = false
  const turns = await loop({
    step: model.step,
    executeTool: async () => {
      cancel = true
      return ok('read')
    },
    cancelled: () => cancel,
  })

  assert.equal(model.stepsTaken(), 1)
  assert.deepEqual(turns, [
    user('hello'),
    call('c1', 'read_document'),
    { kind: 'toolResult', callId: 'c1', output: 'read' },
  ])
})

test('messages sent into the run go on as user turns the next step reads', async () => {
  const model = scripted([calls(call('c1', 'read_document')), done('with your note')])

  const turns = await loop({
    step: model.step,
    executeTool: async () => ok('read'),
    steer: () => [user('also check the intro')],
  })

  assert.ok(
    turns.some((t) => t.kind === 'user' && t.text === 'also check the intro'),
    'the steering message is in the new turns',
  )
  assert.equal(model.seen[1].at(-1)?.kind, 'user')
})

test('the loop reports every call and result as it lands', async () => {
  const model = scripted([calls(call('c1', 'read_document')), done('ok')])
  const events: LoopEvent[] = []

  await loop({ step: model.step, onEvent: (e) => events.push(e) })

  assert.deepEqual(
    events.map((e) => (e.type === 'turn' ? e.turn.kind : e.type)),
    ['toolCall', 'toolResult'],
  )
})

test('a refused call is recorded as refused so the UI can show it', async () => {
  const model = scripted([calls(call('e1', 'propose_edit')), done('ok')])

  const turns = await loop({
    step: model.step,
    executeTool: async () => ok('Not proposed: no such block', { refused: true }),
  })

  const result = turns.find((t) => t.kind === 'toolResult')
  assert.equal(result?.kind === 'toolResult' ? result.refused : undefined, true)
})

test('garbled reads a plain done reply and a call the same way', () => {
  assert.equal(garbled(done('fine')), false)
  assert.equal(garbled(done('broken \uFFFD')), true)
  assert.equal(garbled(calls(call('c', 'x', '{"a":"\uFFFD"}'))), true)
  assert.equal(garbled(calls(call('c', 'x', '{"a":"ok"}'))), false)
  // The escaped form some servers send for the same character.
  assert.equal(garbled(done('broken \\uFFFD')), true)
})

test('an empty done reply is retried once with a nudge', async () => {
  const model = scripted([done(''), done('正常回答')])

  const turns = await loop({ step: model.step, maxSteps: 4 })

  assert.equal(model.stepsTaken(), 2)
  assert.equal(model.seen[1].some((t) => t.kind === 'user' && t.text.includes('contained no text')), true)
  assert.deepEqual(turns[turns.length - 1], { kind: 'assistant', text: '正常回答' })
})

test('an internal direct-write marker echoed as the reply is retried once', async () => {
  const model = scripted([
    done('[Wrote the requested text into the document (155 characters).]'),
    done('计划已经全部完成。'),
  ])

  const turns = await loop({ step: model.step, maxSteps: 4 })

  assert.equal(model.stepsTaken(), 2)
  assert.equal(model.seen[1].some((t) => t.kind === 'user' && t.text.includes('contained no text')), true)
  assert.deepEqual(turns[turns.length - 1], { kind: 'assistant', text: '计划已经全部完成。' })
  assert.equal(isInternalMarker('[Wrote the requested text into the document (155 characters).]'), true)
  assert.equal(isInternalMarker('普通回答'), false)
})
