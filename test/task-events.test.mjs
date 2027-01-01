import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TaskStore } from '../store.js'

async function readEventLog(store) {
  const text = await readFile(store.eventsFilePath, 'utf8').catch(error => { if (error?.code === 'ENOENT') return ''; throw error })
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
}
import { TASK_EVENT_TYPES, describeSessionApi } from '../session-api.js'
import { planArchiveCleanup } from '../archive-cleanup.js'

async function storeAt(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-task-events-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  return { dir, file, store }
}

function task(overrides = {}) {
  return {
    requesterId: 'session-requester',
    targetSessionId: 'session-worker',
    repoPath: 'D:\\repo',
    task: 'Make a change',
    acceptance: 'Check it',
    ...overrides,
  }
}

async function replayAll(store, options = {}) {
  const events = []
  let after = 0
  for (let guard = 0; guard < 100; guard++) {
    const page = await store.replayTaskEvents({ after, limit: 3, ...options })
    events.push(...page.events)
    after = page.nextCursor
    if (!page.hasMore) return { events, page }
  }
  throw new Error('replay did not finish')
}

test('lifecycle events cover created, queued, dispatched, progress, completed and notification consumption', async (t) => {
  const { store, file } = await storeAt(t)
  const { task: created } = await store.create(task())
  const first = await store.replayTaskEvents({ after: 0 })
  assert.deepEqual(first.events.map(event => event.type), ['task.created', 'task.queued'])
  assert.deepEqual(first.events.map(event => event.seq), [1, 2])
  assert.equal(first.events[0].taskId, created.id)
  assert.equal(first.events[1].taskId, created.id)
  assert.equal(first.events[0].data.targetSessionId, 'session-worker')
  assert.equal(first.version, 2)
  assert.equal(first.latestSeq, 2)

  await store.transition(created.id, ['queued'], { status: 'dispatching' })
  await store.transition(created.id, ['dispatching'], { status: 'dispatched', dispatchedAt: new Date().toISOString() })
  let replayed = await store.replayTaskEvents({ after: 2 })
  assert.deepEqual(replayed.events.map(event => event.type), ['task.dispatched'])
  assert.equal(replayed.events[0].data.status, 'dispatched')

  const progressEvent = {
    id: 'progress-1', at: new Date().toISOString(), type: 'review', title: '审查发现',
    text: 'found duplicate commit', sessionId: 'session-worker', changedFiles: ['src/a.js'], checks: ['node --test: pass'],
  }
  await store.transition(created.id, ['dispatched'], current => ({
    phase: 'review', events: [...(current.events || []), progressEvent],
  }))
  replayed = await store.replayTaskEvents({ after: 3 })
  assert.equal(replayed.events.at(-1).type, 'task.progress')
  assert.deepEqual(replayed.events.at(-1).data, {
    phase: 'review', summary: 'found duplicate commit', changedFiles: ['src/a.js'], checks: ['node --test: pass'], sessionId: 'session-worker',
  })

  await store.transition(created.id, ['dispatched'], {
    status: 'completed',
    completedAt: new Date().toISOString(),
    notificationStatus: 'pending',
    result: {
      summary: 'done',
      changedFiles: ['src/a.js'],
      openIssues: [],
      artifacts: [{ kind: 'diff', path: 'src/a.js' }],
      checks: [{ name: 'tests', status: 'passed' }],
    },
  })
  await store.transition(created.id, ['completed'], {
    notificationStatus: 'consumed', notificationConsumedAt: new Date().toISOString(),
    notificationTurn: 4, notificationMessageId: 'notice-1',
  })
  const all = await store.replayTaskEvents({ after: 0, limit: 500 })
  assert.deepEqual(all.events.map(event => event.type), [
    'task.created', 'task.queued', 'task.dispatched', 'task.progress', 'task.completed', 'task.notification-consumed',
  ])
  const completed = all.events.find(event => event.type === 'task.completed')
  assert.equal(completed.taskId, created.id)
  assert.equal(completed.data.summary, 'done')
  assert.equal(completed.data.artifactCount, 1)
  assert.equal(completed.data.checkCount, 1)
  const consumed = all.events.find(event => event.type === 'task.notification-consumed')
  assert.equal(consumed.data.notificationTurn, 4)
  assert.equal(consumed.data.notificationMessageId, 'notice-1')
  for (let i = 0; i < all.events.length; i++) {
    assert.equal(all.events[i].seq, i + 1)
    assert.equal(typeof all.events[i].at, 'string')
    assert.ok(all.events[i].data && typeof all.events[i].data === 'object')
  }
  assert.equal(JSON.parse(await readFile(file, 'utf8')).eventSequence, all.events.length)
})

test('failed, cancelled, delivery-unknown and recovered transitions are emitted and replayable by cursor', async (t) => {
  const { store } = await storeAt(t)
  const { task: failedTask } = await store.create(task({ task: 'fail me' }))
  await store.transition(failedTask.id, ['queued'], { status: 'dispatching' })
  await store.transition(failedTask.id, ['dispatching'], {
    status: 'failed', failureStage: 'resume', deliveryError: 'wake failed', autoRecoverable: false,
  })
  const { task: cancelledTask } = await store.create(task({ task: 'cancel me' }))
  await store.transition(cancelledTask.id, ['queued'], { status: 'cancelled', cancelledAt: new Date().toISOString() })
  const { task: unknownTask } = await store.create(task({ task: 'unknown me' }))
  await store.transition(unknownTask.id, ['queued'], { status: 'dispatching' })
  await store.transition(unknownTask.id, ['dispatching'], { status: 'delivery-unknown', deliveryError: 'lost' })
  await store.transition(unknownTask.id, ['delivery-unknown'], { status: 'queued', recoveredAt: new Date().toISOString() })
  const { task: abandonTask } = await store.create(task({ task: 'abandon me' }))
  await store.transition(abandonTask.id, ['queued'], { status: 'delivery-unknown', deliveryError: 'lost' })
  await store.transition(abandonTask.id, ['delivery-unknown'], {
    status: 'cancelled', cancelledAt: new Date().toISOString(), recoveryNote: 'abandoned manually',
  })

  const { events, page } = await replayAll(store)
  const typesFor = id => events.filter(event => event.taskId === id).map(event => event.type)
  assert.deepEqual(typesFor(failedTask.id), ['task.created', 'task.queued', 'task.failed'])
  assert.deepEqual(typesFor(cancelledTask.id), ['task.created', 'task.queued', 'task.cancelled'])
  assert.deepEqual(typesFor(unknownTask.id), ['task.created', 'task.queued', 'task.delivery-unknown', 'task.recovered', 'task.queued'])
  assert.deepEqual(typesFor(abandonTask.id), ['task.created', 'task.queued', 'task.delivery-unknown', 'task.recovered', 'task.cancelled'])
  const recovered = events.find(event => event.type === 'task.recovered' && event.taskId === unknownTask.id)
  assert.equal(recovered.data.action, 'retry')
  assert.equal(recovered.data.fromStatus, 'delivery-unknown')
  assert.equal(recovered.data.toStatus, 'queued')
  const abandoned = events.find(event => event.type === 'task.recovered' && event.taskId === abandonTask.id)
  assert.equal(abandoned.data.action, 'abandon')
  assert.equal(abandoned.data.note, 'abandoned manually')
  const failedEvent = events.find(event => event.type === 'task.failed')
  assert.equal(failedEvent.data.failureStage, 'resume')
  assert.equal(failedEvent.data.deliveryError, 'wake failed')
  assert.equal(page.hasMore, false)
  assert.equal(page.nextCursor, page.latestSeq)
  assert.equal(events.length, new Set(events.map(event => event.seq)).size)

  const filtered = await replayAll(store, { taskId: unknownTask.id })
  assert.ok(filtered.events.length > 0)
  assert.ok(filtered.events.every(event => event.taskId === unknownTask.id))
  assert.deepEqual(filtered.events.map(event => event.type), ['task.created', 'task.queued', 'task.delivery-unknown', 'task.recovered', 'task.queued'])
  assert.equal(filtered.page.hasMore, false)
  assert.equal(filtered.page.nextCursor, filtered.page.latestSeq)

  await assert.rejects(() => store.replayTaskEvents({ after: -1 }), /after/)
  await assert.rejects(() => store.replayTaskEvents({ limit: 0 }), /limit/)
  await assert.rejects(() => store.replayTaskEvents({ limit: 501 }), /limit/)
  await assert.rejects(() => store.replayTaskEvents({ unknown: true }), /unknown task event replay option/)
  await assert.rejects(() => store.replayTaskEvents({ taskId: '  ' }), /taskId/)
})

test('legacy state without an event log initializes safely and the sequence persists across reopening', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-task-events-legacy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'tasks.json')
  const first = new TaskStore(file)
  await first.init()
  const { task: legacyTask } = await first.create(task())
  const state = JSON.parse(await readFile(file, 'utf8'))
  delete state.taskEvents
  delete state.eventSequence
  await writeFile(file, JSON.stringify(state), 'utf8')

  const reopened = new TaskStore(file)
  await reopened.init()
  assert.equal(await reopened.latestTaskEventSeq(), 0)
  assert.deepEqual((await reopened.replayTaskEvents()).events, [])
  const { task: nextTask } = await reopened.create(task({ task: 'next' }))
  const replay = await reopened.replayTaskEvents({ after: 0 })
  assert.deepEqual(replay.events.map(event => event.seq), [1, 2])
  assert.equal(replay.events[0].taskId, nextTask.id)
  assert.equal(legacyTask.id.startsWith('collab-'), true)

  const third = new TaskStore(file)
  await third.init()
  assert.equal(await third.latestTaskEventSeq(), 2)
  const continued = await third.replayTaskEvents({ after: 2 })
  assert.deepEqual(continued.events, [])
  assert.equal(continued.nextCursor, 2)
  await third.create(task({ task: 'third' }))
  const afterThird = await third.replayTaskEvents({ after: 2 })
  assert.deepEqual(afterThird.events.map(event => event.seq), [3, 4])
  assert.ok(afterThird.events.every(event => event.taskId.startsWith('collab-')))

  const broken = JSON.parse(await readFile(file, 'utf8'))
  broken.taskEvents = [{ seq: 2, taskId: 'x', type: 't', at: new Date().toISOString(), data: {} }, { seq: 1, taskId: 'x', type: 't', at: new Date().toISOString(), data: {} }]
  await writeFile(file, JSON.stringify(broken), 'utf8')
  await assert.rejects(() => new TaskStore(file).init(), /task event log contains an invalid event/)
})

test('startup recovery appends exactly one task.delivery-unknown event per interrupted task and stays idempotent', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-task-events-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const { task: dispatching } = await store.create(task({ task: 'in dispatching' }))
  const { task: dispatched } = await store.create(task({ task: 'in dispatched' }))
  const { task: queued } = await store.create(task({ task: 'still queued' }))
  await store.transition(dispatching.id, ['queued'], { status: 'dispatching' })
  await store.transition(dispatched.id, ['queued'], { status: 'dispatching' })
  await store.transition(dispatched.id, ['dispatching'], { status: 'dispatched', dispatchedAt: new Date().toISOString() })
  const before = await store.replayTaskEvents({ after: 0, limit: 500 })
  const latestBefore = before.latestSeq

  const reopened = new TaskStore(file)
  await reopened.init()
  const added = await reopened.replayTaskEvents({ after: latestBefore, limit: 500 })
  assert.deepEqual(added.events.map(event => event.type), ['task.delivery-unknown', 'task.delivery-unknown'])
  assert.deepEqual(added.events.map(event => event.taskId), [dispatching.id, dispatched.id])
  assert.deepEqual(added.events.map(event => event.seq), [latestBefore + 1, latestBefore + 2])
  assert.deepEqual(added.events.map(event => event.data.fromStatus), ['dispatching', 'dispatched'])
  for (const event of added.events) {
    assert.equal(event.data.status, 'delivery-unknown')
    assert.equal(event.data.reason, 'startup-recovery')
    assert.match(event.data.deliveryError, /DSH restarted/)
  }
  const recoveredTasks = await reopened.list()
  assert.equal(recoveredTasks.find(row => row.id === dispatching.id).status, 'delivery-unknown')
  assert.equal(recoveredTasks.find(row => row.id === dispatched.id).status, 'delivery-unknown')
  assert.equal(recoveredTasks.find(row => row.id === queued.id).status, 'queued')
  assert.equal(await reopened.latestTaskEventSeq(), latestBefore + 2)
  const all = await reopened.replayTaskEvents({ after: 0, limit: 500 })
  assert.deepEqual(all.events.map(event => event.seq), Array.from({ length: all.events.length }, (_, index) => index + 1))
  const fromCursor = await reopened.replayTaskEvents({ after: latestBefore + 1, limit: 500 })
  assert.equal(fromCursor.events.length, 1)
  assert.equal(fromCursor.events[0].taskId, dispatched.id)
  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.eventSequence, latestBefore + 2)
  assert.equal((await readEventLog(reopened)).filter(event => event.type === 'task.delivery-unknown' && event.data?.reason === 'startup-recovery').length, 2)
  assert.equal(persisted.tasks.find(row => row.id === dispatched.id).status, 'delivery-unknown')

  const reopenedAgain = new TaskStore(file)
  await reopenedAgain.init()
  assert.equal(await reopenedAgain.latestTaskEventSeq(), latestBefore + 2)
  assert.deepEqual((await reopenedAgain.replayTaskEvents({ after: latestBefore + 2 })).events, [])

  const legacyFile = path.join(dir, 'legacy-tasks.json')
  const legacy = new TaskStore(legacyFile)
  await legacy.init()
  const { task: legacyTask } = await legacy.create(task({ task: 'legacy dispatched' }))
  const legacyRaw = JSON.parse(await readFile(legacyFile, 'utf8'))
  legacyRaw.tasks[0].status = 'dispatched'
  delete legacyRaw.taskEvents
  delete legacyRaw.eventSequence
  await writeFile(legacyFile, JSON.stringify(legacyRaw), 'utf8')
  const legacyRecovered = new TaskStore(legacyFile)
  await legacyRecovered.init()
  const legacyEvents = await legacyRecovered.replayTaskEvents({ after: 0 })
  assert.deepEqual(legacyEvents.events.map(event => event.type), ['task.delivery-unknown'])
  assert.equal(legacyEvents.events[0].taskId, legacyTask.id)
  assert.equal(legacyEvents.events[0].seq, 1)
  assert.equal(legacyEvents.events[0].data.fromStatus, 'dispatched')
  assert.equal((await legacyRecovered.list())[0].status, 'delivery-unknown')
  const legacyAgain = new TaskStore(legacyFile)
  await legacyAgain.init()
  assert.equal(await legacyAgain.latestTaskEventSeq(), 1)
})

test('public adapter contract is versioned and lists lifecycle event types', () => {
  const described = describeSessionApi()
  assert.equal(described.version, 2)
  assert.equal(described.name, 'session-collab-adapter')
  for (const type of [
    'task.created', 'task.queued', 'task.dispatched', 'task.progress', 'task.completed',
    'task.failed', 'task.cancelled', 'task.recovered', 'task.delivery-unknown', 'task.stop-requested', 'task.stopped', 'task.notification-consumed',
  ]) assert.ok(TASK_EVENT_TYPES.includes(type), `missing ${type}`)
  assert.ok(described.taskEvents.eventTypes.includes('task.created'))
  assert.equal(described.taskEvents.version, 2)
  assert.ok(described.roleSessions.snapshotFields.includes('systemPrompt'))
  assert.equal(described.roleSessions.configPolicy.id, 'versioned-reuse-structural-rollover')
  assert.deepEqual(described.finish.checks.statuses, ['passed', 'failed', 'skipped', 'unknown'])
})

test('archive cleanup keeps the event log append-only and replay reports deletedTaskIds per window', async (t) => {
  const { store } = await storeAt(t)
  const created = []
  for (const name of ['a', 'b', 'c']) created.push((await store.create(task({ requestId: `events-${name}`, task: `payload-${name}` }))).task)
  for (const row of created.slice(0, 2)) {
    await store.update(row.id, { status: 'completed', notificationStatus: 'consumed', result: { summary: `summary-${row.id}` } })
  }
  const before = await store.replayTaskEvents({ limit: 500 })
  const seqBefore = before.latestSeq
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: Date.now() })
  assert.equal(plan.expectedCount, 2)
  const receipt = await store.cleanupArchiveTasks(plan)
  assert.equal(receipt.removed, 2)
  const removedIds = new Set(receipt.removedTaskIds)

  // 分页 replay：每页的 deletedTaskIds 只来自该页窗口内的事件，且只含当前 tasks 不存在的任务。
  const seenDeleted = new Set()
  const allEvents = []
  let after = 0
  let pages = 0
  for (;;) {
    const page = await store.replayTaskEvents({ after, limit: 3 })
    pages += 1
    const windowTaskIds = new Set(page.events.map(event => event.taskId))
    for (const id of page.deletedTaskIds || []) {
      assert.ok(windowTaskIds.has(id), 'deletedTaskIds must come from this window')
      assert.ok(removedIds.has(id), 'only removed tasks are reported deleted')
      seenDeleted.add(id)
    }
    for (const event of page.events) {
      if (removedIds.has(event.taskId)) assert.ok((page.deletedTaskIds || []).includes(event.taskId))
      if (event.taskId === created[2].id) assert.equal((page.deletedTaskIds || []).includes(event.taskId), false)
    }
    assert.equal(page.latestSeq, seqBefore)
    assert.equal(page.version, before.version)
    allEvents.push(...page.events)
    after = page.nextCursor
    if (!page.hasMore) break
  }
  assert.ok(pages > 1)
  assert.deepEqual([...seenDeleted].sort(), [...removedIds].sort())
  assert.deepEqual(allEvents, before.events)
  assert.deepEqual(allEvents.map(event => event.seq), Array.from({ length: allEvents.length }, (_, index) => index + 1))
  assert.equal(after, seqBefore)
  // 旧事件 data 原样保留：task.completed 仍带原 summary。
  const completedEvent = allEvents.find(event => event.taskId === created[0].id && event.type === 'task.completed')
  assert.equal(completedEvent.data.summary, `summary-${created[0].id}`)

  // 恢复一个任务后，只有另一个仍在 deletedTaskIds 中；事件与 seq 不变。
  const restored = await store.restoreArchiveTasks({ taskId: created[0].id })
  assert.deepEqual(restored.restoredTaskIds, [created[0].id])
  const pageAfterRestore = await store.replayTaskEvents({ limit: 500 })
  assert.deepEqual(pageAfterRestore.deletedTaskIds, [created[1].id])
  assert.deepEqual(pageAfterRestore.events, before.events)
  assert.equal(pageAfterRestore.latestSeq, seqBefore)
  // taskId 过滤时只报告该窗口内、且已不存在的那个任务。
  const filteredRestored = await store.replayTaskEvents({ taskId: created[0].id, limit: 500 })
  assert.equal(filteredRestored.deletedTaskIds, undefined)
  const filteredDeleted = await store.replayTaskEvents({ taskId: created[1].id, limit: 500 })
  assert.deepEqual(filteredDeleted.deletedTaskIds, [created[1].id])
})

test('public adapter contract documents replay deletedTaskIds window semantics', () => {
  const described = describeSessionApi().taskEvents
  assert.ok(described.replayReturns.includes('deletedTaskIds?'))
  for (const token of ['deletedTaskIds', 'window', 'restoredTaskIds', 'skipped']) assert.ok(described.deletedTaskIdsSemantics.includes(token), token)
  assert.ok(described.cursorSemantics.includes('nextCursor'))
})

// 1.8.3：增量修订号绝不进入 taskEvents / eventSequence，也不改写 replayTaskEvents 的对外形状。
test('1.8.3 pure field updates advance mutationRevision without appending task events', async (t) => {
  const { store, file } = await storeAt(t)
  const { task: created } = await store.create(task())
  const before = await store.replayTaskEvents({ after: 0, limit: 500 })
  const seqBefore = await store.latestTaskEventSeq()
  const snapshotBefore = await store.snapshotRead()
  assert.equal(snapshotBefore.tasks[0].lastEventSeq, seqBefore)

  for (const patch of [
    { review: { preset: 'dsh-stack', workspace: 'D:\\repo' } },
    { readOnlyReferenceRoots: ['D:\\repo'] },
    { repositoryKey: 'repo-key' },
    { autoRecoverable: true },
    { notificationStatus: 'pending' },
    { notificationStatus: 'sent' },
  ]) {
    await store.update(created.id, patch)
  }
  const after = await store.replayTaskEvents({ after: 0, limit: 500 })
  assert.deepEqual(after, before)
  assert.equal(await store.latestTaskEventSeq(), seqBefore)
  const snapshotAfter = await store.snapshotRead()
  assert.equal(snapshotAfter.mutationRevision, snapshotBefore.mutationRevision + 6)
  assert.equal(snapshotAfter.latestSeq, seqBefore)
  assert.equal(snapshotAfter.tasks[0].lastEventSeq, seqBefore)
  assert.equal(snapshotAfter.tasks[0].lastMutationRevision, snapshotAfter.mutationRevision)

  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.eventSequence, seqBefore)
  assert.deepEqual(await readEventLog(store), before.events)
  assert.equal(persisted.mutationRevision, snapshotAfter.mutationRevision)
  assert.equal(persisted.tasks[0].lastMutationRevision, snapshotAfter.mutationRevision)
  assert.equal(Object.hasOwn(persisted.tasks[0], 'lastEventSeq'), false)
})

test('1.8.3 task event log stays strictly monotonic and replay keeps its public shape across generation resets', async (t) => {
  const { store } = await storeAt(t)
  const first = (await store.create(task({ requestId: 'mono-a' }))).task
  const second = (await store.create(task({ requestId: 'mono-b' }))).task
  await store.update(first.id, { status: 'dispatched' })
  const genBefore = (await store.snapshotRead()).snapshotGeneration
  await store.remove(second.id)
  const genAfter = (await store.snapshotRead()).snapshotGeneration
  assert.equal(genAfter, genBefore + 1, 'remove resets snapshot generation')
  const replay = await store.replayTaskEvents({ after: 0, limit: 500 })
  assert.deepEqual(Object.keys(replay).sort(), ['after', 'deletedTaskIds', 'events', 'hasMore', 'latestSeq', 'nextCursor', 'version'].sort())
  assert.deepEqual(replay.deletedTaskIds, [second.id])
  assert.equal(replay.version, 2)
  assert.deepEqual(replay.events.map(event => event.seq), Array.from({ length: replay.events.length }, (_, index) => index + 1))
  assert.equal(replay.latestSeq, replay.events.at(-1).seq)
  assert.equal(replay.events.some(event => event.type.includes('revision') || event.type.includes('generation')), false)
  const next = await store.replayTaskEvents({ after: replay.latestSeq, limit: 500 })
  assert.deepEqual(next.events, [])
  assert.equal(next.latestSeq, replay.latestSeq)
})
