import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { attachFallback } from '../fallback.js'
import { createCollaborationService } from '../runtime.js'

const primary = { provider: 'openminds-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' }
const alternateAstra = { provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' }
const alternateAstraOpenMinds = { provider: 'openminds', model: 'gpt-6.3-astra', reasoningEffort: 'max' }
const otherSol = { provider: 'xingchiapi-me', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' }
const sol = { provider: 'xingchiapi-me', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }
const original = { id: 'delivery-message', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'full original task' }] }

function harness({ status = 'dispatched', routes = [alternateAstra, sol], reviewPatch = {}, omitRoutes = false, withReview = true } = {}) {
  const listeners = new Map()
  const listenerOptions = new Map()
  const ctx = {
    on(name, callback, options) {
      const group = listeners.get(name) || new Set()
      group.add(callback)
      listeners.set(name, group)
      listenerOptions.set(callback, options)
      return () => {
        group.delete(callback)
        listenerOptions.delete(callback)
      }
    },
    emit(name, ...args) {
      for (const callback of listeners.get(name) || []) callback(...args)
    },
  }
  const session = {}
  const task = {
    id: 'collab-fallback', requesterId: 'session-source', status,
    ...(withReview ? {
      review: { ...primary, ...(omitRoutes ? {} : { fallbackRoutes: routes }), fallbackReason: '', ...reviewPatch },
    } : {}),
    events: [],
  }
  const service = {
    notified: [],
    async notifyTask(taskId) { this.notified.push(taskId) },
    store: {
      async list() { return [structuredClone(task)] },
      async transition(id, expected, patch) {
        if (id !== task.id || !expected.includes(task.status)) return { changed: false, task: structuredClone(task) }
        const changes = typeof patch === 'function' ? patch(structuredClone(task)) : patch
        if (!changes) return { changed: false, task: structuredClone(task) }
        Object.assign(task, structuredClone(changes))
        return { changed: true, task: structuredClone(task) }
      },
      async update(id, patch) {
        assert.equal(id, task.id)
        const changes = typeof patch === 'function' ? patch(structuredClone(task)) : patch
        Object.assign(task, structuredClone(changes))
        return structuredClone(task)
      },
    },
  }
  const calls = []
  let selection = { ...primary }
  const agent = {
    id: 'session-reviewer', session, ctx,
    status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    async whenIdle() {},
    model: {
      current() { return { ...selection } },
      select(route) {
        selection = { ...route }
        ctx.emit('session/event', session, { type: 'model/selection', data: { ...route } })
      },
    },
    followup(message) { calls.push(structuredClone(message)) },
  }
  const handle = attachFallback({ ctx, service, task: structuredClone(task), agent, message: original })
  return {
    agent, calls, ctx, handle, original, service, session, task,
    listenerCount() { return [...listeners.values()].reduce((count, group) => count + group.size, 0) },
    emitClaim(message = original, turn = 1) { ctx.emit('agent/inbox/claimed', { agent, message, turn }) },
    emitSession(type, data) { ctx.emit('session/event', session, { type, data }) },
    async flush() { for (let i = 0; i < 12; i += 1) await new Promise(setImmediate) },
    async emitWaterfall(name, payload, terminal = async () => ({ kind: 'next' })) {
      for (const callback of listeners.get(name) || []) {
        let nextCalled = false
        const result = await callback(payload, () => {
          nextCalled = true
          return terminal()
        })
        if (result !== undefined) return { result, nextCalled }
        if (!nextCalled) return { result: undefined, nextCalled }
      }
      return { result: await terminal(), nextCalled: true }
    },
    optionsFor(name) { return [...(listeners.get(name) || [])].map(callback => listenerOptions.get(callback)) },
    fail({ turn = 1, step = 1, statusCode = 503 } = {}) {
      const failure = { status: statusCode, code: 'HTTP', message: 'provider unavailable' }
      ctx.emit('agent/error', { agent, turn, step, error: { failure } })
      ctx.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'error', error: failure } } })
    },
  }
}

async function runtimeDispatchHarness(t, scenario = 'retry') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-session-collab-fallback-'))
  const listeners = new Map()
  const emit = (name, ...args) => { for (const callback of listeners.get(name) || []) callback(...args) }
  const session = {}
  const calls = []
  let service
  let finishPromise
  let selection = { ...primary }
  const targetExec = { agent: { id: 'session-reviewer' } }
  const target = {
    id: 'session-reviewer', session, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    model: {
      current() { return { ...selection } },
      select(route) {
        selection = { ...route }
        emit('session/event', session, { type: 'model/selection', data: { ...selection } })
      },
    },
    async whenIdle() {},
    async followup(message) {
      calls.push(structuredClone(message))
      if (calls.length !== 1) return
      const taskId = /collab-[a-f0-9-]+/.exec(message.content[0].text)?.[0]
      emit('agent/inbox/claimed', { agent: target, message, turn: 1 })
      emit('session/event', session, { type: 'user/message', data: { message } })
      for (const kind of ['agent-instructions', 'runtime-context', 'skill-catalog', 'plugin:dsh-todo-board', 'time-feeling']) {
        emit('session/event', session, { type: 'user/message', data: { message: { id: `injected-${kind}`, source: { kind } } } })
      }
      const failure = { status: 503, code: 'HTTP', message: 'provider unavailable' }
      emit('agent/error', { agent: target, turn: 1, step: 1, error: { failure } })
      emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: failure } } })
      if (scenario === 'completed') {
        finishPromise = service.tools.finish({ taskId, summary: 'completed during delivery' }, targetExec)
        let completed = false
        for (let index = 0; index < 50; index += 1) {
          if ((await service.store.list()).some(task => task.id === taskId && task.status === 'completed')) {
            completed = true
            break
          }
          await new Promise(setImmediate)
        }
        assert.equal(completed, true)
      } else if (scenario === 'cancelled') {
        const result = await service.store.transition(taskId, ['dispatching'], { status: 'cancelled' })
        assert.equal(result.changed, true)
      } else if (scenario === 'route-mismatch') {
        target.model.select(alternateAstra)
      }
      await new Promise(setImmediate)
      if (scenario === 'unknown') throw new Error('simulated uncertain initial delivery')
    },
  }
  const requesterMessages = []
  const requester = { id: 'session-requester', status: 'idle', followup(message) { requesterMessages.push(message) } }
  const agents = { get(id) { return id === target.id ? target : id === requester.id ? requester : undefined } }
  const ctx = {
    on(name, callback) {
      const group = listeners.get(name) || new Set()
      group.add(callback)
      listeners.set(name, group)
      return () => group.delete(callback)
    },
    get(key) {
      if (key === 'agents') return agents
      if (key === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    logger: { warn() {}, error() {} },
  }
  target.ctx = ctx
  service = createCollaborationService(ctx, { stateFile: path.join(root, 'tasks.json') })
  const disposeWriteSafety = Object.assign(async () => {}, { ensureAgent: async () => ({}) })
  service.setWriteSafetyInstaller(disposeWriteSafety)
  service.setReviewAcquirer(async () => target)
  service.setFallbackAttacher(args => attachFallback(args))
  const requesterExec = { agent: { id: requester.id, session: { header: { cwd: root } } } }
  const review = { ...primary, preset: 'dsh-stack', fallbackRoutes: [alternateAstra, sol], fallbackReason: '' }
  t.after(async () => {
    await service.dispose()
    if (finishPromise) await finishPromise
    await rm(root, { recursive: true, force: true })
  })
  const result = await service.tools.delegate({
    targetSessionId: target.id,
    repoPath: root,
    task: 'fallback runtime timing regression',
    acceptance: 'retry only after confirmed delivery',
  }, requesterExec, review)
  for (let index = 0; index < 100; index += 1) {
    const task = (await service.store.list()).find(row => row.id === result.taskId)
    if ((scenario === 'retry' && calls.length === 2 && task?.review?.retryStatus === 'continuation-sent')
      || (scenario === 'route-mismatch' && task?.review?.fallbackBlockReason)) break
    await new Promise(setImmediate)
  }
  if (finishPromise) await finishPromise
  const task = (await service.store.list()).find(row => row.id === result.taskId)
  return { agent: target, calls, requesterMessages, result, task }
}

test('runtime dispatch replays an HTTP failure after delivery is confirmed', async t => {
  await t.test('owned prompt and official injections survive a delayed acknowledgement with one same-route retry', async t => {
    const h = await runtimeDispatchHarness(t)
    assert.equal(h.result.status, 'dispatched')
    assert.equal(h.calls.length, 2)
    assert.deepEqual(h.agent.model.current(), primary)
    assert.equal(h.task.review.retryAttempted, true)
    assert.match(h.calls[1].content[0].text, /继续刚才任务/)
  })
  for (const [scenario, expectedStatus] of [
    ['completed', 'completed'],
    ['cancelled', 'cancelled'],
    ['unknown', 'delivery-unknown'],
    ['route-mismatch', 'dispatched'],
  ]) {
    await t.test(`${scenario} state or route mismatch sends no continuation`, async t => {
      const h = await runtimeDispatchHarness(t, scenario)
      assert.equal(h.result.status, expectedStatus)
      assert.equal(h.calls.length, 1)
      if (scenario === 'route-mismatch') assert.match(h.task.review.fallbackBlockReason, /外部改变/)
      if (scenario === 'completed') assert.equal(h.task.status, 'completed')
    })
  }
})

test('routes a confirmed first-request API failure through the same route before the first alternate', async () => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  h.fail()
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].source.kind, 'agent-message')
  assert.equal(h.calls[0].source.form, 'relay')
  assert.equal(h.calls[0].source.senderSessionId, 'session-source')
  assert.match(h.calls[0].content[0].text, /继续刚才任务 collab-fallback/)
  assert.doesNotMatch(h.calls[0].content[0].text, /full original task/)
  assert.equal(h.task.review.retryAttempted, true)
  assert.deepEqual(h.agent.model.current(), primary)

  h.emitClaim(h.calls[0], 2)
  h.emitSession('user/message', { message: { id: 'model-selection-notice', source: { kind: 'model-selection' } } })
  h.fail({ turn: 2 })
  await h.flush()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.agent.model.current(), alternateAstra)
  assert.equal(h.task.review.fallbackAttempted, true)
  assert.equal(h.task.review.fallbackProvider, alternateAstra.provider)
  h.emitClaim(h.calls[1], 3)
  h.emitSession('request/header', { header: { config: alternateAstra } })
  await h.flush()
  assert.equal(h.task.review.provider, alternateAstra.provider)
  assert.equal(h.task.review.model, alternateAstra.model)
  assert.equal(h.task.review.reasoningEffort, alternateAstra.reasoningEffort)
  assert.ok(h.task.events.some(row => /HTTP 503/.test(row.text)))
  h.handle.dispose()
})

test('waits for a still-running target before retrying after turn/end error', async () => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  h.agent.status = 'running'
  const idle = Promise.withResolvers()
  h.agent.whenIdle = () => idle.promise
  h.fail()
  await h.flush()
  assert.equal(h.calls.length, 0, 'retry must not be sent while target is running')
  h.agent.status = 'idle'
  idle.resolve()
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.task.review.retryStatus, 'continuation-sent')
  assert.equal(h.calls[0].source.kind, 'agent-message')
  assert.equal(h.calls[0].source.form, 'relay')
  assert.equal(h.calls[0].source.senderSessionId, 'session-source')
  h.handle.dispose()
})

test('a generic delegated task retries a verified request error without review metadata', async () => {
  const h = harness({ withReview: false })
  h.emitClaim()
  h.handle.dispatched()
  h.fail()
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].content[0].text, /继续刚才任务 collab-fallback/)
  assert.equal(h.task.review.retryAttempted, true)
  assert.equal(h.task.review.retryStatus, 'continuation-sent')
  h.handle.dispose()
})

test('session user/message events allow owned prompts and known injected sources only', async t => {
  const injectedSources = [
    'agent-instructions',
    'runtime-context',
    'skill-catalog',
    'plugin:dsh-todo-board',
    'time-feeling',
    'tide-feeling',
    'xiaofeiyu-bridge',
    'st-stack-loop',
    'repeat-tool-reminder',
    'model-selection',
    'working-directory',
    'system-prompt',
    'tool-registry',
    'action-cards',
    'subagent-settled',
    'ptc-mode',
    'compact-checkpoint',
    'cordis-host-runner',
  ]
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  h.emitSession('user/message', { message: h.original })
  for (const kind of injectedSources) {
    h.emitSession('user/message', { message: { id: `injected-${kind}`, source: { kind } } })
  }
  h.fail()
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.agent.model.current(), primary)
  assert.equal(h.task.review.retryAttempted, true)
  assert.match(h.calls[0].content[0].text, /继续刚才任务 collab-fallback/)
  h.handle.dispose()

  for (const [name, message] of [
    ['external user', { id: 'external-user', source: { kind: 'user' } }],
    ['missing source', { id: 'missing-source' }],
    ['unknown source', { id: 'unknown-source', source: { kind: 'third-party' } }],
  ]) {
    await t.test(name, async () => {
      const blocked = harness()
      blocked.emitClaim()
      blocked.handle.dispatched()
      blocked.emitSession('user/message', { message: blocked.original })
      blocked.emitSession('user/message', { message })
      blocked.fail()
      await blocked.flush()
      assert.equal(blocked.calls.length, 0)
      assert.ok(blocked.task.review.fallbackBlockReason)
      blocked.handle.dispose()
    })
  }
})

test('does not retry unless the exact dispatched message failed on a known request step', async () => {
  const unclaimed = harness()
  unclaimed.handle.dispatched()
  unclaimed.fail()
  await unclaimed.flush()
  assert.equal(unclaimed.calls.length, 0)

  const unknownStep = harness()
  unknownStep.emitClaim()
  unknownStep.handle.dispatched()
  const error = { status: 503, code: 'HTTP' }
  unknownStep.ctx.emit('agent/error', { agent: unknownStep.agent, turn: 1, error })
  unknownStep.emitSession('turn/end', { turn: 1, reason: { kind: 'error', error } })
  await unknownStep.flush()
  assert.equal(unknownStep.calls.length, 0)
  unclaimed.handle.dispose()
  unknownStep.handle.dispose()
})

test('does not fallback after assistant output, tool results, or another user input', async t => {
  for (const [name, event] of [
    ['assistant output', { type: 'assistant/message', data: { turn: 1, step: 1 } }],
    ['tool result', { type: 'tool/result', data: { turn: 1, step: 1 } }],
    ['another user', { type: 'user/message', data: { id: 'other-message', source: { kind: 'user' }, turn: 1, step: 1 } }],
  ]) {
    await t.test(name, async () => {
      const h = harness()
      h.emitClaim()
      h.handle.dispatched()
      h.ctx.emit('session/event', h.session, event)
      h.fail()
      await h.flush()
      assert.equal(h.calls.length, 0)
      h.handle.dispose()
    })
  }
})

test('does not fallback when inbox work is pending or the user changed the model', async t => {
  await t.test('pending inbox', async () => {
    const h = harness()
    h.emitClaim()
    h.handle.dispatched()
    h.agent.inbox.nextTurn.push({ id: 'user-pending', source: { kind: 'user' } })
    h.fail()
    await h.flush()
    assert.equal(h.calls.length, 0)
    h.handle.dispose()
  })
  await t.test('external model selection', async () => {
    const h = harness()
    h.emitClaim()
    h.handle.dispatched()
    h.agent.model.select(sol)
    h.fail()
    await h.flush()
    assert.equal(h.calls.length, 0)
    h.handle.dispose()
  })
})

test('does not fallback from uncertain delivery and disposes all listeners', async () => {
  const uncertain = harness({ status: 'delivery-unknown' })
  uncertain.emitClaim()
  uncertain.handle.dispatched()
  uncertain.fail()
  await uncertain.flush()
  assert.equal(uncertain.calls.length, 0)
  uncertain.handle.dispose()

  const disposed = harness()
  disposed.emitClaim()
  disposed.handle.dispose()
  assert.equal(disposed.listenerCount(), 0)
  disposed.handle.dispatched()
  disposed.fail()
  await disposed.flush()
  assert.equal(disposed.calls.length, 0)
})

test('each route attempt is persisted once and duplicate failures never add a third attempt', async () => {
  const h = harness({ routes: [sol] })
  h.emitClaim()
  h.handle.dispatched()
  h.fail()
  await h.flush()

  h.emitClaim(h.calls[0], 2)
  h.fail({ turn: 2 })
  h.fail({ turn: 2 })
  await h.flush()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.agent.model.current(), sol)
  assert.equal(h.task.review.fallbackAttempted, true)

  h.emitClaim(h.calls[1], 3)
  h.emitSession('request/header', { header: { config: sol } })
  h.fail({ turn: 3 })
  h.fail({ turn: 3 })
  await h.flush()
  assert.equal(h.calls.length, 3)

  h.emitClaim(h.calls[2], 4)
  h.fail({ turn: 4 })
  h.fail({ turn: 4 })
  await h.flush()
  assert.equal(h.calls.length, 3)
  assert.equal(h.task.review.fallbackStatus, 'failed')
  assert.equal(h.task.review.fallbackPoolExhausted, true)
  assert.equal(h.task.review.fallbackFailureStatus, 503)
  assert.equal(h.task.review.fallbackRouteAttempts.filter(row => row.model === sol.model).length, 2)
  assert.equal(h.task.events.filter(row => /路由池已用尽/.test(row.title)).length, 1)
  h.handle.dispose()
})

test('late events from a previous turn cannot alter the active retry', async () => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  h.fail()
  await h.flush()
  h.emitClaim(h.calls[0], 2)

  h.emitSession('assistant/message', { turn: 1, step: 1 })
  h.emitSession('tool/result', { turn: 1 })
  h.emitSession('request/header', { turn: 1, header: { config: alternateAstra } })
  h.fail({ turn: 2 })
  await h.flush()

  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.agent.model.current(), alternateAstra)
  assert.equal(h.task.review.fallbackRouteSwitches.length, 1)
  h.handle.dispose()
})

test('every current request header is validated and incomplete headers block retry', async t => {
  await t.test('a later header mismatch is not hidden by the first header', async () => {
    const h = harness()
    h.emitClaim()
    h.handle.dispatched()
    h.fail()
    await h.flush()
    h.emitClaim(h.calls[0], 2)
    h.emitSession('request/header', { header: { config: primary }, reason: 'resume' })
    h.emitSession('request/header', { header: { config: alternateAstra }, reason: 'change' })
    h.fail({ turn: 2 })
    await h.flush()
    assert.equal(h.calls.length, 1)
    assert.match(h.task.review.fallbackBlockReason, /不一致/)
    h.handle.dispose()
  })
  await t.test('an unparseable current request header fails closed', async () => {
    const h = harness()
    h.emitClaim()
    h.handle.dispatched()
    h.fail()
    await h.flush()
    h.emitClaim(h.calls[0], 2)
    h.emitSession('request/header', { header: { reason: 'change' } })
    h.fail({ turn: 2 })
    await h.flush()
    assert.equal(h.calls.length, 1)
    assert.match(h.task.review.fallbackBlockReason, /无法核实|缺少/)
    h.handle.dispose()
  })
})

test('fallback attempt history and successful step summaries stay bounded', async () => {
  const savedHistory = Array.from({ length: 205 }, (_, index) => ({ id: `saved-${index}`, status: 'failed' }))
  const h = harness({ reviewPatch: { fallbackRouteAttempts: savedHistory } })
  h.emitClaim()
  h.handle.dispatched()
  for (let step = 1; step <= 205; step += 1) {
    h.emitSession('assistant/message', { turn: 1, step })
  }
  const error = { status: 503, code: 'HTTP', message: 'provider unavailable' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 1, step: 206, error })
  h.emitSession('turn/end', { turn: 1, reason: { kind: 'error', error } })
  await h.flush()

  assert.equal(h.calls.length, 1)
  assert.ok(h.task.review.fallbackRouteAttempts.length <= 200)
  const firstFailure = h.task.review.fallbackRouteAttempts.find(row => row.turn === 1)
  assert.ok(firstFailure)
  assert.ok(firstFailure.successfulSteps.length <= 200)
  assert.equal(firstFailure.successfulStepCount, 205)
  assert.equal(firstFailure.lastSuccessfulStep, 205)
  h.handle.dispose()
})

test('successful steps reset the route failure streak before a later failure', async () => {
  const h = harness()
  const failAfterSuccessfulStep = turn => {
    h.emitSession('assistant/message', { turn, step: 1 })
    h.emitSession('tool/result', { turn, step: 1 })
    const error = { status: 503, code: 'HTTP', message: 'provider unavailable' }
    h.ctx.emit('agent/error', { agent: h.agent, turn, step: 2, error })
    h.emitSession('turn/end', { turn, reason: { kind: 'error', error } })
  }
  h.emitClaim()
  h.handle.dispatched()
  failAfterSuccessfulStep(1)
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.agent.model.current(), primary)

  for (const [turn, promptIndex] of [[2, 0], [3, 1]]) {
    h.emitClaim(h.calls[promptIndex], turn)
    failAfterSuccessfulStep(turn)
    await h.flush()
    assert.equal(h.calls.length, promptIndex + 2)
    assert.deepEqual(h.agent.model.current(), primary)
    assert.equal(h.task.review.fallbackAttempted, undefined)
    assert.equal(h.task.review.fallbackRouteFailureStreaks.find(row => row.provider === primary.provider).consecutiveFailures, 1)
  }
  const primaryFailures = h.task.review.fallbackRouteAttempts.filter(row => row.provider === primary.provider && row.status === 'failed')
  assert.deepEqual(primaryFailures.map(row => row.attempt), [1, 1, 1])
  assert.ok(primaryFailures.every(row => row.failedStep === 2 && row.successfulSteps.includes(1)))
  h.handle.dispose()
})

test('allows a failed later request after earlier successful assistant and tool steps', async () => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  h.emitSession('assistant/message', { turn: 1, step: 1 })
  h.emitSession('tool/result', { turn: 1, step: 1 })
  const error = { status: 503, code: 'HTTP', message: 'provider unavailable' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 1, step: 2, error })
  h.emitSession('turn/end', { turn: 1, reason: { kind: 'error', error } })
  await h.flush()

  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.agent.model.current(), primary)
  assert.equal(h.task.review.retryAttempted, true)
  assert.equal(h.task.review.fallbackAttempted, undefined)

  h.emitClaim(h.calls[0], 2)
  const retryError = { status: 503, code: 'HTTP', message: 'provider unavailable' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 2, step: 1, error: retryError })
  h.emitSession('turn/end', { turn: 2, reason: { kind: 'error', error: retryError } })
  await h.flush()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.agent.model.current(), alternateAstra)
  assert.equal(h.task.review.fallbackProvider, alternateAstra.provider)
  h.handle.dispose()
})

test('successful same-route retry stops before any alternate route', async () => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  h.fail()
  await h.flush()
  assert.equal(h.calls.length, 1)

  h.emitClaim(h.calls[0], 2)
  h.emitSession('assistant/message', { turn: 2, step: 1 })
  h.emitSession('turn/end', { turn: 2, reason: { kind: 'success' } })
  await h.flush()

  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.agent.model.current(), primary)
  assert.equal(h.task.review.retryStatus, 'succeeded')
  assert.equal(h.task.review.fallbackAttempted, undefined)
  assert.equal(h.task.review.fallbackRouteAttempts.find(row => row.routeIndex === 0 && row.attempt === 2).status, 'succeeded')
  h.handle.dispose()
})


test('tries each provider/model route twice in order, then persists pool exhaustion', async () => {
  const routePlan = [primary, alternateAstra, { ...alternateAstra }, alternateAstraOpenMinds, otherSol]
  const expectedRoutes = [primary, alternateAstra, alternateAstraOpenMinds, otherSol]
  const h = harness({ routes: routePlan })
  h.emitClaim()
  h.handle.dispatched()

  let turn = 1
  let promptIndex
  for (let routeIndex = 0; routeIndex < expectedRoutes.length; routeIndex += 1) {
    const currentRoute = expectedRoutes[routeIndex]
    for (let routeAttempt = 1; routeAttempt <= 2; routeAttempt += 1) {
      if (promptIndex !== undefined) h.emitClaim(h.calls[promptIndex], ++turn)
      h.fail({ turn })
      await h.flush()
      const exhausted = routeIndex === expectedRoutes.length - 1 && routeAttempt === 2
      if (exhausted) break
      const nextRoute = routeAttempt === 1 ? currentRoute : expectedRoutes[routeIndex + 1]
      promptIndex = h.calls.length - 1
      assert.deepEqual(h.agent.model.current(), nextRoute)
      assert.match(h.calls[promptIndex].content[0].text, /继续刚才任务 collab-fallback/)
      assert.doesNotMatch(h.calls[promptIndex].content[0].text, /full original task/)
    }
  }

  assert.equal(h.calls.length, 7)
  assert.equal(h.task.review.fallbackStatus, 'failed')
  assert.equal(h.task.review.fallbackPoolExhausted, true)
  assert.equal(h.task.review.fallbackProvider, otherSol.provider)
  assert.equal(h.task.review.fallbackModel, otherSol.model)
  assert.equal(h.task.review.fallbackReasoningEffort, otherSol.reasoningEffort)
  assert.ok(h.task.events.some(row => /路由池已用尽/.test(row.title)))
  const history = h.task.review.fallbackRouteAttempts
  assert.deepEqual(history.map(row => [row.provider, row.model, row.reasoningEffort, row.attempt]), [
    [primary.provider, primary.model, primary.reasoningEffort, 1], [primary.provider, primary.model, primary.reasoningEffort, 2],
    [alternateAstra.provider, alternateAstra.model, alternateAstra.reasoningEffort, 1], [alternateAstra.provider, alternateAstra.model, alternateAstra.reasoningEffort, 2],
    [alternateAstraOpenMinds.provider, alternateAstraOpenMinds.model, alternateAstraOpenMinds.reasoningEffort, 1], [alternateAstraOpenMinds.provider, alternateAstraOpenMinds.model, alternateAstraOpenMinds.reasoningEffort, 2],
    [otherSol.provider, otherSol.model, otherSol.reasoningEffort, 1], [otherSol.provider, otherSol.model, otherSol.reasoningEffort, 2],
  ])
  assert.ok(history.every(row => row.status === 'failed'))
  assert.equal(h.task.review.fallbackRouteSwitches.length, 3)
  h.handle.dispose()
})



test('a successful alternate route stops before the next candidate', async () => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  h.fail()
  await h.flush()
  h.emitClaim(h.calls[0], 2)
  h.fail({ turn: 2 })
  await h.flush()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.agent.model.current(), alternateAstra)

  h.emitClaim(h.calls[1], 3)
  h.emitSession('assistant/message', { turn: 3, step: 1 })
  h.emitSession('turn/end', { turn: 3, reason: { kind: 'success' } })
  await h.flush()

  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.agent.model.current(), alternateAstra)
  assert.equal(h.task.review.fallbackStatus, 'assistant-response')
  assert.equal(h.task.review.fallbackRouteAttempts.find(row => row.routeIndex === 1 && row.attempt === 1).status, 'succeeded')
  h.handle.dispose()
})

test('an unclassified retry failure does not consume another route', async () => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  h.fail()
  await h.flush()
  h.emitClaim(h.calls[0], 2)
  const error = { code: 'ETIMEDOUT', message: 'socket timeout without a provider HTTP status' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 2, step: 1, error })
  h.emitSession('turn/end', { turn: 2, reason: { kind: 'error', error } })
  await h.flush()

  assert.equal(h.calls.length, 1)
  assert.equal(h.task.review.fallbackAttempted, undefined)
  assert.equal(h.task.review.retryStatus, 'unclassified-failure')
  h.handle.dispose()
})

test('new safety changes between route attempts stop and persist a blocked reason', async t => {
  const startRetry = async () => {
    const h = harness()
    h.emitClaim()
    h.handle.dispatched()
    h.fail()
    await h.flush()
    assert.equal(h.calls.length, 1)
    h.emitClaim(h.calls[0], 2)
    return h
  }
  const cases = [
    ['pending inbox', h => h.agent.inbox.nextTurn.push({ id: 'pending', source: { kind: 'user' } })],
    ['new user input', h => h.ctx.emit('agent/inbox/inserted', { agent: h.agent, message: { id: 'new-user', source: { kind: 'user' } } })],
    ['session user event without source', h => h.emitSession('user/message', { message: { id: 'source-less-user' } })],
    ['request header mismatch', h => h.emitSession('request/header', { turn: 2, header: { config: alternateAstra } })],
    ['external model change', h => h.agent.model.select(alternateAstra)],
    ['tool result', h => h.emitSession('tool/result', { turn: 2, step: 1 })],
    ['later step partial output', h => h.emitSession('assistant/message', { turn: 2, step: 2, interrupted: true })],
    ['task status changed', h => { h.task.status = 'completed' }],
    ['input arrives during idle wait', h => { h.agent.whenIdle = async () => { h.agent.inbox.nextStep.push({ id: 'racing-user', source: { kind: 'user' } }) } }],
    ['reused claimed turn', h => h.emitClaim(h.calls[0], 1)],
  ]
  for (const [name, prepare] of cases) {
    await t.test(name, async () => {
      const h = await startRetry()
      prepare(h)
      h.fail({ turn: 2, step: name === 'later step partial output' ? 2 : 1 })
      await h.flush()
      assert.equal(h.calls.length, 1)
      assert.ok(h.task.review.fallbackBlockReason, 'a blocked reason is persisted')
      if (name === 'task status changed') assert.equal(h.task.status, 'completed')
      if (name === 'reused claimed turn') assert.match(h.task.review.fallbackBlockReason, /不同 turn|已使用的 turn/)
      h.handle.dispose()
      assert.equal(h.listenerCount(), 0)
    })
  }
})

test('an error from an unclaimed turn blocks the current retry', async () => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  h.fail()
  await h.flush()
  h.emitClaim(h.calls[0], 2)
  const error = { status: 503, code: 'HTTP', message: 'provider unavailable' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 9, step: 1, error })
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.task.review.fallbackBlockReason, /当前已认领的 turn/)
  h.handle.dispose()
})

test('a continuation delivery with unknown outcome is never automatically repeated', async () => {
  const h = harness({ routes: [sol] })
  h.emitClaim()
  h.handle.dispatched()
  const normalFollowup = h.agent.followup
  let followupCalls = 0
  h.agent.followup = message => {
    followupCalls += 1
    normalFollowup(message)
    if (followupCalls === 2) throw new Error('simulated acceptance followed by disconnect')
  }
  h.fail()
  await h.flush()
  h.emitClaim(h.calls[0], 2)
  h.fail({ turn: 2 })
  await h.flush()
  assert.equal(h.calls.length, 2)
  assert.equal(h.task.status, 'delivery-unknown')
  assert.equal(h.task.review.fallbackStatus, 'delivery-unknown')
  h.emitClaim(h.calls[1], 3)
  h.fail({ turn: 3 })
  await h.flush()
  assert.equal(h.calls.length, 2)
  h.handle.dispose()
})

test('only a missing route plan may use the legacy single candidate', async t => {
  await t.test('legacy candidate is used when fallbackRoutes is absent', async () => {
    const h = harness({
      omitRoutes: true,
      reviewPatch: { fallbackProvider: 'xingchiapi-me', fallbackModel: 'gpt-6.2-sol', fallbackReasoningEffort: 'xhigh' },
    })
    h.emitClaim()
    h.handle.dispatched()
    h.fail()
    await h.flush()
    h.emitClaim(h.calls[0], 2)
    h.fail({ turn: 2 })
    await h.flush()
    assert.equal(h.calls.length, 2)
    assert.deepEqual(h.agent.model.current(), otherSol)
    h.handle.dispose()
  })
  await t.test('explicit empty plan does not infer a legacy candidate', async () => {
    const h = harness({
      routes: [],
      reviewPatch: { fallbackProvider: sol.provider, fallbackModel: sol.model, fallbackReasoningEffort: sol.reasoningEffort },
    })
    h.emitClaim()
    h.handle.dispatched()
    h.fail()
    await h.flush()
    h.emitClaim(h.calls[0], 2)
    h.fail({ turn: 2 })
    await h.flush()
    assert.equal(h.calls.length, 1)
    assert.equal(h.task.review.fallbackPoolExhausted, true)
    h.handle.dispose()
  })
})

test('uses explicit provider API HTTP evidence and rejects unrelated message numbers', async t => {
  await t.test('provider API error exposes its HTTP status without a status field', async () => {
    const h = harness()
    h.emitClaim()
    h.handle.dispatched()
    const error = {
      code: 'AUTH',
      message: 'openminds-me API error (403): {"message":"insufficient balance","type":"billing_error"}',
    }
    h.ctx.emit('agent/error', { agent: h.agent, turn: 1, step: 1, error })
    h.emitSession('turn/end', { turn: 1, reason: { kind: 'error', error } })
    await h.flush()
    assert.equal(h.calls.length, 1)
    assert.match(h.task.review.retryFailureReason, /HTTP 403/)
    h.handle.dispose()
  })

  for (const [name, error] of [
    ['unknown error', { code: 'UNKNOWN', message: 'unknown provider error' }],
    ['arbitrary status-like number', { code: 'UNKNOWN', message: 'please retry after 403' }],
    ['network timeout', { code: 'ETIMEDOUT', message: 'request timed out after 403 milliseconds' }],
    ['unstructured string', 'openminds-me API error (403): insufficient balance'],
    ['quoted API error', { code: 'UNKNOWN', message: 'user said: openminds-me API error (403): insufficient balance' }],
    ['another provider', { code: 'UNKNOWN', message: 'xingchiapi-me API error (403): insufficient balance' }],
    ['invalid HTTP status', { code: 'UNKNOWN', message: 'openminds-me API error (600): unavailable' }],
    ['extra status digit', { code: 'UNKNOWN', message: 'openminds-me API error (4030): unavailable' }],
  ]) {
    await t.test(name, async () => {
      const h = harness()
      h.emitClaim()
      h.handle.dispatched()
      h.ctx.emit('agent/error', { agent: h.agent, turn: 1, step: 1, error })
      h.emitSession('turn/end', { turn: 1, reason: { kind: 'error', error } })
      await h.flush()
      assert.equal(h.calls.length, 0)
      assert.equal(h.task.review.fallbackAttempted, undefined)
      h.handle.dispose()
    })
  }
})

test('upstream_error without an HTTP status retries the same route twice and then switches', async t => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  const error = { code: 'PI_AI_ERROR', message: 'upstream_error: Upstream service temporarily unavailable' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 1, step: 1, error })
  h.emitSession('turn/end', { turn: 1, reason: { kind: 'error', error } })
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.task.review.retryFailureReason, /上游错误/)

  h.emitClaim(h.calls[0], 2)
  const second = { code: 'PI_AI_ERROR', message: 'upstream_error: Upstream service temporarily unavailable' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 2, step: 1, error: second })
  h.emitSession('turn/end', { turn: 2, reason: { kind: 'error', error: second } })
  await h.flush()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.agent.model.current(), alternateAstra)
  assert.equal(h.task.review.fallbackProvider, alternateAstra.provider)
  h.handle.dispose()
})

test('gateway concurrency limit without an HTTP status retries the same route twice and then switches', async t => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  const error = { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: Concurrency limit exceeded for account, please retry later' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 1, step: 1, error })
  h.emitSession('turn/end', { turn: 1, reason: { kind: 'error', error } })
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.task.review.retryFailureReason, /上游错误/)

  h.emitClaim(h.calls[0], 2)
  const second = { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: Concurrency limit exceeded for account, please retry later' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 2, step: 1, error: second })
  h.emitSession('turn/end', { turn: 2, reason: { kind: 'error', error: second } })
  await h.flush()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.agent.model.current(), alternateAstra)
  assert.equal(h.task.review.fallbackProvider, alternateAstra.provider)
  h.handle.dispose()
})

test('AUTH and API key errors without an HTTP status still retry and switch routes', async t => {
  const h = harness()
  h.emitClaim()
  h.handle.dispatched()
  const error = { code: 'AUTH', message: 'API 密钥无效' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 1, step: 1, error })
  h.emitSession('turn/end', { turn: 1, reason: { kind: 'error', error } })
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.match(h.task.review.retryFailureReason, /认证错误/)

  h.emitClaim(h.calls[0], 2)
  const second = { code: 'INVALID_API_KEY', message: 'API 密钥无效' }
  h.ctx.emit('agent/error', { agent: h.agent, turn: 2, step: 1, error: second })
  h.emitSession('turn/end', { turn: 2, reason: { kind: 'error', error: second } })
  await h.flush()
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.agent.model.current(), alternateAstra)
  assert.equal(h.task.review.fallbackProvider, alternateAstra.provider)
  h.handle.dispose()
})

test('upstream request-error is intercepted before host retry or compaction consumes it', async t => {
  const h = harness()
  t.after(() => h.handle.dispose())
  h.emitClaim()
  h.handle.dispatched()
  assert.ok(h.optionsFor('agent/request-error').some(options => options?.prepend === true))
  const failure = { code: 'PI_AI_ERROR', message: 'UPSTREAM_ERROR: 上游推理节点临时异常，请稍后重试。' }
  const intercepted = await h.emitWaterfall('agent/request-error', { agent: h.agent, turn: 1, step: 34, failure })
  assert.equal(intercepted.result, undefined)
  assert.equal(intercepted.nextCalled, false)
  const overflow = await h.emitWaterfall('agent/request-error', {
    agent: h.agent, turn: 1, step: 34, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context window exceeded' },
  })
  assert.equal(overflow.nextCalled, true)
  assert.deepEqual(overflow.result, { kind: 'next' })
})

test('auto recovery has a total time budget and marks the task failed instead of looping', async t => {
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  t.after(() => { Date.now = realNow })
  const h = harness()
  t.after(() => h.handle.dispose())
  h.emitClaim()
  h.handle.dispatched()
  h.fail({ turn: 1 })
  await h.flush()
  assert.equal(h.calls.length, 1)
  now += 5 * 60 * 1000 + 1
  h.emitClaim(h.calls[0], 2)
  h.fail({ turn: 2 })
  await h.flush()
  assert.equal(h.calls.length, 1)
  assert.equal(h.task.status, 'failed')
  assert.equal(h.task.failureStage, 'model-route')
  assert.match(h.task.deliveryError, /5 分钟总时限/)
  assert.equal(h.task.review.fallbackStatus, 'failed')
  assert.match(h.task.review.fallbackBlockReason, /5 分钟总时限/)
  assert.equal(h.task.notificationStatus, 'pending')
  assert.deepEqual(h.service.notified, [h.task.id])
})

test('B1 fallback chat messages and chat turns do not stopActive', async t => {
  const h = harness()
  const registered = new Map()
  const chatService = {
    ...h.service,
    async transition(id, expected, patch) { return h.service.transition(id, expected, patch) },
  }
  const agent = {
    ...h.agent,
    ctx: {
      on(name, callback, options) {
        const group = registered.get(name) || new Set()
        group.add(callback)
        registered.set(name, group)
        return () => group.delete(callback)
      },
    },
  }
  const emit = (name, ...args) => { for (const callback of registered.get(name) || []) callback(...args) }
  const second = attachFallback({
    ctx: { on: agent.ctx.on },
    service: chatService,
    task: structuredClone(h.task),
    agent,
    message: original,
    isChatMessage: id => id === 'chat-inserted-1',
    isChatTurn: (sessionId, turn) => turn === 99,
  })
  t.after(() => second.dispose())
  const before = h.task.review.fallbackBlockReason
  emit('agent/inbox/inserted', { agent, message: { id: 'chat-inserted-1', source: { kind: 'user' } } })
  emit('agent/inbox/claimed', { agent, message: { id: 'chat-inserted-1', source: { kind: 'user' } }, turn: 99 })
  emit('session/event', h.session, { type: 'user/message', data: { message: { id: 'chat-inserted-1', source: { kind: 'user' } } } })
  emit('session/event', h.session, { type: 'turn/end', data: { turn: 99, reason: { kind: 'completed' } } })
  assert.equal(h.task.review.fallbackBlockReason, before, 'chat message/turn must not trigger stopActive')
})
