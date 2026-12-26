import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeSessionApi, publicTaskSnapshot, TASK_READ_API_VERSION } from '../session-api.js'

test('public task read returns safe role/access metadata and final structured artifacts/checks', () => {
  const task = {
    id: 'task-public-1', status: 'completed', requesterId: 'session-a', targetSessionId: 'session-b',
    task: '实现', acceptance: '测试', repoPath: 'D:\\repo', accessMode: 'write', writeScopes: ['src'],
    origin: 'spawn', collabRoleId: 'custom.architect', roleLabel: '架构', titlePrefix: '同砚·架构：', agentPresetId: 'standard',
    roleTag: 'jingwei:architect', modelRoute: { provider: 'p', model: 'm', reasoningEffort: 'high' }, phase: 'check',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:01:00Z', completedAt: '2026-01-01T00:02:00Z',
    rolePolicy: 'secret role prompt', events: [{ type: 'review', text: 'private' }], review: { workspace: 'D:\\repo' },
    result: {
      summary: '完成', changedFiles: ['src/a.js'], openIssues: ['注意'],
      artifacts: [{ kind: 'report', title: '报告', path: 'report.md', metadata: { ok: true } }],
      checks: [{ name: 'npm test', status: 'passed', command: 'npm test', exitCode: 0 }],
    },
  }
  const snapshot = publicTaskSnapshot(task)
  assert.equal(snapshot.id, 'task-public-1')
  assert.equal(snapshot.collabRoleId, 'custom.architect')
  assert.equal(snapshot.roleTag, 'jingwei:architect')
  assert.deepEqual(snapshot.modelRoute, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.deepEqual(snapshot.accessMode, 'write')
  assert.deepEqual(snapshot.writeScopes, ['src'])
  assert.equal(snapshot.result.summary, '完成')
  assert.deepEqual(snapshot.result.changedFiles, ['src/a.js'])
  assert.deepEqual(snapshot.result.openIssues, ['注意'])
  assert.deepEqual(snapshot.result.artifacts, [{ kind: 'report', title: '报告', path: 'report.md', metadata: { ok: true } }])
  assert.deepEqual(snapshot.result.checks, [{ name: 'npm test', status: 'passed', command: 'npm test', exitCode: 0 }])
  assert.equal(Object.hasOwn(snapshot, 'rolePolicy'), false)
  assert.equal(Object.hasOwn(snapshot, 'events'), false)
  assert.equal(Object.hasOwn(snapshot, 'review'), false)
  assert.equal(publicTaskSnapshot(null), null)
  assert.equal(publicTaskSnapshot({}), null)
  assert.throws(() => publicTaskSnapshot({ ...task, task: { injected: true } }), /stored task task is invalid/)
  assert.throws(() => publicTaskSnapshot({ ...task, acceptance: ['x'] }), /stored task acceptance is invalid/)
  assert.throws(() => publicTaskSnapshot({ ...task, status: '' }), /stored task status is invalid/)
  assert.throws(() => publicTaskSnapshot({ ...task, task: 'x'.repeat(24001) }), /stored task task is invalid/)
  const longAcceptance = publicTaskSnapshot({ ...task, acceptance: 'y'.repeat(24000) })
  assert.equal(longAcceptance.acceptance.length, 24000)
  assert.equal(publicTaskSnapshot({ ...task, acceptance: 'z'.repeat(4001) }).acceptance.length, 4001)
  const longTaskText = publicTaskSnapshot({ ...task, task: 'w'.repeat(24000) })
  assert.equal(longTaskText.task.length, 24000)
  assert.throws(() => publicTaskSnapshot({ ...task, acceptance: 'y'.repeat(24001) }), /stored task acceptance is invalid/)
})

test('describeSessionApi advertises versioned tasks.get separately from global taskEvents replay', () => {
  const described = describeSessionApi()
  assert.equal(described.tasks.version, TASK_READ_API_VERSION)
  assert.match(described.tasks.access, /sessionCollab\.sessionApi\.tasks\.get/)
  assert.match(described.tasks.returns, /artifacts\/checks/)
  assert.equal(described.tasks.version, 1)
  assert.equal(described.taskEvents.version, 1)
  assert.deepEqual(described.roleSessions.displayMetadata.fields, ['roleLabel', 'titlePrefix'])
  assert.equal(described.roleSessions.displayMetadata.optional, true)
  assert.equal(described.delegateRoleTag.version, 1)
  assert.equal(described.delegateRoleTag.optional, true)
  assert.equal(described.delegateRoleTag.field, 'roleTag')
})
