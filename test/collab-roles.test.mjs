import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  COLLAB_ROLE_IDS,
  COLLAB_TITLE_LIMIT,
  buildCollabSessionTitle,
  describeTaskRole,
  getBuiltinCollabRole,
  listBuiltinCollabRoles,
  collabRolePolicy,
  normalizeCollabRoleId,
  resolveCollabSpawnAccess,
} from '../collab-roles.js'

test('v1.3 built-in roles expose stable ids, prefixes, defaults and policies', () => {
  assert.deepEqual(COLLAB_ROLE_IDS, ['review', 'develop', 'research', 'verify', 'docs'])
  assert.deepEqual(listBuiltinCollabRoles().map(role => [role.id, role.label, role.titlePrefix, role.defaultAccessMode, role.defaultAgentPreset]), [
    ['review', '审查', '同砚·审查：', 'read', 'dsh-stack'],
    ['develop', '开发', '同砚·开发：', 'write', 'dsh-stack'],
    ['research', '调研', '同砚·调研：', 'read', 'standard'],
    ['verify', '验证', '同砚·验证：', 'read', 'standard'],
    ['docs', '文档', '同砚·文档：', 'write', 'standard'],
  ])
  for (const role of listBuiltinCollabRoles()) assert.match(role.policy, /\S/)
  assert.equal(getBuiltinCollabRole('develop').fallbackAgentPreset, 'standard')
  assert.throws(() => normalizeCollabRoleId('custom.unknown'), /collabRoleId/)
  assert.throws(() => getBuiltinCollabRole('__proto__'), /unknown collab role/)
})

test('new-session title uses the task summary first and clean markdown', () => {
  assert.equal(buildCollabSessionTitle('review', '**修复** 设置页 `加载`\n细节', '旧标题', 'session-1', 'D:\\repo'), '同砚·审查：修复 设置页 加载')
  assert.equal(buildCollabSessionTitle('develop', '', '旧标题', 'session-1', 'D:\\repo'), '同砚·开发：旧标题')
  assert.equal(buildCollabSessionTitle('research', '', '', 'session-1', 'D:\\repo\\project'), '同砚·调研：project')
  assert.equal(buildCollabSessionTitle('research', '', '', 'session-1', ''), '同砚·调研：session-1')
  assert.equal(buildCollabSessionTitle('verify', '运行检查', '', 'session-1', ''), '同砚·验证：运行检查')
  assert.equal(buildCollabSessionTitle('docs', '更新文档', '', 'session-1', ''), '同砚·文档：更新文档')
  assert.equal(buildCollabSessionTitle('review', '', '（你的上下文非常宝贵，因此', 'session-1', ''), '同砚·调研：session-1'.replace('调研', '审查'))
})

test('title truncation keeps the complete prefix and respects 56 Unicode code points', () => {
  const title = buildCollabSessionTitle('develop', '修复'.repeat(80), '', 'session-1', '')
  assert.equal([...title].length, COLLAB_TITLE_LIMIT)
  assert.ok(title.startsWith('同砚·开发：'))
  assert.ok(title.endsWith('…'))
  const exactLimit = buildCollabSessionTitle('research', 'a'.repeat(50), '', 'session-1', '')
  assert.equal([...exactLimit].length, 56)
})

test('role policies match final access for all roles without contradictory read-only text', () => {
  for (const role of COLLAB_ROLE_IDS) {
    const readPolicy = collabRolePolicy(role, 'read')
    const writePolicy = collabRolePolicy(role, 'write')
    assert.match(readPolicy, /只读/)
    assert.doesNotMatch(readPolicy, /可写|授予 write/)
    assert.match(writePolicy, /写|write/)
    assert.doesNotMatch(writePolicy, /只读|不改文件/)
    assert.match(readPolicy, /不自动 commit\/push/)
    assert.match(writePolicy, /不自动 commit\/push/)
  }
  assert.match(collabRolePolicy('review', 'write'), /不递归创建审查者/)
})

test('role only supplies default access; explicit task fields decide and write needs absolute repoPath plus scopes', () => {
  assert.deepEqual(resolveCollabSpawnAccess({ collabRoleId: 'review' }), { collabRoleId: 'review', accessMode: 'read', writeScopes: [] })
  assert.deepEqual(resolveCollabSpawnAccess({ collabRoleId: 'research' }), { collabRoleId: 'research', accessMode: 'read', writeScopes: [] })
  assert.throws(() => resolveCollabSpawnAccess({ collabRoleId: 'develop' }), /absolute|scope/i)
  assert.throws(() => resolveCollabSpawnAccess({ collabRoleId: 'develop', repoPath: 'relative', writeScopes: ['src'] }), /absolute/i)
  assert.throws(() => resolveCollabSpawnAccess({ collabRoleId: 'develop', repoPath: 'D:\\repo', writeScopes: ['../x'] }), /parent/i)
  assert.deepEqual(resolveCollabSpawnAccess({ collabRoleId: 'develop', repoPath: 'D:\\repo', writeScopes: ['src\\a.js'] }), {
    collabRoleId: 'develop', accessMode: 'write', writeScopes: ['src/a.js'], repoPath: 'D:\\repo',
  })
  assert.deepEqual(resolveCollabSpawnAccess({ collabRoleId: 'review', accessMode: 'write', repoPath: 'D:\\repo', writeScopes: ['docs'] }), {
    collabRoleId: 'review', accessMode: 'write', writeScopes: ['docs'], repoPath: 'D:\\repo',
  })
  assert.throws(() => resolveCollabSpawnAccess({ collabRoleId: 'review', writeScopes: ['docs'] }), /read access/i)
})

test('legacy task role display never recomputes permission or invents a collab role', () => {
  assert.deepEqual(describeTaskRole({ taskKind: 'review' }), {
    collabRoleId: 'review', roleLabel: '审查', titlePrefix: null, legacyReview: true, unlabelled: false,
  })
  assert.deepEqual(describeTaskRole({ review: { workspace: 'D:\\repo' } }), {
    collabRoleId: 'review', roleLabel: '审查', titlePrefix: null, legacyReview: true, unlabelled: false,
  })
  assert.deepEqual(describeTaskRole({}), {
    collabRoleId: null, roleLabel: '未标角色', titlePrefix: null, legacyReview: false, unlabelled: true,
  })
  assert.deepEqual(describeTaskRole({ collabRoleId: 'develop', roleLabel: '开发', titlePrefix: '同砚·开发：', origin: 'spawn' }), {
    collabRoleId: 'develop', roleLabel: '开发', titlePrefix: '同砚·开发：', legacyReview: false, unlabelled: false,
  })
})
