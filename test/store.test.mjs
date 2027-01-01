import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TaskStore, defaultStateFile, dshHome } from '../store.js'
import { publicTaskSnapshot } from '../session-api.js'
import {
  BACKUP_FIELDS, TRASH_MAX_BYTES, TRASH_MAX_ITEMS_PER_BATCH, buildBackupNdjson, emptyTrash,
  classifyStaleFailure, normalizeCleanupScope, planArchiveCleanup, previewArchiveCleanup, pruneExpiredTrash, publicTrashView,
  validateTrash,
} from '../archive-cleanup.js'

async function readEventLog(store) {
  const text = await readFile(store.eventsFilePath, 'utf8').catch(error => { if (error?.code === 'ENOENT') return ''; throw error })
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
}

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

const NOW = Date.parse('2026-12-30T12:00:00.000Z')
const OLD = '2026-10-01T00:00:00.000Z'

function pureTask(overrides = {}) {
  const id = overrides.id || `collab-${overrides.tag || 'x'}-0000`
  const base = {
    id, requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: 'D:\\repo',
    task: 'SECRET-TASK-BODY', acceptance: 'SECRET-ACCEPTANCE', status: 'completed',
    notificationStatus: 'consumed', createdAt: OLD, updatedAt: OLD,
  }
  const { tag, ...rest } = overrides
  return { ...base, ...rest }
}

test('archive cleanup pure rules: whitelist, protections, scope and sanitized backup', () => {
  const pins = [JSON.stringify(['session-requester', 'session-pinned'])]
  const roleSessionIds = ['session-role']
  const rows = [
    pureTask({ id: 'collab-ok-completed', status: 'completed', notificationStatus: 'consumed' }),
    pureTask({ id: 'collab-ok-completed-none', status: 'completed', notificationStatus: 'none' }),
    pureTask({ id: 'collab-ok-cancelled-none', status: 'cancelled', notificationStatus: 'none' }),
    pureTask({ id: 'collab-ok-stopped-none', status: 'stopped', notificationStatus: 'none' }),
    pureTask({ id: 'collab-ok-failed', status: 'failed', notificationStatus: 'consumed', updatedAt: '2026-12-29T00:00:00.000Z' }),
    pureTask({ id: 'collab-no-failed-none', status: 'failed', notificationStatus: 'none' }),
    ...['pending', 'sending', 'sent', 'unknown', 'failed'].map(notice => pureTask({ id: `collab-no-${notice}`, notificationStatus: notice })),
    pureTask({ id: 'collab-no-missing', notificationStatus: undefined }),
    pureTask({ id: 'collab-no-weird', notificationStatus: 'weird' }),
    pureTask({ id: 'collab-no-unknown-status', status: 'delivery-unknown' }),
    pureTask({ id: 'collab-no-queued', status: 'queued', notificationStatus: 'none' }),
    pureTask({ id: 'collab-no-dispatching', status: 'dispatching', notificationStatus: 'none' }),
    pureTask({ id: 'collab-no-dispatched', status: 'dispatched', notificationStatus: 'none' }),
    pureTask({ id: 'collab-no-stop', status: 'dispatched', notificationStatus: 'none', stopRequestedAt: '2026-12-29T00:00:00.000Z' }),
    pureTask({ id: 'collab-no-pinned', targetSessionId: 'session-pinned' }),
    pureTask({ id: 'collab-no-jingwei', roleTag: 'jingwei:architect' }),
    pureTask({ id: 'collab-no-role', targetSessionId: 'session-role' }),
  ]
  const preview = previewArchiveCleanup(rows, { scope: { kind: 'all' }, now: NOW, pins, roleSessionIds })
  assert.deepEqual(preview.candidateIds, [
    'collab-ok-completed', 'collab-ok-completed-none', 'collab-ok-cancelled-none', 'collab-ok-stopped-none', 'collab-ok-failed',
  ])
  assert.equal(preview.expectedCount, 5)
  assert.equal(preview.candidateCount, 5)
  assert.deepEqual(preview.previewIds, ['ok-compl', 'ok-compl', 'ok-cance', 'ok-stopp', 'ok-faile'])
  assert.deepEqual(preview.statusDistribution, { completed: 2, cancelled: 1, stopped: 1, failed: 1 })
  assert.deepEqual(preview.dateDistribution, { '2026-10-01': 4, '2026-12-29': 1 })
  assert.equal(preview.retainedActiveCount, 5)
  assert.equal(preview.protectedCount, 3)
  assert.equal(preview.skipped['notification:none'], 1)
  assert.equal(preview.skipped['notification:pending'], 1)
  assert.equal(preview.skipped['notification:sending'], 1)
  assert.equal(preview.skipped['notification:missing'], 1)
  assert.equal(preview.skipped['notification:weird'], 1)
  assert.equal(preview.skipped['delivery-unknown'], 1)
  assert.equal(preview.skipped.active, 4)
  assert.equal(preview.skipped.pinned, 1)
  assert.equal(preview.skipped.jingwei, 1)
  assert.equal(preview.skipped['role-session'], 1)

  const recent = previewArchiveCleanup(rows, { scope: { kind: 'older-than', days: 30 }, now: NOW, pins, roleSessionIds })
  assert.deepEqual(recent.candidateIds, ['collab-ok-completed', 'collab-ok-completed-none', 'collab-ok-cancelled-none', 'collab-ok-stopped-none'])
  assert.equal(recent.skipped['too-recent'], 1)
  const failedOnly = previewArchiveCleanup(rows, { scope: { kind: 'statuses', statuses: ['failed'] }, now: NOW, pins, roleSessionIds })
  assert.deepEqual(failedOnly.candidateIds, ['collab-ok-failed'])
  const unknownScope = previewArchiveCleanup(rows, { scope: { kind: 'statuses', statuses: ['delivery-unknown'] }, now: NOW })
  assert.equal(unknownScope.candidateCount, 0)

  for (const bad of [null, {}, { kind: 'all', extra: 1 }, { kind: 'older-than', days: 0 }, { kind: 'older-than', days: 1.5 }, { kind: 'older-than', days: 30, x: 1 },
    { kind: 'statuses', statuses: [] }, { kind: 'statuses', statuses: ['queued'] }, { kind: 'statuses', statuses: ['failed', 'failed'] }, { kind: 'statuses' }]) {
    assert.throws(() => normalizeCleanupScope(bad), /scope|cleanup/i, JSON.stringify(bad))
  }
  assert.deepEqual(normalizeCleanupScope({ kind: 'older-than', days: 7 }), { kind: 'older-than', days: 7 })
  assert.deepEqual(normalizeCleanupScope({ kind: 'statuses', statuses: ['failed', 'completed'] }), { kind: 'statuses', statuses: ['failed', 'completed'] })

  const secret = pureTask({
    id: 'collab-secret', sequence: 1, result: { summary: 'SECRET-RESULT', checks: [{ command: 'SECRET-CMD', output: 'SECRET-OUTPUT' }] },
    events: [{ type: 'review', text: 'SECRET-EVENT' }], notificationError: 'SECRET-NOTICE', review: { prompt: 'SECRET-PROMPT' },
    requestFingerprint: 'SECRET-FP',
  })
  const text = buildBackupNdjson([secret], { batchId: 'cleanup-1', deletedAt: '2026-12-30T12:00:00.000Z', pins })
  for (const token of ['SECRET-TASK-BODY', 'SECRET-ACCEPTANCE', 'SECRET-RESULT', 'SECRET-CMD', 'SECRET-OUTPUT', 'SECRET-EVENT', 'SECRET-NOTICE', 'SECRET-PROMPT', 'SECRET-FP']) {
    assert.equal(text.includes(token), false, token)
  }
  const row = JSON.parse(text.trim())
  for (const key of Object.keys(row)) assert.ok(BACKUP_FIELDS.includes(key), key)
  assert.equal(row.id, 'collab-secret')
  assert.equal(row.isPinned, false)
  assert.equal(row.relationshipKey, JSON.stringify(['session-requester', 'session-worker']))
  assert.equal(row.deletedAt, '2026-12-30T12:00:00.000Z')
  assert.equal(row.batchId, 'cleanup-1')

  const trash = emptyTrash()
  const batch = {
    batchId: 'cleanup-1', taskIds: ['collab-secret'], scope: { kind: 'all' }, backupPath: 'x.ndjson',
    deletedAt: '2026-12-30T12:00:00.000Z', retainedUntil: '2027-01-06T12:00:00.000Z',
    items: [{ taskId: 'collab-secret', expectedUpdatedAt: OLD, expectedStatus: 'completed', expectedNotificationStatus: 'consumed', expectedStopRequestedAt: null, snapshot: secret }],
  }
  trash.batches.push(batch)
  assert.equal(validateTrash(trash), trash)
  assert.throws(() => validateTrash({ version: 2, batches: [] }), TypeError)
  assert.throws(() => validateTrash({ version: 1, batches: [batch, batch] }), /duplicate/)
  assert.throws(() => validateTrash({ version: 1, batches: [{ ...batch, items: [], taskIds: ['collab-secret'] }] }), /item count|taskIds/)
  assert.throws(() => validateTrash({ version: 1, batches: [{ ...batch, items: [{ ...batch.items[0], snapshot: { id: 'other' } }] }] }), /snapshot/)
  for (const badSequence of [undefined, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    const snapshot = { ...secret, sequence: badSequence }
    assert.throws(() => validateTrash({ version: 1, batches: [{ ...batch, items: [{ ...batch.items[0], snapshot }] }] }), /sequence/, String(badSequence))
  }
  const tooMany = { ...batch, items: Array.from({ length: TRASH_MAX_ITEMS_PER_BATCH + 1 }, () => batch.items[0]), taskIds: Array.from({ length: TRASH_MAX_ITEMS_PER_BATCH + 1 }, () => 'collab-secret') }
  assert.throws(() => validateTrash({ version: 1, batches: [tooMany] }), /exceeds/)
  const huge = { ...batch, items: [{ ...batch.items[0], snapshot: { ...secret, task: 'x'.repeat(TRASH_MAX_BYTES) } }] }
  assert.throws(() => validateTrash({ version: 1, batches: [huge] }), RangeError)
  assert.deepEqual(pruneExpiredTrash(trash, Date.parse('2027-01-06T12:00:00.000Z')).purged.map(row => row.batchId), ['cleanup-1'])
  assert.equal(pruneExpiredTrash(trash, NOW).trash.batches.length, 1)
  const view = publicTrashView(trash, NOW)
  assert.equal(view.total, 1)
  assert.equal(view.expiredCount, 0)
  assert.equal(view.batches[0].items[0].taskId, 'collab-secret')
  assert.equal(JSON.stringify(view).includes('SECRET-'), false)
  assert.equal(publicTrashView(trash, Date.parse('2027-01-07T00:00:00.000Z')).expiredCount, 1)
})

async function seedTerminal(store, overrides = {}, patch = {}) {
  const { id, status = 'completed', notificationStatus = 'consumed', targetSessionId, ...rest } = overrides
  const created = (await store.create(task({
    requestId: `req-${overrides.id || Math.random()}`, ...(id ? { id } : {}),
    ...(targetSessionId ? { targetSessionId } : {}), ...rest,
  }))).task
  await store.update(created.id, {
    status, notificationStatus,
    result: { summary: 'SECRET-RESULT', changedFiles: ['SECRET-FILE'], checks: [{ name: 'check', status: 'passed', command: 'SECRET-CMD', output: 'SECRET-OUTPUT' }] },
    events: [{ id: 'evt-1', at: OLD, type: 'review', title: 'SECRET-EVENT', text: 'SECRET-EVENT' }],
    ...patch,
  })
  return (await store.list()).find(row => row.id === created.id)
}

test('1.11.0 archive cleanup soft-deletes task rows, keeps taskEvents and seq continuous', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const a = await seedTerminal(store, { id: 'collab-clean-a', requestId: 'clean-a' })
  const b = await seedTerminal(store, { id: 'collab-clean-b', requestId: 'clean-b', status: 'cancelled', notificationStatus: 'none' })
  const c = (await store.create(task({ requestId: 'clean-c', task: 'active task' }))).task
  await store.update(c.id, { status: 'dispatched' })
  const d = await seedTerminal(store, { id: 'collab-clean-d', requestId: 'clean-d', status: 'failed' })
  const before = await store.replayTaskEvents({ limit: 500 })
  const beforeState = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(before.deletedTaskIds, undefined)

  const { preview, plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  assert.deepEqual([...preview.candidateIds].sort(), ['collab-clean-a', 'collab-clean-b', 'collab-clean-d'])
  assert.equal(preview.retainedActiveCount, 1)
  const receipt = await store.cleanupArchiveTasks(plan)
  assert.equal(receipt.removed, 3)
  assert.equal(receipt.retained, 1)
  assert.match(receipt.batchId, /^cleanup-/)
  assert.equal(receipt.retainedUntil, new Date(NOW + 7 * 24 * 60 * 60 * 1000).toISOString())
  assert.deepEqual([...receipt.removedTaskIds].sort(), ['collab-clean-a', 'collab-clean-b', 'collab-clean-d'])

  const afterState = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(afterState.tasks.length, 4)
  const tomb = id => afterState.tasks.find(row => row.id === id)
  for (const id of ['collab-clean-a', 'collab-clean-b', 'collab-clean-d']) {
    assert.equal(tomb(id).deletedBy, 'archive-cleanup')
    assert.equal(tomb(id).deletedBatchId, receipt.batchId)
    assert.equal(tomb(id).deletedAt, new Date(NOW).toISOString())
  }
  assert.equal(tomb(c.id).deletedAt, undefined)
  assert.deepEqual((await store.list()).map(row => row.id), [c.id])
  assert.deepEqual(afterState.taskEvents, beforeState.taskEvents)
  assert.equal(afterState.eventSequence, beforeState.eventSequence)
  assert.equal(afterState.sequence, beforeState.sequence)
  const after = await store.replayTaskEvents({ limit: 500 })
  assert.deepEqual(after.events, before.events)
  assert.equal(after.latestSeq, before.latestSeq)
  assert.deepEqual(after.events.map(event => event.seq), Array.from({ length: after.events.length }, (_, index) => index + 1))
  assert.deepEqual([...after.deletedTaskIds].sort(), ['collab-clean-a', 'collab-clean-b', 'collab-clean-d'])
  assert.equal(after.hasMore, false)
  assert.equal(after.nextCursor, before.latestSeq)
  // deletedTaskIds 按本次返回窗口计算：只含窗口事件涉及、当前 tasks 不存在的 taskId。
  const firstWindow = await store.replayTaskEvents({ limit: 2 })
  assert.equal(firstWindow.hasMore, true)
  assert.equal(firstWindow.events.length, 2)
  const windowIds = new Set(firstWindow.events.map(event => event.taskId))
  for (const id of firstWindow.deletedTaskIds || []) assert.ok(windowIds.has(id))
  for (const event of firstWindow.events) {
    if (!['collab-clean-a', 'collab-clean-b', 'collab-clean-d'].includes(event.taskId)) assert.equal((firstWindow.deletedTaskIds || []).includes(event.taskId), false)
  }
  const taskFiltered = await store.replayTaskEvents({ taskId: c.id })
  assert.equal(taskFiltered.deletedTaskIds, undefined)

  const backup = await readFile(receipt.backupPath, 'utf8')
  const rows = backup.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(row => row.id).sort(), ['collab-clean-a', 'collab-clean-b', 'collab-clean-d'])
  for (const row of rows) {
    for (const key of Object.keys(row)) assert.ok(BACKUP_FIELDS.includes(key), key)
  }
  for (const token of ['SECRET-RESULT', 'SECRET-FILE', 'SECRET-CMD', 'SECRET-OUTPUT', 'SECRET-EVENT', 'Make a change']) assert.equal(backup.includes(token), false, token)

  const trashView = await store.listTrash(NOW)
  assert.equal(trashView.version, 1)
  assert.equal(trashView.batches.length, 1)
  assert.equal(trashView.batches[0].batchId, receipt.batchId)
  assert.equal(trashView.batches[0].deletedAt, new Date(NOW).toISOString())
  assert.equal(trashView.batches[0].retainedUntil, receipt.retainedUntil)
  assert.equal(trashView.batches[0].scope, null)
  assert.equal(trashView.batches[0].backupPath, '')
  assert.equal(trashView.total, 3)
  assert.equal(trashView.expiredCount, 0)
  const item = trashView.batches[0].items.find(entry => entry.taskId === 'collab-clean-a')
  assert.equal(item.status, a.status)
  assert.equal(item.requesterId, a.requesterId)
  assert.equal(item.deletedAt, undefined)
  assert.equal(item.batchId, undefined)
  assert.equal(await readFile(store.trashFilePath, 'utf8').then(() => false, error => error.code), 'ENOENT')

  // 状态范围只删 selected；older-than 以服务端时钟为准。
  const { plan: failedPlan } = planArchiveCleanup(await store.list(), { scope: { kind: 'statuses', statuses: ['failed'] }, now: NOW })
  assert.equal(failedPlan.expectedCount, 0)
  await assert.rejects(() => store.cleanupArchiveTasks(failedPlan), /变化/)
  assert.equal((await store.list()).length, 1)
  // 单批上限 20000：超限直接拒绝，不写备份/trash、不删任务。
  const oversized = { ...failedPlan, expectedCount: TRASH_MAX_ITEMS_PER_BATCH + 1, candidates: Array.from({ length: TRASH_MAX_ITEMS_PER_BATCH + 1 }, (_, index) => ({ id: `collab-over-${index}`, expectedUpdatedAt: OLD, expectedStatus: 'completed', expectedNotificationStatus: 'consumed', expectedStopRequestedAt: null })) }
  await assert.rejects(() => store.cleanupArchiveTasks(oversized), /最多清理/)
  assert.equal((await store.list()).length, 1)
  assert.equal((await readdir(store.backupsDir)).length, 1)
})

test('1.11.0 archive cleanup aborts on backup or tasks write failure without deleting', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const blockedBackups = path.join(dir, 'blocked-backups')
  await writeFile(blockedBackups, 'not a directory', 'utf8')
  const store1 = new TaskStore(file, { backupsDir: blockedBackups })
  await store1.init()
  await seedTerminal(store1, { id: 'collab-atomic-1', requestId: 'atomic-1' })
  const before1 = await store1.list()
  const { plan: plan1 } = planArchiveCleanup(before1, { scope: { kind: 'all' }, now: NOW })
  await assert.rejects(() => store1.cleanupArchiveTasks(plan1))
  assert.deepEqual(await store1.list(), before1)
  assert.equal((await readFile(store1.trashFilePath, 'utf8').catch(error => error.code)) === 'ENOENT', true)
  assert.equal((await store1.replayTaskEvents({})).deletedTaskIds, undefined)

  // tasks 写盘失败：备份撤回，任务未删（仍 live，无墓碑）。
  const store3 = new TaskStore(file)
  await store3.init()
  const before3 = await store3.list()
  const { plan: plan3 } = planArchiveCleanup(before3, { scope: { kind: 'all' }, now: NOW })
  await rm(file)
  await mkdir(file)
  await assert.rejects(() => store3.cleanupArchiveTasks(plan3))
  assert.deepEqual(await store3.list(), before3)
  assert.equal((await readdir(store3.backupsDir)).length, 0)
  await rm(file, { recursive: true, force: true })
})

test('1.11.0 legacy trash.json migrates into soft-deleted rows, skips fake tombstones and fails closed on invalid trash', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  await seedTerminal(store, { id: 'collab-recon-a', requestId: 'recon-a' })
  await seedTerminal(store, { id: 'collab-recon-b', requestId: 'recon-b' })
  const beforeState = JSON.parse(await readFile(file, 'utf8'))
  const beforeEvents = await readEventLog(store)
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  const receipt = await store.cleanupArchiveTasks(plan)
  const deletedState = JSON.parse(await readFile(file, 'utf8'))
  const legacyBatch = (ids) => ({
    batchId: 'cleanup-legacy-1',
    taskIds: ids,
    deletedAt: new Date(NOW).toISOString(),
    retainedUntil: new Date(NOW + 7 * 24 * 60 * 60 * 1000).toISOString(),
    scope: { kind: 'all' },
    backupPath: 'legacy-backup.ndjson',
    items: ids.map(id => {
      const snapshot = JSON.parse(JSON.stringify(beforeState.tasks.find(row => row.id === id)))
      return { taskId: id, expectedUpdatedAt: snapshot.updatedAt, expectedStatus: snapshot.status, expectedNotificationStatus: snapshot.notificationStatus, expectedStopRequestedAt: snapshot.stopRequestedAt ?? null, snapshot }
    }),
  })

  // 假 tombstone：trash 里有、tasks 里两条都还 live → 全部跳过，trash 清空，tasks 不变。
  await writeFile(file, JSON.stringify(beforeState), 'utf8')
  await writeFile(store.trashFilePath, JSON.stringify({ version: 1, batches: [legacyBatch(['collab-recon-a', 'collab-recon-b'])] }), 'utf8')
  const reopened = new TaskStore(file)
  const state = await reopened.init()
  assert.deepEqual(state.tasks.map(row => row.id).sort(), ['collab-recon-a', 'collab-recon-b'])
  assert.ok(state.tasks.every(row => row.deletedAt === undefined))
  assert.equal(JSON.parse(await readFile(reopened.trashFilePath, 'utf8')).batches.length, 0)
  assert.equal(state.eventSequence, beforeState.eventSequence)
  assert.deepEqual(await readEventLog(reopened), beforeEvents)

  // 真 tombstone：a 在旧模型里已物理删除（tasks 无 a），trash 有 a 的快照 → 迁移为墓碑行。
  const partial = { ...beforeState, tasks: beforeState.tasks.filter(row => row.id !== 'collab-recon-a') }
  await writeFile(file, JSON.stringify(partial), 'utf8')
  await writeFile(reopened.trashFilePath, JSON.stringify({ version: 1, batches: [legacyBatch(['collab-recon-a'])] }), 'utf8')
  const migrated = new TaskStore(file)
  const state2 = await migrated.init()
  assert.deepEqual((await migrated.list()).map(row => row.id), ['collab-recon-b'])
  const tombstone = state2.tasks.find(row => row.id === 'collab-recon-a')
  assert.equal(tombstone.deletedBy, 'archive-cleanup')
  assert.equal(tombstone.deletedBatchId, 'cleanup-legacy-1')
  assert.equal(tombstone.deletedAt, legacyBatch(['collab-recon-a']).deletedAt)
  assert.equal(tombstone.status, 'completed')
  assert.equal(JSON.parse(await readFile(migrated.trashFilePath, 'utf8')).batches.length, 0)
  const view = await migrated.listTrash(NOW)
  assert.equal(view.total, 1)
  assert.equal(view.batches[0].batchId, 'cleanup-legacy-1')
  assert.deepEqual(view.batches[0].items.map(item => item.taskId), ['collab-recon-a'])
  assert.deepEqual(await readEventLog(migrated), beforeEvents)
  assert.equal(state2.eventSequence, beforeState.eventSequence)
  // 幂等：再次 init 无动作。
  const again = new TaskStore(file)
  const state3 = await again.init()
  assert.deepEqual(state3.tasks, state2.tasks)

  // 非法 trash 格式 fail closed：init 抛错，不设 loaded，不继续清理/恢复。
  await writeFile(migrated.trashFilePath, JSON.stringify({ version: 2, batches: [] }), 'utf8')
  const broken = new TaskStore(file)
  await assert.rejects(() => broken.init(), /trash/)
  await assert.rejects(() => broken.list(), /not initialized/)
  await assert.rejects(() => broken.listTrash(), /not initialized/)

  // 迁移冲突（sequence 重复）fail closed：tasks.json 与 trash.json 字节不变。
  const conflictTasks = JSON.parse(JSON.stringify(partial))
  conflictTasks.tasks.find(row => row.id === 'collab-recon-b').sequence = beforeState.tasks.find(row => row.id === 'collab-recon-a').sequence
  await writeFile(file, JSON.stringify(conflictTasks), 'utf8')
  const conflictTrash = JSON.stringify({ version: 1, batches: [legacyBatch(['collab-recon-a'])] })
  await writeFile(migrated.trashFilePath, conflictTrash, 'utf8')
  const conflictStore = new TaskStore(file)
  await assert.rejects(() => conflictStore.init(), /sequence conflicts/)
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(conflictTasks))
  assert.equal(await readFile(migrated.trashFilePath, 'utf8'), conflictTrash)
  void receipt
  void deletedState
})

test('restore puts the full snapshot back, is idempotent and rejects conflicts without consuming seq', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const rich = await seedTerminal(store, {
    id: 'collab-restore-a', requestId: 'restore-a', roleTag: 'custom:tag', accessMode: 'write', writeScopes: ['src/a.js'],
    targetSessionId: 'session-restore-target',
  }, { completedAt: OLD })
  await seedTerminal(store, { id: 'collab-restore-b', requestId: 'restore-b' })
  const before = await store.replayTaskEvents({ limit: 500 })
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  const receipt = await store.cleanupArchiveTasks(plan)
  const afterDelete = await store.replayTaskEvents({ limit: 500 })
  assert.ok(afterDelete.deletedTaskIds.includes('collab-restore-a'))
  const stateAfterDelete = JSON.parse(await readFile(file, 'utf8'))

  const restored = await store.restoreArchiveTasks({ batchId: receipt.batchId })
  assert.equal(restored.restored, 2)
  assert.deepEqual([...restored.restoredTaskIds].sort(), ['collab-restore-a', 'collab-restore-b'])
  assert.deepEqual(restored.skipped, [])
  assert.deepEqual(restored.conflicts, [])
  const tasks = await store.list()
  assert.deepEqual(tasks.find(row => row.id === 'collab-restore-a'), rich)
  assert.equal(publicTaskSnapshot(tasks.find(row => row.id === 'collab-restore-a')).id, 'collab-restore-a')
  assert.equal(publicTaskSnapshot(tasks.find(row => row.id === 'collab-restore-a')).result.summary, 'SECRET-RESULT')
  const stateAfterRestore = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(stateAfterRestore.eventSequence, stateAfterDelete.eventSequence)
  assert.equal(stateAfterRestore.sequence, stateAfterDelete.sequence)
  assert.deepEqual(stateAfterRestore.taskEvents, stateAfterDelete.taskEvents)
  assert.deepEqual((await store.replayTaskEvents({ limit: 500 })).events, before.events)
  const afterRestoreReplay = await store.replayTaskEvents({ limit: 500 })
  assert.equal(afterRestoreReplay.deletedTaskIds, undefined)
  assert.equal(await readFile(store.trashFilePath, 'utf8').then(() => false, error => error.code), 'ENOENT')

  // 幂等：重复恢复 skipped，不再改盘。
  const repeatBatch = await store.restoreArchiveTasks({ batchId: receipt.batchId })
  assert.equal(repeatBatch.restored, 0)
  assert.deepEqual(repeatBatch.restoredTaskIds, [])
  assert.equal(repeatBatch.skipped[0].reason, 'not-found')
  const repeatTask = await store.restoreArchiveTasks({ taskId: 'collab-restore-a' })
  assert.equal(repeatTask.restored, 0)
  assert.equal(repeatTask.skipped[0].reason, 'already-restored')
  assert.equal((await store.list()).length, 2)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).sequence, stateAfterRestore.sequence)
})

test('1.11.0 restore conflicts keep tombstones and do not consume seq; other items continue', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  await seedTerminal(store, { id: 'collab-conflict-a', requestId: 'conflict-a' })
  await seedTerminal(store, { id: 'collab-conflict-b', requestId: 'conflict-b' })
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  const receipt = await store.cleanupArchiveTasks(plan)
  const seqAfterCleanup = JSON.parse(await readFile(file, 'utf8')).sequence
  // requestId 冲突：软删除后同 requesterId+requestId 重建了新任务，旧墓碑恢复必须被拒。
  const replacement = (await store.create(task({ requestId: 'conflict-a', task: 'rebuilt after soft delete' }))).task
  const result1 = await store.restoreArchiveTasks({ batchId: receipt.batchId })
  assert.equal(result1.restored, 1)
  assert.deepEqual(result1.restoredTaskIds, ['collab-conflict-b'])
  assert.deepEqual(result1.conflicts, [{ taskId: 'collab-conflict-a', reason: 'request-conflict' }])
  const stateAfter = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(stateAfter.tasks.filter(row => row.deletedAt !== undefined).map(row => row.id), ['collab-conflict-a'])
  assert.deepEqual((await store.list()).map(row => row.id).sort(), ['collab-conflict-b', replacement.id].sort())
  assert.equal(JSON.parse(await readFile(file, 'utf8')).sequence, seqAfterCleanup + 1)
  const seqBeforeFailedRestore = JSON.parse(await readFile(file, 'utf8')).sequence
  const again = await store.restoreArchiveTasks({ taskId: 'collab-conflict-a' })
  assert.equal(again.restored, 0)
  assert.deepEqual(again.conflicts, [{ taskId: 'collab-conflict-a', reason: 'request-conflict' }])
  assert.equal(JSON.parse(await readFile(file, 'utf8')).sequence, seqBeforeFailedRestore)

  // sequence 冲突：现存任务占用了快照的 sequence。
  const dir2 = await withTemp(t)
  const file2 = path.join(dir2, 'tasks.json')
  const store2 = new TaskStore(file2)
  await store2.init()
  const a2 = await seedTerminal(store2, { id: 'collab-seq-a', requestId: 'seq-a' })
  const { plan: plan2 } = planArchiveCleanup(await store2.list(), { scope: { kind: 'all' }, now: NOW })
  const receipt2 = await store2.cleanupArchiveTasks(plan2)
  const other = (await store2.create(task({ requestId: 'seq-other' }))).task
  await store2.update(other.id, { sequence: a2.sequence })
  const seqResult = await store2.restoreArchiveTasks({ batchId: receipt2.batchId })
  assert.equal(seqResult.restored, 0)
  assert.deepEqual(seqResult.conflicts, [{ taskId: 'collab-seq-a', reason: 'sequence-conflict' }])
  assert.equal((await store2.list()).length, 1)
  const state2 = JSON.parse(await readFile(file2, 'utf8'))
  assert.deepEqual(state2.tasks.filter(row => row.deletedAt !== undefined).map(row => row.id), ['collab-seq-a'])

  // 墓碑 id 不可复用：create 同 id 被拒（不写盘）。
  await assert.rejects(() => store2.create(task({ id: 'collab-seq-a', requestId: 'reuse-id' })), /already exists/)
  assert.equal((await store2.list()).length, 1)
})

test('1.11.0 trash GC: purge-expired needs exact count, expireTrash removes only expired tombstones and bumps generation', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  await seedTerminal(store, { id: 'collab-gc-a', requestId: 'gc-a' })
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  const receipt = await store.cleanupArchiveTasks(plan)
  const later = NOW + 8 * 24 * 60 * 60 * 1000
  const view = await store.listTrash(later)
  assert.equal(view.total, 1)
  assert.equal(view.expiredCount, 1)
  assert.equal(view.batches[0].expired, true)
  assert.equal(view.batches[0].items[0].status, 'completed')
  assert.equal(JSON.stringify(view).includes('SECRET-'), false)
  await assert.rejects(() => store.purgeExpiredTrash({ confirm: true, expectedCount: 0, now: later }), /不一致/)
  await assert.rejects(() => store.purgeExpiredTrash({ confirm: false, expectedCount: 1, now: later }), /confirm/)
  assert.equal((await store.listTrash(later)).total, 1)
  const beforePurge = await store.snapshotRead()
  const purged = await store.purgeExpiredTrash({ confirm: true, expectedCount: 1, now: later })
  assert.equal(purged.purged, 1)
  assert.deepEqual(purged.purgedTaskIds, ['collab-gc-a'])
  assert.equal(purged.retained, 0)
  assert.equal((await store.listTrash(later)).total, 0)
  const afterPurge = await store.snapshotRead()
  assert.equal(afterPurge.snapshotGeneration, beforePurge.snapshotGeneration + 1)
  assert.equal(afterPurge.mutationRevision, beforePurge.mutationRevision + 1)
  assert.equal(afterPurge.latestSeq, beforePurge.latestSeq)
  assert.deepEqual(afterPurge.tasks, beforePurge.tasks)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).tasks.length, 0)
  assert.equal(receipt.batchId.startsWith('cleanup-'), true)

  // 启动后惰性 GC：只清过期墓碑。
  const store2 = new TaskStore(file)
  await store2.init()
  await seedTerminal(store2, { id: 'collab-gc-b', requestId: 'gc-b' })
  const { plan: plan2 } = planArchiveCleanup(await store2.list(), { scope: { kind: 'all' }, now: NOW })
  await store2.cleanupArchiveTasks(plan2)
  const expired = await store2.expireTrash(later)
  assert.equal(expired.purged, 1)
  assert.equal((await store2.listTrash(later)).total, 0)
  assert.equal((await store2.expireTrash(later)).purged, 0)
  // 未过期墓碑：expireTrash 不删除。
  const store3 = new TaskStore(file)
  await store3.init()
  await seedTerminal(store3, { id: 'collab-gc-c', requestId: 'gc-c' })
  const { plan: plan3 } = planArchiveCleanup(await store3.list(), { scope: { kind: 'all' }, now: NOW })
  await store3.cleanupArchiveTasks(plan3)
  assert.equal((await store3.expireTrash(NOW + 1000)).purged, 0)
  assert.equal((await store3.listTrash(NOW + 1000)).total, 1)
})

test('remove keeps the append-only taskEvents log and does not touch eventSequence', async t => {
  const store = new TaskStore(path.join(await withTemp(t), 'tasks.json'))
  await store.init()
  const created = (await store.create(task({ requestId: 'remove-keep-events' }))).task
  await store.update(created.id, { status: 'failed', notificationStatus: 'none' })
  const before = await store.replayTaskEvents({ limit: 500 })
  assert.ok(before.events.some(event => event.taskId === created.id))
  const removed = await store.remove(created.id, ['failed'], (await store.list())[0].updatedAt)
  assert.equal(removed.changed, true)
  assert.equal((await store.list()).length, 0)
  const after = await store.replayTaskEvents({ limit: 500 })
  assert.deepEqual(after.events, before.events)
  assert.equal(after.latestSeq, before.latestSeq)
  assert.deepEqual(after.deletedTaskIds, [created.id])
})

test('archive cleanup plan is bound to the preview snapshot: same-count replacement, updatedAt drift and protection changes all conflict', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  await seedTerminal(store, { id: 'collab-snap-a', requestId: 'snap-a' })
  await seedTerminal(store, { id: 'collab-snap-b', requestId: 'snap-b', status: 'failed' })
  const plan = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW }).plan
  assert.equal(plan.expectedCount, 2)
  // 同数量替换：a 变 sending，新增 c；当前候选仍是 2 条（b,c），但旧快照必须整体拒绝。
  await store.update('collab-snap-a', { notificationStatus: 'sending' })
  await seedTerminal(store, { id: 'collab-snap-c', requestId: 'snap-c' })
  await assert.rejects(() => store.cleanupArchiveTasks(plan), error => error.code === 'CLEANUP_CONFLICT')
  assert.deepEqual((await store.list()).map(row => row.id).sort(), ['collab-snap-a', 'collab-snap-b', 'collab-snap-c'])
  assert.equal((await store.listTrash()).total, 0)
  assert.equal((await readdir(store.backupsDir).catch(() => [])).length, 0)

  // updatedAt 变化：重新预览后更新 a，旧快照拒绝且不删任何任务（包括未变化的 b）。
  await store.update('collab-snap-a', { notificationStatus: 'consumed' })
  const plan2 = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW }).plan
  assert.equal(plan2.expectedCount, 3)
  await store.update('collab-snap-a', { updatedAt: '2026-12-30T11:59:59.000Z' })
  await assert.rejects(() => store.cleanupArchiveTasks(plan2), error => error.code === 'CLEANUP_CONFLICT')
  assert.equal((await store.list()).length, 3)
  assert.equal((await store.listTrash()).total, 0)

  // 保护项变化：执行时保护快照与预览快照不一致 → conflict，不删任何任务。
  const plan3 = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW }).plan
  const pinKey = JSON.stringify(['session-requester', 'session-worker'])
  await assert.rejects(
    () => store.cleanupArchiveTasks(plan3, { refreshProtection: async () => ({ pins: [pinKey], roleSessionIds: [] }) }),
    error => error.code === 'CLEANUP_CONFLICT',
  )
  assert.equal((await store.list()).length, 3)
  assert.equal((await store.listTrash()).total, 0)

  // 正常确认仍成功：快照与当前状态一致时按快照清理。
  const plan4 = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW }).plan
  const receipt = await store.cleanupArchiveTasks(plan4, { refreshProtection: async () => ({ pins: [], roleSessionIds: [] }) })
  assert.equal(receipt.removed, 3)
  assert.equal((await store.list()).length, 0)
  assert.equal((await store.listTrash()).total, 3)
})

test('cleanup-stale whitelist and atomic recheck: missing notification, unresolved stop, concurrent drift and protection changes are retained', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const old = '2026-12-01T00:00:00.000Z'
  const make = async (id, extra = {}) => {
    await store.create(task({ id, requestId: `stale-${id}` }))
    const { status = 'failed', notificationStatus = 'none', ...rest } = extra
    await store.update(id, { status, notificationStatus, updatedAt: old, createdAt: old, completedAt: old, ...rest })
    return (await store.list()).find(row => row.id === id)
  }
  await make('collab-stale-ok')
  await make('collab-stale-drift')
  await make('collab-stale-missing')
  await store.update('collab-stale-missing', { notificationStatus: undefined })
  for (const notice of ['weird', 'pending', 'sending', 'sent', 'unknown']) await make(`collab-stale-${notice}`, { notificationStatus: notice })
  await make('collab-stale-stop', { stopRequestedAt: '2026-12-02T00:00:00.000Z' })

  const snapshotOf = row => ({
    id: row.id, expectedUpdatedAt: row.updatedAt, expectedStatus: row.status,
    expectedNotificationStatus: row.notificationStatus, expectedStopRequestedAt: row.stopRequestedAt ?? null,
  })
  const rows = await store.list()
  const eligible = rows.filter(row => classifyStaleFailure(row, { now: NOW }).candidate).map(snapshotOf)
  assert.deepEqual(eligible.map(row => row.id).sort(), ['collab-stale-drift', 'collab-stale-ok'])
  const missing = rows.find(row => row.id === 'collab-stale-missing')
  const stopPending = rows.find(row => row.id === 'collab-stale-stop')
  assert.equal(classifyStaleFailure(missing, { now: NOW }).candidate, false)
  assert.equal(classifyStaleFailure(missing, { now: NOW }).reason, 'notification:missing')
  assert.equal(classifyStaleFailure(rows.find(row => row.id === 'collab-stale-weird'), { now: NOW }).reason, 'notification:weird')
  assert.equal(classifyStaleFailure(stopPending, { now: NOW }).candidate, false)
  assert.equal(classifyStaleFailure(stopPending, { now: NOW }).reason, 'stop-pending')
  const pinned = classifyStaleFailure(rows.find(row => row.id === 'collab-stale-ok'), {
    now: NOW, pins: [JSON.stringify(['session-requester', 'session-worker'])],
  })
  assert.equal(pinned.candidate, false)
  assert.equal(pinned.reason, 'protected:pinned')

  // 并发更新：候选快照的 updatedAt 已变化 → 该条保留，未变化的照常清理。
  await store.update('collab-stale-drift', { updatedAt: '2026-11-30T00:00:00.000Z' })
  const first = await store.cleanupStaleTasks(eligible, { now: NOW, pins: [], roleSessionIds: [] })
  assert.deepEqual(first.ids, ['collab-stale-ok'])
  assert.equal(first.removed, 1)
  assert.equal(first.retained, 1)
  assert.ok((await store.list()).some(row => row.id === 'collab-stale-drift'))

  // 伪造候选（缺失通知状态 / 未终结停止请求）即使字段匹配也不能被清理。
  const forged = [snapshotOf(missing), snapshotOf(stopPending)]
  const forgedResult = await store.cleanupStaleTasks(forged, { now: NOW, pins: [], roleSessionIds: [] })
  assert.equal(forgedResult.removed, 0)
  assert.ok((await store.list()).some(row => row.id === 'collab-stale-missing'))
  assert.ok((await store.list()).some(row => row.id === 'collab-stale-stop'))

  // 执行期 pin 变化：refreshProtection 与预览快照不一致 → fail closed 全部保留。
  const drift = snapshotOf((await store.list()).find(row => row.id === 'collab-stale-drift'))
  const pinKey = JSON.stringify(['session-requester', 'session-worker'])
  const blocked = await store.cleanupStaleTasks([drift], {
    now: NOW, pins: [], roleSessionIds: [],
    refreshProtection: async () => ({ pins: [pinKey], roleSessionIds: [] }),
  })
  assert.equal(blocked.removed, 0)
  assert.ok((await store.list()).some(row => row.id === 'collab-stale-drift'))

  // 保护快照未变：正常清理仍成功。
  const final = await store.cleanupStaleTasks([drift], {
    now: NOW, pins: [], roleSessionIds: [],
    refreshProtection: async () => ({ pins: [], roleSessionIds: [] }),
  })
  assert.deepEqual(final.ids, ['collab-stale-drift'])
  assert.equal(final.removed, 1)
  assert.equal((await store.list()).some(row => row.id === 'collab-stale-drift'), false)
})

test('1.11.0 restore fails closed on out-of-range sequence; validateTrash rejects corrupt legacy sequence', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  await seedTerminal(store, { id: 'collab-tamper-a', requestId: 'tamper-a' })
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  const receipt = await store.cleanupArchiveTasks(plan)
  assert.equal(receipt.removed, 1)
  const stateBefore = JSON.parse(await readFile(file, 'utf8'))

  // 把墓碑 sequence 改成超过 state.sequence：init 加载通过（validateState 不查 sequence），restore 必须拒绝。
  const over = JSON.parse(JSON.stringify(stateBefore))
  const tomb = over.tasks.find(row => row.id === 'collab-tamper-a')
  tomb.sequence = over.sequence + 5
  await writeFile(file, JSON.stringify(over), 'utf8')
  const store2 = new TaskStore(file)
  await store2.init()
  const outOfRange = await store2.restoreArchiveTasks({ taskId: 'collab-tamper-a' })
  assert.equal(outOfRange.restored, 0)
  assert.deepEqual(outOfRange.conflicts, [{ taskId: 'collab-tamper-a', reason: 'sequence-out-of-range' }])
  assert.equal((await store2.list()).length, 0)
  const created = (await store2.create(task({ requestId: 'after-tamper' }))).task
  assert.equal(created.sequence, stateBefore.sequence + 1)

  // 旧 trash.json 里 sequence 缺失/非法：validateTrash 在 init 阶段 fail closed。
  const legacy = { version: 1, batches: [{ batchId: 'legacy-1', taskIds: ['collab-legacy-x'], deletedAt: new Date(NOW).toISOString(), retainedUntil: new Date(NOW + 1000).toISOString(), items: [{ taskId: 'collab-legacy-x', expectedUpdatedAt: OLD, expectedStatus: 'completed', expectedNotificationStatus: 'consumed', expectedStopRequestedAt: null, snapshot: { id: 'collab-legacy-x', status: 'completed', sequence: 1, requesterId: 'r', targetSessionId: 't', repoPath: 'D:\\repo', task: 'x' } }] }] }
  const dir2 = await withTemp(t)
  const file2 = path.join(dir2, 'tasks.json')
  const trash2 = path.join(dir2, 'trash.json')
  await writeFile(file2, JSON.stringify({ version: 1, tasks: [], sequence: 0 }), 'utf8')
  for (const bad of [0, -2, 1.5, '1', undefined]) {
    const corrupt = JSON.parse(JSON.stringify(legacy))
    if (bad === undefined) delete corrupt.batches[0].items[0].snapshot.sequence
    else corrupt.batches[0].items[0].snapshot.sequence = bad
    await writeFile(trash2, JSON.stringify(corrupt), 'utf8')
    await assert.rejects(() => new TaskStore(file2).init(), /trash is invalid/, String(bad))
  }
})

// 1.8.3 增量快照游标：mutationRevision / snapshotGeneration / baseSeq / lastMutationRevision。
test('1.8.3 pure field updates bump mutationRevision and mark only the changed task without touching taskEvents', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const initial = await store.snapshotRead()
  const first = await store.create(task({ requestId: 'rev-a' }))
  const second = await store.create(task({ requestId: 'rev-b' }))
  const baseline = await store.snapshotRead()
  assert.ok(initial.snapshotGeneration >= 1)
  assert.equal(baseline.mutationRevision, initial.mutationRevision + 2)
  assert.equal(baseline.snapshotGeneration, initial.snapshotGeneration)
  assert.equal(baseline.baseSeq, 0)
  assert.equal(baseline.tasks.find(row => row.id === first.task.id).lastMutationRevision, initial.mutationRevision + 1)
  assert.equal(baseline.tasks.find(row => row.id === second.task.id).lastMutationRevision, initial.mutationRevision + 2)

  const seqBefore = await store.latestTaskEventSeq()
  const eventsBefore = await store.replayTaskEvents({ limit: 500 })
  // 这些纯字段更新都不写 taskEvents：review / readOnlyReferenceRoots / repositoryKey / autoRecoverable / notificationStatus。
  for (const patch of [
    { review: { preset: 'dsh-stack' } },
    { readOnlyReferenceRoots: ['D:\\repo'] },
    { repositoryKey: 'repo-key' },
    { autoRecoverable: true },
    { notificationStatus: 'pending' },
    { notificationStatus: 'sent' },
  ]) {
    const before = await store.snapshotRead()
    await store.update(first.task.id, patch)
    const after = await store.snapshotRead()
    assert.equal(after.mutationRevision, before.mutationRevision + 1, Object.keys(patch)[0])
    assert.equal(after.snapshotGeneration, before.snapshotGeneration)
    assert.equal(after.baseSeq, before.baseSeq)
    assert.equal(after.latestSeq, before.latestSeq)
    assert.equal(after.tasks.find(row => row.id === first.task.id).lastMutationRevision, after.mutationRevision)
    assert.equal(after.tasks.find(row => row.id === second.task.id).lastMutationRevision, baseline.tasks.find(row => row.id === second.task.id).lastMutationRevision)
  }
  assert.equal(await store.latestTaskEventSeq(), seqBefore)
  assert.deepEqual(await store.replayTaskEvents({ limit: 500 }), eventsBefore)

  // applyChanges 经 transition 同样打标；状态变化才追加事件并推进 eventSequence。
  await store.transition(first.task.id, ['queued'], { status: 'dispatched' })
  const dispatched = await store.snapshotRead()
  assert.equal(dispatched.mutationRevision, baseline.mutationRevision + 7)
  assert.equal(dispatched.tasks.find(row => row.id === first.task.id).lastMutationRevision, dispatched.mutationRevision)
  assert.equal(dispatched.latestSeq, seqBefore + 1)
  assert.equal(dispatched.snapshotGeneration, baseline.snapshotGeneration)
  assert.equal(dispatched.baseSeq, 0)

  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.mutationRevision, dispatched.mutationRevision)
  assert.equal(persisted.snapshotGeneration, baseline.snapshotGeneration)
  assert.equal(persisted.baseSeq, 0)
  assert.equal(persisted.tasks.find(row => row.id === first.task.id).lastMutationRevision, dispatched.mutationRevision)
  assert.equal(persisted.tasks.some(row => Object.hasOwn(row, 'lastEventSeq')), false, 'lastEventSeq is never persisted')
})

test('1.8.3 snapshotRead is atomic, aggregates lastEventSeq in memory and leaves stored tasks untouched', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const fresh = await store.snapshotRead()
  assert.equal(fresh.latestSeq, 0)
  assert.equal(fresh.baseSeq, 0)
  assert.ok(fresh.snapshotGeneration >= 1)
  assert.ok(Number.isSafeInteger(fresh.mutationRevision) && fresh.mutationRevision >= 0)

  const a = (await store.create(task({ requestId: 'atomic-a' }))).task
  const b = (await store.create(task({ requestId: 'atomic-b' }))).task
  await store.update(a.id, { status: 'dispatched' })
  await store.update(b.id, { status: 'cancelled' })
  const snapshot = await store.snapshotRead()
  const latest = await store.latestTaskEventSeq()
  assert.equal(snapshot.latestSeq, latest)
  assert.equal(snapshot.latestSeq, snapshot.tasks.reduce((max, row) => Math.max(max, row.lastEventSeq), 0))
  const eventsA = (await store.replayTaskEvents({ taskId: a.id, limit: 500 })).events
  const eventsB = (await store.replayTaskEvents({ taskId: b.id, limit: 500 })).events
  assert.equal(snapshot.tasks.find(row => row.id === a.id).lastEventSeq, eventsA.at(-1).seq)
  assert.equal(snapshot.tasks.find(row => row.id === b.id).lastEventSeq, eventsB.at(-1).seq)

  // 浅拷贝：改返回数组/行不影响 store；原始任务行不带 lastEventSeq。
  snapshot.tasks.pop()
  snapshot.tasks[0].status = 'tampered'
  assert.equal((await store.list()).length, 2)
  assert.notEqual((await store.list())[0].status, 'tampered')
  assert.equal((await store.list()).some(row => Object.hasOwn(row, 'lastEventSeq')), false)
  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.tasks.some(row => Object.hasOwn(row, 'lastEventSeq')), false)
})

test('1.8.3 remove, stale cleanup, archive cleanup and restore bump snapshotGeneration and advance baseSeq to latestSeq', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const initial = await store.snapshotRead()
  const a = (await store.create(task({ requestId: 'struct-a' }))).task
  const b = (await store.create(task({ requestId: 'struct-b' }))).task
  let snapshot = await store.snapshotRead()
  assert.equal(snapshot.snapshotGeneration, initial.snapshotGeneration)
  assert.equal(snapshot.baseSeq, 0)
  assert.equal(snapshot.latestSeq, 4)

  // 普通提交不改 baseSeq / snapshotGeneration。
  await store.update(a.id, { review: { preset: 'x' } })
  snapshot = await store.snapshotRead()
  assert.equal(snapshot.snapshotGeneration, initial.snapshotGeneration)
  assert.equal(snapshot.baseSeq, 0)

  await store.remove(b.id)
  snapshot = await store.snapshotRead()
  assert.equal(snapshot.snapshotGeneration, initial.snapshotGeneration + 1)
  assert.equal(snapshot.baseSeq, snapshot.latestSeq)
  assert.equal(snapshot.latestSeq, 4)
  assert.equal(snapshot.tasks.length, 1)

  // cleanup-stale：失败且旧的通知已消费的任务。
  const stale = (await store.create(task({ requestId: 'struct-stale' }))).task
  await store.update(stale.id, { status: 'failed', notificationStatus: 'consumed', updatedAt: '2026-01-01T00:00:00.000Z' })
  snapshot = await store.snapshotRead()
  const genBeforeStale = snapshot.snapshotGeneration
  const cleanup = await store.cleanupStaleTasks([{ id: stale.id, expectedUpdatedAt: '2026-01-01T00:00:00.000Z', expectedStatus: 'failed', expectedNotificationStatus: 'consumed', expectedStopRequestedAt: null }], { now: NOW })
  assert.equal(cleanup.removed, 1)
  snapshot = await store.snapshotRead()
  assert.equal(snapshot.snapshotGeneration, genBeforeStale + 1)
  assert.equal(snapshot.baseSeq, snapshot.latestSeq)

  // archive cleanup + restore。
  const terminal = await seedTerminal(store, { id: 'collab-struct-clean', requestId: 'struct-clean' })
  snapshot = await store.snapshotRead()
  const genBeforeArchive = snapshot.snapshotGeneration
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  assert.ok(plan.candidates.some(row => row.id === terminal.id))
  const receipt = await store.cleanupArchiveTasks(plan)
  snapshot = await store.snapshotRead()
  assert.equal(snapshot.snapshotGeneration, genBeforeArchive + 1)
  assert.equal(snapshot.baseSeq, snapshot.latestSeq)
  assert.equal(snapshot.tasks.some(row => row.id === terminal.id), false)

  const genBeforeRestore = snapshot.snapshotGeneration
  const restored = await store.restoreArchiveTasks({ batchId: receipt.batchId })
  assert.ok(restored.restored >= 1)
  snapshot = await store.snapshotRead()
  assert.equal(snapshot.snapshotGeneration, genBeforeRestore + 1)
  assert.equal(snapshot.baseSeq, snapshot.latestSeq)
  assert.equal(snapshot.tasks.some(row => row.id === terminal.id), true)
})

test('1.8.3 a failed commit write does not advance mutationRevision or snapshotGeneration', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const created = (await store.create(task({ requestId: 'fail-write' }))).task
  const before = await store.snapshotRead()
  const beforeText = await readFile(file, 'utf8')

  // 把 tasks.json 替换成目录，让下一次原子 rename 失败。
  await rm(file)
  await mkdir(file)
  await assert.rejects(() => store.update(created.id, { review: { preset: 'never' } }))
  await assert.rejects(() => store.remove(created.id))
  const after = await store.snapshotRead()
  assert.equal(after.mutationRevision, before.mutationRevision)
  assert.equal(after.snapshotGeneration, before.snapshotGeneration)
  assert.equal(after.baseSeq, before.baseSeq)
  assert.equal(after.latestSeq, before.latestSeq)
  assert.equal(after.tasks.find(row => row.id === created.id).lastMutationRevision, before.tasks.find(row => row.id === created.id).lastMutationRevision)
  assert.equal(after.tasks.some(row => Object.hasOwn(row, 'review')), false)

  await rm(file, { recursive: true, force: true })
  await writeFile(file, beforeText, 'utf8')
  const reopened = new TaskStore(file)
  await reopened.init()
  const reloaded = await reopened.snapshotRead()
  assert.equal(reloaded.mutationRevision, before.mutationRevision)
  assert.equal(reloaded.snapshotGeneration, before.snapshotGeneration)
})

test('1.8.3 startup recovery bumps revision and generation once and marks only recovered tasks', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const active = (await store.create(task({ requestId: 'recover-active' }))).task
  const queued = (await store.create(task({ requestId: 'recover-queued' }))).task
  await store.update(active.id, { status: 'dispatched' })
  const before = await store.snapshotRead()

  const reopened = new TaskStore(file)
  await reopened.init()
  const after = await reopened.snapshotRead()
  assert.equal(after.mutationRevision, before.mutationRevision + 1)
  assert.equal(after.snapshotGeneration, before.snapshotGeneration + 1)
  assert.equal(after.latestSeq, before.latestSeq + 1)
  assert.equal(after.baseSeq, after.latestSeq)
  assert.equal(after.tasks.find(row => row.id === active.id).lastMutationRevision, after.mutationRevision)
  assert.equal(after.tasks.find(row => row.id === active.id).status, 'delivery-unknown')
  assert.equal(after.tasks.find(row => row.id === queued.id).lastMutationRevision, before.tasks.find(row => row.id === queued.id).lastMutationRevision)
  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.mutationRevision, after.mutationRevision)
  assert.equal(persisted.snapshotGeneration, after.snapshotGeneration)
  assert.equal(persisted.baseSeq, after.latestSeq)

  // 再次启动没有恢复写，修订号与 generation 都不再变化。
  const again = new TaskStore(file)
  await again.init()
  const stable = await again.snapshotRead()
  assert.equal(stable.mutationRevision, after.mutationRevision)
  assert.equal(stable.snapshotGeneration, after.snapshotGeneration)
})

test('1.8.3 legacy state fills revision defaults in memory and validateState rejects malformed cursor fields', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  await store.create(task({ requestId: 'legacy-cursor' }))
  const raw = JSON.parse(await readFile(file, 'utf8'))
  delete raw.mutationRevision
  delete raw.snapshotGeneration
  delete raw.baseSeq
  await writeFile(file, JSON.stringify(raw), 'utf8')
  const legacy = new TaskStore(file)
  await legacy.init()
  const snapshot = await legacy.snapshotRead()
  assert.equal(snapshot.snapshotGeneration, 1)
  assert.equal(snapshot.mutationRevision, 0)
  assert.equal(snapshot.baseSeq, snapshot.latestSeq)

  for (const [key, value] of [['mutationRevision', -1], ['snapshotGeneration', 1.5], ['baseSeq', '2'], ['mutationRevision', Number.MAX_SAFE_INTEGER + 1]]) {
    const corrupt = { ...raw, [key]: value }
    await writeFile(file, JSON.stringify(corrupt), 'utf8')
    await assert.rejects(() => new TaskStore(file).init(), /is invalid/)
  }
  const badTask = { ...raw, tasks: [{ ...raw.tasks[0], lastMutationRevision: -1 }] }
  await writeFile(file, JSON.stringify(badTask), 'utf8')
  await assert.rejects(() => new TaskStore(file).init(), /last mutation revision is invalid/)
})

test('1.8.4 acknowledgeTask archives failed tasks as fields only: status/result/events/sequence untouched, idempotent and persisted', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const { task: created } = await store.create(task({ requestId: 'ack-a' }))
  await store.transition(created.id, ['queued'], { status: 'failed', failureStage: 'route', deliveryError: 'model route 503' })
  await store.update(created.id, { result: { summary: '保留的结果', changedFiles: ['a.js'] } })
  const before = await store.snapshotRead()
  const beforeTask = before.tasks.find(row => row.id === created.id)
  const eventsBefore = await store.replayTaskEvents({ limit: 500 })
  const persistedBefore = JSON.parse(await readFile(file, 'utf8'))

  const first = await store.acknowledgeTask(created.id, { expectedUpdatedAt: beforeTask.updatedAt, acknowledgedBy: 'session-requester' })
  assert.equal(first.changed, true)
  assert.equal(first.already, false)
  assert.equal(first.task.status, 'failed')
  assert.equal(first.task.notificationStatus, 'none')
  assert.deepEqual(first.task.result, { summary: '保留的结果', changedFiles: ['a.js'] })
  assert.equal(first.task.acknowledgedBy, 'session-requester')
  assert.ok(Number.isFinite(Date.parse(first.task.acknowledgedAt)))

  const after = await store.snapshotRead()
  const afterTask = after.tasks.find(row => row.id === created.id)
  assert.equal(afterTask.status, 'failed')
  assert.equal(afterTask.result.summary, '保留的结果')
  assert.equal(afterTask.notificationStatus, 'none')
  assert.deepEqual(afterTask.events, beforeTask.events)
  assert.equal(after.mutationRevision, before.mutationRevision + 1)
  assert.equal(after.snapshotGeneration, before.snapshotGeneration)
  assert.equal(after.baseSeq, before.baseSeq)
  assert.equal(after.latestSeq, before.latestSeq)
  assert.deepEqual(await store.replayTaskEvents({ limit: 500 }), eventsBefore)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).eventSequence, persistedBefore.eventSequence)

  // 幂等：重复调用（即使带旧 expectedUpdatedAt）不写盘、不改 updatedAt/acknowledgedAt。
  const repeated = await store.acknowledgeTask(created.id, { expectedUpdatedAt: beforeTask.updatedAt, acknowledgedBy: 'session-requester' })
  assert.equal(repeated.changed, true)
  assert.equal(repeated.already, true)
  assert.equal(repeated.task.acknowledgedAt, first.task.acknowledgedAt)
  assert.equal(repeated.task.updatedAt, first.task.updatedAt)
  const again = await store.snapshotRead()
  assert.equal(again.mutationRevision, after.mutationRevision)
  assert.equal(again.tasks.find(row => row.id === created.id).updatedAt, afterTask.updatedAt)

  const reopened = new TaskStore(file)
  await reopened.init()
  const saved = (await reopened.snapshotRead()).tasks.find(row => row.id === created.id)
  assert.equal(saved.acknowledgedAt, first.task.acknowledgedAt)
  assert.equal(saved.acknowledgedBy, 'session-requester')
  assert.equal(saved.status, 'failed')
})

test('1.8.4 acknowledgeTask rejects non-failed states, stale expectedUpdatedAt and concurrent writers atomically', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const { task: queuedTask } = await store.create(task({ requestId: 'ack-b' }))
  const queued = await store.acknowledgeTask(queuedTask.id, { acknowledgedBy: 'session-requester' })
  assert.equal(queued.changed, false)
  assert.equal(queued.reason, 'conflict')
  assert.equal(queued.task.acknowledgedAt, undefined)

  const { task: failedTask } = await store.create(task({ requestId: 'ack-c' }))
  await store.transition(failedTask.id, ['queued'], { status: 'failed' })
  const current = (await store.snapshotRead()).tasks.find(row => row.id === failedTask.id)
  await store.update(failedTask.id, { phase: 'changed-after-read' })
  const stale = await store.acknowledgeTask(failedTask.id, { expectedUpdatedAt: current.updatedAt, acknowledgedBy: 'session-requester' })
  assert.equal(stale.changed, false)
  assert.equal(stale.reason, 'conflict')
  assert.equal(stale.task.acknowledgedAt, undefined)

  const fresh = (await store.snapshotRead()).tasks.find(row => row.id === failedTask.id)
  const [a, b] = await Promise.all([
    store.acknowledgeTask(failedTask.id, { expectedUpdatedAt: fresh.updatedAt, acknowledgedBy: 'session-requester' }),
    store.acknowledgeTask(failedTask.id, { expectedUpdatedAt: fresh.updatedAt, acknowledgedBy: 'session-requester' }),
  ])
  assert.deepEqual([a.already, b.already].sort(), [false, true])
  assert.equal(a.task.acknowledgedAt, b.task.acknowledgedAt)
  const after = (await store.snapshotRead()).tasks.find(row => row.id === failedTask.id)
  assert.equal(after.updatedAt, a.task.updatedAt)
  assert.equal(after.status, 'failed')

  const { task: unknownTask } = await store.create(task({ requestId: 'ack-d' }))
  await store.transition(unknownTask.id, ['queued'], { status: 'delivery-unknown' })
  const ackUnknown = await store.acknowledgeTask(unknownTask.id, { acknowledgedBy: 'session-requester' })
  assert.equal(ackUnknown.changed, true)
  assert.equal(ackUnknown.task.status, 'delivery-unknown')

  const { task: completedTask } = await store.create(task({ requestId: 'ack-e' }))
  await store.transition(completedTask.id, ['queued'], { status: 'completed' })
  const completed = await store.acknowledgeTask(completedTask.id, { acknowledgedBy: 'session-requester' })
  assert.equal(completed.changed, false)
  assert.equal(completed.reason, 'conflict')
  const missing = await store.acknowledgeTask('collab-missing', { acknowledgedBy: 'session-requester' })
  assert.equal(missing.changed, false)
  assert.equal(missing.reason, 'not-found')
  await assert.rejects(() => store.acknowledgeTask(failedTask.id, { acknowledgedBy: '' }), /acknowledgedBy/)

  // retry 路径用 undefined 清除归档标记：字段从持久对象里消失，可以再次被归档。
  const { task: retryTask } = await store.create(task({ requestId: 'ack-f' }))
  await store.transition(retryTask.id, ['queued'], { status: 'failed' })
  const archived = await store.acknowledgeTask(retryTask.id, { acknowledgedBy: 'session-requester' })
  assert.equal(archived.changed, true)
  const retried = await store.transition(retryTask.id, ['failed'], { status: 'queued', acknowledgedAt: undefined, acknowledgedBy: undefined })
  assert.equal(retried.changed, true)
  assert.equal(Object.hasOwn(retried.task, 'acknowledgedAt'), false)
  assert.equal(Object.hasOwn(retried.task, 'acknowledgedBy'), false)
  assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')).tasks.find(row => row.id === retryTask.id), 'acknowledgedAt'), false)
})

test('1.8.4 validateState accepts paired acknowledgement fields and rejects malformed ones', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const { task: created } = await store.create(task({ requestId: 'ack-v' }))
  await store.transition(created.id, ['queued'], { status: 'failed' })
  const ack = await store.acknowledgeTask(created.id, { acknowledgedBy: 'session-requester' })
  assert.equal(ack.changed, true)
  const raw = JSON.parse(await readFile(file, 'utf8'))
  const reopened = new TaskStore(file)
  await reopened.init()
  assert.equal((await reopened.snapshotRead()).tasks[0].acknowledgedBy, 'session-requester')
  assert.equal((await reopened.snapshotRead()).tasks[0].acknowledgedAt, ack.task.acknowledgedAt)

  const baseTask = raw.tasks[0]
  const variants = [
    { ...baseTask, acknowledgedBy: undefined },
    { ...baseTask, acknowledgedAt: undefined },
    { ...baseTask, acknowledgedAt: 'not-a-date' },
    { ...baseTask, acknowledgedAt: '' },
    { ...baseTask, acknowledgedAt: 123 },
    { ...baseTask, acknowledgedBy: '' },
    { ...baseTask, acknowledgedBy: 'x'.repeat(257) },
  ]
  for (const variant of variants) {
    await writeFile(file, JSON.stringify({ ...raw, tasks: [variant] }), 'utf8')
    await assert.rejects(() => new TaskStore(file).init(), /acknowledgement/)
  }
})

test('1.9.0 skipTrashInit still recovers dispatching tasks and ignores corrupt trash', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const trashFile = path.join(dir, 'trash.json')
  const first = new TaskStore(file)
  await first.init()
  const created = await first.create({ requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: dir, task: 'recover me', acceptance: 'ok' })
  await first.update(created.task.id, { status: 'dispatching' })
  await writeFile(trashFile, '{not json', 'utf8')
  const second = new TaskStore(file, { skipTrashInit: true })
  await second.init()
  const recovered = (await second.list()).find(row => row.id === created.task.id)
  assert.equal(recovered.status, 'delivery-unknown')
  assert.equal(await readFile(trashFile, 'utf8'), '{not json')
})

test('1.10.0 authorization projection publishes on init and commit and clears on terminal transition', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  assert.equal(store.getActiveGrant('session-worker'), undefined)
  await store.init()
  assert.equal(store.getActiveGrant('session-worker'), null)
  const created = (await store.create(task({ accessMode: 'write', writeScopes: ['src'] }))).task
  assert.equal(store.getActiveGrant('session-worker'), null, 'queued is not an active grant')
  await store.update(created.id, { status: 'dispatched' })
  const grant = store.getActiveGrant('session-worker')
  assert.equal(grant.kind, 'active')
  assert.equal(grant.taskId, created.id)
  assert.equal(grant.accessMode, 'write')
  assert.deepEqual(grant.writeScopes, ['src'])
  await store.update(created.id, { status: 'dispatching', lastMutationRevision: 5 })
  assert.equal(store.getActiveGrant('session-worker').authorizationRevision, grant.authorizationRevision)
  await store.transition(created.id, ['dispatching'], { status: 'completed' })
  assert.equal(store.getActiveGrant('session-worker'), null)
})

test('1.10.0 a failed commit keeps the previous projection ready', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const created = (await store.create(task({ accessMode: 'write', writeScopes: ['src'] }))).task
  await store.update(created.id, { status: 'dispatched' })
  const before = store.getActiveGrant('session-worker')
  await rm(file)
  await mkdir(file)
  await assert.rejects(() => store.transition(created.id, ['dispatched'], { status: 'completed' }))
  assert.deepEqual(store.getActiveGrant('session-worker'), before)
  await rm(file, { recursive: true, force: true })
})

test('1.10.0 stale cleanup of an unacknowledged delivery-unknown clears its grant', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const old = '2026-12-01T00:00:00.000Z'
  const created = (await store.create(task({ accessMode: 'write', writeScopes: ['src'] }))).task
  await store.update(created.id, { status: 'delivery-unknown', notificationStatus: 'none', updatedAt: old, createdAt: old })
  assert.equal(store.getActiveGrant('session-worker').kind, 'active')
  const row = (await store.list()).find(entry => entry.id === created.id)
  const result = await store.cleanupStaleTasks([{
    id: row.id, expectedUpdatedAt: row.updatedAt, expectedStatus: row.status,
    expectedNotificationStatus: row.notificationStatus, expectedStopRequestedAt: row.stopRequestedAt ?? null,
  }], { now: NOW, pins: [], roleSessionIds: [] })
  assert.deepEqual(result.ids, [created.id])
  assert.equal(store.getActiveGrant('session-worker'), null)
})

test('1.10.0 restoring an active task publishes its grant again', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const row = await seedTerminal(store, { id: 'collab-restore-active', targetSessionId: 'session-restore-target' }, { completedAt: OLD })
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  const receipt = await store.cleanupArchiveTasks(plan)
  assert.equal(receipt.removed, 1)
  const state = JSON.parse(await readFile(file, 'utf8'))
  state.tasks.find(entry => entry.id === row.id).status = 'dispatched'
  await writeFile(file, JSON.stringify(state), 'utf8')
  const reopened = new TaskStore(file)
  await reopened.init()
  assert.equal(reopened.getActiveGrant('session-restore-target'), null)
  const restored = await reopened.restoreArchiveTasks({ taskId: row.id })
  assert.equal(restored.restored, 1)
  const grant = reopened.getActiveGrant('session-restore-target')
  assert.equal(grant.kind, 'active')
  assert.equal(grant.taskId, row.id)
})

test('1.11.0 soft delete hides tombstones from reads and writes while keeping seq and live revisions', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const a = (await store.create(task({ requestId: 'sd-a', accessMode: 'write', writeScopes: ['src'] }))).task
  await store.update(a.id, { status: 'completed', notificationStatus: 'consumed' })
  const b = (await store.create(task({ requestId: 'sd-b' }))).task
  const before = await store.snapshotRead()
  const eventsBefore = await store.replayTaskEvents({ limit: 500 })
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  const receipt = await store.cleanupArchiveTasks(plan)
  assert.deepEqual(receipt.removedTaskIds, [a.id])
  assert.deepEqual((await store.list()).map(row => row.id), [b.id])
  const snapshot = await store.snapshotRead()
  assert.deepEqual(snapshot.tasks.map(row => row.id), [b.id])
  assert.equal(snapshot.tasks.find(row => row.id === b.id).lastMutationRevision, before.tasks.find(row => row.id === b.id).lastMutationRevision)
  assert.equal(snapshot.mutationRevision, before.mutationRevision + 1)
  assert.equal(snapshot.snapshotGeneration, before.snapshotGeneration + 1)
  assert.equal(snapshot.baseSeq, snapshot.latestSeq)
  assert.equal(snapshot.latestSeq, before.latestSeq)
  assert.equal(await store.getTaskRecord(a.id), undefined)
  const tomb = await store.getTaskRecord(a.id, { includeDeleted: true })
  assert.equal(tomb.id, a.id)
  assert.equal(tomb.deletedBy, 'archive-cleanup')
  assert.equal(tomb.deletedBatchId, receipt.batchId)
  const after = await store.replayTaskEvents({ limit: 500 })
  assert.deepEqual(after.events, eventsBefore.events)
  assert.equal(after.latestSeq, eventsBefore.latestSeq)
  assert.deepEqual(after.deletedTaskIds, [a.id])
  assert.deepEqual(await readEventLog(store), eventsBefore.events)

  // 墓碑对普通写 API 不可见：no-op，不改状态、不追加事件、不推进 eventSequence。
  const seqBefore = await store.latestTaskEventSeq()
  assert.equal(await store.update(a.id, { phase: 'tampered' }), undefined)
  const transitioned = await store.transition(a.id, ['completed'], { status: 'cancelled' })
  assert.equal(transitioned.changed, false)
  assert.equal(transitioned.task, undefined)
  const acked = await store.acknowledgeTask(a.id, { acknowledgedBy: 'session-requester' })
  assert.equal(acked.changed, false)
  assert.equal(acked.reason, 'not-found')
  const removed = await store.remove(a.id)
  assert.equal(removed.changed, false)
  assert.equal(await store.latestTaskEventSeq(), seqBefore)
  assert.deepEqual(await store.snapshotRead(), snapshot)

  // 软删除后同 requestId 可以重新建任务（不被墓碑当 duplicate）。
  const rebuilt = await store.create(task({ requestId: 'sd-a', task: 'rebuilt after soft delete' }))
  assert.equal(rebuilt.duplicate, false)
  assert.notEqual(rebuilt.task.id, a.id)
  assert.deepEqual((await store.list()).map(row => row.id), [b.id, rebuilt.task.id])
  // 墓碑 id 不可复用。
  await assert.rejects(() => store.create(task({ id: a.id, requestId: 'sd-reuse-id' })), /already exists/)
})

test('1.11.0 remove is a manual soft delete visible in trash and restorable', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const created = (await store.create(task({ requestId: 'remove-manual' }))).task
  await store.update(created.id, { status: 'failed', notificationStatus: 'none' })
  const before = await store.replayTaskEvents({ limit: 500 })
  const removed = await store.remove(created.id, ['failed'], (await store.list())[0].updatedAt)
  assert.equal(removed.changed, true)
  assert.equal((await store.list()).length, 0)
  const after = await store.replayTaskEvents({ limit: 500 })
  assert.deepEqual(after.events, before.events)
  assert.equal(after.latestSeq, before.latestSeq)
  assert.deepEqual(after.deletedTaskIds, [created.id])
  const trash = await store.listTrash()
  assert.equal(trash.total, 1)
  assert.match(trash.batches[0].batchId, /^manual-/)
  assert.equal(trash.batches[0].items[0].status, 'failed')
  const restored = await store.restoreArchiveTasks({ taskId: created.id })
  assert.equal(restored.restored, 1)
  assert.equal((await store.list()).length, 1)
  assert.equal((await store.list())[0].id, created.id)
})

test('1.11.0 startup recovery skips tombstones and validateState rejects malformed deletion markers', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  await seedTerminal(store, { id: 'collab-tomb-recover', requestId: 'tomb-recover' })
  const { plan } = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW })
  await store.cleanupArchiveTasks(plan)
  const raw = JSON.parse(await readFile(file, 'utf8'))
  const tomb = raw.tasks.find(row => row.id === 'collab-tomb-recover')
  tomb.status = 'dispatched'
  tomb.notificationStatus = 'sending'
  const eventsBefore = JSON.stringify(await readEventLog(store))
  const seqBefore = raw.eventSequence
  await writeFile(file, JSON.stringify(raw), 'utf8')
  const reopened = new TaskStore(file)
  await reopened.init()
  const state = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(state.tasks.find(row => row.id === 'collab-tomb-recover').status, 'dispatched')
  assert.equal(state.tasks.find(row => row.id === 'collab-tomb-recover').notificationStatus, 'sending')
  assert.equal(JSON.stringify(await readEventLog(reopened)), eventsBefore)
  assert.equal(state.eventSequence, seqBefore)
  assert.equal((await reopened.list()).length, 0)
  assert.equal((await reopened.listTrash(NOW)).total, 1)

  // 三字段同进同退 / 合法时间 / 同批 deletedAt 相同。
  for (const mutate of [
    row => { delete row.deletedBy },
    row => { row.deletedAt = 'not-a-date' },
    row => { row.deletedBy = '' },
    row => { row.deletedBatchId = 'x'.repeat(129) },
  ]) {
    const bad = JSON.parse(JSON.stringify(raw))
    mutate(bad.tasks.find(row => row.id === 'collab-tomb-recover'))
    await writeFile(file, JSON.stringify(bad), 'utf8')
    await assert.rejects(() => new TaskStore(file).init(), /deletion marker/)
  }
  const mixed = JSON.parse(JSON.stringify(raw))
  const other = mixed.tasks.find(row => row.id === 'collab-tomb-recover')
  other.deletedBatchId = 'other-batch'
  mixed.tasks.push({ ...other, id: 'collab-tomb-other', deletedBatchId: 'other-batch', deletedAt: '2026-01-01T00:00:00.000Z' })
  await writeFile(file, JSON.stringify(mixed), 'utf8')
  await assert.rejects(() => new TaskStore(file).init(), /deletion batch timestamp mismatch/)
})

test('1.11.0 a second archive cleanup with existing tombstones does not conflict', async t => {
  const file = path.join(await withTemp(t), 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  await seedTerminal(store, { id: 'collab-twice-a', requestId: 'twice-a' })
  await seedTerminal(store, { id: 'collab-twice-b', requestId: 'twice-b', status: 'failed' })
  const first = planArchiveCleanup(await store.list(), { scope: { kind: 'statuses', statuses: ['completed'] }, now: NOW }).plan
  const firstReceipt = await store.cleanupArchiveTasks({ ...first, candidates: first.candidates.filter(row => row.id === 'collab-twice-a'), expectedCount: 1 })
  assert.equal(firstReceipt.removed, 1)
  const second = planArchiveCleanup(await store.list(), { scope: { kind: 'all' }, now: NOW }).plan
  assert.deepEqual(second.candidates.map(row => row.id), ['collab-twice-b'])
  const secondReceipt = await store.cleanupArchiveTasks(second)
  assert.equal(secondReceipt.removed, 1)
  assert.equal((await store.list()).length, 0)
  assert.equal((await store.listTrash(NOW)).total, 2)
})

test('1.11.0 init does not persist startup recovery when legacy trash migration validation fails', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const live = (await store.create(task({ requestId: 'live-disp', id: 'collab-live-dispatched' }))).task
  await store.update(live.id, { status: 'dispatched' })
  const rawTasks = await readFile(file, 'utf8')
  const parsed = JSON.parse(rawTasks)
  const snapshot = JSON.parse(JSON.stringify(parsed.tasks[0]))
  snapshot.id = 'collab-legacy-clash'
  snapshot.requestId = 'legacy-clash'
  delete snapshot.requestFingerprint
  snapshot.sequence = parsed.tasks[0].sequence
  const trashText = JSON.stringify({
    version: 1,
    batches: [{
      batchId: 'legacy-clash-batch', taskIds: ['collab-legacy-clash'],
      deletedAt: new Date(NOW).toISOString(), retainedUntil: new Date(NOW + 7 * 24 * 60 * 60 * 1000).toISOString(),
      items: [{ taskId: 'collab-legacy-clash', expectedUpdatedAt: snapshot.updatedAt, expectedStatus: snapshot.status, expectedNotificationStatus: snapshot.notificationStatus, expectedStopRequestedAt: null, snapshot }],
    }],
  })
  await writeFile(file, rawTasks, 'utf8')
  await writeFile(store.trashFilePath, trashText, 'utf8')

  const conflict = new TaskStore(file)
  await assert.rejects(() => conflict.init(), /legacy trash migration failed: task .* sequence conflicts/)
  assert.equal(await readFile(file, 'utf8'), rawTasks, 'tasks.json bytes unchanged after failed migration (no recovery write)')
  assert.equal(await readFile(store.trashFilePath, 'utf8'), trashText, 'trash.json bytes unchanged after failed migration')
  await assert.rejects(() => conflict.list(), /not initialized/)
  await assert.rejects(() => conflict.listTrash(), /not initialized/)
  assert.equal(conflict.getActiveGrant('session-worker'), undefined)

  // 非法 trash 同样不得先落盘 recovery。
  const invalidTrash = JSON.stringify({ version: 2, batches: [] })
  await writeFile(store.trashFilePath, invalidTrash, 'utf8')
  const broken = new TaskStore(file)
  await assert.rejects(() => broken.init(), /trash/)
  assert.equal(await readFile(file, 'utf8'), rawTasks)
  assert.equal(await readFile(store.trashFilePath, 'utf8'), invalidTrash)
  await assert.rejects(() => broken.list(), /not initialized/)

  // 清理非法 trash 后 init 成功：recovery 生效并发布投影（任务变 delivery-unknown → 仍是 active grant）。
  await rm(store.trashFilePath)
  const ok = new TaskStore(file)
  const state = await ok.init()
  assert.equal(state.tasks.find(row => row.id === live.id).status, 'delivery-unknown')
  assert.equal(ok.getActiveGrant('session-worker').kind, 'active')
})

test('1.12.0 taskEvents live in task-events.jsonl, not tasks.json, and replay/snapshotRead survive reopen', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const created = (await store.create(task({ requestId: 'ev-a' }))).task
  await store.update(created.id, { status: 'completed', notificationStatus: 'consumed' })
  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(Object.hasOwn(persisted, 'taskEvents'), false)
  assert.ok(persisted.eventSequence > 0)
  const events = await readEventLog(store)
  assert.equal(events.length, persisted.eventSequence)
  assert.deepEqual(events.map(event => event.seq), Array.from({ length: events.length }, (_, index) => index + 1))
  assert.equal(store.eventsFilePath, path.join(dir, 'task-events.jsonl'))
  const replay = await store.replayTaskEvents({ limit: 500 })
  assert.deepEqual(replay.events, events)
  const snap = await store.snapshotRead()
  assert.equal(snap.tasks.find(row => row.id === created.id).lastEventSeq, events.at(-1).seq)
  const reopened = new TaskStore(file)
  await reopened.init()
  assert.deepEqual((await reopened.replayTaskEvents({ limit: 500 })).events, events)
  assert.deepEqual(await readEventLog(reopened), events)
  assert.equal((await reopened.snapshotRead()).tasks.find(row => row.id === created.id).lastEventSeq, events.at(-1).seq)
})

test('1.12.0 event log tail (torn half line, extra line, skipped seq) is trimmed on init while committed corruption fails closed', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  await store.create(task({ requestId: 'tail-a' }))
  const committed = await readEventLog(store)
  const rawText = await readFile(store.eventsFilePath, 'utf8')
  // 撕裂半行
  await writeFile(store.eventsFilePath, rawText + '{"seq":', 'utf8')
  const t1 = new TaskStore(file); await t1.init()
  assert.deepEqual(await readEventLog(t1), committed)
  assert.equal(await readFile(store.eventsFilePath, 'utf8'), rawText)
  // 多余完整行（seq = n+1，已超出 eventSequence）
  const extra = { seq: committed.length + 1, taskId: 'collab-ghost', type: 'task.progress', at: new Date().toISOString(), data: { summary: 'x' } }
  await writeFile(store.eventsFilePath, rawText + JSON.stringify(extra) + '\n', 'utf8')
  const t2 = new TaskStore(file); await t2.init()
  assert.deepEqual(await readEventLog(t2), committed)
  // 跳号行
  const skipped = { ...extra, seq: committed.length + 5 }
  await writeFile(store.eventsFilePath, rawText + JSON.stringify(skipped) + '\n', 'utf8')
  const t3 = new TaskStore(file); await t3.init()
  assert.deepEqual(await readEventLog(t3), committed)

  // committed 范围内损坏 → fail-closed。
  const lines = rawText.trim().split('\n')
  const corrupted = JSON.stringify({ ...JSON.parse(lines[0]), seq: 99 })
  await writeFile(store.eventsFilePath, [corrupted, ...lines.slice(1)].join('\n') + '\n', 'utf8')
  const broken = new TaskStore(file)
  await assert.rejects(() => broken.init(), /corrupt|missing committed/)
  await assert.rejects(() => broken.list(), /not initialized/)

  // eventSequence > 0 但事件文件缺失 → fail-closed。
  await writeFile(store.eventsFilePath, rawText, 'utf8')
  await rm(store.eventsFilePath)
  await assert.rejects(() => new TaskStore(file).init(), /missing committed events/)

  // tasks.json 不存在（E=0）而事件文件非空 → 全部视为未提交尾巴裁为空。
  const dir2 = await withTemp(t)
  const file2 = path.join(dir2, 'tasks.json')
  const events2 = path.join(dir2, 'task-events.jsonl')
  await writeFile(events2, rawText, 'utf8')
  const orphan = new TaskStore(file2)
  await orphan.init()
  assert.deepEqual((await orphan.replayTaskEvents({ limit: 500 })).events, [])
  assert.equal(await readFile(events2, 'utf8'), '')
})

test('1.12.0 tasks.json write failure rolls back the event file and keeps lastEventSeq unchanged; faulted log rejects writes until restart', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const a = (await store.create(task({ requestId: 'rb-a' }))).task
  const tasksText = await readFile(file, 'utf8')
  const eventsBefore = await readFile(store.eventsFilePath, 'utf8')
  const snapBefore = await store.snapshotRead()
  const replayBefore = await store.replayTaskEvents({ limit: 500 })
  await rm(file); await mkdir(file)
  await assert.rejects(() => store.create(task({ requestId: 'rb-b' })))
  assert.equal(await readFile(store.eventsFilePath, 'utf8'), eventsBefore)
  assert.deepEqual(await store.snapshotRead(), snapBefore)
  assert.deepEqual((await store.replayTaskEvents({ limit: 500 })).events, replayBefore.events)
  // 恢复 tasks.json 后可正常提交：lastEventSeq 才推进，事件 seq 连续。
  await rm(file, { recursive: true, force: true })
  await writeFile(file, tasksText, 'utf8')
  const b = (await store.create(task({ requestId: 'rb-b' }))).task
  const snapAfter = await store.snapshotRead()
  assert.equal(snapAfter.tasks.find(row => row.id === a.id).lastEventSeq, snapBefore.tasks.find(row => row.id === a.id).lastEventSeq)
  assert.ok(snapAfter.tasks.find(row => row.id === b.id).lastEventSeq > snapBefore.latestSeq)
  const eventsAfter = await readEventLog(store)
  assert.deepEqual(eventsAfter.map(event => event.seq), Array.from({ length: eventsAfter.length }, (_, index) => index + 1))
  assert.deepEqual(eventsAfter.slice(0, replayBefore.events.length), replayBefore.events)

  // faulted：事件文件残留尾巴且只读 → 追加前裁剪失败 → 标记 faulted；恢复写权限后仍拒绝，重启 init 修剪恢复。
  const dir3 = await withTemp(t)
  const file3 = path.join(dir3, 'tasks.json')
  const store3 = new TaskStore(file3)
  await store3.init()
  const c = (await store3.create(task({ requestId: 'fault-a' }))).task
  const raw3 = await readFile(store3.eventsFilePath, 'utf8')
  await writeFile(store3.eventsFilePath, raw3 + '{"seq":', 'utf8')
  await chmod(store3.eventsFilePath, 0o444)
  await assert.rejects(() => store3.transition(c.id, ['queued'], { status: 'cancelled' }), /faulted; restart required/)
  await chmod(store3.eventsFilePath, 0o666)
  await assert.rejects(() => store3.transition(c.id, ['queued'], { status: 'cancelled' }), /faulted; restart required/)
  assert.equal((await store3.list()).find(row => row.id === c.id).status, 'queued')
  const recovered = new TaskStore(file3)
  await recovered.init()
  assert.equal((await recovered.list()).find(row => row.id === c.id).status, 'queued')
  const committed = raw3.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(await readEventLog(recovered), committed)
  const next = await recovered.transition(c.id, ['queued'], { status: 'cancelled' })
  assert.equal(next.changed, true)
  const events = await readEventLog(recovered)
  assert.deepEqual(events.map(event => event.seq), Array.from({ length: events.length }, (_, index) => index + 1))
  assert.equal(events.length, committed.length + 1)
})

test('1.12.0 init writes nothing when legacy embedded taskEvents migration fails validation (B-1 preserved)', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const live = (await store.create(task({ requestId: 'emb-a', id: 'collab-emb-a' }))).task
  await store.update(live.id, { status: 'dispatched' })
  const embeddedEvents = await readEventLog(store)
  const legacy = JSON.parse(await readFile(file, 'utf8'))
  legacy.taskEvents = embeddedEvents
  legacy.eventSequence = embeddedEvents.length
  const legacyText = JSON.stringify(legacy)
  await writeFile(file, legacyText, 'utf8')
  await rm(store.eventsFilePath)
  const trashText = JSON.stringify({ version: 2, batches: [] })
  await writeFile(store.trashFilePath, trashText, 'utf8')

  const blocked = new TaskStore(file)
  await assert.rejects(() => blocked.init(), /trash/)
  assert.equal(await readFile(file, 'utf8'), legacyText)
  assert.equal(await readFile(store.trashFilePath, 'utf8'), trashText)
  assert.equal(await readFile(store.eventsFilePath, 'utf8').then(() => 'exists', error => error.code), 'ENOENT')
  await assert.rejects(() => blocked.list(), /not initialized/)

  // 清掉非法 trash：迁移成功（内嵌事件迁入文件、tasks.json 剥离数组、recovery 生效）；eventSequence > lastSeq 规范化为 lastSeq。
  await rm(store.trashFilePath)
  const normalized = JSON.parse(legacyText)
  normalized.eventSequence = embeddedEvents.length + 7
  await writeFile(file, JSON.stringify(normalized), 'utf8')
  const ok = new TaskStore(file)
  const state = await ok.init()
  assert.equal(state.eventSequence, embeddedEvents.length + 1)
  assert.equal(state.tasks.find(row => row.id === live.id).status, 'delivery-unknown')
  assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'taskEvents'), false)
  const migrated = await readEventLog(ok)
  assert.deepEqual(migrated.slice(0, embeddedEvents.length), embeddedEvents)
  assert.equal(migrated.at(-1).type, 'task.delivery-unknown')
  assert.equal(migrated.at(-1).seq, embeddedEvents.length + 1)
  assert.equal(state.eventSequence, embeddedEvents.length + 1)
  const again = new TaskStore(file)
  await again.init()
  assert.deepEqual(await readEventLog(again), migrated)
})

test('1.12.1 embedded event log with historical seq gaps migrates, and gapped event files load', async t => {
  const dir = await withTemp(t)
  const file = path.join(dir, 'tasks.json')
  const store = new TaskStore(file)
  await store.init()
  const a = (await store.create(task({ requestId: 'gap-a' }))).task
  await store.update(a.id, { status: 'completed', notificationStatus: 'consumed' })
  const events = await readEventLog(store)
  assert.deepEqual(events.map(event => event.seq), Array.from({ length: events.length }, (_, index) => index + 1))
  assert.ok(events.length >= 3)
  // 模拟历史裁剪：中间少一条，末尾 seq 仍等于 eventSequence。
  const gapped = events.filter((event, index) => index !== 1)
  const legacy = JSON.parse(await readFile(file, 'utf8'))
  legacy.taskEvents = gapped
  legacy.eventSequence = events.at(-1).seq
  await writeFile(file, JSON.stringify(legacy), 'utf8')
  await rm(store.eventsFilePath)
  const migrated = new TaskStore(file)
  const state = await migrated.init()
  assert.equal(state.eventSequence, events.at(-1).seq)
  assert.deepEqual((await readEventLog(migrated)).map(event => event.seq), gapped.map(event => event.seq))
  assert.deepEqual((await migrated.replayTaskEvents({ limit: 500 })).events.map(event => event.seq), gapped.map(event => event.seq))
  assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'taskEvents'), false)
  // 重开走事件文件解析：跳号仍被接受（严格递增即可）。
  const reopened = new TaskStore(file)
  await reopened.init()
  assert.deepEqual((await readEventLog(reopened)).map(event => event.seq), gapped.map(event => event.seq))
  // 新提交从 eventSequence+1 起连续追加。
  const base = events.at(-1).seq
  await reopened.create(task({ requestId: 'gap-b' }))
  const all = await readEventLog(reopened)
  assert.deepEqual(all.map(event => event.seq), [...gapped.map(event => event.seq), base + 1, base + 2])
  assert.equal((await reopened.replayTaskEvents({ after: base })).events.length, 2)

  // 事件文件缺最后一条已提交事件（seq < eventSequence）→ fail-closed。
  const text = await readFile(reopened.eventsFilePath, 'utf8')
  const lines = text.trim().split('\n')
  await writeFile(reopened.eventsFilePath, lines.slice(0, -1).join('\n') + '\n', 'utf8')
  const truncated = new TaskStore(file)
  await assert.rejects(() => truncated.init(), /missing committed events/)
  await assert.rejects(() => truncated.list(), /not initialized/)
  await writeFile(reopened.eventsFilePath, text, 'utf8')
})
