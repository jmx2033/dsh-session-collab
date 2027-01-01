import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyTask, fingerprintTaskPayload, normalizeAccessControl, relationshipKey, taskStats } from '../collaboration.js'
import { ACTIVE_TASK_STATES, NOTICE_TERMINAL_STATES, SNAPSHOT_ACTIVE_STATUSES, TASK_STATES, isActiveGrantTask } from '../task-states.js'

const task = (id, status, notificationStatus = 'none', extra = {}) => ({
  id,
  requesterId: 'session-origin',
  targetSessionId: 'session-review',
  status,
  notificationStatus,
  ...extra,
})

test('relationship keys use requester and target, isolating tasks without a target', () => {
  assert.equal(relationshipKey(task('collab-a', 'completed')), '["session-origin","session-review"]')
  assert.equal(relationshipKey({ ...task('collab-a', 'completed'), targetSessionId: '' }), '["session-origin","collab-a"]')
  assert.notEqual(
    relationshipKey({ ...task('collab-a', 'completed'), targetSessionId: '' }),
    relationshipKey({ ...task('collab-b', 'completed'), targetSessionId: '' }),
  )
})

test('only settled completed or cancelled tasks enter history; attention is separate', () => {
  for (const status of ['queued', 'dispatching', 'dispatched']) {
    assert.deepEqual(classifyTask(task(status, status)), { isHistory: false, needsAttention: false })
  }
  for (const notificationStatus of ['sending', 'pending', 'unknown', 'failed']) {
    assert.deepEqual(classifyTask(task(notificationStatus, 'completed', notificationStatus)), {
      isHistory: false,
      needsAttention: true,
    })
  }
  assert.deepEqual(classifyTask(task('done', 'completed', 'consumed'), {
    moveCompletedToHistory: false,
  }), { isHistory: false, needsAttention: false })
  assert.deepEqual(classifyTask(task('cancelled', 'cancelled')), { isHistory: true, needsAttention: false })
  assert.deepEqual(classifyTask(task('stopped', 'stopped')), { isHistory: true, needsAttention: false })
  assert.deepEqual(classifyTask(task('stopped', 'stopped'), { moveCancelledToHistory: false }), { isHistory: false, needsAttention: false })
  for (const status of ['failed', 'delivery-unknown', 'future-status']) {
    assert.deepEqual(classifyTask(task(status, status)), { isHistory: false, needsAttention: true })
  }
})

test('statistics count completed tasks by the local calendar day and separate normal work', () => {
  const now = new Date(2026, 11, 15, 9, 20, 48)
  const today = new Date(2026, 11, 15, 0, 5)
  const yesterday = new Date(2026, 11, 14, 23, 59)
  const tasks = [
    task('queued', 'queued'),
    task('dispatched', 'dispatched'),
    task('pending', 'completed', 'pending', { completedAt: today.toISOString() }),
    task('unknown-notice', 'completed', 'unknown', { completedAt: today.toISOString() }),
    task('failed-notice', 'completed', 'failed', { completedAt: today.toISOString() }),
    task('done-today', 'completed', 'consumed', { completedAt: today.toISOString() }),
    task('done-yesterday', 'completed', 'consumed', { completedAt: yesterday.toISOString() }),
    task('updated-only', 'completed', 'consumed', { updatedAt: today.toISOString() }),
    task('result-event-today', 'completed', 'consumed', {
      updatedAt: yesterday.toISOString(),
      events: [{ type: 'result', at: today.toISOString() }],
    }),
    task('last-valid-event', 'completed', 'consumed', {
      events: [
        { type: 'result', at: today.toISOString() },
        { type: 'completed', at: 'not-a-date', createdAt: 'also-not-a-date' },
      ],
    }),
    task('created-at-event', 'completed', 'consumed', {
      events: [{ type: 'completed', createdAt: today.toISOString() }],
    }),
    task('cancelled', 'cancelled'),
    task('failed', 'failed'),
    task('uncertain', 'delivery-unknown'),
    task('future', 'future-status'),
  ]
  assert.deepEqual(taskStats(tasks, {}, now), {
    total: 15,
    relationships: 1,
    pinned: 0,
    current: 8,
    history: 7,
    needsAttention: 6,
    completed: 9,
    completedToday: 7,
    cancelled: 1,
    failed: 1,
  })
})

test('access scopes normalize safely and preserve legacy read fingerprints', () => {
  const legacy = { targetSessionId: 'session-review', repoPath: 'D:\\repo', task: 'Change', acceptance: 'Check' }
  assert.deepEqual(normalizeAccessControl(), { accessMode: 'read', writeScopes: [] })
  assert.deepEqual(normalizeAccessControl('read', []), { accessMode: 'read', writeScopes: [] })
  assert.equal(fingerprintTaskPayload(legacy), JSON.stringify(legacy))
  assert.equal(fingerprintTaskPayload({ ...legacy, accessMode: 'read', writeScopes: [] }), JSON.stringify(legacy))

  const write = { ...legacy, accessMode: 'write', writeScopes: ['src/z.js', 'src/a.js', 'src/a.js'] }
  assert.deepEqual(normalizeAccessControl(write.accessMode, write.writeScopes), {
    accessMode: 'write', writeScopes: ['src/a.js', 'src/z.js'],
  })
  assert.equal(fingerprintTaskPayload(write), fingerprintTaskPayload({ ...write, writeScopes: ['src/a.js', 'src/z.js'] }))
  assert.notEqual(fingerprintTaskPayload(write), fingerprintTaskPayload(legacy))
  const roleSpawn = { ...legacy, collabRoleId: 'review' }
  assert.notEqual(fingerprintTaskPayload(roleSpawn), fingerprintTaskPayload(legacy))
  assert.equal(fingerprintTaskPayload(roleSpawn), fingerprintTaskPayload({ ...roleSpawn }))
  const tagged = { ...legacy, roleTag: 'jingwei:architect' }
  assert.notEqual(fingerprintTaskPayload(tagged), fingerprintTaskPayload(legacy))
  assert.notEqual(fingerprintTaskPayload({ ...tagged, roleTag: 'jingwei:reviewer' }), fingerprintTaskPayload(tagged))

  assert.throws(() => normalizeAccessControl('read', ['src/file.js']), /read.*empty/)
  assert.throws(() => normalizeAccessControl('write', []), /write.*scope/)
  assert.throws(() => normalizeAccessControl('write'), /write.*scope/)
  assert.throws(() => normalizeAccessControl('other', []), /accessMode/)
  for (const scope of ['.', '../outside', 'src/../outside', '/etc/passwd', 'D:\\repo\\src', 'src/*', 'src/\u0000bad']) {
    assert.throws(() => normalizeAccessControl('write', [scope]), /writeScopes/)
  }
})

test('1.9.0 single source of truth for task state sets and active grant predicate', () => {
  assert.deepEqual([...TASK_STATES].sort(), ['cancelled', 'completed', 'delivery-unknown', 'dispatched', 'dispatching', 'failed', 'queued', 'stopped'])
  assert.deepEqual([...ACTIVE_TASK_STATES].sort(), ['delivery-unknown', 'dispatched', 'dispatching'])
  assert.deepEqual([...NOTICE_TERMINAL_STATES].sort(), ['cancelled', 'completed', 'stopped'])
  assert.deepEqual([...SNAPSHOT_ACTIVE_STATUSES].sort(), ['delivery-unknown', 'dispatched', 'dispatching', 'modifying', 'queued', 'reviewing', 'stop-requested'])
  assert.equal(isActiveGrantTask({ status: 'delivery-unknown' }), true)
  assert.equal(isActiveGrantTask({ status: 'delivery-unknown', acknowledgedAt: '2026-12-31T00:00:00.000Z' }), false)
  assert.equal(isActiveGrantTask({ status: 'stopped' }), false)
  for (const status of TASK_STATES) {
    const row = task(`state-${status}`, status, 'consumed')
    const expected = classifyTask(row, { moveCancelledToHistory: false })
    assert.equal(expected.needsAttention, ['failed', 'delivery-unknown'].includes(status), status)
    assert.equal(expected.isHistory, status === 'completed', status)
  }
})
