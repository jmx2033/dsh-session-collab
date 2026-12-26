import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  getCustomRole,
  listCustomRoles,
  loadCustomRoleConfig,
  normalizeCustomRoleInput,
  normalizeModelRoute,
  resolveCollabRoleConfigFile,
  resolveConfiguredCollabRole,
  saveCustomRole,
  softDeleteCustomRole,
} from '../collab-role-config.js'

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'collab-role-config-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, config: { reviewStateFile: path.join(root, 'reviews.json') } }
}

function roleInput(overrides = {}) {
  return {
    id: 'custom.architect', label: '架构', defaultAccessMode: 'read', suggestedWriteScopes: ['docs/arch'],
    defaultAgentPreset: 'standard', modelRoute: {
      provider: 'provider-a', model: 'model-a', reasoningEffort: 'high',
      routePool: [{ provider: 'provider-b', model: 'model-b' }],
      fallback: [{ provider: 'provider-c', model: 'model-c', reasoningEffort: 'low' }],
    },
    systemPrompt: '保持只读并给架构建议。', rules: ['引用仓库证据'], enabled: true, ...overrides,
  }
}

test('custom role config saves, updates, reloads, and soft-deletes without ID reuse', async t => {
  const { root, config } = await fixture(t)
  assert.equal(resolveCollabRoleConfigFile(config), path.join(root, 'collab-roles.json'))
  assert.deepEqual(await loadCustomRoleConfig(config), { version: 1, roles: [] })

  const created = await saveCustomRole(config, roleInput())
  assert.equal(created.id, 'custom.architect')
  assert.equal(created.label, '架构')
  assert.equal(created.titlePrefix, '同砚·架构：')
  assert.equal(created.defaultAccessMode, 'read')
  assert.deepEqual(created.suggestedWriteScopes, ['docs/arch'])
  assert.equal(created.modelRoute.provider, 'provider-a')
  assert.equal(created.modelRoute.routePool[0].provider, 'provider-b')
  assert.equal(created.createdAt, created.updatedAt)
  assert.deepEqual(await listCustomRoles(config), [created])
  assert.deepEqual(await resolveConfiguredCollabRole(config, 'custom.architect'), { ...created, custom: true })
  const onDisk = JSON.parse(await readFile(path.join(root, 'collab-roles.json'), 'utf8'))
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.roles[0].id, 'custom.architect')

  const updated = await saveCustomRole(config, roleInput({ label: '架构师', titlePrefix: '同砚·架构师：', enabled: false }))
  assert.equal(updated.createdAt, created.createdAt)
  assert.notEqual(updated.updatedAt, created.createdAt)
  assert.equal(updated.titlePrefix, '同砚·架构师：')
  assert.equal((await getCustomRole(config, 'custom.architect')).enabled, false)
  await assert.rejects(resolveConfiguredCollabRole(config, 'custom.architect'), /unknown or disabled/)

  const deleted = await softDeleteCustomRole(config, 'custom.architect')
  assert.ok(deleted.deletedAt)
  assert.deepEqual(await listCustomRoles(config), [])
  assert.equal((await listCustomRoles(config, { includeDeleted: true })).length, 1)
  assert.equal((await getCustomRole(config, 'custom.architect', { includeDeleted: true })).deletedAt, deleted.deletedAt)
  await assert.rejects(resolveConfiguredCollabRole(config, 'custom.architect'), /unknown or disabled|unknown collab role/)
  await assert.rejects(saveCustomRole(config, roleInput()), /deleted custom role ids cannot be reused/)
  assert.equal(await getCustomRole(config, 'custom.missing'), undefined)
})

test('custom role schema rejects unsafe or unknown fields and keeps role definitions data-only', async t => {
  await fixture(t)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ id: 'review' })), /custom\./)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ id: 'custom.Bad' })), /custom\./)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ label: '架构\n注入' })), /plain text/)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ titlePrefix: '审查：' })), /titlePrefix/)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ defaultAccessMode: 'admin' })), /defaultAccessMode/)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ repoPath: 'relative/repo' })), /repoPath/)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ suggestedWriteScopes: ['../outside'] })), /relative|parent|dot|stay below|normalized/)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ suggestedWriteScopes: ['package.json'] })), /protected/)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ script: 'process.exit(1)' })), /unknown field/)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ enabled: 'yes' })), /enabled/)
  assert.equal(normalizeCustomRoleInput(roleInput({ systemPrompt: '' })).systemPrompt, undefined)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ systemPrompt: 'x'.repeat(4001) })), /systemPrompt/)
  assert.throws(() => normalizeCustomRoleInput(roleInput({ rules: ['x'.repeat(501)] })), /rules/)
})

test('custom model route validates provider/model/effort/pool/fallback without host APIs', () => {
  assert.deepEqual(normalizeModelRoute({ provider: 'p', model: 'm' }), { provider: 'p', model: 'm' })
  assert.deepEqual(normalizeModelRoute({ routePool: [{ provider: 'p', model: 'm' }], fallback: [{ provider: 'f', model: 'g', reasoningEffort: 'low' }] }), {
    routePool: [{ provider: 'p', model: 'm' }], fallback: [{ provider: 'f', model: 'g', reasoningEffort: 'low' }],
  })
  assert.throws(() => normalizeModelRoute({ provider: 'p' }), /provided together/)
  assert.throws(() => normalizeModelRoute({ provider: 'p', model: 'm', reasoningEffort: 'extreme' }), /reasoningEffort/)
  assert.throws(() => normalizeModelRoute({ reasoningEffort: 'high' }), /requires provider/)
  assert.throws(() => normalizeModelRoute({ routePool: [{ provider: 'p' }] }), /model/)
  assert.throws(() => normalizeModelRoute({ routePool: Array.from({ length: 11 }, (_, i) => ({ provider: 'p', model: `m${i}` })) }), /at most 10/)
  assert.throws(() => normalizeModelRoute({ unknown: true }), /unknown field|requires/)
  assert.throws(() => normalizeModelRoute({}), /requires/)
})

test('corrupt or duplicate custom role files fail closed and builtin resolution remains untouched', async t => {
  const { root, config } = await fixture(t)
  await writeFile(path.join(root, 'collab-roles.json'), JSON.stringify({ version: 2, roles: [] }), 'utf8')
  await assert.rejects(loadCustomRoleConfig(config), /unsupported or invalid format/)
  await writeFile(path.join(root, 'collab-roles.json'), JSON.stringify({ version: 1, roles: [{ id: 'custom.a' }, { id: 'custom.a' }] }), 'utf8')
  await assert.rejects(loadCustomRoleConfig(config), /invalid|duplicate|required|must/)
  const builtin = await resolveConfiguredCollabRole(config, 'review')
  assert.equal(builtin.titlePrefix, '同砚·审查：')
  assert.equal(builtin.defaultAccessMode, 'read')
  await assert.rejects(resolveConfiguredCollabRole(config, 'unknown'), /unknown collab role/)
})
