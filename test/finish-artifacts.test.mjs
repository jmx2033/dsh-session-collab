import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-finish-artifacts-'))
  const repo = path.join(root, 'repo')
  await mkdir(repo)
  await mkdir(path.join(repo, '.git'))

  const stateFile = path.join(root, 'state', 'tasks.json')
  const messages = new Map()
  const live = new Map()
  const tools = new Map()
  const routes = new Map()
  let pluginCleanup

  function makeAgent(id) {
    return {
      id,
      ctx: { tools: { guard() { return () => {} } } },
      followup(message) {
        if (!messages.has(id)) messages.set(id, [])
        messages.get(id).push(message)
      },
    }
  }
  live.set('session-requester', makeAgent('session-requester'))
  live.set('session-worker', makeAgent('session-worker'))
  const agents = { get(id) { return live.get(id) } }
  const ctx = {
    connection: { fetch: { register(route) { routes.set(route.path, route); return async () => routes.delete(route.path) } } },
    tools: { register(definition) { tools.set(definition.name, definition) } },
    get(name) {
      if (name === 'agents') return agents
      if (name === 'sessionQuery') return { async readSession(id) { return { session: { id }, events: [] } } }
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on() { return () => {} },
    effect(register) { pluginCleanup = register() },
    logger: { warn() {}, error() {} },
  }
  const service = apply(ctx, { stateFile, reviewSettings: { maxConcurrent: 2 } })
  await service.ready
  t.after(async () => {
    await service.dispose()
    pluginCleanup?.()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const requesterExec = { agent: { id: 'session-requester', session: { header: { cwd: repo } } } }
  const targetExec = { agent: { id: 'session-worker' } }
  async function delegate(extra = {}) {
    return service.tools.delegate({
      targetSessionId: 'session-worker',
      repoPath: repo,
      task: extra.task || 'Implement the change',
      acceptance: extra.acceptance || 'Tests pass',
      ...extra,
    }, requesterExec)
  }
  async function saved(taskId) {
    return (await service.store.list()).find(row => row.id === taskId)
  }
  return { service, tools, routes, messages, repo, stateFile, requesterExec, targetExec, delegate, saved, ctx }
}

test('finish without artifacts/checks preserves the legacy result shape while exposing the adapter contract', async (t) => {
  const f = await setup(t)
  assert.equal(f.service.sessionApi.version, 1)
  assert.equal(typeof f.service.sessionApi.describe, 'function')
  assert.equal(typeof f.service.roleSessions.ensure, 'function')
  assert.equal(typeof f.service.roleSessions.create, 'function')
  assert.equal(typeof f.service.roleSessions.restore, 'function')
  assert.equal(typeof f.service.taskEvents.replay, 'function')
  const described = f.service.sessionApi.describe()
  assert.equal(described.name, 'session-collab-adapter')
  assert.ok(described.taskEvents.eventTypes.includes('task.completed'))
  assert.ok(described.finish.resultFields.includes('artifacts?'))
  const finishTool = f.tools.get('collab_finish')
  assert.ok(finishTool.parameters.properties.artifacts)
  assert.ok(finishTool.parameters.properties.checks)

  const { taskId } = await f.delegate()
  const legacy = await f.service.tools.finish({
    taskId, summary: 'legacy done', changedFiles: ['src/a.js'], openIssues: [],
  }, f.targetExec)
  assert.equal(legacy.status, 'completed')
  const result = await f.saved(taskId)
  assert.deepEqual(result.result, { summary: 'legacy done', changedFiles: ['src/a.js'], openIssues: [] })
  assert.equal(Object.hasOwn(result.result, 'artifacts'), false)
  assert.equal(Object.hasOwn(result.result, 'checks'), false)
  const replayed = await f.service.taskEvents.replay({ after: 0 })
  const completed = replayed.events.find(event => event.type === 'task.completed' && event.taskId === taskId)
  assert.equal(completed.data.artifactCount, 0)
  assert.equal(completed.data.checkCount, 0)
})

test('finish persists optional structured artifacts and checks without changing old callers', async (t) => {
  const f = await setup(t)
  const { taskId } = await f.delegate()
  const artifacts = [
    { kind: 'diff', title: 'Patch', path: 'src/a.js', metadata: { lines: 3 } },
    { kind: 'commit', commit: 'abc123', description: 'feat: change' },
  ]
  const checks = [
    { name: 'unit tests', status: 'passed', command: 'node --test', exitCode: 0, durationMs: 42, summary: 'ok', output: 'pass 3' },
    { name: 'review', status: 'skipped', summary: 'no reviewer yet' },
  ]
  const finished = await f.service.tools.finish({
    taskId, summary: 'structured done', changedFiles: ['src/a.js'], openIssues: ['manual merge needed'],
    artifacts, checks,
  }, f.targetExec)
  assert.equal(finished.status, 'completed')
  const result = await f.saved(taskId)
  assert.equal(result.result.summary, 'structured done')
  assert.deepEqual(result.result.changedFiles, ['src/a.js'])
  assert.deepEqual(result.result.openIssues, ['manual merge needed'])
  assert.deepEqual(result.result.artifacts, [
    { kind: 'diff', title: 'Patch', path: 'src/a.js', metadata: { lines: 3 } },
    { kind: 'commit', description: 'feat: change', commit: 'abc123' },
  ])
  assert.deepEqual(result.result.checks, [
    { name: 'unit tests', status: 'passed', command: 'node --test', exitCode: 0, durationMs: 42, summary: 'ok', output: 'pass 3' },
    { name: 'review', status: 'skipped', summary: 'no reviewer yet' },
  ])
  const status = await f.service.tools.status({ taskId }, f.requesterExec)
  assert.deepEqual(status.tasks[0].result.artifacts, result.result.artifacts)
  assert.deepEqual(status.tasks[0].result.checks, result.result.checks)
  const replayed = await f.service.taskEvents.replay({ after: 0, taskId })
  const completed = replayed.events.find(event => event.type === 'task.completed')
  assert.equal(completed.data.artifactCount, 2)
  assert.equal(completed.data.checkCount, 2)
  assert.equal(completed.data.summary, 'structured done')
})

test('finish rejects malformed artifacts/checks without completing the task', async (t) => {
  const f = await setup(t)
  const { taskId } = await f.delegate()
  await assert.rejects(() => f.service.tools.finish({
    taskId, summary: 'bad artifact', artifacts: [{ kind: 'diff', unknown: 1 }],
  }, f.targetExec), /unknown field/)
  await assert.rejects(() => f.service.tools.finish({
    taskId, summary: 'bad checks', checks: [{ name: 'unit', status: 'bogus' }],
  }, f.targetExec), /status/)
  await assert.rejects(() => f.service.tools.finish({
    taskId, summary: 'too many', artifacts: Array.from({ length: 51 }, (_, index) => ({ kind: 'note', title: `n${index}` })),
  }, f.targetExec), /at most 50/)
  await assert.rejects(() => f.service.tools.finish({
    taskId, summary: 'bad metadata', artifacts: [{ kind: 'note', metadata: { huge: 'x'.repeat(4001) } }],
  }, f.targetExec), /metadata exceeds/)
  assert.equal((await f.saved(taskId)).status, 'dispatched')
  const ok = await f.service.tools.finish({
    taskId, summary: 'valid after rejects',
    artifacts: [{ kind: 'report', path: 'reports/out.md' }],
    checks: [{ name: 'typecheck' }],
  }, f.targetExec)
  assert.equal(ok.status, 'completed')
  const result = (await f.saved(taskId)).result
  assert.deepEqual(result.artifacts, [{ kind: 'report', path: 'reports/out.md' }])
  assert.deepEqual(result.checks, [{ name: 'typecheck', status: 'unknown' }])
})

test('late results keep optional artifacts and checks on cancelled tasks', async (t) => {
  const f = await setup(t)
  const created = await f.service.store.create({
    requesterId: 'session-requester', targetSessionId: 'session-worker', repoPath: f.repo,
    task: 'queued task', acceptance: 'Tests pass', taskKind: 'delegate',
  })
  const taskId = created.task.id
  const cancelled = await f.service.tools.cancel({ taskId }, f.requesterExec)
  assert.equal(cancelled.status, 'cancelled')
  const late = await f.service.tools.finish({
    taskId, summary: 'late structured result', changedFiles: ['src/b.js'],
    artifacts: [{ kind: 'commit', commit: 'def456' }],
    checks: [{ name: 'lint', status: 'failed', exitCode: 1 }],
  }, f.targetExec)
  assert.equal(late.status, 'cancelled')
  assert.equal(late.recordedAs, 'late-result')
  const result = (await f.saved(taskId)).result
  assert.equal(result.lateResult, true)
  assert.equal(result.summary, 'late structured result')
  assert.deepEqual(result.artifacts, [{ kind: 'commit', commit: 'def456' }])
  assert.deepEqual(result.checks, [{ name: 'lint', status: 'failed', exitCode: 1 }])
})
