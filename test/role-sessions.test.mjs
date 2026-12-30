import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRoleSessionService, resolveRoleStateFile } from '../role-sessions.js'
import { describeSessionApi } from '../session-api.js'

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-role-sessions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = path.join(root, 'repo')
  const otherRepo = path.join(root, 'other-repo')
  await mkdir(repo)
  await mkdir(otherRepo)
  const stateFile = path.join(root, 'state', 'tasks.json')
  const roleFile = resolveRoleStateFile({}, stateFile)
  assert.equal(roleFile, path.join(root, 'state', 'role-sessions.json'))

  const live = new Map()
  const createCalls = []
  const unarchived = []
  const selectCalls = []
  const archived = []
  const workspaceRows = []
  const availablePresets = new Set(['dsh-stack', 'standard'])
  let createFailure

  function makeAgent(id, preset, cwd) {
    let selection
    return {
      id,
      ctx: { preset },
      session: { header: { cwd } },
      followup() {},
      model: {
        current: () => (selection ? { ...selection } : undefined),
        select(value) {
          selection = { ...value }
          selectCalls.push({ id, ...value })
        },
      },
    }
  }

  const registry = {
    async resolveByPath(directory) {
      return undefined
    },
    list: () => workspaceRows,
    archivedSessionIds: archived,
  }
  const workspaceController = {
    async unarchiveSession({ sessionId }) {
      unarchived.push(sessionId)
      const index = archived.indexOf(sessionId)
      if (index !== -1) archived.splice(index, 1)
      return { archivedSessionIds: [...archived] }
    },
  }
  const sessionController = {
    async create(request) {
      if (createFailure) throw createFailure
      createCalls.push({ ...request })
      const workspaceId = request.workspaceId
      const cwd = request.cwd || (workspaceId ? repo : undefined)
      const agent = makeAgent(request.sessionId, request.agentPreset, cwd)
      live.set(request.sessionId, agent)
      return { sessionId: request.sessionId, agentPreset: request.agentPreset }
    },
    async resolveAgent(id) {
      const agent = live.get(id)
      return agent ? { agent } : { error: { code: 'session/not-found', message: `unknown session ${id}` } }
    },
  }
  const presetService = {
    async list() { return [...availablePresets].map(id => ({ id, name: id })) },
    async resolve(id) { return availablePresets.has(id) ? { id } : { id, broken: 'missing' } },
    composedPreset(agentCtx) { return agentCtx.preset },
  }
  const llm = {
    async resolveCallConfig(config) {
      if (!['openminds-me', 'xingchiapi'].includes(config.provider)
        || !['gpt-6.3-astra', 'gpt-6.2-sol'].includes(config.model)) throw new Error('model unavailable')
      return { ...config }
    },
  }
  const services = {
    agentPresets: presetService,
    workspaceRegistry: registry,
    workspaceController,
    sessionController,
    llm,
  }
  const ctx = { get(name) { return services[name] } }
  const config = {}
  const roleSessions = createRoleSessionService(ctx, config, { taskFile: stateFile })
  return {
    root, repo: await realpath(repo), otherRepo: await realpath(otherRepo), stateFile, roleFile,
    ctx, services, roleSessions, live, createCalls, unarchived, selectCalls, archived, availablePresets, workspaceRows,
    seedSession(id, { preset = 'dsh-stack', cwd } = {}) {
      const agent = makeAgent(id, preset, cwd)
      live.set(id, agent)
      return agent
    },
    setCreateFailure(error) { createFailure = error },
    snapshot(overrides = {}) {
      return {
        preset: 'dsh-stack',
        provider: 'openminds-me',
        model: 'gpt-6.3-astra',
        systemPrompt: '你是前端 Worker，只改约定范围并回报产物。',
        rules: ['不越界改后端代码', '每次交付附自测命令'],
        skills: ['st-tdd', 'st-review-loop', 'st-tdd'],
        repoPath: repo,
        accessMode: 'write',
        writeScopes: ['src/web', 'docs'],
        ...overrides,
      }
    },
  }
}

test('create persists a normalized role snapshot and starts a live preset session', async (t) => {
  const f = await fixture(t)
  const created = await f.roleSessions.create({ roleId: 'frontend', config: f.snapshot() })
  assert.equal(created.created, true)
  assert.equal(created.reused, false)
  assert.equal(created.configVersion, 1)
  assert.equal(created.policy, 'versioned-reuse-structural-rollover')
  assert.ok(created.sessionId.startsWith('session-'))
  assert.equal(created.effectivePreset, 'dsh-stack')
  assert.equal(created.config.repoPath, f.repo)
  assert.deepEqual(created.config.skills, ['st-tdd', 'st-review-loop'])
  assert.deepEqual(created.config.writeScopes, ['docs', 'src/web'])
  assert.equal(created.sessionStarted, true)
  assert.equal(created.restored, true)
  assert.equal(created.unarchived, false)
  assert.deepEqual(created.model, { applied: true, provider: 'openminds-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' })
  assert.equal(f.createCalls.length, 1)
  assert.equal(f.createCalls[0].sessionId, created.sessionId)
  assert.equal(f.createCalls[0].agentPreset, 'dsh-stack')
  assert.equal(f.createCalls[0].cwd, f.repo)
  assert.equal(f.createCalls[0].workspaceId, undefined)

  const stored = JSON.parse(await readFile(f.roleFile, 'utf8'))
  assert.equal(stored.version, 1)
  assert.equal(stored.roles.length, 1)
  assert.equal(stored.roles[0].roleId, 'frontend')
  assert.equal(stored.roles[0].sessionId, created.sessionId)
  assert.equal(stored.roles[0].configFingerprint, created.configFingerprint)
  assert.equal(stored.roles[0].config.systemPrompt, '你是前端 Worker，只改约定范围并回报产物。')
  assert.equal(stored.roles[0].config.preset, 'dsh-stack')
  assert.equal(stored.roles[0].effectivePreset, 'dsh-stack')

  const record = await f.roleSessions.get('frontend')
  assert.equal(record.sessionId, created.sessionId)
  assert.equal(record.configVersion, 1)
  assert.deepEqual((await f.roleSessions.list()).map(row => row.roleId), ['frontend'])
  assert.deepEqual(f.roleSessions.describe(), describeSessionApi().roleSessions)
  const agent = f.live.get(created.sessionId)
  assert.equal(agent.ctx.preset, 'dsh-stack')
  assert.deepEqual(agent.model.current(), { provider: 'openminds-me', model: 'gpt-6.3-astra', reasoningEffort: 'max' })
})

test('display metadata titles only new role sessions without entering snapshot or fingerprints', async (t) => {
  const f = await fixture(t)
  const renames = []
  f.services.sessionController.rename = async request => { renames.push({ ...request }); return { sessionId: request.sessionId, title: request.title, seq: 1 } }
  const config = f.snapshot()
  const created = await f.roleSessions.ensure({ roleId: 'architect', config, display: { roleLabel: '架构' } })
  assert.deepEqual(created.display, { roleLabel: '架构', titlePrefix: '同砚·架构：' })
  assert.equal(Object.hasOwn(created.config, 'display'), false)
  assert.equal(renames.length, 1)
  assert.equal(renames[0].sessionId, created.sessionId)
  assert.equal(renames[0].title, `同砚·架构：${path.basename(f.repo)}`)
  const stored = JSON.parse(await readFile(f.roleFile, 'utf8'))
  assert.deepEqual(stored.roles[0].display, { roleLabel: '架构', titlePrefix: '同砚·架构：' })
  assert.equal(Object.hasOwn(stored.roles[0].config, 'display'), false)

  const unchanged = await f.roleSessions.ensure({ roleId: 'architect', config, display: { roleLabel: '新名', titlePrefix: '同砚·新名：' } })
  assert.equal(unchanged.reused, true)
  assert.deepEqual(unchanged.display, { roleLabel: '架构', titlePrefix: '同砚·架构：' })
  assert.equal(renames.length, 1)

  const plain = await f.roleSessions.ensure({ roleId: 'plain', config })
  assert.equal(plain.configFingerprint, created.configFingerprint)
  assert.equal(Object.hasOwn(plain, 'display'), false)
  await assert.rejects(f.roleSessions.ensure({ roleId: 'bad', config, display: { roleLabel: 'bad\nlabel' } }), /display\.roleLabel/)
  assert.ok(describeSessionApi().roleSessions.displayMetadata.fields.includes('roleLabel'))

  const adopted = 'session-existing-adopted'
  f.seedSession(adopted, { preset: 'dsh-stack', cwd: f.repo })
  const adoptedReceipt = await f.roleSessions.ensure({
    roleId: 'adopted', config, sessionId: adopted, display: { roleLabel: '采用' },
  })
  assert.equal(adoptedReceipt.sessionId, adopted)
  assert.equal(adoptedReceipt.sessionStarted, false)
  assert.equal(renames.length, 1)

  const archived = 'session-archived-adopt'
  f.seedSession(archived, { preset: 'dsh-stack', cwd: f.repo })
  f.archived.push(archived)
  f.live.delete(archived)
  const archivedReceipt = await f.roleSessions.ensure({
    roleId: 'archived-adopt', config, sessionId: archived, display: { roleLabel: '归档采用' },
  })
  assert.equal(archivedReceipt.sessionId, archived)
  assert.equal(archivedReceipt.sessionStarted, true)
  assert.equal(archivedReceipt.unarchived, true)
  assert.equal(renames.length, 1)
})

test('roleSessions exposes displayMetadata matching the described contract', async (t) => {
  const f = await fixture(t)
  const described = describeSessionApi().roleSessions.displayMetadata
  assert.deepEqual(f.roleSessions.displayMetadata, described)
  assert.equal(f.roleSessions.displayMetadata.version, 1)
  assert.equal(f.roleSessions.displayMetadata.optional, true)
  assert.deepEqual(f.roleSessions.displayMetadata.fields, ['roleLabel', 'titlePrefix'])
})

test('ensure is idempotent, concurrent-safe and follows versioned reuse vs structural rollover policy', async (t) => {
  const f = await fixture(t)
  const config = f.snapshot()
  const [first, second] = await Promise.all([
    f.roleSessions.ensure({ roleId: 'backend', config }),
    f.roleSessions.ensure({ roleId: 'backend', config }),
  ])
  assert.equal(first.sessionId, second.sessionId)
  assert.equal(first.configVersion, 1)
  assert.equal(second.configVersion, 1)
  assert.equal(f.createCalls.length, 1)
  assert.equal(f.createCalls[0].sessionId, first.sessionId)

  const same = await f.roleSessions.ensure({ roleId: 'backend', config })
  assert.equal(same.sessionId, first.sessionId)
  assert.equal(same.configVersion, 1)
  assert.equal(same.created, false)
  assert.equal(same.reused, true)
  assert.equal(same.configChanged, false)
  assert.equal(same.sessionRolledOver, false)
  assert.equal(same.sessionStarted, false)
  assert.equal(same.restored, false)
  assert.equal(f.createCalls.length, 1)
  assert.equal(f.selectCalls.length, 1)

  const nonStructural = await f.roleSessions.ensure({
    roleId: 'backend',
    config: f.snapshot({
      provider: 'xingchiapi', model: 'gpt-6.2-sol',
      systemPrompt: '你是后端 Worker，以测试为准。',
      rules: ['先写回归测试'], skills: ['st-verify-loop'],
      accessMode: 'read', writeScopes: [],
    }),
  })
  assert.equal(nonStructural.sessionId, first.sessionId)
  assert.equal(nonStructural.configVersion, 2)
  assert.equal(nonStructural.configChanged, true)
  assert.equal(nonStructural.sessionRolledOver, false)
  assert.equal(nonStructural.sessionStarted, false)
  assert.equal(nonStructural.previousSessionId, undefined)
  assert.equal(nonStructural.config.provider, 'xingchiapi')
  assert.equal(nonStructural.config.systemPrompt, '你是后端 Worker，以测试为准。')
  assert.equal(f.createCalls.length, 1)
  assert.equal(f.selectCalls.at(-1).provider, 'xingchiapi')
  assert.equal(f.selectCalls.at(-1).model, 'gpt-6.2-sol')
  assert.equal((await f.roleSessions.get('backend')).configVersion, 2)

  const structuralPreset = await f.roleSessions.ensure({
    roleId: 'backend',
    config: f.snapshot({ preset: 'standard', provider: 'xingchiapi', model: 'gpt-6.2-sol' }),
  })
  assert.notEqual(structuralPreset.sessionId, first.sessionId)
  assert.equal(structuralPreset.configVersion, 3)
  assert.equal(structuralPreset.sessionRolledOver, true)
  assert.equal(structuralPreset.previousSessionId, first.sessionId)
  assert.equal(structuralPreset.effectivePreset, 'standard')
  assert.equal(f.createCalls.length, 2)
  assert.equal(f.createCalls[1].agentPreset, 'standard')
  assert.equal(f.createCalls[1].sessionId, structuralPreset.sessionId)
  assert.ok(f.live.has(first.sessionId), 'retired session stays untouched')

  const recordAfterPreset = await f.roleSessions.get('backend')
  assert.equal(recordAfterPreset.retiredSessions.length, 1)
  assert.deepEqual({
    sessionId: recordAfterPreset.retiredSessions[0].sessionId,
    configVersion: recordAfterPreset.retiredSessions[0].configVersion,
    reason: recordAfterPreset.retiredSessions[0].reason,
  }, { sessionId: first.sessionId, configVersion: 2, reason: 'config-structural-change' })

  const structuralRepo = await f.roleSessions.ensure({
    roleId: 'backend',
    config: f.snapshot({ preset: 'standard', provider: 'xingchiapi', model: 'gpt-6.2-sol', repoPath: f.otherRepo }),
  })
  assert.notEqual(structuralRepo.sessionId, structuralPreset.sessionId)
  assert.equal(structuralRepo.configVersion, 4)
  assert.equal(structuralRepo.sessionRolledOver, true)
  assert.equal(structuralRepo.previousSessionId, structuralPreset.sessionId)
  assert.equal(structuralRepo.workspace, f.otherRepo)
  assert.equal(f.createCalls.at(-1).cwd, f.otherRepo)
  assert.equal((await f.roleSessions.get('backend')).retiredSessions.length, 2)

  await assert.rejects(() => f.roleSessions.create({ roleId: 'backend', config: f.snapshot() }), /already exists/)
  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'backend', config: f.snapshot({ preset: 'standard', repoPath: f.otherRepo }), sessionId: first.sessionId }),
    /already bound/,
  )
})

test('ensure and restore unarchive and reload an archived role session; explicit sessionId can be adopted', async (t) => {
  const f = await fixture(t)
  const created = await f.roleSessions.ensure({ roleId: 'qa', config: f.snapshot(), sessionId: 'session-adopted-role' })
  assert.equal(created.sessionId, 'session-adopted-role')
  assert.equal(created.created, true)
  assert.equal(f.createCalls[0].sessionId, 'session-adopted-role')

  f.archived.push(created.sessionId)
  f.live.delete(created.sessionId)
  const ensured = await f.roleSessions.ensure({ roleId: 'qa', config: f.snapshot() })
  assert.equal(ensured.sessionId, created.sessionId)
  assert.equal(ensured.unarchived, true)
  assert.equal(ensured.sessionStarted, true)
  assert.equal(ensured.restored, true)
  assert.deepEqual(f.unarchived, [created.sessionId])
  assert.equal(f.createCalls.length, 2)
  assert.equal(f.createCalls[1].sessionId, created.sessionId)
  assert.ok(f.live.has(created.sessionId))

  f.archived.push(created.sessionId)
  f.live.delete(created.sessionId)
  const restored = await f.roleSessions.restore({ roleId: 'qa' })
  assert.equal(restored.sessionId, created.sessionId)
  assert.equal(restored.configVersion, 1)
  assert.equal(restored.restored, true)
  assert.equal(restored.unarchived, true)
  assert.equal(restored.sessionStarted, true)
  assert.equal(f.unarchived.length, 2)
  assert.equal(f.live.get(created.sessionId).ctx.preset, 'dsh-stack')

  await assert.rejects(() => f.roleSessions.restore({ roleId: 'missing' }), /unknown role/)
  await assert.rejects(() => f.roleSessions.restore({ roleId: 'qa', sessionId: 'session-other' }), /bound to/)
})

test('explicit sessionId reuse verifies the real workspace/cwd against the normalized repoPath and fails closed', async (t) => {
  const f = await fixture(t)
  f.seedSession('session-existing-match', { preset: 'dsh-stack', cwd: f.repo })
  const ensured = await f.roleSessions.ensure({ roleId: 'qa', sessionId: 'session-existing-match', config: f.snapshot() })
  assert.equal(ensured.sessionId, 'session-existing-match')
  assert.equal(ensured.created, true)
  assert.equal(ensured.sessionStarted, false)
  assert.equal(ensured.configVersion, 1)
  assert.equal(f.createCalls.length, 0)
  assert.equal((await f.roleSessions.get('qa')).sessionId, 'session-existing-match')

  f.seedSession('session-create-match', { preset: 'dsh-stack', cwd: f.repo })
  const created = await f.roleSessions.create({ roleId: 'builder', sessionId: 'session-create-match', config: f.snapshot() })
  assert.equal(created.sessionId, 'session-create-match')
  assert.equal(created.sessionStarted, false)
  assert.equal(f.createCalls.length, 0)
  assert.equal((await f.roleSessions.get('builder')).sessionId, 'session-create-match')

  f.seedSession('session-existing-other', { preset: 'dsh-stack', cwd: f.otherRepo })
  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'bad-cwd', sessionId: 'session-existing-other', config: f.snapshot() }),
    /does not match repoPath/,
  )
  await assert.rejects(
    () => f.roleSessions.create({ roleId: 'bad-create', sessionId: 'session-existing-other', config: f.snapshot() }),
    /does not match repoPath/,
  )
  assert.equal(await f.roleSessions.get('bad-cwd'), null)
  assert.equal(await f.roleSessions.get('bad-create'), null)
  assert.equal((await f.roleSessions.list()).some(record => ['bad-cwd', 'bad-create'].includes(record.roleId)), false)
  assert.equal(f.live.get('session-existing-other').model.current(), undefined, 'mismatch fails before model selection')

  f.seedSession('session-existing-ws', { preset: 'dsh-stack', cwd: f.repo })
  f.workspaceRows.push({ id: 'workspace-other', path: f.otherRepo, sessionIds: ['session-existing-ws'] })
  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'bad-ws', sessionId: 'session-existing-ws', config: f.snapshot() }),
    /does not match repoPath/,
  )
  assert.equal(await f.roleSessions.get('bad-ws'), null)

  f.seedSession('session-existing-parent', { preset: 'dsh-stack', cwd: f.root })
  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'bad-parent', sessionId: 'session-existing-parent', config: f.snapshot() }),
    /does not match repoPath/,
  )
  assert.equal(await f.roleSessions.get('bad-parent'), null)

  f.seedSession('session-no-location', { preset: 'dsh-stack', cwd: undefined })
  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'bad-unknown', sessionId: 'session-no-location', config: f.snapshot() }),
    /no verifiable workspace\/cwd/,
  )
  assert.equal(await f.roleSessions.get('bad-unknown'), null)
})

test('explicit sessionId on a bound role verifies workspace/cwd before config or model changes', async (t) => {
  const f = await fixture(t)
  const initialConfig = f.snapshot({ accessMode: 'read', writeScopes: [] })
  const initial = await f.roleSessions.ensure({ roleId: 'ops', config: initialConfig })
  const sessionId = initial.sessionId
  const recordBefore = await f.roleSessions.get('ops')
  const selectCount = f.selectCalls.length
  f.live.get(sessionId).session.header.cwd = f.otherRepo

  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'ops', sessionId, config: initialConfig }),
    /does not match repoPath/,
  )
  await assert.rejects(
    () => f.roleSessions.ensure({
      roleId: 'ops', sessionId,
      config: f.snapshot({ accessMode: 'read', writeScopes: [], systemPrompt: 'changed while moved' }),
    }),
    /does not match repoPath/,
  )
  const afterRejects = await f.roleSessions.get('ops')
  assert.equal(afterRejects.configVersion, recordBefore.configVersion)
  assert.equal(afterRejects.configFingerprint, recordBefore.configFingerprint)
  assert.equal(afterRejects.config.systemPrompt, recordBefore.config.systemPrompt)
  assert.equal(f.selectCalls.length, selectCount, 'location check fails before model selection')

  await assert.rejects(() => f.roleSessions.restore({ roleId: 'ops', sessionId }), /does not match repoPath/)
  assert.equal(f.createCalls.length, 1)

  f.live.get(sessionId).session.header.cwd = f.repo
  const restored = await f.roleSessions.restore({ roleId: 'ops', sessionId })
  assert.equal(restored.sessionId, sessionId)
  assert.equal(restored.restored, true)
  const verified = await f.roleSessions.ensure({ roleId: 'ops', sessionId, config: initialConfig })
  assert.equal(verified.sessionId, sessionId)
  assert.equal(verified.configVersion, 1)
})

test('preset falls back to standard, adoption verifies preset, and invalid snapshots are rejected', async (t) => {
  const f = await fixture(t)
  f.availablePresets.delete('dsh-stack')
  const fallback = await f.roleSessions.create({
    roleId: 'ops',
    config: f.snapshot({ preset: 'dsh-stack', accessMode: 'read', writeScopes: [] }),
  })
  assert.equal(fallback.effectivePreset, 'standard')
  assert.equal(f.createCalls[0].agentPreset, 'standard')
  assert.equal(fallback.config.preset, 'dsh-stack')

  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'bad', config: f.snapshot({ repoPath: 'relative/repo' }) }),
    /absolute path/,
  )
  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'bad', config: f.snapshot({ model: '' }) }),
    /provider and model/,
  )
  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'bad', config: f.snapshot({ accessMode: 'write', writeScopes: [] }) }),
    /writeScopes|write access/,
  )
  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'bad', config: f.snapshot({ accessMode: 'read', writeScopes: ['src/a.js'] }) }),
    /read access/,
  )
  await assert.rejects(
    () => f.roleSessions.ensure({ roleId: 'bad', config: f.snapshot({ unknown: true }) }),
    /unknown role snapshot field/,
  )
  await assert.rejects(() => f.roleSessions.ensure({ roleId: 'bad id', config: f.snapshot() }), /roleId/)
  await assert.rejects(() => f.roleSessions.ensure({ roleId: 'bad', config: f.snapshot(), extra: 1 }), /unknown role session field/)
  await assert.rejects(() => f.roleSessions.ensure({ roleId: 'bad', config: f.snapshot(), snapshot: f.snapshot() }), /either config or snapshot/)
  assert.equal(await f.roleSessions.get('missing'), null)
  await assert.rejects(() => f.roleSessions.get('bad id'), /roleId/)

  f.setCreateFailure(new Error('create denied'))
  await assert.rejects(() => f.roleSessions.create({ roleId: 'blocked', config: f.snapshot() }), /create denied/)
  assert.equal((await f.roleSessions.list()).some(row => row.roleId === 'blocked'), false)

  assert.equal(describeSessionApi().roleSessions.defaults.preset, 'standard')
  assert.equal(describeSessionApi().roleSessions.presetFallback, 'requested preset, then standard')
})
