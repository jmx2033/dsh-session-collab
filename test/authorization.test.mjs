import test from 'node:test'
import assert from 'node:assert/strict'
import { buildActiveIndex } from '../authorization.js'

const repoPath = 'D:\\repo'
const base = {
  id: 'collab-a', requesterId: 'session-requester', targetSessionId: 'session-worker',
  status: 'dispatched', repoPath, task: 'edit', acceptance: 'check', accessMode: 'write', writeScopes: ['src'],
  readOnlyReferenceRoots: ['D:\\ref'],
}

test('buildActiveIndex derives a normalized active grant per target', () => {
  const grant = buildActiveIndex([base]).get('session-worker')
  assert.equal(grant.kind, 'active')
  assert.equal(grant.taskId, 'collab-a')
  assert.equal(grant.accessMode, 'write')
  assert.deepEqual(grant.writeScopes, ['src'])
  assert.deepEqual(grant.readOnlyReferenceRoots, ['D:\\ref'])
  assert.equal(typeof grant.authorizationRevision, 'string')
  assert.equal(buildActiveIndex([base]).get('session-other'), undefined)
})

test('buildActiveIndex keeps legacy review read-only and spawn review writable', () => {
  const legacy = buildActiveIndex([{ ...base, origin: 'legacy-review', taskKind: 'review' }]).get('session-worker')
  assert.equal(legacy.accessMode, 'read')
  assert.deepEqual(legacy.writeScopes, [])
  const spawn = buildActiveIndex([{ ...base, origin: 'spawn', taskKind: 'review' }]).get('session-worker')
  assert.equal(spawn.accessMode, 'write')
  assert.deepEqual(spawn.writeScopes, ['src'])
})

test('buildActiveIndex marks unknown status, conflicting actives and bad access as invalid/conflict', () => {
  assert.deepEqual(buildActiveIndex([{ ...base, status: 'weird' }]).get('session-worker'), { kind: 'invalid', reason: 'unknown-task-status' })
  const conflict = buildActiveIndex([base, { ...base, id: 'collab-b' }]).get('session-worker')
  assert.equal(conflict.kind, 'conflict')
  assert.deepEqual(conflict.taskIds, ['collab-a', 'collab-b'])
  const badAccess = buildActiveIndex([{ ...base, accessMode: 'write', writeScopes: [] }]).get('session-worker')
  assert.equal(badAccess.kind, 'invalid')
  assert.equal(buildActiveIndex([{ ...base, status: 'completed' }]).get('session-worker'), null)
})

test('authorizationRevision ignores non-authorization changes and follows access changes', () => {
  const first = buildActiveIndex([base]).get('session-worker')
  const progressed = buildActiveIndex([{ ...base, status: 'dispatching', lastMutationRevision: 7, stopRequestedAt: '2026-12-01T00:00:00.000Z' }]).get('session-worker')
  assert.equal(progressed.authorizationRevision, first.authorizationRevision)
  const rescoped = buildActiveIndex([{ ...base, writeScopes: ['src', 'docs'] }]).get('session-worker')
  assert.notEqual(rescoped.authorizationRevision, first.authorizationRevision)
  const acknowledged = buildActiveIndex([{ ...base, status: 'delivery-unknown', acknowledgedAt: '2026-12-01T00:00:00.000Z' }]).get('session-worker')
  assert.equal(acknowledged, null)
})

test('1.11.0 buildActiveIndex ignores soft-deleted tombstones entirely', () => {
  const tomb = { ...base, status: 'delivery-unknown', deletedAt: '2026-12-30T00:00:00.000Z', deletedBy: 'stale-cleanup', deletedBatchId: 'stale-1' }
  assert.equal(buildActiveIndex([tomb]).get('session-worker'), undefined)
  const bad = { ...base, status: 'weird', deletedAt: '2026-12-30T00:00:00.000Z', deletedBy: 'manual', deletedBatchId: 'manual-1' }
  assert.equal(buildActiveIndex([bad]).get('session-worker'), undefined)
  const live = buildActiveIndex([base, { ...base, id: 'collab-b', status: 'completed', deletedAt: '2026-12-30T00:00:00.000Z', deletedBy: 'archive-cleanup', deletedBatchId: 'cleanup-1' }]).get('session-worker')
  assert.equal(live.kind, 'active')
  assert.equal(live.taskId, 'collab-a')
})
