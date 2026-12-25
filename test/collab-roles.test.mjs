import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  COLLAB_ROLE_IDS,
  COLLAB_TITLE_LIMIT,
  buildCollabSessionTitle,
  describeTaskRole,
  getBuiltinCollabRole,
  listBuiltinCollabRoles,
  normalizeCollabRoleId,
} from '../collab-roles.js'

test('v1.3 built-in roles expose stable ids, prefixes, defaults and policies', () => {
  assert.deepEqual(COLLAB_ROLE_IDS, ['review', 'develop', 'research'])
  assert.deepEqual(listBuiltinCollabRoles().map(role => [role.id, role.label, role.titlePrefix, role.defaultAccessMode, role.defaultAgentPreset]), [
    ['review', '审查', '同砚·审查：', 'read', 'dsh-stack'],
    ['develop', '开发', '同砚·开发：', 'write', 'dsh-stack'],
    ['research', '调研', '同砚·调研：', 'read', 'standard'],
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
