import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_REVIEW_SETTINGS, loadSettings, normalizeSettings, normalizeWorkspacePolicies, resolveWorkspacePolicy, saveSettings, updateReviewState, listCreatedReviewSessionIds } from '../settings.js'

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
    reviewFullAccess: false, reviewSubagents: false,
    routePool: [' openminds-me/gpt-6.1-sol ', 'jarvisai/gpt-6.3-astra', 'openminds-me/gpt-6.1-sol', ''],
    pinnedCollaborations: ['["session-origin","session-review"]', '["session-origin","session-review"]'],
    historyRetentionDays: 7,
  })
  assert.equal(saved.maxConcurrent, 6)
  assert.equal(saved.defaultView, 'tasks')
  assert.equal(saved.reviewFullAccess, false)
  assert.equal(saved.reviewSubagents, false)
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
