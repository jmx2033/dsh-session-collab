import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { acquireReviewAgent, createReviewService } from '../review.js'
import { saveCustomRole } from '../collab-role-config.js'
import { loadReviewState, loadSettings, resolveReviewStateFile, updateReviewState } from '../settings.js'
import { createHash } from 'node:crypto'
import { findGitRoot, resolveReviewWorkspace } from '../workspace.js'

async function fixture({ astraProviders = ['openminds-me', 'xingchiapi-me'], globalEfforts = ['max', 'xhigh'] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-review-contract-'))
  const stateFile = path.join(root, 'state', 'tasks.json')
  const defaultWorkspace = path.join(root, 'default-review')
  const repository = path.join(root, 'source-repo')
  await mkdir(path.join(repository, '.git'), { recursive: true })
  await writeFile(path.join(repository, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  const sessionMap = new Map()
  const workspaces = new Map()
  let workspaceSequence = 0
  let resolveCount = 0
  let createCount = 0
  let mintedCount = 0
  const renames = []
  const titles = new Map([['session-source', '方案评审']])
  const registry = {
    async resolveByPath(directory) {
      const canonical = await realpath(directory)
      return [...workspaces.values()].find(workspace => workspace.path === canonical)
    },
    async create(directory) {
      const canonical = await realpath(directory)
      const existing = [...workspaces.values()].find(workspace => workspace.path === canonical)
      if (existing) return existing
      const workspace = { id: `workspace-${++workspaceSequence}`, path: canonical, sessionIds: [] }
      workspaces.set(workspace.id, workspace)
      return workspace
    },
    get(id) { return workspaces.get(id) },
    list() { return [...workspaces.values()] },
  }
  const presetService = {
    async list() { return [{ id: 'dsh-stack', name: 'dsh-stack模式' }, { id: 'standard', name: 'standard' }] },
    async resolve(id) { return id === 'dsh-stack' || id === 'standard' ? { id } : { id, broken: 'missing' } },
    composedPreset(agentCtx) { return agentCtx.preset },
  }
  function makeAgent(id, workspace, preset, cwd) {
    let selection
    const agentCtx = { preset }
    return {
      id,
      ctx: agentCtx,
      session: { header: { cwd: cwd || workspace?.path } },
      followup() {},
      model: {
        current: () => selection && { ...selection },
        select(value) { selection = { ...value } },
      },
      workspace,
    }
  }
  const sessionController = {
    async create({ sessionId, workspaceId, agentPreset, cwd }) {
      createCount++
      const workspace = workspaces.get(workspaceId)
      if (workspaceId && !workspace) throw new Error('unknown workspace')
      if (workspaceId && cwd) throw new Error('workspaceId and cwd cannot be supplied together')
      const id = sessionMap.has(sessionId) ? `session-minted-${++mintedCount}` : sessionId
      const agent = makeAgent(id, workspace, agentPreset, cwd)
      sessionMap.set(id, agent)
      workspace?.sessionIds.push(id)
      return { sessionId: id, agentPreset }
    },
    async resolveAgent(id) {
      resolveCount++
      const agent = sessionMap.get(id)
      return agent ? { agent } : { error: { code: 'session/not-found', message: `unknown session ${id}` } }
    },
    async list(_request, signal) {
      signal?.throwIfAborted?.()
      const ids = new Set(['session-source', ...sessionMap.keys(), ...titles.keys()])
      return { items: [...ids].map(sessionId => ({ sessionId, projections: { values: { title: titles.get(sessionId) ?? null } } })) }
    },
    async rename(request) {
      renames.push({ ...request })
      titles.set(request.sessionId, request.title)
      return { sessionId: request.sessionId, title: request.title, seq: 1 }
    },
  }
  const modelRows = new Map()
  for (const provider of astraProviders) {
    modelRows.set(provider, [{ id: 'gpt-6.3-astra', name: 'Astra' }, { id: 'gpt-6.1-sol', name: 'Sol' }])
  }
  const llm = {
    listProviders: () => [...modelRows.keys()].map(id => ({ id, name: id })),
    async listModels(provider) { return modelRows.get(provider) || [] },
    async resolveModelInfo(provider, model) {
      if (!modelRows.get(provider)?.some(row => row.id === model)) throw new Error('model unavailable')
      return { reasoning: { efforts: globalEfforts.map(id => ({ id })) } }
    },
    async resolveCallConfig(config) {
      if (!modelRows.get(config.provider)?.some(row => row.id === config.model)) throw new Error('model unavailable')
      if (!globalEfforts.includes(config.reasoningEffort)) throw new Error('reasoning effort unavailable')
      return { ...config }
    },
  }
  const teamModeCalls = []
  const teamEnabled = new Set()
  const agentTeams = {
    isEnabled(agent) { return teamEnabled.has(agent?.id) },
    async setEnabled(agent, enabled, signal) {
      teamModeCalls.push({ id: agent?.id, enabled })
      if (enabled) teamEnabled.add(agent?.id)
      else teamEnabled.delete(agent?.id)
    },
  }
  const warnings = []
  const permissionCalls = []
  const permissionState = new Map()
  const permissionFlushes = []
  const permissionPresets = {
    resolve(name) {
      if (name === 'workspace-write') return { sandbox: 'workspace-write', approval: 'ask', name }
      if (name === 'danger-full-access') return { sandbox: 'danger-full-access', approval: 'never', name }
      throw new Error(`unknown permission preset: ${name}`)
    },
    current(session) { return permissionState.get(session) ?? 'workspace-write' },
    set(session, name) {
      permissionState.set(session, name)
      permissionCalls.push({ session, name })
    },
  }
  const sessions = {
    async flush(session) { permissionFlushes.push(session) },
  }
  const ctx = {
    get(name) {
      return ({ llm, agentPresets: presetService, workspaceRegistry: registry, sessionController, agentTeams, permissionPresets, sessions })[name]
    },
    logger: { warn(message) { warnings.push(message) } },
  }
  const exec = {
    agent: {
      id: 'session-source',
      session: { header: { cwd: repository } },
      model: { current: () => ({ provider: 'source-provider', model: 'source-model' }) },
    },
  }
  const config = {
    stateFile,
    reviewSettings: {
      defaultWorkspace,
      ...(astraProviders[0] ? { reviewProvider: astraProviders[0], reviewModel: 'gpt-6.3-astra' } : {}),
    },
  }
  const delegateCalls = []
  const service = {
    tools: {
      async delegate(args, _exec, review, options) {
        delegateCalls.push({ args, review, options })
        return { taskId: 'task-1', status: 'queued', duplicateRequest: false }
      },
    },
  }
  return {
    root, config, ctx, exec, llm, registry, sessionController, sessionMap, workspaces, modelRows, presetService,
    repository, defaultWorkspace, delegateCalls, renames, titles, teamModeCalls, warnings, permissionCalls, permissionState, permissionFlushes,
    service,
    get resolveCount() { return resolveCount },
    get createCount() { return createCount },
    get mintedCount() { return mintedCount },
    createService: archiver => createReviewService(ctx, config, service, archiver),
    dispose: () => rm(root, { recursive: true, force: true }),
  }
}

test('collab_spawn develop creates a scoped write task with role metadata and idempotent receipt', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const args = {
    collabRoleId: 'develop', task: '实现新入口', acceptance: '测试通过', repoPath: f.repository, writeScopes: ['src'], requestId: 'spawn-develop-1', roleTag: 'jingwei:develop',
  }
  const first = await reviews.spawn(args, f.exec)
  assert.equal(first.collabRoleId, 'develop')
  assert.equal(first.roleTag, args.roleTag)
  assert.equal(first.roleLabel, '开发')
  assert.equal(first.accessMode, 'write')
  assert.deepEqual(first.writeScopes, ['src'])
  assert.equal(f.delegateCalls.length, 1)
  assert.equal(f.delegateCalls[0].args.accessMode, 'write')
  assert.equal(f.delegateCalls[0].args.roleTag, args.roleTag)
  assert.deepEqual(f.delegateCalls[0].args.writeScopes, ['src'])
  assert.equal(f.delegateCalls[0].review, undefined)
  assert.equal(f.delegateCalls[0].options.metadata.origin, 'spawn')
  assert.equal(f.delegateCalls[0].options.metadata.collabRoleId, 'develop')
  assert.equal(f.delegateCalls[0].options.metadata.agentPresetId, 'dsh-stack')
  assert.equal(f.titles.get(first.targetSessionId || f.delegateCalls[0].args.targetSessionId), '同砚·开发：实现新入口')

  const duplicate = await reviews.spawn(args, f.exec)
  assert.equal(duplicate.duplicateRequest, true)
  assert.equal(duplicate.roleTag, args.roleTag)
  assert.equal(f.delegateCalls.length, 1)
  const record = (await loadReviewState(f.config)).requests.find(row => row.requestId === args.requestId)
  assert.equal(record.roleTag, args.roleTag)
  assert.equal(record.receipt.roleTag, args.roleTag)
  await assert.rejects(reviews.spawn({ ...args, collabRoleId: 'review', accessMode: 'read', writeScopes: [] }, f.exec), /different collaboration request/)
  await assert.rejects(reviews.spawn({ ...args, roleTag: 'jingwei:verify' }, f.exec), /different collaboration request/)
  await assert.rejects(reviews.spawn({ ...args, requestId: 'spawn-role-tag-invalid', roleTag: 'bad role' }, f.exec), /roleTag/)
})

test('collab_spawn review uses new defaults and never applies legacy review permission modes', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const args = {
    collabRoleId: 'review', task: '审查新入口', acceptance: '只审不改', repoPath: f.repository, requestId: 'spawn-review-1',
  }
  const receipt = await reviews.spawn(args, f.exec)
  assert.equal(f.delegateCalls.length, 1)
  assert.equal(f.delegateCalls[0].args.accessMode, 'read')
  assert.deepEqual(f.delegateCalls[0].args.writeScopes, [])
  assert.equal(f.delegateCalls[0].review, undefined)
  assert.equal(f.delegateCalls[0].options.metadata.origin, 'spawn')
  assert.equal(f.titles.get(receipt.targetSessionId || f.delegateCalls[0].args.targetSessionId), '同砚·审查：审查新入口')
  assert.deepEqual(f.permissionCalls.map(row => row.name), ['danger-full-access'])
  assert.deepEqual(f.teamModeCalls, [{ id: receipt.targetSessionId, enabled: true }])

  const second = await reviews.spawn({ ...args, requestId: 'spawn-review-write', accessMode: 'write', writeScopes: ['src'] }, f.exec)
  assert.equal(second.accessMode, 'write')
  assert.deepEqual(f.delegateCalls.at(-1).args.writeScopes, ['src'])
  assert.deepEqual(f.permissionCalls.map(row => row.name), ['danger-full-access', 'danger-full-access'])
  assert.deepEqual(f.teamModeCalls, [
    { id: receipt.targetSessionId, enabled: true },
    { id: second.targetSessionId, enabled: true },
  ])
})

test('collab_spawn without explicit or role route uses the configured review default', async t => {
  const f = await fixture()
  t.after(f.dispose)
  await f.createService().updateSettings({ reviewProvider: 'openminds-me', reviewModel: 'gpt-6.3-astra', routePool: [] })
  const reviews = f.createService()
  const receipt = await reviews.spawn({
    collabRoleId: 'research', task: '默认模型派发', acceptance: '采用同砚默认', repoPath: f.repository, requestId: 'spawn-configured-default',
  }, f.exec)
  assert.notEqual(receipt.modelRouteExplicit, true)
  assert.deepEqual(receipt.modelRoute, { provider: 'openminds-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' })
  assert.deepEqual(f.sessionMap.get(receipt.targetSessionId).model.current(), receipt.modelRoute)
  assert.deepEqual(f.delegateCalls[0].options.metadata.modelRoute, receipt.modelRoute)
})

test('different built-in roles can use different model providers while explicit route still wins', async t => {
  const f = await fixture()
  t.after(f.dispose)
  await f.createService().updateSettings({
    reviewProvider: 'openminds-me', reviewModel: 'gpt-6.3-astra', routePool: [],
    roleModelRoutes: {
      review: { provider: 'openminds-me', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' },
      research: { provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' },
    },
  })
  const reviews = f.createService()
  const base = { sourceSessionId: f.exec.agent.id, task: '角色模型路由', acceptance: '各用各的', repoPath: f.repository }
  const review = await reviews.spawn({ ...base, collabRoleId: 'review', requestId: 'role-route-review' }, f.exec)
  const research = await reviews.spawn({ ...base, collabRoleId: 'research', requestId: 'role-route-research' }, f.exec)
  assert.deepEqual(review.modelRoute, { provider: 'openminds-me', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' })
  assert.deepEqual(research.modelRoute, { provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' })
  assert.deepEqual(f.sessionMap.get(review.targetSessionId).model.current(), review.modelRoute)
  assert.deepEqual(f.sessionMap.get(research.targetSessionId).model.current(), research.modelRoute)
  const explicit = { provider: 'xingchiapi-me', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }
  const overridden = await reviews.spawn({ ...base, collabRoleId: 'review', requestId: 'role-route-explicit', modelRoute: explicit }, f.exec)
  assert.deepEqual(overridden.modelRoute, explicit)
})

test('spawn permission and built-in default access follow configurable settings', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  await reviews.updateSettings({ sessionDefaults: { permissionPreset: 'workspace-write' }, roleDefaultAccessModes: { review: 'write' } })
  const receipt = await reviews.spawn({
    collabRoleId: 'review', task: '可调默认权限', acceptance: '按设置', repoPath: f.repository, writeScopes: ['src'], requestId: 'settings-defaults',
  }, f.exec)
  assert.equal(receipt.accessMode, 'write')
  assert.deepEqual(f.delegateCalls[0].args.writeScopes, ['src'])
  assert.equal(f.ctx.get('permissionPresets').current(f.sessionMap.get(receipt.targetSessionId).session), 'workspace-write')
  await assert.rejects(reviews.updateSettings({ roleDefaultAccessModes: { unknown: 'write' } }), /unknown role/)
  await assert.rejects(reviews.updateSettings({ spawnPermissionPreset: 'invalid' }), /read-only/)
  await assert.rejects(reviews.updateSettings({ spawnPermissionPreset: 'workspace-write' }), /read-only/)
  await assert.rejects(reviews.updateSettings({ reviewFullAccess: false }), /read-only/)
  await assert.rejects(reviews.updateSettings({ reviewSubagents: false }), /read-only/)
})

test('legacy review and spawn(review) share the same read request identity without upgrading', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const reviewArgs = {
    sourceSessionId: f.exec.agent.id, task: '跨入口幂等', acceptance: '同一请求', repoPath: f.repository, requestId: 'cross-review-spawn',
  }
  await reviews.create(reviewArgs, f.exec)
  const duplicate = await reviews.spawn({ ...reviewArgs, collabRoleId: 'review' }, f.exec)
  assert.equal(duplicate.duplicateRequest, true)
  assert.equal(f.delegateCalls.length, 1)
  await assert.rejects(reviews.spawn({ ...reviewArgs, collabRoleId: 'review', accessMode: 'write', writeScopes: ['src'] }, f.exec), /different collaboration request/)
})

test('legacy create resumes an unfinished spawn(review) reservation using the spawn plan', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const original = f.service.tools.delegate
  let failOnce = true
  f.service.tools.delegate = async function (...args) {
    if (failOnce) { failOnce = false; throw new Error('injected deliver failure') }
    return original.apply(this, args)
  }
  const reviews = f.createService()
  const base = { sourceSessionId: f.exec.agent.id, task: '中断的 spawn 预约', acceptance: '恢复不换计划', repoPath: f.repository, requestId: 'spawn-unfinished' }
  await assert.rejects(reviews.spawn({ ...base, collabRoleId: 'review' }, f.exec), /injected deliver failure/)
  assert.equal(f.delegateCalls.length, 0)
  const resumed = await reviews.create(base, f.exec)
  assert.equal(resumed.collabRoleId, 'review')
  assert.equal(f.delegateCalls.length, 1)
  assert.equal(f.delegateCalls[0].review, undefined)
  assert.equal(f.delegateCalls[0].options.metadata.origin, 'spawn')
  assert.deepEqual(f.permissionCalls.map(row => row.name), ['danger-full-access'])
  assert.deepEqual(f.teamModeCalls, [{ id: f.delegateCalls[0].args.targetSessionId, enabled: true }])
  assert.equal(f.createCount, 1)
})

test('spawn resumes an unfinished legacy review reservation using the legacy plan', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const original = f.service.tools.delegate
  let failOnce = true
  f.service.tools.delegate = async function (...args) {
    if (failOnce) { failOnce = false; throw new Error('injected legacy deliver failure') }
    return original.apply(this, args)
  }
  const reviews = f.createService()
  const base = { sourceSessionId: f.exec.agent.id, task: '中断的 legacy 预约', acceptance: '恢复原计划', repoPath: f.repository, requestId: 'legacy-unfinished' }
  await assert.rejects(reviews.create(base, f.exec), /injected legacy deliver failure/)
  assert.equal(f.delegateCalls.length, 0)
  const resumed = await reviews.spawn({ ...base, collabRoleId: 'review' }, f.exec)
  assert.equal(resumed.taskId, 'task-1')
  assert.equal(f.delegateCalls.length, 1)
  assert.ok(f.delegateCalls[0].review)
  assert.equal(f.delegateCalls[0].options?.metadata?.origin, undefined)
})

test('spawn duplicate restores archived read targets but never auto-restores write tasks', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const restored = []
  const archiver = {
    async registerCreatedCandidate() { return true },
    async confirmCreatedCandidate() { return true },
    discardCreatedCandidate() {},
    async restore(sessionId) { restored.push(sessionId) },
  }
  const reviews = f.createService(archiver)
  const readArgs = { collabRoleId: 'review', sourceSessionId: f.exec.agent.id, task: '只读重复恢复', acceptance: '恢复目标', repoPath: f.repository, requestId: 'spawn-read-restore' }
  await reviews.spawn(readArgs, f.exec)
  const targetId = f.delegateCalls[0].args.targetSessionId
  await reviews.spawn(readArgs, f.exec)
  assert.deepEqual(restored, [targetId])

  restored.length = 0
  const writeArgs = { collabRoleId: 'develop', sourceSessionId: f.exec.agent.id, task: '写任务重复不恢复', acceptance: '不自动恢复', repoPath: f.repository, writeScopes: ['src'], requestId: 'spawn-write-restore' }
  await reviews.spawn(writeArgs, f.exec)
  await reviews.spawn(writeArgs, f.exec)
  assert.deepEqual(restored, [])
})

test('concurrent spawn calls with the same requestId create one session and one delegation', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const args = { collabRoleId: 'research', sourceSessionId: f.exec.agent.id, task: '并发同键', acceptance: '只创建一个', repoPath: f.repository, requestId: 'spawn-concurrent-1' }
  const [first, second] = await Promise.all([reviews.spawn(args, f.exec), reviews.spawn(args, f.exec)])
  assert.equal(first.taskId, 'task-1')
  assert.equal(second.taskId, 'task-1')
  assert.equal(f.delegateCalls.length, 1)
  assert.equal(f.createCount, 1)
  assert.equal([first.duplicateRequest, second.duplicateRequest].filter(Boolean).length, 1)
})

test('spawn resume keeps the persisted/mounted preset snapshot instead of downgrading by current catalog', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const originalDelegate = f.service.tools.delegate
  let failOnce = true
  f.service.tools.delegate = async function (...args) {
    if (failOnce) { failOnce = false; throw new Error('injected resume failure') }
    return originalDelegate.apply(this, args)
  }
  const reviews = f.createService()
  const args = { collabRoleId: 'develop', sourceSessionId: f.exec.agent.id, task: '续建不降级', acceptance: '保持挂载预设', repoPath: f.repository, writeScopes: ['src'], requestId: 'spawn-preset-resume' }
  await assert.rejects(reviews.spawn(args, f.exec), /injected resume failure/)
  const targetId = f.delegateCalls.length ? f.delegateCalls[0].args.targetSessionId : [...f.sessionMap.keys()][0]
  assert.equal(f.sessionMap.get(targetId).ctx.preset, 'dsh-stack')
  f.presetService.resolve = async id => ({ id, broken: 'missing' })
  const resumed = await reviews.spawn(args, f.exec)
  assert.equal(resumed.agentPresetId ?? f.delegateCalls[0].options.metadata.agentPresetId, 'dsh-stack')
  assert.equal(f.sessionMap.get(targetId).ctx.preset, 'dsh-stack')
  assert.equal(f.delegateCalls.length, 1)
  assert.equal(f.delegateCalls[0].options.metadata.agentPresetId, 'dsh-stack')
})

test('custom role spawn applies role snapshot/policy and modelRoute fallback with explicit override', async t => {
  const f = await fixture()
  t.after(f.dispose)
  await saveCustomRole(f.config, {
    id: 'custom.architect', label: '架构', titlePrefix: '同砚·架构：', defaultAccessMode: 'read', defaultAgentPreset: 'standard',
    suggestedWriteScopes: ['docs/arch'], systemPrompt: '只读并引用证据', rules: ['不自动 commit'],
    modelRoute: {
      provider: 'openminds-me', model: 'missing-model', reasoningEffort: 'xhigh',
      routePool: [{ provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' }],
    },
    enabled: true,
  })
  const reviews = f.createService()
  const base = { collabRoleId: 'custom.architect', sourceSessionId: f.exec.agent.id, task: '设计接口', acceptance: '给出证据', repoPath: f.repository }
  const first = await reviews.spawn({ ...base, requestId: 'custom-role-1' }, f.exec)
  assert.equal(first.collabRoleId, 'custom.architect')
  assert.equal(first.roleLabel, '架构')
  assert.equal(first.titlePrefix, '同砚·架构：')
  assert.equal(first.accessMode, 'read')
  assert.deepEqual(first.modelRoute, { provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' })
  assert.equal(f.titles.get(first.targetSessionId), '同砚·架构：设计接口')
  assert.deepEqual(f.sessionMap.get(first.targetSessionId).model.current(), first.modelRoute)
  const call = f.delegateCalls.find(row => row.args.requestId === 'custom-role-1')
  assert.equal(call.options.metadata.origin, 'spawn')
  assert.equal(call.options.metadata.collabRoleId, 'custom.architect')
  assert.equal(call.options.metadata.roleLabel, '架构')
  assert.match(call.options.metadata.rolePolicy, /当前任务只读/)
  assert.match(call.options.metadata.rolePolicy, /只读并引用证据/)
  assert.deepEqual(call.options.metadata.modelRoute, first.modelRoute)

  const explicit = { provider: 'openminds-me', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }
  const second = await reviews.spawn({ ...base, requestId: 'custom-role-2', modelRoute: explicit }, f.exec)
  assert.deepEqual(second.modelRoute, explicit)
  assert.deepEqual(f.sessionMap.get(second.targetSessionId).model.current(), explicit)

  await saveCustomRole(f.config, {
    id: 'custom.unavailable', label: '不可用', defaultAccessMode: 'read', enabled: true,
    modelRoute: { provider: 'openminds-me', model: 'missing-model' },
  })
  const count = f.delegateCalls.length
  await assert.rejects(reviews.spawn({ ...base, collabRoleId: 'custom.unavailable', requestId: 'custom-unavailable' }, f.exec), /角色模型路由不可用/)
  assert.equal(f.delegateCalls.length, count)
})

test('soft-deleted custom role still returns/recovers its existing request by idempotency but rejects new spawns', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const { softDeleteCustomRole } = await import('../collab-role-config.js')
  await saveCustomRole(f.config, { id: 'custom.architect', label: '架构', defaultAccessMode: 'read', enabled: true })
  const reviews = f.createService()
  const args = { collabRoleId: 'custom.architect', sourceSessionId: f.exec.agent.id, task: '幂等保留', acceptance: '旧快照', repoPath: f.repository, requestId: 'custom-deleted-retry' }
  const first = await reviews.spawn(args, f.exec)
  await softDeleteCustomRole(f.config, 'custom.architect')
  const duplicate = await reviews.spawn(args, f.exec)
  assert.equal(duplicate.duplicateRequest, true)
  assert.equal(duplicate.taskId, first.taskId)
  assert.equal(duplicate.collabRoleId, 'custom.architect')
  await assert.rejects(reviews.spawn({ ...args, task: '新任务', requestId: 'custom-deleted-new' }, f.exec), /unknown or disabled|unknown collab role/)
})

test('spawn explicit modelRoute changes review-read fingerprint and stays separate from legacy review identity', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const base = { collabRoleId: 'review', sourceSessionId: f.exec.agent.id, task: '指纹区分', acceptance: '显式路由', repoPath: f.repository, requestId: 'route-fingerprint' }
  const explicit = { provider: 'openminds-me', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }
  const first = await reviews.spawn({ ...base, modelRoute: explicit }, f.exec)
  assert.deepEqual(first.modelRoute, explicit)
  await assert.rejects(reviews.spawn({ ...base, task: '旧 review 读取同键' }, f.exec), /different collaboration request/)
  await assert.rejects(reviews.spawn({ ...base, modelRoute: { ...explicit, model: 'gpt-6.3-astra' } }, f.exec), /different collaboration request/)
})

test('legacy explicit-modelRoute review receipt fingerprint replays compatibly but changed route conflicts', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const explicit = { provider: 'openminds-me', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }
  const task = '旧指纹升级'
  const acceptance = '兼容回放'
  const base = { collabRoleId: 'review', sourceSessionId: f.exec.agent.id, task, acceptance, repoPath: f.repository, requestId: 'legacy-route-fp' }
  const first = await reviews.spawn({ ...base, modelRoute: explicit }, f.exec)
  const legacyFingerprint = createHash('sha256').update(JSON.stringify({ sourceSessionId: f.exec.agent.id, task, acceptance, repoPath: f.repository })).digest('hex')
  await updateReviewState(f.config, next => {
    const record = next.requests.find(row => row.requesterId === f.exec.agent.id && row.requestId === 'legacy-route-fp')
    record.fingerprint = legacyFingerprint
    delete record.modelRouteExplicit
    return true
  })
  const replay = await reviews.spawn({ ...base, modelRoute: explicit }, f.exec)
  assert.equal(replay.duplicateRequest, true)
  assert.equal(replay.taskId, first.taskId)
  await assert.rejects(reviews.spawn({ ...base, modelRoute: { ...explicit, model: 'gpt-6.3-astra' } }, f.exec), /different collaboration request/)
  const legacyNoRouteReplay = await reviews.spawn(base, f.exec)
  assert.equal(legacyNoRouteReplay.duplicateRequest, true)
  assert.equal(legacyNoRouteReplay.taskId, first.taskId)
})

test('old host-default modelRoute record without explicitness marker replays without route', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const base = { collabRoleId: 'review', sourceSessionId: f.exec.agent.id, task: '宿主默认旧形状', acceptance: '旧记录', repoPath: f.repository, requestId: 'legacy-host-default' }
  const first = await reviews.spawn(base, f.exec)
  await updateReviewState(f.config, next => {
    const record = next.requests.find(row => row.requesterId === f.exec.agent.id && row.requestId === 'legacy-host-default')
    record.modelRoute = { provider: 'openminds-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' }
    delete record.modelRouteExplicit
    return true
  })
  const replay = await reviews.spawn(base, f.exec)
  assert.equal(replay.duplicateRequest, true)
  assert.equal(replay.taskId, first.taskId)
})

test('new explicit modelRoute record rejects a retry that omits the route', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const base = { collabRoleId: 'review', sourceSessionId: f.exec.agent.id, task: '新显式路由', acceptance: '缺 route', repoPath: f.repository, requestId: 'new-explicit-route' }
  await reviews.spawn({ ...base, modelRoute: { provider: 'openminds-me', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' } }, f.exec)
  await assert.rejects(reviews.spawn(base, f.exec), /different collaboration request/)
})

test('review session title falls back to repo name for prompt-like source titles', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  f.titles.set('session-source', '（你的上下文非常宝贵，因此')
  const args = { sourceSessionId: f.exec.agent.id, task: 't', acceptance: 'a', requestId: 'prompt-title' }
  await f.createService().create(args, f.exec)
  assert.equal(f.renames[0].title, `审查：${path.basename(f.repository)}`)
})

test('settings persist in the plugin state file and return the live model catalog', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const initial = await reviews.getSettings()
  assert.equal(initial.settings.defaultWorkspace, f.defaultWorkspace)
  assert.deepEqual(initial.providers[0].models.map(row => row.id), ['gpt-6.3-astra', 'gpt-6.1-sol'])
  assert.deepEqual(initial.presets.map(row => row.id), ['dsh-stack', 'standard'])
  const updated = await reviews.updateSettings({ reviewProvider: 'openminds-me', reviewModel: 'gpt-6.3-astra', maxConcurrent: 3 })
  assert.equal(updated.settings.maxConcurrent, 3)
  assert.equal((await loadSettings(f.config)).reviewModel, 'gpt-6.3-astra')
  assert.equal(resolveReviewStateFile(f.config), path.join(path.dirname(f.config.stateFile), 'reviews.json'))
  for (const value of [9, Number.MAX_SAFE_INTEGER, 0]) {
    assert.equal((await reviews.updateSettings({ maxConcurrent: value })).settings.maxConcurrent, value)
  }
  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(() => reviews.updateSettings({ maxConcurrent: value }), /non-negative safe integer/)
  }
})

test('review creation uses the configured preset and falls back to standard when dsh-stack is unavailable', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  await reviews.updateSettings({ reviewPreset: 'standard' })
  const selected = await reviews.create({
    sourceSessionId: f.exec.agent.id, task: '选中标准预设', acceptance: '按所选预设创建', requestId: 'req-preset-selected',
  }, f.exec)
  const selectedId = f.delegateCalls[0].args.targetSessionId
  assert.equal(selected.review.preset, 'standard')
  assert.equal(f.sessionMap.get(selectedId).ctx.preset, 'standard')

  const g = await fixture()
  t.after(g.dispose)
  g.ctx.get('agentPresets').resolve = async id => id === 'standard' ? { id } : { id, broken: 'missing' }
  const fallback = await g.createService().create({
    sourceSessionId: g.exec.agent.id, task: '默认预设缺失回退', acceptance: '退化到标准预设', requestId: 'req-preset-fallback',
  }, g.exec)
  const fallbackId = g.delegateCalls[0].args.targetSessionId
  assert.equal(fallback.review.preset, 'standard')
  assert.equal(g.sessionMap.get(fallbackId).ctx.preset, 'standard')
})

test('review sessions automatically enable Agent Teams on creation and only re-enable when disabled on acquisition', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({
    sourceSessionId: f.exec.agent.id, task: '审查并可用子代理协助', acceptance: '需要时可创建子代理', requestId: 'req-team-mode',
  }, f.exec)
  const targetId = f.delegateCalls[0].args.targetSessionId
  assert.deepEqual(f.teamModeCalls, [{ id: targetId, enabled: true }])
  assert.deepEqual(f.permissionCalls.map(call => call.name), ['danger-full-access'])
  assert.equal(f.permissionCalls[0].session, f.sessionMap.get(targetId).session)
  assert.equal(receipt.review.preset, 'dsh-stack')

  const acquired = await acquireReviewAgent(f.ctx, targetId, receipt.review)
  assert.equal(acquired, f.sessionMap.get(targetId))
  assert.deepEqual(f.teamModeCalls, [{ id: targetId, enabled: true }], 'already enabled session is not written again')
  assert.deepEqual(f.permissionCalls.map(call => call.name), ['danger-full-access'], 'already full-access session is not written again')

  f.ctx.get('agentTeams').isEnabled = () => false
  await acquireReviewAgent(f.ctx, targetId, receipt.review)
  assert.deepEqual(f.teamModeCalls, [
    { id: targetId, enabled: true },
    { id: targetId, enabled: true },
  ], 'disabled review session is re-enabled on acquisition')
})

test('review runtime snapshots are fixed at creation and later settings only affect new sessions', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const reviews = f.createService()
  const first = await reviews.create({
    sourceSessionId: f.exec.agent.id, task: '默认完全权限', acceptance: 'a', requestId: 'req-access-on',
  }, f.exec)
  const firstId = f.delegateCalls.find(call => call.args.requestId === 'req-access-on').args.targetSessionId
  const firstAgent = f.sessionMap.get(firstId)
  assert.equal(f.ctx.get('permissionPresets').current(firstAgent.session), 'danger-full-access')
  assert.equal(f.ctx.get('agentTeams').isEnabled(firstAgent), true)
  const firstRecord = (await loadReviewState(f.config)).requests.find(row => row.requestId === 'req-access-on')
  assert.deepEqual(firstRecord.sessionRuntime, {
    permissionPreset: 'danger-full-access', subagents: true, roleId: 'review', source: 'sessionDefaults',
  })

  await reviews.updateSettings({ sessionDefaults: { permissionPreset: 'workspace-write', subagents: false } })
  const second = await reviews.create({
    sourceSessionId: f.exec.agent.id, task: '关闭完全权限', acceptance: 'a', requestId: 'req-access-off',
  }, f.exec)
  const secondId = f.delegateCalls.find(call => call.args.requestId === 'req-access-off').args.targetSessionId
  const secondAgent = f.sessionMap.get(secondId)
  assert.equal(f.ctx.get('permissionPresets').current(secondAgent.session), 'workspace-write')
  assert.equal(f.ctx.get('agentTeams').isEnabled(secondAgent), false)

  // Drift the old session away from its snapshot; acquisition reapplies the created-time value, not the new settings.
  f.ctx.get('permissionPresets').set(firstAgent.session, 'workspace-write')
  await f.ctx.get('agentTeams').setEnabled(firstAgent, false)
  const permissionCallsBefore = f.permissionCalls.length
  const acquired = await acquireReviewAgent(f.ctx, firstId, first.review, f.config)
  assert.equal(acquired, firstAgent)
  assert.equal(f.ctx.get('permissionPresets').current(acquired.session), 'danger-full-access')
  assert.equal(f.permissionCalls.length, permissionCallsBefore + 1)
  assert.equal(f.permissionCalls.at(-1).name, 'danger-full-access')
  assert.equal(f.ctx.get('agentTeams').isEnabled(acquired), true)
  assert.ok(f.teamModeCalls.some(call => call.id === firstId && call.enabled === true))
  assert.equal(second.review.preset, 'dsh-stack')
})

test('review creation and acquisition survive Agent Teams enable failures', async t => {
  const f = await fixture()
  t.after(f.dispose)
  f.ctx.get('agentTeams').setEnabled = async () => { throw new Error('team state persist denied') }
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({
    sourceSessionId: f.exec.agent.id, task: '团队开关失败仍能审查', acceptance: '审查创建成功', requestId: 'req-team-fail',
  }, f.exec)
  assert.equal(receipt.taskId, 'task-1')
  const targetId = f.delegateCalls[0].args.targetSessionId
  assert.equal(f.sessionMap.has(targetId), true)
  assert.ok(f.warnings.some(message => message.includes('team mode could not be enabled')))
  const acquired = await acquireReviewAgent(f.ctx, targetId, receipt.review)
  assert.equal(acquired, f.sessionMap.get(targetId))
  assert.ok(f.warnings.filter(message => message.includes('team mode could not be enabled')).length >= 2)
})

test('review sessions without an Agent Teams service still create and acquire normally', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const get = f.ctx.get.bind(f.ctx)
  f.ctx.get = name => (name === 'agentTeams' ? undefined : get(name))
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({
    sourceSessionId: f.exec.agent.id, task: '宿主无团队服务', acceptance: '兼容', requestId: 'req-no-team',
  }, f.exec)
  assert.equal(receipt.taskId, 'task-1')
  assert.equal(f.teamModeCalls.length, 0)
  const targetId = f.delegateCalls[0].args.targetSessionId
  assert.equal(await acquireReviewAgent(f.ctx, targetId, receipt.review), f.sessionMap.get(targetId))
  assert.equal(f.teamModeCalls.length, 0)
})

test('review workspace follows source membership while explicit code paths stay independent', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const explicit = path.join(f.root, 'explicit')
  await mkdir(explicit)
  const codeWorkspace = await f.registry.create(explicit)
  const explicitResult = await resolveReviewWorkspace(f.ctx, { repoPath: explicit, sourceSessionId: f.exec.agent.id }, {
    defaultWorkspace: f.defaultWorkspace, smartWorkspace: true,
  }, f.exec)
  assert.equal(explicitResult.workspace, sourceWorkspace.path)
  assert.equal(explicitResult.workspaceId, sourceWorkspace.id)
  assert.notEqual(explicitResult.workspaceId, codeWorkspace.id)
  assert.equal(explicitResult.repoPath, await realpath(explicit))
  const smartResult = await resolveReviewWorkspace(f.ctx, { sourceSessionId: f.exec.agent.id }, {
    defaultWorkspace: f.defaultWorkspace, smartWorkspace: true,
  }, f.exec)
  assert.equal(smartResult.workspaceId, sourceWorkspace.id)
  assert.equal(smartResult.repoPath, await realpath(f.repository))
  assert.equal(await findGitRoot(path.join(f.repository, '.git')), await realpath(f.repository))

  const shared = path.join(f.root, 'shared-non-git')
  await mkdir(shared)
  f.exec.agent.session.header.cwd = shared
  sourceWorkspace.sessionIds.length = 0
  const sharedWorkspace = await f.registry.create(shared)
  sharedWorkspace.sessionIds.push(f.exec.agent.id)
  const nonGit = await resolveReviewWorkspace(f.ctx, { sourceSessionId: f.exec.agent.id }, {
    defaultWorkspace: f.defaultWorkspace, smartWorkspace: true,
  }, f.exec)
  assert.equal(nonGit.workspace, await realpath(shared))
  assert.equal(nonGit.workspaceId, sharedWorkspace.id)
})

test('explicit code directory cannot move a new reviewer out of its source workspace', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const code = path.join(f.root, 'another-workspace')
  await mkdir(code)
  const codeWorkspace = await f.registry.create(code)
  const receipt = await f.createService().create({ sourceSessionId: f.exec.agent.id, repoPath: code, task: 'Review independent code', acceptance: 'Keep source membership', requestId: 'membership-vs-code' }, f.exec)
  const agent = f.sessionMap.get(f.delegateCalls[0].args.targetSessionId)
  assert.equal(agent.workspace.id, sourceWorkspace.id)
  assert.notEqual(agent.workspace.id, codeWorkspace.id)
  assert.equal(receipt.review.workspaceId, sourceWorkspace.id)
  assert.equal(receipt.repoPath, await realpath(code))
  assert.equal(f.delegateCalls[0].args.repoPath, await realpath(code))
  assert.equal(agent.session.header.cwd, sourceWorkspace.path)
})

test('unassigned source keeps an unassigned reviewer even when its cwd matches a registered workspace', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const workspace = await f.registry.create(f.repository)
  const receipt = await f.createService().create({ sourceSessionId: f.exec.agent.id, task: 'Keep unassigned identity', acceptance: 'No silent workspace attachment', requestId: 'unassigned-source' }, f.exec)
  const agent = f.sessionMap.get(f.delegateCalls[0].args.targetSessionId)
  assert.equal(receipt.review.workspaceId, null)
  assert.equal(agent.workspace, undefined)
  assert.equal(agent.session.header.cwd, await realpath(f.repository))
  assert.deepEqual(workspace.sessionIds, [])
})

test('effective working directory and cold projection stay independent of source membership', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const owner = await f.registry.create(f.repository)
  owner.sessionIds.push(f.exec.agent.id)
  const code = path.join(f.root, 'effective-code')
  await mkdir(code)
  const get = f.ctx.get.bind(f.ctx)
  f.ctx.get = name => name === 'workingDirectory' ? { get: () => code } : name === 'agents' ? { get: () => f.exec.agent } : get(name)
  const live = await resolveReviewWorkspace(f.ctx, {}, { defaultWorkspace: f.defaultWorkspace, smartWorkspace: true }, f.exec)
  assert.equal(live.workspaceId, owner.id)
  assert.equal(live.repoPath, await realpath(code))
  let disposed = false
  f.ctx.get = name => name === 'workingDirectory' ? { get: session => session.header.cwd } : name === 'agents' ? { get: () => undefined } : name === 'sessionQuery' ? { async observeSession() { return { header: { cwd: f.repository }, projections: { values: { workingDirectory: code } }, [Symbol.dispose]() { disposed = true } } } } : get(name)
  const cold = await resolveReviewWorkspace(f.ctx, {}, { defaultWorkspace: f.defaultWorkspace, smartWorkspace: true }, { agent: { id: f.exec.agent.id, session: { header: { cwd: f.repository } } } })
  assert.equal(cold.workspaceId, owner.id)
  assert.equal(cold.repoPath, await realpath(code))
  assert.equal(disposed, true)
})

test('review creation mounts dsh-stack and the selected max-depth Astra model before delegation; requestId survives recreation', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  assert.equal(f.sessionMap.size, 0)
  const reviews = f.createService()
  await reviews.updateSettings({ reviewProvider: 'xingchiapi-me', reviewModel: 'gpt-6.3-astra', routePool: ['openminds-me/gpt-6.1-sol'] })
  const args = {
    sourceSessionId: f.exec.agent.id,
    task: '检查缓存读写边界',
    acceptance: '给出可复现问题和验证命令',
    requestId: 'req-review-1',
  }
  const receipt = await reviews.create(args, f.exec)
  assert.equal(receipt.taskId, 'task-1')
  assert.equal(receipt.review.preset, 'dsh-stack')
  assert.equal(receipt.review.model, 'gpt-6.3-astra')
  assert.equal(receipt.review.reasoningEffort, 'max')
  assert.equal(receipt.review.provider, 'xingchiapi-me')
  assert.deepEqual(receipt.review.fallbackRoutes[0], {
    provider: 'openminds-me', model: 'gpt-6.1-sol', reasoningEffort: 'max',
  })
  const agent = f.sessionMap.get(receipt.reviewSessionId || f.delegateCalls[0].args.targetSessionId)
  assert.equal(agent.ctx.preset, 'dsh-stack')
  assert.equal(agent.workspace.id, sourceWorkspace.id)
  assert.equal(f.renames.length, 1)
  assert.equal(f.renames[0].sessionId, agent.id)
  assert.equal(f.renames[0].title, '审查：方案评审')
  assert.equal(f.workspaces.get(sourceWorkspace.id).sessionIds.includes(agent.id), true)
  assert.equal(f.delegateCalls[0].args.repoPath, sourceWorkspace.path)
  assert.deepEqual(agent.model.current(), {
    provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max',
  })
  assert.equal(f.delegateCalls.length, 1)
  assert.equal(f.delegateCalls[0].review.reasoningEffort, 'max')

  const repeated = await f.createService().create(args, f.exec)
  assert.equal(repeated.duplicateRequest, true)
  assert.equal(f.delegateCalls.length, 1)
  assert.equal(f.renames.length, 1)
  f.titles.delete(agent.id)
  // 模拟历史遗留：记录里没有 sessionTitle，回填才会检查并补写
  const reviewStatePath = resolveReviewStateFile(f.config)
  const persisted = JSON.parse(await readFile(reviewStatePath, 'utf8'))
  for (const record of persisted.requests) delete record.sessionTitle
  await writeFile(reviewStatePath, JSON.stringify(persisted))
  const backfilled = await reviews.backfillReviewTitles()
  assert.deepEqual(backfilled, { renamed: 1, failed: 0 })
  assert.equal(f.renames.at(-1).title, '审查：方案评审')
  assert.ok(f.resolveCount > 0)
})

test('a new review conversation immediately archives the requester previous review conversation', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const archived = []
  const archiver = {
    async registerCreatedCandidate() { return true },
    async confirmCreatedCandidate() { return true },
    discardCreatedCandidate() {},
    async restore() {},
    async archiveNow(sessionId) { archived.push(sessionId); return { archived: [sessionId], skipped: [], scheduled: [], errors: [] } },
  }
  const reviews = f.createService(archiver)
  const first = await reviews.create({
    sourceSessionId: f.exec.agent.id, task: '首次审查', acceptance: '检查新开审查场景', requestId: 'req-new-target-1',
  }, f.exec)
  const firstTarget = f.delegateCalls[0].args.targetSessionId
  assert.equal(first.taskId, 'task-1')
  await reviews.create({
    sourceSessionId: f.exec.agent.id, task: '再次审查', acceptance: '应归档上一审查对话', requestId: 'req-new-target-2',
  }, f.exec)
  assert.equal(f.delegateCalls.length, 2)
  assert.notEqual(f.delegateCalls[1].args.targetSessionId, firstTarget)
  assert.deepEqual(archived, [firstTarget])
})

test('review waits for observer readiness before creating and confirms the candidate before a read-only delegation', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const order = []
  const create = f.sessionController.create.bind(f.sessionController)
  f.sessionController.create = async options => {
    order.push('host-create')
    return create(options)
  }
  const archiver = {
    async registerCreatedCandidate(sessionId) { order.push(`observer-ready:${sessionId}`); return true },
    async confirmCreatedCandidate(sessionId) { order.push(`candidate-confirmed:${sessionId}`); return true },
    discardCreatedCandidate(sessionId) { order.push(`candidate-discarded:${sessionId}`) },
    async restore() { throw new Error('new review must not restore an existing target') },
  }
  const reviews = f.createService(archiver)
  const receipt = await reviews.create({
    sourceSessionId: f.exec.agent.id,
    task: '观察者必须先就绪',
    acceptance: '创建前等待ready，成功后确认candidate',
    requestId: 'req-observer-before-create',
  }, f.exec)
  const sessionId = f.delegateCalls[0].args.targetSessionId
  assert.deepEqual(order, [`observer-ready:${sessionId}`, 'host-create', `candidate-confirmed:${sessionId}`])
  assert.equal(receipt.taskId, 'task-1')
  assert.equal(f.delegateCalls[0].args.accessMode, 'read')
  assert.deepEqual(f.delegateCalls[0].args.writeScopes, [])
})

test('review does not create an automatic target when the observer never reaches ready', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService({
    async registerCreatedCandidate() { return false },
    async confirmCreatedCandidate() { return true },
    async discardCreatedCandidate() {},
  })
  await assert.rejects(() => reviews.create({
    sourceSessionId: f.exec.agent.id,
    task: 'observer未就绪',
    acceptance: '不能创建未受观察的目标',
    requestId: 'req-observer-not-ready',
  }, f.exec), /observer.*ready/i)
  assert.equal(f.createCount, 0)
  assert.equal(f.delegateCalls.length, 0)
})

test('duplicate review awaits controlled restore and aborts the duplicate result if restore fails', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const args = {
    sourceSessionId: f.exec.agent.id,
    task: '恢复归档review',
    acceptance: '只在目标恢复后返回原委派',
    requestId: 'req-restore-before-return',
  }
  const first = await f.createService().create(args, f.exec)
  const sessionId = f.delegateCalls[0].args.targetSessionId
  const createCount = f.createCount
  const restoreCalls = []
  const restored = await f.createService({
    async restore(id) { restoreCalls.push(id); return { sessionId: id, restored: true } },
  }).create(args, f.exec)
  assert.equal(restored.duplicateRequest, true)
  assert.deepEqual(restoreCalls, [sessionId])
  assert.equal(f.createCount, createCount)
  assert.equal(f.delegateCalls.length, 1)

  await assert.rejects(() => f.createService({
    async restore(id) { restoreCalls.push(id); throw new Error(`restore denied for ${id}`) },
  }).create(args, f.exec), /restore denied/)
  assert.equal(f.createCount, createCount)
  assert.equal(f.delegateCalls.length, 1)
  assert.equal(first.taskId, 'task-1')
})

test('unavailable explicit primary fails instead of selecting a built-in fallback route', async t => {
  const f = await fixture({ astraProviders: ['xingchiapi-me'] })
  t.after(f.dispose)
  const reviews = f.createService()
  await reviews.updateSettings({ reviewProvider: 'openminds-me', reviewModel: 'gpt-6.3-astra' })
  await assert.rejects(reviews.create({
    sourceSessionId: f.exec.agent.id,
    task: '检查部署默认值',
    acceptance: '提供模型与供应商证据',
    requestId: 'req-review-fallback',
  }, f.exec), /审查模型不可用.*openminds-me\/gpt-6\.3-astra/)
  assert.equal(f.delegateCalls.length, 0)
})

test('empty routePool adds no fallback routes, while configured pool can supply the primary and fallbacks', async t => {
  const f = await fixture({ astraProviders: ['openminds-me', 'xingchiapi-me', 'omniai-me', 'jarvisai'] })
  t.after(f.dispose)
  const reviews = f.createService()
  await reviews.updateSettings({ reviewProvider: 'xingchiapi-me', reviewModel: 'gpt-6.3-astra' })
  const explicit = await reviews.create({ task: 'No built-in fallback', acceptance: 'Only configured routes', requestId: 'empty-pool' }, f.exec)
  assert.equal(explicit.review.provider, 'xingchiapi-me')
  assert.deepEqual(explicit.review.fallbackRoutes, [])

  await reviews.updateSettings({
    reviewProvider: '', reviewModel: '',
    routePool: ['omniai-me/gpt-6.3-astra', 'missing/model', 'jarvisai/gpt-6.3-astra'],
  })
  const fromPool = await reviews.create({ task: 'Pool primary', acceptance: 'Use configured order', requestId: 'pool-primary' }, f.exec)
  assert.equal(fromPool.review.provider, 'omniai-me')
  assert.equal(fromPool.review.model, 'gpt-6.3-astra')
  assert.equal(fromPool.review.reasoningEffort, 'max')
  assert.deepEqual(fromPool.review.fallbackRoutes.map(row => `${row.provider}/${row.model}`), ['jarvisai/gpt-6.3-astra'])

  await reviews.updateSettings({ reviewProvider: '', reviewModel: '', routePool: [] })
  await assert.rejects(reviews.create({ task: 'No routes configured', acceptance: 'Fail clearly', requestId: 'no-routes' }, f.exec), /尚未配置审查模型/)
})

test('refreshReviewRoutes leaves the primary intact and returns no fallback when routePool is empty', async t => {
  const f = await fixture({ astraProviders: ['openminds-me', 'xingchiapi-me', 'omniai-me', 'jarvisai'] })
  t.after(f.dispose)
  const refreshed = await f.createService().refreshReviewRoutes({
    provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max',
  })
  assert.equal(refreshed.fallbackProvider, '')
  assert.equal(refreshed.fallbackModel, '')
  assert.deepEqual(refreshed.fallbackRoutes, [])
})

test('custom routePool setting overrides fallback order for new and legacy reviews', async t => {
  const f = await fixture({ astraProviders: ['openminds-me', 'xingchiapi-me', 'openminds', 'omniai', 'jarvisai'] })
  t.after(f.dispose)
  await f.createService().updateSettings({
    reviewProvider: 'xingchiapi-me', reviewModel: 'gpt-6.3-astra',
    routePool: ['openminds-me/gpt-6.1-sol', 'missing/model', 'jarvisai/gpt-6.3-astra', 'openminds-me/gpt-6.3-astra', 'openminds/gpt-6.1-sol'],
  })
  const receipt = await f.createService().create({ task: 'Custom pool', acceptance: 'Follow configured pool', requestId: 'custom-pool' }, f.exec)
  assert.deepEqual(receipt.review.fallbackRoutes.map(row => `${row.provider}/${row.model}`), [
    'openminds-me/gpt-6.1-sol', 'jarvisai/gpt-6.3-astra', 'openminds-me/gpt-6.3-astra', 'openminds/gpt-6.1-sol',
  ])
  const refreshed = await f.createService().refreshReviewRoutes({
    provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max',
  })
  assert.deepEqual(refreshed.fallbackRoutes.map(row => `${row.provider}/${row.model}`), [
    'openminds-me/gpt-6.1-sol', 'jarvisai/gpt-6.3-astra', 'openminds-me/gpt-6.3-astra', 'openminds/gpt-6.1-sol',
  ])
})

test('configured candidate pool omits unavailable and unsupported-depth routes and fails when exhausted', async t => {
  const f = await fixture({ astraProviders: ['openminds-me', 'xingchiapi-me', 'openminds', 'omniai'] })
  t.after(f.dispose)
  const resolveInfo = f.llm.resolveModelInfo
  f.llm.resolveModelInfo = async (provider, model) => provider === 'omniai' ? { reasoning: { efforts: [{ id: 'unsupported-depth' }] } } : resolveInfo(provider, model)
  const reviews = f.createService()
  await reviews.updateSettings({ routePool: ['omniai/gpt-6.3-astra', 'xingchiapi-me/gpt-6.3-astra'] })
  const receipt = await reviews.create({ task: 'Available routes only', acceptance: 'No low-depth fallback', requestId: 'partial-pool' }, f.exec)
  assert.ok(receipt.review.fallbackRoutes.every(row => row.provider !== 'omniai' && row.provider !== 'xingchiapi'))
  f.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'unsupported-depth' }] } })
  await assert.rejects(() => f.createService().create({ task: 'No routes', acceptance: 'Fail closed', requestId: 'exhausted-pool' }, f.exec), /max\/xhigh/)
})

test('explicit review model with only lower reasoning efforts uses its highest supported level', async t => {
  const f = await fixture({ globalEfforts: ['off', 'low', 'medium', 'high'] })
  t.after(f.dispose)
  f.modelRows.set('workbuddy', [{ id: 'cn:hy4flash-free', name: 'WorkBuddy Hy4-Flash' }])
  const baseInfo = f.llm.resolveModelInfo
  f.llm.resolveModelInfo = async (provider, model) => provider === 'workbuddy'
    ? { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'medium' }, { id: 'high' }] } }
    : baseInfo(provider, model)
  await f.createService().updateSettings({ reviewProvider: 'workbuddy', reviewModel: 'cn:hy4flash-free' })
  const receipt = await f.createService().create({
    sourceSessionId: f.exec.agent.id, task: '使用 WorkBuddy Hy4-Flash', acceptance: '按所选模型选路', requestId: 'high-only-model',
  }, f.exec)
  assert.equal(receipt.review.provider, 'workbuddy')
  assert.equal(receipt.review.model, 'cn:hy4flash-free')
  assert.equal(receipt.review.reasoningEffort, 'high')
  assert.equal(receipt.review.fallbackReason, '')
})

test('settings filter malformed model rows from the host catalog', async t => {
  const f = await fixture()
  t.after(f.dispose)
  f.llm.listModels = async () => [null, 'bad', { id: 'good', name: 'Good' }, { id: '' }, { id: 7 }]
  const data = await f.createService().getSettings()
  assert.deepEqual(data.providers[0].models, [{ id: 'good', name: 'Good' }])
})

test('settings load degrades when the host provider catalog read fails', async t => {
  const f = await fixture()
  t.after(f.dispose)
  f.llm.listProviders = async () => { throw new Error('provider catalog broken') }
  const data = await f.createService().getSettings()
  assert.deepEqual(data.providers, [])
  assert.equal(data.settings.defaultWorkspace, f.defaultWorkspace)
  assert.equal(f.warnings.some(message => message.includes('llm.listProviders failed')), true)
})

test('review retry reuses the reserved Session and recovers the delegated receipt before creating again', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const args = { sourceSessionId: f.exec.agent.id, task: '重启恢复', acceptance: '返回原委派', requestId: 'req-recover-receipt' }
  const stateFile = path.join(path.dirname(f.config.stateFile), 'reviews.json')
  const first = await reviews.create(args, f.exec)
  const firstSessionId = f.delegateCalls[0].args.targetSessionId
  const { readFile: readState, writeFile: writeState } = await import('node:fs/promises')
  const state = JSON.parse(await readState(stateFile, 'utf8'))
  const record = state.requests.find(row => row.requestId === args.requestId)
  record.status = 'delegating'
  delete record.receipt
  await writeState(stateFile, JSON.stringify(state))
  f.delegateCalls.length = 0

  const recovered = await reviews.create(args, f.exec)
  assert.equal(recovered.taskId, first.taskId)
  assert.equal(f.createCount, 1)
  assert.equal(f.mintedCount, 0)
  assert.equal(f.delegateCalls.length, 1)
  assert.equal(f.delegateCalls[0].args.targetSessionId, firstSessionId)
  assert.equal(f.delegateCalls[0].args.requestId, args.requestId)
})

test('review recovery adopts a valid live model selection instead of forcing the persisted primary', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({
    sourceSessionId: f.exec.agent.id,
    task: '验证模型路由恢复',
    acceptance: '恢复时采用当前可用模型并同步记录',
    requestId: 'req-review-route-heal',
  }, f.exec)
  const id = f.delegateCalls[0].args.targetSessionId
  const agent = f.sessionMap.get(id)
  agent.model.select({ provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' })
  assert.notDeepEqual(agent.model.current(), {
    provider: receipt.review.provider,
    model: receipt.review.model,
    reasoningEffort: receipt.review.reasoningEffort,
  })
  assert.equal(await acquireReviewAgent(f.ctx, id, receipt.review), agent)
  assert.deepEqual(agent.model.current(), {
    provider: 'xingchiapi-me',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'max',
  })
  assert.equal(receipt.review.provider, 'xingchiapi-me')
  assert.equal(receipt.review.model, 'gpt-6.3-astra')
})

test('review recovery restores the persisted model route when the live selection is unavailable', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({
    sourceSessionId: f.exec.agent.id,
    task: '验证失效模型恢复',
    acceptance: '当前模型不可用时恢复持久化路由',
    requestId: 'req-review-route-unavailable',
  }, f.exec)
  const id = f.delegateCalls[0].args.targetSessionId
  const agent = f.sessionMap.get(id)
  agent.model.select({ provider: 'unavailable-provider', model: 'missing-model', reasoningEffort: 'max' })
  assert.equal(await acquireReviewAgent(f.ctx, id, receipt.review), agent)
  assert.deepEqual(agent.model.current(), {
    provider: receipt.review.provider,
    model: receipt.review.model,
    reasoningEffort: receipt.review.reasoningEffort,
  })
})

test('review accepts a target whose workspace membership was dropped but whose cwd resolves to the verified workspace', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({ task: 'Membership drift', acceptance: 'cwd identity is sufficient', requestId: 'membership-drift' }, f.exec)
  const id = f.delegateCalls[0].args.targetSessionId
  const index = sourceWorkspace.sessionIds.indexOf(id)
  assert.ok(index >= 0)
  sourceWorkspace.sessionIds.splice(index, 1)
  assert.equal(await acquireReviewAgent(f.ctx, id, receipt.review), f.sessionMap.get(id))
})

test('review rejects a cwd fallback when the target is explicitly assigned to another workspace', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({ task: 'Conflicting workspace', acceptance: 'conflict rejected', requestId: 'conflict' }, f.exec)
  const id = f.delegateCalls[0].args.targetSessionId
  const otherDir = path.join(f.root, 'other-workspace')
  await mkdir(otherDir)
  const otherWorkspace = await f.registry.create(otherDir)
  sourceWorkspace.sessionIds.splice(sourceWorkspace.sessionIds.indexOf(id), 1)
  otherWorkspace.sessionIds.push(id)
  await assert.rejects(() => acquireReviewAgent(f.ctx, id, receipt.review), /is not attached to workspace/)
})

test('review surfaces a workspace lookup error instead of reporting the target as detached', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({ task: 'Lookup error', acceptance: 'original error preserved', requestId: 'lookup-error' }, f.exec)
  const id = f.delegateCalls[0].args.targetSessionId
  sourceWorkspace.sessionIds.splice(sourceWorkspace.sessionIds.indexOf(id), 1)
  f.registry.resolveByPath = async () => { throw new Error('workspace registry temporarily unavailable') }
  await assert.rejects(() => acquireReviewAgent(f.ctx, id, receipt.review), /workspace registry temporarily unavailable/)
})

test('review recovers a floating session whose model selection cannot be persisted after switching to the recorded route', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({ task: 'Floating session', acceptance: 'recover with live model', requestId: 'floating-session' }, f.exec)
  const id = f.delegateCalls[0].args.targetSessionId
  const agent = f.sessionMap.get(id)
  let selection = { provider: 'unavailable-provider', model: 'missing-model', reasoningEffort: 'max' }
  agent.model.current = () => selection && { ...selection }
  agent.model.select = (value) => { selection = { ...value }; throw new Error(`session "${id}" cannot append outside a SessionStore`) }
  assert.equal(await acquireReviewAgent(f.ctx, id, receipt.review), agent)
  assert.deepEqual(agent.model.current(), { provider: receipt.review.provider, model: receipt.review.model, reasoningEffort: receipt.review.reasoningEffort })
})

test('review rejects a floating session whose live model does not match the recorded route', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({ task: 'Floating mismatch', acceptance: 'reject mismatched route', requestId: 'floating-mismatch' }, f.exec)
  const id = f.delegateCalls[0].args.targetSessionId
  const agent = f.sessionMap.get(id)
  let selection = { provider: 'unavailable-provider', model: 'missing-model', reasoningEffort: 'max' }
  agent.model.current = () => selection && { ...selection }
  agent.model.select = () => { selection = { provider: 'openminds', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' }; throw new Error(`session "${id}" cannot append outside a SessionStore`) }
  await assert.rejects(() => acquireReviewAgent(f.ctx, id, receipt.review), /cannot append outside a SessionStore/)
})

test('review rejects a sessionController resolveAgent error result', async t => {
  const f = await fixture()
  t.after(f.dispose)
  f.sessionController.resolveAgent = async () => ({ error: { code: 'session/not-found', message: 'missing' } })
  await assert.rejects(() => f.createService().create({sourceSessionId:f.exec.agent.id,task:'x',acceptance:'y',requestId:'missing'},f.exec), /missing/)
})

test('review recovery rejects a live agent whose preset or model no longer matches persisted review', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const receipt = await f.createService().create({
    sourceSessionId: f.exec.agent.id,
    task: '验证会话恢复',
    acceptance: '确认恢复后模型一致',
    requestId: 'req-review-recovery',
  }, f.exec)
  const id = f.delegateCalls[0].args.targetSessionId
  assert.equal(await acquireReviewAgent(f.ctx, id, receipt.review), f.sessionMap.get(id))
  f.sessionMap.get(id).ctx.preset = 'standard'
  await assert.rejects(() => acquireReviewAgent(f.ctx, id, receipt.review), /not physically mounted/)
})

test('backfillReviewTitles queries per-session projections and skips the full session list', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const reviews = f.createService()
  await reviews.create({
    sourceSessionId: f.exec.agent.id,
    task: '检查回填',
    acceptance: '确认不回表全量会话',
    requestId: 'req-backfill-proj',
  }, f.exec)
  const targetId = f.delegateCalls[0].args.targetSessionId
  f.titles.delete(targetId)
  // 模拟历史记录：写入时没有记下 sessionTitle，才会进入回填
  const reviewStatePath = resolveReviewStateFile(f.config)
  const persisted = JSON.parse(await readFile(reviewStatePath, 'utf8'))
  for (const record of persisted.requests) delete record.sessionTitle
  await writeFile(reviewStatePath, JSON.stringify(persisted))
  let listCalls = 0
  f.sessionController.list = async () => {
    listCalls += 1
    throw new Error('full list should not be called when projections is available')
  }
  let projectionCalls = 0
  f.sessionController.projections = async ({ sessionId }) => {
    projectionCalls += 1
    const title = f.titles.get(sessionId)
    return { kind: 'sequenced', asOfSeq: 1, values: { title: typeof title === 'string' ? title : null } }
  }
  const backfilled = await reviews.backfillReviewTitles()
  assert.deepEqual(backfilled, { renamed: 1, failed: 0 })
  assert.equal(listCalls, 0)
  assert.ok(projectionCalls >= 2)
  assert.equal(f.renames.at(-1).title, '审查：方案评审')
})

test('backfillReviewTitles never falls back to full list when targeted projections error or return nothing', async t => {
  const setupPending = async (label, project) => {
    const f = await fixture()
    t.after(f.dispose)
    const sourceWorkspace = await f.registry.create(f.repository)
    sourceWorkspace.sessionIds.push(f.exec.agent.id)
    const reviews = f.createService()
    await reviews.create({
      sourceSessionId: f.exec.agent.id, task: `回填降级 ${label}`, acceptance: '不回退全量', requestId: `req-backfill-${label}`,
    }, f.exec)
    const reviewStatePath = resolveReviewStateFile(f.config)
    const persisted = JSON.parse(await readFile(reviewStatePath, 'utf8'))
    for (const record of persisted.requests) delete record.sessionTitle
    await writeFile(reviewStatePath, JSON.stringify(persisted))
    let listCalls = 0
    f.sessionController.list = async () => {
      listCalls += 1
      throw new Error('full list must not be called when projections exists')
    }
    f.sessionController.projections = project
    return { f, reviews, get listCalls() { return listCalls } }
  }

  const errored = await setupPending('error', async () => { throw new Error('projection transient failure') })
  const erroredResult = await errored.reviews.backfillReviewTitles()
  assert.deepEqual(erroredResult, { renamed: 1, failed: 0 })
  assert.equal(errored.listCalls, 0)
  assert.ok(errored.f.warnings.some(message => message.includes('review title projection failed')))

  const empty = await setupPending('undefined', async () => undefined)
  const emptyResult = await empty.reviews.backfillReviewTitles()
  assert.deepEqual(emptyResult, { renamed: 1, failed: 0 })
  assert.equal(empty.listCalls, 0)
})

test('backfillReviewTitles uses and warns about legacy full list only when projections API is missing', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const reviews = f.createService()
  await reviews.create({
    sourceSessionId: f.exec.agent.id, task: '旧宿主回填', acceptance: '仅缺 API 时兜底', requestId: 'req-backfill-legacy',
  }, f.exec)
  const reviewStatePath = resolveReviewStateFile(f.config)
  const persisted = JSON.parse(await readFile(reviewStatePath, 'utf8'))
  for (const record of persisted.requests) delete record.sessionTitle
  await writeFile(reviewStatePath, JSON.stringify(persisted))
  f.sessionController.projections = undefined
  let listCalls = 0
  f.sessionController.list = async () => {
    listCalls += 1
    return { items: [{ sessionId: 'session-source', projections: { values: { title: '方案评审' } } }] }
  }
  const backfilled = await reviews.backfillReviewTitles()
  assert.deepEqual(backfilled, { renamed: 1, failed: 0 })
  assert.equal(listCalls, 1)
  assert.equal(f.warnings.filter(message => message.includes('legacy sessionController.list()')).length, 1)
})

test('roleOverrides apply to future spawn sessions and reject custom roles or task-authority fields', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  await assert.rejects(reviews.updateSettings({ roleOverrides: { 'custom.architect': { permissionPreset: 'danger-full-access' } } }), /unknown role/)
  await assert.rejects(reviews.updateSettings({ roleOverrides: { review: { defaultAccessMode: 'write' } } }), /unknown field/)
  await assert.rejects(reviews.updateSettings({ roleOverrides: { review: { modelRoute: { provider: 'openminds-me', model: 'gpt-6.3-astra' } } } }), /unknown field/)
  const saved = await reviews.updateSettings({
    sessionDefaults: { permissionPreset: 'workspace-write', subagents: false },
    roleOverrides: { review: { permissionPreset: 'danger-full-access', subagents: true } },
    roleDefaultAccessModes: { review: 'read' },
  })
  assert.deepEqual(saved.settings.roleOverrides, { review: { permissionPreset: 'danger-full-access', subagents: true } })

  const reviewReceipt = await reviews.spawn({
    collabRoleId: 'review', task: '角色覆盖', acceptance: '按覆盖运行', repoPath: f.repository, requestId: 'spawn-override-review',
  }, f.exec)
  const reviewRecord = (await loadReviewState(f.config)).requests.find(row => row.requestId === 'spawn-override-review')
  assert.deepEqual(reviewRecord.sessionRuntime, { permissionPreset: 'danger-full-access', subagents: true, roleId: 'review', source: 'roleOverrides' })
  const reviewAgent = f.sessionMap.get(reviewReceipt.targetSessionId)
  assert.equal(f.ctx.get('permissionPresets').current(reviewAgent.session), 'danger-full-access')
  assert.equal(f.ctx.get('agentTeams').isEnabled(reviewAgent), true)
  assert.equal(reviewRecord.accessMode, 'read')
  assert.deepEqual(reviewRecord.writeScopes, [])

  const researchReceipt = await reviews.spawn({
    collabRoleId: 'research', task: '继承全局', acceptance: '按全局运行', repoPath: f.repository, requestId: 'spawn-override-research',
  }, f.exec)
  const researchRecord = (await loadReviewState(f.config)).requests.find(row => row.requestId === 'spawn-override-research')
  assert.deepEqual(researchRecord.sessionRuntime, { permissionPreset: 'workspace-write', subagents: false, roleId: 'research', source: 'sessionDefaults' })
  const researchAgent = f.sessionMap.get(researchReceipt.targetSessionId)
  assert.equal(f.ctx.get('permissionPresets').current(researchAgent.session), 'workspace-write')
  assert.equal(f.ctx.get('agentTeams').isEnabled(researchAgent), false)
})

test('review.create and spawn(review) persist the same request fingerprint and sessionRuntime', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  await reviews.updateSettings({
    sessionDefaults: { permissionPreset: 'workspace-write', subagents: false },
    roleOverrides: { review: { permissionPreset: 'danger-full-access' } },
  })
  const base = { sourceSessionId: f.exec.agent.id, task: '跨入口固化', acceptance: '同一请求', repoPath: f.repository }
  await reviews.create({ ...base, requestId: 'entry-review' }, f.exec)
  await reviews.spawn({ ...base, collabRoleId: 'review', requestId: 'entry-spawn' }, f.exec)
  const state = await loadReviewState(f.config)
  const legacy = state.requests.find(row => row.requestId === 'entry-review')
  const spawned = state.requests.find(row => row.requestId === 'entry-spawn')
  assert.equal(legacy.fingerprint, spawned.fingerprint)
  assert.deepEqual(legacy.sessionRuntime, spawned.sessionRuntime)
  assert.deepEqual(legacy.sessionRuntime, { permissionPreset: 'danger-full-access', subagents: false, roleId: 'review', source: 'roleOverrides' })
  assert.equal(legacy.accessMode, undefined)
  assert.equal(spawned.accessMode, 'read')
  assert.deepEqual(spawned.writeScopes, [])
})

test('legacy records without sessionRuntime fall back on acquire and are backfilled on reuse without touching authority', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const reviews = f.createService()
  const base = { sourceSessionId: f.exec.agent.id, task: '旧档回填', acceptance: '不改授权', repoPath: f.repository, requestId: 'backfill-legacy' }
  const first = await reviews.create(base, f.exec)
  const targetId = f.delegateCalls[0].args.targetSessionId
  await updateReviewState(f.config, state => {
    const record = state.requests.find(row => row.requestId === 'backfill-legacy')
    delete record.sessionRuntime
    record.status = 'delegated'
    record.receipt = first
  })
  const before = (await loadReviewState(f.config)).requests.find(row => row.requestId === 'backfill-legacy')
  const warnings = []
  const originalWarn = f.ctx.logger.warn
  f.ctx.logger.warn = message => { warnings.push(message); originalWarn(message) }
  assert.equal(await acquireReviewAgent(f.ctx, targetId, first.review, f.config), f.sessionMap.get(targetId))
  assert.ok(warnings.some(message => message.includes(`sessionRuntime missing for ${targetId}`)))
  const afterFallback = (await loadReviewState(f.config)).requests.find(row => row.requestId === 'backfill-legacy')
  assert.equal(afterFallback.sessionRuntime, undefined, 'acquire fallback never writes back the record')

  const duplicate = await reviews.spawn({ ...base, collabRoleId: 'review' }, f.exec)
  assert.equal(duplicate.duplicateRequest, true)
  const after = (await loadReviewState(f.config)).requests.find(row => row.requestId === 'backfill-legacy')
  assert.deepEqual(after.sessionRuntime, { permissionPreset: 'danger-full-access', subagents: true, roleId: 'review', source: 'sessionDefaults' })
  assert.equal(after.fingerprint, before.fingerprint)
  assert.equal(after.accessMode, before.accessMode)
  assert.deepEqual(after.writeScopes, before.writeScopes)
  assert.deepEqual(after.receipt, before.receipt)
})

test('acquireReviewAgent without config never reads review state and uses safe defaults', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const sourceWorkspace = await f.registry.create(f.repository)
  sourceWorkspace.sessionIds.push(f.exec.agent.id)
  const receipt = await f.createService().create({
    sourceSessionId: f.exec.agent.id, task: '无配置回退', acceptance: '不读盘', requestId: 'req-no-config',
  }, f.exec)
  const targetId = f.delegateCalls[0].args.targetSessionId
  const agent = f.sessionMap.get(targetId)
  const home = path.join(f.root, 'broken-dsh-home')
  await mkdir(path.join(home, 'session-collab'), { recursive: true })
  await writeFile(path.join(home, 'session-collab', 'reviews.json'), '{ not json')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const warnings = []
  const originalWarn = f.ctx.logger.warn
  f.ctx.logger.warn = message => { warnings.push(message); originalWarn(message) }
  f.ctx.get('permissionPresets').set(agent.session, 'workspace-write')
  await f.ctx.get('agentTeams').setEnabled(agent, false)
  assert.equal(await acquireReviewAgent(f.ctx, targetId, receipt.review), agent)
  assert.equal(f.ctx.get('permissionPresets').current(agent.session), 'danger-full-access')
  assert.equal(f.ctx.get('agentTeams').isEnabled(agent), true)
  assert.ok(warnings.some(message => message.includes(`sessionRuntime missing for ${targetId}`)))
})

test('sessionRuntime backfill persistence failure degrades to memory and still delivers', async t => {
  const f = await fixture()
  t.after(f.dispose)
  const base = { sourceSessionId: f.exec.agent.id, task: '回填失败', acceptance: '不阻断投递', repoPath: f.repository, requestId: 'backfill-failure' }
  const setupService = f.createService()
  await setupService.create(base, f.exec)
  const targetId = f.delegateCalls[0].args.targetSessionId
  await updateReviewState(f.config, state => {
    const record = state.requests.find(row => row.requestId === 'backfill-failure')
    delete record.sessionRuntime
    delete record.receipt
    record.status = 'creating'
  })
  f.config.fileOps = { rename: async () => { throw Object.assign(new Error('read-only fixture'), { code: 'EROFS' }) } }
  const readOnlyService = f.createService()
  f.ctx.get('permissionPresets').set(f.sessionMap.get(targetId).session, 'workspace-write')
  await assert.rejects(readOnlyService.create(base, f.exec), /read-only fixture/)
  assert.equal(f.delegateCalls.length, 2, 'delivery is not blocked by the backfill persistence failure')
  assert.ok(f.warnings.some(message => message.includes('sessionRuntime could not be persisted')))
  assert.equal(f.ctx.get('permissionPresets').current(f.sessionMap.get(targetId).session), 'danger-full-access')
})

test('1.9.0 disabled roleManager rejects new custom spawn but preserves idempotent replay', async t => {
  const f = await fixture()
  t.after(f.dispose)
  await saveCustomRole(f.config, { id: 'custom.architect', label: '架构', defaultAccessMode: 'read', enabled: true })
  const disabled = f.createService()
  disabled.service = f.service
  f.service.effectiveModules = { peerChat: true, archiveCleanup: true, roleManager: false }
  await assert.rejects(disabled.spawn({ collabRoleId: 'custom.architect', task: '架构方案', acceptance: '给出方案', repoPath: f.repository, requestId: 'new-custom' }, f.exec), error => error?.rpcCode === 'ROLE_MANAGER_DISABLED')
  f.service.effectiveModules = { peerChat: true, archiveCleanup: true, roleManager: true }
  const enabled = f.createService()
  const args = { collabRoleId: 'custom.architect', task: '架构方案', acceptance: '给出方案', repoPath: f.repository, requestId: 'spawn-custom-disabled-1' }
  const first = await enabled.spawn(args, f.exec)
  assert.equal(first.status, 'queued')
  f.service.effectiveModules = { peerChat: true, archiveCleanup: true, roleManager: false }
  const replay = await disabled.spawn(args, f.exec)
  assert.equal(replay.duplicateRequest, true)
  assert.equal(replay.taskId, first.taskId)
})
