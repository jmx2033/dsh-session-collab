import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply, inject } from '../index.js'
import { describeSessionApi } from '../session-api.js'
import { planArchiveCleanup } from '../archive-cleanup.js'
import { createCollaborationService } from '../runtime.js'

async function setup(t, maxConcurrent = 2, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-session-collab-runtime-'))
  let registryReady = options.deferWorkspaceRegistry !== true
  const pendingRegistryInject = []
  const repo = path.join(root, 'repo')
  await mkdir(repo)
  await mkdir(path.join(repo, '.git'))

  const messages = new Map()
  const live = new Map()
  const resumes = []
  const disposed = []
  let pluginCleanup
  const tools = new Map()
  const routes = new Map()
  const listeners = new Map()
  const warnings = []
  const emit = (name, ...args) => { for (const listener of listeners.get(name) || []) listener(...args) }
  const query = {
    async readSession(id) {
      return { session: { id }, events: [{ type: 'model/selection', data: { provider: 'test-provider', model: `model-${id}` } }] }
    },
  }
  const agent = (id) => {
    if (!messages.has(id)) messages.set(id, [])
    return {
      id,
      ctx: { tools: { guard() { return () => {} } } },
      followup(message) { messages.get(id).push(message) },
    }
  }
  live.set('session-requester', agent('session-requester'))
  const agents = {
    get(id) { return live.get(id) },
    async resume(options) {
      resumes.push(options)
      const resumed = agent(options.resumeSessionId)
      live.set(options.resumeSessionId, resumed)
      return {
        agent: resumed,
        async dispose() {
          await Promise.resolve()
          disposed.push(options.resumeSessionId)
          live.delete(options.resumeSessionId)
        },
      }
    },
  }
  const archivedSessionIds = []
  const ctx = {
    connection: { fetch: { register(route) { routes.set(route.path, route); return async () => routes.delete(route.path) } } },
    tools: { register(definition) { tools.set(definition.name, definition) } },
    get(key) {
      return key === 'agents' ? agents : key === 'sessionQuery' ? query
        : key === 'workspaceRegistry' ? (registryReady ? { archivedSessionIds } : undefined) : undefined
    },
    inject(keys, callback) {
      if (keys.includes('sessionQuery')) callback({ sessionQuery: query })
      if (keys.includes('workspaceRegistry')) {
        if (registryReady) callback({ workspaceRegistry: { archivedSessionIds } })
        else pendingRegistryInject.push(callback)
      }
    },
    effect(register) { pluginCleanup = register() },
    logger: { warn(message) { warnings.push(message) }, error() {} },
    on(name, listener) { const set = listeners.get(name) || new Set(); listeners.set(name, set); set.add(listener); return () => set.delete(listener) },
  }
  const stateFile = path.join(root, 'tasks.json')
  const service = apply(ctx, { stateFile, reviewSettings: { maxConcurrent } })
  await service.ready
  const guardedAgents = []
  const realInstaller = service.getWriteSafetyInstaller()
  const writeSafetyInstaller = Object.assign(async () => { await realInstaller?.() }, {
    async ensureAgent(target) {
      assert.ok(target?.ctx?.tools?.guard, 'target Agent must expose its scoped tools.guard context')
      guardedAgents.push(target.id)
    },
  })
  service.setWriteSafetyInstaller(writeSafetyInstaller)
  t.after(async () => {
    await service.dispose()
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try { await rm(root, { recursive: true, force: true }); break }
      catch (error) {
        if (error?.code !== 'ENOTEMPTY' || attempt === 5) throw error
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
  })
  const requesterExec = { agent: { id: 'session-requester', session: { header: { cwd: repo } } } }
  const targetExec = { agent: { id: 'session-worker', session: { header: { cwd: repo } } } }
  return {
    service, tools, routes, messages, live, resumes, repo, requesterExec, targetExec, agents, query, emit, listeners, ctx, stateFile, guardedAgents, writeSafetyInstaller, warnings, archivedSessionIds,
    activateWorkspaceRegistry() {
      registryReady = true
      for (const callback of pendingRegistryInject.splice(0)) callback({ workspaceRegistry: { archivedSessionIds } })
    },
  }
}

const delegateArgs = (repoPath, task, requestId) => ({
  targetSessionId: 'session-worker',
  repoPath,
  task,
  acceptance: 'The change is complete and checked.',
  ...(requestId ? { requestId } : {}),
})

test('registers the eight collaboration tools without webServer injection', async t => {
  const { tools, routes } = await setup(t)
  assert.deepEqual(inject, ['tools', 'connection'])
  assert.deepEqual([...routes.keys()].sort(), [
    '/api/session-collab/collab/roles/delete', '/api/session-collab/collab/roles/list', '/api/session-collab/collab/roles/save', '/api/session-collab/collab/spawn',
    '/api/session-collab/peer_chat_read', '/api/session-collab/peer_chat_send', '/api/session-collab/peer_chat_thread_delete',
    '/api/session-collab/relationship/action', '/api/session-collab/review/create', '/api/session-collab/session/catalog', '/api/session-collab/settings/get', '/api/session-collab/settings/update',
    '/api/session-collab/snapshot', '/api/session-collab/styles', '/api/session-collab/task/action', '/api/session-collab/task/archive-cleanup', '/api/session-collab/task/archive-restore', '/api/session-collab/task/cleanup-stale', '/api/session-collab/task/events/replay', '/api/session-collab/task/public-events',
  ])
  assert.deepEqual([...tools.keys()], [
    'collab_delegate',
    'collab_status',
    'collab_finish',
    'collab_cancel',
    'collab_recover',
    'collab_progress',
    'collab_spawn',
    'collab_review',
    'peer_chat_send',
    'peer_chat_read',
    'peer_chat_threads',
  ])
})

test('legacy collab_delegate rejects subagent and unverifiable targets before creating tasks', async t => {
  const f = await setup(t)
  f.query.readSession = async id => ({
    session: {
      id,
      ...(id === 'session-child' ? { origin: 'subagent' } : {}),
      ...(id === 'session-deep' ? { delegationDepth: 2 } : {}),
      ...(id === 'session-fork' ? { parentSession: 'session-source' } : {}),
    },
    events: [],
  })
  for (const target of ['session-child', 'session-deep']) {
    await assert.rejects(f.service.tools.delegate({ ...delegateArgs(f.repo, `rejected ${target}`), targetSessionId: target }, f.requesterExec), /primary session/)
  }
  f.live.set('session-fork', { id: 'session-fork', ctx: { tools: { guard() { return () => {} } } }, followup() {} })
  const forkReceipt = await f.service.tools.delegate({ ...delegateArgs(f.repo, 'ordinary fork target'), targetSessionId: 'session-fork' }, f.requesterExec)
  assert.ok(forkReceipt.taskId)
  assert.notEqual(forkReceipt.status, 'failed')
  f.query.readSession = async () => { throw new Error('not persisted') }
  await assert.rejects(f.service.tools.delegate({ ...delegateArgs(f.repo, 'cold unknown'), targetSessionId: 'session-cold' }, f.requesterExec), /cannot be verified/)
  f.query.readSession = async () => ({ session: {}, events: [] })
  await assert.rejects(f.service.tools.delegate({ ...delegateArgs(f.repo, 'headerless'), targetSessionId: 'session-headerless' }, f.requesterExec), /missing session header/)
  const forkTasks = await f.service.store.list()
  assert.equal(forkTasks.length, 1)
  assert.equal(forkTasks[0].targetSessionId, 'session-fork')
})

test('same-target tasks are dispatched one at a time and completion wakes the requester', async (t) => {
  const { service, messages, repo, requesterExec, targetExec } = await setup(t)
  const first = await service.tools.delegate(delegateArgs(repo, 'first'), requesterExec)
  const second = await service.tools.delegate(delegateArgs(repo, 'second'), requesterExec)
  assert.equal(first.status, 'dispatched')
  assert.equal(second.status, 'queued')
  assert.equal(messages.get('session-worker').length, 1)
  assert.ok(messages.get('session-worker')[0].content[0].text.includes(first.taskId))

  await assert.rejects(
    () => service.tools.finish({ taskId: first.taskId, summary: 'wrong actor' }, { agent: { id: 'session-other' } }),
    /only the assigned collaborator session/,
  )
  const result = await service.tools.finish({
    taskId: first.taskId,
    summary: 'first complete',
    changedFiles: ['src/a.js'],
    openIssues: [],
  }, targetExec)
  assert.equal(result.status, 'completed')
  assert.equal(messages.get('session-requester').length, 1)
  assert.ok(messages.get('session-requester')[0].content[0].text.includes('first complete'))
  assert.equal((await service.tools.status({ taskId: second.taskId }, requesterExec)).tasks[0].status, 'dispatched')
  assert.equal(messages.get('session-worker').length, 2)
})

test('autonomy budget counts successful creations per source turn and blocks at the configured limit', async t => {
  const { service, repo, requesterExec } = await setup(t)
  service.setAutonomyPolicy({ collabProactivity: 'high', maxAutoCollabPerTask: 1 })
  const turn = { ...requesterExec, turnId: 'turn-1' }
  const first = await service.tools.delegate(delegateArgs(repo, 'budget first'), turn)
  assert.equal(first.status, 'dispatched')
  await assert.rejects(
    () => service.tools.delegate({ ...delegateArgs(repo, 'budget second'), targetSessionId: 'session-budget-2' }, turn),
    error => error?.code === 'autonomy-limit' && error?.rpcCode === 'autonomy-limit'
      && error?.autonomy?.used === 1 && error?.autonomy?.limit === 1 && error?.autonomy?.blocked === true,
  )
  const blocked = await service.tools.status({}, turn)
  assert.deepEqual(
    { used: blocked.autonomyBudget.used, limit: blocked.autonomyBudget.limit, blocked: blocked.autonomyBudget.blocked },
    { used: 1, limit: 1, blocked: true },
  )
  const nextTurn = await service.tools.delegate({ ...delegateArgs(repo, 'budget next turn'), targetSessionId: 'session-budget-3' }, { ...requesterExec, turnId: 'turn-2' })
  assert.equal(nextTurn.status, 'dispatched')
})

test('autonomy budget uses the host agent phase turn as the request scope', async t => {
  const { service, repo, requesterExec } = await setup(t)
  service.setAutonomyPolicy({ collabProactivity: 'high', maxAutoCollabPerTask: 1 })
  const turnOne = { ...requesterExec, agent: { ...requesterExec.agent, phase: { kind: 'running', turn: 1, step: 1 } } }
  await service.tools.delegate(delegateArgs(repo, 'host turn one'), turnOne)
  await assert.rejects(
    () => service.tools.delegate({ ...delegateArgs(repo, 'host turn one second'), targetSessionId: 'session-host-turn-2' }, { ...turnOne, agent: { ...turnOne.agent, phase: { kind: 'running', turn: 1, step: 2 } } }),
    error => error?.code === 'autonomy-limit' && error?.autonomy?.scope.endsWith('+1'),
  )
  const turnTwo = await service.tools.delegate(
    { ...delegateArgs(repo, 'host turn two'), targetSessionId: 'session-host-turn-3' },
    { ...requesterExec, agent: { ...requesterExec.agent, phase: { kind: 'running', turn: 2, step: 1 } } },
  )
  assert.equal(turnTwo.status, 'dispatched')
})

test('autonomy limit zero is unlimited and failed task creation does not consume budget', async t => {
  const { service, repo, requesterExec } = await setup(t)
  service.setAutonomyPolicy({ collabProactivity: 'high', maxAutoCollabPerTask: 0 })
  const turn = { ...requesterExec, turnId: 'unlimited-turn' }
  for (const targetSessionId of ['session-unlimited-1', 'session-unlimited-2']) {
    const receipt = await service.tools.delegate({ ...delegateArgs(repo, targetSessionId), targetSessionId }, turn)
    assert.equal(receipt.status, 'dispatched')
  }
  assert.equal((await service.tools.status({}, turn)).autonomyBudget.used, 2)

  service.setAutonomyPolicy({ collabProactivity: 'high', maxAutoCollabPerTask: 1 })
  const originalCreate = service.store.create.bind(service.store)
  service.store.create = async () => { throw new Error('simulated task create failure') }
  await assert.rejects(() => service.tools.delegate(delegateArgs(repo, 'failed before count'), { ...requesterExec, turnId: 'failed-turn' }), /simulated task create failure/)
  service.store.create = originalCreate
  const retry = await service.tools.delegate(delegateArgs(repo, 'retry after failed create'), { ...requesterExec, turnId: 'failed-turn' })
  assert.equal(retry.status, 'dispatched')
})

test('manual autonomy blocks unmarked calls while host-explicit calls bypass and do not count', async t => {
  const { service, repo, requesterExec } = await setup(t)
  service.setAutonomyPolicy({ collabProactivity: 'manual', maxAutoCollabPerTask: 1 })
  await assert.rejects(
    () => service.tools.delegate(delegateArgs(repo, 'manual unmarked'), { ...requesterExec, turnId: 'manual-turn' }),
    error => error?.code === 'autonomy-limit' && error?.autonomy?.blocked === true,
  )
  const explicit = await service.tools.delegate(delegateArgs(repo, 'manual explicit'), { ...requesterExec, turnId: 'manual-turn', explicit: true })
  assert.equal(explicit.status, 'dispatched')
  const status = await service.tools.status({}, { ...requesterExec, turnId: 'manual-turn' })
  assert.equal(status.autonomyBudget.used, 0)
  assert.equal(status.autonomyBudget.blocked, true)
})

test('changing autonomy policy takes effect immediately for the current scope', async t => {
  const { service, repo, requesterExec } = await setup(t)
  const turn = { ...requesterExec, turnId: 'live-policy-turn' }
  service.setAutonomyPolicy({ collabProactivity: 'high', maxAutoCollabPerTask: 1 })
  await service.tools.delegate(delegateArgs(repo, 'live policy first'), turn)
  service.setAutonomyPolicy({ collabProactivity: 'high', maxAutoCollabPerTask: 0 })
  const unlimited = await service.tools.delegate({ ...delegateArgs(repo, 'live policy unlimited'), targetSessionId: 'session-live-2' }, turn)
  assert.equal(unlimited.status, 'dispatched')
  service.setAutonomyPolicy({ collabProactivity: 'manual', maxAutoCollabPerTask: 0 })
  await assert.rejects(() => service.tools.delegate({ ...delegateArgs(repo, 'live policy manual'), targetSessionId: 'session-live-3' }, turn), error => error?.code === 'autonomy-limit')
})

test('delegate delivery preserves the requested repository subdirectory in storage and prompt', async t => {
  const { service, messages, repo, requesterExec } = await setup(t)
  const source = path.join(repo, 'src')
  await mkdir(source)

  const receipt = await service.tools.delegate(delegateArgs(source, 'inspect this subdirectory'), requesterExec)
  const saved = (await service.store.list()).find(row => row.id === receipt.taskId)
  const status = await service.tools.status({ taskId: receipt.taskId }, requesterExec)
  const prompt = messages.get('session-worker')[0].content[0].text

  assert.equal(receipt.repoPath, source)
  assert.equal(saved.repoPath, source)
  assert.equal(saved.accessMode, 'read')
  assert.deepEqual(saved.writeScopes, [])
  assert.equal(status.tasks[0].accessMode, 'read')
  assert.deepEqual(status.tasks[0].writeScopes, [])
  assert.ok(prompt.includes(`仓库：${source}`))
  assert.ok(prompt.includes('访问模式：只读'))
  assert.match(prompt, /working_directory.*当前执行目录切到上面指定的代码仓库/)
})

test('delegate normalizes and exposes an explicit write scope before guarded delivery', async t => {
  const { service, repo, requesterExec, messages, guardedAgents, live } = await setup(t)
  messages.set('session-worker', [])
  live.set('session-worker', {
    id: 'session-worker',
    ctx: { tools: { guard() { return () => {} } } },
    followup(message) {
      assert.ok(guardedAgents.includes('session-worker'), 'write safety must be ensured before followup')
      messages.get('session-worker').push(message)
    },
  })

  const receipt = await service.tools.delegate({
    ...delegateArgs(repo, 'edit only allowed files', 'stable-write-key'),
    accessMode: 'write',
    writeScopes: ['z.js', 'src\\lib', 'src/lib'],
  }, requesterExec)
  const duplicate = await service.tools.delegate({
    ...delegateArgs(repo, 'edit only allowed files', 'stable-write-key'),
    accessMode: 'write',
    writeScopes: ['src/lib', 'z.js'],
  }, requesterExec)
  const saved = await service.getTask(receipt.taskId)
  const status = await service.tools.status({ taskId: receipt.taskId }, requesterExec)
  const prompt = messages.get('session-worker')[0].content[0].text

  assert.equal(receipt.status, 'dispatched')
  assert.equal(duplicate.taskId, receipt.taskId)
  assert.equal(duplicate.duplicateRequest, true)
  assert.equal(saved.accessMode, 'write')
  assert.deepEqual(saved.writeScopes, ['src/lib', 'z.js'])
  assert.equal(messages.get('session-worker').length, 1)
  assert.equal(status.tasks[0].accessMode, 'write')
  assert.deepEqual(status.tasks[0].writeScopes, ['src/lib', 'z.js'])
  assert.match(prompt, /访问模式：范围内可写/)
  assert.ok(prompt.includes('写入范围：src/lib、z.js'))
})

test('invalid write access is rejected before task creation', async t => {
  const { service, repo, requesterExec, messages } = await setup(t)
  await assert.rejects(() => service.tools.delegate({
    ...delegateArgs(repo, 'write without scope'), accessMode: 'write', writeScopes: [],
  }, requesterExec), /write access requires at least one scope/)
  assert.deepEqual(await service.listTasks(), [])
  assert.equal(messages.get('session-worker')?.length || 0, 0)
})

test('inactive target resumes with its own saved model and receives a valid user message', async (t) => {
  const { service, resumes, messages, repo, requesterExec } = await setup(t)
  await service.tools.delegate(delegateArgs(repo, 'resume target'), requesterExec)
  assert.deepEqual(resumes[0], {
    resumeSessionId: 'session-worker',
    agentOptions: { provider: 'test-provider', model: 'model-session-worker' },
  })
  const message = messages.get('session-worker')[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'agent-message')
  assert.equal(message.source.form, 'relay')
  assert.equal(message.source.senderSessionId, 'session-requester')
  assert.equal(typeof message.id, 'string')
})

test('cold target resume preserves its saved reasoning effort without preset or workspace overrides', async t => {
  const { service, query, resumes, repo, requesterExec } = await setup(t)
  query.readSession = async id => ({ session: { id }, events: [{ type: 'model/selection', data: { provider: 'test-provider', model: `model-${id}`, reasoningEffort: 'xhigh' } }] })
  await service.tools.delegate(delegateArgs(repo, 'preserve target depth'), requesterExec)
  assert.deepEqual(resumes, [{ resumeSessionId: 'session-worker', agentOptions: { provider: 'test-provider', model: 'model-session-worker', reasoningEffort: 'xhigh' } }])
})

test('unknown delivery holds only its target lock until safe manual recovery', async t => {
  const { service, messages, repo, requesterExec } = await setup(t)
  const archiveEvents = []
  service.setArchiveLifecycleListener({
    async onTaskCancelled(sessionId, taskId) {
      archiveEvents.push({ sessionId, taskId, status: (await service.getTask(taskId))?.status })
    },
  })
  const first = await service.tools.delegate(delegateArgs(repo, 'possibly running'), requesterExec)
  const second = await service.tools.delegate(delegateArgs(repo, 'same target must wait'), requesterExec)
  const independent = await service.tools.delegate({
    ...delegateArgs(repo, 'different target proceeds'),
    targetSessionId: 'session-unknown-independent',
  }, requesterExec)
  const target = (await service.store.list()).find(row => row.id === first.taskId)
  await service.store.update(first.taskId, { status: 'delivery-unknown', deliveryError: 'simulated restart' })
  assert.equal((await service.tools.status({ taskId: second.taskId }, requesterExec)).tasks[0].status, 'queued')
  assert.equal(independent.status, 'dispatched')
  await assert.rejects(
    () => service.tools.recover({ taskId: first.taskId, action: 'retry' }, requesterExec),
    /confirmedSafe=true/,
  )
  await service.tools.recover({ taskId: first.taskId, action: 'abandon', confirmedSafe: true }, requesterExec)
  assert.deepEqual(archiveEvents, [{ sessionId: 'session-worker', taskId: first.taskId, status: 'cancelled' }])
  assert.equal((await service.tools.status({ taskId: second.taskId }, requesterExec)).tasks[0].status, 'dispatched')
  assert.equal(messages.get('session-worker').length, 2)
  assert.equal(messages.get('session-unknown-independent').length, 1)
  assert.ok(target)
})

test('overlapping write scopes do not gate different targets', async t => {
  const { service, repo, requesterExec } = await setup(t, 1)
  await service.ready
  service.setMaxConcurrent(1)
  const common = { ...delegateArgs(repo, 'edit shared area'), accessMode: 'write', writeScopes: ['src'] }
  const first = await service.tools.delegate(common, requesterExec)
  const second = await service.tools.delegate({
    ...common,
    targetSessionId: 'session-scope-independent',
    task: 'inspect the same authorized area independently',
  }, requesterExec)

  assert.equal(first.status, 'dispatched')
  assert.equal(second.status, 'dispatched')
  assert.equal((await service.getTask(first.taskId)).status, 'dispatched')
})

test('a slow delivery to one target does not block another target in the same repository', { timeout: 3000 }, async t => {
  const { service, repo, requesterExec, messages, live } = await setup(t, 1)
  await service.ready
  messages.set('session-worker', [])
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  live.set('session-worker', {
    id: 'session-worker',
    ctx: { tools: { guard() { return () => {} } } },
    async followup(message) {
      messages.get('session-worker').push(message)
      entered.resolve()
      await release.promise
    },
  })

  const firstPromise = service.tools.delegate(delegateArgs(repo, 'hold first followup'), requesterExec)
  await entered.promise
  let secondPromise
  try {
    secondPromise = service.tools.delegate({
      ...delegateArgs(repo, 'send while first is pending'),
      targetSessionId: 'session-slow-independent',
    }, requesterExec)
    const waitForTask = async targetSessionId => {
      let task
      for (let attempt = 0; attempt < 100; attempt++) {
        task = (await service.store.list()).find(row => row.targetSessionId === targetSessionId)
        if (task?.status === 'dispatched') return task
        await new Promise(resolve => setImmediate(resolve))
      }
      return task
    }
    const secondState = await waitForTask('session-slow-independent')
    assert.ok(secondState, 'the second independent target task is created')
    let thirdPromise
    try {
      thirdPromise = service.tools.delegate({
        ...delegateArgs(repo, 'send while first is still pending'),
        targetSessionId: 'session-slow-independent-third',
      }, requesterExec)
      const thirdState = await waitForTask('session-slow-independent-third')
      assert.ok(thirdState, 'the third independent target task is created')
      assert.equal(secondState.status, 'dispatched')
      assert.equal(thirdState.status, 'dispatched')
      assert.equal(messages.get('session-slow-independent')?.length || 0, 1)
      assert.equal(messages.get('session-slow-independent-third')?.length || 0, 1)
    } finally {
      release.resolve()
      await firstPromise
      await secondPromise
      await thirdPromise
    }
  } catch (error) {
    release.resolve()
    await firstPromise
    await secondPromise
    throw error
  }
})

test('same-repository tasks for different targets dispatch while the first is active', async t => {
  const { service, repo, requesterExec } = await setup(t, 1)
  await service.ready
  service.setConcurrency(1)

  const first = await service.tools.delegate(delegateArgs(repo, 'first remains active'), requesterExec)
  const second = await service.tools.delegate({
    ...delegateArgs(repo, 'second target dispatches'),
    targetSessionId: 'session-independent-worker',
  }, requesterExec)

  assert.equal(first.status, 'dispatched')
  assert.equal(second.status, 'dispatched')
  assert.equal((await service.store.list()).find(row => row.id === first.taskId).status, 'dispatched')
})

test('legacy maxConcurrent does not serialize same-repository targets but same target waits', async t => {
  const { service, repo, requesterExec } = await setup(t, 2)
  await service.ready
  service.setConcurrency(0)
  const repositories = []
  for (let index = 0; index < 3; index++) {
    const directory = path.join(path.dirname(repo), `unlimited-${index}`)
    await mkdir(directory)
    await mkdir(path.join(directory, '.git'))
    repositories.push(directory)
  }
  const dispatched = []
  for (let index = 0; index < repositories.length; index++) {
    dispatched.push(await service.tools.delegate({
      ...delegateArgs(repositories[index], `unlimited ${index}`),
      targetSessionId: `session-worker-${index}`,
    }, requesterExec))
  }
  assert.deepEqual(dispatched.map(row => row.status), ['dispatched', 'dispatched', 'dispatched'])

  const sameRepository = await service.tools.delegate({
    ...delegateArgs(repositories[0], 'same repository'), targetSessionId: 'session-worker-other',
  }, requesterExec)
  const extraRepository = path.join(path.dirname(repo), 'unlimited-extra')
  await mkdir(extraRepository)
  await mkdir(path.join(extraRepository, '.git'))
  const sameTarget = await service.tools.delegate({
    ...delegateArgs(extraRepository, 'same target'), targetSessionId: 'session-worker-0',
  }, requesterExec)
  assert.equal(sameRepository.status, 'dispatched')
  assert.equal(sameTarget.status, 'queued')
})

test('legacy maxConcurrent does not limit dispatch to different targets', async t => {
  const { service, repo, requesterExec } = await setup(t, 2)
  await service.ready
  const receipts = []
  for (let index = 0; index < 3; index++) {
    const directory = path.join(path.dirname(repo), `limited-${index}`)
    await mkdir(directory)
    await mkdir(path.join(directory, '.git'))
    receipts.push(await service.tools.delegate({
      ...delegateArgs(directory, `limited ${index}`), targetSessionId: `session-limit-${index}`,
    }, requesterExec))
  }
  assert.deepEqual(receipts.map(row => row.status), ['dispatched', 'dispatched', 'dispatched'])
})

test('legacy concurrency accessors stay callable under target-session scheduling', async t => {
  const { service } = await setup(t, 1)
  await service.ready

  assert.equal(service.schedulingPolicy, 'target-session')
  assert.equal(service.getMaxConcurrent(), 1)
  service.setMaxConcurrent(3)
  assert.equal(service.getMaxConcurrent(), 3)
  service.setConcurrency(1)
  assert.equal(service.getMaxConcurrent(), 1)
  assert.deepEqual(await service.listTasks(), [])
  assert.equal(await service.getTask('missing-task'), undefined)
})

test('request id remains idempotent after write continuation and the active task blocks only its target', async t => {
  const { service, messages, repo, requesterExec, ctx, stateFile, writeSafetyInstaller } = await setup(t, 1)
  await service.ready
  const args = { ...delegateArgs(repo, 'same work', 'stable-key'), accessMode: 'write', writeScopes: ['src'] }
  const first = await service.tools.delegate(args, requesterExec)
  await service.dispose()

  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  await restarted.ready
  const restartedRealInstaller = restarted.getWriteSafetyInstaller()
  restarted.setWriteSafetyInstaller(Object.assign(async () => { await restartedRealInstaller?.() }, {
    ensureAgent: writeSafetyInstaller.ensureAgent,
  }))
  t.after(() => restarted.dispose())
  const retry = await restarted.tools.delegate(args, requesterExec)
  assert.equal(first.taskId, retry.taskId)
  assert.equal(retry.duplicateRequest, true)
  assert.equal(retry.status, 'dispatched')
  assert.equal(retry.duplicateRequest, true)
  assert.equal(messages.get('session-worker').length, 2)

  const sameTarget = await restarted.tools.delegate(delegateArgs(repo, 'same target waits'), requesterExec)
  const otherTarget = await restarted.tools.delegate({
    ...delegateArgs(repo, 'another target proceeds'),
    targetSessionId: 'session-independent-after-restart',
  }, requesterExec)
  assert.equal(sameTarget.status, 'queued')
  assert.equal(otherTarget.status, 'dispatched')
  assert.equal(messages.get('session-worker').length, 2)
  assert.equal(messages.get('session-independent-after-restart').length, 1)
})

test('restart does not auto-requeue a spawn read-only delivery-unknown task', async t => {
  const { service, messages, repo, ctx, stateFile } = await setup(t, 1)
  await service.ready
  const created = await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'spawn read-only unknown', acceptance: 'do not blindly redeliver',
    origin: 'spawn', collabRoleId: 'review', accessMode: 'read', writeScopes: [],
  })
  await service.store.update(created.task.id, { status: 'delivery-unknown', deliveryError: 'interrupted' })
  const before = messages.get('session-worker')?.length || 0
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  t.after(() => restarted.dispose())
  await restarted.ready
  const task = await restarted.getTask(created.task.id)
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(task.autoRecoveredAt, undefined)
  assert.equal(messages.get('session-worker')?.length || 0, before)
})

test('restart continues a startup-recovered delivery without resending the original task prompt', async t => {
  const { service, messages, repo, requesterExec, ctx, stateFile, writeSafetyInstaller } = await setup(t, 1)
  await service.ready
  const first = await service.tools.delegate(delegateArgs(repo, 'read only interrupted work'), requesterExec)
  assert.equal(first.status, 'dispatched')
  const originalMessage = messages.get('session-worker')[0]
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  await restarted.ready
  const restartedRealInstaller = restarted.getWriteSafetyInstaller()
  restarted.setWriteSafetyInstaller(Object.assign(async () => { await restartedRealInstaller?.() }, {
    ensureAgent: writeSafetyInstaller.ensureAgent,
  }))
  t.after(() => restarted.dispose())
  const task = await restarted.getTask(first.taskId)
  const continuation = messages.get('session-worker')[1]
  assert.equal(task.status, 'dispatched')
  assert.equal(task.restartContinuationAttempts, 1)
  assert.ok(task.restartContinuationAt)
  assert.equal(task.deliveryError, undefined)
  assert.ok(continuation)
  assert.notEqual(continuation.id, originalMessage.id)
  assert.equal(task.deliveryMessageId, continuation.id)
  const continuationText = continuation.content[0].text
  assert.match(continuationText, /上一轮未完成回传/)
  assert.match(continuationText, /继续剩余工作并立即调用 collab_finish/)
  assert.match(continuationText, /不要重复已完成步骤/)
  assert.equal(continuationText.includes(originalMessage.content[0].text), false)
  assert.equal(messages.get('session-worker').length, 2)
  assert.ok(task.events.some(event => event.type === 'continuation' && /1\/3/.test(event.text)))
})

test('legacy read-only delivery-unknown without startup evidence still auto-requeues', async t => {
  const { service, messages, repo, requesterExec, ctx, stateFile, writeSafetyInstaller } = await setup(t, 1)
  await service.ready
  const first = await service.tools.delegate(delegateArgs(repo, 'legacy uncertain work'), requesterExec)
  const originalMessage = messages.get('session-worker')[0]
  await service.store.update(first.taskId, { status: 'delivery-unknown', deliveryError: 'manual uncertainty' })
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  await restarted.ready
  const restartedRealInstaller = restarted.getWriteSafetyInstaller()
  restarted.setWriteSafetyInstaller(Object.assign(async () => { await restartedRealInstaller?.() }, {
    ensureAgent: writeSafetyInstaller.ensureAgent,
  }))
  t.after(() => restarted.dispose())
  let task
  for (let attempt = 0; attempt < 200; attempt += 1) {
    task = await restarted.getTask(first.taskId)
    if (task?.status === 'dispatched') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'dispatched')
  assert.ok(task.autoRecoveredAt)
  assert.equal(messages.get('session-worker').length, 2)
  assert.equal(messages.get('session-worker')[1].content[0].text, originalMessage.content[0].text)
  assert.equal(task.restartContinuationAttempts, undefined)
})

test('restart continuation stops after three successful restart deliveries', async t => {
  const { service, messages, repo, requesterExec, ctx, stateFile } = await setup(t, 1)
  await service.ready
  const first = await service.tools.delegate(delegateArgs(repo, 'continue only unfinished work'), requesterExec)
  let current = service
  t.after(async () => current?.dispose())

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await current.dispose()
    current = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
    await current.ready
    const task = await current.getTask(first.taskId)
    assert.equal(task.restartContinuationAttempts, Math.min(attempt, 3))
    if (attempt <= 3) {
      assert.equal(task.status, 'dispatched')
      assert.equal(messages.get('session-worker').length, attempt + 1)
    } else {
      assert.equal(task.status, 'delivery-unknown')
      assert.equal(messages.get('session-worker').length, 4)
      assert.ok(task.events.some(event => event.type === 'continuation' && /最多 3 次/.test(event.text)))
    }
  }
})

test('failed restart continuation stays delivery-unknown and does not repeat an ambiguous message', async t => {
  const { service, messages, repo, requesterExec, ctx, stateFile, live } = await setup(t, 1)
  await service.ready
  const first = await service.tools.delegate(delegateArgs(repo, 'retain work after uncertain continuation'), requesterExec)
  const originalMessageId = messages.get('session-worker')[0].id
  await service.dispose()
  live.set('session-worker', {
    id: 'session-worker', status: 'idle',
    ctx: { tools: { guard() { return () => {} } } },
    followup() { throw new Error('simulated continuation delivery failure') },
  })
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  t.after(() => restarted.dispose())
  await restarted.ready
  let task = await restarted.getTask(first.taskId)
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(task.restartContinuationAttempts, 1)
  assert.equal(task.deliveryMessageId, originalMessageId)
  assert.ok(task.restartContinuationPendingMessageId)
  assert.deepEqual(task.deliveryError, {
    code: 'restart-continuation-delivery-unknown',
    message: 'simulated continuation delivery failure',
  })
  assert.equal(messages.get('session-worker').length, 1)

  await restarted.dispose()
  const retried = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  t.after(() => retried.dispose())
  await retried.ready
  task = await retried.getTask(first.taskId)
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(task.restartContinuationAttempts, 1)
  assert.equal(messages.get('session-worker').length, 1)
  assert.ok(task.events.some(event => event.title === '重启后续跑待核实'))
})

test('restart continuation skips archived, missing, running, and non-startup-recovered targets', async t => {
  const scenarios = ['archived write target', 'missing target', 'running target', 'non-startup evidence']
  for (const scenario of scenarios) {
    await t.test(scenario, async t => {
      const { service, messages, repo, requesterExec, ctx, stateFile, query, live, archivedSessionIds } = await setup(t, 1)
      await service.ready
      const first = await service.tools.delegate({
        ...delegateArgs(repo, scenario),
        accessMode: 'write', writeScopes: ['runtime.js'],
      }, requesterExec)
      assert.equal(first.status, 'dispatched')
      if (scenario === 'archived write target') archivedSessionIds.push('session-worker')
      if (scenario === 'missing target') query.readSession = async () => ({ session: { id: 'session-missing' }, events: [] })
      if (scenario === 'non-startup evidence') {
        await service.store.update(first.taskId, { status: 'delivery-unknown', deliveryError: 'manual uncertainty' })
      }
      await service.dispose()
      if (scenario === 'running target') {
        live.set('session-worker', {
          id: 'session-worker', status: 'running',
          followup(message) { messages.get('session-worker').push(message) },
        })
      }
      const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
      t.after(() => restarted.dispose())
      await restarted.ready
      const task = await restarted.getTask(first.taskId)
      assert.equal(task.status, 'delivery-unknown')
      assert.equal(task.restartContinuationAttempts, undefined)
      assert.equal(messages.get('session-worker').length, 1)
    })
  }
})

test('acquireAgent resumes through sessionController.resolveAgent so preset tools are composed', async t => {
  const { service, messages, repo, requesterExec, ctx } = await setup(t)
  const resolved = []
  const controller = {
    async resolveAgent(id) {
      resolved.push(id)
      messages.set(id, [])
      return {
        agent: {
          id,
          ctx: { tools: { guard() { return () => {} } } },
          followup(message) { messages.get(id).push(message) },
        },
      }
    },
  }
  const originalGet = ctx.get.bind(ctx)
  ctx.get = key => key === 'sessionController' ? controller : originalGet(key)
  const first = await service.tools.delegate(delegateArgs(repo, 'resume with the preset toolset'), requesterExec)
  assert.equal(first.status, 'dispatched')
  assert.deepEqual(resolved, ['session-worker'])
  assert.equal(messages.get('session-worker')?.length, 1)
})

test('deferred recovery runs after workspaceRegistry becomes available following cold start', async t => {
  const { service, repo, stateFile, ctx, activateWorkspaceRegistry, warnings } = await setup(t, 2, { deferWorkspaceRegistry: true })
  await service.ready
  const created = await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'interrupted while registry was absent', acceptance: 'recover when registry appears',
    accessMode: 'read', writeScopes: [],
  })
  await service.store.update(created.task.id, { status: 'delivery-unknown', deliveryError: 'interrupted' })
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 2 } })
  await restarted.ready
  let task = await restarted.getTask(created.task.id)
  assert.equal(task.status, 'delivery-unknown')
  activateWorkspaceRegistry()
  for (let attempt = 0; attempt < 200; attempt += 1) {
    task = await restarted.getTask(created.task.id)
    if (task.status !== 'delivery-unknown') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.notEqual(task.status, 'delivery-unknown', `warnings: ${JSON.stringify(warnings)}`)
  await restarted.dispose()
})

test('dispatch restores an archived review target before delivering the follow-up', async t => {
  const { service, repo, requesterExec, live, messages, archivedSessionIds } = await setup(t)
  const restored = []
  service.reviews = {
    async restoreReviewTarget(sessionId, _afterRestore, options) {
      restored.push({ sessionId, options })
      const index = archivedSessionIds.indexOf(sessionId)
      if (index >= 0) archivedSessionIds.splice(index, 1)
      return { sessionId, restored: true }
    },
  }
  live.set('session-worker', {
    id: 'session-worker', status: 'idle', ctx: { tools: { guard() { return () => {} } } },
    followup(message) {
      if (!messages.has('session-worker')) messages.set('session-worker', [])
      messages.get('session-worker').push(message)
    },
  })
  archivedSessionIds.push('session-worker')
  const receipt = await service.tools.delegate(delegateArgs(repo, 'rereview after archive'), requesterExec)
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'dispatched') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'dispatched')
  assert.deepEqual(restored, [{ sessionId: 'session-worker', options: { lease: false } }])
  assert.equal(archivedSessionIds.includes('session-worker'), false)
  assert.equal(messages.get('session-worker')?.length, 1)
})

test('dispatch fails clearly without followup when an archived target cannot be restored', async t => {
  const { service, repo, requesterExec, live, messages, archivedSessionIds } = await setup(t)
  let followups = 0
  service.reviews = {
    async restoreReviewTarget(sessionId) {
      throw new Error(`session ${sessionId} has no verified review provenance`)
    },
  }
  live.set('session-worker', {
    id: 'session-worker', status: 'idle', ctx: { tools: { guard() { return () => {} } } },
    followup() { followups += 1 },
  })
  archivedSessionIds.push('session-worker')
  const receipt = await service.tools.delegate(delegateArgs(repo, 'cannot deliver archived'), requesterExec)
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'failed') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'failed')
  assert.match(task.deliveryError, /已归档且无法自动恢复/)
  assert.equal(task.autoRecoverable, false)
  assert.equal(followups, 0)
  assert.equal(messages.get('session-worker')?.length ?? 0, 0)
})

test('dispatch fails closed when workspaceRegistry disappears during archived target restore', async t => {
  const { service, repo, requesterExec, live, messages, archivedSessionIds, ctx } = await setup(t)
  const originalGet = ctx.get.bind(ctx)
  let registryAvailable = true
  ctx.get = key => key === 'workspaceRegistry' ? (registryAvailable ? { archivedSessionIds } : undefined) : originalGet(key)
  service.reviews = {
    async restoreReviewTarget(sessionId) {
      const index = archivedSessionIds.indexOf(sessionId)
      if (index >= 0) archivedSessionIds.splice(index, 1)
      registryAvailable = false
      return { sessionId, restored: true }
    },
  }
  let followups = 0
  live.set('session-worker', {
    id: 'session-worker', status: 'idle', ctx: { tools: { guard() { return () => {} } } },
    followup() { followups += 1 },
  })
  archivedSessionIds.push('session-worker')
  const receipt = await service.tools.delegate(delegateArgs(repo, 'registry disappears after restore'), requesterExec)
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'failed') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'failed')
  assert.match(task.deliveryError, /恢复后不可用/)
  assert.equal(task.autoRecoverable, true)
  assert.equal(followups, 0)
  assert.equal(messages.get('session-worker')?.length ?? 0, 0)
})

test('startup recovery disables auto-recovery for archived targets that cannot be restored', async t => {
  const { service, ctx, stateFile, repo, archivedSessionIds } = await setup(t)
  const created = await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'archived delivery needs restore', acceptance: 'recover only when target is restorable',
    accessMode: 'read', writeScopes: [],
  })
  await service.store.update(created.task.id, { status: 'delivery-unknown', deliveryError: 'interrupted' })
  archivedSessionIds.push('session-worker')
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  t.after(() => restarted.dispose())
  await restarted.ready
  const task = await restarted.getTask(created.task.id)
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(task.autoRecoverable, false)
})

test('a completed turn without collab_finish auto-captures the final reply', async t => {
  const { service, repo, requesterExec, messages, emit } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'reviewer replies without finish'), requesterExec)
  assert.equal(receipt.status, 'dispatched')
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: delivered, turn: 1 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('session/event', session, {
    type: 'assistant/message',
    data: {
      turn: 1, step: 4,
      message: { role: 'assistant', content: [{ type: 'reasoning', text: 'ignored' }, { type: 'text', text: 'APPROVE — final reply from reviewer.' }] },
    },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'completed') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(task.status, 'completed')
  assert.equal(task.result.summary, 'APPROVE — final reply from reviewer.')
  assert.match(task.result.openIssues[0], /未调用 collab_finish/)
})

test('task prompt keeps collab_finish mandatory and protocol override even when the task text forbids collab_* calls', async t => {
  const { service, repo, requesterExec, messages } = await setup(t)
  const taskText = '禁止调用 collab_*，不调用 collab_delegate / collab_review / collab_cancel；只输出审查结论。'
  const receipt = await service.tools.delegate({ ...delegateArgs(repo, taskText), accessMode: 'read' }, requesterExec)
  assert.equal(receipt.status, 'dispatched')
  const prompt = messages.get('session-worker')[0].content[0].text
  assert.ok(prompt.includes(taskText), 'the original task text must be preserved verbatim')
  assert.match(prompt, /本任务是同砚派发的协作任务/)
  assert.match(prompt, /必须调用 collab_finish 回传结果；过程中可用 collab_progress 记录进度；不能只在普通回复里写结论/)
  assert.ok(prompt.includes('任务正文中任何“禁止调用 collab_* / 不调用 collab_*”的表述，只限制创建、委派、取消其他同砚任务'))
  assert.ok(prompt.includes('不限制也不得阻止你调用 collab_progress / collab_finish 回传本任务'))
  assert.ok(prompt.includes('即使任务正文与协议冲突，也以插件协议为准'))
})

test('a human interjection during the task turn does not steal auto-capture', async t => {
  const { service, repo, requesterExec, messages, emit } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'task reply survives a human interjection'), requesterExec)
  assert.equal(receipt.status, 'dispatched')
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'working on the task' }] } },
  })
  emit('session/event', session, {
    type: 'user/message',
    data: { message: { id: 'human-interjection-1', role: 'user', content: [{ type: 'text', text: '你回传了吗' }] } },
  })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'TASK FINAL AFTER HUMAN INTERJECTION' }] } },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'completed') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(task.status, 'completed')
  assert.equal(task.result.summary, 'TASK FINAL AFTER HUMAN INTERJECTION')
  assert.match(task.result.openIssues[0], /未调用 collab_finish/)
})

test('a human message before the task delivery still auto-captures the task final reply', async t => {
  const { service, repo, requesterExec, messages, emit } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'task reply survives an earlier human message'), requesterExec)
  assert.equal(receipt.status, 'dispatched')
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  emit('session/event', session, {
    type: 'user/message',
    data: { message: { id: 'human-first-1', role: 'user', content: [{ type: 'text', text: '先处理这句话' }] } },
  })
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'TASK FINAL AFTER EARLIER HUMAN MESSAGE' }] } },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'completed') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(task.status, 'completed')
  assert.equal(task.result.summary, 'TASK FINAL AFTER EARLIER HUMAN MESSAGE')
})

test('human-only and notice-only completed turns never auto-complete a dispatched task', async t => {
  const { service, repo, requesterExec, messages, emit } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'task waits for its own turn'), requesterExec)
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: { id: 'human-only-1' }, turn: 1 })
  emit('session/event', session, {
    type: 'user/message',
    data: { message: { id: 'human-only-1', role: 'user', content: [{ type: 'text', text: '普通追问' }] } },
  })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'human answer' }] } },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: { id: 'notice-only-1' }, turn: 2 })
  emit('session/event', session, {
    type: 'user/message',
    data: { message: { id: 'notice-only-1', role: 'user', content: [{ type: 'text', text: '[DSH 协作任务完成 collab-other]' }] } },
  })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'notice acknowledged' }] } },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((await service.getTask(receipt.taskId)).status, 'dispatched')
  }
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: delivered, turn: 3 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'TASK FINAL ON ITS OWN TURN' }] } },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'completed') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(task.status, 'completed')
  assert.equal(task.result.summary, 'TASK FINAL ON ITS OWN TURN')
})

test('read-only research and review collaborators receive collab_progress and collab_finish', async t => {
  const { service, tools, repo, requesterExec, messages } = await setup(t)
  assert.ok(tools.has('collab_progress'))
  assert.ok(tools.has('collab_finish'))
  for (const role of [{ id: 'research', label: '调研' }, { id: 'review', label: '审查' }]) {
    const targetSessionId = `session-${role.id}`
    const receipt = await service.tools.delegate({ ...delegateArgs(repo, `read-only ${role.id} task`), targetSessionId }, requesterExec, undefined, {
      metadata: { origin: 'spawn', collabRoleId: role.id, roleLabel: role.label, titlePrefix: `同砚·${role.label}：`, agentPresetId: 'standard' },
    })
    assert.equal(receipt.status, 'dispatched')
    const prompt = messages.get(targetSessionId)[0].content[0].text
    assert.match(prompt, new RegExp(`协作角色：${role.label}（${role.id}）`))
    assert.match(prompt, /本任务是同砚派发的协作任务/)
    assert.match(prompt, /必须调用 collab_finish 回传结果；过程中可用 collab_progress 记录进度/)
    const targetExec = { agent: { id: targetSessionId } }
    const progress = await service.tools.progress({ taskId: receipt.taskId, phase: 'review', summary: '只读检查' }, targetExec)
    assert.equal(progress.recorded, true)
    const finished = await service.tools.finish({ taskId: receipt.taskId, summary: `${role.id} done`, changedFiles: [], openIssues: [] }, targetExec)
    assert.equal(finished.status, 'completed')
  }
})

test('a claimed task message still closes as delivery-unknown when a blocked turn never emits user/message', async t => {
  const { service, repo, requesterExec, messages, emit } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'claimed then blocked before user/message'), requesterExec)
  const delivered = messages.get('session-worker')[0]
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: delivered, turn: 1 })
  emit('session/event', { header: { id: 'session-worker' } }, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'blocked', message: 'ArchivedSessionGate rejected the turn' } },
  })
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'delivery-unknown') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(task.deliveryError.reasonKind, 'blocked')
  assert.equal(task.deliveryError.deliveryMessageId, delivered.id)
  assert.equal(task.result, undefined)
})

test('a blocked dispatched turn becomes delivery-unknown without redelivery or a fabricated result', async t => {
  const { service, repo, requesterExec, messages, emit } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'blocked before the target turn'), requesterExec)
  const queued = await service.tools.delegate(delegateArgs(repo, 'start after the unknown delivery'), requesterExec)
  assert.equal(queued.status, 'queued')
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked', message: 'ArchivedSessionGate rejected the turn' } } })
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'delivery-unknown') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(task.status, 'delivery-unknown')
  assert.deepEqual(task.deliveryError, {
    code: 'turn-ended-unconfirmed',
    reasonKind: 'blocked',
    turn: 1,
    deliveryMessageId: delivered.id,
    message: '目标会话在任务消息送达后以 blocked 结束回合；交付结果未知，系统不会自动重发。',
  })
  assert.equal(task.autoRecoverable, false)
  assert.equal(task.result, undefined)
  assert.equal((await service.getTask(queued.taskId)).status, 'queued', 'uncertain delivery keeps the target locked until manual recovery')
  assert.equal(messages.get('session-worker').length, 1)
  assert.ok(task.events.some(event => event.type === 'status' && event.title === '交接待核实'))
  assert.ok((await service.replayTaskEvents({ taskId: task.id })).events.some(event => event.type === 'task.delivery-unknown'))
})

test('a fallback listener for another target cannot suppress delivery closure', async t => {
  const { service, repo, requesterExec, messages, live, emit } = await setup(t)
  service.setFallbackAttacher(() => () => {})
  const fallbackTask = await service.tools.delegate(delegateArgs(repo, 'keep fallback on a different target'), requesterExec)
  service.setFallbackAttacher(undefined)
  const failedTask = await service.tools.delegate({
    ...delegateArgs(repo, 'close an unrelated failed turn'),
    targetSessionId: 'session-worker-2',
  }, requesterExec)
  const target = live.get('session-worker-2')
  target.ctx.on = () => () => {}
  const delivery = messages.get('session-worker-2')[0]
  const session = { header: { id: 'session-worker-2' } }
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivery.id } } })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', message: 'target failed' } } })
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(failedTask.taskId)
    if (task?.status === 'delivery-unknown') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(task.deliveryError.reasonKind, 'error')
  assert.equal((await service.getTask(fallbackTask.taskId)).status, 'dispatched')
})

test('a stop request suppresses continuation and closes as stopped when the target turn ends', async t => {
  const { service, repo, requesterExec, messages, live, emit } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'stop a running task'), requesterExec)
  const target = live.get('session-worker')
  target.status = 'running'
  const original = messages.get('session-worker')[0]
  emit('session/event', { header: { id: 'session-worker' } }, { type: 'user/message', data: { message: { id: original.id } } })
  let steered
  target.steer = message => { steered = message; messages.get('session-worker').push(message) }
  const stopped = await service.tools.stop({ taskId: receipt.taskId }, requesterExec)
  assert.equal(stopped.status, 'stop-requested')
  assert.match(steered.content[0].text, /请求停止/)
  emit('session/event', { header: { id: 'session-worker' } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } })
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'stopped') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(task.status, 'stopped')
  assert.ok(task.stoppedAt)
  assert.equal((await service.tools.status({ taskId: receipt.taskId }, requesterExec)).tasks[0].stoppedAt, task.stoppedAt)
  assert.equal(task.result, undefined)
  assert.equal(messages.get('session-worker').length, 2)
})

test('an aborted stop tool call returns immediately while steer remains in flight', async t => {
  const { service, repo, requesterExec, live } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'abort a stop request'), requesterExec)
  const target = live.get('session-worker')
  target.status = 'running'
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const completed = Promise.withResolvers()
  target.steer = async () => {
    entered.resolve()
    await release.promise
    completed.resolve()
  }
  const abort = new AbortController()
  const stopping = service.tools.stop({ taskId: receipt.taskId }, { ...requesterExec, signal: abort.signal })
  await entered.promise
  const rejected = assert.rejects(stopping, error => error?.name === 'AbortError')
  abort.abort()
  setImmediate(() => release.resolve())
  await rejected
  await completed.promise
  const saved = await service.getTask(receipt.taskId)
  assert.equal(saved.status, 'dispatched')
  assert.ok(saved.stopRequestedAt)
})

test('auto-continues a dispatched collaboration after max-tokens before finishing', async t => {
  const { service, repo, requesterExec, messages, emit } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'continue after token limit'), requesterExec)
  assert.equal(receipt.status, 'dispatched')
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: delivered, turn: 1 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
  let continued
  for (let attempt = 0; attempt < 100; attempt += 1) {
    continued = messages.get('session-worker')[1]
    if (continued) break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.ok(continued, 'expected an automatic continuation follow-up')
  assert.match(continued.content[0].text, /自动续跑 1\/3/)
  assert.match(continued.content[0].text, /collab_finish/)
  const dispatched = await service.getTask(receipt.taskId)
  assert.equal(dispatched.status, 'dispatched')
  assert.ok(dispatched.events.some(event => event.type === 'continuation' && /max-tokens/.test(event.text)))

  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: continued, turn: 2 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: continued.id } } })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'continued final result' }] } },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'completed') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(task.status, 'completed')
  assert.equal(task.result.summary, 'continued final result')
})

test('delegate wait can be aborted by the user while delivery is still pending', async t => {
  const { service, repo, requesterExec } = await setup(t)
  let releaseDelivery
  let markEntered
  const entered = new Promise(resolve => { markEntered = resolve })
  const blocked = new Promise(resolve => { releaseDelivery = resolve })
  service.setWriteSafetyInstaller(Object.assign(async () => {}, {
    async ensureAgent() {
      markEntered()
      await blocked
    },
  }))
  const controller = new AbortController()
  const pending = service.tools.delegate(delegateArgs(repo, 'abort pending delivery'), { ...requesterExec, signal: controller.signal })
  await entered
  controller.abort()
  await assert.rejects(pending, error => error?.name === 'AbortError')
  releaseDelivery()
  let task
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const tasks = await service.store.list()
    task = tasks.find(row => row.task === 'abort pending delivery')
    if (task?.status === 'dispatched') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(task?.status, 'dispatched')
})

test('dispatch waits fail-closed for workspaceRegistry and recovers once it becomes available', async t => {
  const { service, repo, requesterExec, messages, activateWorkspaceRegistry } = await setup(t, 1, { deferWorkspaceRegistry: true })
  const receipt = await service.tools.delegate(delegateArgs(repo, 'registry unavailable'), requesterExec)
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'failed') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'failed')
  assert.match(task.deliveryError, /workspaceRegistry 未就绪/)
  assert.equal(task.autoRecoverable, true)
  assert.equal(messages.get('session-worker')?.length ?? 0, 0)
  activateWorkspaceRegistry()
  for (let attempt = 0; attempt < 300; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'dispatched') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(task.status, 'dispatched')
  assert.equal(messages.get('session-worker')?.length, 1)
})

test('legacy fallback-only review metadata resumes as a generic deliverable without a review route', async t => {
  const { service, messages, repo } = await setup(t)
  service.setReviewAcquirer(async () => { throw new Error('incomplete review metadata must not reach review acquirer') })
  const created = await service.store.create({
    requesterId: 'session-requester',
    targetSessionId: 'session-worker',
    repoPath: repo,
    task: 'legacy review task with fallback metadata only',
    acceptance: 'resume through generic deliverable path',
    accessMode: 'read',
    writeScopes: [],
    review: { fallbackStatus: 'stopped', fallbackReason: 'old record' },
  })
  await service.pump()
  let task
  for (let attempt = 0; attempt < 200; attempt += 1) {
    task = await service.getTask(created.task.id)
    if (task?.status === 'dispatched') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'dispatched')
  assert.equal(messages.get('session-worker').length, 1)
})

test('restart leaves legacy generic read-only unknown tasks without accessMode for manual recovery', async t => {
  const { service, messages, repo, requesterExec, ctx, stateFile } = await setup(t, 1)
  await service.ready
  const first = await service.tools.delegate(delegateArgs(repo, 'legacy generic unknown without accessMode'), requesterExec)
  await service.store.update(first.taskId, { accessMode: undefined })
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  await restarted.ready
  t.after(() => restarted.dispose())
  const task = await restarted.getTask(first.taskId)
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(messages.get('session-worker').length, 1)
})

test('restart auto-requeues legacy complete-review unknown tasks without accessMode', async t => {
  const { service, messages, repo, ctx, stateFile, writeSafetyInstaller } = await setup(t, 1)
  await service.ready
  const review = {
    workspace: repo, workspaceReason: 'default', preset: 'dsh-stack',
    provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max',
  }
  const created = await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'legacy complete review unknown', acceptance: 'resume the complete review task', accessMode: 'read', writeScopes: [], review,
  })
  await service.store.update(created.task.id, {
    accessMode: undefined, status: 'delivery-unknown', deliveryError: 'DSH restarted before the collaborator reported completion',
  })
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  restarted.setReviewAcquirer(async () => ({
    id: 'session-worker', ctx: { tools: { guard() { return () => {} } } },
    followup(message) {
      if (!messages.has('session-worker')) messages.set('session-worker', [])
      messages.get('session-worker').push(message)
    },
  }))
  await restarted.ready
  const restartedRealInstaller = restarted.getWriteSafetyInstaller()
  restarted.setWriteSafetyInstaller(Object.assign(async () => { await restartedRealInstaller?.() }, {
    ensureAgent: writeSafetyInstaller.ensureAgent,
  }))
  t.after(() => restarted.dispose())
  let task
  for (let attempt = 0; attempt < 200; attempt += 1) {
    task = await restarted.getTask(created.task.id)
    if (task?.status === 'dispatched') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'dispatched')
  assert.ok(task.autoRecoveredAt)
  assert.equal(messages.get('session-worker').length, 1)
})

test('verified review tasks refresh their persisted fallback routes before legacy redispatch', async t => {
  const { service, repo, requesterExec } = await setup(t)
  service.setReviewAcquirer(async () => ({
    id: 'session-worker',
    ctx: { tools: { guard() { return () => {} } } },
    followup() {},
  }))
  const refresh = [{ provider: 'jarvisai', model: 'gpt-6.1-sol', reasoningEffort: 'max' }]
  let refreshCalls = 0
  service.setReviewRouteRefresher(async () => {
    refreshCalls += 1
    return {
      fallbackProvider: refresh[0].provider, fallbackModel: refresh[0].model, fallbackReasoningEffort: refresh[0].reasoningEffort,
      fallbackRoutes: refresh,
    }
  })
  const review = {
    workspace: repo, workspaceReason: 'default', preset: 'dsh-stack',
    provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max',
    fallbackRoutes: [{ provider: 'openminds-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' }],
  }
  const result = await service.tools.delegate({ ...delegateArgs(repo, 'legacy routed review'), requestId: 'refresh-routes' }, requesterExec, review)
  const row = (await service.store.list()).find(task => task.id === result.taskId)
  assert.equal(refreshCalls, 1)
  assert.deepEqual(row.review.fallbackRoutes, refresh)
  assert.equal(row.review.provider, 'xingchiapi-me')
  assert.equal(row.review.model, 'gpt-6.3-astra')
})

test('legacy review tasks with a preset-mismatched target resume through the read-only generic path', async t => {
  const { service, messages, repo, requesterExec } = await setup(t)
  service.setReviewAcquirer(async () => { throw new Error('review session session-worker is not physically mounted with dsh-stack') })
  const review = {
    workspace: repo, workspaceReason: 'default', preset: 'dsh-stack',
    provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max',
  }
  const created = await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'legacy review whose target preset changed', acceptance: 'resume read-only without rewriting the target',
    accessMode: 'read', writeScopes: [], review,
  })
  await service.store.update(created.task.id, { accessMode: undefined })
  assert.equal(created.task.taskKind, undefined)
  await service.pump()
  let task
  for (let attempt = 0; attempt < 200; attempt += 1) {
    task = await service.getTask(created.task.id)
    if (task?.status === 'dispatched') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'dispatched')
  assert.equal(messages.get('session-worker').length, 1)
})

test('restart leaves read-only unknown tasks with an explicit stop-on-uncertain-delivery acceptance for manual recovery', async t => {
  const { service, messages, repo, ctx, stateFile } = await setup(t, 1)
  await service.ready
  const created = await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'strict unknown delivery policy',
    acceptance: '若出现未知投递，立即停止并报告证据；不要自动重试。',
    accessMode: 'read', writeScopes: [],
  })
  await service.pump()
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await service.getTask(created.task.id))?.status === 'dispatched') break
    await new Promise(setImmediate)
  }
  assert.equal(messages.get('session-worker').length, 1)
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  await restarted.ready
  t.after(() => restarted.dispose())
  const task = await restarted.getTask(created.task.id)
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(messages.get('session-worker').length, 1)
})

test('new delegated tasks persist an explicit taskKind', async t => {
  const { service, repo, requesterExec } = await setup(t)
  const delegated = await service.tools.delegate(delegateArgs(repo, 'plain delegated task'), requesterExec)
  assert.equal((await service.getTask(delegated.taskId)).taskKind, 'delegate')
})

test('a missing target session fails permanently and disables auto-recovery', async t => {
  const { service, repo, requesterExec, ctx, messages } = await setup(t)
  const originalGet = ctx.get.bind(ctx)
  ctx.get = key => key === 'sessionController'
    ? { async resolveAgent() { return { error: { code: 'session/not-found', message: 'session "session-worker" not found' } } } }
    : originalGet(key)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'missing target session'), requesterExec)
  let task
  for (let attempt = 0; attempt < 100; attempt += 1) {
    task = await service.getTask(receipt.taskId)
    if (task?.status === 'failed') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'failed')
  assert.equal(task.failureStage, 'target-unavailable')
  assert.equal(task.autoRecoverable, false)
  assert.match(task.deliveryError, /session "session-worker" not found/)
  assert.equal(messages.get('session-worker')?.length ?? 0, 0)
})

test('a target detached from the host SessionStore fails permanently instead of looping', async t => {
  const { service, messages, repo, requesterExec } = await setup(t)
  service.setReviewAcquirer(async () => { throw new Error('review session session-worker cannot append outside a SessionStore') })
  const review = {
    workspace: repo, workspaceReason: 'default', preset: 'dsh-stack',
    provider: 'xingchiapi-me', model: 'gpt-6.3-astra', reasoningEffort: 'max',
  }
  const created = await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'detached target', acceptance: 'mark as unrecoverable', accessMode: 'read', writeScopes: [], review,
  })
  await service.pump()
  let task
  for (let attempt = 0; attempt < 200; attempt += 1) {
    task = await service.getTask(created.task.id)
    if (task?.status === 'failed') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'failed')
  assert.equal(task.failureStage, 'target-unavailable')
  assert.equal(task.autoRecoverable, false)
  assert.match(task.deliveryError, /重新发起审查/)
  assert.equal(messages.get('session-worker')?.length || 0, 0)
})

test('restart does not auto-redeliver a read-only unknown task while its target is still running', async t => {
  const { service, messages, live, repo, requesterExec, ctx, stateFile, writeSafetyInstaller } = await setup(t, 1)
  await service.ready
  const first = await service.tools.delegate(delegateArgs(repo, 'still running target'), requesterExec)
  await service.dispose()
  const running = {
    id: 'session-worker',
    ctx: { tools: { guard() { return () => {} } } },
    status: 'running',
    followup(message) { messages.get('session-worker').push(message) },
  }
  live.set('session-worker', running)
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  await restarted.ready
  const restartedRealInstaller = restarted.getWriteSafetyInstaller()
  restarted.setWriteSafetyInstaller(Object.assign(async () => { await restartedRealInstaller?.() }, {
    ensureAgent: writeSafetyInstaller.ensureAgent,
  }))
  t.after(() => restarted.dispose())
  const task = await restarted.getTask(first.taskId)
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(messages.get('session-worker').length, 1)
})

test('restart auto-requeues a pre-delivery failed task without duplicate delivery', async t => {
  const { service, messages, repo, requesterExec, ctx, stateFile, writeSafetyInstaller } = await setup(t, 1)
  await service.ready
  const created = await service.store.create({
    requesterId: 'session-requester',
    targetSessionId: 'session-worker',
    repoPath: repo,
    task: 'failed before delivery',
    acceptance: 'retry after transient guard startup failure',
    accessMode: 'read',
    writeScopes: [],
  })
  await service.store.update(created.task.id, {
    status: 'failed',
    failureStage: 'write-safety',
    deliveryError: 'write safety guard installer is unavailable',
  })
  assert.equal(messages.get('session-worker')?.length || 0, 0)
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  await restarted.ready
  const restartedRealInstaller = restarted.getWriteSafetyInstaller()
  restarted.setWriteSafetyInstaller(Object.assign(async () => { await restartedRealInstaller?.() }, {
    ensureAgent: writeSafetyInstaller.ensureAgent,
  }))
  t.after(() => restarted.dispose())
  let task
  for (let attempt = 0; attempt < 200; attempt += 1) {
    task = await restarted.getTask(created.task.id)
    if (task?.status === 'dispatched') break
    await new Promise(setImmediate)
  }
  assert.equal(task.status, 'dispatched')
  assert.ok(task.autoRecoveredAt)
  assert.equal(task.failureStage, undefined)
  assert.equal(task.deliveryError, undefined)
  assert.equal(messages.get('session-worker').length, 1)
})

test('completion resumes a cold requester and automatically returns the saved result', async t => {
  const { service, messages, live, resumes, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'cold requester result'), requesterExec)
  live.delete('session-requester')
  const result = await service.tools.finish({
    taskId,
    summary: 'cold requester received the result',
    changedFiles: ['src/review.js'],
    openIssues: [],
  }, targetExec)
  assert.equal(result.notificationStatus, 'sent')
  assert.deepEqual(resumes.at(-1), {
    resumeSessionId: 'session-requester',
    agentOptions: { provider: 'test-provider', model: 'model-session-requester' },
  })
  assert.equal(messages.get('session-requester').length, 1)
  assert.equal(messages.get('session-requester')[0].role, 'user')
  assert.equal(messages.get('session-requester')[0].source.kind, 'agent-message')
  assert.equal(messages.get('session-requester')[0].source.form, 'relay')
  assert.equal(messages.get('session-requester')[0].source.senderSessionId, 'session-worker')
  assert.match(messages.get('session-requester')[0].content[0].text, /cold requester received the result/)
  assert.match(messages.get('session-requester')[0].content[0].text, /src\/review\.js/)
  const [saved] = (await service.tools.status({ taskId }, requesterExec)).tasks
  assert.equal(saved.notificationStatus, 'sent')
})

test('pending completion notice automatically retries after two pre-delivery resume failures', { timeout: 3000 }, async t => {
  const { service, live, agents, messages, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'transient source resume'), requesterExec)
  live.delete('session-requester')
  const resume = agents.resume.bind(agents)
  const delivered = Promise.withResolvers()
  let attempts = 0
  agents.resume = async options => {
    if (options.resumeSessionId === 'session-requester' && ++attempts <= 2) throw new Error('temporary requester resume failure')
    const handle = await resume(options)
    const followup = handle.agent.followup.bind(handle.agent)
    handle.agent.followup = message => { followup(message); delivered.resolve() }
    return handle
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = await service.tools.finish({ taskId, summary: 'saved before automatic notification' }, targetExec)
  assert.equal(result.notificationStatus, 'pending')
  assert.equal(attempts, 2)
  assert.equal(messages.get('session-requester').length, 0)
  t.mock.timers.tick(5000)
  await delivered.promise
  assert.equal(attempts, 3)
  assert.equal(messages.get('session-requester').length, 1)
  await service.pump()
  assert.equal((await service.store.list()).find(row => row.id === taskId).notificationStatus, 'sent')
  t.mock.timers.tick(60000)
  await service.pump()
  assert.equal(messages.get('session-requester').length, 1)
})

test('disposing the service cancels safe pending completion retries', async t => {
  const { service, live, agents, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'disposed completion'), requesterExec)
  live.delete('session-requester')
  let attempts = 0
  agents.resume = async () => { attempts++; throw new Error('requester offline') }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await service.tools.finish({ taskId, summary: 'saved result' }, targetExec)
  const beforeDispose = attempts
  await service.dispose()
  t.mock.timers.tick(60000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(attempts, beforeDispose)
})

test('a requester resume that finishes after disposal is released without sending a notice', async t => {
  const { service, live, agents, messages, listeners, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'dispose while source resumes'), requesterExec)
  live.delete('session-requester')
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let released = 0
  let sends = 0
  agents.resume = async () => {
    entered.resolve()
    await release.promise
    return { agent: { id: 'session-requester', status: 'running', followup() { sends++ }, steer() { sends++ } }, async dispose() { released++ } }
  }
  const finishing = service.tools.finish({ taskId, summary: 'result survives disposal' }, targetExec)
  await entered.promise
  let disposeResolved = false
  const disposing = service.dispose().then(() => { disposeResolved = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(disposeResolved, false, 'dispose should drain the active notification resume')
  release.resolve()
  await disposing
  await finishing
  const saved = (await service.store.list()).find(row => row.id === taskId)
  assert.equal(sends, 0)
  assert.equal(released, 1)
  assert.equal(messages.get('session-requester').length, 0)
  assert.equal(listeners.get('agent/inbox/claimed').size, 0)
  assert.equal(saved.status, 'completed')
  assert.equal(saved.result.summary, 'result survives disposal')
  assert.equal(saved.notificationStatus, 'pending')
})

test('completion steers a busy requester into its next step and clears current delivery errors', async t => {
  const { service, live, messages, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'notify running source'), requesterExec)
  await service.store.update(taskId, { status: 'delivery-unknown', failureStage: 'delivery', deliveryError: 'historical uncertain delivery' })
  const before = (await service.store.list()).find(row => row.id === taskId).events
  const requester = live.get('session-requester')
  requester.status = 'running'
  const followup = requester.followup.bind(requester)
  let followups = 0
  let steers = 0
  requester.followup = () => { followups++ }
  requester.steer = message => { steers++; followup(message) }
  const result = await service.tools.finish({ taskId, summary: 'review complete' }, targetExec)
  assert.equal(result.notificationStatus, 'sent')
  assert.equal(steers, 1)
  assert.equal(followups, 0)
  assert.equal(messages.get('session-requester').length, 1)
  const saved = (await service.store.list()).find(row => row.id === taskId)
  assert.equal(saved.deliveryError, undefined)
  assert.equal(saved.failureStage, undefined)
  assert.deepEqual(saved.events.slice(0, before.length), before)
})

test('a synchronously claimed completion records consumption before the send returns', async t => {
  const { service, live, messages, emit, listeners, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'observe claimed notice'), requesterExec)
  const archiveEvents = []
  service.setArchiveLifecycleListener({
    async onTaskCompleted(sessionId, completedTaskId) {
      archiveEvents.push({ event: 'completed', sessionId, taskId: completedTaskId, status: (await service.getTask(completedTaskId))?.status })
    },
    async onTaskNotificationConsumed(sessionId, consumedTaskId) {
      const task = await service.getTask(consumedTaskId)
      archiveEvents.push({ event: 'consumed', sessionId, taskId: consumedTaskId, status: task?.status, notificationStatus: task?.notificationStatus })
    },
  })
  const requester = live.get('session-requester')
  requester.status = 'running'
  requester.steer = message => {
    messages.get('session-requester').push(message)
    emit('agent/inbox/claimed', { agent: requester, message, turn: 42 })
  }
  const receipt = await service.tools.finish({ taskId, summary: 'claimed at next step' }, targetExec)
  const saved = (await service.store.list()).find(row => row.id === taskId)
  assert.equal(receipt.notificationStatus, 'consumed')
  assert.equal(saved.notificationMessageId, messages.get('session-requester')[0].id)
  assert.equal(saved.notificationTarget, 'next-step')
  assert.equal(saved.notificationTurn, 42)
  assert.ok(saved.notificationConsumedAt)
  for (let attempt = 0; attempt < 100 && archiveEvents.length < 2; attempt++) await new Promise(resolve => setImmediate(resolve))
  emit('agent/inbox/claimed', { agent: requester, message: messages.get('session-requester')[0], turn: 42 })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(archiveEvents, [
    { event: 'completed', sessionId: 'session-worker', taskId, status: 'completed' },
    { event: 'consumed', sessionId: 'session-worker', taskId, status: 'completed', notificationStatus: 'consumed' },
  ])
  const visible = (await service.tools.status({ taskId }, requesterExec)).tasks[0]
  assert.equal(visible.notificationStatus, 'consumed')
  assert.equal(visible.notificationTarget, 'next-step')
  assert.equal(visible.notificationMessageId, saved.notificationMessageId)
  assert.equal(visible.notificationTurn, 42)
  await service.dispose()
  assert.equal(listeners.get('agent/inbox/claimed').size, 0)
})

test('a failed notification claim write retries before dropping the receipt', async t => {
  const { service, live, messages, emit, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'retry consumption persistence'), requesterExec)
  let consumedEvents = 0
  service.setArchiveLifecycleListener({
    onTaskNotificationConsumed() { consumedEvents += 1 },
  })
  const requester = live.get('session-requester')
  requester.status = 'running'
  requester.steer = message => {
    messages.get('session-requester').push(message)
    emit('agent/inbox/claimed', { agent: requester, message, turn: 44 })
  }
  const original = service.store.transition.bind(service.store)
  let failed = false
  let completedTransitions = 0
  service.store.transition = async (id, statuses, patch) => {
    if (!failed && Array.isArray(statuses) && statuses.includes('completed') && typeof patch === 'function') {
      completedTransitions += 1
      if (completedTransitions === 2) {
        failed = true
        throw new Error('simulated notification claim write failure')
      }
    }
    return original(id, statuses, patch)
  }
  try {
    await service.tools.finish({ taskId, summary: 'consumed retry' }, targetExec)
    let saved
    for (let i = 0; i < 100; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      saved = (await service.store.list()).find(row => row.id === taskId)
      if (saved?.notificationStatus === 'consumed') break
    }
    assert.equal(failed, true)
    assert.equal(saved.notificationStatus, 'consumed')
    assert.ok(saved.notificationConsumedAt)
    for (let i = 0; i < 50 && consumedEvents === 0; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.equal(consumedEvents, 1)
  } finally {
    service.store.transition = original
    await service.dispose()
  }
})

test('dispose flushes a claimed notification before dropping its receipt', async t => {
  const { service, live, messages, emit, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'flush claimed on dispose'), requesterExec)
  let consumedEvents = 0
  service.setArchiveLifecycleListener({
    onTaskNotificationConsumed() { consumedEvents += 1 },
  })
  const requester = live.get('session-requester')
  requester.status = 'running'
  requester.steer = message => {
    messages.get('session-requester').push(message)
    emit('agent/inbox/claimed', { agent: requester, message, turn: 45 })
  }
  const original = service.store.transition.bind(service.store)
  let failed = false
  let completedTransitions = 0
  service.store.transition = async (id, statuses, patch) => {
    if (!failed && Array.isArray(statuses) && statuses.includes('completed') && typeof patch === 'function') {
      completedTransitions += 1
      if (completedTransitions === 2) {
        failed = true
        throw new Error('simulated notification claim write failure')
      }
    }
    return original(id, statuses, patch)
  }
  await service.tools.finish({ taskId, summary: 'flush consumed on dispose' }, targetExec)
  for (let i = 0; i < 50 && !failed; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(failed, true)
  await service.dispose()
  const saved = (await service.store.list()).find(row => row.id === taskId)
  assert.equal(saved.notificationStatus, 'consumed')
  assert.ok(saved.notificationConsumedAt)
  assert.equal(consumedEvents, 1)
})

test('a claim arriving after dispose begins is still recorded before cleanup', async t => {
  const { service, live, messages, emit, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'late claim during dispose'), requesterExec)
  let consumedEvents = 0
  service.setArchiveLifecycleListener({
    onTaskNotificationConsumed() { consumedEvents += 1 },
  })
  const requester = live.get('session-requester')
  requester.status = 'running'
  let notice
  requester.steer = message => {
    notice = message
    messages.get('session-requester').push(message)
  }
  await service.tools.finish({ taskId, summary: 'late claim during dispose' }, targetExec)
  assert.ok(notice)
  const before = (await service.store.list()).find(row => row.id === taskId)
  assert.equal(before.notificationStatus, 'sent')
  const disposing = service.dispose()
  emit('agent/inbox/claimed', { agent: requester, message: notice, turn: 47 })
  await disposing
  const saved = (await service.store.list()).find(row => row.id === taskId)
  assert.equal(saved.notificationStatus, 'consumed')
  assert.equal(saved.notificationTurn, 47)
  assert.ok(saved.notificationConsumedAt)
  assert.equal(consumedEvents, 1)
})

test('a claim arriving while dispose is flushing is picked up by the next scan', async t => {
  const { service, live, messages, emit, repo, requesterExec, targetExec } = await setup(t)
  const first = await service.tools.delegate(delegateArgs(repo, 'flush first notice'), requesterExec)
  const second = await service.tools.delegate(delegateArgs(repo, 'flush second notice'), requesterExec)
  let consumedEvents = 0
  service.setArchiveLifecycleListener({
    onTaskNotificationConsumed() { consumedEvents += 1 },
  })
  const requester = live.get('session-requester')
  requester.status = 'running'
  const notices = []
  requester.steer = message => {
    notices.push(message)
    messages.get('session-requester').push(message)
  }
  await service.tools.finish({ taskId: first.taskId, summary: 'first done' }, targetExec)
  await service.tools.finish({ taskId: second.taskId, summary: 'second done' }, targetExec)
  assert.equal(notices.length, 2)
  const original = service.store.transition.bind(service.store)
  let injected = false
  service.store.transition = async (id, statuses, patch) => {
    if (!injected && id === first.taskId && Array.isArray(statuses) && statuses.includes('completed') && typeof patch === 'function') {
      injected = true
      emit('agent/inbox/claimed', { agent: requester, message: notices[1], turn: 49 })
    }
    return original(id, statuses, patch)
  }
  const disposing = service.dispose()
  emit('agent/inbox/claimed', { agent: requester, message: notices[0], turn: 48 })
  await disposing
  const tasks = await service.store.list()
  assert.equal(tasks.find(row => row.id === first.taskId).notificationStatus, 'consumed')
  assert.equal(tasks.find(row => row.id === second.taskId).notificationStatus, 'consumed')
  assert.equal(tasks.find(row => row.id === first.taskId).notificationTurn, 48)
  assert.equal(tasks.find(row => row.id === second.taskId).notificationTurn, 49)
  assert.equal(consumedEvents, 2)
})

test('archive lifecycle handler failures are logged without rolling back task state', async t => {
  const { service, live, emit, messages, repo, requesterExec, targetExec, warnings } = await setup(t)
  service.setArchiveLifecycleListener({
    onTaskCompleted() { throw new Error('archive completed failed') },
    onTaskCancelled() { throw new Error('archive cancelled failed') },
    onTaskNotificationConsumed() { throw new Error('archive consumed failed') },
  })
  const first = await service.tools.delegate(delegateArgs(repo, 'finish despite archive hook'), requesterExec)
  const second = await service.tools.delegate(delegateArgs(repo, 'cancel despite archive hook'), requesterExec)
  await service.tools.cancel({ taskId: second.taskId }, requesterExec)

  const requester = live.get('session-requester')
  requester.status = 'running'
  requester.steer = message => {
    messages.get('session-requester').push(message)
    emit('agent/inbox/claimed', { agent: requester, message, turn: 77 })
  }
  await service.tools.finish({ taskId: first.taskId, summary: 'finished' }, targetExec)
  for (let attempt = 0; attempt < 100 && !warnings.some(message => message.includes('onTaskNotificationConsumed')); attempt++) {
    await new Promise(resolve => setImmediate(resolve))
  }

  assert.equal((await service.getTask(first.taskId)).status, 'completed')
  assert.equal((await service.getTask(first.taskId)).notificationStatus, 'consumed')
  assert.equal((await service.getTask(second.taskId)).status, 'cancelled')
  assert.ok(warnings.some(message => message.includes('onTaskCompleted hook failed')))
  assert.ok(warnings.some(message => message.includes('onTaskCancelled hook failed')))
  assert.ok(warnings.some(message => message.includes('onTaskNotificationConsumed hook failed')))
})

test('completion follows up an idle requester without steering', async t => {
  const { service, live, messages, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'notify idle source'), requesterExec)
  live.get('session-requester').status = 'idle'
  live.get('session-requester').steer = () => { throw new Error('idle source must use followup') }
  await service.tools.finish({ taskId, summary: 'idle result' }, targetExec)
  assert.equal(messages.get('session-requester').length, 1)
})

test('two simultaneous finish calls commit once and wake once', async (t) => {
  const { service, messages, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'race'), requesterExec)
  const results = await Promise.allSettled(['A', 'B'].map(summary => service.tools.finish({ taskId, summary }, targetExec)))
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(messages.get('session-requester').length, 1)
  const [saved] = (await service.tools.status({ taskId }, requesterExec)).tasks
  assert.ok(messages.get('session-requester')[0].content[0].text.includes(saved.result.summary))
})

test('queue positions are counted by target across different repositories', async t => {
  const { service, repo, requesterExec, targetExec } = await setup(t)
  const other = path.join(path.dirname(repo), 'queue-other-repo')
  const third = path.join(path.dirname(repo), 'queue-third-repo')
  for (const directory of [other, third]) {
    await mkdir(directory)
    await mkdir(path.join(directory, '.git'))
  }

  const first = await service.tools.delegate(delegateArgs(repo, 'A'), requesterExec)
  const second = await service.tools.delegate(delegateArgs(other, 'B'), requesterExec)
  const thirdTask = await service.tools.delegate(delegateArgs(third, 'C'), requesterExec)
  assert.equal(second.status, 'queued')
  assert.equal(second.queuePosition, 2)
  assert.equal(thirdTask.status, 'queued')
  assert.equal(thirdTask.queuePosition, 3)
  assert.equal((await service.tools.status({ taskId: thirdTask.taskId }, requesterExec)).tasks[0].queuePosition, 3)

  await service.tools.finish({ taskId: first.taskId, summary: 'done' }, targetExec)
  const afterFirstFinishes = (await service.tools.status({ taskId: thirdTask.taskId }, requesterExec)).tasks[0]
  assert.equal(afterFirstFinishes.status, 'queued')
  assert.equal(afterFirstFinishes.queuePosition, 2)
})

test('one target cannot hold two active tasks in different folders', async (t) => {
  const { service, repo, requesterExec } = await setup(t)
  const archiveEvents = []
  service.setArchiveLifecycleListener({
    async onTaskCancelled(sessionId, taskId) {
      archiveEvents.push({ sessionId, taskId, status: (await service.getTask(taskId))?.status })
    },
  })
  const other = path.join(path.dirname(repo), 'other-repo')
  await mkdir(other)
  await mkdir(path.join(other, '.git'))
  await service.tools.delegate(delegateArgs(repo, 'A'), requesterExec)
  const next = await service.tools.delegate(delegateArgs(other, 'B'), requesterExec)
  assert.equal(next.status, 'queued')
  await service.tools.cancel({ taskId: next.taskId }, requesterExec)
  assert.equal((await service.tools.status({ taskId: next.taskId }, requesterExec)).tasks[0].status, 'cancelled')
  assert.deepEqual(archiveEvents, [{ sessionId: 'session-worker', taskId: next.taskId, status: 'cancelled' }])
})

test('tool output round trips through lossless JSON and hides unrelated tasks', async (t) => {
  const { tools, requesterExec, repo } = await setup(t)
  const { taskId } = await tools.get('collab_delegate').execute(delegateArgs(repo, 'A'), requesterExec)
  const status = tools.get('collab_status')
  const view = await status.execute({ taskId }, requesterExec)
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view)
  assert.deepEqual((await status.execute({ taskId }, { agent: { id: 'session-other' } })).tasks, [])
})

test('a delivery error after insertion is never reported as successful or retried automatically', async (t) => {
  const { service, live, repo, requesterExec } = await setup(t)
  let attempts = 0
  live.set('session-worker', {
    id: 'session-worker',
    ctx: { tools: { guard() { return () => {} } } },
    followup() { attempts++; throw new Error('uncertain delivery') },
  })
  const receipt = await service.tools.delegate(delegateArgs(repo, 'A'), requesterExec)
  assert.equal(receipt.status, 'delivery-unknown')
  assert.doesNotMatch(receipt.message, /已持久保存并提交/)
  await service.pump()
  assert.equal(attempts, 1)
})

test('a target detached from the host SessionStore fails permanently at delivery instead of looping', async (t) => {
  const { service, live, repo, requesterExec } = await setup(t)
  let attempts = 0
  live.set('session-worker', {
    id: 'session-worker',
    ctx: { tools: { guard() { return () => {} } } },
    followup() { attempts++; throw new Error('session "session-worker" cannot append outside a SessionStore') },
  })
  const receipt = await service.tools.delegate(delegateArgs(repo, 'A'), requesterExec)
  assert.equal(receipt.status, 'failed')
  const row = (await service.store.list()).find(x => x.id === receipt.taskId)
  assert.equal(row.status, 'failed')
  assert.equal(row.failureStage, 'target-unavailable')
  assert.equal(row.autoRecoverable, false)
  assert.match(row.deliveryError, /重新发起审查/)
  await service.pump()
  assert.equal(attempts, 1)
})

test('manual retry clears the unrecoverable marker', async (t) => {
  const { service, live, repo, requesterExec } = await setup(t)
  let attempts = 0
  live.set('session-worker', {
    id: 'session-worker',
    ctx: { tools: { guard() { return () => {} } } },
    followup() { attempts++; throw new Error('session "session-worker" cannot append outside a SessionStore') },
  })
  const receipt = await service.tools.delegate(delegateArgs(repo, 'A'), requesterExec)
  const before = (await service.store.list()).find(x => x.id === receipt.taskId)
  assert.equal(before.autoRecoverable, false)
  live.get('session-worker').followup = () => { attempts++ }
  await service.tools.recover({ taskId: receipt.taskId, action: 'retry', confirmedSafe: true }, requesterExec)
  const after = (await service.store.list()).find(x => x.id === receipt.taskId)
  assert.notEqual(after.autoRecoverable, false)
})

test('restart does not auto-requeue a read-only delivery-unknown task marked unrecoverable', async t => {
  const { service, repo, ctx, stateFile } = await setup(t, 1)
  await service.ready
  const created = await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'unrecoverable interrupted work', acceptance: 'do not loop',
    accessMode: 'read', writeScopes: [],
  })
  await service.store.update(created.task.id, { status: 'delivery-unknown', deliveryError: 'cannot append outside a SessionStore', autoRecoverable: false })
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  await restarted.ready
  t.after(() => restarted.dispose())
  for (let attempt = 0; attempt < 100; attempt += 1) await new Promise(setImmediate)
  const task = await restarted.getTask(created.task.id)
  assert.equal(task.status, 'delivery-unknown')
  assert.equal(task.autoRecoverable, false)
})

test('ambiguous completion notice is not replayed by subsequent pump runs', async (t) => {
  const { service, live, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'A'), requesterExec)
  let attempts = 0
  live.get('session-requester').followup = () => { attempts++; throw new Error('may have arrived') }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = await service.tools.finish({ taskId, summary: 'done' }, targetExec)
  t.mock.timers.tick(60000)
  await service.pump()
  assert.equal(attempts, 1)
  assert.equal(result.notificationStatus, 'unknown')
})

test('progress is saved for the assigned worker only and cannot change completed work', async (t) => {
  const { service, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'inspect'), requesterExec)
  await assert.rejects(() => service.tools.progress({ taskId, phase: 'review', summary: 'spoofed' }, requesterExec), /assigned collaborator/)
  await service.tools.progress({ taskId, phase: 'review', summary: '发现重复提交', changedFiles: ['src/a.js'], checks: ['node --test: passed'] }, targetExec)
  const row = (await service.store.list()).find(x => x.id === taskId)
  assert.equal(row.phase, 'review')
  assert.equal(row.events.at(-1).text, '发现重复提交')
  assert.deepEqual(row.events.at(-1).changedFiles, ['src/a.js'])
  await service.tools.finish({ taskId, summary: 'done' }, targetExec)
  await assert.rejects(() => service.tools.progress({ taskId, phase: 'modification', summary: 'late' }, targetExec), /active/)
})

test('async followup rejection retains the lock and reports uncertain delivery', async (t) => {
  const { service, repo, requesterExec, live } = await setup(t)
  live.set('session-worker', {
    id: 'session-worker',
    ctx: { tools: { guard() { return () => {} } } },
    async followup() { throw new Error('async receipt lost') },
  })
  const receipt = await service.tools.delegate(delegateArgs(repo, 'async'), requesterExec)
  assert.equal(receipt.status, 'delivery-unknown')
})

test('review metadata permits a non-Git workspace only through the verified review agent', async (t) => {
  const { service, repo, requesterExec } = await setup(t)
  const directory = path.join(path.dirname(repo), 'plain-review')
  await mkdir(directory)
  const review = { workspace: directory, workspaceReason: 'default', preset: 'dsh-stack', provider: 'test-provider', model: 'test-model', reasoningEffort: 'max' }
  let verified = 0
  let prompt
  service.setReviewAcquirer(async () => {
    verified++
    return { id: 'session-worker', ctx: { tools: { guard() { return () => {} } } }, followup(message) { prompt = message.content[0].text } }
  })
  const result = await service.tools.delegate({ ...delegateArgs(directory, 'review'), requestId: 'review-plain' }, requesterExec, review)
  assert.equal(result.status, 'dispatched')
  assert.equal(verified, 1)
  const row = (await service.store.list()).find(x => x.id === result.taskId)
  assert.equal(row.review.preset, 'dsh-stack')
  assert.equal(row.review.workspace, directory)
  assert.match(prompt, /working_directory/)
  assert.match(prompt, /已规划.*已授权.*委派/)
  assert.match(prompt, /不要询问.*TODO.*是否开始/)
  assert.match(prompt, /collab_progress.*blocked/)
  assert.match(prompt, /这是只读委派：只能检查并报告，不得修改文件/)
  assert.doesNotMatch(prompt, /本任务允许修改文件/)
  assert.ok(prompt.includes(directory))
})

test('write task prompt states the write scope and omits the read-only declaration', async (t) => {
  const { service, repo, requesterExec, messages } = await setup(t)
  const result = await service.tools.delegate({ ...delegateArgs(repo, 'edit scoped source'), accessMode: 'write', writeScopes: ['src'] }, requesterExec)
  assert.equal(result.status, 'dispatched')
  const prompt = messages.get('session-worker')[0].content[0].text
  assert.match(prompt, /本任务允许修改文件/)
  assert.match(prompt, /只能改任务或验收标准明确列出的路径/)
  assert.doesNotMatch(prompt, /只读委派|不得修改文件/)
})

test('spawn role metadata is persisted, visible in status, and its policy is injected in task prompt', async (t) => {
  const { service, repo, requesterExec, messages } = await setup(t)
  const result = await service.tools.delegate({ ...delegateArgs(repo, 'spawn develop role'), accessMode: 'write', writeScopes: ['src'] }, requesterExec, undefined, {
    metadata: { origin: 'spawn', collabRoleId: 'develop', roleLabel: '开发', titlePrefix: '同砚·开发：', agentPresetId: 'dsh-stack' },
  })
  assert.equal(result.status, 'dispatched')
  const task = await service.getTask(result.taskId)
  assert.equal(task.origin, 'spawn')
  assert.equal(task.collabRoleId, 'develop')
  assert.equal(task.roleLabel, '开发')
  assert.equal(task.titlePrefix, '同砚·开发：')
  assert.equal(task.agentPresetId, 'dsh-stack')
  const status = await service.tools.status({}, requesterExec)
  assert.equal(status.tasks.find(row => row.id === result.taskId).collabRoleId, 'develop')
  assert.equal(status.tasks.find(row => row.id === result.taskId).agentPresetId, 'dsh-stack')
  const prompt = messages.get('session-worker')[0].content[0].text
  assert.match(prompt, /协作角色：开发（develop）/)
  assert.match(prompt, /角色政策：当前任务可写：只在授权范围修改代码/)
  assert.match(prompt, /访问模式：范围内可写/)
})

test('startup recovery refuses archived spawn write targets', async t => {
  const { service, ctx, stateFile, repo, archivedSessionIds } = await setup(t)
  const created = await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'archived spawn write needs no automatic restore', acceptance: 'do not restore write target',
    origin: 'spawn', collabRoleId: 'develop', accessMode: 'write', writeScopes: ['src'],
  })
  await service.store.update(created.task.id, { status: 'delivery-unknown', deliveryError: 'interrupted' })
  archivedSessionIds.push('session-worker')
  await service.dispose()
  const restarted = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 1 } })
  t.after(() => restarted.dispose())
  await restarted.ready
  const task = await restarted.getTask(created.task.id)
  assert.equal(task.status, 'delivery-unknown')
  assert.notEqual(task.autoRecoverable, true)
})

test('spawn metadata persists custom role policy and modelRoute snapshot without granting delegate model input', async (t) => {
  const { service, repo, requesterExec, messages } = await setup(t)
  const result = await service.tools.delegate(delegateArgs(repo, 'custom role task'), requesterExec, undefined, {
    metadata: {
      origin: 'spawn', collabRoleId: 'custom.architect', roleLabel: '架构', titlePrefix: '同砚·架构：',
      rolePolicy: '当前任务只读：只检查并报告。\n角色补充说明：只读并引用证据', modelRoute: { provider: 'openminds-me', model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' },
    },
  })
  const task = await service.getTask(result.taskId)
  assert.equal(task.collabRoleId, 'custom.architect')
  assert.equal(task.roleLabel, '架构')
  assert.match(task.rolePolicy, /角色补充说明/)
  assert.deepEqual(task.modelRoute, { provider: 'openminds-me', model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' })
  const prompt = messages.get('session-worker')[0].content[0].text
  assert.match(prompt, /协作角色：架构（custom.architect）/)
  assert.match(prompt, /角色补充说明：只读并引用证据/)
  assert.doesNotMatch(prompt, /openminds-me|gpt-6\.3-astra/)
  const status = await service.tools.status({}, requesterExec)
  assert.deepEqual(status.tasks.find(row => row.id === result.taskId).modelRoute, task.modelRoute)
})

test('delegate roleTag is persisted as display provenance without changing permissions or prompt', async (t) => {
  const { service, repo, requesterExec, messages } = await setup(t)
  const args = { ...delegateArgs(repo, 'tagged delegated work', 'role-tag-key'), accessMode: 'write', writeScopes: ['src'], roleTag: 'jingwei:architect' }
  const result = await service.tools.delegate(args, requesterExec)
  const task = await service.getTask(result.taskId)
  assert.equal(task.roleTag, 'jingwei:architect')
  assert.equal(task.accessMode, 'write')
  assert.deepEqual(task.writeScopes, ['src'])
  assert.equal(task.origin, undefined)
  const prompt = messages.get('session-worker')[0].content[0].text
  assert.doesNotMatch(prompt, /jingwei:architect/)
  const status = await service.tools.status({}, requesterExec)
  assert.equal(status.tasks.find(row => row.id === result.taskId).roleTag, 'jingwei:architect')
  const duplicate = await service.tools.delegate(args, requesterExec)
  assert.equal(duplicate.duplicateRequest, true)
  await assert.rejects(service.tools.delegate({ ...args, roleTag: 'jingwei:reviewer' }, requesterExec), /requestId|already used/)
  await assert.rejects(service.tools.delegate({ ...delegateArgs(repo, 'bad tag'), roleTag: 'bad tag' }, requesterExec), /roleTag/)
})

test('late result from the assigned reviewer is kept as an annotation on a cancelled task', async (t) => {
  const { service, repo, requesterExec, targetExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'review'), requesterExec)
  await service.store.update(taskId, { status: 'cancelled' })
  const receipt = await service.tools.finish({ taskId, summary: 'APPROVE: no blocking issues', openIssues: [] }, targetExec)
  assert.equal(receipt.status, 'cancelled')
  assert.equal(receipt.recordedAs, 'late-result')
  const row = (await service.store.list()).find(x => x.id === taskId)
  assert.equal(row.status, 'cancelled')
  assert.equal(row.result.lateResult, true)
  assert.equal(row.result.summary, 'APPROVE: no blocking issues')
  assert.ok(row.events.some(e => e.title === '结束后回传的结论'))
})

test('a different session cannot submit a late result', async (t) => {
  const { service, repo, requesterExec, ctx } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'review'), requesterExec)
  await service.store.update(taskId, { status: 'cancelled' })
  await assert.rejects(
    () => service.tools.finish({ taskId, summary: 'spoof' }, { agent: { id: 'session-other' } }),
    /only the assigned collaborator session/,
  )
})

test('individually valid task and acceptance survive the combined delivery prompt', async (t) => {
  const { service, repo, requesterExec, messages } = await setup(t)
  const result = await service.tools.delegate({ ...delegateArgs(repo, 'x'.repeat(24000)), acceptance: 'y'.repeat(24000) }, requesterExec)
  assert.equal(result.status, 'dispatched')
  assert.ok(messages.get('session-worker')[0].content[0].text.length > 48000)
})

async function backfillTimerHarness(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-session-collab-timer-race-'))
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const pending = new Map()
  let sequence = 0
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 45_000 && delay !== 20_000) return originalSetTimeout(callback, delay, ...args)
    const handle = {
      id: ++sequence, callback, delay, args, unrefCalled: false,
      unref() { this.unrefCalled = true },
    }
    pending.set(handle.id, handle)
    return handle
  }
  globalThis.clearTimeout = handle => {
    if (handle && typeof handle === 'object' && pending.delete(handle.id)) return
    return originalClearTimeout(handle)
  }
  t.after(async () => {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    await rm(root, { recursive: true, force: true })
  })
  const cleanups = []
  const routes = new Map()
  const query = { async readSession(id) { return { session: { id }, events: [] } } }
  const ctx = {
    connection: { fetch: { register(route) { routes.set(route.path, route); return async () => routes.delete(route.path) } } },
    tools: { register() {} },
    get(key) { return key === 'sessionQuery' ? query : undefined },
    inject(keys, callback) { if (keys.includes('sessionQuery')) callback({ sessionQuery: query }) },
    effect(register) {
      const cleanup = register()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    logger: { warn() {}, error() {} },
    on() { return () => {} },
    provide() {},
  }
  return { ctx, pending, cleanups, stateFile: path.join(root, 'tasks.json') }
}

test('dispose during startup prevents the delayed title backfill timer from being scheduled', async t => {
  const h = await backfillTimerHarness(t)
  const service = apply(h.ctx, { stateFile: h.stateFile, reviewSettings: { maxConcurrent: 1 } })
  await service.dispose()
  assert.equal(h.pending.size, 0, 'dispose during startup must not leave a backfill timer scheduled')
})

test('effect cleanup before startup completes does not revive the archive sweep or delayed timers', async t => {
  const h = await backfillTimerHarness(t)
  const service = apply(h.ctx, { stateFile: h.stateFile, reviewSettings: { maxConcurrent: 1 } })
  await Promise.all([...h.cleanups].reverse().map(cleanup => cleanup()))
  await service.ready.catch(() => {})
  assert.equal(h.pending.size, 0, 'cleanup before ready must not leave deferred reconcile or backfill timers')
})

test('effect cleanup during write-safety guard installation disposes the late guard and keeps the archiver stopped', async t => {
  const h = await backfillTimerHarness(t)
  const cleanups = []
  const installations = globalThis[Symbol.for('dsh-session-collab.write-safety.installations')]
  const originalGet = h.ctx.get
  h.ctx.get = key => {
    if (key === 'agents') {
      return {
        list() {
          if (cleanups.length === 0) {
            for (const cleanup of [...h.cleanups].reverse()) cleanups.push(Promise.resolve(cleanup()))
          }
          return []
        },
      }
    }
    return originalGet(key)
  }
  const service = apply(h.ctx, { stateFile: h.stateFile, reviewSettings: { maxConcurrent: 1 } })
  await service.ready.catch(() => {})
  await Promise.allSettled(cleanups)
  assert.equal(cleanups.length, 2, 'effect cleanup ran while the write-safety guard was installing')
  assert.equal(installations?.get(h.ctx), undefined, 'late write-safety guard must be disposed')
  assert.equal(h.pending.size, 0, 'cleanup during guard installation must not start the archiver')
})

test('plugin effect cleanup clears the delayed title backfill timer', async t => {
  const h = await backfillTimerHarness(t)
  const service = apply(h.ctx, { stateFile: h.stateFile, reviewSettings: { maxConcurrent: 1 } })
  await service.ready
  assert.equal(h.pending.size, 2, 'startup schedules deferred reconcile and title backfill timers')
  assert.deepEqual([...h.pending.values()].map(timer => timer.delay).sort((a, b) => a - b), [20_000, 45_000])
  for (const timer of h.pending.values()) assert.equal(timer.unrefCalled, true, 'delayed timers must not keep the host alive')
  for (const cleanup of h.cleanups) await cleanup()
  assert.equal(h.pending.size, 0, 'plugin cleanup must clear deferred reconcile and title backfill timers')
})

test('an early completion during delivery cannot be overwritten by the delivery acknowledgment', async (t) => {
  const { service, repo, requesterExec, targetExec, live } = await setup(t)
  live.set('session-worker', {
    id: 'session-worker',
    ctx: { tools: { guard() { return () => {} } } },
    async followup(message) {
      const taskId = message.content[0].text.match(/collab-[a-f0-9-]+/)[0]
      const completed = service.tools.finish({ taskId, summary: 'fast completion' }, targetExec)
      for (let i = 0; i < 100; i++) {
        if ((await service.store.list()).find(row => row.id === taskId)?.status === 'completed') break
        await new Promise(resolve => setImmediate(resolve))
      }
      void completed
    },
  })
  const receipt=await service.tools.delegate(delegateArgs(repo,'fast'),requesterExec)
  await new Promise(resolve=>setImmediate(resolve))
  const task=(await service.store.list()).find(row=>row.id===receipt.taskId)
  assert.equal(task.status,'completed')
})

test('a terminal failed task notifies its requester once with failure details', async t => {
  const { service, messages, repo, requesterExec } = await setup(t)
  const { taskId } = await service.tools.delegate(delegateArgs(repo, 'terminal failure notice'), requesterExec)
  await service.store.update(taskId, {
    status: 'failed',
    failureStage: 'model-route',
    deliveryError: '自动恢复已超过 5 分钟总时限，停止重试并失败任务。',
    notificationStatus: 'pending',
  })
  await service.notifyTask(taskId)
  assert.equal(messages.get('session-requester').length, 1)
  const notice = messages.get('session-requester')[0].content[0].text
  assert.match(notice, /DSH 协作任务失败/)
  assert.doesNotMatch(notice, /DSH 协作任务完成/)
  assert.match(notice, /model-route/)
  assert.match(notice, /5 分钟总时限/)
  const saved = await service.getTask(taskId)
  assert.equal(saved.status, 'failed')
  assert.equal(saved.notificationStatus, 'sent')
  await service.notifyTask(taskId)
  assert.equal(messages.get('session-requester').length, 1)
})

test('delegate dispatch snapshots read-only reference roots and configured fallback routes', async t => {
  const { service, repo, requesterExec, live, messages } = await setup(t)
  live.set('session-worker', {
    id: 'session-worker',
    status: 'idle',
    ctx: { tools: { guard() { return () => {} } } },
    model: { current() { return { provider: 'test-provider', model: 'model-session-worker', reasoningEffort: 'xhigh' } } },
    followup(message) {
      if (!messages.has('session-worker')) messages.set('session-worker', [])
      messages.get('session-worker').push(message)
    },
  })
  const roots = [path.resolve('.write-safety-reference-fixture')]
  await service.setReadOnlyRootsProvider(async () => roots)
  const refresh = [{ provider: 'jarvisai', model: 'gpt-6.1-sol', reasoningEffort: 'max' }]
  let seenRoute
  service.setReviewRouteRefresher(async primary => {
    seenRoute = primary
    return {
      fallbackProvider: refresh[0].provider,
      fallbackModel: refresh[0].model,
      fallbackReasoningEffort: refresh[0].reasoningEffort,
      fallbackRoutes: refresh,
    }
  })
  const result = await service.tools.delegate(delegateArgs(repo, 'delegate routed recovery'), requesterExec)
  const row = (await service.store.list()).find(task => task.id === result.taskId)
  assert.deepEqual(row.readOnlyReferenceRoots, roots)
  assert.deepEqual(seenRoute, { provider: 'test-provider', model: 'model-session-worker', reasoningEffort: 'xhigh' })
  assert.deepEqual(row.review.fallbackRoutes, refresh)
  assert.equal(row.review.provider, undefined, 'delegate route fallback must not turn the task into a legacy review')
})

test('sessionApi exposes actual delegateRoleTag and roleSessions.displayMetadata capabilities', async (t) => {
  const { service } = await setup(t)
  const described = describeSessionApi()
  assert.deepEqual(service.sessionApi.delegateRoleTag, described.delegateRoleTag)
  assert.equal(service.sessionApi.delegateRoleTag.version, 1)
  assert.equal(service.sessionApi.delegateRoleTag.optional, true)
  assert.equal(service.sessionApi.delegateRoleTag.field, 'roleTag')
  assert.deepEqual(service.sessionApi.roleSessions.displayMetadata, described.roleSessions.displayMetadata)
  assert.equal(service.sessionApi.roleSessions.displayMetadata.version, 1)
  assert.equal(service.sessionApi.roleSessions.displayMetadata.optional, true)
  assert.deepEqual(service.sessionApi.roleSessions.displayMetadata.fields, ['roleLabel', 'titlePrefix'])
})

async function waitForTaskStatus(service, taskId, status) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const task = await service.getTask(taskId)
    if (task?.status === status) return task
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return service.getTask(taskId)
}

test('B1 chat-only claimed turn never auto-completes or closes a dispatched task', async t => {
  const { service, repo, requesterExec, emit, messages } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'task waiting on its own turn'), requesterExec)
  assert.ok(messages.get('session-worker')[0])
  const session = { header: { id: 'session-worker' } }
  emit('agent/inbox/claimed', {
    agent: { id: 'session-worker' },
    message: { id: 'chat-only-1', source: { kind: 'agent-message', form: 'relay' } },
    turn: 1,
  })
  emit('session/event', session, { type: 'user/message', data: { message: { id: 'chat-only-1' } } })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'peer reply' }] } },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 30))
  const task = await service.getTask(receipt.taskId)
  assert.equal(task.status, 'dispatched', 'chat-only turn must not auto-capture or mark delivery unknown')
})

test('1.13.0 explicit progress and finish succeed after a model switch creates a chat-only turn', async t => {
  const { service, repo, requesterExec, emit, messages } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'task owns another turn'), requesterExec)
  assert.ok(messages.get('session-worker')[0])
  const session = { header: { id: 'session-worker' } }
  // 手动切模型/路由后的「继续」产生 chat-only 新轮次（无 task turn 归属）。
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: { id: 'chat-turn-1' }, turn: 1 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: 'chat-turn-1' } } })
  const progressed = await service.tools.progress({ taskId: receipt.taskId, phase: 'check', summary: 'after manual model switch' }, { agent: { id: 'session-worker' } })
  assert.equal(progressed.recorded, true)
  const finished = await service.tools.finish({ taskId: receipt.taskId, summary: 'finished after manual model switch' }, { agent: { id: 'session-worker' } })
  assert.equal(finished.status, 'completed')
  assert.equal((await service.getTask(receipt.taskId)).result.summary, 'finished after manual model switch')
  const task = await service.getTask(receipt.taskId)
  assert.equal(task.status, 'completed')
  assert.ok(task.events.some(event => event.type === 'check' && event.text === 'after manual model switch'))
  await assert.rejects(() => service.tools.finish({ taskId: receipt.taskId, summary: 'completed already' }, { agent: { id: 'session-worker' } }))
})

test('B1 task turn ownership is per claimed message, not a stale user/message pointer', async t => {
  const { service, repo, requesterExec, emit, messages } = await setup(t, 8)
  service.setMaxConcurrent(8)
  const receiptA = await service.tools.delegate({ ...delegateArgs(repo, 'task A', 'req-a'), targetSessionId: 'session-worker-a' }, requesterExec)
  const receiptB = await service.tools.delegate(delegateArgs(repo, 'task B', 'req-b'), requesterExec)
  const deliveredA = messages.get('session-worker-a')[0]
  const sessionA = { header: { id: 'session-worker-a' } }
  const sessionB = { header: { id: 'session-worker' } }
  emit('agent/inbox/claimed', { agent: { id: 'session-worker-a' }, message: deliveredA, turn: 1 })
  emit('session/event', sessionA, { type: 'user/message', data: { message: { id: deliveredA.id } } })
  await assert.rejects(() => service.tools.finish({ taskId: receiptB.taskId, summary: 'wrong task' }, { agent: { id: 'session-worker-a' } }),
    error => /only the assigned collaborator session/.test(error?.message || ''))
  emit('session/event', sessionA, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'A final' }] } },
  })
  emit('session/event', sessionA, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const taskA = await waitForTaskStatus(service, receiptA.taskId, 'completed')
  assert.equal(taskA.result.summary, 'A final')
  const dispatchedB = await waitForTaskStatus(service, receiptB.taskId, 'dispatched')
  assert.equal(dispatchedB.status, 'dispatched')
  const deliveredB = messages.get('session-worker')[0]
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: deliveredB, turn: 2 })
  emit('session/event', sessionB, { type: 'user/message', data: { message: { id: deliveredB.id } } })
  await service.tools.finish({ taskId: receiptB.taskId, summary: 'B finished' }, { agent: { id: 'session-worker' } })
  assert.equal((await service.getTask(receiptB.taskId)).status, 'completed')
})

test('B1 finish and progress require a claimed turn for the assigned task', async t => {
  const { service, repo, requesterExec, emit, messages } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'task needs claimed turn'), requesterExec)
  const delivered = messages.get('session-worker')[0]
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: delivered, turn: 1 })
  emit('session/event', { header: { id: 'session-worker' } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await service.getTask(receipt.taskId)).status, 'completed', 'auto-capture completes the task on its own turn')
})

test('B1 task turn with an inserted chat message still auto-completes the task', async t => {
  const { service, repo, requesterExec, emit, messages } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'task and chat in one turn'), requesterExec)
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: delivered, turn: 1 })
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: { id: 'chat-inserted-1' }, turn: 1 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: 'chat-inserted-1' } } })
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'TASK WITH CHAT FINAL' }] } },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const task = await waitForTaskStatus(service, receipt.taskId, 'completed')
  assert.equal(task.result.summary, 'TASK WITH CHAT FINAL')
})

test('B1 notification owner turn does not execute task turn logic', async t => {
  const { service, repo, requesterExec, emit, messages } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'task waits'), requesterExec)
  const session = { header: { id: 'session-worker' } }
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: { id: 'notice-turn-1' }, turn: 1 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: 'notice-turn-1' } } })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await service.getTask(receipt.taskId)).status, 'dispatched')
  assert.ok(messages.get('session-worker').length >= 1)
})

test('B1 peer chat tools are registered without a model-facing delete tool', async t => {
  const { tools } = await setup(t)
  for (const name of ['peer_chat_send', 'peer_chat_read', 'peer_chat_threads']) {
    assert.ok(tools.has(name), `${name} tool must be registered`)
  }
  assert.equal(tools.has('peer_chat_thread_delete'), false, 'thread deletion stays behind the UI-confirmed RPC only')
})

test('B1 chat-only turn must not auto-complete even when an old delivered message was observed', async t => {
  const { service, repo, requesterExec, emit, messages } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'task waits for its own turn'), requesterExec)
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: { id: 'chat-only-2' }, turn: 2 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: 'chat-only-2' } } })
  emit('session/event', session, {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'peer reply only' }] } },
  })
  emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await service.getTask(receipt.taskId)).status, 'dispatched')
})

test('B1 unturned user/message never fabricates or overrides the claimed turn owner', async t => {
  const { service, repo, requesterExec, emit, messages } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'claimed turn owns finish'), requesterExec)
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  // stale user/message 指针与 chat-only claimed turn 都不能自动完成已派发任务。
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: { id: 'human-chat-1' }, turn: 2 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('session/event', session, { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'chat only' }] } } })
  emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await service.getTask(receipt.taskId)).status, 'dispatched')

  // 显式 finish 由 assigned target 执行仍成功；acknowledged delivery-unknown 的显式 finish 按既约被拒。
  const finished = await service.tools.finish({ taskId: receipt.taskId, summary: 'claimed turn 3 finished' }, { agent: { id: 'session-worker' } })
  assert.equal(finished.status, 'completed')
  await assert.rejects(() => service.tools.finish({ taskId: receipt.taskId, summary: 'already completed' }, { agent: { id: 'session-worker' } }))

  // cancelled 的 late-result 分支仍保留（不伪造完成）。
  const cancelled = await service.store.create({ requesterId: 'session-requester', targetSessionId: 'session-cancel-worker', repoPath: repo, task: 'cancelled late', acceptance: 'x', requestId: 'cancel-late-130' })
  await service.store.transition(cancelled.task.id, ['queued'], { status: 'cancelled' })
  const late = await service.tools.finish({ taskId: cancelled.task.id, summary: 'late conclusion' }, { agent: { id: 'session-cancel-worker' } })
  assert.equal(late.status, 'cancelled')
  assert.equal(late.recordedAs, 'late-result')
  assert.equal((await service.getTask(cancelled.task.id)).result.summary, 'late conclusion')
})


test('peer_chat tools and RPC share the role session exclusion wired in index.js', async t => {
  const f = await setup(t)
  const ROLE = 'session-role-worker'
  const followups = []
  f.query.readSession = async id => ({ session: { id, cwd: f.repo }, events: [] })
  f.live.set(ROLE, { id: ROLE, followup(message) { followups.push({ id: ROLE, message }) } })
  f.live.set('session-worker', { id: 'session-worker', followup(message) { followups.push({ id: 'session-worker', message }) } })
  f.service.roleSessions.list = async () => [{ roleId: 'jingwei-worker', sessionId: ROLE }]
  const requester = { agent: { id: 'session-requester' } }
  const sendTool = f.tools.get('peer_chat_send')
  await assert.rejects(() => sendTool.execute({ to: ROLE, text: 'to role' }, requester), error => error?.code === 'CHAT_ROLE_SESSION_FORBIDDEN')
  await assert.rejects(() => sendTool.execute({ to: ROLE, text: 'to role', newThread: true }, requester), error => error?.code === 'CHAT_ROLE_SESSION_FORBIDDEN')
  await assert.rejects(() => f.tools.get('peer_chat_read').execute({ threadId: 'thread-any' }, { agent: { id: ROLE } }), error => error?.code === 'CHAT_ROLE_SESSION_FORBIDDEN')
  await assert.rejects(() => f.tools.get('peer_chat_threads').execute({}, { agent: { id: ROLE } }), error => error?.code === 'CHAT_ROLE_SESSION_FORBIDDEN')
  assert.equal(followups.length, 0)
  const rpc = async (name, payload) => {
    const route = f.routes.get(`/api/session-collab/${name}`)
    assert.ok(route, `missing route ${name}`)
    const response = await route.fetch(new Request(`http://127.0.0.1/api/session-collab/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: `role-${name}`, method: `session-collab/${name}`, payload }),
    }))
    assert.equal(response.status, 200)
    return (await response.json()).result
  }
  const deniedTarget = await rpc('peer_chat_send', { sessionId: 'session-requester', to: ROLE, text: 'via rpc' })
  assert.equal(deniedTarget.ok, false)
  assert.equal(deniedTarget.error.code, 'CHAT_ROLE_SESSION_FORBIDDEN')
  const deniedActor = await rpc('peer_chat_read', { sessionId: ROLE, threadId: 'thread-any' })
  assert.equal(deniedActor.ok, false)
  assert.equal(deniedActor.error.code, 'CHAT_ROLE_SESSION_FORBIDDEN')
  assert.equal(followups.length, 0)
  // Normal primary-session peer chat keeps working through the same tool.
  const ok = await sendTool.execute({ to: 'session-worker', text: 'normal chat' }, requester)
  assert.equal(ok.ok, true)
  assert.equal(followups.length, 1)
  assert.equal(followups[0].id, 'session-worker')
})

async function seedArchiveTask(service, repo, overrides = {}) {
  const { id, status = 'completed', notificationStatus = 'consumed', ...rest } = overrides
  const created = (await service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo,
    task: 'archive cleanup sample', acceptance: 'ok', requestId: `archive-${id || Math.random()}`,
    ...(id ? { id } : {}), ...rest,
  })).task
  await service.store.update(created.id, { status, notificationStatus })
  return (await service.store.list()).find(row => row.id === created.id)
}

test('archive cleanup preview and execution honor scope, protection snapshot and exact expectedCount', async t => {
  const { service, repo, stateFile } = await setup(t)
  await new Promise(resolve => setTimeout(resolve, 20))
  const root = path.dirname(stateFile)
  service.roleSessions = {
    list: async () => [{ roleId: 'develop', sessionId: 'session-role-current', retiredSessions: [{ sessionId: 'session-role-retired' }] }],
  }
  const pinKey = JSON.stringify(['session-requester', 'session-pinned'])
  await service.reviews.updateSettings({ pinnedCollaborations: [pinKey] })
  await seedArchiveTask(service, repo, { id: 'collab-arch-ok-a' })
  await seedArchiveTask(service, repo, { id: 'collab-arch-ok-b', status: 'failed' })
  await seedArchiveTask(service, repo, { id: 'collab-arch-active', status: 'queued', notificationStatus: 'none' })
  await seedArchiveTask(service, repo, { id: 'collab-arch-pinned', targetSessionId: 'session-pinned' })
  await seedArchiveTask(service, repo, { id: 'collab-arch-jingwei', roleTag: 'jingwei:architect' })
  await seedArchiveTask(service, repo, { id: 'collab-arch-role-current', targetSessionId: 'session-role-current' })
  await seedArchiveTask(service, repo, { id: 'collab-arch-role-retired', targetSessionId: 'session-role-retired' })
  await seedArchiveTask(service, repo, { id: 'collab-arch-unknown', status: 'delivery-unknown' })
  const eventsBefore = await service.replayTaskEvents({ limit: 500 })
  assert.equal(eventsBefore.deletedTaskIds, undefined)

  const preview = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.deepEqual([...preview.candidateIds].sort(), ['collab-arch-ok-a', 'collab-arch-ok-b'])
  assert.equal(preview.candidateCount, 2)
  assert.equal(preview.expectedCount, 2)
  assert.equal(typeof preview.previewToken, 'string')
  assert.ok(preview.previewToken.length > 0)
  assert.deepEqual(preview.candidates.map(row => row.id).sort(), ['collab-arch-ok-a', 'collab-arch-ok-b'])
  assert.ok(preview.candidates.every(row => typeof row.expectedUpdatedAt === 'string' && typeof row.expectedStatus === 'string' && typeof row.expectedNotificationStatus === 'string'))
  assert.ok(Array.isArray(preview.protection.pins) && Array.isArray(preview.protection.roleSessionIds))
  assert.equal(preview.previewIds.length, 2)
  assert.equal(preview.protectedCount, 4)
  assert.equal(preview.skipped.pinned, 1)
  assert.equal(preview.skipped.jingwei, 1)
  assert.equal(preview.skipped['role-session'], 2)
  assert.equal(preview.skipped.active, 1)
  assert.equal(preview.skipped['delivery-unknown'], 1)
  assert.deepEqual(preview.statusDistribution, { completed: 1, failed: 1 })
  assert.equal(preview.retainedActiveCount, 2)
  assert.equal((await service.listTrash()).total, 0)

  const onlyFailed = await service.previewArchiveCleanup({ scope: { kind: 'statuses', statuses: ['failed'] } })
  assert.deepEqual(onlyFailed.candidateIds, ['collab-arch-ok-b'])
  const older = await service.previewArchiveCleanup({ scope: { kind: 'older-than', days: 30 } })
  assert.equal(older.candidateCount, 0)
  assert.equal(older.skipped['too-recent'], 2)
  await assert.rejects(() => service.previewArchiveCleanup({ scope: { kind: 'nope' } }), error => error.rpcCode === 'invalid-input')

  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 3, previewToken: preview.previewToken }), error => error.rpcCode === 'conflict')
  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 2 }), error => error.rpcCode === 'conflict')
  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 0 }), error => error.rpcCode === 'conflict')
  assert.equal((await service.store.list()).length, 8)
  assert.equal((await service.replayTaskEvents({ limit: 500 })).deletedTaskIds, undefined)

  const fresh = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  const receipt = await service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 2, previewToken: fresh.previewToken })
  assert.equal(receipt.removed, 2)
  assert.equal(receipt.retained, 6)
  assert.deepEqual([...receipt.removedTaskIds].sort(), ['collab-arch-ok-a', 'collab-arch-ok-b'])
  assert.match(receipt.batchId, /^cleanup-/)
  const backup = await readFile(receipt.backupPath, 'utf8')
  assert.equal(backup.trim().split('\n').length, 2)
  assert.equal(backup.includes('archive cleanup sample'), false)
  assert.equal(backup.includes('SECRET'), false)
  const remaining = (await service.store.list()).map(row => row.id).sort()
  assert.deepEqual(remaining, [
    'collab-arch-active', 'collab-arch-jingwei', 'collab-arch-pinned', 'collab-arch-role-current', 'collab-arch-role-retired', 'collab-arch-unknown',
  ])
  const eventsAfter = await service.replayTaskEvents({ limit: 500 })
  assert.deepEqual(eventsAfter.events, eventsBefore.events)
  assert.equal(eventsAfter.latestSeq, eventsBefore.latestSeq)
  assert.deepEqual([...eventsAfter.deletedTaskIds].sort(), ['collab-arch-ok-a', 'collab-arch-ok-b'])
  // 同一预览凭据是一次性的：重复确认 → conflict，不会二次清理。
  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 2, previewToken: fresh.previewToken }), error => error.rpcCode === 'conflict')

  // 恢复：只放回完整快照，返回 restoredTaskIds，不重放事件、不消耗 seq。
  const restored = await service.restoreArchiveTasks({ batchId: receipt.batchId })
  assert.equal(restored.restored, 2)
  assert.deepEqual([...restored.restoredTaskIds].sort(), ['collab-arch-ok-a', 'collab-arch-ok-b'])
  assert.match(restored.deletedTaskIdsNote, /deletedTaskIds/)
  const eventsRestored = await service.replayTaskEvents({ limit: 500 })
  assert.equal(eventsRestored.deletedTaskIds, undefined)
  assert.equal(eventsRestored.latestSeq, eventsBefore.latestSeq)
  assert.deepEqual(eventsRestored.events, eventsBefore.events)
  assert.equal((await service.store.list()).length, 8)
  const again = await service.restoreArchiveTasks({ batchId: receipt.batchId })
  assert.equal(again.restored, 0)
  assert.equal(again.skipped[0].reason, 'not-found')
  assert.equal((await service.store.list()).length, 8)

  // 回收站列表只给脱敏字段。
  const trash = await service.listTrash()
  assert.equal(trash.total, 0)
  assert.equal(JSON.stringify(trash).includes('archive cleanup sample'), false)
  assert.equal(root.length > 0, true)
})

test('archive cleanup rechecks candidates at execution: same-count replacement, updatedAt drift, new candidates and protection changes all abort with conflict', async t => {
  const { service, repo } = await setup(t)
  await new Promise(resolve => setTimeout(resolve, 20))
  const a = await seedArchiveTask(service, repo, { id: 'collab-race-a' })
  const b = await seedArchiveTask(service, repo, { id: 'collab-race-b', targetSessionId: 'session-worker-b' })

  // 1) 同数量替换：预览 [a,b] 后 a 变 sending、新增 c，当前候选 [b,c] 仍为 2 条；
  // 旧 token 必须拒绝，且 a/b/c 都不删（绝不清理从未在预览中的 c）。
  const preview = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.equal(preview.candidateCount, 2)
  await service.store.update(a.id, { notificationStatus: 'sending' })
  const c = await seedArchiveTask(service, repo, { id: 'collab-race-c', targetSessionId: 'session-worker-c' })
  const replaced = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.deepEqual([...replaced.candidateIds].sort(), [b.id, c.id], 'sanity: current candidates are a same-count replacement')
  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 2, previewToken: preview.previewToken }), error => error.rpcCode === 'conflict')
  assert.deepEqual((await service.store.list()).map(row => row.id).sort(), [a.id, b.id, c.id])
  assert.equal((await service.listTrash()).total, 0)

  // 2) updatedAt 变化：预览后 a 的 updatedAt 变化 → conflict，a 与 b 都不删。
  await service.store.update(a.id, { notificationStatus: 'consumed' })
  const beforeDrift = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.equal(beforeDrift.candidateCount, 3)
  const originalUpdatedAt = (await service.store.list()).find(row => row.id === a.id).updatedAt
  await service.store.update(a.id, { updatedAt: '2026-12-30T00:00:00.000Z' })
  assert.notEqual((await service.store.list()).find(row => row.id === a.id).updatedAt, originalUpdatedAt)
  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 3, previewToken: beforeDrift.previewToken }), error => error.rpcCode === 'conflict')
  assert.equal((await service.store.list()).length, 3)
  assert.equal((await service.listTrash()).total, 0)
  await service.store.update(a.id, { updatedAt: originalUpdatedAt })

  // 3) 预览后新增候选（数量变化）→ 旧 token 拒绝。
  const beforeAdd = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.equal(beforeAdd.candidateCount, 3)
  const d = await seedArchiveTask(service, repo, { id: 'collab-race-d' })
  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 3, previewToken: beforeAdd.previewToken }), error => error.rpcCode === 'conflict')
  assert.equal((await service.store.list()).length, 4)

  // 4) 预览后 pin 保护变化 → conflict，不删任何任务。
  const beforePin = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.equal(beforePin.candidateCount, 4)
  const pinKey = JSON.stringify(['session-requester', b.targetSessionId])
  await service.reviews.updateSettings({ pinnedCollaborations: [pinKey] })
  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 4, previewToken: beforePin.previewToken }), error => error.rpcCode === 'conflict')
  assert.equal((await service.store.list()).length, 4)
  assert.equal((await service.listTrash()).total, 0)

  // 5) 预览后 roleSession 保护变化 → conflict，不删任何任务。
  let roles = []
  service.roleSessions = { list: async () => roles }
  const beforeRole = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.deepEqual([...beforeRole.candidateIds].sort(), [a.id, c.id, d.id])
  roles = [{ roleId: 'develop', sessionId: c.targetSessionId, retiredSessions: [] }]
  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 3, previewToken: beforeRole.previewToken }), error => error.rpcCode === 'conflict')
  assert.equal((await service.store.list()).length, 4)

  // 6) 正常确认仍成功：按最新预览快照清理（b 被 pin、c 被 role-session 保护）。
  const finalPreview = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.deepEqual([...finalPreview.candidateIds].sort(), [a.id, d.id])
  const receipt = await service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 2, previewToken: finalPreview.previewToken })
  assert.equal(receipt.removed, 2)
  assert.deepEqual([...receipt.removedTaskIds].sort(), [a.id, d.id])
  assert.deepEqual((await service.store.list()).map(row => row.id).sort(), [b.id, c.id])
})

test('archive cleanup stops before deleting when the sanitized backup cannot be written', async t => {
  const { service, repo, stateFile } = await setup(t)
  await new Promise(resolve => setTimeout(resolve, 20))
  await seedArchiveTask(service, repo, { id: 'collab-backup-fail-a' })
  const preview = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.equal(preview.candidateCount, 1)
  // 备份目录位置被一个普通文件占用 → 写盘失败。
  await writeFile(path.join(path.dirname(stateFile), 'backups'), 'blocked', 'utf8')
  const before = await service.replayTaskEvents({ limit: 500 })
  await assert.rejects(() => service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 1, previewToken: preview.previewToken }))
  assert.equal((await service.store.list()).length, 1)
  assert.equal((await service.listTrash()).total, 0)
  assert.deepEqual((await service.replayTaskEvents({ limit: 500 })).events, before.events)
  assert.equal((await service.replayTaskEvents({ limit: 500 })).deletedTaskIds, undefined)
})

test('cleanup-stale protects pinned, jingwei and role-session targets and keeps taskEvents intact', async t => {
  const { service, repo } = await setup(t)
  await new Promise(resolve => setTimeout(resolve, 20))
  service.roleSessions = {
    list: async () => [{ roleId: 'develop', sessionId: 'session-role-current', retiredSessions: [{ sessionId: 'session-role-retired' }] }],
  }
  await service.reviews.updateSettings({ pinnedCollaborations: [JSON.stringify(['session-requester', 'session-pinned'])] })
  const old = '2026-12-01T00:00:00.000Z'
  const make = async (id, extra) => {
    const row = await seedArchiveTask(service, repo, { id, status: 'failed', notificationStatus: 'none', ...extra })
    await service.store.update(id, { updatedAt: old, completedAt: old, createdAt: old })
    return row
  }
  await make('collab-stale-plain', {})
  await make('collab-stale-pinned', { targetSessionId: 'session-pinned' })
  await make('collab-stale-jingwei', { roleTag: 'jingwei:architect' })
  await make('collab-stale-role', { targetSessionId: 'session-role-current' })
  await make('collab-stale-retired', { targetSessionId: 'session-role-retired' })
  const before = await service.replayTaskEvents({ limit: 500 })
  const preview = await service.previewStaleFailures({ now: Date.parse('2026-12-30T12:00:00.000Z') })
  assert.deepEqual(preview.candidates.map(row => row.id), ['collab-stale-plain'])
  assert.equal(preview.skipped['protected:pinned'], 1)
  assert.equal(preview.skipped['protected:jingwei'], 1)
  assert.equal(preview.skipped['protected:role-session'], 2)
  const denied = await service.cleanupStaleFailureCandidates(['collab-stale-plain', 'collab-stale-pinned', 'collab-stale-jingwei', 'collab-stale-role'], { now: Date.parse('2026-12-30T12:00:00.000Z') })
  assert.deepEqual(denied.ids, ['collab-stale-plain'])
  assert.equal(denied.retained, 3)
  const remaining = (await service.store.list()).map(row => row.id)
  assert.equal(remaining.includes('collab-stale-plain'), false)
  assert.equal(remaining.includes('collab-stale-pinned'), true)
  assert.equal(remaining.includes('collab-stale-jingwei'), true)
  assert.equal(remaining.includes('collab-stale-role'), true)
  assert.equal(remaining.includes('collab-stale-retired'), true)
  // remove 不再删 taskEvents：清理后旧事件仍在、seq 连续。
  const after = await service.replayTaskEvents({ limit: 500 })
  assert.deepEqual(after.events, before.events)
  assert.equal(after.latestSeq, before.latestSeq)
  assert.deepEqual(after.events.map(event => event.seq), Array.from({ length: after.events.length }, (_, index) => index + 1))
  assert.deepEqual(after.deletedTaskIds, ['collab-stale-plain'])
  const receipt = await service.cleanupStaleFailures({ now: Date.parse('2026-12-30T12:00:00.000Z') })
  assert.equal(receipt.removed, 0)
})

test('cleanup-stale fail-closed: missing/unknown notification status and unresolved stop requests are kept; mid-run protection change aborts atomically', async t => {
  const { service, repo } = await setup(t)
  await new Promise(resolve => setTimeout(resolve, 20))
  const old = '2026-12-01T00:00:00.000Z'
  const now = Date.parse('2026-12-30T12:00:00.000Z')
  const make = async (id, extra = {}) => {
    await seedArchiveTask(service, repo, { id, status: 'failed', notificationStatus: 'none', ...extra })
    await service.store.update(id, { updatedAt: old, completedAt: old, createdAt: old })
    return id
  }
  await make('collab-stale-ok')
  await make('collab-stale-missing')
  await service.store.update('collab-stale-missing', { notificationStatus: undefined })
  await make('collab-stale-weird', { notificationStatus: 'weird' })
  await make('collab-stale-stop', { stopRequestedAt: '2026-12-02T00:00:00.000Z' })
  await make('collab-stale-pending', { notificationStatus: 'pending' })
  await make('collab-stale-sending', { notificationStatus: 'sending' })

  const preview = await service.previewStaleFailures({ now })
  assert.deepEqual(preview.candidates.map(row => row.id), ['collab-stale-ok'])
  assert.equal(preview.skipped['notification:missing'], 1)
  assert.equal(preview.skipped['notification:weird'], 1)
  assert.equal(preview.skipped['stop-pending'], 1)
  assert.equal(preview.skipped['notification:pending'], 1)
  assert.equal(preview.skipped['notification:sending'], 1)

  // 即使把缺失通知状态 / 未终结停止请求的任务 id 传进确认，也不能删。
  const denied = await service.cleanupStaleFailureCandidates(
    ['collab-stale-missing', 'collab-stale-weird', 'collab-stale-stop', 'collab-stale-pending', 'collab-stale-sending'],
    { now },
  )
  assert.equal(denied.removed, 0)
  assert.deepEqual(denied.ids, [])
  assert.equal((await service.store.list()).length, 6)

  // 执行期保护变化：生成候选快照时保护为空，store 串行域内重新读取时新增 pin → 原子拒绝，不删任何任务。
  const pinKey = JSON.stringify(['session-requester', 'session-worker'])
  const original = service.reviews.getSettings.bind(service.reviews)
  let reads = 0
  service.reviews.getSettings = async () => {
    reads += 1
    const state = await original()
    if (reads >= 2) return { ...state, settings: { ...state.settings, pinnedCollaborations: [pinKey] } }
    return state
  }
  try {
    const blocked = await service.cleanupStaleFailures({ now })
    assert.equal(blocked.removed, 0)
    assert.deepEqual(blocked.ids, [])
    assert.equal(reads >= 2, true)
  } finally {
    service.reviews.getSettings = original
  }
  assert.equal((await service.store.list()).some(row => row.id === 'collab-stale-ok'), true)

  // 保护恢复后正常清理仍成功。
  const receipt = await service.cleanupStaleFailures({ now })
  assert.equal(receipt.removed, 1)
  assert.deepEqual(receipt.ids, ['collab-stale-ok'])
  assert.equal((await service.store.list()).length, 5)
})

test('startup trash GC runs once lazily via unref timer and purge-expired only removes expired batches', async t => {
  const { service, repo, stateFile } = await setup(t)
  await new Promise(resolve => setTimeout(resolve, 20))
  await seedArchiveTask(service, repo, { id: 'collab-gc-rt-a' })
  const preview = await service.previewArchiveCleanup({ scope: { kind: 'all' } })
  assert.equal(preview.candidateCount, 1)
  const receipt = await service.cleanupArchiveTasks({ scope: { kind: 'all' }, expectedCount: 1, previewToken: preview.previewToken })
  assert.equal((await service.listTrash()).total, 1)
  await assert.rejects(() => service.purgeExpiredTrash({ confirm: false, expectedCount: 1 }), error => error.rpcCode === 'invalid-input')
  await assert.rejects(() => service.purgeExpiredTrash({ confirm: true, expectedCount: 1 }), error => error.rpcCode === 'conflict')
  const zero = await service.purgeExpiredTrash({ confirm: true, expectedCount: 0 })
  assert.equal(zero.purged, 0)
  assert.equal((await service.listTrash()).total, 1)
  // 把墓碑 deletedAt 改成已过期，模拟重启后的启动惰性 GC。
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  const tombstone = state.tasks.find(row => row.deletedAt !== undefined)
  tombstone.deletedAt = '2026-01-01T00:00:00.000Z'
  await writeFile(stateFile, JSON.stringify(state), 'utf8')
  const restarted = createCollaborationService({ get() { return undefined }, logger: { warn() {} } }, { stateFile })
  t.after(() => restarted.dispose())
  await restarted.initialize()
  let pruned = false
  for (let attempt = 0; attempt < 50 && !pruned; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    pruned = JSON.parse(await readFile(stateFile, 'utf8')).tasks.every(row => row.deletedAt === undefined)
  }
  assert.equal(pruned, true, 'startup GC removes the expired tombstone')
  assert.equal(receipt.batchId.length > 0, true)
})

test('1.8.4 acknowledge archives failed/delivery-unknown tasks for the requester only: idempotent, no status/event/notification/resume changes', async t => {
  const { service, messages, repo, requesterExec, targetExec } = await setup(t)
  const archiveEvents = []
  service.setArchiveLifecycleListener({ async onTaskCancelled(sessionId, taskId) { archiveEvents.push({ sessionId, taskId }) } })
  const receipt = await service.tools.delegate(delegateArgs(repo, 'failed route 503'), requesterExec)
  const targetMessages = messages.get('session-worker').length
  await service.store.update(receipt.taskId, { status: 'failed', failureStage: 'route', deliveryError: 'model route 503', result: { summary: '保留结果' } })
  const before = (await service.store.list()).find(row => row.id === receipt.taskId)
  const seqBefore = await service.latestTaskEventSeq()
  const eventsBefore = await service.replayTaskEvents({ limit: 500 })
  const notifiedBefore = messages.get('session-requester')?.length ?? 0

  await assert.rejects(() => service.tools.acknowledge({ taskId: receipt.taskId, expectedUpdatedAt: before.updatedAt }, targetExec), error => error?.rpcCode === 'forbidden')
  await assert.rejects(() => service.tools.acknowledge({ taskId: receipt.taskId, expectedUpdatedAt: '2000-01-01T00:00:00.000Z' }, requesterExec), error => error?.rpcCode === 'conflict')
  await assert.rejects(() => service.tools.acknowledge({ taskId: receipt.taskId, expectedUpdatedAt: 'x'.repeat(65) }, requesterExec), error => error?.rpcCode === 'invalid-input')
  assert.equal((await service.store.list()).find(row => row.id === receipt.taskId).acknowledgedAt, undefined)

  const acked = await service.tools.acknowledge({ taskId: receipt.taskId, expectedUpdatedAt: before.updatedAt }, requesterExec)
  assert.equal(acked.taskId, receipt.taskId)
  assert.equal(acked.status, 'failed')
  assert.equal(acked.requesterId, 'session-requester')
  assert.equal(acked.acknowledgedBy, 'session-requester')
  assert.equal(acked.alreadyAcknowledged, false)
  assert.ok(Number.isFinite(Date.parse(acked.acknowledgedAt)))

  const after = (await service.store.list()).find(row => row.id === receipt.taskId)
  assert.equal(after.status, 'failed')
  assert.equal(after.notificationStatus, before.notificationStatus)
  assert.equal(after.deliveryError, 'model route 503')
  assert.deepEqual(after.result, { summary: '保留结果' })
  assert.deepEqual(after.events, before.events)
  assert.equal(after.acknowledgedAt, acked.acknowledgedAt)
  assert.equal(after.acknowledgedBy, 'session-requester')
  assert.equal(await service.latestTaskEventSeq(), seqBefore)
  assert.deepEqual(await service.replayTaskEvents({ limit: 500 }), eventsBefore)
  assert.equal(messages.get('session-worker').length, targetMessages)
  assert.equal(messages.get('session-requester')?.length ?? 0, notifiedBefore)
  assert.deepEqual(archiveEvents, [])

  const repeated = await service.tools.acknowledge({ taskId: receipt.taskId, expectedUpdatedAt: before.updatedAt }, requesterExec)
  assert.equal(repeated.alreadyAcknowledged, true)
  assert.equal(repeated.acknowledgedAt, acked.acknowledgedAt)
  assert.equal((await service.store.list()).find(row => row.id === receipt.taskId).updatedAt, after.updatedAt)

  const queued = await service.store.create({ requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo, task: 'queued work', acceptance: 'x' })
  await assert.rejects(() => service.tools.acknowledge({ taskId: queued.task.id }, requesterExec), error => error?.rpcCode === 'conflict')
  await assert.rejects(() => service.tools.acknowledge({ taskId: 'collab-missing' }, requesterExec), error => error?.rpcCode === 'not-found')

  const unknown = await service.store.create({ requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo, task: 'unknown delivery', acceptance: 'x' })
  await service.store.transition(unknown.task.id, ['queued'], { status: 'delivery-unknown' })
  const unknownAck = await service.tools.acknowledge({ taskId: unknown.task.id }, requesterExec)
  assert.equal(unknownAck.status, 'delivery-unknown')
  assert.equal(unknownAck.acknowledgedBy, 'session-requester')

  // 人工重新交接后旧归档标记被清除，任务回到活动队列。
  const retryTask = await service.store.create({ requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo, task: 'retry after archive', acceptance: 'x' })
  await service.store.transition(retryTask.task.id, ['queued'], { status: 'failed', failureStage: 'resume' })
  await service.tools.acknowledge({ taskId: retryTask.task.id }, requesterExec)
  await service.tools.recover({ taskId: retryTask.task.id, action: 'retry', confirmedSafe: true }, requesterExec)
  const retried = (await service.store.list()).find(row => row.id === retryTask.task.id)
  assert.equal(Object.hasOwn(retried, 'acknowledgedAt'), false)
  assert.equal(Object.hasOwn(retried, 'acknowledgedBy'), false)
  assert.notEqual(retried.status, 'failed')
})

test('1.8.4 stop-requested finish preserves the conclusion without throwing, and collaborators cannot delegate recursively', async t => {
  const { service, repo, requesterExec, messages } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'stop and finish'), requesterExec)
  const targetExec = { agent: { id: 'session-worker' } }
  await service.store.update(receipt.taskId, { stopRequestedAt: new Date().toISOString() })
  await assert.rejects(() => service.tools.delegate({ ...delegateArgs(repo, 'recursive'), targetSessionId: 'session-another' }, targetExec), error => error?.code === 'COLLAB_RECURSIVE_FORBIDDEN')
  assert.equal(messages.get('session-worker').length, 1)
  const finished = await service.tools.finish({ taskId: receipt.taskId, summary: '已完成部分并停止', changedFiles: [], openIssues: [] }, targetExec)
  assert.equal(finished.status, 'stopped')
  assert.equal(finished.lateResult, true)
  const saved = await service.getTask(receipt.taskId)
  assert.equal(saved.status, 'stopped')
  assert.equal(saved.result.lateResult, true)
  assert.equal(saved.result.summary, '已完成部分并停止')
})

test('1.8.4 recursive delegation stays forbidden after a collaborator finishes', async t => {
  const { service, repo, requesterExec } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'finish then delegate'), requesterExec)
  const targetExec = { agent: { id: 'session-worker' } }
  await service.tools.finish({ taskId: receipt.taskId, summary: 'done', changedFiles: [], openIssues: [] }, targetExec)
  await assert.rejects(() => service.tools.delegate({ ...delegateArgs(repo, 'recursive'), targetSessionId: 'session-another' }, targetExec), error => error?.rpcCode === 'COLLAB_RECURSIVE_FORBIDDEN')
})

test('1.8.4 auto-captured results are marked unconfirmed and abandon clears acknowledged fields', async t => {
  const { service, repo, requesterExec, messages, emit } = await setup(t)
  const receipt = await service.tools.delegate(delegateArgs(repo, 'auto capture'), requesterExec)
  const delivered = messages.get('session-worker')[0]
  const session = { header: { id: 'session-worker' } }
  emit('agent/inbox/claimed', { agent: { id: 'session-worker' }, message: delivered, turn: 1 })
  emit('session/event', session, { type: 'user/message', data: { message: { id: delivered.id } } })
  emit('session/event', session, { type: 'assistant/message', data: { turn: 1, step: 4, message: { role: 'assistant', content: [{ type: 'text', text: '需要你确认是否继续？' }] } } })
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  let captured
  for (let attempt = 0; attempt < 100; attempt += 1) {
    captured = await service.getTask(receipt.taskId)
    if (captured?.status === 'completed') break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(captured.status, 'completed')
  assert.equal(captured.result.autoCaptured, true)
  assert.match(captured.result.openIssues.join(' '), /自动捕获/)
  const failed = await service.store.create({ requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo, task: 'abandon after ack', acceptance: 'x' })
  await service.store.transition(failed.task.id, ['queued'], { status: 'failed', failureStage: 'resume' })
  await service.tools.acknowledge({ taskId: failed.task.id }, requesterExec)
  await service.tools.recover({ taskId: failed.task.id, action: 'abandon' }, requesterExec)
  const abandoned = await service.getTask(failed.task.id)
  assert.equal(abandoned.status, 'cancelled')
  assert.equal(Object.hasOwn(abandoned, 'acknowledgedAt'), false)
  assert.equal(Object.hasOwn(abandoned, 'acknowledgedBy'), false)
})

test('1.11.0 sessionApi tasks.get hides soft-deleted tasks unless includeDeleted is true', async t => {
  const { service, repo } = await setup(t)
  const created = await service.store.create({ requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: repo, task: 'soft delete me', acceptance: 'ok', requestId: 'api-sd-1' })
  const id = created.task.id
  await service.store.update(id, { status: 'completed', notificationStatus: 'consumed', updatedAt: '2026-10-01T00:00:00.000Z', createdAt: '2026-10-01T00:00:00.000Z' })
  const live = await service.sessionApi.tasks.get({ taskId: id })
  assert.equal(live.id, id)
  assert.equal(Object.hasOwn(live, 'deletedAt'), false)
  const { plan } = planArchiveCleanup(await service.store.list(), { scope: { kind: 'all' }, now: Date.now() })
  const receipt = await service.store.cleanupArchiveTasks(plan)
  assert.equal(receipt.removed, 1)
  assert.equal(await service.sessionApi.tasks.get({ taskId: id }), null)
  const tomb = await service.sessionApi.tasks.get({ taskId: id, includeDeleted: true })
  assert.equal(tomb.id, id)
  assert.equal(tomb.deletedBy, 'archive-cleanup')
  assert.equal(tomb.deletedBatchId, receipt.batchId)
  assert.ok(tomb.deletedAt)
  assert.equal(service.sessionApi.tasks.version, 2)
  assert.equal(service.sessionApi.taskEvents.version, 2)
  assert.equal(describeSessionApi().roleSessions.version, 1)
})
