import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TaskStore, defaultStateFile, dshHome } from '../store.js'

async function withTemp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-session-collab-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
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

test('default state follows DSH_HOME and falls back to the user .dsh directory', () => {
  assert.equal(dshHome({ DSH_HOME: 'E:\\dsh-data' }, 'C:\\home'), path.resolve('E:\\dsh-data'))
  assert.equal(defaultStateFile({ USERPROFILE: 'C:\\home' }, 'C:\\other'), path.join('C:\\home', '.dsh', 'session-collab', 'tasks.json'))
})

test('task writes survive reopening and duplicate request ids are idempotent', async (t) => {
  const file = path.join(await withTemp(t), 'state', 'tasks.json')
  const firstStore = new TaskStore(file)
  await firstStore.init()
  const first = await firstStore.create(task({ requestId: 'request-1' }))
  const duplicate = await firstStore.create(task({ requestId: 'request-1' }))
  assert.equal(first.duplicate, false)
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.task.id, first.task.id)
  assert.equal((await firstStore.list()).length, 1)

  const reopened = new TaskStore(file)
  const loaded = await reopened.init()
  assert.equal(loaded.tasks[0].id, first.task.id)
  assert.equal(loaded.tasks[0].status, 'queued')
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1)
})

test('same request id rejects changed task payload without changing the saved task', async t => {
  const store = new TaskStore(path.join(await withTemp(t), 'tasks.json'))
  await store.init()
  const saved = await store.create(task({ requestId: 'payload-key' }))
  for (const patch of [{ task: 'different' }, { acceptance: 'different' }, { targetSessionId: 'session-other' }, { repoPath: 'D:\\other' }]) {
    await assert.rejects(() => store.create(task({ requestId: 'payload-key', ...patch })), /requestId.*different/)
  }
  assert.deepEqual(await store.list(), [saved.task])
})

test('concurrent task creation does not lose updates', async (t) => {
  const store = new TaskStore(path.join(await withTemp(t), 'tasks.json'))
  await store.init()
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.create(task({ task: `task-${index}` }))))
  const tasks = await store.list()
  assert.equal(tasks.length, 20)
})

test('restart marks possibly delivered tasks unknown and preserves queued work', async (t) => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const active = (await store.create(task({
    deliveryMessageId: 'original-delivery-message',
    restartContinuationAttempts: 2,
    restartContinuationAt: '2026-12-29T01:00:00.000Z',
  }))).task
  const queued = (await store.create(task({ task: 'queued task' }))).task
  await store.update(active.id, { status: 'dispatched' })

  const recovered = new TaskStore(file)
  const state = await recovered.init()
  const recoveredTask = state.tasks.find((row) => row.id === active.id)
  assert.equal(recoveredTask.status, 'delivery-unknown')
  assert.equal(recoveredTask.deliveryMessageId, 'original-delivery-message')
  assert.equal(recoveredTask.restartContinuationAttempts, 2)
  assert.equal(recoveredTask.restartContinuationAt, '2026-12-29T01:00:00.000Z')
  const lifecycle = (await recovered.replayTaskEvents({ taskId: active.id })).events.at(-1)
  assert.deepEqual(await recovered.latestTaskEvent(active.id), lifecycle)
  assert.equal(lifecycle.type, 'task.delivery-unknown')
  assert.equal(lifecycle.data.fromStatus, 'dispatched')
  assert.equal(lifecycle.data.reason, 'startup-recovery')
  assert.equal(state.tasks.find((row) => row.id === queued.id).status, 'queued')
})

test('claim and cancel racing for one queue entry have a single winner', async (t) => {
  const store = new TaskStore(path.join(await withTemp(t), 'tasks.json'))
  await store.init()
  const { task: row } = await store.create(task())
  const results = await Promise.all(['dispatching', 'cancelled'].map(status => store.transition(row.id, ['queued'], { status })))
  assert.equal(results.filter(item => item.changed).length, 1)
  assert.equal((await store.list())[0].status, results.find(item => item.changed).task.status)
})

test('a crash after starting a notification must not automatically replay it', async (t) => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const completed = (await store.create(task())).task
  const failed = (await store.create(task({ task: 'failed notification' }))).task
  await store.update(completed.id, { status: 'completed', notificationStatus: 'sending', result: { summary: 'saved' } })
  await store.update(failed.id, { status: 'failed', notificationStatus: 'sending' })
  const recovered = new TaskStore(file)
  const state = await recovered.init()
  for (const row of [state.tasks.find(item => item.id === completed.id), state.tasks.find(item => item.id === failed.id)]) {
    assert.equal(row.notificationStatus, 'unknown')
    assert.match(row.notificationError, /restarted before notification delivery was confirmed/)
    assert.ok((await recovered.replayTaskEvents({ taskId: row.id })).events.some(event => event.type === 'task.notification-recovered'
      && event.data.fromNotificationStatus === 'sending' && event.data.toNotificationStatus === 'unknown'))
  }
  assert.equal(state.tasks.find(item => item.id === completed.id).result.summary, 'saved')
})

test('invalid persisted state fails closed', async (t) => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  await writeFile(file, '{broken', 'utf8')
  await assert.rejects(() => new TaskStore(file).init(), SyntaxError)
})

test('write access scopes persist canonically and participate in request idempotency', async t => {
  const store = new TaskStore(path.join(await withTemp(t), 'tasks.json'))
  await store.init()
  const created = await store.create(task({
    requestId: 'scoped-request', accessMode: 'write', writeScopes: ['src/z.js', 'src/a.js', 'src/a.js'],
  }))
  assert.equal(created.duplicate, false)
  assert.equal(created.task.accessMode, 'write')
  assert.deepEqual(created.task.writeScopes, ['src/a.js', 'src/z.js'])
  assert.equal(typeof created.task.requestFingerprint, 'string')

  const duplicate = await store.create(task({
    requestId: 'scoped-request', accessMode: 'write', writeScopes: ['src/a.js', 'src/z.js'],
  }))
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.task.id, created.task.id)
  for (const access of [
    { accessMode: 'read', writeScopes: [] },
    { accessMode: 'write', writeScopes: ['src/other.js'] },
  ]) {
    await assert.rejects(() => store.create(task({ requestId: 'scoped-request', ...access })), /requestId.*different/)
  }
  assert.equal((await store.list()).length, 1)
})

test('legacy read request duplicates remain compatible without backfilling old records', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const originalStore = new TaskStore(file)
  await originalStore.init()
  const original = await originalStore.create(task({ requestId: 'legacy-read' }))
  const legacyState = JSON.parse(await readFile(file, 'utf8'))
  delete legacyState.tasks[0].accessMode
  delete legacyState.tasks[0].writeScopes
  delete legacyState.tasks[0].requestFingerprint
  await writeFile(file, JSON.stringify(legacyState), 'utf8')

  const reopened = new TaskStore(file)
  await reopened.init()
  const duplicate = await reopened.create(task({ requestId: 'legacy-read', accessMode: 'read', writeScopes: [] }))
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.task.id, original.task.id)
  const saved = (await reopened.list())[0]
  assert.equal(Object.hasOwn(saved, 'accessMode'), false)
  assert.equal(Object.hasOwn(saved, 'writeScopes'), false)
  assert.equal(Object.hasOwn(saved, 'requestFingerprint'), false)
})

test('TaskStore rejects missing or malformed access scopes before writing', async t => {
  const store = new TaskStore(path.join(await withTemp(t), 'tasks.json'))
  await store.init()
  const invalid = [
    { accessMode: 'read', writeScopes: ['src/file.js'] },
    { accessMode: 'write', writeScopes: [] },
    { accessMode: 'write' },
    { accessMode: 'other', writeScopes: [] },
    { accessMode: 'write', writeScopes: ['../outside'] },
    { accessMode: 'write', writeScopes: ['E:\\outside'] },
  ]
  for (const value of invalid) await assert.rejects(() => store.create(task(value)), /accessMode|write access|writeScopes/)
  assert.equal((await store.list()).length, 0)
})
