import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const hostRoot = process.argv[2]
if (!hostRoot) throw new Error('usage: node test/host-rpc-acceptance.mjs <installed-dsh-root>')

const hostModule = relative => import(pathToFileURL(path.resolve(hostRoot, relative)).href)
const [{ Context }, { HostConnectionService }, { agentEvents }, { createScope }, { snapshotJsonValue }] = await Promise.all([
  hostModule('node_modules/@deepseek-ai/cordis/lib/index.js'),
  hostModule('node_modules/@deepseek-ai/dsh-client-connection/lib/index.js'),
  hostModule('node_modules/@deepseek-ai/dsh-agent/lib/index.js'),
  hostModule('node_modules/@deepseek-ai/dsh-scope/lib/index.js'),
  hostModule('node_modules/@deepseek-ai/dsh-util-values/lib/index.js'),
])
const plugin = await import('../index.js')
assert.deepEqual(plugin.inject, ['tools', 'connection'])

const temp = await mkdtemp(path.join(os.tmpdir(), 'session-collab-host-'))
const root = new Context()
const toolDefinitions = new Map()
root.provide('tools', { register(definition) { toolDefinitions.set(definition.name, definition) } })
root.provide('llm', { listProviders: () => [], async listModels() { return [] } })
root.provide('sessionController', {
  async list(_request, signal) {
    signal?.throwIfAborted()
    return { items: [{ sessionId: 'session-owner', cwd: temp, projections: { values: { title: 'Owner session' } } }] }
  },
})
root.provide('workspaceRegistry', {
  list() { return [{ id: 'acceptance-workspace', path: temp, title: 'Acceptance workspace', sessionIds: ['session-owner'] }] },
  archivedSessionIds: [],
})
new HostConnectionService(root, [], {})
assert.equal(root.get('webServer', false), undefined)
const connection = root.get('connection')
let fiber
try {
  fiber = root.plugin(plugin, { stateFile: path.join(temp, 'tasks.json'), reviewSettings: { defaultWorkspace: temp } })
  await fiber.await()
  const service = fiber.ctx.get('sessionCollab')
  await service.ready
  assert.equal(toolDefinitions.size, 8)
  const shared = connection.createSharedFetchHandler('/api')
  const owner = connection.browserPeer
  const visitor = { principal: { kind: 'visitor' } }
  function envelope(endpoint, payload, rpcId = `rpc-${endpoint}`) {
    return { type: 'client-request', rpcId, method: endpoint, payload }
  }
  function request(route, body, { method = 'POST', contentType = 'application/json' } = {}) {
    return new Request(`http://127.0.0.1${route}`, {
      method, headers: { 'content-type': contentType },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }
  async function post(route, body, peer = owner) {
    return shared.fetch(request(route, body), peer)
  }

  const stylesResponse = await post('/api/session-collab/styles', envelope('session-collab/styles', null, 'styles-correlation'))
  assert.equal(stylesResponse.status, 200)
  const styles = await stylesResponse.json()
  assert.equal(styles.type, 'server-response')
  assert.equal(styles.rpcId, 'styles-correlation')
  assert.equal(styles.result.ok, true)
  assert.match(styles.result.value, /\.ty-root/)

  const settingsResponse = await post('/api/session-collab/settings/get', envelope('session-collab/settings/get', null, 'settings-correlation'))
  const settings = await settingsResponse.json()
  assert.equal(settingsResponse.status, 200)
  assert.equal(settings.rpcId, 'settings-correlation')
  assert.equal(settings.result.value.settings.maxConcurrent, 0)

  const catalogResponse = await post('/api/session-collab/session/catalog', envelope('session-collab/session/catalog', null, 'catalog-correlation'))
  assert.equal(catalogResponse.status, 200)
  const catalog = await catalogResponse.json()
  assert.equal(catalog.rpcId, 'catalog-correlation')
  assert.deepEqual(catalog.result.value, {
    workspaces: [{ id: 'acceptance-workspace', path: temp, title: 'Acceptance workspace' }],
    sessions: [{ id: 'session-owner', title: 'Owner session', workspaceId: 'acceptance-workspace', cwd: temp, status: 'inactive', selectable: true }],
    truncated: false,
    effectiveModules: { peerChat: true, archiveCleanup: true, roleManager: true },
  })
  const catalogBadInput = await post('/api/session-collab/session/catalog', envelope('session-collab/session/catalog', { unexpected: true }))
  assert.equal((await catalogBadInput.json()).result.error.code, 'invalid-input')

  const endpoints = ['snapshot', 'session/catalog', 'styles', 'settings/get', 'settings/update', 'review/create', 'collab/spawn', 'collab/roles/list', 'collab/roles/save', 'collab/roles/delete', 'task/action', 'task/cleanup-stale', 'task/archive-cleanup', 'task/archive-restore', 'task/events/replay', 'task/public-events', 'relationship/action', 'peer_chat_send', 'peer_chat_read', 'peer_chat_thread_delete']
  for (const endpoint of endpoints) {
    const visitorResponse = await post(`/api/session-collab/${endpoint}`, envelope(`session-collab/${endpoint}`, null), visitor)
    assert.equal(visitorResponse.status, 403, `visitor must not reach ${endpoint}`)
  }

  const beforeInvalid = await service.store.list()
  const invalidResponse = await post('/api/session-collab/review/create', envelope('session-collab/task/action', {
    sourceSessionId: 'session-owner', task: 'must not run', acceptance: 'bad method', requestId: 'invalid-method',
  }, 'invalid-correlation'))
  assert.equal(invalidResponse.status, 200)
  const invalid = await invalidResponse.json()
  assert.equal(invalid.rpcId, 'invalid-correlation')
  assert.equal(invalid.result.ok, false)
  assert.equal(invalid.result.error.code, 'gateway/bad-request')
  assert.deepEqual(await service.store.list(), beforeInvalid)

  const getStyles = await shared.fetch(request('/api/session-collab/styles', undefined, { method: 'GET' }), owner)
  assert.equal(getStyles.status, 404)
  const unownedRequest = await post('/api/other-feature/probe', envelope('other-feature/probe', null))
  assert.equal(unownedRequest.status, 404)
  assert.equal((await post('/api/session-collab/unowned', envelope('session-collab/unowned', null))).status, 404)

  const requester = { id: 'session-owner', status: 'running', followup() { throw new Error('busy requester must be steered') } }
  const requesterScope = createScope(root, requester)
  try {
    const dispatch = agentEvents(root, requester)
    requester.steer = message => dispatch.emit('agent/inbox/claimed', { message, turn: 17 })
    root.provide('agents', { get(id) { return id === requester.id ? requester : undefined } })
    const { task } = await service.store.create({ requesterId: requester.id, targetSessionId: 'session-contract-worker', repoPath: temp, task: 'isolated notice contract', acceptance: 'official claim becomes visible' })
    await service.store.update(task.id, { status: 'dispatched' })
    const completed = await service.tools.finish({ taskId: task.id, summary: 'isolated official claim' }, { agent: { id: 'session-contract-worker' } })
    assert.equal(completed.notificationStatus, 'consumed')
    const visible = (await service.tools.status({ taskId: task.id }, { agent: requester })).tasks[0]
    assert.equal(visible.notificationTarget, 'next-step')
    assert.equal(visible.notificationTurn, 17)
    assert.equal(typeof visible.notificationMessageId, 'string')
    assert.equal(typeof visible.notificationConsumedAt, 'string')
    assert.equal(typeof service.sessionApi.tasks?.get, 'function')
    const described = service.sessionApi.describe()
    assert.equal(described.tasks.version, 2)
    assert.equal(described.tasks.access, 'sessionCollab.sessionApi.tasks.get({ taskId, includeDeleted? })')
    assert.ok(described.roleSessions.displayMetadata.fields.includes('roleLabel'))
    assert.ok(described.roleSessions.displayMetadata.fields.includes('titlePrefix'))
    assert.equal(described.delegateRoleTag.version, 1)
    assert.equal(described.delegateRoleTag.optional, true)
    const publicTask = await service.sessionApi.tasks.get({ taskId: task.id })
    assert.equal(publicTask.id, task.id)
    assert.equal(publicTask.status, 'completed')
    assert.equal(publicTask.result.summary, 'isolated official claim')
    assert.equal(Object.hasOwn(publicTask, 'rolePolicy'), false)
    assert.equal(Object.hasOwn(publicTask, 'events'), false)
  } finally {
    await requesterScope.dispose()
  }

  const { task: losslessTask } = await service.store.create({ requesterId: requester.id, targetSessionId: 'session-contract-lossless', repoPath: temp, task: 'lossless status fields', acceptance: 'optional fields are projected', review: { retryStatus: 'blocked', retryFailureStatus: undefined, retryFailureReason: 'external message' } })
  await service.store.update(losslessTask.id, {
    status: 'completed', result: { summary: 'completed', changedFiles: undefined },
    events: [{ type: 'review', details: { optional: undefined } }], notificationStatus: 'consumed',
    notificationConsumedAt: '2026-12-14T09:00:00.000Z', notificationTurn: undefined,
  })
  const losslessStatus = await service.tools.status({ taskId: losslessTask.id }, { agent: requester })
  assert.notEqual(snapshotJsonValue(losslessStatus), undefined, 'public status must satisfy Host lossless JSON contract')

  const productPatch = {
    defaultView: 'tasks', showStats: false,
    moveCompletedToHistory: false, moveCancelledToHistory: false,
    autoArchiveEnabled: false, archiveConcurrency: 0,
    temporaryArchiveMinutes: 0, reusedArchiveHours: 0, historyRetentionDays: 7,
    schedulingPolicy: 'target-session',
    sessionDefaults: { permissionPreset: 'workspace-write', subagents: false },
    roleOverrides: { review: { permissionPreset: 'danger-full-access' }, develop: { subagents: false } },
  }
  const saveResponse = await post('/api/session-collab/settings/update', envelope('session-collab/settings/update', { patch: productPatch }, 'product-save'))
  assert.equal(saveResponse.status, 200)
  const saved = await saveResponse.json()
  assert.equal(saved.rpcId, 'product-save')
  assert.equal(saved.result.ok, true, JSON.stringify(saved.result))
  const readSettings = async () => {
    const response = await post('/api/session-collab/settings/get', envelope('session-collab/settings/get', null))
    assert.equal(response.status, 200)
    const packet = await response.json()
    assert.equal(packet.result.ok, true)
    return packet.result.value.settings
  }
  const persisted = await readSettings()
  for (const [key, value] of Object.entries(productPatch)) {
    if (value && typeof value === 'object') assert.deepEqual(persisted[key], value, key)
    else assert.equal(persisted[key], value, key)
  }
  // Legacy permission fields stay readable and untouched by the new session runtime write.
  assert.equal(persisted.reviewFullAccess, true)
  assert.equal(persisted.reviewSubagents, true)
  assert.equal(persisted.spawnPermissionPreset, 'danger-full-access')
  // The runtime effective for future sessions resolves from the persisted RPC packet only.
  const { resolveSessionRuntime } = await import('../settings.js')
  assert.deepEqual(resolveSessionRuntime('review', persisted), { permissionPreset: 'danger-full-access', subagents: false, roleId: 'review', source: 'roleOverrides' })
  assert.deepEqual(resolveSessionRuntime('develop', persisted), { permissionPreset: 'workspace-write', subagents: false, roleId: 'develop', source: 'roleOverrides' })
  assert.deepEqual(resolveSessionRuntime('research', persisted), { permissionPreset: 'workspace-write', subagents: false, roleId: 'research', source: 'sessionDefaults' })
  const serviceSettings = (await service.reviews.getSettings()).settings
  assert.deepEqual(serviceSettings.sessionDefaults, persisted.sessionDefaults, 'review service reads the same runtime defaults')
  assert.deepEqual(serviceSettings.roleOverrides, persisted.roleOverrides, 'review service reads the same role overrides')
  for (const patch of [
    { archiveConcurrency: -1 }, { archiveConcurrency: Number.MAX_SAFE_INTEGER + 1 },
    { temporaryArchiveMinutes: 0.5 }, { reusedArchiveHours: '1' },
    { showStats: 'false' }, { maxConcurrent: 2 }, { pinnedCollaborations: [] },
    { reviewFullAccess: false }, { reviewSubagents: false }, { spawnPermissionPreset: 'workspace-write' },
    { sessionDefaults: null }, { sessionDefaults: { permissionPreset: 'turbo' } }, { sessionDefaults: { subagents: 'yes' } },
    { sessionDefaults: { defaultAccessMode: 'write' } }, { roleOverrides: null },
    { roleOverrides: { 'custom.architect': { permissionPreset: 'danger-full-access' } } }, { roleOverrides: { unknown: {} } },
    { roleOverrides: { review: { defaultAccessMode: 'write' } } },
    { roleOverrides: { review: { modelRoute: { provider: 'p', model: 'm' } } } },
    { roleOverrides: { review: { permissionPreset: 'turbo' } } }, { roleOverrides: { review: { subagents: 'yes' } } },
  ]) {
    const response = await post('/api/session-collab/settings/update', envelope('session-collab/settings/update', { patch }))
    assert.equal(response.status, 200)
    const packet = await response.json()
    assert.equal(packet.result.ok, false, JSON.stringify(patch))
    assert.equal(packet.result.error.code, 'invalid-input')
    assert.deepEqual(await readSettings(), persisted, 'rejected settings must not change persisted state')
  }

  const relationKey = JSON.stringify([requester.id, losslessTask.targetSessionId])
  const relation = async (sourceSessionId, action) => {
    const response = await post('/api/session-collab/relationship/action', envelope('session-collab/relationship/action', {
      taskId: losslessTask.id, sourceSessionId, action,
    }, `relation-${sourceSessionId}-${action}`))
    assert.equal(response.status, 200)
    const packet = await response.json()
    assert.equal(packet.rpcId, `relation-${sourceSessionId}-${action}`)
    return packet.result
  }
  const pinned = await relation(requester.id, 'pin')
  assert.equal(pinned.ok, true, JSON.stringify(pinned))
  assert.equal(pinned.value.relationshipKey, relationKey)
  assert.equal(pinned.value.taskId, losslessTask.id)
  assert.equal(pinned.value.pinned, true)
  assert.deepEqual((await readSettings()).pinnedCollaborations, [relationKey])
  assert.equal((await relation(requester.id, 'pin')).ok, true)
  assert.deepEqual((await readSettings()).pinnedCollaborations, [relationKey], 'pin is idempotent')
  const deniedRelation = await relation('session-foreign', 'pin')
  assert.equal(deniedRelation.ok, false)
  assert.equal(deniedRelation.error.code, 'forbidden')
  assert.deepEqual((await readSettings()).pinnedCollaborations, [relationKey])
  const foreignUnpin = await relation('session-foreign', 'unpin')
  assert.equal(foreignUnpin.ok, true)
  assert.equal(foreignUnpin.value.pinned, false)
  assert.deepEqual((await readSettings()).pinnedCollaborations, [])

  // 1.8.2 archive cleanup: new endpoints are registered, parameter-validated and never leak task payloads.
  const archivePreviewResponse = await post('/api/session-collab/task/archive-cleanup', envelope('session-collab/task/archive-cleanup', { dryRun: true, scope: { kind: 'all' } }, 'archive-preview'))
  assert.equal(archivePreviewResponse.status, 200)
  const archivePreview = await archivePreviewResponse.json()
  assert.equal(archivePreview.rpcId, 'archive-preview')
  assert.equal(archivePreview.result.ok, true, JSON.stringify(archivePreview.result))
  assert.equal(archivePreview.result.value.dryRun, true)
  assert.equal(archivePreview.result.value.candidateCount, 2)
  assert.equal(archivePreview.result.value.expectedCount, 2)
  assert.equal(typeof archivePreview.result.value.previewToken, 'string')
  assert.ok(archivePreview.result.value.previewToken.length > 0)
  assert.equal(typeof archivePreview.result.value.protectedCount, 'number')
  const archiveMismatchResponse = await post('/api/session-collab/task/archive-cleanup', envelope('session-collab/task/archive-cleanup', { confirm: true, expectedCount: 1, scope: { kind: 'all' }, previewToken: archivePreview.result.value.previewToken }, 'archive-mismatch'))
  const archiveMismatch = await archiveMismatchResponse.json()
  assert.equal(archiveMismatch.result.ok, false)
  assert.equal(archiveMismatch.result.error.code, 'conflict')
  assert.equal((await service.store.list()).length, 2)
  for (const [endpoint, payload] of [
    ['task/archive-cleanup', {}],
    ['task/archive-cleanup', { dryRun: true, scope: { kind: 'statuses', statuses: ['queued'] } }],
    ['task/archive-cleanup', { dryRun: true, scope: { kind: 'all' }, extra: 1 }],
    ['task/archive-cleanup', { confirm: true, scope: { kind: 'all' } }],
    ['task/archive-cleanup', { action: 'purge-expired' }],
    ['task/archive-cleanup', { action: 'trash-list', scope: { kind: 'all' } }],
    ['task/archive-restore', {}],
    ['task/archive-restore', { batchId: 'x', taskId: 'y' }],
    ['task/archive-restore', { taskId: 'collab-missing', extra: 1 }],
  ]) {
    const response = await post(`/api/session-collab/${endpoint}`, envelope(`session-collab/${endpoint}`, payload, `invalid-${endpoint}`))
    assert.equal(response.status, 200)
    const packet = await response.json()
    assert.equal(packet.result.ok, false, `${endpoint} ${JSON.stringify(payload)}`)
    assert.equal(packet.result.error.code, 'invalid-input', `${endpoint} ${JSON.stringify(payload)}`)
  }
  const trashResponse = await post('/api/session-collab/task/archive-cleanup', envelope('session-collab/task/archive-cleanup', { action: 'trash-list' }, 'trash-list'))
  assert.equal(trashResponse.status, 200)
  const trashPacket = await trashResponse.json()
  assert.equal(trashPacket.rpcId, 'trash-list')
  assert.equal(trashPacket.result.ok, true)
  assert.equal(trashPacket.result.value.total, 0)
  assert.deepEqual(trashPacket.result.value.batches, [])
  const restoreMissing = await post('/api/session-collab/task/archive-restore', envelope('session-collab/task/archive-restore', { taskId: 'collab-missing' }, 'restore-missing'))
  assert.equal(restoreMissing.status, 200)
  const restorePacket = await restoreMissing.json()
  assert.equal(restorePacket.result.ok, true)
  assert.equal(restorePacket.result.value.restored, 0)
  assert.equal(restorePacket.result.value.skipped[0].reason, 'not-found')
  assert.ok(Array.isArray(restorePacket.result.value.restoredTaskIds))
  assert.ok(Array.isArray(restorePacket.result.value.conflicts))

  // 1.8.4 acknowledge: requester-only forbidden, parameter boundaries, idempotent receipt and untouched status/event log.
  const { task: ackTask } = await service.store.create({ requesterId: requester.id, targetSessionId: 'session-contract-ack', repoPath: temp, task: 'acknowledge failed route 503', acceptance: 'archived without deleting events' })
  await service.store.update(ackTask.id, { status: 'failed', failureStage: 'route', deliveryError: 'model route 503' })
  const ackCurrent = (await service.store.list()).find(row => row.id === ackTask.id)
  const seqBeforeAck = await service.latestTaskEventSeq()
  const postAction = async (payload, rpcId) => {
    const response = await post('/api/session-collab/task/action', envelope('session-collab/task/action', payload, rpcId))
    assert.equal(response.status, 200)
    const packet = await response.json()
    assert.equal(packet.rpcId, rpcId)
    return packet.result
  }
  const foreignAck = await postAction({ taskId: ackTask.id, sourceSessionId: 'session-foreign', action: 'acknowledge', expectedUpdatedAt: ackCurrent.updatedAt }, 'ack-forbidden')
  assert.equal(foreignAck.ok, false)
  assert.equal(foreignAck.error.code, 'forbidden')
  for (const [bad, code] of [
    [{ taskId: ackTask.id, sourceSessionId: requester.id, action: 'acknowledge', expectedUpdatedAt: 42 }, 'invalid-input'],
    [{ taskId: ackTask.id, sourceSessionId: requester.id, action: 'acknowledge', expectedUpdatedAt: 'x'.repeat(65) }, 'invalid-input'],
    [{ taskId: ackTask.id, sourceSessionId: requester.id, action: 'acknowledge', extra: true }, 'invalid-input'],
    [{ taskId: ackTask.id, sourceSessionId: requester.id, action: 'archive' }, 'invalid-input'],
    [{ taskId: ackTask.id, sourceSessionId: requester.id, action: 'acknowledge', expectedUpdatedAt: '2000-01-01T00:00:00.000Z' }, 'conflict'],
  ]) {
    const result = await postAction(bad, 'ack-boundary')
    assert.equal(result.ok, false, JSON.stringify(bad))
    assert.equal(result.error.code, code, JSON.stringify(bad))
  }
  assert.equal((await service.store.list()).find(row => row.id === ackTask.id).acknowledgedAt, undefined)
  const acked = await postAction({ taskId: ackTask.id, sourceSessionId: requester.id, action: 'acknowledge', expectedUpdatedAt: ackCurrent.updatedAt }, 'ack-ok')
  assert.equal(acked.ok, true, JSON.stringify(acked))
  assert.equal(acked.value.taskId, ackTask.id)
  assert.equal(acked.value.status, 'failed')
  assert.equal(acked.value.acknowledgedBy, requester.id)
  assert.ok(Number.isFinite(Date.parse(acked.value.acknowledgedAt)))
  const repeatedAck = await postAction({ taskId: ackTask.id, sourceSessionId: requester.id, action: 'acknowledge', expectedUpdatedAt: ackCurrent.updatedAt }, 'ack-again')
  assert.equal(repeatedAck.ok, true, JSON.stringify(repeatedAck))
  assert.equal(repeatedAck.value.alreadyAcknowledged, true)
  assert.equal(repeatedAck.value.acknowledgedAt, acked.value.acknowledgedAt)
  const ackSaved = (await service.store.list()).find(row => row.id === ackTask.id)
  assert.equal(ackSaved.status, 'failed')
  assert.equal(ackSaved.acknowledgedAt, acked.value.acknowledgedAt)
  assert.equal(await service.latestTaskEventSeq(), seqBeforeAck)

  await fiber.dispose()
  fiber = undefined
  assert.equal((await post('/api/session-collab/styles', envelope('session-collab/styles', null))).status, 404)
  assert.equal((await post('/api/session-collab/session/catalog', envelope('session-collab/session/catalog', null))).status, 404)
  assert.equal((await post('/api/session-collab/relationship/action', envelope('session-collab/relationship/action', null))).status, 404)
  console.log('HostConnectionService acceptance passed: plugin ESM load, catalog correlation, product settings readback/input boundaries, relationship pin/unpin/idempotency and payload-source mismatch, task acknowledge requester-only/boundaries/idempotency, visitor 403, official claim -> consumed, unowned/disposed routes 404.')
} finally {
  if (fiber) await fiber.dispose()
  await rm(temp, { recursive: true, force: true })
}
