import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_REVIEW_SETTINGS, WRITABLE_SETTING_KEYS, loadReviewState, loadSettings, normalizeModules, normalizeSettings, normalizeWorkspacePolicies, resolveSessionRuntime, resolveWorkspacePolicy, saveSettings, settingsFileGeneration, updateReviewState, listCreatedReviewSessionIds } from '../settings.js'

function countingIo({ readOnly = false } = {}) {
  const counts = { read: 0, write: 0 }
  const io = {
    readOnly,
    counts,
    readFile: (...args) => { counts.read += 1; return readFile(...args) },
    mkdir: (...args) => mkdir(...args),
    writeFile: (...args) => writeFile(...args),
    rm: (...args) => rm(...args),
    rename: async (...args) => {
      if (io.readOnly) throw Object.assign(new Error('read-only fixture'), { code: 'EROFS' })
      counts.write += 1
      return rename(...args)
    },
  }
  return io
}

test('maxConcurrent defaults to unlimited and keeps historical finite values', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-settings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = { reviewStateFile: path.join(root, 'reviews.json') }
  assert.equal(DEFAULT_REVIEW_SETTINGS.maxConcurrent, 0)
  assert.equal((await loadSettings(config)).maxConcurrent, 0)
  await writeFile(config.reviewStateFile, JSON.stringify({
    version: 1, settings: { ...DEFAULT_REVIEW_SETTINGS, maxConcurrent: 8 }, requests: [],
  }))
  assert.equal((await loadSettings(config)).maxConcurrent, 8)
  for (const value of [0, 1, 8, 9, Number.MAX_SAFE_INTEGER]) {
    assert.equal(normalizeSettings({ ...DEFAULT_REVIEW_SETTINGS, maxConcurrent: value }).maxConcurrent, value)
    assert.equal((await saveSettings(config, { maxConcurrent: value })).maxConcurrent, value)
  }
})

test('new flat product settings persist while retaining the legacy concurrency value', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-settings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = { reviewStateFile: path.join(root, 'reviews.json') }
  await writeFile(config.reviewStateFile, JSON.stringify({
    version: 1,
    settings: {
      reviewProvider: '', reviewModel: '', defaultWorkspace: root, smartWorkspace: true,
      maxConcurrent: 6, pollIntervalMs: 5000, reviewPreset: 'dsh-stack',
    },
    requests: [],
  }))
  const settings = await loadSettings(config)
  assert.equal(settings.maxConcurrent, 6)
  assert.equal(settings.archiveConcurrency, 1)
  assert.equal(settings.defaultView, 'relationships')
  assert.equal(settings.showStats, true)
  assert.equal(settings.moveCompletedToHistory, true)
  assert.equal(settings.moveCancelledToHistory, true)
  assert.equal(settings.autoArchiveEnabled, true)
  assert.equal(settings.hideArchivedCollabSessions, true)
  assert.equal(settings.collabProactivity, 'normal')
  assert.equal(settings.maxAutoCollabPerTask, 0)
  assert.deepEqual(settings.workspacePolicies, {})
  assert.equal(settings.reviewFullAccess, true)
  assert.equal(settings.reviewSubagents, true)
  assert.equal(settings.temporaryArchiveMinutes, 30)
  assert.equal(settings.reusedArchiveHours, 24)
  assert.deepEqual(settings.pinnedCollaborations, [])
  assert.deepEqual(settings.routePool, [])
  assert.equal(settings.historyRetentionDays, 0)
  assert.equal(settings.schedulingPolicy, 'target-session')

  const saved = await saveSettings(config, {
    defaultView: 'tasks', showStats: false, hideArchivedCollabSessions: false, temporaryArchiveMinutes: 0, archiveConcurrency: 3,
    sessionDefaults: { permissionPreset: 'workspace-write', subagents: false },
    routePool: [' openminds-me/gpt-6.1-sol ', 'jarvisai/gpt-6.3-astra', 'openminds-me/gpt-6.1-sol', ''],
    pinnedCollaborations: ['["session-origin","session-review"]', '["session-origin","session-review"]'],
    historyRetentionDays: 7,
  })
  assert.equal(saved.maxConcurrent, 6)
  assert.equal(saved.defaultView, 'tasks')
  assert.equal(saved.reviewFullAccess, true)
  assert.equal(saved.reviewSubagents, true)
  assert.deepEqual(saved.sessionDefaults, { permissionPreset: 'workspace-write', subagents: false })
  assert.equal(saved.hideArchivedCollabSessions, false)
  assert.equal(saved.collabProactivity, 'normal')
  for (const level of ['manual', 'low', 'normal', 'high']) {
    assert.equal((await saveSettings(config, { collabProactivity: level })).collabProactivity, level)
  }
  assert.throws(() => normalizeSettings({ collabProactivity: 'turbo' }), /collabProactivity/)
  assert.equal((await saveSettings(config, { maxAutoCollabPerTask: 0 })).maxAutoCollabPerTask, 0)
  assert.equal((await saveSettings(config, { maxAutoCollabPerTask: 3 })).maxAutoCollabPerTask, 3)
  for (const value of [-1, 1.5, '3', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => normalizeSettings({ maxAutoCollabPerTask: value }), /maxAutoCollabPerTask/)
  }
  assert.equal(saved.temporaryArchiveMinutes, 0)
  assert.equal(saved.archiveConcurrency, 3)
  assert.deepEqual(saved.routePool, ['openminds-me/gpt-6.1-sol', 'jarvisai/gpt-6.3-astra'])
  assert.deepEqual(saved.pinnedCollaborations, ['["session-origin","session-review"]'])
  const persisted = JSON.parse(await readFile(config.reviewStateFile, 'utf8')).settings
  assert.equal(persisted.maxConcurrent, 6)
  assert.equal(persisted.defaultView, 'tasks')
  assert.equal(persisted.schedulingPolicy, 'target-session')
  assert.equal(persisted.archiveConcurrency, 3)
  assert.equal(persisted.historyRetentionDays, 7)
})

test('product settings strictly validate types, nonnegative safe durations, and bounded pins', () => {
  assert.equal(normalizeSettings({ schedulingPolicy: 'global' }).schedulingPolicy, 'target-session')
  assert.equal(normalizeSettings({ pinnedCollaborations: ['relation', 'relation', 'other'] }).pinnedCollaborations.length, 2)
  for (const key of ['showStats', 'moveCompletedToHistory', 'moveCancelledToHistory', 'autoArchiveEnabled', 'reviewFullAccess', 'reviewSubagents']) {
    for (const value of [1, 'true', null]) {
      assert.throws(() => normalizeSettings({ [key]: value }), new RegExp(key))
    }
  }
  for (const key of ['archiveConcurrency', 'temporaryArchiveMinutes', 'reusedArchiveHours', 'historyRetentionDays']) {
    for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY, '3']) {
      assert.throws(() => normalizeSettings({ [key]: value }), new RegExp(key))
    }
    assert.equal(normalizeSettings({ [key]: 0 })[key], 0)
  }
  for (const value of [null, 'relation', [1], [''], ['x'.repeat(601)], Array.from({ length: 257 }, (_, i) => `relation-${i}`)]) {
    assert.throws(() => normalizeSettings({ pinnedCollaborations: value }), /pinnedCollaborations/)
  }
  for (const value of [null, 'provider/model', [1], ['bad'], ['a/b/c'], ['x'.repeat(161)], Array.from({ length: 65 }, (_, i) => `p/m${i}`)]) {
    assert.throws(() => normalizeSettings({ routePool: value }), /routePool/)
  }
  assert.deepEqual(normalizeSettings({ routePool: [' openminds-me/gpt-6.1-sol ', 'openminds-me/gpt-6.1-sol', ''] }).routePool, ['openminds-me/gpt-6.1-sol'])
  const refRoot = path.resolve('.write-safety-reference-fixture')
  assert.deepEqual(normalizeSettings({ readOnlyReferenceRoots: [refRoot, refRoot] }).readOnlyReferenceRoots, [refRoot])
  for (const value of [null, 'D:/refs', [1], ['relative/path'], ['D:/'], [path.resolve('.git')], Array.from({ length: 33 }, (_, i) => path.resolve(`refs-${i}`))]) {
    assert.throws(() => normalizeSettings({ readOnlyReferenceRoots: value }), /readOnlyReferenceRoots/)
  }
  for (const dangerous of [os.homedir(), path.dirname(os.homedir()), path.join(os.homedir(), '.dsh'), path.join(os.homedir(), '.ssh'), path.join(os.homedir(), 'sessions'), path.join(os.homedir(), 'profiles'), path.resolve('credentials'), path.resolve('secrets')]) {
    assert.throws(() => normalizeSettings({ readOnlyReferenceRoots: [dangerous] }), /readOnlyReferenceRoots/, dangerous)
  }
  assert.deepEqual(normalizeSettings({ readOnlyReferenceRoots: [path.join(os.homedir(), 'reference-repos')] }).readOnlyReferenceRoots, [path.join(os.homedir(), 'reference-repos')])
  const routes = normalizeSettings({ roleModelRoutes: {
    review: { provider: ' ziro-me ', model: ' gpt-6-astra ', reasoningEffort: 'max' },
    research: { routePool: [{ provider: 'openminds-me', model: 'gpt-6.1-sol' }, { provider: 'openminds-me', model: 'gpt-6.1-sol' }] },
  } }).roleModelRoutes
  assert.deepEqual(routes, {
    review: { provider: 'ziro-me', model: 'gpt-6-astra', reasoningEffort: 'max' },
    research: { routePool: [{ provider: 'openminds-me', model: 'gpt-6.1-sol' }] },
  })
  for (const value of [null, [], { unknown: { provider: 'ziro-me', model: 'gpt-6-astra' } }, { review: {} }, { review: { provider: 'ziro-me' } }, { research: { provider: 'openminds-me', model: 'x', reasoningEffort: 'turbo' } }, { develop: { provider: 'p', model: 'm', unknown: true } }]) {
    assert.throws(() => normalizeSettings({ roleModelRoutes: value }), /roleModelRoutes|role model route/)
  }
})

test('workspace policies normalize optional overrides and resolve by workspace id before cwd', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-workspace-policy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const registry = { list() { return [{ id: 'workspace-off', path: root, sessionIds: ['session-off'] }] } }
  const settings = normalizeSettings({ collabProactivity: 'normal', maxAutoCollabPerTask: 4, workspacePolicies: {
    'workspace-off': { enabled: false, proactivity: 'high', maxAutoCollabPerTask: 2 },
    'workspace-partial': {},
  } })
  assert.deepEqual(settings.workspacePolicies, {
    'workspace-off': { enabled: false, proactivity: 'high', maxAutoCollabPerTask: 2 },
    'workspace-partial': {},
  })
  assert.deepEqual(normalizeWorkspacePolicies({ ' workspace-off ': { enabled: true } }), { 'workspace-off': { enabled: true } })
  assert.deepEqual(resolveWorkspacePolicy(settings, { workspaceId: 'workspace-off', cwd: path.join(root, 'repo'), workspaceRegistry: registry }), {
    enabled: false, proactivity: 'high', maxAutoCollabPerTask: 2, workspaceId: 'workspace-off', workspaceKnown: true, policySource: 'workspace',
  })
  assert.deepEqual(resolveWorkspacePolicy(settings, { sessionId: 'session-cwd', cwd: path.join(root, 'repo'), workspaceRegistry: registry }), {
    enabled: false, proactivity: 'high', maxAutoCollabPerTask: 2, workspaceId: 'workspace-off', workspaceKnown: true, policySource: 'workspace',
  })
  const unknown = resolveWorkspacePolicy(settings, { workspaceId: 'workspace-unknown', workspaceRegistry: registry })
  assert.equal(unknown.policySource, 'global')
  assert.equal(unknown.enabled, undefined)
  assert.equal(unknown.workspaceId, 'workspace-unknown')
  for (const value of [null, [], { 'workspace-off': [] }, { 'workspace-off': { enabled: 'false' } }, { 'workspace-off': { proactivity: 'turbo' } }, { 'workspace-off': { maxAutoCollabPerTask: -1 } }, { 'workspace-off': { unknown: true } }]) {
    assert.throws(() => normalizeWorkspacePolicies(value), /workspacePolicies/)
  }
})

test('archive provenance lists only persisted successful review creations', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-settings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = { reviewStateFile: path.join(root, 'reviews.json') }
  await updateReviewState(config, state => {
    state.requests.push(
      { requesterId: 'session-origin', requestId: 'created', fingerprint: 'a', sessionId: 'session-plugin-created', status: 'delegated' },
      { requesterId: 'session-origin', requestId: 'pending', fingerprint: 'b', sessionId: 'session-not-confirmed', status: 'creating' },
      { requesterId: 'session-origin', requestId: 'legacy', fingerprint: 'c', status: 'delegated' },
    )
  })
  assert.deepEqual(await listCreatedReviewSessionIds(config), ['session-plugin-created'])
})

test('legacy state migrates once with deterministic conflict priority and write-back', async t => {
  const cases = [
    { legacy: { reviewFullAccess: false }, permissionPreset: 'workspace-write', subagents: true },
    { legacy: { reviewFullAccess: true }, permissionPreset: 'danger-full-access', subagents: true },
    { legacy: { reviewFullAccess: false, spawnPermissionPreset: 'danger-full-access' }, permissionPreset: 'danger-full-access', subagents: true },
    { legacy: { reviewFullAccess: true, spawnPermissionPreset: 'workspace-write' }, permissionPreset: 'workspace-write', subagents: true },
    { legacy: { reviewSubagents: false }, permissionPreset: 'danger-full-access', subagents: false },
  ]
  for (const item of cases) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-migration-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const file = path.join(root, 'reviews.json')
    await writeFile(file, JSON.stringify({ version: 1, settings: item.legacy, requests: [] }))
    const io = countingIo()
    const config = { reviewStateFile: file, fileOps: io }

    const first = await loadReviewState(config)
    assert.equal(first.schemaVersion, 2)
    assert.equal(first.settings.sessionDefaults.permissionPreset, item.permissionPreset)
    assert.equal(first.settings.sessionDefaults.subagents, item.subagents)
    assert.deepEqual(first.settings.roleOverrides, {})
    assert.equal(io.counts.write, 1, 'first legacy load writes schemaVersion 2 once')
    const disk = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(disk.schemaVersion, 2)
    assert.equal(disk.settings.sessionDefaults.permissionPreset, item.permissionPreset)
    for (const [key, value] of Object.entries(item.legacy)) assert.equal(disk.settings[key], value)

    const second = await loadReviewState(config)
    assert.deepEqual(second, first)
    assert.equal(io.counts.write, 1, 'repeated load does not write again')
    assert.equal(io.counts.read, 2, 'persisted migration is re-read but never rewritten')

    await saveSettings(config, { pollIntervalMs: 6000 })
    assert.equal(io.counts.write, 2, 'later save writes exactly once')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.schemaVersion, 2)
    assert.equal(saved.settings.pollIntervalMs, 6000)
    assert.equal(saved.settings.sessionDefaults.permissionPreset, item.permissionPreset)
    for (const [key, value] of Object.entries(item.legacy)) assert.equal(saved.settings[key], value)
  }
})

test('read-only migration uses an in-memory cache and the next update persists exactly once', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-migration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'reviews.json')
  await writeFile(file, JSON.stringify({ version: 1, settings: { reviewFullAccess: false }, requests: [] }))
  const io = countingIo({ readOnly: true })
  const warnings = []
  const config = { reviewStateFile: file, fileOps: io, logger: { warn: message => warnings.push(message) } }

  const migrated = await loadReviewState(config)
  assert.equal(migrated.schemaVersion, 2)
  assert.equal(migrated.settings.sessionDefaults.permissionPreset, 'workspace-write')
  assert.equal(io.counts.read, 1)
  assert.equal(io.counts.write, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /could not be persisted yet/)

  const cached = await loadReviewState(config)
  assert.deepEqual(cached, migrated)
  assert.equal(io.counts.read, 1, 'cached load does not read disk again')
  assert.equal(io.counts.write, 0, 'cached load does not retry the write')
  assert.equal(warnings.length, 1)

  await assert.rejects(updateReviewState(config, state => {
    state.settings.pollIntervalMs = 6500
    return true
  }), /read-only fixture/)
  assert.equal(io.counts.read, 2, 'update always reads disk even when the cache is populated')
  assert.equal(io.counts.write, 0)
  assert.equal((await loadReviewState(config)).settings.pollIntervalMs, 5000, 'failed update does not mutate the cached state')
  assert.equal(io.counts.read, 2, 'failed write keeps the cache marker')

  io.readOnly = false
  await assert.rejects(updateReviewState(config, () => { throw new Error('update callback failed') }), /update callback failed/)
  assert.equal(io.counts.write, 0, 'callback failure writes nothing')
  assert.equal((await loadReviewState(config)).schemaVersion, 2)
  assert.equal(io.counts.read, 3, 'callback failure keeps the cache marker')

  const result = await updateReviewState(config, state => {
    state.settings.pollIntervalMs = 7000
    return { seenSchemaVersion: state.schemaVersion }
  })
  assert.deepEqual(result, { seenSchemaVersion: 2 }, 'callback sees the migrated state')
  assert.equal(io.counts.read, 4)
  assert.equal(io.counts.write, 1, 'the first update after a read-only migration writes exactly once')
  const disk = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(disk.schemaVersion, 2)
  assert.equal(disk.settings.pollIntervalMs, 7000)
  assert.equal(disk.settings.sessionDefaults.permissionPreset, 'workspace-write')

  const reloaded = await loadReviewState(config)
  assert.equal(reloaded.settings.pollIntervalMs, 7000)
  assert.equal(io.counts.read, 5, 'successful write clears the cache marker')
  assert.equal(io.counts.write, 1, 'persisted state never migrates or writes again on load')
})

test('sessionDefaults and roleOverrides validate strictly and keep legacy fields read-only', async t => {
  const defaults = normalizeSettings({})
  assert.deepEqual(defaults.sessionDefaults, { permissionPreset: 'danger-full-access', subagents: true })
  assert.deepEqual(defaults.roleOverrides, {})
  const normalized = normalizeSettings({
    sessionDefaults: { permissionPreset: 'workspace-write', subagents: false },
    roleOverrides: { review: { permissionPreset: 'danger-full-access', subagents: false }, develop: {} },
  })
  assert.deepEqual(normalized.sessionDefaults, { permissionPreset: 'workspace-write', subagents: false })
  assert.deepEqual(normalized.roleOverrides, { review: { permissionPreset: 'danger-full-access', subagents: false }, develop: {} })
  for (const bad of [null, [], 'x', { permissionPreset: 'turbo' }, { subagents: 'yes' }, { defaultAccessMode: 'write' }, { modelRoute: { provider: 'a', model: 'b' } }, { permissionPreset: 'danger-full-access', unknown: 1 }]) {
    assert.throws(() => normalizeSettings({ sessionDefaults: bad }), /sessionDefaults/)
  }
  for (const bad of [null, [], 'x', { 'custom.architect': { permissionPreset: 'danger-full-access' } }, { unknown: {} }, { review: { defaultAccessMode: 'write' } }, { review: { modelRoute: { provider: 'a', model: 'b' } } }, { review: { permissionPreset: 'turbo' } }, { review: { subagents: 'yes' } }, { review: { permissionPreset: 'danger-full-access', extra: true } }, { review: null }, { review: [] }]) {
    assert.throws(() => normalizeSettings({ roleOverrides: bad }), /roleOverrides/)
  }
  for (const bad of [{ reviewFullAccess: 'yes' }, { reviewSubagents: 1 }, { spawnPermissionPreset: 'invalid' }]) {
    assert.throws(() => normalizeSettings(bad), /reviewFullAccess|reviewSubagents|spawnPermissionPreset/)
  }

  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-legacy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = { reviewStateFile: path.join(root, 'reviews.json') }
  await loadSettings(config)
  for (const patch of [{ reviewFullAccess: false }, { reviewSubagents: false }, { spawnPermissionPreset: 'workspace-write' }]) {
    await assert.rejects(saveSettings(config, patch), /read-only/)
  }
  const saved = await saveSettings(config, {
    sessionDefaults: { permissionPreset: 'workspace-write', subagents: false },
    roleOverrides: { review: { permissionPreset: 'danger-full-access' } },
  })
  assert.deepEqual(saved.sessionDefaults, { permissionPreset: 'workspace-write', subagents: false })
  assert.deepEqual(saved.roleOverrides, { review: { permissionPreset: 'danger-full-access' } })
  assert.equal(saved.reviewFullAccess, true, 'legacy field keeps its value and is never rewritten')
  assert.equal(saved.spawnPermissionPreset, 'danger-full-access')
  const partial = await saveSettings(config, { sessionDefaults: { subagents: true } })
  assert.deepEqual(partial.sessionDefaults, { permissionPreset: 'workspace-write', subagents: true }, 'a partial sessionDefaults patch keeps the other default')
  await assert.rejects(saveSettings(config, { sessionDefaults: null }), /sessionDefaults must be an object/)
})

test('resolveSessionRuntime applies explicit > roleOverrides > sessionDefaults without task access fields', () => {
  const settings = normalizeSettings({
    sessionDefaults: { permissionPreset: 'workspace-write', subagents: false },
    roleOverrides: { review: { permissionPreset: 'danger-full-access' }, develop: { subagents: true } },
  })
  assert.deepEqual(resolveSessionRuntime('review', settings), { permissionPreset: 'danger-full-access', subagents: false, roleId: 'review', source: 'roleOverrides' })
  assert.deepEqual(resolveSessionRuntime('research', settings), { permissionPreset: 'workspace-write', subagents: false, roleId: 'research', source: 'sessionDefaults' })
  assert.deepEqual(resolveSessionRuntime('develop', settings), { permissionPreset: 'workspace-write', subagents: true, roleId: 'develop', source: 'roleOverrides' })
  assert.deepEqual(resolveSessionRuntime('review', settings, { permissionPreset: 'workspace-write', subagents: true }), { permissionPreset: 'workspace-write', subagents: true, roleId: 'review', source: 'explicit' })
  assert.deepEqual(resolveSessionRuntime('custom.architect', settings), { permissionPreset: 'workspace-write', subagents: false, roleId: 'custom.architect', source: 'sessionDefaults' })
  const resolved = resolveSessionRuntime('review', settings)
  assert.equal(Object.hasOwn(resolved, 'accessMode'), false)
  assert.equal(Object.hasOwn(resolved, 'writeScopes'), false)
  assert.throws(() => resolveSessionRuntime('review', settings, { permissionPreset: 'turbo' }), /permissionPreset/)
  assert.throws(() => resolveSessionRuntime('review', settings, { subagents: 'yes' }), /subagents/)
})

test('state schemaVersion accepts only undefined or 2 and explicit version 2 never migrates', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-schema-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'reviews.json')
  const config = { reviewStateFile: file }
  for (const bad of [1, 3, '2', null, {}]) {
    await writeFile(file, JSON.stringify({ version: 1, schemaVersion: bad, settings: {}, requests: [] }))
    await assert.rejects(loadReviewState(config), /schemaVersion/)
  }
  await writeFile(file, JSON.stringify({
    version: 1,
    schemaVersion: 2,
    settings: { sessionDefaults: { permissionPreset: 'workspace-write', subagents: false }, roleOverrides: { review: { subagents: false } } },
    requests: [],
  }))
  const io = countingIo()
  const state = await loadReviewState({ reviewStateFile: file, fileOps: io })
  assert.equal(state.schemaVersion, 2)
  assert.deepEqual(state.settings.sessionDefaults, { permissionPreset: 'workspace-write', subagents: false })
  assert.deepEqual(state.settings.roleOverrides, { review: { subagents: false } })
  assert.equal(io.counts.write, 0, 'an explicit version 2 state is never rewritten on load')
})

// 1.8.3：settingsFileGeneration 随 settings.json 原子落盘递增，读路径走内存快路径并用 mtime+size 轻量校验。
test('1.8.3 settingsFileGeneration persists with every atomic settings write and survives reloads', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-generation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'reviews.json')
  const config = { reviewStateFile: file }

  const initial = await loadSettings(config)
  assert.equal(Object.hasOwn(initial, 'settingsFileGeneration'), false, 'generation is state metadata, never part of settings')
  assert.equal(settingsFileGeneration(config), 0, 'missing settings.json starts at generation 0')

  await saveSettings(config, { pollIntervalMs: 3000 })
  assert.equal(JSON.parse(await readFile(file, 'utf8')).settingsFileGeneration, 1)
  assert.equal(settingsFileGeneration(config), 1, 'write refreshes the in-memory generation without another disk read')

  await updateReviewState(config, state => { state.settings = { ...state.settings, pinnedCollaborations: ['["a","b"]'] }; return true })
  assert.equal(JSON.parse(await readFile(file, 'utf8')).settingsFileGeneration, 2)
  assert.equal(settingsFileGeneration(config), 2)
  await saveSettings(config, { pollIntervalMs: 4000 })
  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.settingsFileGeneration, 3)
  assert.equal(persisted.settings.pollIntervalMs, 4000)
  assert.equal((await loadSettings(config)).pollIntervalMs, 4000, 'fast path returns the state written in this process')
  assert.equal(settingsFileGeneration(config), 3)

  // 外部直接改写 settings.json 时轻量校验必须发现变化并回读。
  persisted.settings.pollIntervalMs = 6000
  persisted.settingsFileGeneration = 9
  await writeFile(file, JSON.stringify(persisted, null, 2), 'utf8')
  assert.equal((await loadSettings(config)).pollIntervalMs, 6000)
  assert.equal(settingsFileGeneration(config), 9)

  // 写盘失败不递增 generation（既不写盘也不污染缓存）。
  const io = countingIo({ readOnly: true })
  const readOnly = { reviewStateFile: file, fileOps: io }
  await assert.rejects(() => saveSettings(readOnly, { pollIntervalMs: 7000 }), /read-only/)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).settingsFileGeneration, 9)
  assert.equal(settingsFileGeneration(config), 9)

  // 非法 generation 拒绝加载（fail closed）。
  for (const bad of [-1, 1.5, '3']) {
    await writeFile(file, JSON.stringify({ ...persisted, settingsFileGeneration: bad }), 'utf8')
    await assert.rejects(() => loadReviewState(config), /settings file generation/)
  }
})

test('1.8.3 custom fileOps keep the original read/write counts and never use the fast cache', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-generation-io-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'reviews.json')
  const io = countingIo()
  const config = { reviewStateFile: file, fileOps: io }
  await loadReviewState(config)
  const afterFirst = io.counts.read
  await loadReviewState(config)
  assert.equal(io.counts.read, afterFirst + 1, 'custom fileOps always re-read disk')
  await saveSettings(config, { pollIntervalMs: 3500 })
  assert.equal(JSON.parse(await readFile(file, 'utf8')).settingsFileGeneration, 1)
})

test('1.9.0 writable setting keys and modules validation are single-sourced', () => {
  assert.equal(WRITABLE_SETTING_KEYS.has('maxConcurrent'), false)
  assert.equal(WRITABLE_SETTING_KEYS.has('pinnedCollaborations'), false)
  assert.equal(WRITABLE_SETTING_KEYS.has('schedulingPolicy'), false)
  for (const key of ['reviewFullAccess', 'reviewSubagents', 'spawnPermissionPreset']) assert.equal(WRITABLE_SETTING_KEYS.has(key), false)
  assert.deepEqual(DEFAULT_REVIEW_SETTINGS.modules, { peerChat: true, archiveCleanup: true, roleManager: true })
  assert.deepEqual(normalizeModules({ peerChat: false }), { peerChat: false, archiveCleanup: true, roleManager: true })
  assert.throws(() => normalizeModules({ unknown: true }), /unknown module/)
  assert.throws(() => normalizeModules({ peerChat: 'no' }), /must be a boolean/)
  assert.deepEqual(normalizeSettings({ modules: { roleManager: false } }).modules, { peerChat: true, archiveCleanup: true, roleManager: false })
})

test('1.9.0 partial modules patches preserve untouched modules', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-settings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = { reviewStateFile: path.join(root, 'reviews.json') }
  const first = await saveSettings(config, { modules: { archiveCleanup: false } })
  assert.deepEqual(first.modules, { peerChat: true, archiveCleanup: false, roleManager: true })
  const second = await saveSettings(config, { modules: { peerChat: false } })
  assert.deepEqual(second.modules, { peerChat: false, archiveCleanup: false, roleManager: true })
})
