import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { registerRpc } from '../rpc.js'
import { createCollaborationService } from '../runtime.js'
import { loadSettings, saveSettings } from '../settings.js'
import { ChatStore } from '../chat-store.js'
import { createChatService } from '../chat.js'
import { taskStats } from '../collaboration.js'

const source = 'session-origin'
const target = 'session-review'
const request = { sourceSessionId: source, task: 'Review the change', acceptance: 'Run tests', requestId: 'once' }

// 用合成任务行替换 snapshotRead（保持与真实 store 相同的返回形状）。
function stubSnapshot(service, tasks) {
  service.store.snapshotRead = async () => ({ tasks, latestSeq: 0, baseSeq: 0, snapshotGeneration: 1, mutationRevision: 0 })
}

async function setup(t, ready, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'collab-rpc-'))
  const stateFile = path.join(root, 'tasks.json')
  const otherPath = path.join(root, 'other')
  await mkdir(otherPath)
  const items = [
    { sessionId: source, running: true, agentAvailable: true, cwd: root, projections: { values: { title: '发起方', other: 'private' } } },
    { sessionId: target, running: false, agentAvailable: false },
    { sessionId: 'session-unrelated', cwd: otherPath },
    { sessionId: 'session-selected-source', cwd: root, projections: { values: { title: '选中来源' } } },
    { sessionId: 'session-child', origin: 'subagent', parentSessionId: source, cwd: root },
    { sessionId: 'session-existing-review', cwd: otherPath, running: false, agentAvailable: false },
    { sessionId: 'session-archived', cwd: root },
    { sessionId: 'session-migrating', cwd: root, formatStatus: 'migration-required' },
  ]
  const workspaces = [
    { id: 'workspace-main', path: root, title: '主工作区', sessionIds: [source, target, 'session-selected-source', 'session-child', 'session-archived', 'session-migrating'] },
    { id: 'workspace-other', path: otherPath, title: '另一个工作区', sessionIds: ['session-unrelated', 'session-existing-review'] },
    { id: 'workspace-empty', path: path.join(root, 'empty'), title: '空工作区', sessionIds: [] },
  ]
  const archivedSessionIds = ['session-archived']
  const agents = new Map()
  const resumes = []
  const followups = []
  const agentsApi = {
    get(id) { return agents.get(id) },
    async resume(options) {
      resumes.push(options)
      const id = options.resumeSessionId
      const row = items.find(item => item.sessionId === id)
      const agent = {
        id,
        session: { id, header: { id, cwd: row?.cwd } },
        model: { current() { return { provider: 'test-provider', model: `model-${id}` } }, select() { throw new Error('must not change an existing model') } },
        followup(message) { followups.push({ id, message }) },
      }
      agents.set(id, agent)
      return { agent, async dispose() {} }
    },
  }
  const sessionQuery = {
    async readSession(id) {
      const row = items.find(item => item.sessionId === id)
      return {
        ...(row ? { session: { id, cwd: row.cwd, ...(row.origin ? { origin: row.origin } : {}) } } : {}),
        events: [{ type: 'model/selection', data: { provider: 'test-provider', model: `model-${id}` } }],
      }
    },
  }
  const liveWorkingDirectories = new Map()
  const workingDirectory = { get(session) { return liveWorkingDirectories.get(session.id) } }
  const calls = []
  const createdReviewSessionIds = []
  const restoreCalls = []
  const restoreQueuedChecks = []
  const reviewStateFile = path.join(root, 'reviews.json')
  const reviewConfig = { reviewStateFile }
  await saveSettings(reviewConfig, { defaultWorkspace: root, maxConcurrent: 2 })
  const state = { settings: await loadSettings(reviewConfig), providers: [{ id: 'provider' }] }
  const customRoles = new Map()
  const reviews = {
    async listCustomCollabRoles() { return [...customRoles.values()] },
    async saveCustomCollabRole(role) { customRoles.set(role.id, role); return role },
    async deleteCustomCollabRole(id) { const role = customRoles.get(id); if (!role) throw new TypeError('unknown custom role'); customRoles.delete(id); return { ...role, deletedAt: new Date().toISOString() } },
    async getSettings() { calls.push('get'); state.settings = await loadSettings(reviewConfig); return state },
    async getSnapshotSettings() { state.settings = await loadSettings(reviewConfig); return { settings: state.settings } },
    async updateSettings(patch) { calls.push('update'); state.settings = await saveSettings(reviewConfig, patch); return state },
    async create(args, exec) { calls.push({ args, exec }); return { taskId: 'review-1', status: 'queued' } },
    async spawn(args, exec) { calls.push({ spawnArgs: args, spawnExec: exec }); return { taskId: 'spawn-1', status: 'queued', collabRoleId: args.collabRoleId } },
    async listCreatedReviewSessionIds() { return [...createdReviewSessionIds] },
    async restoreReviewTarget(sessionId, afterRestore) {
      restoreCalls.push(sessionId)
      const index = archivedSessionIds.indexOf(sessionId)
      if (index >= 0) archivedSessionIds.splice(index, 1)
      if (typeof afterRestore === 'function') {
        await afterRestore()
        restoreQueuedChecks.push((await service.store.list()).some(row => row.targetSessionId === sessionId && row.status === 'queued'))
      }
      return { sessionId, restored: true }
    },
  }
  const sessionController = { async list(_request, signal) { signal?.throwIfAborted(); return { items } } }
  const workspaceRegistry = { list() { return workspaces }, get archivedSessionIds() { return archivedSessionIds } }
  const roleSessionsFixture = { list: async () => Array.isArray(service?.roleSessions?.records) ? service.roleSessions.records : [] }
  const runtimeCtx = { get(name) { return name === 'agents' ? agentsApi : name === 'sessionQuery' ? sessionQuery : name === 'workingDirectory' ? workingDirectory : name === 'workspaceRegistry' ? workspaceRegistry : name === 'roleSessions' ? roleSessionsFixture : undefined } }
  const service = createCollaborationService(runtimeCtx, { stateFile, reviewSettings: options.modules ? { modules: options.modules } : undefined })
  service.effectiveModules = options.modules || { peerChat: true, archiveCleanup: true, roleManager: true }
  t.after(async () => {
    await service.dispose()
    assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()))
    assert.match(path.basename(root), /^collab-rpc-[\w-]+$/)
    await rm(root, { recursive: true, force: true })
  })
  await service.initialize()
  const chatStore = new ChatStore({ filePath: path.join(root, 'chats.json'), ownerId: 'rpc-owner' })
  await chatStore.init()
  service.chats = createChatService({ store: chatStore, registerChatMessage: service.registerChatMessage, roleSessions: roleSessionsFixture, acquireAgent: options.acquireAgent ?? service.acquireAgent, getService: name => runtimeCtx.get(name) })
  const testWriteSafety = async () => {}
  testWriteSafety.ensureAgent = async () => {}
  service.setWriteSafetyInstaller(testWriteSafety)
  let routes
  const scoped = {
    effectiveModules: service.effectiveModules,
    get(name) { return { agents: agentsApi, sessionController, workspaceRegistry, workingDirectory }[name] },
    connection: { fetch: { register(route) {
      routes ??= new Map()
      assert.equal(route.methods.join(','), 'POST')
      assert.equal(route.requestBody, 'buffered')
      routes.set(route.path, route)
      return async () => { routes.delete(route.path) }
    } } },
  }
  registerRpc(scoped, service, reviews, ready)
  const post = async (name, envelope, { contentType = 'application/json', signal } = {}) => {
    const route = routes.get(`/api/session-collab/${name}`)
    assert.ok(route, `missing exact route for ${name}`)
    const response = await route.fetch(new Request(`http://127.0.0.1/api/session-collab/${name}`, {
      method: 'POST', headers: { 'content-type': contentType }, body: JSON.stringify(envelope), ...(signal ? { signal } : {}),
    }))
    const text = await response.text()
    let body
    try { body = JSON.parse(text) } catch {}
    return { status: response.status, body, text }
  }
  const call = async (name, body, signal) => {
    const requestBody = {
      type: 'client-request', rpcId: `test-${name.replaceAll('/', '-')}`, method: `session-collab/${name}`, payload: body,
    }
    const response = await post(name, requestBody, { signal })
    assert.equal(response.status, 200)
    assert.equal(response.body.type, 'server-response')
    assert.equal(response.body.rpcId, requestBody.rpcId)
    return response.body.result
  }
  const createTask = async (extra = {}) => (await service.store.create({
    requesterId: source, targetSessionId: target, task: '业务变更', acceptance: '验证', repoPath: root, ...extra,
  })).task
  return { call, post, routes, service, reviews, calls, createdReviewSessionIds, restoreCalls, restoreQueuedChecks, agents, agentsApi, resumes, followups, createTask, root, stateFile, reviewStateFile, items, workspaces, archivedSessionIds, liveWorkingDirectories, sessionController, chatStore }
}

test('collab/spawn validates source agent identity and calls spawn with a verified cold/live agent', async t => {
  const { call, calls, agents, root } = await setup(t)
  const payload = {
    sourceSessionId: 'session-origin', collabRoleId: 'develop', task: '实现', acceptance: '测试',
    repoPath: root, accessMode: 'write', writeScopes: ['src'], requestId: 'spawn-rpc-1',
  }
  for (const sourceSessionId of ['session-missing', 'session-child', 'session-migrating']) {
    const denied = await call('collab/spawn', { ...payload, sourceSessionId, requestId: `bad-${sourceSessionId}` })
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'source-unavailable')
  }
  agents.set('session-origin', { id: 'not-session-origin', session: { id: 'session-origin', header: { id: 'session-origin', cwd: root } } })
  const mismatched = await call('collab/spawn', { ...payload, requestId: 'bad-header' })
  assert.equal(mismatched.ok, false)
  assert.equal(mismatched.error.code, 'source-unavailable')
  const withOrigin = await call('collab/spawn', { ...payload, origin: 'spawn', requestId: 'spawn-origin-rejected' })
  assert.equal(withOrigin.ok, false)
  assert.equal(withOrigin.error.code, 'invalid-input')
  assert.equal(calls.some(row => row.spawnArgs), false)

  agents.set('session-origin', { id: 'session-origin', session: { id: 'session-origin', header: { id: 'session-origin', cwd: root } } })
  for (const bad of [
    { writeScopes: ['package.json'], requestId: 'bad-scope' },
    { writeScopes: ['src//'], requestId: 'bad-trailing-slash' },
    { accessMode: 'admin', requestId: 'bad-mode' },
    { collabRoleId: 'unknown-role', requestId: 'bad-role' },
  ]) {
    const rejected = await call('collab/spawn', { ...payload, ...bad })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'invalid-input')
  }
  assert.equal(calls.some(row => row.spawnArgs), false)
  const accepted = await call('collab/spawn', payload)
  assert.equal(accepted.ok, true)
  assert.equal(accepted.value.taskId, 'spawn-1')
  const spawned = calls.find(row => row.spawnArgs)
  assert.equal(spawned.spawnArgs.collabRoleId, 'develop')
  assert.equal(spawned.spawnArgs.accessMode, 'write')
  assert.deepEqual(spawned.spawnArgs.writeScopes, ['src'])
  assert.equal(spawned.spawnExec.agent.id, 'session-origin')
  assert.deepEqual(spawned.spawnExec.agent.session.header, { id: 'session-origin', cwd: root })
  assert.equal(spawned.spawnExec.explicit, true)
})

test('collab/spawn forwards roleTag and snapshot exposes task roleTag', async t => {
  const { call, calls, createTask, root } = await setup(t)
  const payload = {
    sourceSessionId: source, collabRoleId: 'develop', task: '带角色标签', acceptance: '标签保留',
    repoPath: root, accessMode: 'write', writeScopes: ['src'], requestId: 'spawn-role-tag', roleTag: 'jingwei:develop',
  }
  const accepted = await call('collab/spawn', payload)
  assert.equal(accepted.ok, true)
  const spawned = calls.find(row => row.spawnArgs?.requestId === payload.requestId)
  assert.equal(spawned.spawnArgs.roleTag, payload.roleTag)

  const rejected = await call('collab/spawn', { ...payload, requestId: 'spawn-role-tag-invalid', roleTag: 'bad role' })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.code, 'invalid-input')
  assert.equal(calls.filter(row => row.spawnArgs).length, 1)

  const task = await createTask({ roleTag: payload.roleTag, requestId: 'snapshot-role-tag' })
  const snapshot = await call('snapshot', { cursor: true, sessionId: source })
  assert.equal(snapshot.value.tasks.find(row => row.id === task.id).roleTag, payload.roleTag)
})

test('role default access settings drive role list and spawn prevalidation', async t => {
  const { call } = await setup(t)
  const saved = await call('settings/update', { patch: { roleDefaultAccessModes: { review: 'write' }, sessionDefaults: { permissionPreset: 'workspace-write' } } })
  assert.equal(saved.ok, true)
  const override = await call('settings/update', { patch: { roleOverrides: { review: { permissionPreset: 'danger-full-access', subagents: false } } } })
  assert.equal(override.ok, true)
  const listed = await call('collab/roles/list', {})
  assert.equal(listed.value.roles.find(role => role.id === 'review').defaultAccessMode, 'write')
  const legacyWrite = await call('settings/update', { patch: { spawnPermissionPreset: 'danger-full-access' } })
  assert.equal(legacyWrite.ok, false)
  assert.equal(legacyWrite.error.code, 'invalid-input')
  const listedAgain = await call('collab/roles/list', {})
  assert.equal(listedAgain.value.roles.find(role => role.id === 'review').defaultAccessMode, 'write')
  const missingScope = await call('collab/spawn', {
    sourceSessionId: source, collabRoleId: 'review', task: '需要写范围', acceptance: '按默认写校验',
  })
  assert.equal(missingScope.ok, false)
  assert.equal(missingScope.error.code, 'invalid-input')
})

test('collab role management RPC lists builtins, saves custom roles, deletes, and rejects unknown fields', async t => {
  const { call } = await setup(t)
  const initial = await call('collab/roles/list', {})
  assert.equal(initial.ok, true)
  assert.deepEqual(initial.value.roles.map(role => role.id), ['review', 'develop', 'research', 'verify', 'docs'])
  const saved = await call('collab/roles/save', { role: { id: 'custom.architect', label: '架构', defaultAccessMode: 'read' } })
  assert.equal(saved.ok, true)
  assert.equal(saved.value.role.id, 'custom.architect')
  assert.ok(saved.value.roles.some(role => role.id === 'custom.architect' && role.custom === true))
  const extra = await call('collab/roles/save', { role: { id: 'custom.architect', label: '架构' }, extra: true })
  assert.equal(extra.ok, false)
  assert.equal(extra.error.code, 'invalid-input')
  const missing = await call('collab/roles/delete', { id: 'custom.missing' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'invalid-input')
  const deleted = await call('collab/roles/delete', { id: 'custom.architect' })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.value.roles.some(role => role.id === 'custom.architect'), false)
})

test('registers exact routes and dispatch waits for readiness', async t => {
  let release
  const ready = new Promise(resolve => { release = resolve })
  const { call, calls, routes } = await setup(t, ready)
  const paths = ['snapshot', 'session/catalog', 'styles', 'settings/get', 'settings/update', 'review/create', 'collab/spawn', 'collab/roles/list', 'collab/roles/save', 'collab/roles/delete', 'task/action', 'task/cleanup-stale', 'task/archive-cleanup', 'task/archive-restore', 'task/events/replay', 'task/public-events', 'relationship/action', 'peer_chat_send', 'peer_chat_read', 'peer_chat_thread_delete']
    .map(endpoint => `/api/session-collab/${endpoint}`).sort()
  assert.deepEqual([...routes.keys()].sort(), paths)
  for (const route of routes.values()) {
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
  }
  const reading = call('settings/get', null)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [])
  release()
  assert.equal((await reading).value.settings.maxConcurrent, 2)
  assert.deepEqual(calls, ['get'])
})

test('1.9.0 disabled modules reject their RPCs but keep effectiveModules visible', async t => {
  const { call } = await setup(t, undefined, { modules: { peerChat: false, archiveCleanup: false, roleManager: false } })
  assert.equal((await call('settings/update', { patch: { modules: { peerChat: false } } })).ok, true)
  const snapshot = await call('snapshot', { cursor: true,})
  assert.deepEqual(snapshot.value.effectiveModules, { peerChat: false, archiveCleanup: false, roleManager: false })
  for (const endpoint of ['peer_chat_read', 'task/archive-cleanup', 'task/cleanup-stale', 'task/archive-restore', 'collab/roles/list', 'collab/roles/save', 'collab/roles/delete']) {
    const result = await call(endpoint, endpoint === 'collab/roles/list' ? null : {})
    assert.equal(result.ok, false, endpoint)
    assert.equal(result.error.code, 'module-disabled', endpoint)
  }
  assert.equal((await call('snapshot', { cursor: true,})).ok, true)
})

test('1.9.0 task/public-events and legacy task/events/replay share the same implementation', async t => {
  const { call, createTask, service } = await setup(t)
  const created = await createTask({ requestId: 'public-events-alias' })
  await service.store.update(created.id, { events: [{ id: 'e1', at: '2026-12-30T00:00:01.000Z', type: 'review', title: '记录一', text: '公开' }] })
  const modern = await call('task/public-events', { taskId: created.id, after: 0, limit: 10 })
  const legacy = await call('task/events/replay', { taskId: created.id, after: 0, limit: 10 })
  assert.equal(modern.ok, true)
  assert.deepEqual(modern.value, legacy.value)
  assert.equal(modern.value.latestSeq, 1)
  assert.equal(modern.value.hasMore, false)
})

test('session catalog lists every workspace and primary session using metadata only', async t => {
  const { call, root, items } = await setup(t)
  const { value } = await call('session/catalog', null)
  assert.deepEqual(value.workspaces, [
    { id: 'workspace-main', path: root, title: '主工作区' },
    { id: 'workspace-other', path: path.join(root, 'other'), title: '另一个工作区' },
    { id: 'workspace-empty', path: path.join(root, 'empty'), title: '空工作区' },
  ])
  const sessions = new Map(value.sessions.map(row => [row.id, row]))
  assert.equal(sessions.size, items.length)
  assert.deepEqual(sessions.get(source), {
    id: source, title: '发起方', workspaceId: 'workspace-main', cwd: root, status: 'running', selectable: true,
  })
  assert.equal(sessions.get('session-existing-review').workspaceId, 'workspace-other')
  assert.equal(sessions.get('session-existing-review').selectable, true)
  assert.equal(sessions.get('session-child').selectable, false)
  assert.match(sessions.get('session-child').unavailableReason, /子会话/)
  assert.equal(sessions.get('session-archived').selectable, false)
  assert.match(sessions.get('session-archived').unavailableReason, /归档/)
  assert.equal(sessions.get('session-migrating').selectable, false)
  assert.match(sessions.get('session-migrating').unavailableReason, /迁移/)
  assert.equal(value.truncated, false)
  assert.doesNotMatch(JSON.stringify(value), /private|projections|events|thinking|credential/i)
})

test('catalog membership is authoritative and cwd is the live effective directory', async t => {
  const { call, root, items, agents, liveWorkingDirectories } = await setup(t)
  const unassignedId = 'session-unassigned'
  const otherPath = path.join(root, 'other')
  items.push({ sessionId: unassignedId, cwd: root, projections: { values: { title: '未归属会话', workingDirectory: otherPath } } })
  agents.set(source, { id: source, session: { id: source, header: { id: source, cwd: root } } })
  liveWorkingDirectories.set(source, path.join(root, 'live-cwd'))

  const { value } = await call('session/catalog', null)
  assert.deepEqual(value.workspaces.at(-1), {
    id: '__unassigned__', title: '未分配工作区', path: '', kind: 'unassigned',
  })
  const sessions = new Map(value.sessions.map(row => [row.id, row]))
  assert.equal(sessions.get(source).workspaceId, 'workspace-main')
  assert.equal(sessions.get(source).cwd, path.join(root, 'live-cwd'))
  assert.deepEqual(sessions.get(unassignedId), {
    id: unassignedId, title: '未归属会话', workspaceId: '__unassigned__', cwd: otherPath,
    status: 'inactive', selectable: true, workspaceKind: 'unassigned',
  })
})

test('session catalog reports clipping when its metadata safety budget is reached', async t => {
  const { call, workspaces } = await setup(t)
  workspaces[0].title = 'x'.repeat(500000)
  const { value } = await call('session/catalog', null)
  assert.equal(value.truncated, true)
  assert.ok(JSON.stringify(value).length <= 400000)
  assert.ok(value.workspaces[0].title.length < 500000)
})

test('snapshot tolerates malformed participant rows during summary prefetch', async t => {
  const { call, service } = await setup(t)
  stubSnapshot(service, [{
    id: 'dirty-participants', requesterId: source, targetSessionId: target, status: 'queued',
    task: 'dirty', acceptance: 'ok', participants: [null, { sessionId: 42 }, {}, { sessionId: source, role: 'requester' }],
    events: [],
  }])
  const { ok, value } = await call('snapshot', { cursor: true,})
  assert.equal(ok, true)
  assert.equal(value.tasks[0].id, 'dirty-participants')
})

test('snapshot uses the fast settings path and never waits for the full model catalog', async t => {
  const { call, calls } = await setup(t)
  const { ok, value } = await call('snapshot', { cursor: true,})
  assert.equal(ok, true)
  assert.equal(value.settings.maxConcurrent, 2)
  assert.equal(calls.includes('get'), false)
})

test('snapshot exposes the current automatic collaboration budget without changing task pagination', async t => {
  const { call, service } = await setup(t)
  service.setAutonomyPolicy({ collabProactivity: 'high', maxAutoCollabPerTask: 2 })
  service.getAutonomyBudget({ agent: { id: source }, turnId: 'ui-turn-7' })
  const { ok, value } = await call('snapshot', { cursor: true, sessionId: source })
  assert.equal(ok, true)
  assert.deepEqual(
    { used: value.autonomyBudget.used, limit: value.autonomyBudget.limit, blocked: value.autonomyBudget.blocked },
    { used: 0, limit: 2, blocked: false },
  )
  assert.equal(value.autonomyBudget.scope, `${source}+ui-turn-7`)
  assert.equal(value.nextOffset, null)
})

test('RPC autonomy-limit keeps the structured budget evidence', async t => {
  const { call, reviews, root } = await setup(t)
  const autonomy = { used: 2, limit: 2, blocked: true, scope: 'session-origin+turn-7' }
  reviews.spawn = async () => { throw Object.assign(new Error('budget blocked'), { rpcCode: 'autonomy-limit', autonomy }) }
  const result = await call('collab/spawn', {
    sourceSessionId: source, collabRoleId: 'develop', task: '预算测试', acceptance: '返回结构化错误',
    repoPath: root, accessMode: 'write', writeScopes: ['src'], requestId: 'autonomy-limit-rpc',
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'autonomy-limit')
  assert.deepEqual(result.error.details.autonomy, autonomy)
})

test('snapshot queries participant sessions via projections and never enumerates the full session list', async t => {
  const { call, createTask, sessionController, root } = await setup(t)
  await createTask({ participants: [{ sessionId: source, role: 'requester' }] })
  let listCalls = 0
  sessionController.list = async () => {
    listCalls += 1
    throw new Error('snapshot must not call sessionController.list when projections exists')
  }
  const projectedIds = []
  sessionController.projections = async ({ sessionId }) => {
    projectedIds.push(sessionId)
    if (sessionId === source || sessionId === target) {
      return { kind: 'sequenced', asOfSeq: 2, values: { title: sessionId === source ? '发起方' : '目标审查', workingDirectory: root } }
    }
    return null
  }
  const { ok, value } = await call('snapshot', { cursor: true, sessionId: source })
  assert.equal(ok, true)
  assert.equal(listCalls, 0)
  assert.deepEqual(new Set(projectedIds), new Set([source, target]))
  const sessions = new Map(value.sessions.map(row => [row.id, row]))
  assert.equal(sessions.get(source).title, '发起方')
  assert.equal(sessions.get(source).workspace, root)
  assert.equal(sessions.get(target).title, '目标审查')
})

test('snapshot legacy list fallback enumerates at most once per request', async t => {
  const { call, createTask, sessionController, items } = await setup(t)
  await createTask()
  await createTask({ targetSessionId: 'session-unrelated' })
  let listCalls = 0
  sessionController.list = async (_request, signal) => {
    listCalls += 1
    signal?.throwIfAborted()
    return { items }
  }
  const { ok, value } = await call('snapshot', { cursor: true, sessionId: source })
  assert.equal(ok, true)
  assert.equal(listCalls, 1)
  assert.equal(value.sessions.some(row => row.id === 'session-unrelated'), true)
})

test('snapshot retains the task timeline and only projects associated session summaries', async t => {
  const { call, createTask, root } = await setup(t)
  const task = await createTask({ review: { preset: 'dsh-stack' }, participants: [{ sessionId: source, role: 'requester' }] })
  const { value } = await call('snapshot', { cursor: true, sessionId: source })
  const [projectedTask] = value.tasks
  const { relationshipKey, isPinned, isHistory, needsAttention, ...taskFields } = projectedTask
  const { requestFingerprint: _requestFingerprint, lastMutationRevision: _lastMutationRevision, ...publicTask } = task
  assert.deepEqual(taskFields, publicTask)
  assert.equal(Object.hasOwn(projectedTask, 'lastMutationRevision'), false)
  assert.equal(Object.hasOwn(projectedTask, 'lastEventSeq'), false)
  assert.equal(projectedTask.accessMode, 'read')
  assert.deepEqual(projectedTask.writeScopes, [])
  assert.equal(relationshipKey, '["session-origin","session-review"]')
  assert.equal(isPinned, false)
  assert.equal(isHistory, false)
  assert.equal(needsAttention, false)
  assert.equal(value.tasks[0].events[0].type, 'created')
  assert.deepEqual(value.sessions, [
    { id: source, title: '发起方', workspace: root, status: 'running' },
    { id: target, title: target, status: 'inactive' },
  ])
  assert.deepEqual(value.capabilities, { createReview: true, taskActions: true, stopTasks: true, relationshipActions: true })
  assert.equal(value.settings.maxConcurrent, 2)
  assert.equal(value.settings.schedulingPolicy, 'target-session')
  assert.equal(value.stats.total, 1)
  assert.equal(value.stats.relationships, 1)
  assert.doesNotMatch(JSON.stringify(value), /private|session-unrelated/)
  assert.equal((await call('snapshot', { cursor: true, sessionId: 'session-unrelated' })).value.tasks[0].id, task.id)
})

test('snapshot projects canonical write access scopes without internal fingerprints', async t => {
  const { call, createTask } = await setup(t)
  const task = await createTask({
    requestId: 'write-scope', accessMode: 'write', writeScopes: ['src/z.js', 'src/a.js'],
  })
  const { value } = await call('snapshot', { cursor: true, sessionId: source })
  const projected = value.tasks.find(row => row.id === task.id)
  assert.equal(projected.accessMode, 'write')
  assert.deepEqual(projected.writeScopes, ['src/a.js', 'src/z.js'])
  assert.equal(Object.hasOwn(projected, 'requestFingerprint'), false)
})

test('snapshot exposes the terminal stopped timestamp', async t => {
  const { call, createTask, service } = await setup(t)
  const task = await createTask()
  const stoppedAt = '2026-12-29T01:02:03.000Z'
  await service.store.update(task.id, { status: 'stopped', stoppedAt })
  const { value } = await call('snapshot', { cursor: true, sessionId: source })
  assert.equal(value.tasks.find(row => row.id === task.id).stoppedAt, stoppedAt)
})

test('snapshot projects history, attention, relationship and global statistics without hiding participants', async t => {
  const { call, createTask, service, items } = await setup(t)
  const completedAt = new Date().toISOString()
  const cases = [
    ['queued', 'queued', 'none'],
    ['dispatched', 'dispatched', 'none'],
    ['pending', 'completed', 'pending'],
    ['unknown-notice', 'completed', 'unknown'],
    ['failed-notice', 'completed', 'failed'],
    ['done', 'completed', 'consumed'],
    ['failed', 'failed', 'none'],
    ['delivery-unknown', 'delivery-unknown', 'none'],
    ['stopped', 'stopped', 'none'],
  ]
  for (const [requestId, status, notificationStatus] of cases) {
    const created = await createTask({ requestId })
    await service.store.update(created.id, {
      status,
      notificationStatus,
      ...(status === 'completed' ? { completedAt } : {}),
    })
  }
  const { value } = await call('snapshot', { cursor: true, sessionId: 'session-unrelated' })
  const rows = new Map(value.tasks.map(row => [row.requestId, row]))
  assert.equal(rows.get('queued').needsAttention, false)
  assert.equal(rows.get('queued').isHistory, false)
  assert.equal(rows.get('dispatched').needsAttention, false)
  assert.equal(rows.get('pending').needsAttention, true)
  assert.equal(rows.get('pending').isHistory, false)
  assert.equal(rows.get('unknown-notice').isHistory, false)
  assert.equal(rows.get('failed-notice').isHistory, false)
  assert.equal(rows.get('done').isHistory, true)
  assert.equal(rows.get('failed').needsAttention, true)
  assert.equal(rows.get('delivery-unknown').isHistory, false)
  assert.equal(rows.get('stopped').needsAttention, false)
  assert.equal(rows.get('stopped').isHistory, true)
  assert.equal(rows.get('done').relationshipKey, '["session-origin","session-review"]')
  assert.equal(rows.get('done').isPinned, false)
  assert.deepEqual(value.stats, {
    total: 9, relationships: 1, pinned: 0, current: 7, history: 2, needsAttention: 5,
    completed: 4, completedToday: 4, cancelled: 0, failed: 1,
  })
  assert.deepEqual(new Set(value.sessions.map(row => row.id)), new Set([source, target]))
  assert.equal(items.some(row => row.sessionId === source), true)
})

 test('snapshot returns global tasks in stable append pages for any session context', async t => {
  const { call, service } = await setup(t)
  stubSnapshot(service, Array.from({ length: 201 }, (_, i) => ({
    id: `row-${i}`, sequence: i, updatedAt: new Date(i).toISOString(), createdAt: new Date(i).toISOString(),
    requesterId: `session-requester-${i}`, targetSessionId: `session-target-${i}`, repoPath: '/repo', task: `task-${i}`,
    acceptance: 'acceptance', status: 'completed', requestId: `request-${i}`,
    participants: i === 200 ? [{ sessionId: 'session-editor', role: 'editor', privateMetadata: 'private-task-probe' }] : [],
    secretStoreField: 'private-task-probe',
    events: [{ id: `event-${i}`, at: new Date(i).toISOString(), type: 'result', title: `row-${i}`, text: `result-${i}`, privateMetadata: 'private-task-probe' }],
  })))
  const first = (await call('snapshot', { cursor: true, sessionId: 'session-editor' })).value
  assert.equal(first.tasks.length, 100)
  assert.equal(first.tasks[0].id, 'row-0')
  assert.equal(first.nextOffset, 100)
  assert.equal(first.truncated, true)
  assert.doesNotMatch(JSON.stringify(first), /private-task-probe|secretStoreField/)
  assert.deepEqual(first.tasks[0].participants, [])
  assert.deepEqual(first.tasks[0].events[0], {
    id: 'event-0', at: new Date(0).toISOString(), type: 'result', title: 'row-0', text: 'result-0',
  })

  const ids = [...first.tasks.map(row => row.id)]
  const pages = [first]
  let page = first
  while (page.nextOffset !== null) {
    page = (await call('snapshot', { cursor: true, sessionId: 'session-editor', offset: page.nextOffset })).value
    pages.push(page)
    ids.push(...page.tasks.map(row => row.id))
  }
  assert.equal(page.truncated, false)
  assert.equal(page.nextOffset, null)
  assert.equal(ids.length, 201)
  assert.equal(new Set(ids).size, 201)
  assert.deepEqual(ids, Array.from({ length: 201 }, (_, index) => `row-${index}`))
  assert.deepEqual(pages.at(-1).tasks[0].participants, [{ sessionId: 'session-editor', role: 'editor' }])
  assert.doesNotMatch(JSON.stringify(pages), /private-task-probe|secretStoreField/)

  const unrelated = (await call('snapshot', { cursor: true, sessionId: 'session-unrelated' })).value
  assert.equal(unrelated.tasks.length, 100)
  assert.equal(unrelated.tasks[0].id, 'row-0')
  assert.equal(unrelated.nextOffset, 100)
})

test('snapshot offsets stay on append order when an earlier task updates and a task is appended', async t => {
  const { call, service } = await setup(t)
  const rows = Array.from({ length: 201 }, (_, i) => ({
    id: `stable-${i}`, updatedAt: '2026-12-14T09:00:00.000Z', createdAt: '2026-12-14T09:00:00.000Z',
    requesterId: `session-requester-${i}`, targetSessionId: `session-target-${i}`, task: `task-${i}`, status: 'completed',
  }))
  stubSnapshot(service, rows)
  const first = (await call('snapshot', { cursor: true, sessionId: 'session-observer' })).value
  assert.deepEqual(first.tasks.map(row => row.id), Array.from({ length: 100 }, (_, i) => `stable-${i}`))
  assert.equal(first.nextOffset, 100)

  rows[100].updatedAt = '2099-01-01T00:00:00.000Z'
  rows.push({
    id: 'stable-201', updatedAt: '2026-12-14T09:00:00.000Z', createdAt: '2026-12-14T09:00:00.000Z',
    requesterId: 'session-requester-new', targetSessionId: 'session-target-new', task: 'new task', status: 'queued',
  })
  const second = (await call('snapshot', { cursor: true, sessionId: 'session-observer', offset: first.nextOffset })).value
  const third = (await call('snapshot', { cursor: true, sessionId: 'session-observer', offset: second.nextOffset })).value
  const ids = [...first.tasks, ...second.tasks, ...third.tasks].map(row => row.id)
  assert.deepEqual(ids, Array.from({ length: 201 }, (_, i) => `stable-${i}`).concat('stable-201'))
  assert.equal(second.nextOffset, 200)
  assert.equal(third.nextOffset, null)
})

test('snapshot projects only public nested evidence and notification receipt metadata', async t => {
  const { call, createTask, service } = await setup(t)
  const hidden = 'private-internal-marker'
  const task = await createTask({
    notificationMessageId: 'message-public', notificationTarget: 'next-step',
    review: { existingSession: true, preset: 'my-preset', workspace: '/visible', provider: 'public-provider', privateToken: hidden },
    result: { summary: 'public result', changedFiles: ['visible.js'], openIssues: ['visible issue'], privateMessages: hidden },
    privateState: hidden,
  })
  await service.store.update(task.id, {
    status: 'completed', notificationStatus: 'consumed', notificationConsumedAt: '2026-12-14T09:00:00.000Z', notificationTurn: 8,
  })
  await service.store.update(task.id, {
    events: [{
      id: 'evidence-public', at: '2026-12-14T09:00:00.000Z', type: 'check', title: 'public evidence', text: 'checked',
      changedFiles: ['visible.js'],
      checks: [{ command: 'node --test', exitCode: 0, status: 'passed', output: 'ok', privateCommandContext: hidden }],
      privateEventData: hidden,
    }, { type: 'thinking', title: hidden, text: hidden }],
  })
  const value = (await call('snapshot', { cursor: true,})).value
  const projected = value.tasks[0]
  assert.equal(projected.notificationMessageId, 'message-public')
  assert.equal(projected.notificationTarget, 'next-step')
  assert.equal(projected.notificationStatus, 'consumed')
  assert.equal(projected.notificationConsumedAt, '2026-12-14T09:00:00.000Z')
  assert.equal(projected.notificationTurn, 8)
  assert.deepEqual(projected.result, { summary: 'public result', changedFiles: ['visible.js'], openIssues: ['visible issue'] })
  assert.deepEqual(projected.review, { existingSession: true, preset: 'my-preset', workspace: '/visible', provider: 'public-provider' })
  assert.equal(projected.events.length, 1)
  assert.deepEqual(projected.events[0].checks, [{ command: 'node --test', status: 'passed', output: 'ok', exitCode: 0 }])
  assert.doesNotMatch(JSON.stringify(value), new RegExp(hidden))
})

test('snapshot rejects invalid pagination offsets', async t => {
  const { call } = await setup(t)
  for (const offset of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
    assert.equal((await call('snapshot', { cursor: true, offset })).error.code, 'invalid-input')
  }
})

test('snapshot paginates again when the 400000-character budget shortens a page', async t => {
  const { call, service } = await setup(t)
  stubSnapshot(service, Array.from({ length: 3 }, (_, i) => ({
    id: `large-${i}`, sequence: i, updatedAt: new Date(i).toISOString(), createdAt: new Date(i).toISOString(),
    requesterId: `session-requester-${i}`, targetSessionId: `session-target-${i}`, repoPath: '/repo', task: `task-${i}`,
    acceptance: 'acceptance', status: 'completed',
    events: Array.from({ length: 50 }, (_, event) => ({
      id: `large-${i}-${event}`, at: new Date(i).toISOString(), type: 'check', title: `check-${event}`, text: 'x'.repeat(8000),
    })),
  })))
  const first = (await call('snapshot', { cursor: true,})).value
  assert.ok(JSON.stringify(first).length <= 400000)
  assert.ok(first.nextOffset > 0 && first.nextOffset < 3)
  assert.equal(first.truncated, true)
  const second = (await call('snapshot', { cursor: true, offset: first.nextOffset })).value
  assert.equal(second.tasks[0].id, `large-${first.nextOffset}`)
  assert.equal(second.nextOffset, first.nextOffset + second.tasks.length)
})

test('snapshot preserves task participant summaries ahead of near-budget events', async t => {
  const { call, createTask, items, service } = await setup(t)
  const longTitle = 'title'.repeat(300)
  const longCwd = 'cwd'.repeat(1800)
  for (const id of [source, target]) {
    const row = items.find(item => item.sessionId === id)
    row.cwd = longCwd
    row.projections ??= { values: {} }
    row.projections.values ??= {}
    row.projections.values.title = longTitle
  }
  const task = await createTask()
  const events = Array.from({ length: 24 }, (_, i) => ({
    id: `large-event-${i}`, at: new Date(i).toISOString(), type: 'check', title: `check-${i}`,
    text: '"'.repeat(i === 0 ? 4000 : 8000), checks: ['c'.repeat(512)],
  }))
  await service.store.update(task.id, { events })

  const pages = []
  let offset = 0
  while (true) {
    const page = (await call('snapshot', { cursor: true, offset })).value
    pages.push(page)
    if (page.nextOffset === null) break
    assert.ok(page.nextOffset > offset)
    offset = page.nextOffset
  }
  assert.ok(pages.every(page => JSON.stringify(page).length <= 400000))
  assert.equal(pages.flatMap(page => page.tasks).some(row => row.id === task.id), true)
  const sessionIds = new Set(pages.flatMap(page => page.sessions.map(row => row.id)))
  assert.equal(sessionIds.has(source), true)
  assert.equal(sessionIds.has(target), true)
  assert.equal(pages.some(page => page.truncated), true)
})

test('snapshot clips a single oversized public task while advancing the root offset', async t => {
  const { call, service } = await setup(t)
  const control = '\u0001'.repeat(8000)
  stubSnapshot(service, [
    {
      id: 'oversized-task', requesterId: source, targetSessionId: target, status: 'completed',
      task: control, acceptance: control,
      result: {
        summary: '核心结果应保留',
        changedFiles: Array.from({ length: 100 }, () => '\u0001'.repeat(256)),
        openIssues: Array.from({ length: 50 }, () => '\u0001'.repeat(512)),
      },
      events: [],
    },
    ...Array.from({ length: 100 }, (_, i) => ({
      id: `after-${i}`, requesterId: source, targetSessionId: target, status: 'queued', task: 'next', events: [],
    })),
  ])
  const first = (await call('snapshot', { cursor: true,})).value
  assert.ok(JSON.stringify(first).length <= 400000)
  assert.equal(first.tasks[0].id, 'oversized-task')
  assert.equal(first.tasks[0].requesterId, source)
  assert.equal(first.tasks[0].targetSessionId, target)
  assert.equal(first.tasks[0].status, 'completed')
  assert.equal(first.tasks[0].result.summary, '核心结果应保留')
  assert.equal(first.truncated, true)
  assert.ok(first.nextOffset > 0 && first.nextOffset <= 100)
  assert.equal(first.nextOffset, first.tasks.length)

  const second = (await call('snapshot', { cursor: true, offset: first.nextOffset })).value
  assert.equal(second.tasks[0].id, `after-${first.nextOffset - 1}`)
  assert.equal(second.nextOffset, null)
})

test('snapshot caps event count and text while retaining latest entries under a global character budget', async t => {
  const { call, service, createTask } = await setup(t)
  const task = await createTask({ task: '文'.repeat(9000) })
  const events = Array.from({ length: 60 }, (_, i) => ({ type: 'review', title: `row-${i}`, text: '短' }))
  await service.store.update(task.id, { status: 'completed', notificationStatus: 'consumed', completedAt: '2026-12-30T08:00:00.000Z' })
  await service.store.update(task.id, { events })
  const small = (await call('snapshot', { cursor: true,})).value
  assert.equal(small.truncated, true)
  assert.equal(small.tasks[0].task.length, 8000)
  assert.equal(small.tasks[0].events.length, 50)
  assert.equal(small.tasks[0].events[0].title, 'row-10')
  assert.equal((await service.store.list())[0].events.length, 60)
  await service.store.update(task.id, { events: events.map(row => ({ ...row, text: '"'.repeat(10000) })) })
  const big = (await call('snapshot', { cursor: true,})).value
  assert.equal(big.truncated, true)
  assert.ok(JSON.stringify(big).length <= 400000)
  assert.equal(big.tasks[0].events.at(-1).text.length, 8000)
  assert.equal(big.tasks[0].events.at(-1).title, 'row-59')
})

test('review source comes from live agent or cold summary without resuming it', async t => {
  const { call, calls, agents, root } = await setup(t)
  const cold = await call('review/create', request)
  assert.deepEqual(cold.value, { taskId: 'review-1', status: 'queued' })
  assert.deepEqual(calls[0].args, request)
  assert.equal(calls[0].exec.agent.id, source)
  assert.equal(calls[0].exec.agent.session.header.cwd, root)
  const agent = { id: source, session: { id: source, header: { id: source, cwd: root } } }
  agents.set(source, agent)
  await call('review/create', { ...request, repoPath: root })
  assert.equal(calls[1].exec.agent, agent)
  assert.equal(calls[1].args.repoPath, root)
  agents.set(source, { ...agent, id: target })
  for (const sourceSessionId of [source, 'session-missing', 'session-child']) {
    assert.equal((await call('review/create', { ...request, sourceSessionId })).error.code, 'source-unavailable')
  }
  assert.equal(calls.length, 2)
})

test('manual review uses the selected source, queues to an existing cross-workspace target, and is idempotent', async t => {
  const { call, service, resumes, followups, calls, agents, root } = await setup(t)
  const explicitPath = path.join(root, 'explicit')
  await mkdir(explicitPath)
  const selectedSource = 'session-selected-source'
  const existingTarget = 'session-existing-review'
  const payload = { ...request, sourceSessionId: selectedSource, targetSessionId: existingTarget, requestId: 'manual-review' }
  const first = await call('review/create', payload)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.value.status, 'dispatched')
  assert.equal(first.value.repoPath, root)
  const [saved] = await service.store.list()
  assert.equal(saved.requesterId, selectedSource)
  assert.equal(saved.targetSessionId, existingTarget)
  assert.equal(saved.repoPath, root)
  assert.equal(saved.review.existingSession, true)
  assert.equal(saved.review.workspace, path.join(root, 'other'))
  assert.match(saved.review.workspaceReason, /手动选择已有审查对话/)
  assert.deepEqual(saved.participants, [
    { sessionId: selectedSource, role: 'requester' },
    { sessionId: existingTarget, role: 'reviewer' },
  ])
  assert.deepEqual(resumes, [{ resumeSessionId: existingTarget, agentOptions: { provider: 'test-provider', model: `model-${existingTarget}` } }])
  assert.equal(followups.length, 1)
  assert.equal(followups[0].id, existingTarget)
  assert.ok(followups[0].message.content[0].text.includes(`仓库：${root}`))
  assert.ok(!followups[0].message.content[0].text.includes(`仓库：${path.join(root, 'other')}`))
  assert.equal(agents.get(selectedSource), undefined)
  assert.deepEqual(calls, [])

  const repeated = await call('review/create', payload)
  assert.equal(repeated.value.taskId, first.value.taskId)
  assert.equal(repeated.value.duplicateRequest, true)
  assert.equal(followups.length, 1)
  assert.equal((await call('review/create', { ...payload, task: 'different task' })).error.code, 'conflict')

  const explicit = await call('review/create', { ...payload, requestId: 'manual-explicit', repoPath: explicitPath })
  assert.equal(explicit.value.status, 'queued')
  const tasks = await service.store.list()
  const explicitTask = tasks.find(row => row.id === explicit.value.taskId)
  assert.equal(explicitTask.repoPath, explicitPath)
  assert.equal(explicitTask.review.workspace, path.join(root, 'other'))

  for (const invalid of [
    { ...payload, targetSessionId: selectedSource, requestId: 'manual-same' },
    { ...payload, targetSessionId: 'session-missing', requestId: 'manual-missing-target' },
    { ...payload, targetSessionId: 'session-child', requestId: 'manual-child-target' },
    { ...payload, targetSessionId: 'session-archived', requestId: 'manual-archived-target' },
    { ...payload, sourceSessionId: 'session-missing', requestId: 'manual-missing-source' },
  ]) {
    assert.equal((await call('review/create', invalid)).ok, false)
  }
  assert.equal((await service.store.list()).length, 2)
})

test('a new request can restore an archived plugin-created review target before delegation', async t => {
  const f = await setup(t)
  f.createdReviewSessionIds.push('session-archived')
  const catalog = await f.call('session/catalog', null)
  assert.equal(catalog.ok, true)
  const archivedTarget = catalog.value.sessions.find(row => row.id === 'session-archived')
  assert.equal(archivedTarget.archived, true)
  assert.equal(archivedTarget.selectable, true)
  const receipt = await f.call('review/create', {
    sourceSessionId: source, targetSessionId: 'session-archived', task: '恢复归档审查并复核', acceptance: '恢复后仅派发一次', requestId: 'manual-restore-1',
  })
  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.deepEqual(f.restoreCalls, ['session-archived'])
  assert.deepEqual(f.restoreQueuedChecks, [true])
  assert.equal(f.archivedSessionIds.includes('session-archived'), false)
  const saved = (await f.service.store.list()).find(row => row.requestId === 'manual-restore-1')
  assert.equal(saved.targetSessionId, 'session-archived')
  assert.equal(saved.review.existingSession, true)
  assert.equal(saved.review.preset, 'dsh-stack')
  assert.equal(f.followups.length, 1)
  assert.equal(f.followups[0].id, 'session-archived')

  f.archivedSessionIds.push('session-unrelated')
  const denied = await f.call('review/create', {
    sourceSessionId: source, targetSessionId: 'session-unrelated', task: '外部归档目标', acceptance: '必须拒绝', requestId: 'manual-restore-external',
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'target-unavailable')
  assert.deepEqual(f.restoreCalls, ['session-archived'])
})

test('manual review uses current source and target cwd without inferring workspace membership', async t => {
  const { call, service, items, workspaces, root } = await setup(t)
  const otherPath = path.join(root, 'other')
  items.find(row => row.sessionId === 'session-selected-source').projections.values.workingDirectory = otherPath
  items.push({
    sessionId: 'session-unassigned-target', cwd: otherPath, running: false, agentAvailable: false,
    projections: { values: { title: '未分配目标', workingDirectory: root } },
  })
  const catalog = await call('session/catalog', null)
  assert.equal(catalog.value.sessions.find(row => row.id === 'session-unassigned-target').workspaceId, '__unassigned__')
  const receipt = await call('review/create', {
    ...request,
    sourceSessionId: 'session-selected-source',
    targetSessionId: 'session-unassigned-target',
    requestId: 'unassigned-manual-target',
  })
  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  const [saved] = await service.store.list()
  assert.equal(saved.repoPath, otherPath)
  assert.equal(saved.review.workspace, root)
  assert.equal(saved.targetSessionId, 'session-unassigned-target')
  assert.equal(workspaces.every(workspace => !workspace.sessionIds.includes('session-unassigned-target')), true)
})

test('a manual review rechecks target busy state after the earlier catalog read', async t => {
  const { call, service, followups, items } = await setup(t)
  const targetId = 'session-existing-review'
  const payload = { ...request, sourceSessionId: 'session-selected-source', targetSessionId: targetId, requestId: 'target-became-busy' }
  const catalog = await call('session/catalog', null)
  assert.equal(catalog.value.sessions.find(row => row.id === targetId).status, 'inactive')
  items.find(row => row.sessionId === targetId).running = true
  const result = await call('review/create', payload)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'target-busy')
  assert.equal((await service.store.list()).length, 0)
  assert.equal(followups.length, 0)
})

test('same request ID returns the stored task before rejecting a now-busy target', async t => {
  const { call, service, followups, items } = await setup(t)
  const targetId = 'session-existing-review'
  const payload = { ...request, sourceSessionId: 'session-selected-source', targetSessionId: targetId, requestId: 'lost-review-receipt' }
  const first = await call('review/create', payload)
  assert.equal(first.ok, true)
  assert.equal(first.value.status, 'dispatched')
  items.find(row => row.sessionId === targetId).running = true
  const duplicate = await call('review/create', payload)
  assert.equal(duplicate.ok, true)
  assert.equal(duplicate.value.taskId, first.value.taskId)
  assert.equal(duplicate.value.duplicateRequest, true)
  assert.equal((await call('review/create', { ...payload, task: 'different request payload' })).error.code, 'conflict')
  assert.equal((await service.store.list()).length, 1)
  assert.equal(followups.length, 1)
})

test('a lost response after accepted delivery can be retried with the original ID without a second followup', async t => {
  const { call, service, agentsApi, followups, items } = await setup(t)
  const payload = { ...request, sourceSessionId: 'session-selected-source', targetSessionId: 'session-existing-review', requestId: 'accepted-response-lost' }
  const abort = new AbortController()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const resume = agentsApi.resume.bind(agentsApi)
  agentsApi.resume = async options => { entered.resolve(); await release.promise; return resume(options) }
  const pending = call('review/create', payload, abort.signal)
  await entered.promise
  abort.abort()
  release.resolve()
  await pending
  const [stored] = await service.store.list()
  assert.equal(stored.status, 'dispatched')
  assert.equal(followups.length, 1)
  items.find(row => row.sessionId === payload.targetSessionId).running = true
  const recovered = await call('review/create', JSON.parse(JSON.stringify(payload)))
  assert.equal(recovered.ok, true)
  assert.equal(recovered.value.taskId, stored.id)
  assert.equal(recovered.value.duplicateRequest, true)
  assert.equal((await service.store.list()).length, 1)
  assert.equal(followups.length, 1)
})

test('only requester can cancel queued work and cancellation persists to disk', async t => {
  const { call, createTask, stateFile } = await setup(t)
  const task = await createTask()
  const action = { taskId: task.id, sourceSessionId: source, action: 'cancel' }
  assert.equal((await call('task/action', { ...action, sourceSessionId: target })).error.code, 'forbidden')
  assert.equal((await call('task/action', { ...action, action: 'retry', confirmedSafe: true })).error.code, 'conflict')
  assert.deepEqual((await call('task/action', action)).value, { taskId: task.id, status: 'cancelled' })
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).tasks[0].status, 'cancelled')
  assert.equal((await call('task/action', action)).error.code, 'conflict')
})

test('stop cancels queued work but dispatched work needs requester authority and host steer support', async t => {
  const { call, createTask, service, agents, stateFile } = await setup(t)
  const queued = await createTask({ requestId: 'stop-queued' })
  const stoppedQueued = await call('task/action', { taskId: queued.id, sourceSessionId: source, action: 'stop' })
  assert.deepEqual(stoppedQueued.value, { taskId: queued.id, status: 'cancelled' })

  const active = await createTask({ requestId: 'stop-active' })
  await service.store.update(active.id, { status: 'dispatched', deliveryMessageId: 'delivery-stop-active' })
  const action = { taskId: active.id, sourceSessionId: source, action: 'stop' }
  assert.equal((await call('task/action', { ...action, sourceSessionId: target })).error.code, 'forbidden')
  assert.equal((await call('task/action', action)).error.code, 'unsupported')
  const messages = []
  agents.set(target, { id: target, status: 'running', steer(message) { messages.push(message) } })
  assert.deepEqual((await call('task/action', action)).value, { taskId: active.id, status: 'stop-requested' })
  assert.deepEqual((await call('task/action', action)).value, { taskId: active.id, status: 'stop-requested' })
  const saved = (await service.store.list()).find(row => row.id === active.id)
  assert.equal(saved.status, 'dispatched')
  assert.ok(saved.stopRequestedAt)
  assert.equal(messages.length, 1)
  assert.match(messages[0].content[0].text, /请求停止/)
  assert.ok((await service.replayTaskEvents({ taskId: active.id })).events.some(event => event.type === 'task.stop-requested'))
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).tasks.find(row => row.id === active.id).status, 'dispatched')

  const uncertain = await createTask({ requestId: 'stop-uncertain' })
  await service.store.update(uncertain.id, { status: 'dispatched', deliveryMessageId: 'delivery-stop-uncertain' })
  agents.set(target, { id: target, status: 'running', steer() { throw new Error('steer failed after acceptance') } })
  const uncertainStop = await call('task/action', { taskId: uncertain.id, sourceSessionId: source, action: 'stop' })
  assert.equal(uncertainStop.error.code, 'delivery-unknown')
  const uncertainSaved = (await service.store.list()).find(row => row.id === uncertain.id)
  assert.equal(uncertainSaved.status, 'dispatched')
  assert.ok(uncertainSaved.stopRequestedAt)
  assert.ok((await service.replayTaskEvents({ taskId: uncertain.id })).events.some(event => event.type === 'task.stop-requested'))
})

test('only the requester can pin, while any observing session can directly unpin', async t => {
  const { call, createTask, reviewStateFile } = await setup(t)
  const task = await createTask()
  const key = '["session-origin","session-review"]'
  const action = { taskId: task.id, sourceSessionId: source, action: 'pin' }
  const denied = await call('relationship/action', { ...action, sourceSessionId: target })
  assert.equal(denied.error.code, 'forbidden')
  assert.deepEqual(JSON.parse(await readFile(reviewStateFile, 'utf8')).settings.pinnedCollaborations, [])

  const pinned = await call('relationship/action', action)
  assert.deepEqual(pinned.value, {
    taskId: task.id, relationshipKey: key, pinned: true, pinnedCollaborations: [key],
  })
  assert.deepEqual(JSON.parse(await readFile(reviewStateFile, 'utf8')).settings.pinnedCollaborations, [key])
  const repeated = await call('relationship/action', action)
  assert.equal(repeated.value.pinned, true)
  assert.deepEqual(repeated.value.pinnedCollaborations, [key])

  const unpinned = await call('relationship/action', { ...action, sourceSessionId: target, action: 'unpin' })
  assert.deepEqual(unpinned.value, {
    taskId: task.id, relationshipKey: key, pinned: false, pinnedCollaborations: [],
  })
  assert.deepEqual(JSON.parse(await readFile(reviewStateFile, 'utf8')).settings.pinnedCollaborations, [])
})

test('uncertain delivery needs confirmation before recover and cannot be cancelled', async t => {
  const { call, createTask, service } = await setup(t)
  const task = await createTask()
  await service.store.update(task.id, { status: 'delivery-unknown' })
  const action = { taskId: task.id, sourceSessionId: source, action: 'abandon' }
  assert.equal((await call('task/action', { ...action, action: 'cancel' })).error.code, 'conflict')
  for (const kind of ['abandon', 'retry']) {
    assert.equal((await call('task/action', { ...action, action: kind })).error.code, 'invalid-input')
  }
  assert.equal((await call('task/action', { ...action, confirmedSafe: true })).value.status, 'cancelled')
  await service.store.update(task.id, { status: 'failed' })
  const retried = await call('task/action', { ...action, action: 'retry', confirmedSafe: true })
  assert.equal(retried.value.taskId, task.id)
  assert.equal((await service.store.list())[0].events.at(-3).title, '重新排队')
})

test('settings reject legacy dispatch-limit edits and invalid product values', async t => {
  const { call, calls, service } = await setup(t)
  service.pump = async () => { calls.push('pump') }
  const before = (await call('settings/get', null)).value.settings
  calls.length = 0
  for (const patch of [
    {}, { reviewPreset: ' ' }, { maxConcurrent: 4 }, { pollIntervalMs: 1 }, { unknown: 0 },
    { smartWorkspace: 'yes' }, { pinnedCollaborations: ['relation'] }, { defaultView: 'other' },
    { showStats: 'false' }, { reviewFullAccess: 'yes' }, { reviewSubagents: 0 }, { archiveConcurrency: -1 }, { temporaryArchiveMinutes: -1 },
    { historyRetentionDays: 0.5 }, { schedulingPolicy: 'global' },
    { reviewFullAccess: false }, { reviewSubagents: false }, { spawnPermissionPreset: 'workspace-write' },
    { sessionDefaults: null }, { sessionDefaults: { permissionPreset: 'turbo' } }, { sessionDefaults: { subagents: 'yes' } }, { sessionDefaults: { defaultAccessMode: 'write' } },
    { roleOverrides: null }, { roleOverrides: { 'custom.architect': { permissionPreset: 'danger-full-access' } } }, { roleOverrides: { unknown: {} } },
    { roleOverrides: { review: { defaultAccessMode: 'write' } } }, { roleOverrides: { review: { modelRoute: { provider: 'p', model: 'm' } } } },
    { roleOverrides: { review: { permissionPreset: 'turbo' } } }, { roleOverrides: { review: { subagents: 'yes' } } },
  ]) {
    assert.equal((await call('settings/update', { patch })).error.code, 'invalid-input')
  }
  const unchanged = (await call('settings/get', null)).value.settings
  assert.deepEqual(unchanged.sessionDefaults, before.sessionDefaults)
  assert.deepEqual(unchanged.roleOverrides, before.roleOverrides)
  calls.length = 0
  const result = await call('settings/update', { patch: {
    archiveConcurrency: 4, reviewPreset: 'standard',
    sessionDefaults: { permissionPreset: 'workspace-write', subagents: false },
    roleOverrides: { review: { permissionPreset: 'danger-full-access' } },
  } })
  assert.equal(result.value.settings.reviewPreset, 'standard')
  assert.deepEqual(result.value.settings.sessionDefaults, { permissionPreset: 'workspace-write', subagents: false })
  assert.deepEqual(result.value.settings.roleOverrides, { review: { permissionPreset: 'danger-full-access' } })
  assert.equal(result.value.settings.reviewFullAccess, true)
  assert.equal(result.value.settings.reviewSubagents, true)
  assert.equal(result.value.settings.spawnPermissionPreset, 'danger-full-access')
  assert.equal(result.value.settings.maxConcurrent, 2)
  assert.equal(result.value.settings.archiveConcurrency, 4)
  assert.equal(result.value.settings.schedulingPolicy, 'target-session')
  assert.deepEqual(result.value.providers, [{ id: 'provider' }])
  assert.deepEqual(calls, ['update', 'pump'])
})

test('settings update accepts workspace policy overrides and rejects malformed policies', async t => {
  const { call, service } = await setup(t)
  service.pump = async () => {}
  const policy = { 'workspace-main': { enabled: false, proactivity: 'high', maxAutoCollabPerTask: 3 } }
  const accepted = await call('settings/update', { patch: { workspacePolicies: policy } })
  assert.equal(accepted.ok, true)
  assert.deepEqual(accepted.value.settings.workspacePolicies, policy)
  for (const bad of [
    null,
    [],
    { 'workspace-main': { enabled: 'false' } },
    { 'workspace-main': { proactivity: 'turbo' } },
    { 'workspace-main': { maxAutoCollabPerTask: -1 } },
    { 'workspace-main': { unknown: true } },
  ]) {
    const rejected = await call('settings/update', { patch: { workspacePolicies: bad } })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'invalid-input')
  }
})

test('archiveConcurrency accepts 0 and safe values without changing dispatch compatibility', async t => {
  const { call, calls, service } = await setup(t)
  service.pump = async () => { calls.push('pump') }
  for (const value of [0, 9, Number.MAX_SAFE_INTEGER]) {
    const result = await call('settings/update', { patch: { archiveConcurrency: value } })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.value.settings.archiveConcurrency, value)
    assert.equal(result.value.settings.maxConcurrent, 2)
    assert.equal(result.value.settings.schedulingPolicy, 'target-session')
  }
  assert.deepEqual(calls, ['update', 'pump', 'update', 'pump', 'update', 'pump'])
})

test('fixed local stylesheet, bounded input, cancellation and sanitized failures', async t => {
  const { call, calls, reviews } = await setup(t)
  assert.equal((await call('styles', null)).value, await readFile(new URL('../client.css', import.meta.url), 'utf8'))
  assert.equal((await call('styles', { path: 'elsewhere' })).error.code, 'invalid-input')
  for (const patch of [{ task: ' ' }, { acceptance: 'a'.repeat(24001) }, { requestId: 'x'.repeat(161) }, { agent: {} }]) {
    assert.equal((await call('review/create', { ...request, ...patch })).error.code, 'invalid-input')
  }
  assert.deepEqual(calls, [])
  reviews.getSettings = async () => { throw new Error('internal diagnostics') }
  const error = (await call('settings/get', null)).error
  assert.equal(error.code, 'operation-failed')
  assert.deepEqual(error.details, { endpoint: 'settings/get' })
  assert.doesNotMatch(error.message, /internal diagnostics/)
})

test('rejects malformed envelopes and non-JSON requests before review side effects', async t => {
  const { post, calls } = await setup(t)
  const base = { type: 'client-request', rpcId: 'bad-envelope', method: 'session-collab/review/create', payload: request }
  const invalid = [
    { ...base, type: 'server-response' },
    { ...base, rpcId: '' },
    { ...base, method: 'session-collab/task/action' },
    { type: 'client-request', rpcId: 'missing-payload', method: 'session-collab/review/create' },
  ]
  for (const body of invalid) {
    const response = await post('review/create', body)
    assert.equal(response.status, 200)
    assert.equal(response.body.result.ok, false)
    assert.equal(response.body.result.error.code, 'gateway/bad-request')
    if (!body.rpcId) assert.equal(response.body.rpcId, 'invalid-request')
  }
  assert.equal((await post('review/create', base, { contentType: 'text/plain' })).status, 415)
  assert.deepEqual(calls, [])
})

test('task/cleanup-stale removes only stale unresolved tasks after confirmation', async t => {
  const { call, service, root } = await setup(t)
  service.roleSessions = { list: async () => [] }
  const old = '2026-12-01T00:00:00.000Z'
  const recent = new Date().toISOString()
  const base = { requesterId: source, targetSessionId: target, repoPath: root, task: 'sample', acceptance: 'ok' }
  for (const row of [
    { id: 'collab-old-failed', status: 'failed', updatedAt: old, failureStage: 'target-unavailable' },
    { id: 'collab-old-unknown', status: 'delivery-unknown', updatedAt: old },
    { id: 'collab-recent-failed', status: 'failed', updatedAt: recent },
    { id: 'collab-old-pending', status: 'failed', updatedAt: old, notificationStatus: 'pending' },
    { id: 'collab-old-sent', status: 'failed', updatedAt: old, notificationStatus: 'sent' },
    { id: 'collab-old-completed', status: 'completed', updatedAt: old },
  ]) {
    const created = await service.store.create({ ...base, requestId: row.id })
    await service.store.update(created.task.id, row)
  }
  assert.equal((await call('task/cleanup-stale', {})).error.code, 'invalid-input')
  const preview = await call('task/cleanup-stale', { confirm: false, dryRun: true })
  assert.equal(preview.ok, true)
  assert.equal(preview.value.dryRun, true)
  assert.deepEqual(preview.value.candidates.map(row => row.id).sort(), ['collab-old-failed', 'collab-old-unknown'])
  assert.equal(preview.value.skipped['notification:pending'], 1)
  const receipt = await call('task/cleanup-stale', { confirm: true, candidateIds: preview.value.candidates.map(row => row.id) })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.value.removed, 2)
  assert.equal(receipt.value.retained, 0)
  assert.deepEqual(receipt.value.ids.sort(), ['collab-old-failed', 'collab-old-unknown'])
  const remaining = (await service.store.list()).map(row => row.id)
  assert.ok(remaining.includes('collab-recent-failed'))
  assert.ok(remaining.includes('collab-old-pending'))
  assert.ok(remaining.includes('collab-old-sent'))
  assert.ok(remaining.includes('collab-old-completed'))
  assert.equal(remaining.includes('collab-old-failed'), false)
})

test('task/archive-cleanup and task/archive-restore: field whitelist, protections, expectedCount, sanitized trash and receipts', async t => {
  const { call, service, reviews, root } = await setup(t)
  service.reviews = reviews
  service.roleSessions = {
    list: async () => [{ roleId: 'develop', sessionId: 'session-role-current', retiredSessions: [{ sessionId: 'session-role-retired' }] }],
  }
  await reviews.updateSettings({ pinnedCollaborations: [JSON.stringify([source, 'session-pinned'])] })
  const old = '2026-10-01T00:00:00.000Z'
  const base = { requesterId: source, targetSessionId: target, repoPath: root, task: 'archive rpc sample', acceptance: 'ok' }
  const seed = async (id, extra = {}) => {
    const { status = 'completed', notificationStatus = 'consumed', ...rest } = extra
    await service.store.create({ ...base, id, requestId: `req-${id}`, ...rest })
    await service.store.update(id, {
      status, notificationStatus, updatedAt: old, createdAt: old,
      result: { summary: 'SECRET-RESULT', checks: [{ name: 'check', status: 'passed', command: 'SECRET-CMD', output: 'SECRET-OUTPUT' }] },
      events: [{ id: 'evt-archive', at: old, type: 'review', title: 'SECRET-EVENT', text: 'SECRET-EVENT' }],
    })
  }
  await seed('collab-rpc-ok-a')
  await seed('collab-rpc-ok-b', { status: 'failed' })
  await seed('collab-rpc-active', { status: 'queued', notificationStatus: 'none' })
  await seed('collab-rpc-pinned', { targetSessionId: 'session-pinned' })
  await seed('collab-rpc-jingwei', { roleTag: 'jingwei:planner' })
  await seed('collab-rpc-role-current', { targetSessionId: 'session-role-current' })
  await seed('collab-rpc-role-retired', { targetSessionId: 'session-role-retired' })
  const before = await service.replayTaskEvents({ limit: 500 })
  assert.equal(before.deletedTaskIds, undefined)

  for (const body of [
    {}, { dryRun: true }, { dryRun: true, scope: { kind: 'all' }, extra: 1 }, { dryRun: true, confirm: true, scope: { kind: 'all' } },
    { dryRun: true, expectedCount: 2, scope: { kind: 'all' } }, { confirm: true, scope: { kind: 'all' } }, { confirm: true, expectedCount: 2 },
    { confirm: true, expectedCount: '2', scope: { kind: 'all' } }, { confirm: true, expectedCount: 2, dryRun: false, scope: { kind: 'all' } },
    { confirm: true, expectedCount: 2, scope: { kind: 'all' }, previewToken: 123 }, { confirm: true, expectedCount: 2, scope: { kind: 'all' }, previewToken: '' },
    { dryRun: true, scope: { kind: 'all' }, previewToken: 'x' }, { action: 'trash-list', previewToken: 'x' },
    { action: 'purge-expired', confirm: true, expectedCount: 1, previewToken: 'x' },
    { dryRun: true, scope: { kind: 'statuses', statuses: ['queued'] } }, { dryRun: true, scope: { kind: 'statuses', statuses: [] } },
    { dryRun: true, scope: { kind: 'older-than', days: 0 } }, { dryRun: true, scope: { kind: 'older-than', days: 30, extra: 1 } },
    { dryRun: true, scope: { kind: 'all', extra: true } }, { dryRun: true, scope: 'all' }, { action: 'trash-list', scope: { kind: 'all' } },
    { action: 'purge-expired' }, { action: 'purge-expired', confirm: true }, { action: 'purge-expired', confirm: true, expectedCount: 1, scope: { kind: 'all' } },
    { action: 'unknown' }, { action: 'trash-list', extra: 1 },
  ]) {
    const denied = await call('task/archive-cleanup', body)
    assert.equal(denied.ok, false, JSON.stringify(body))
    assert.equal(denied.error.code, 'invalid-input', JSON.stringify(body))
  }
  for (const body of [{}, { batchId: 'x', taskId: 'y' }, { batchId: '' }, { batchId: 'x', extra: 1 }, { taskId: 123 }]) {
    const denied = await call('task/archive-restore', body)
    assert.equal(denied.ok, false, JSON.stringify(body))
    assert.equal(denied.error.code, 'invalid-input', JSON.stringify(body))
  }
  assert.equal((await service.store.list()).length, 7)

  const preview = await call('task/archive-cleanup', { dryRun: true, scope: { kind: 'all' } })
  assert.equal(preview.ok, true)
  assert.equal(preview.value.dryRun, true)
  assert.deepEqual([...preview.value.candidateIds].sort(), ['collab-rpc-ok-a', 'collab-rpc-ok-b'])
  assert.equal(preview.value.expectedCount, 2)
  assert.equal(preview.value.candidateCount, 2)
  assert.equal(preview.value.previewIds.length, 2)
  assert.equal(typeof preview.value.previewToken, 'string')
  assert.ok(preview.value.previewToken.length > 0)
  assert.deepEqual(preview.value.candidates.map(row => row.id).sort(), ['collab-rpc-ok-a', 'collab-rpc-ok-b'])
  assert.equal(preview.value.protectedCount, 4)
  assert.deepEqual(preview.value.statusDistribution, { completed: 1, failed: 1 })
  assert.equal(preview.value.skipped.pinned, 1)
  assert.equal(preview.value.skipped.jingwei, 1)
  assert.equal(preview.value.skipped['role-session'], 2)
  assert.equal(preview.value.skipped.active, 1)
  assert.equal(typeof preview.value.retainedActiveCount, 'number')
  const older = await call('task/archive-cleanup', { dryRun: true, scope: { kind: 'older-than', days: 30 } })
  assert.deepEqual([...older.value.candidateIds].sort(), ['collab-rpc-ok-a', 'collab-rpc-ok-b'])
  const failedOnly = await call('task/archive-cleanup', { dryRun: true, scope: { kind: 'statuses', statuses: ['failed'] } })
  assert.deepEqual(failedOnly.value.candidateIds, ['collab-rpc-ok-b'])
  const tooNew = await call('task/archive-cleanup', { dryRun: true, scope: { kind: 'older-than', days: 3650 } })
  assert.equal(tooNew.value.candidateCount, 0)
  assert.equal(tooNew.value.skipped['too-recent'], 2)

  const mismatch = await call('task/archive-cleanup', { confirm: true, expectedCount: 3, scope: { kind: 'all' }, previewToken: preview.value.previewToken })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.error.code, 'conflict')
  assert.equal((await service.store.list()).length, 7)
  const missingToken = await call('task/archive-cleanup', { confirm: true, expectedCount: 2, scope: { kind: 'all' } })
  assert.equal(missingToken.ok, false)
  assert.equal(missingToken.error.code, 'invalid-input')
  assert.equal((await service.store.list()).length, 7)

  const receiptPreview = await call('task/archive-cleanup', { dryRun: true, scope: { kind: 'all' } })
  assert.equal(receiptPreview.ok, true)
  const receipt = await call('task/archive-cleanup', { confirm: true, expectedCount: 2, scope: { kind: 'all' }, previewToken: receiptPreview.value.previewToken })
  assert.equal(receipt.ok, true)
  assert.match(receipt.value.batchId, /^cleanup-/)
  assert.equal(receipt.value.removed, 2)
  assert.equal(receipt.value.retained, 5)
  assert.equal(typeof receipt.value.backupPath, 'string')
  assert.ok(Date.parse(receipt.value.retainedUntil) > Date.now() + 6 * 24 * 60 * 60 * 1000)
  assert.deepEqual([...receipt.value.removedTaskIds].sort(), ['collab-rpc-ok-a', 'collab-rpc-ok-b'])
  const backup = await readFile(receipt.value.backupPath, 'utf8')
  assert.equal(backup.trim().split('\n').length, 2)
  for (const token of ['SECRET-RESULT', 'SECRET-CMD', 'SECRET-OUTPUT', 'SECRET-EVENT', 'archive rpc sample']) assert.equal(backup.includes(token), false, token)
  const remaining = (await service.store.list()).map(row => row.id).sort()
  assert.deepEqual(remaining, [
    'collab-rpc-active', 'collab-rpc-jingwei', 'collab-rpc-pinned', 'collab-rpc-role-current', 'collab-rpc-role-retired',
  ])
  const after = await service.replayTaskEvents({ limit: 500 })
  assert.deepEqual(after.events, before.events)
  assert.equal(after.latestSeq, before.latestSeq)
  assert.deepEqual([...after.deletedTaskIds].sort(), ['collab-rpc-ok-a', 'collab-rpc-ok-b'])
  assert.deepEqual(after.events.map(event => event.seq), Array.from({ length: after.events.length }, (_, index) => index + 1))
  // 同一预览凭据是一次性的：重复确认 → conflict。
  const again = await call('task/archive-cleanup', { confirm: true, expectedCount: 2, scope: { kind: 'all' }, previewToken: receiptPreview.value.previewToken })
  assert.equal(again.ok, false)
  assert.equal(again.error.code, 'conflict')

  const trashList = await call('task/archive-cleanup', { action: 'trash-list' })
  assert.equal(trashList.ok, true)
  assert.equal(trashList.value.total, 2)
  assert.equal(trashList.value.expiredCount, 0)
  assert.equal(trashList.value.batches[0].batchId, receipt.value.batchId)
  assert.equal(trashList.value.batches[0].items.length, 2)
  assert.equal(JSON.stringify(trashList.value).includes('SECRET'), false)
  for (const item of trashList.value.batches[0].items) {
    assert.equal(Object.hasOwn(item, 'snapshot'), false)
    assert.equal(Object.hasOwn(item, 'result'), false)
    assert.equal(Object.hasOwn(item, 'task'), false)
    assert.equal(Object.hasOwn(item, 'events'), false)
    assert.equal(typeof item.taskId, 'string')
    assert.equal(typeof item.status, 'string')
  }
  const purgePreview = await call('task/archive-cleanup', { action: 'purge-expired', dryRun: true })
  assert.equal(purgePreview.ok, true)
  assert.deepEqual(purgePreview.value, { dryRun: true, expiredCount: 0, expiredTaskIds: [], total: 2 })
  const purgeMismatch = await call('task/archive-cleanup', { action: 'purge-expired', confirm: true, expectedCount: 1 })
  assert.equal(purgeMismatch.ok, false)
  assert.equal(purgeMismatch.error.code, 'conflict')
  const purgeNone = await call('task/archive-cleanup', { action: 'purge-expired', confirm: true, expectedCount: 0 })
  assert.equal(purgeNone.ok, true)
  assert.equal(purgeNone.value.purged, 0)
  assert.equal(purgeNone.value.retained, 2)

  const restored = await call('task/archive-restore', { batchId: receipt.value.batchId })
  assert.equal(restored.ok, true)
  assert.equal(restored.value.restored, 2)
  assert.deepEqual([...restored.value.restoredTaskIds].sort(), ['collab-rpc-ok-a', 'collab-rpc-ok-b'])
  assert.deepEqual(restored.value.skipped, [])
  assert.deepEqual(restored.value.conflicts, [])
  assert.equal((await service.store.list()).length, 7)
  const restoredAgain = await call('task/archive-restore', { taskId: 'collab-rpc-ok-a' })
  assert.equal(restoredAgain.ok, true)
  assert.equal(restoredAgain.value.restored, 0)
  assert.equal(restoredAgain.value.skipped[0].reason, 'already-restored')
  const replayAfterRestore = await service.replayTaskEvents({ limit: 500 })
  assert.equal(replayAfterRestore.deletedTaskIds, undefined)
  assert.equal(replayAfterRestore.latestSeq, before.latestSeq)
  assert.equal((await call('task/archive-cleanup', { action: 'trash-list' })).value.total, 0)
})

test('aborted requests fail after readiness and before review side effects', async t => {
  let release
  const ready = new Promise(resolve => { release = resolve })
  const { call, calls } = await setup(t, ready)
  const abort = new AbortController()
  const pending = call('review/create', request, abort.signal)
  await new Promise(resolve => setImmediate(resolve))
  abort.abort()
  release()
  assert.equal((await pending).ok, false)
  assert.deepEqual(calls, [])
})

test('RPC peer_chat_send uses payload.sessionId as actor, rejects forged actor fields, and snapshot attaches chats', async t => {
  const { call, agents, followups, items, root } = await setup(t)
  const peer = 'session-selected-source'
  items.find(item => item.sessionId === peer).cwd = root
  agents.set(peer, { id: peer, status: 'idle', followup(message) { followups.push({ id: peer, message }) } })
  for (const forged of ['from', 'actor', 'sourceSessionId']) {
    const result = await call('peer_chat_send', { sessionId: source, to: peer, text: 'hi', [forged]: peer })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'invalid-input')
  }
  const sent = await call('peer_chat_send', { sessionId: source, to: peer, text: 'hello peer', requestId: 'rpc-req-1' })
  assert.equal(sent.ok, true)
  assert.equal(sent.value.message.from, source)
  assert.equal(followups.length, 1)
  const duplicate = await call('peer_chat_send', { sessionId: source, to: peer, text: 'hello peer', requestId: 'rpc-req-1' })
  assert.equal(duplicate.ok, true)
  assert.equal(duplicate.value.duplicate, true)
  assert.equal(followups.length, 1)
  const snapshot = await call('snapshot', { cursor: true, sessionId: peer })
  assert.equal(snapshot.ok, true)
  assert.ok(snapshot.value.chats)
  assert.equal(snapshot.value.chats.threads.length, 1)
  assert.equal(snapshot.value.chats.unreadTotal, 1)
  const anonymous = await call('snapshot', { cursor: true,})
  assert.equal(anonymous.ok, true)
  assert.equal(anonymous.value.chats, undefined)
})

test('RPC peer_chat_read and peer_chat_thread_delete enforce actor, pagination and confirm', async t => {
  const { call, agents, items, root } = await setup(t)
  const peer = 'session-selected-source'
  items.find(item => item.sessionId === peer).cwd = root
  agents.set(peer, { id: peer, status: 'idle', followup() {} })
  const sent = await call('peer_chat_send', { sessionId: source, to: peer, text: 'read me' })
  assert.equal(sent.ok, true)
  const threadId = sent.value.thread.id
  const invalid = await call('peer_chat_read', { sessionId: peer, threadId, limit: 201 })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'CHAT_READ_INVALID')
  const read = await call('peer_chat_read', { sessionId: peer, threadId, after: 0, limit: 10 })
  assert.equal(read.ok, true)
  assert.equal(read.value.messages.length, 1)
  assert.equal(read.value.unread, 0)
  const subagent = await call('peer_chat_read', { sessionId: 'session-child', threadId })
  assert.equal(subagent.ok, false)
  assert.equal(subagent.error.code, 'CHAT_NOT_PRIMARY')
  const unconfirmed = await call('peer_chat_thread_delete', { sessionId: source, threadId })
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.error.code, 'CHAT_CONFIRM_REQUIRED')
  const deleted = await call('peer_chat_thread_delete', { sessionId: source, threadId, confirm: true })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.value.deleted, true)
  const forbidden = await call('peer_chat_thread_delete', { sessionId: 'session-unrelated', threadId, confirm: true })
  assert.equal(forbidden.ok, false)
  assert.equal(forbidden.error.code, 'CHAT_THREAD_NOT_FOUND')
})

// ===== 1.8.3：快照游标、增量回退、stats 缓存、事件精简与受控回放 =====
function baselineOf(value) {
  return { generation: value.generation, baseSeq: value.baseSeq, afterSeq: value.afterSeq, mutationRevision: value.mutationRevision }
}
async function incrementalCall(call, baseline, extra = {}) {
  return call('snapshot', { cursor: true, afterSeq: baseline.afterSeq, generation: baseline.generation, baseSeq: baseline.baseSeq, mutationRevision: baseline.mutationRevision, ...extra })
}

test('1.8.3 snapshot exposes generation/baseSeq/latestSeq/mutationRevision/resetCursor without changing default pagination or stats', async t => {
  const { call, createTask, service, reviewStateFile } = await setup(t)
  const first = await createTask({ requestId: 'cursor-a' })
  const second = await createTask({ requestId: 'cursor-b' })
  const { value } = await call('snapshot', { cursor: true, sessionId: source })
  assert.deepEqual(Object.keys(value.generation).sort(), ['settings', 'store'])
  assert.ok(Number.isSafeInteger(value.generation.store) && value.generation.store >= 1)
  assert.ok(Number.isSafeInteger(value.generation.settings) && value.generation.settings >= 1)
  assert.equal(value.baseSeq, 0)
  assert.equal(value.latestSeq, await service.store.latestTaskEventSeq())
  assert.equal(value.mutationRevision, (await service.store.snapshotRead()).mutationRevision)
  assert.equal(value.resetCursor, true)
  assert.equal(value.afterSeq, value.latestSeq)
  assert.equal(value.nextOffset, null)
  assert.equal(value.truncated, false)
  assert.deepEqual(value.tasks.map(row => row.id), [first.id, second.id])
  assert.equal(value.tasks.some(row => Object.hasOwn(row, 'lastMutationRevision') || Object.hasOwn(row, 'lastEventSeq')), false)
  assert.deepEqual(value.stats, taskStatsOf(value.tasks))

  // settings 写盘只推进 generation.settings；store 结构变更只推进 generation.store。
  const settingsBefore = value.generation.settings
  await call('settings/update', { patch: { pollIntervalMs: 3000 } })
  const afterSettings = (await call('snapshot', { cursor: true,})).value
  assert.equal(afterSettings.generation.settings, settingsBefore + 1)
  assert.equal(afterSettings.generation.store, value.generation.store)
  await service.store.remove(second.id)
  const afterRemove = (await call('snapshot', { cursor: true,})).value
  assert.equal(afterRemove.generation.store, value.generation.store + 1)
  assert.equal(afterRemove.generation.settings, afterSettings.generation.settings)
  assert.equal(afterRemove.baseSeq, afterRemove.latestSeq)
  assert.equal(afterRemove.afterSeq, afterRemove.latestSeq)
  assert.equal(JSON.parse(await readFile(reviewStateFile, 'utf8')).settingsFileGeneration, afterSettings.generation.settings)
})
function taskStatsOf(tasks) {
  return taskStats(tasks, { pinnedCollaborations: [] })
}

test('1.8.3 incremental snapshot returns only changed tasks (including pure-field updates) and advances the baseline', async t => {
  const { call, createTask, service, sessionController, items } = await setup(t)
  const first = await createTask({ requestId: 'inc-a' })
  const second = await createTask({ requestId: 'inc-b' })
  const full = (await call('snapshot', { cursor: true, sessionId: source })).value
  let baseline = baselineOf(full)
  assert.equal(full.resetCursor, true)
  assert.equal(full.tasks.length, 2)

  // 投影只发生在变更任务的参与者上，且并发 ≤ 16。
  const projectedIds = []
  let active = 0
  let maxConcurrent = 0
  sessionController.projections = async ({ sessionId }) => {
    active += 1
    maxConcurrent = Math.max(maxConcurrent, active)
    projectedIds.push(sessionId)
    await new Promise(resolve => setImmediate(resolve))
    active -= 1
    return { values: { title: `标题-${sessionId}`, workingDirectory: items[0].cwd } }
  }
  // 纯字段更新（不写 taskEvents）必须通过 lastMutationRevision 进入增量。
  const seqBefore = await service.store.latestTaskEventSeq()
  await service.store.update(second.id, { review: { preset: 'dsh-stack' }, notificationStatus: 'pending' })
  const delta = (await incrementalCall(call, baseline, { sessionId: source })).value
  assert.equal(delta.resetCursor, false)
  assert.equal(delta.afterSeq, delta.latestSeq)
  assert.equal(delta.latestSeq, seqBefore)
  assert.equal(delta.truncated, false)
  assert.equal(delta.nextOffset, null)
  assert.deepEqual(delta.tasks.map(row => row.id), [second.id])
  assert.equal(delta.tasks[0].review.preset, 'dsh-stack')
  assert.equal(delta.tasks[0].notificationStatus, 'pending')
  assert.equal(Object.hasOwn(delta.tasks[0], 'lastMutationRevision'), false)
  assert.equal(Object.hasOwn(delta.tasks[0], 'lastEventSeq'), false)
  assert.ok(delta.mutationRevision > baseline.mutationRevision)
  assert.deepEqual(new Set(projectedIds), new Set([source, target]), 'only changed participants are projected')
  assert.ok(maxConcurrent <= 16)
  assert.deepEqual(delta.sessions.map(row => row.id).sort(), [source, target].sort())
  assert.equal(delta.sessions.find(row => row.id === source).title, `标题-${source}`)
  assert.deepEqual(delta.settings, full.settings)
  assert.equal(delta.stats.total, 2)
  assert.equal(delta.stats.needsAttention, 1)
  assert.equal(typeof delta.autonomyBudget, 'object')

  // 基线推进后没有新变化：零投影、空增量。
  baseline = baselineOf(delta)
  const projectionCallsBefore = projectedIds.length
  const idle = (await incrementalCall(call, baseline)).value
  assert.equal(idle.resetCursor, false)
  assert.deepEqual(idle.tasks, [])
  assert.deepEqual(idle.sessions, [])
  assert.equal(projectedIds.length, projectionCallsBefore)
  assert.equal(idle.mutationRevision, delta.mutationRevision)
  assert.deepEqual(idle.stats, delta.stats)

  // 事件型变更（状态流转）同样进入增量，并带出新的 latestSeq。
  await service.store.update(first.id, { status: 'dispatched' })
  const moved = (await incrementalCall(call, baseline)).value
  assert.equal(moved.resetCursor, false)
  assert.deepEqual(moved.tasks.map(row => row.id), [first.id])
  assert.equal(moved.tasks[0].status, 'dispatched')
  assert.ok(moved.latestSeq > baseline.afterSeq)
  assert.equal(moved.afterSeq, moved.latestSeq)
})

test('1.8.3 incremental falls back to resetCursor full when generation/baseSeq/afterSeq/projections/truncation do not match', async t => {
  const { call, createTask, service, sessionController } = await setup(t)
  const first = await createTask({ requestId: 'fallback-a' })
  const full = (await call('snapshot', { cursor: true,})).value
  const baseline = baselineOf(full)
  await service.store.update(first.id, { review: { preset: 'x' } })

  // generation.store 不匹配。
  const wrongStore = await incrementalCall(call, { ...baseline, generation: { ...baseline.generation, store: baseline.generation.store + 5 } })
  assert.equal(wrongStore.value.resetCursor, true)
  assert.equal(wrongStore.value.tasks.length, 1)
  assert.equal(wrongStore.value.afterSeq, wrongStore.value.latestSeq)
  // generation.settings 不匹配。
  const wrongSettings = await incrementalCall(call, { ...baseline, generation: { ...baseline.generation, settings: baseline.generation.settings + 3 } })
  assert.equal(wrongSettings.value.resetCursor, true)
  assert.equal(wrongSettings.value.tasks.length, 1)
  // baseSeq 不匹配。
  const wrongBase = await incrementalCall(call, { ...baseline, baseSeq: baseline.baseSeq + 1 })
  assert.equal(wrongBase.value.resetCursor, true)
  // afterSeq 越界（小于 baseSeq 或大于 latestSeq）。
  const latest = (await call('snapshot', { cursor: true,})).value.latestSeq
  const beforeBase = await incrementalCall(call, { ...baseline, afterSeq: -1 })
  assert.equal(beforeBase.error.code, 'invalid-input')
  const tooFar = await incrementalCall(call, { ...baseline, afterSeq: latest + 1 })
  assert.equal(tooFar.value.resetCursor, true)
  assert.equal(tooFar.value.tasks.length, 1)

  // 没有 projections（只有 legacy list）：resetCursor 全量，任务列表仍然完整。
  const original = sessionController.projections
  delete sessionController.projections
  const legacy = await incrementalCall(call, baseline)
  assert.equal(legacy.value.resetCursor, true)
  assert.equal(legacy.value.tasks.length, 1)
  sessionController.projections = original

  // 增量投影异常：resetCursor 全量回退，且增量路径不调用 controller.list()。
  let listCalled = false
  const realProjections = sessionController.projections
  sessionController.projections = async () => { throw new Error('projection boom') }
  sessionController.list = async () => { listCalled = true; throw new Error('must not list') }
  const failed = await incrementalCall(call, baseline)
  assert.equal(failed.ok, true)
  assert.equal(failed.value.resetCursor, true)
  assert.equal(failed.value.tasks.length, 1)
  assert.equal(listCalled, false)
  sessionController.projections = realProjections
})

test('1.8.3 incremental falls back to full when more than 100 tasks changed or the incremental budget would truncate', async t => {
  const { call, service } = await setup(t)
  const rows = Array.from({ length: 120 }, (_, i) => ({
    id: `bulk-${i}`, sequence: i, status: 'completed', notificationStatus: 'consumed',
    requesterId: source, targetSessionId: target, repoPath: 'D:\\repo', task: `bulk-${i}`, acceptance: 'ok',
    events: [], lastMutationRevision: 5, lastEventSeq: 0, updatedAt: new Date(1000 + i).toISOString(),
  }))
  stubSnapshot(service, rows)
  const full = (await call('snapshot', { cursor: true,})).value
  const baseline = baselineOf(full)
  const overflow = (await incrementalCall(call, baseline)).value
  assert.equal(overflow.resetCursor, true)
  assert.equal(overflow.tasks.length, 100, 'full fallback paginates the default 100-task page')
  assert.equal(overflow.nextOffset, 100)

  // 预算截断：1 个变更任务但公开事件超预算 → 全量回退。
  const huge = [{ ...rows[0], lastMutationRevision: 99, events: Array.from({ length: 60 }, (_, i) => ({ id: `huge-${i}`, at: '2026-12-30T00:00:00.000Z', type: 'check', title: `huge-${i}`, text: 'x'.repeat(8000) })) }]
  stubSnapshot(service, huge)
  const hugeFull = (await call('snapshot', { cursor: true,})).value
  const hugeBaseline = { generation: hugeFull.generation, baseSeq: hugeFull.baseSeq, afterSeq: hugeFull.afterSeq, mutationRevision: 0 }
  const fallback = (await incrementalCall(call, hugeBaseline)).value
  assert.equal(fallback.resetCursor, true)
  assert.ok(JSON.stringify(fallback).length <= 400000)
})

test('1.8.3 task/events/replay is read-only, whitelisted, paginated and strips private/thinking content', async t => {
  const { call, createTask, service } = await setup(t)
  const created = await createTask({ requestId: 'replay-events' })
  const hidden = 'private-reasoning-marker'
  const events = [
    { id: 'e1', at: '2026-12-30T00:00:01.000Z', type: 'review', title: '审查记录', text: '公开一', sessionId: source, privateToken: hidden },
    { id: 'e2', at: '2026-12-30T00:00:02.000Z', type: 'thinking', title: hidden, text: hidden },
    { id: 'e3', at: '2026-12-30T00:00:03.000Z', type: 'reasoning', title: hidden, text: hidden },
    { id: 'e4', at: '2026-12-30T00:00:04.000Z', type: 'check', title: '检查记录', text: '公开二', changedFiles: ['a.js'], checks: [{ command: 'npm test', exitCode: 0, status: 'passed', output: 'ok', privateCommandContext: hidden }] },
    { id: 'e5', at: '2026-12-30T00:00:05.000Z', type: 'result', title: '结果回传', text: '公开三' },
  ]
  await service.store.update(created.id, { events })
  const before = await service.store.snapshotRead()

  const first = await call('task/events/replay', { taskId: created.id, after: 0, limit: 2 })
  assert.equal(first.ok, true)
  const page = first.value
  assert.deepEqual(Object.keys(page).sort(), ['after', 'events', 'generation', 'hasMore', 'latestSeq', 'nextCursor', 'taskId', 'version'].sort())
  assert.equal(page.version, 2)
  assert.equal(page.taskId, created.id)
  assert.equal(page.after, 0)
  assert.equal(page.latestSeq, 3, 'latestSeq is the latest public-event cursor for the task')
  assert.equal(page.hasMore, true)
  assert.equal(page.nextCursor, 2)
  assert.deepEqual(page.events.map(event => event.id), ['e1', 'e4'])
  assert.equal(page.events[0].privateToken, undefined)
  assert.deepEqual(page.events[1].checks, [{ command: 'npm test', status: 'passed', output: 'ok', exitCode: 0 }])
  assert.deepEqual(page.generation, { store: before.snapshotGeneration, settings: (await call('snapshot', { cursor: true,})).value.generation.settings })
  assert.doesNotMatch(JSON.stringify(page), new RegExp(hidden))
  assert.doesNotMatch(JSON.stringify(page), /thinking|reasoning/)

  const second = await call('task/events/replay', { taskId: created.id, after: page.nextCursor, limit: 10 })
  assert.equal(second.value.hasMore, false)
  assert.equal(second.value.nextCursor, 3)
  assert.equal(second.value.after, 2)
  assert.deepEqual(second.value.events.map(event => event.id), ['e5'])

  // 只读：回放不改变修订号、事件日志或任务。
  const after = await service.store.snapshotRead()
  assert.equal(after.mutationRevision, before.mutationRevision)
  assert.equal(after.latestSeq, before.latestSeq)
  assert.deepEqual(after.tasks[0].events, before.tasks[0].events)

  // 严格字段白名单与参数边界。
  for (const payload of [
    { taskId: created.id, extra: 1 },
    { taskId: created.id, limit: 0 },
    { taskId: created.id, limit: 501 },
    { taskId: created.id, after: -1 },
    { taskId: created.id, after: 1.5 },
    { taskId: '' },
    { taskId: created.id, limit: '10' },
  ]) {
    const bad = await call('task/events/replay', payload)
    assert.equal(bad.ok, false, JSON.stringify(payload))
    assert.equal(bad.error.code, 'invalid-input', JSON.stringify(payload))
  }
  const missing = await call('task/events/replay', { taskId: 'collab-does-not-exist' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'not-found')
})

test('1.8.3 event slimming applies only to completed tasks with more than 50 events and is not a snapshot truncation', async t => {
  const { call, createTask, service } = await setup(t)
  const done = await createTask({ requestId: 'slim-done' })
  const active = await createTask({ requestId: 'slim-active' })
  const doneEvents = Array.from({ length: 60 }, (_, i) => ({ id: `d-${i}`, at: `2026-12-30T00:00:${String(i).padStart(2, '0')}.000Z`, type: i === 5 ? 'result' : 'check', title: `d-${i}`, text: '公开' }))
  doneEvents.splice(20, 0, { id: 'd-thinking', at: '2026-12-30T00:00:20.500Z', type: 'thinking', title: 'hidden', text: 'hidden' })
  await service.store.update(done.id, { status: 'completed', notificationStatus: 'consumed', completedAt: '2026-12-30T08:00:00.000Z', result: { summary: '报告正文', changedFiles: ['a.js'], openIssues: ['遗留'], checks: [{ name: 'c', status: 'passed', command: 'npm test', output: 'ok' }] } })
  await service.store.update(done.id, { events: doneEvents })
  const activeEvents = Array.from({ length: 60 }, (_, i) => ({ id: `a-${i}`, at: `2026-12-30T00:00:${String(i).padStart(2, '0')}.000Z`, type: 'review', title: `a-${i}`, text: '公开' }))
  activeEvents.push({ id: 'a-thinking', at: '2026-12-30T00:00:59.500Z', type: 'reasoning', title: 'hidden', text: 'hidden' })
  await service.store.update(active.id, { events: activeEvents })

  const { value } = await call('snapshot', { cursor: true,})
  const slim = value.tasks.find(row => row.id === done.id)
  const open = value.tasks.find(row => row.id === active.id)
  assert.equal(value.truncated, false, 'slimming completed events is not a truncation')
  assert.equal(slim.events.length, 51, 'last 50 public events plus the last trustworthy result event')
  assert.equal(slim.events[0].id, 'd-5')
  assert.equal(slim.events[0].type, 'result')
  assert.equal(slim.events.some(event => event.id === 'd-10'), true, 'the most recent 50 public events stay')
  assert.equal(slim.events.some(event => event.id === 'd-9'), false)
  assert.equal(slim.events.some(event => /thinking|reasoning/.test(event.type)), false)
  assert.equal(slim.completedAt, '2026-12-30T08:00:00.000Z')
  assert.equal(slim.result.summary, '报告正文')
  assert.deepEqual(slim.result.changedFiles, ['a.js'])
  assert.deepEqual(slim.result.openIssues, ['遗留'])
  assert.deepEqual(slim.result.checks, [{ name: 'c', status: 'passed', command: 'npm test', output: 'ok' }])
  assert.doesNotMatch(JSON.stringify(value), /hidden/)

  // 非 completed 任务不做事件精简：60 条公开事件全部保留。
  assert.equal(open.events.length, 60)
  assert.equal(open.events[0].id, 'a-0')
  assert.equal(open.events.at(-1).id, 'a-59')

  // replay 读取完整公开事件，不受快照精简影响；thinking/reasoning 仍被过滤。
  const firstPage = await call('task/events/replay', { taskId: done.id, after: 0, limit: 15 })
  assert.equal(firstPage.ok, true)
  assert.equal(firstPage.value.latestSeq, 60)
  assert.equal(firstPage.value.hasMore, true)
  assert.deepEqual(firstPage.value.events.map(event => event.id).slice(0, 3), ['d-0', 'd-1', 'd-2'])
  assert.equal(firstPage.value.events.some(event => event.id === 'd-thinking' || /thinking|reasoning/.test(event.type)), false)
  const lastPage = await call('task/events/replay', { taskId: done.id, after: 45, limit: 100 })
  assert.equal(lastPage.value.hasMore, false)
  assert.equal(lastPage.value.nextCursor, 60)
  assert.equal(lastPage.value.events.length, 15)
  assert.equal(lastPage.value.events.at(-1).id, 'd-59')
})

test('1.8.3 stats cache follows generation/mutationRevision/settings and the server-local day', async t => {
  const { call, createTask, service } = await setup(t)
  const completedAt = new Date().toISOString()
  const done = await createTask({ requestId: 'stats-done' })
  await service.store.update(done.id, { status: 'completed', notificationStatus: 'consumed', completedAt })
  const first = (await call('snapshot', { cursor: true,})).value
  assert.equal(first.stats.completedToday, 1)
  assert.equal(first.stats.history, 1)

  // 同一天、无变化：命中缓存，数值一致。
  const second = (await call('snapshot', { cursor: true,})).value
  assert.deepEqual(second.stats, first.stats)
  assert.equal(second.mutationRevision, first.mutationRevision)

  // 普通提交（mutationRevision 变化）让缓存失效：新增任务立刻计入 stats。
  const pending = await createTask({ requestId: 'stats-pending' })
  await service.store.update(pending.id, { notificationStatus: 'pending' })
  const third = (await call('snapshot', { cursor: true,})).value
  assert.ok(third.mutationRevision > first.mutationRevision)
  assert.equal(third.stats.total, 2)
  assert.equal(third.stats.needsAttention, 1)

  // settings 指纹变化让缓存失效：关掉“完成后移入历史”后 completed 不再计入 history。
  await call('settings/update', { patch: { moveCompletedToHistory: false } })
  const fourth = (await call('snapshot', { cursor: true,})).value
  assert.equal(fourth.stats.history, 0)
  assert.equal(fourth.stats.current, 2)
  await call('settings/update', { patch: { moveCompletedToHistory: true } })

  // 跨过服务端本地 0 点：completedToday 归零（缓存键含 serverDayKey，不能返回昨日缓存）。
  const RealDate = Date
  const tomorrow = new Date(Date.now() + 36 * 60 * 60 * 1000)
  class NextDay extends RealDate {
    constructor(...args) { if (args.length === 0) super(tomorrow.getTime()); else super(...args) }
    static now() { return tomorrow.getTime() }
  }
  globalThis.Date = NextDay
  try {
    const nextDay = (await call('snapshot', { cursor: true,})).value
    assert.equal(nextDay.stats.completedToday, 0)
    assert.equal(nextDay.stats.total, 2)
    assert.equal(nextDay.stats.history, 1)
  } finally {
    globalThis.Date = RealDate
  }
  const back = (await call('snapshot', { cursor: true,})).value
  assert.equal(back.stats.completedToday, 1, 'same-day cache key is stable again')
})

test('1.8.3 area=active (active-first) and area=history are opt-in with independent cursors and global stats', async t => {
  const { call, createTask, service } = await setup(t)
  const queued = await createTask({ requestId: 'area-queued' })
  const dispatched = await createTask({ requestId: 'area-dispatched' })
  await service.store.update(dispatched.id, { status: 'dispatched' })
  const attention = await createTask({ requestId: 'area-attention' })
  await service.store.update(attention.id, { status: 'completed', notificationStatus: 'pending' })
  const history = []
  for (let i = 0; i < 23; i++) {
    const row = await createTask({ requestId: `area-history-${i}` })
    await service.store.update(row.id, { status: 'completed', notificationStatus: 'consumed', completedAt: new Date(Date.now() - i * 1000).toISOString() })
    history.push(row.id)
  }
  const cancelled = await createTask({ requestId: 'area-cancelled' })
  await service.store.update(cancelled.id, { status: 'cancelled', notificationStatus: 'none' })
  const stopped = await createTask({ requestId: 'area-stopped' })
  await service.store.update(stopped.id, { status: 'stopped', notificationStatus: 'none' })

  const all = (await call('snapshot', { cursor: true,})).value
  assert.equal(all.tasks.length, 28)
  assert.equal(all.area, undefined)
  assert.equal(all.resetCursor, true)

  const active = (await call('snapshot', { cursor: true, area: 'active' })).value
  assert.equal(active.area, 'active')
  assert.equal(active.resetCursor, true)
  assert.equal(active.nextOffset, null)
  assert.deepEqual(active.stats, all.stats, 'global authoritative stats')
  const activeIds = active.tasks.map(row => row.id)
  assert.ok(activeIds.slice(0, 3).includes(queued.id))
  assert.ok(activeIds.slice(0, 3).includes(dispatched.id))
  assert.ok(activeIds.slice(0, 3).includes(attention.id), 'needsAttention comes from classifyTask, not only ACTIVE_TASK_STATES')
  assert.equal(activeIds.length, 3 + 20, 'active ∪ needsAttention ∪ recent 20')
  assert.equal(new Set(activeIds).size, 23)
  assert.deepEqual(activeIds.slice(0, 3), [queued.id, dispatched.id, attention.id], 'active/attention tasks come first')
  assert.equal(activeIds.includes(history[0]), false, 'older history tasks stay out of the active-first window')

  const past = (await call('snapshot', { cursor: true, area: 'history' })).value
  assert.equal(past.area, 'history')
  assert.deepEqual(past.stats, all.stats)
  const pastIds = past.tasks.map(row => row.id)
  assert.equal(pastIds.length, 25, '23 completed + cancelled + stopped')
  assert.equal(pastIds.includes(queued.id), false)
  assert.equal(pastIds.includes(attention.id), false, 'pending notification is not history')
  assert.ok(pastIds.includes(stopped.id))
  // 独立游标：offset 在该分区自己的过滤列表上推进。
  const page = (await call('snapshot', { cursor: true, area: 'history', offset: 20 })).value
  assert.deepEqual(page.tasks.map(row => row.id), pastIds.slice(20))
  assert.equal(page.nextOffset, null)
  assert.equal(page.area, 'history')

  for (const area of ['bogus', 1, null]) {
    const bad = await call('snapshot', { cursor: true, area })
    assert.equal(bad.ok, false)
    assert.equal(bad.error.code, 'invalid-input')
  }
  // 增量参数不能和 area/offset 混用。
  const baseline = baselineOf(all)
  const mixed = await incrementalCall(call, baseline, { area: 'active' })
  assert.equal(mixed.ok, false)
  assert.equal(mixed.error.code, 'invalid-input')
  const paged = await incrementalCall(call, baseline, { offset: 100 })
  assert.equal(paged.ok, false)
  assert.equal(paged.error.code, 'invalid-input')
})

test('1.8.3 snapshot validates incremental opt-in fields strictly', async t => {
  const { call } = await setup(t)
  const full = (await call('snapshot', { cursor: true,})).value
  const baseline = baselineOf(full)
  for (const payload of [
    { afterSeq: 0 },
    { afterSeq: 0, baseSeq: 0, mutationRevision: 0 },
    { ...baseline, afterSeq: -1 },
    { ...baseline, baseSeq: 1.5 },
    { ...baseline, mutationRevision: '0' },
    { ...baseline, generation: { store: 1 } },
    { ...baseline, generation: { store: 1, settings: 0, extra: 2 } },
    { ...baseline, generation: [] },
    { ...baseline, generation: { store: -1, settings: 0 } },
    { ...baseline, unknown: true },
  ]) {
    const result = await call('snapshot', { cursor: true, ...payload })
    assert.equal(result.ok, false, JSON.stringify(payload))
    assert.equal(result.error.code, 'invalid-input', JSON.stringify(payload))
  }
  // 1.12.0：不带 cursor:true 时忽略增量字段，返回无游标字段的普通全量页（不报错）；cursor 必须是布尔。
  const legacy = await call('snapshot', { ...baseline, afterSeq: -1 })
  assert.equal(legacy.ok, true)
  assert.equal(Object.hasOwn(legacy.value, 'generation'), false)
  assert.equal(Object.hasOwn(legacy.value, 'resetCursor'), false)
  assert.equal(Object.hasOwn(legacy.value, 'afterSeq'), false)
  assert.ok(Array.isArray(legacy.value.tasks))
  for (const bad of ['true', 1, null, {}]) {
    const result = await call('snapshot', { cursor: bad })
    assert.equal(result.ok, false, JSON.stringify(bad))
    assert.equal(result.error.code, 'invalid-input')
  }
})

test('1.8.4 task/action acknowledge archives failed tasks requester-only with validation, idempotency and snapshot projection', async t => {
  const { call, createTask, service, stateFile } = await setup(t)
  const failed = await createTask({ requestId: 'ack-rpc-failed' })
  await service.store.update(failed.id, { status: 'failed', failureStage: 'route', deliveryError: 'model route 503' })
  const queued = await createTask({ requestId: 'ack-rpc-queued' })
  const saved = (await service.store.list()).find(row => row.id === failed.id)
  const action = { taskId: failed.id, sourceSessionId: source, action: 'acknowledge', expectedUpdatedAt: saved.updatedAt }
  const seqBefore = await service.latestTaskEventSeq()
  const eventsBefore = await service.replayTaskEvents({ limit: 500 })
  const storedBefore = JSON.parse(await readFile(stateFile, 'utf8'))

  const beforeSnapshot = await call('snapshot', { cursor: true, sessionId: source })
  assert.equal(beforeSnapshot.ok, true)
  assert.equal(beforeSnapshot.value.stats.needsAttention, 1)
  assert.equal(beforeSnapshot.value.stats.history, 0)
  const beforeProjected = beforeSnapshot.value.tasks.find(row => row.id === failed.id)
  assert.equal(beforeProjected.needsAttention, true)
  assert.equal(beforeProjected.isHistory, false)
  assert.equal(beforeProjected.acknowledgedAt, undefined)

  for (const bad of [
    { ...action, action: 'archive' },
    { ...action, expectedUpdatedAt: 123 },
    { ...action, expectedUpdatedAt: '' },
    { ...action, expectedUpdatedAt: 'x'.repeat(65) },
    { ...action, unexpected: true },
    { ...action, taskId: '' },
  ]) {
    const denied = await call('task/action', bad)
    assert.equal(denied.ok, false, JSON.stringify(bad))
    assert.equal(denied.error.code, 'invalid-input', JSON.stringify(bad))
  }
  assert.equal((await call('task/action', { ...action, sourceSessionId: target })).error.code, 'forbidden')
  assert.equal((await call('task/action', { ...action, taskId: queued.id, expectedUpdatedAt: queued.updatedAt })).error.code, 'conflict')
  assert.equal((await call('task/action', { ...action, expectedUpdatedAt: '2000-01-01T00:00:00.000Z' })).error.code, 'conflict')
  assert.equal((await service.store.list()).find(row => row.id === failed.id).acknowledgedAt, undefined)

  const acked = await call('task/action', action)
  assert.equal(acked.ok, true)
  assert.equal(acked.value.taskId, failed.id)
  assert.equal(acked.value.status, 'failed')
  assert.equal(acked.value.requesterId, source)
  assert.equal(acked.value.acknowledgedBy, source)
  assert.equal(acked.value.alreadyAcknowledged, false)
  assert.ok(Number.isFinite(Date.parse(acked.value.acknowledgedAt)))

  const after = (await service.store.list()).find(row => row.id === failed.id)
  assert.equal(after.status, 'failed')
  assert.equal(after.deliveryError, 'model route 503')
  assert.equal(after.notificationStatus, saved.notificationStatus)
  assert.equal(after.acknowledgedAt, acked.value.acknowledgedAt)
  assert.deepEqual(after.events, saved.events)
  assert.equal(await service.latestTaskEventSeq(), seqBefore)
  assert.deepEqual(await service.replayTaskEvents({ limit: 500 }), eventsBefore)
  const persisted = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(persisted.eventSequence, storedBefore.eventSequence)
  assert.equal(persisted.tasks.find(row => row.id === failed.id).acknowledgedAt, acked.value.acknowledgedAt)
  assert.equal(persisted.tasks.find(row => row.id === failed.id).acknowledgedBy, source)
  assert.equal(persisted.tasks.find(row => row.id === failed.id).status, 'failed')

  const repeated = await call('task/action', action)
  assert.equal(repeated.ok, true)
  assert.equal(repeated.value.alreadyAcknowledged, true)
  assert.equal(repeated.value.acknowledgedAt, acked.value.acknowledgedAt)
  assert.equal((await service.store.list()).find(row => row.id === failed.id).updatedAt, after.updatedAt)

  const snapshot = await call('snapshot', { cursor: true, sessionId: source })
  assert.equal(snapshot.ok, true)
  const projected = snapshot.value.tasks.find(row => row.id === failed.id)
  assert.equal(projected.acknowledgedAt, acked.value.acknowledgedAt)
  assert.equal(projected.acknowledgedBy, source)
  assert.equal(projected.status, 'failed')
  assert.equal(projected.needsAttention, false)
  assert.equal(projected.isHistory, true)
  assert.equal(snapshot.value.stats.history, 1)
  assert.equal(snapshot.value.stats.needsAttention, 0)
  assert.equal(snapshot.value.stats.current, 1)

  const unknown = await createTask({ requestId: 'ack-rpc-unknown' })
  await service.store.transition(unknown.id, ['queued'], { status: 'delivery-unknown' })
  const unknownAck = await call('task/action', { taskId: unknown.id, sourceSessionId: source, action: 'acknowledge' })
  assert.equal(unknownAck.ok, true)
  assert.equal(unknownAck.value.status, 'delivery-unknown')
  assert.equal(unknownAck.value.acknowledgedBy, source)
})

test('1.9.0 effectiveModules comes from persisted settings on fresh apply', async t => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { apply } = await import('../index.js')
  const root = await fs.mkdtemp(path.join(os.default.tmpdir(), 'dsh-190-modules-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const stateFile = path.join(root, 'reviews.json')
  await fs.writeFile(stateFile, JSON.stringify({ version: 1, settings: { modules: { peerChat: false } }, requests: [] }))
  let registered
  const ctx = {
    inject() {},
    on() { return () => {} },
    tools: { register(def) { registered ??= {}; registered[def.name] = def } },
    connection: { fetch: { register() { return async () => {} } } },
    get: name => name === 'sessionCollab' ? registered?.service : undefined,
    logger: { warn() {} },
  }
  const service = apply(ctx, { stateFile })
  assert.deepEqual(service.effectiveModules, { peerChat: false, archiveCleanup: true, roleManager: true })
  await service.dispose()
})

test('1.9.0 peer chat RPC works across cwd and wakes offline target', async t => {
  const { call, service, items, chatStore } = await setup(t)
  const peer = 'session-cross-cwd-peer'
  const otherRoot = path.join(path.dirname(service.store.filePath), 'other-workspace')
  await mkdir(otherRoot, { recursive: true })
  items.push({ sessionId: peer, cwd: otherRoot, running: false })
  let acquired = 0
  service.chats = createChatService({
    store: chatStore,
    registerChatMessage: service.registerChatMessage,
    roleSessions: { list: async () => [] },
    acquireAgent: async id => {
      acquired += 1
      assert.equal(id, peer)
      return { id: peer, followup() { return Promise.resolve() } }
    },
    getService: name => name === 'agents' ? { get: () => undefined }
      : name === 'sessionQuery' ? { readSession: async id => ({ session: { id, cwd: id === peer ? otherRoot : items.find(row => row.sessionId === id)?.cwd } }) }
        : name === 'workspaceRegistry' ? { archivedSessionIds: [] } : undefined,
  })
  const actor = 'session-origin'
  const sent = await call('peer_chat_send', { sessionId: actor, to: peer, text: '跨目录唤醒', requestId: 'rpc-cross-cwd' })
  assert.equal(sent.ok, true, JSON.stringify(sent.error))
  assert.equal(acquired, 1)
  const read = await call('peer_chat_read', { sessionId: peer, threadId: sent.value.thread.id, after: 0, limit: 10 })
  assert.equal(read.ok, true)
  assert.equal(read.value.messages.length, 1)
  const deleted = await call('peer_chat_thread_delete', { sessionId: peer, threadId: sent.value.thread.id, confirm: true })
  assert.equal(deleted.ok, true)
})

test('1.11.0 incremental snapshot falls back to full after soft delete, restore and purge', async t => {
  const { call, service } = await setup(t)
  service.roleSessions = { list: async () => [] }
  const old = '2026-10-01T00:00:00.000Z'
  const created = (await service.store.create({ requesterId: source, targetSessionId: target, repoPath: process.cwd(), task: 'incremental soft delete', acceptance: 'ok', requestId: 'inc-sd-1' })).task
  await service.store.update(created.id, { status: 'completed', notificationStatus: 'consumed', updatedAt: old, createdAt: old })
  const full = (await call('snapshot', { cursor: true, sessionId: source })).value
  assert.deepEqual(full.tasks.map(row => row.id), [created.id])
  const baseline = baselineOf(full)
  const previewResp = await call('task/archive-cleanup', { dryRun: true, scope: { kind: 'all' } })
  assert.equal(previewResp.ok, true, JSON.stringify(previewResp.error))
  const preview = previewResp.value
  const receipt = await call('task/archive-cleanup', { confirm: true, expectedCount: preview.expectedCount, scope: { kind: 'all' }, previewToken: preview.previewToken })
  assert.equal(receipt.ok, true, JSON.stringify(receipt.error))
  const afterDelete = (await incrementalCall(call, baseline, { sessionId: source })).value
  assert.equal(afterDelete.resetCursor, true)
  assert.deepEqual(afterDelete.tasks, [])
  const baseline2 = baselineOf(afterDelete)
  const restored = await call('task/archive-restore', { batchId: receipt.value.batchId })
  assert.equal(restored.ok, true, JSON.stringify(restored.error))
  const afterRestore = (await incrementalCall(call, baseline2, { sessionId: source })).value
  assert.equal(afterRestore.resetCursor, true)
  assert.deepEqual(afterRestore.tasks.map(row => row.id), [created.id])
  const baseline3 = baselineOf(afterRestore)
  const preview2 = (await call('task/archive-cleanup', { dryRun: true, scope: { kind: 'all' } })).value
  const receipt2 = await call('task/archive-cleanup', { confirm: true, expectedCount: preview2.expectedCount, scope: { kind: 'all' }, previewToken: preview2.previewToken })
  assert.equal(receipt2.ok, true)
  const purged = await service.store.expireTrash(Date.now() + 8 * 24 * 60 * 60 * 1000)
  assert.equal(purged.purged, 1)
  const afterPurge = (await incrementalCall(call, baseline3, { sessionId: source })).value
  assert.equal(afterPurge.resetCursor, true)
  assert.deepEqual(afterPurge.tasks, [])
})
