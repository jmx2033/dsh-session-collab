import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHostArchiveAdapter } from '../host-archive.js'

function fixture({ archived = [], pinned = [], known = ['session-review', 'session-running', 'session-cold'], projection = { kind: 'sequenced', asOfSeq: 4, values: { sessionListMetadata: { lastPromptAt: null, blank: false }, other: 'not copied' } } } = {}) {
  const calls = { list: 0, projections: 0, state: 0, archive: [], unarchive: [], observe: [] }
  let streamFactory
  const services = {
    workspaceRegistry: {
      get archivedSessionIds() { return archived },
      get pinnedSessionIds() { return pinned },
    },
    sessionController: {
      async list(request, signal) {
        assert.equal(this, services.sessionController)
        calls.list += 1
        assert.equal(typeof request, 'object')
        assert.equal(typeof signal?.throwIfAborted, 'function')
        return { items: [] }
      },
      async projections(request, signal) {
        assert.equal(this, services.sessionController)
        calls.projections += 1
        assert.equal(typeof request.sessionId, 'string')
        assert.equal(typeof signal?.throwIfAborted, 'function')
        if (!known.includes(request.sessionId)) return null
        return projection
      },
      async state(request, signal) {
        assert.equal(this, services.sessionController)
        calls.state += 1
        assert.equal(typeof request.sessionId, 'string')
        assert.equal(typeof signal?.throwIfAborted, 'function')
        return { cursor: 4 }
      },
      observeEvent(request, signal) {
        assert.equal(this, services.sessionController)
        calls.observe.push(request)
        assert.equal(typeof signal?.addEventListener, 'function')
        return streamFactory()
      },
    },
    workspaceController: {
      async archiveSession(request) {
        assert.equal(this, services.workspaceController)
        calls.archive.push(request)
        archived.push(request.sessionId)
        return { archivedSessionIds: [...archived], extra: 'drop' }
      },
      async unarchiveSession(request) {
        assert.equal(this, services.workspaceController)
        calls.unarchive.push(request)
        const index = archived.indexOf(request.sessionId)
        if (index >= 0) archived.splice(index, 1)
        return { archivedSessionIds: [...archived] }
      },
    },
  }
  const warnings = []
  const ctx = { get(name) { return services[name] }, logger: { warn(message) { warnings.push(message) } } }
  return { adapter: createHostArchiveAdapter(ctx), calls, services, archived, warnings, setStream(factory) { streamFactory = factory } }
}

test('host archive adapter inspects a session through targeted projection without enumerating all sessions', async () => {
  const f = fixture({
    archived: [],
    pinned: ['session-review'],
  })
  const review = await f.adapter.inspectSession('session-review')
  assert.deepEqual(review, {
    archiveState: 'active',
    activity: 'idle',
    pinned: true,
    projections: {
      kind: 'sequenced',
      asOfSeq: 4,
      values: { sessionListMetadata: { lastPromptAt: null } },
    },
    cursor: 4,
  })
  assert.equal(Object.hasOwn(review.projections.values, 'other'), false)
  assert.equal((await f.adapter.inspectSession('session-running')).archiveState, 'active')
  assert.equal((await f.adapter.inspectSession('session-cold')).activity, 'idle')
  assert.equal((await f.adapter.inspectSession('session-missing')).archiveState, 'unknown')
  f.archived.push('session-review')
  assert.equal((await f.adapter.inspectSession('session-review')).archiveState, 'archived')
  assert.equal(f.calls.list, 0, 'inspectSession must never fall back to the full session list when projections exists')
  assert.equal(f.calls.projections, 5)
})

test('host archive adapter falls back to live agents when single-session projection reports a source header conflict', async () => {
  const f = fixture({ archived: [], pinned: [] })
  f.services.sessionController.projections = async () => {
    throw Object.assign(new Error('session source headers conflict for session "session-other"'), { code: 'SESSION_QUERY_SOURCE_CONFLICT' })
  }
  f.services.agents = {
    get(sessionId) {
      if (sessionId === 'session-live-idle') return { status: 'idle' }
      if (sessionId === 'session-live-busy') return { status: 'running' }
      if (sessionId === 'session-live-unknown') return { status: 'starting' }
      return undefined
    },
  }
  const idle = await f.adapter.inspectSession('session-live-idle')
  assert.deepEqual(idle, {
    archiveState: 'active',
    activity: 'idle',
    pinned: false,
    projections: null,
    cursor: 4,
  })
  assert.deepEqual(await f.adapter.inspectSession('session-live-busy'), {
    archiveState: 'active',
    activity: 'active',
    pinned: false,
    projections: null,
    cursor: 4,
  })
  assert.equal((await f.adapter.inspectSession('session-live-unknown')).activity, 'unknown')
  for (const sessionId of ['session-cold', 'session-missing']) {
    const cold = await f.adapter.inspectSession(sessionId)
    assert.equal(cold.archiveState, 'unknown', sessionId)
    assert.equal(cold.activity, 'unknown', sessionId)
  }
  f.archived.push('session-live-idle')
  assert.equal((await f.adapter.inspectSession('session-live-idle')).archiveState, 'archived')

  f.services.sessionController.projections = async () => { throw Object.assign(new Error('other failure'), { code: 'OTHER' }) }
  await assert.rejects(() => f.adapter.inspectSession('session-live-idle'), /other failure/)
})

test('host archive adapter warns once when only the legacy full session list fallback exists', async () => {
  const f = fixture()
  f.services.sessionController.projections = undefined
  let summary = { sessionId: 'session-review', running: true }
  f.services.sessionController.list = async () => {
    f.calls.list += 1
    return { items: [summary] }
  }
  const running = await f.adapter.inspectSession('session-review')
  assert.equal(running.archiveState, 'active')
  assert.equal(running.activity, 'active')
  summary = { sessionId: 'session-review', running: false, agentAvailable: true }
  const idle = await f.adapter.inspectSession('session-review')
  assert.equal(idle.archiveState, 'active')
  assert.equal(idle.activity, 'idle')
  assert.equal(f.calls.list, 2)
  assert.equal(f.warnings.filter(message => message.includes('legacy sessionController.list()')).length, 1)
})

test('host archive adapter rejects missing or malformed registry and projection state conservatively', async () => {
  const f = fixture({ projection: null })
  assert.equal((await f.adapter.inspectSession('session-review')).projections, null)
  f.services.workspaceRegistry = { get archivedSessionIds() { return 'not-an-array' }, pinnedSessionIds: [] }
  await assert.rejects(() => f.adapter.inspectSession('session-review'), /array of session ids/)
  f.services.workspaceRegistry = { archivedSessionIds: [], get pinnedSessionIds() { throw new Error('unavailable') } }
  await assert.rejects(() => f.adapter.inspectSession('session-review'), /unavailable/)
})

test('host archive adapter projects only event envelope metadata without touching content', async () => {
  const f = fixture()
  f.setStream(async function* () {
    yield { type: 'ready' }
    const data = { id: 'message-1', source: { kind: 'agent-message' } }
    Object.defineProperty(data, 'content', { get() { throw new Error('content must not be accessed') } })
    yield { type: 'event', event: { type: 'user/message', seq: 0, time: 100, data } }
    yield { type: 'event', event: { type: 'other', seq: 1, time: 101, data: { source: { kind: 'user' } } } }
    yield { type: 'unexpected' }
  })
  const stream = f.adapter.observeEvent({ address: { kind: 'session', sessionId: 'session-review' } })
  const iterator = stream[Symbol.asyncIterator]()
  assert.deepEqual(await iterator.next(), { done: false, value: { type: 'ready' } })
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: { type: 'event', event: { type: 'user/message', seq: 0, time: 100, data: { id: 'message-1', source: { kind: 'agent-message' } } } },
  })
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: { type: 'event', event: { type: 'other', seq: 1, time: 101, data: { source: { kind: 'user' } } } },
  })
  assert.deepEqual(await iterator.next(), { done: false, value: { type: 'unexpected-frame' } })
  assert.deepEqual(await iterator.next(), { done: true, value: undefined })
  assert.deepEqual(f.calls.observe, [{ address: { kind: 'session', sessionId: 'session-review' } }])
})

test('host archive adapter invokes archive and unarchive methods without stopActivity and returns receipts', async () => {
  const f = fixture({ archived: ['session-other'] })
  const archived = await f.adapter.archiveSession({ sessionId: 'session-review' })
  assert.deepEqual(archived, { archivedSessionIds: ['session-other', 'session-review'] })
  assert.deepEqual(f.calls.archive, [{ sessionId: 'session-review' }])
  assert.equal(Object.hasOwn(f.calls.archive[0], 'stopActivity'), false)
  const restored = await f.adapter.unarchiveSession({ sessionId: 'session-review' })
  assert.deepEqual(restored, { archivedSessionIds: ['session-other'] })
  assert.deepEqual(f.calls.unarchive, [{ sessionId: 'session-review' }])
})

test('host archive adapter fails closed when required Host services or methods are absent', async () => {
  const ctx = { get() { return undefined } }
  const adapter = createHostArchiveAdapter(ctx)
  await assert.rejects(() => adapter.archiveSession({ sessionId: 'session-review' }), /workspaceController.*unavailable/)
  await assert.rejects(() => adapter.inspectSession('session-review'), /workspaceRegistry.*unavailable/)
  assert.throws(() => adapter.observeEvent({ address: { kind: 'session', sessionId: 'session-review' } }), /sessionController.*unavailable/)
})
