import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createReviewArchiver, withTargetSessionLease } from '../archive.js'

const baseTime = Date.parse('2026-12-15T00:00:00.000Z')
const settings = () => ({
  autoArchiveEnabled: true,
  temporaryArchiveMinutes: 30,
  reusedArchiveHours: 24,
  pinnedCollaborations: [],
  historyRetentionDays: 0,
  archiveConcurrency: 1,
})

function task(overrides = {}) {
  const requesterId = 'session-source'
  const targetSessionId = 'session-review'
  return {
    id: 'collab-1',
    requesterId,
    targetSessionId,
    status: 'completed',
    completedAt: new Date(baseTime - 30 * 60_000).toISOString(),
    notificationStatus: 'consumed',
    notificationConsumedAt: new Date(baseTime - 29 * 60_000).toISOString(),
    review: { preset: 'dsh-stack' },
    participants: [
      { sessionId: requesterId, role: 'requester' },
      { sessionId: targetSessionId, role: 'reviewer' },
    ],
    ...overrides,
  }
}

function eventStream(onPush) {
  const values = []
  const waiters = []
  let closed = false
  const stream = {
    push(value) {
      onPush?.(value)
      const waiter = waiters.shift()
      if (waiter) waiter({ done: false, value })
      else values.push(value)
    },
    close(error) {
      closed = true
      for (const waiter of waiters.splice(0)) {
        if (error) waiter(Promise.reject(error))
        else waiter({ done: true, value: undefined })
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (values.length) return Promise.resolve({ done: false, value: values.shift() })
          if (closed) return Promise.resolve({ done: true, value: undefined })
          return new Promise((resolve, reject) => waiters.push(value => {
            if (value instanceof Promise) value.then(resolve, reject)
            else resolve(value)
          }))
        },
        return() {
          stream.close()
          return Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
  return stream
}

function fixture({ tasks = [task()], time = baseTime, settingsPatch = {}, inspect, archive, unarchive, ledgerFile, createdIds = ['session-review'], loadSessionHistory } = {}) {
  const taskRows = [...tasks]
  const archived = new Set()
  const snapshots = new Map()
  const streams = new Map()
  const logs = []
  const scheduledTimers = new Map()
  const timerHistory = []
  let timerId = 0
  let currentSettings = { ...settings(), ...settingsPatch }
  let inspectCalls = 0
  const defaultSnapshot = () => ({
    archiveState: 'active',
    activity: 'idle',
    pinned: false,
    projections: {
      kind: 'sequenced',
      asOfSeq: -1,
      values: { sessionListMetadata: { lastPromptAt: null } },
    },
    cursor: -1,
  })
  const adapter = {
    async inspectSession(sessionId) {
      inspectCalls += 1
      if (inspect) return inspect(sessionId, inspectCalls, { archived, snapshots, taskRows })
      const snapshot = snapshots.get(sessionId) || defaultSnapshot()
      return archived.has(sessionId) ? { ...snapshot, archiveState: 'archived' } : snapshot
    },
    observeEvent({ address }, signal) {
      const stream = eventStream(frame => {
        if (frame?.type !== 'event') return
        const event = frame.event
        const previous = snapshots.get(address.sessionId) || defaultSnapshot()
        const priorPrompt = previous.projections?.values?.sessionListMetadata?.lastPromptAt ?? null
        const userPrompt = event?.type === 'user/message' && event?.data?.source?.kind === 'user'
        snapshots.set(address.sessionId, {
          archiveState: archived.has(address.sessionId) ? 'archived' : 'active',
          activity: 'idle',
          pinned: false,
          projections: {
            kind: 'sequenced',
            asOfSeq: event?.seq,
            values: { sessionListMetadata: { lastPromptAt: userPrompt ? event?.time : priorPrompt } },
          },
          cursor: event?.seq,
        })
      })
      stream.push({ type: 'ready' })
      streams.set(address.sessionId, stream)
      signal.addEventListener('abort', () => stream.close(), { once: true })
      return stream
    },
    async archiveSession(request) {
      assert.deepEqual(Object.keys(request).sort(), ['sessionId'])
      if (archive) return archive(request, { archived, streams, snapshots, taskRows })
      archived.add(request.sessionId)
      return { archivedSessionIds: [...archived] }
    },
    async unarchiveSession(request) {
      if (unarchive) return unarchive(request, { archived, streams, snapshots, taskRows })
      archived.delete(request.sessionId)
      return { archivedSessionIds: [...archived] }
    },
  }
  const logger = {
    error(message) { logs.push(['error', String(message)]) },
    warn(message) { logs.push(['warn', String(message)]) },
  }
  const manager = createReviewArchiver({
    adapter,
    store: { async list() { return taskRows } },
    getSettings: async () => currentSettings,
    listCreatedReviewSessionIds: async () => createdIds,
    loadSessionHistory,
    ledgerFile,
    logger,
    now: () => time,
    setTimeoutFn(callback, delay) {
      const entry = {
        id: ++timerId,
        callback,
        delay,
        unrefCalled: false,
        unref() { this.unrefCalled = true },
      }
      timerHistory.push({ delay })
      scheduledTimers.set(entry.id, entry)
      return entry
    },
    clearTimeoutFn(handle) { scheduledTimers.delete(typeof handle === 'object' ? handle?.id : handle) },
  })
  return {
    manager, adapter, taskRows, archived, snapshots, streams, logs, ledgerFile, timerHistory,
    get timers() { return [...scheduledTimers.values()] },
    get inspectCalls() { return inspectCalls },
    set time(value) { time = value },
    set settings(value) { currentSettings = value },
    addTask(row) { taskRows.push(row) },
    setCreatedIds(value) { createdIds = value },
  }
}

async function register(f, sessionId = 'session-review') {
  await f.manager.start()
  assert.equal(await f.manager.registerCreatedCandidate(sessionId), true)
  await f.manager.confirmCreatedCandidate(sessionId)
}

function eventFrame(seq, sourceKind, type = 'assistant/message') {
  const data = { id: `msg-${seq}`, source: { kind: sourceKind } }
  Object.defineProperty(data, 'content', { get() { throw new Error('archive guard read message content') } })
  return { type: 'event', event: { type, seq, time: baseTime, data } }
}

function relationKey(row) {
  return JSON.stringify([row.requesterId, row.targetSessionId || row.id])
}

function hasArchive(result, sessionId = 'session-review') {
  return result.archived?.includes(sessionId)
}

function reason(result, expected) {
  return result.skipped?.some(row => row.sessionId === 'session-review' && row.reason === expected)
}

test('target lease serializes the same session, allows another session, and releases after failure', async () => {
  const order = []
  let unlock
  const gate = new Promise(resolve => { unlock = resolve })
  const first = withTargetSessionLease('session-a', async () => {
    order.push('a-start')
    await gate
    order.push('a-end')
  })
  const second = withTargetSessionLease('session-a', async () => { order.push('a-next') })
  const other = withTargetSessionLease('session-b', async () => { order.push('b') })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(order, ['a-start', 'b'])
  unlock()
  await Promise.all([first, second, other])
  assert.deepEqual(order, ['a-start', 'b', 'a-end', 'a-next'])
  await assert.rejects(() => withTargetSessionLease('session-a', async () => { throw new Error('expected') }), /expected/)
  await withTargetSessionLease('session-a', async () => { order.push('a-released') })
  assert.equal(order.at(-1), 'a-released')
})

test('candidate registration waits for the observeEvent ready frame before creation can proceed', async () => {
  const f = fixture()
  await f.manager.start()
  assert.equal(await f.manager.registerCreatedCandidate('session-review'), true)
  assert.equal(f.streams.has('session-review'), true)
  f.manager.confirmCreatedCandidate('session-review')
  const result = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(result), true)
  await f.manager.stop()
})

test('single completed collaboration waits 30 minutes and archives only with an exact official receipt', async () => {
  const f = fixture()
  await register(f)
  const result = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(result), true)
  assert.equal(f.archived.has('session-review'), true)
  await f.manager.stop()
})

test('single collaboration is not archived before temporaryArchiveMinutes expires', async () => {
  const f = fixture({ time: baseTime - 1 })
  await register(f)
  const result = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(result), false)
  assert.equal(result.scheduled?.some(row => row.sessionId === 'session-review' && row.at === baseTime), true)
  await f.manager.stop()
})

test('archiveNow archives a terminal review target before its normal wait while preserving guards', async () => {
  const f = fixture({
    tasks: [task({
      completedAt: new Date(baseTime - 10 * 60_000).toISOString(),
      notificationConsumedAt: new Date(baseTime - 9 * 60_000).toISOString(),
    })],
  })
  await register(f)
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), false)
  assert.equal(hasArchive(await f.manager.archiveNow('session-review')), true)
  await f.manager.stop()

  const active = fixture({
    tasks: [task({ status: 'dispatched', completedAt: undefined, notificationStatus: 'none', notificationConsumedAt: undefined })],
  })
  await register(active)
  const result = await active.manager.archiveNow('session-review')
  assert.equal(hasArchive(result), false)
  assert.equal(reason(result, 'task-not-terminal'), true)
  assert.equal(active.archived.has('session-review'), false)
  await active.manager.stop()
})

test('zero temporary delay means immediate archival after all guards pass', async () => {
  const f = fixture({ settingsPatch: { temporaryArchiveMinutes: 0 } })
  await register(f)
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), true)
  await f.manager.stop()
})

test('reused target uses the same temporary wait from its last completed task', async () => {
  const first = task({ completedAt: new Date(baseTime - 90 * 60_000).toISOString(), notificationConsumedAt: new Date(baseTime - 89 * 60_000).toISOString() })
  const last = task({ id: 'collab-2', completedAt: new Date(baseTime - 30 * 60_000).toISOString(), notificationConsumedAt: new Date(baseTime - 29 * 60_000).toISOString() })
  const f = fixture({ tasks: [first, last], time: baseTime - 1, settingsPatch: { reusedArchiveHours: 24 } })
  await register(f)
  const before = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(before), false)
  assert.equal(before.scheduled?.some(row => row.at === baseTime), true)
  f.time = baseTime
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), true)
  await f.manager.stop()
})

test('historyRetentionDays zero keeps every task and legacy reused wait does not delay archival', async () => {
  const f = fixture({
    tasks: [task(), task({ id: 'collab-2', completedAt: new Date(baseTime - 30 * 60_000).toISOString(), notificationConsumedAt: new Date(baseTime - 29 * 60_000).toISOString() })],
    settingsPatch: { reusedArchiveHours: 24, historyRetentionDays: 0 },
  })
  await register(f)
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), true)
  assert.equal(f.taskRows.length, 2)
  assert.equal(typeof f.manager.store?.delete, 'undefined')
  await f.manager.stop()
})

test('cancelled task uses cancelledAt, but failed or unknown task state blocks archival', async () => {
  const cancelled = task({ status: 'cancelled', completedAt: undefined, cancelledAt: new Date(baseTime - 30 * 60_000).toISOString(), notificationStatus: 'none', notificationConsumedAt: undefined })
  const f = fixture({ tasks: [cancelled] })
  await register(f)
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), true)
  await f.manager.stop()

  for (const status of ['queued', 'dispatching', 'dispatched', 'delivery-unknown', 'failed', 'unexpected']) {
    const blocked = fixture({ tasks: [task({ status })] })
    await register(blocked)
    const result = await blocked.manager.reconcile('session-review')
    assert.equal(hasArchive(result), false, status)
    await blocked.manager.stop()
  }
})

test('completed task requires consumed source receipt and a valid completion timestamp', async () => {
  for (const changes of [
    { notificationStatus: 'sent' },
    { notificationStatus: 'unknown' },
    { notificationStatus: 'pending' },
    { notificationStatus: 'consumed', notificationConsumedAt: undefined },
    { completedAt: undefined },
    { deliveryError: 'prior delivery anomaly' },
    { notificationError: 'receipt anomaly' },
  ]) {
    const f = fixture({ tasks: [task(changes)] })
    await register(f)
    assert.equal(hasArchive(await f.manager.reconcile('session-review')), false, JSON.stringify(changes))
    await f.manager.stop()
  }
})

test('source-side, participant-side, and fixed relations never archive', async () => {
  const cases = [
    { label: 'target is source', row: task({ requesterId: 'session-review', participants: [{ sessionId: 'session-review', role: 'requester' }, { sessionId: 'session-other', role: 'reviewer' }] }) },
    { label: 'wrong participant role', row: task({ participants: [{ sessionId: 'session-review', role: 'requester' }, { sessionId: 'session-source', role: 'reviewer' }] }) },
  ]
  for (const { label, row } of cases) {
    const f = fixture({ tasks: [row] })
    await register(f)
    assert.equal(hasArchive(await f.manager.reconcile('session-review')), false, label)
    await f.manager.stop()
  }
  const pinnedTask = task()
  const pinned = fixture({ settingsPatch: { pinnedCollaborations: [relationKey(pinnedTask)] }, tasks: [pinnedTask] })
  await register(pinned)
  assert.equal(reason(await pinned.manager.reconcile('session-review'), 'pinned-relation'), true)
  await pinned.manager.stop()
})

test('general delegated follow-ups on a review-created session still count toward its archive relation', async () => {
  const generic = task({ id: 'collab-delegate', review: undefined, participants: undefined, taskKind: 'delegate' })
  const f = fixture({ tasks: [generic] })
  await register(f)
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), true)
  await f.manager.stop()

  const unfinished = task({ id: 'collab-delegate-late', review: undefined, participants: undefined, taskKind: 'delegate', status: 'queued', notificationStatus: 'none', completedAt: undefined, notificationConsumedAt: undefined })
  const pending = fixture({ tasks: [generic, unfinished] })
  await register(pending)
  assert.equal(hasArchive(await pending.manager.reconcile('session-review')), false)
  await pending.manager.stop()
})

test('external, reserved-only, and restarted targets have no archival provenance', async () => {
  for (const createdIds of [[], ['session-other']]) {
    const f = fixture({ createdIds })
    await register(f)
    assert.equal(hasArchive(await f.manager.reconcile('session-review')), false)
    await f.manager.stop()
  }
  const f = fixture()
  await f.manager.start()
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), false)
  await f.manager.stop()
})

test('strict projection semantics reject missing, cached, and migration-required projections while non-null lastPromptAt is allowed', async () => {
  const projections = [
    { kind: 'sequenced', asOfSeq: -1, values: {} },
    { kind: 'sequenced', asOfSeq: -1, values: { sessionListMetadata: {} } },
    { kind: 'cached', values: { sessionListMetadata: { lastPromptAt: null } } },
    { kind: 'migration-required', values: { sessionListMetadata: { lastPromptAt: null } } },
  ]
  for (const projection of projections) {
    const f = fixture({ inspect: async () => ({ archiveState: 'active', activity: 'idle', pinned: false, projections: structuredClone(projection) }) })
    await register(f)
    assert.equal(hasArchive(await f.manager.reconcile('session-review')), false, JSON.stringify(projection))
    await f.manager.stop()
  }
  const allowed = fixture({
    inspect: async (sessionId, _count, { archived }) => ({
      archiveState: archived.has(sessionId) ? 'archived' : 'active', activity: 'idle', pinned: false,
      projections: { kind: 'sequenced', asOfSeq: -1, values: { sessionListMetadata: { lastPromptAt: baseTime } } },
    }),
  })
  await register(allowed)
  const allowedOut = await allowed.manager.reconcile('session-review')
  assert.equal(hasArchive(allowedOut), true, JSON.stringify(allowedOut))
  await allowed.manager.stop()
})

test('unknown or active Host state, non-idle Agent summary, and pinned Host state fail closed', async () => {
  for (const snapshot of [
    { archiveState: 'unknown', activity: 'idle', pinned: false },
    { archiveState: 'archived', activity: 'idle', pinned: false },
    { archiveState: 'active', activity: 'active', pinned: false },
    { archiveState: 'active', activity: 'unknown', pinned: false },
    { archiveState: 'active', activity: 'idle', pinned: true },
    { archiveState: 'active', activity: 'idle', pinned: 'unknown' },
  ]) {
    const f = fixture({ inspect: async () => ({ ...snapshot, projections: { kind: 'sequenced', asOfSeq: -1, values: { sessionListMetadata: { lastPromptAt: null } } } }) })
    await register(f)
    assert.equal(hasArchive(await f.manager.reconcile('session-review')), false, JSON.stringify(snapshot))
    await f.manager.stop()
  }
})

test('session title metadata never counts as human participation or unknown source', async () => {
  for (const sourceKind of ['user', 'provider', 'fallback']) {
    const f = fixture()
    await register(f)
    f.streams.get('session-review').push(eventFrame(0, sourceKind, 'session/title'))
    await new Promise(resolve => setImmediate(resolve))
    const result = await f.manager.reconcile('session-review')
    assert.equal(hasArchive(result), true, sourceKind)
    await f.manager.stop()
  }
})

test('session event ledger accepts contiguous sources without reading content, including human and unknown source kinds', async () => {
  for (const [sourceKind, type, expected] of [
    ['model', 'assistant/message', true],
    ['agent-message', 'user/message', true],
    ['agent-instructions', 'user/message', true],
    ['runtime-context', 'user/message', true],
    ['skill-catalog', 'user/message', true],
    ['plugin:dsh-todo-board', 'user/message', true],
    ['time-feeling', 'user/message', true],
    ['user', 'user/message', true],
    ['user-approval', 'assistant/message', true],
    ['user-question-reply', 'assistant/message', true],
    ['retry', 'assistant/message', true],
    ['future-source', 'assistant/message', true],
  ]) {
    const f = fixture()
    await register(f)
    f.streams.get('session-review').push(eventFrame(0, sourceKind, type))
    await new Promise(resolve => setImmediate(resolve))
    const result = await f.manager.reconcile('session-review')
    assert.equal(hasArchive(result), expected, `${sourceKind}/${type}`)
    await f.manager.stop()
  }
  const missingId = fixture()
  await register(missingId)
  const frame = eventFrame(0, 'agent-message', 'user/message')
  delete frame.event.data.id
  missingId.streams.get('session-review').push(frame)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(hasArchive(await missingId.manager.reconcile('session-review')), false)
  await missingId.manager.stop()

  const ordinaryEvents = fixture()
  await register(ordinaryEvents)
  ordinaryEvents.streams.get('session-review').push({
    type: 'event', event: { type: 'turn/start', seq: 0, time: baseTime, data: {} },
  })
  ordinaryEvents.streams.get('session-review').push({
    type: 'event', event: { type: 'step/start', seq: 1, time: baseTime, data: { turn: 1, step: 1 } },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(hasArchive(await ordinaryEvents.manager.reconcile('session-review')), true)
  await ordinaryEvents.manager.stop()
})

test('sequence gaps, missing source envelopes, stream errors, and unexpected stream end fail closed', async () => {
  const cases = [
    stream => stream.push(eventFrame(1, 'model')),
    stream => stream.push(eventFrame(0, undefined, 'user/message')),
    stream => stream.close(new Error('stream dropped')),
    stream => stream.close(),
  ]
  for (const send of cases) {
    const f = fixture()
    await register(f)
    send(f.streams.get('session-review'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(hasArchive(await f.manager.reconcile('session-review')), false)
    await f.manager.stop()
  }
})

test('startup restore refuses a persisted ledger when the authoritative cursor moved while projection lags', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tongyan-archive-gap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerFile = path.join(dir, 'ledger.json')
  await writeFile(ledgerFile, JSON.stringify({ version: 1, records: { 'session-review': { lastSeq: 0 } } }))
  const f = fixture({
    ledgerFile,
    inspect: async () => ({
      archiveState: 'active', activity: 'idle', pinned: false,
      projections: { kind: 'sequenced', asOfSeq: 0, values: { sessionListMetadata: { lastPromptAt: null } } },
      cursor: 1,
    }),
  })
  const result = await f.manager.start()
  assert.equal(hasArchive(result), false)
  assert.equal(f.archived.has('session-review'), false)
  await f.manager.stop()
})

test('reconcile blocks when the authoritative cursor is ahead of the source ledger even if projection lags', async () => {
  let ahead = false
  const f = fixture({
    inspect: async (sessionId, _count, { archived }) => ({
      archiveState: archived.has(sessionId) ? 'archived' : 'active', activity: 'idle', pinned: false,
      projections: { kind: 'sequenced', asOfSeq: 1, values: { sessionListMetadata: { lastPromptAt: null } } },
      cursor: ahead ? 3 : 1,
    }),
  })
  await f.manager.start()
  assert.equal(await f.manager.registerCreatedCandidate('session-review'), true)
  const stream = f.streams.get('session-review')
  stream.push(eventFrame(0, 'model'))
  stream.push(eventFrame(1, 'model'))
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await f.manager.confirmCreatedCandidate('session-review'), true)
  ahead = true
  const result = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(result), false)
  assert.equal(reason(result, 'event-watermark-lag'), true)
  await f.manager.stop()
})

test('archive retry continues at the capped interval after repeated transient skips', async () => {
  let activity = 'active'
  const f = fixture({
    inspect: async (sessionId, _count, { archived }) => ({
      archiveState: archived.has(sessionId) ? 'archived' : 'active', activity, pinned: false,
      projections: { kind: 'sequenced', asOfSeq: -1, values: { sessionListMetadata: { lastPromptAt: null } } },
      cursor: -1,
    }),
  })
  await register(f)
  const before = f.timerHistory.length
  for (let i = 0; i < 10; i += 1) await f.manager.reconcile('session-review')
  assert.ok(f.timerHistory.length >= before + 10)
  for (const timer of f.timerHistory.slice(-2)) assert.equal(timer.delay, 60 * 60_000)
  assert.equal(f.timers.length, 1)
  await f.manager.stop()
})

test('a due candidate skipped as active schedules a bounded retry and archives after becoming idle', async () => {
  let activity = 'active'
  const f = fixture({ inspect: async (sessionId, _count, { archived }) => ({
    archiveState: archived.has(sessionId) ? 'archived' : 'active', activity, pinned: false,
    projections: { kind: 'sequenced', asOfSeq: -1, values: { sessionListMetadata: { lastPromptAt: null } } },
  }) })
  await register(f)
  const first = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(first), false)
  assert.equal(first.skipped?.some(row => row.sessionId === 'session-review' && row.reason === 'target-not-idle'), true)
  const retry = f.timers.at(-1)
  assert.ok(retry && retry.delay >= 5 * 60_000, 'retry timer must be scheduled with a bounded delay')
  activity = 'idle'
  retry.callback()
  for (let i = 0; i < 30 && !f.archived.has('session-review'); i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.archived.has('session-review'), true)
  await f.manager.stop()
})

test('confirmation tolerates a temporarily lagging source ledger and catches up from buffered events', async () => {
  const f = fixture({ inspect: async (sessionId, _count, { archived }) => ({
    archiveState: archived.has(sessionId) ? 'archived' : 'active', activity: 'idle', pinned: false,
    projections: { kind: 'sequenced', asOfSeq: 2, values: { sessionListMetadata: { lastPromptAt: null } } },
  }) })
  await f.manager.start()
  assert.equal(await f.manager.registerCreatedCandidate('session-review'), true)
  assert.equal(await f.manager.confirmCreatedCandidate('session-review'), false)
  const stream = f.streams.get('session-review')
  for (const seq of [0, 1, 2]) {
    stream.push({ type: 'event', event: { type: 'assistant/message', seq, time: baseTime, data: { id: `m-${seq}`, source: { kind: 'model' } } } })
  }
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await f.manager.confirmCreatedCandidate('session-review'), true)
  const result = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(result), true)
  assert.equal(f.archived.has('session-review'), true)
  await f.manager.stop()
})

test('persisted safe source ledger resumes after restart only when projection watermark matches', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tongyan-archive-ledger-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerFile = path.join(dir, 'ledger-safe.json')
  const first = fixture({ ledgerFile })
  await first.manager.start()
  assert.equal(await first.manager.registerCreatedCandidate('session-review'), true)
  const stream = first.streams.get('session-review')
  stream.push({ type: 'event', event: { type: 'user/message', seq: 0, time: baseTime, data: { id: 'm0', source: { kind: 'agent-message' } } } })
  stream.push({ type: 'event', event: { type: 'assistant/message', seq: 1, time: baseTime, data: { id: 'm1', source: { kind: 'model' } } } })
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await first.manager.confirmCreatedCandidate('session-review'), true)
  await first.manager.stop()
  const second = fixture({
    ledgerFile,
    inspect: async (sessionId, _count, { archived }) => ({
      archiveState: archived.has(sessionId) ? 'archived' : 'active', activity: 'idle', pinned: false,
      projections: { kind: 'sequenced', asOfSeq: 1, values: { sessionListMetadata: { lastPromptAt: null } } },
      cursor: 1,
    }),
  })
  assert.equal(hasArchive(await second.manager.start()), true)
  assert.equal(second.archived.has('session-review'), true)
  await second.manager.stop()

  const humanLedger = path.join(dir, 'ledger-human.json')
  const beforeHuman = fixture({ ledgerFile: humanLedger })
  await beforeHuman.manager.start()
  assert.equal(await beforeHuman.manager.registerCreatedCandidate('session-review'), true)
  const humanStream = beforeHuman.streams.get('session-review')
  humanStream.push({ type: 'event', event: { type: 'user/message', seq: 0, time: baseTime, data: { id: 'h0', source: { kind: 'agent-message' } } } })
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await beforeHuman.manager.confirmCreatedCandidate('session-review'), true)
  humanStream.push({ type: 'event', event: { type: 'user/message', seq: 1, time: baseTime, data: { id: 'h1', source: { kind: 'user' } } } })
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  await beforeHuman.manager.stop()
  const afterHuman = fixture({
    ledgerFile: humanLedger,
    inspect: async (sessionId, _count, { archived }) => ({
      archiveState: archived.has(sessionId) ? 'archived' : 'active', activity: 'idle', pinned: false,
      projections: { kind: 'sequenced', asOfSeq: 1, values: { sessionListMetadata: { lastPromptAt: baseTime } } },
      cursor: 1,
    }),
  })
  assert.equal(hasArchive(await afterHuman.manager.start()), true)
  assert.equal(afterHuman.archived.has('session-review'), true)
  await afterHuman.manager.stop()
})

test('missing archive ledger is rebuilt from complete session history and archived, while a history gap is rejected', async () => {
  const events = [
    { type: 'permission/preset', seq: 0, time: baseTime, data: { preset: 'dsh-stack' } },
    { type: 'user/message', seq: 1, time: baseTime, data: { id: 'm1', source: { kind: 'agent-message' } } },
    { type: 'user/message', seq: 2, time: baseTime, data: { id: 'm2', source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 3, time: baseTime, data: { id: 'm3', source: { kind: 'model' } } },
  ]
  const inspectWith = (lastSeq) => async (sessionId, _count, { archived }) => ({
    archiveState: archived.has(sessionId) ? 'archived' : 'active', activity: 'idle', pinned: false,
    projections: { kind: 'sequenced', asOfSeq: lastSeq, values: { sessionListMetadata: { lastPromptAt: baseTime } } },
    cursor: lastSeq,
  })
  const rebuilt = fixture({
    inspect: inspectWith(3),
    loadSessionHistory: async sessionId => ({ session: { id: sessionId }, inheritedEventCount: 0, events }),
  })
  const output = await rebuilt.manager.start()
  assert.equal(hasArchive(output), true)
  assert.equal(rebuilt.archived.has('session-review'), true)
  await rebuilt.manager.stop()

  const gapped = fixture({
    inspect: inspectWith(2),
    loadSessionHistory: async sessionId => ({
      session: { id: sessionId }, inheritedEventCount: 0,
      events: [events[0], { ...events[3], seq: 2 }],
    }),
  })
  const rejected = await gapped.manager.start()
  assert.equal(hasArchive(rejected), false)
  assert.equal(gapped.archived.has('session-review'), false)
  await gapped.manager.stop()

  const sourceless = fixture({
    inspect: inspectWith(3),
    loadSessionHistory: async sessionId => ({
      session: { id: sessionId }, inheritedEventCount: 0,
      events: [
        events[0],
        events[1],
        { type: 'user/message', seq: 2, time: baseTime, data: { id: 'm2' } },
        events[3],
      ],
    }),
  })
  const unclassified = await sourceless.manager.start()
  assert.equal(hasArchive(unclassified), false)
  assert.equal(sourceless.archived.has('session-review'), false)
  await sourceless.manager.stop()
})

test('loading persisted ledger suppresses writes until all safe entries are mounted', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tongyan-archive-loading-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerFile = path.join(dir, 'ledger.json')
  await writeFile(ledgerFile, JSON.stringify({
    version: 1,
    records: { 'session-a': { lastSeq: 0 }, 'session-b': { lastSeq: 0 } },
  }))
  let f
  let pushed = false
  f = fixture({
    ledgerFile,
    tasks: [],
    createdIds: ['session-a', 'session-b'],
    inspect: async sessionId => {
      if (sessionId === 'session-b' && !pushed) {
        pushed = true
        f.streams.get('session-a').push({
          type: 'event', event: { type: 'assistant/message', seq: 1, time: baseTime, data: { id: 'a1', source: { kind: 'model' } } },
        })
      }
      return {
        archiveState: 'active', activity: 'idle', pinned: false,
        projections: { kind: 'sequenced', asOfSeq: 0, values: { sessionListMetadata: { lastPromptAt: null } } },
        cursor: 0,
      }
    },
  })
  await f.manager.start()
  let persisted
  for (let i = 0; i < 100; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    persisted = JSON.parse(await readFile(ledgerFile, 'utf8'))
    if (persisted.records['session-a']?.lastSeq === 1) break
  }
  assert.equal(persisted.records['session-a']?.lastSeq, 1)
  assert.equal(persisted.records['session-b']?.lastSeq, 0)
  await f.manager.stop()
})

test('pre-archive recheck catches a target that becomes active while waiting for its lease', async () => {
  const f = fixture({ inspect: async (_id, count) => ({
    archiveState: 'active', activity: count === 1 ? 'idle' : 'active', pinned: false,
    projections: { kind: 'sequenced', asOfSeq: -1, values: { sessionListMetadata: { lastPromptAt: null } } },
  }) })
  await register(f)
  const result = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(result), false)
  assert.equal(f.inspectCalls, 2)
  await f.manager.stop()
})

test('a new task during archive triggers verified unarchive and visible error', async () => {
  for (const duringArchive of [
    async ({ taskRows }) => { taskRows.push(task({ id: 'collab-late', status: 'queued', notificationStatus: 'none', completedAt: undefined, notificationConsumedAt: undefined })) },
  ]) {
    const f = fixture({ archive: async ({ sessionId }, state) => {
      state.archived.add(sessionId)
      await duringArchive(state)
      return { archivedSessionIds: [...state.archived] }
    } })
    await register(f)
    const result = await f.manager.reconcile('session-review')
    assert.equal(hasArchive(result), false)
    assert.equal(f.archived.has('session-review'), false)
    assert.equal(result.errors?.some(row => row.sessionId === 'session-review'), true)
    assert.equal(f.logs.some(([level]) => level === 'error'), true)
    await f.manager.stop()
  }
})

test('archive API exceptions are logged and returned without changing task history', async () => {
  const f = fixture({ archive: async () => { throw new Error('workspace/session-active') } })
  await register(f)
  const before = structuredClone(f.taskRows)
  const result = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(result), false)
  assert.equal(result.errors?.[0]?.error, 'workspace/session-active')
  assert.equal(f.logs.some(([level, text]) => level === 'error' && text.includes('workspace/session-active')), true)
  assert.deepEqual(f.taskRows, before)
  await f.manager.stop()
})

test('archive result must explicitly include the target and archived state is idempotent', async () => {
  const missing = fixture({ archive: async () => ({ archivedSessionIds: [] }) })
  await register(missing)
  assert.equal(hasArchive(await missing.manager.reconcile('session-review')), false)
  assert.equal(missing.logs.some(([level]) => level === 'error'), true)
  await missing.manager.stop()

  const f = fixture()
  await register(f)
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), true)
  const callsBefore = f.inspectCalls
  const second = await f.manager.reconcile('session-review')
  assert.equal(hasArchive(second), false)
  assert.equal(f.inspectCalls > callsBefore, true)
  await f.manager.stop()
})

test('restore only touches an archived plugin-created target and verifies the full Host receipt', async () => {
  const f = fixture()
  f.archived.add('session-review')
  const result = await f.manager.restore('session-review')
  assert.deepEqual(result, { sessionId: 'session-review', restored: true })
  assert.equal(f.archived.has('session-review'), false)
  await f.manager.stop()

  const external = fixture({ createdIds: [] })
  await assert.rejects(() => external.manager.restore('session-review'), /provenance/)
  assert.equal(external.archived.has('session-review'), false)
  await external.manager.stop()

  const badReceipt = fixture({ unarchive: async () => ({ archivedSessionIds: ['session-review'] }) })
  badReceipt.archived.add('session-review')
  await assert.rejects(() => badReceipt.manager.restore('session-review'), /did not confirm/)
  await badReceipt.manager.stop()
})

test('restore can reuse an already held target lease without deadlocking dispatch', async () => {
  const f = fixture()
  f.archived.add('session-review')
  const result = await withTargetSessionLease('session-review', () => f.manager.restore('session-review', undefined, { lease: false }))
  assert.deepEqual(result, { sessionId: 'session-review', restored: true })
  assert.equal(f.archived.has('session-review'), false)
  await f.manager.stop()
})

test('restore holds the target lease until its afterRestore task publication completes', async () => {
  const f = fixture()
  f.archived.add('session-review')
  await f.manager.start()
  let unlock
  const gate = new Promise(resolve => { unlock = resolve })
  const order = []
  const restoring = f.manager.restore('session-review', async () => {
    order.push('callback-start')
    await gate
    order.push('callback-end')
  })
  for (let i = 0; i < 20 && !order.includes('callback-start'); i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(order, ['callback-start'])
  const next = withTargetSessionLease('session-review', async () => { order.push('next-lease') })
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(order, ['callback-start'])
  unlock()
  const restored = await restoring
  await next
  assert.equal(restored.restored, true)
  assert.deepEqual(order, ['callback-start', 'callback-end', 'next-lease'])
  assert.equal(f.archived.has('session-review'), false)
  await f.manager.stop()
})

test('settingsChanged rereads the live values and immediately applies zero wait or disable', async () => {
  const f = fixture({ time: baseTime - 1 })
  await register(f)
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), false)
  f.settings = { ...settings(), temporaryArchiveMinutes: 0 }
  const zeroWait = await f.manager.settingsChanged()
  assert.equal(hasArchive(zeroWait), true)
  await f.manager.stop()

  const disabled = fixture({ settingsPatch: { autoArchiveEnabled: false } })
  await register(disabled)
  assert.equal(hasArchive(await disabled.manager.reconcile('session-review')), false)
  await disabled.manager.stop()
})

test('notification-consumed hook rereads taskId and can archive an already-due target', async () => {
  const f = fixture({ tasks: [task({ notificationStatus: 'sent', notificationConsumedAt: undefined })] })
  await register(f)
  assert.equal(hasArchive(await f.manager.reconcile('session-review')), false)
  f.taskRows[0].notificationStatus = 'consumed'
  f.taskRows[0].notificationConsumedAt = new Date(baseTime).toISOString()
  assert.equal(hasArchive(await f.manager.onTaskNotificationConsumed('session-review', 'collab-1')), true)
  await f.manager.stop()
})

test('archiveConcurrency bounds workers and zero uses the candidate count', async () => {
  let active = 0
  let maximum = 0
  const f = fixture({ tasks: [task(), task({ id: 'collab-2', targetSessionId: 'session-review-2', participants: [{ sessionId: 'session-source', role: 'requester' }, { sessionId: 'session-review-2', role: 'reviewer' }] })] })
  f.setCreatedIds(['session-review', 'session-review-2'])
  f.adapter.archiveSession = async ({ sessionId }) => {
    active += 1
    maximum = Math.max(maximum, active)
    await new Promise(resolve => setImmediate(resolve))
    f.archived.add(sessionId)
    active -= 1
    return { archivedSessionIds: [...f.archived] }
  }
  await register(f)
  assert.equal(await f.manager.registerCreatedCandidate('session-review-2'), true)
  assert.equal(await f.manager.confirmCreatedCandidate('session-review-2'), true)
  f.settings = { ...settings(), archiveConcurrency: 1 }
  await f.manager.reconcile()
  assert.equal(maximum, 1)
  maximum = 0
  f.archived.clear()
  f.settings = { ...settings(), archiveConcurrency: 0 }
  await f.manager.reconcile()
  assert.equal(maximum, 2)
  await f.manager.stop()
})

test('full reconcile skips sessions the workspace already reports as archived without inspecting them', async () => {
  const f = fixture()
  f.adapter.archivedSessionIds = async () => ['session-review']
  await f.manager.start()
  const result = await f.manager.reconcile()
  assert.equal(result.archived.length, 0)
  assert.equal(result.skipped.length, 0)
  assert.equal(f.inspectCalls, 0)
  await f.manager.stop()
})

test('deferred startup reconcile stays off the ready path and bounds startup workers', async () => {
  let active = 0
  let maximum = 0
  const extra = id => task({
    id: `collab-${id}`,
    targetSessionId: `session-review-${id}`,
    participants: [
      { sessionId: 'session-source', role: 'requester' },
      { sessionId: `session-review-${id}`, role: 'reviewer' },
    ],
  })
  const f = fixture({
    tasks: [task(), extra(2), extra(3)],
    createdIds: ['session-review', 'session-review-2', 'session-review-3'],
  })
  await f.manager.start({ deferReconcile: true, reconcileDelayMs: 5000, workerLimit: 2 })
  assert.equal(f.archived.size, 0)
  assert.equal(f.inspectCalls, 0, 'start({ deferReconcile: true }) must not sweep sessions synchronously')
  for (const id of ['session-review', 'session-review-2', 'session-review-3']) {
    assert.equal(await f.manager.registerCreatedCandidate(id), true)
    assert.equal(await f.manager.confirmCreatedCandidate(id), true)
  }
  f.adapter.archiveSession = async ({ sessionId }) => {
    active += 1
    maximum = Math.max(maximum, active)
    await new Promise(resolve => setImmediate(resolve))
    f.archived.add(sessionId)
    active -= 1
    return { archivedSessionIds: [...f.archived] }
  }
  f.settings = { ...settings(), archiveConcurrency: 0 }
  const deferred = f.timers.find(timer => timer.delay === 5000)
  assert.ok(deferred, 'deferred reconcile timer is scheduled')
  assert.equal(deferred.unrefCalled, true, 'deferred reconcile timer must not keep the host alive')
  deferred.callback()
  for (let i = 0; i < 40; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([...f.archived].sort(), ['session-review', 'session-review-2', 'session-review-3'])
  assert.equal(maximum, 2, 'startup sweep must not fan out to one worker per candidate')
  await f.manager.stop()
})

test('stop clears a pending deferred startup reconcile timer', async () => {
  const f = fixture({ tasks: [task()] })
  await f.manager.start({ deferReconcile: true, reconcileDelayMs: 5000, workerLimit: 2 })
  const deferred = f.timers.find(timer => timer.delay === 5000)
  assert.ok(deferred, 'deferred reconcile timer is scheduled')
  assert.equal(deferred.unrefCalled, true)
  await f.manager.stop()
  assert.equal(f.timers.length, 0, 'stop() must clear the deferred reconcile timer')
})


test('source-ledger-unavailable schedules a retry', async t => {
  const ledgerFile = path.join(await mkdtemp(path.join(os.tmpdir(), 'dsh-archive-ledger-')), 'archive-ledger.json')
  t.after(() => rm(path.dirname(ledgerFile), { recursive: true, force: true }))
  const f = fixture({
    ledgerFile,
    tasks: [task({ targetSessionId: 'session-review', status: 'completed', notificationStatus: 'consumed', completedAt: new Date(baseTime - 1000).toISOString(), notificationConsumedAt: new Date(baseTime - 500).toISOString() })],
  })
  await f.manager.start({ deferReconcile: true, reconcileDelayMs: 10_000, workerLimit: 2 })
  const first = await f.manager.reconcile('session-review')
  assert.deepEqual(first.skipped.map(row => row.reason), ['source-ledger-unavailable'])
  assert.ok(f.timerHistory.some(row => row.delay >= 5 * 60_000), 'source-ledger-unavailable schedules a retry')
  await f.manager.stop()
})

test('a transient observer failure never wipes confirmed provenance from the ledger file', async t => {
  const ledgerFile = path.join(await mkdtemp(path.join(os.tmpdir(), 'dsh-archive-ledger-')), 'archive-ledger.json')
  t.after(() => rm(path.dirname(ledgerFile), { recursive: true, force: true }))
  await writeFile(ledgerFile, JSON.stringify({ version: 1, records: { 'session-review': { lastSeq: 7 } } }))
  const f = fixture({
    ledgerFile,
    tasks: [task({ targetSessionId: 'session-review', status: 'completed', notificationStatus: 'consumed', completedAt: new Date(baseTime - 1000).toISOString(), notificationConsumedAt: new Date(baseTime - 500).toISOString() })],
    inspect: () => ({
      archiveState: 'active', activity: 'idle', pinned: false, cursor: 7,
      projections: { kind: 'sequenced', asOfSeq: 7, values: { sessionListMetadata: { lastPromptAt: baseTime - 2000 } } },
    }),
  })
  await f.manager.start({ deferReconcile: true, reconcileDelayMs: 10_000, workerLimit: 2 })
  assert.ok(f.streams.get('session-review'), 'persisted ledger record is restored and observed')
  const stream = f.streams.get('session-review')
  stream.push({ type: 'unexpected-frame' })
  await new Promise(resolve => setImmediate(resolve))
  const saved = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.deepEqual(saved.records['session-review'], { lastSeq: 7 })
  await f.manager.stop()
})

test('a persisted record that failed restore is kept and can be restored and archived on the next start', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-archive-ledger-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerFile = path.join(dir, 'archive-ledger.json')
  await writeFile(ledgerFile, JSON.stringify({ version: 1, records: { 'session-review': { lastSeq: 7 } } }))
  const first = fixture({
    ledgerFile,
    inspect: () => ({
      archiveState: 'active', activity: 'idle', pinned: false, cursor: 8,
      projections: { kind: 'sequenced', asOfSeq: 8, values: { sessionListMetadata: { lastPromptAt: baseTime - 2000 } } },
    }),
  })
  await first.manager.start({ deferReconcile: true, reconcileDelayMs: 10_000, workerLimit: 2 })
  assert.equal(first.archived.has('session-review'), false)
  await first.manager.stop()
  const saved = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.deepEqual(saved.records['session-review'], { lastSeq: 7 }, 'a failed restore must not erase the saved lastSeq')

  const second = fixture({
    ledgerFile,
    inspect: (sessionId, _count, { archived }) => ({
      archiveState: archived.has(sessionId) ? 'archived' : 'active', activity: 'idle', pinned: false, cursor: 7,
      projections: { kind: 'sequenced', asOfSeq: 7, values: { sessionListMetadata: { lastPromptAt: baseTime - 2000 } } },
    }),
  })
  await second.manager.start()
  assert.equal(second.archived.has('session-review'), true, 'the retained record restores and archives on the next start')
  await second.manager.stop()
})

test('an already archived session with a retained ledger record is not archived again', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-archive-ledger-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerFile = path.join(dir, 'archive-ledger.json')
  await writeFile(ledgerFile, JSON.stringify({ version: 1, records: { 'session-review': { lastSeq: 7 } } }))
  let archiveCalls = 0
  const f = fixture({
    ledgerFile,
    inspect: () => ({
      archiveState: 'archived', activity: 'idle', pinned: false, cursor: 7,
      projections: { kind: 'sequenced', asOfSeq: 7, values: { sessionListMetadata: { lastPromptAt: baseTime - 2000 } } },
    }),
    archive: async () => {
      archiveCalls += 1
      return { archivedSessionIds: ['session-review'] }
    },
  })
  const result = await f.manager.start()
  assert.equal(archiveCalls, 0)
  assert.ok(result.skipped.some(row => row.sessionId === 'session-review' && row.reason === 'already-archived'))
  await f.manager.stop()
})
