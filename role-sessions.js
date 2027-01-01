// 通用长期 Worker（百工）会话服务：供经纬等编排层通过 sessionCollab.sessionApi 使用。
//
// 公开方法（见 session-api.js 的 describeSessionApi）：
// - ensure({ roleId, config|snapshot, sessionId? })：幂等复用角色会话；按 ROLE_CONFIG_POLICY 处理配置版本
// - create({ roleId, config|snapshot, sessionId? })：新建角色记录（roleId 已存在则拒绝）
// - restore({ roleId, sessionId? })：解档/重载当前角色会话并校验预设与模型
// - get(roleId) / list()：只读持久记录
//
// 状态文件默认与 tasks.json 同目录的 role-sessions.json，可用 config.roleStateFile 覆盖。
// 角色记录与审查会话来源（reviews.json）完全分离；旧会话在结构性配置切换时只记入
// retiredSessions，不删除、不归档、不改写。
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildCollabSessionTitleForRole } from './collab-roles.js'
import { defaultStateFile } from './store.js'
import {
  ROLE_CONFIG_POLICY,
  ROLE_DEFAULT_PRESET,
  describeSessionApi,
  normalizeRoleSnapshot,
  roleConfigFingerprint,
} from './session-api.js'

const FORMAT_VERSION = 1
const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const SESSION_ID_PATTERN = /^session-[\w.-]+$/
const MAX_RETIRED_SESSIONS = 20
const locks = new Map()

function hostService(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]
  } catch {
    return undefined
  }
}

function clone(value) {
  return structuredClone(value)
}

function roleIdOf(value) {
  if (typeof value !== 'string' || !ROLE_ID_PATTERN.test(value.trim())) {
    throw new TypeError('roleId must match [A-Za-z0-9][A-Za-z0-9_.-]{0,127}')
  }
  return value.trim()
}

function optionalSessionId(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > 256 || !SESSION_ID_PATTERN.test(value.trim())) {
    throw new TypeError('sessionId must match session-*')
  }
  return value.trim()
}

function normalizeRoleDisplay(value) {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('display metadata must be an object')
  const keys = Object.keys(value)
  if (keys.some(key => !['roleLabel', 'titlePrefix'].includes(key))) throw new TypeError('display metadata has an unknown field')
  if (typeof value.roleLabel !== 'string' || !value.roleLabel.trim() || value.roleLabel.trim().length > 64 || /[\u0000-\u001f\u007f]/.test(value.roleLabel)) {
    throw new TypeError('display.roleLabel must be plain text up to 64 characters')
  }
  const roleLabel = value.roleLabel.trim()
  const titlePrefix = value.titlePrefix === undefined ? `同砚·${roleLabel}：` : value.titlePrefix
  if (typeof titlePrefix !== 'string' || titlePrefix.length > 64 || !titlePrefix.startsWith('同砚·') || !titlePrefix.endsWith('：') || /[\u0000-\u001f\u007f]/.test(titlePrefix)) {
    throw new TypeError('display.titlePrefix must start with 同砚· and end with ：')
  }
  return { roleLabel, titlePrefix }
}

async function applyRoleDisplayTitle(ctx, sessionId, display, snapshot, roleId) {
  if (!display) return
  const controller = hostService(ctx, 'sessionController')
  if (typeof controller?.rename !== 'function') return
  try {
    const title = buildCollabSessionTitleForRole({ titlePrefix: display.titlePrefix }, undefined, undefined, roleId, snapshot.repoPath)
    const result = await controller.rename({ sessionId, title })
    if (!result || typeof result.title !== 'string' || !result.title) {
      throw new Error('sessionController.rename returned no confirmed title')
    }
  } catch (error) {
    ctx.logger?.warn?.(`session-collab: role session title could not be set for ${sessionId}: ${error?.message || error}`)
  }
}

function snapshotInput(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('role session arguments must be an object')
  }
  const allowed = new Set(['roleId', 'config', 'snapshot', 'sessionId', 'display'])
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw new TypeError(`unknown role session field: ${key}`)
  }
  const hasConfig = args.config !== undefined
  const hasSnapshot = args.snapshot !== undefined
  if (hasConfig && hasSnapshot) throw new TypeError('provide either config or snapshot, not both')
  const raw = hasConfig ? args.config : args.snapshot
  if (raw === undefined) throw new TypeError('role session config snapshot is required')
  return raw
}

function validateRoleState(value) {
  if (!value || typeof value !== 'object' || value.version !== FORMAT_VERSION || !Array.isArray(value.roles)) {
    throw new TypeError('role sessions state has an unsupported or invalid format')
  }
  const roleIds = new Set()
  const sessionIds = new Set()
  for (const record of value.roles) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('role record is invalid')
    const roleId = roleIdOf(record.roleId)
    const sessionId = optionalSessionId(record.sessionId)
    if (!sessionId || roleIds.has(roleId) || sessionIds.has(sessionId)) throw new TypeError('role record identity is invalid or duplicated')
    if (!Number.isSafeInteger(record.configVersion) || record.configVersion < 1) throw new TypeError('role configVersion is invalid')
    if (typeof record.configFingerprint !== 'string' || !record.configFingerprint) throw new TypeError('role configFingerprint is invalid')
    if (typeof record.effectivePreset !== 'string' || !record.effectivePreset) throw new TypeError('role effectivePreset is invalid')
    if (record.workspaceId !== null && typeof record.workspaceId !== 'string') throw new TypeError('role workspaceId is invalid')
    if (typeof record.workspace !== 'string' || !record.workspace) throw new TypeError('role workspace is invalid')
    if (typeof record.createdAt !== 'string' || typeof record.updatedAt !== 'string') throw new TypeError('role timestamps are invalid')
    let normalized
    try {
      normalized = normalizeRoleSnapshot(record.config)
    } catch (error) {
      throw new TypeError(`role config snapshot is invalid: ${error?.message || error}`)
    }
    const fingerprint = roleConfigFingerprint(normalized)
    if (fingerprint !== record.configFingerprint) throw new TypeError('role config snapshot does not match its fingerprint')
    if (record.display !== undefined) normalizeRoleDisplay(record.display)
    if (record.retiredSessions !== undefined) {
      if (!Array.isArray(record.retiredSessions)) throw new TypeError('role retiredSessions must be an array')
      for (const retired of record.retiredSessions) {
        if (!retired || typeof retired !== 'object' || optionalSessionId(retired.sessionId) !== retired.sessionId
          || !Number.isSafeInteger(retired.configVersion) || retired.configVersion < 1
          || typeof retired.configFingerprint !== 'string' || typeof retired.retiredAt !== 'string') {
          throw new TypeError('role retiredSessions entry is invalid')
        }
      }
    }
    roleIds.add(roleId)
    sessionIds.add(sessionId)
  }
  return value
}

export function resolveRoleStateFile(config = {}, taskFile) {
  if (typeof config.roleStateFile === 'string' && config.roleStateFile.trim()) {
    return path.resolve(config.roleStateFile.trim())
  }
  const base = typeof taskFile === 'string' && taskFile.trim() ? path.resolve(taskFile.trim()) : defaultStateFile()
  return path.join(path.dirname(base), 'role-sessions.json')
}

function withFileLock(file, operation) {
  const previous = locks.get(file) || Promise.resolve()
  const current = previous.then(operation, operation)
  const settled = current.then(() => undefined, () => undefined)
  locks.set(file, settled)
  return current.finally(() => {
    if (locks.get(file) === settled) locks.delete(file)
  })
}

async function readState(file) {
  try {
    return validateRoleState(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return { version: FORMAT_VERSION, roles: [] }
  }
}

async function writeState(file, state) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

async function resolveRolePreset(ctx, preferred) {
  const presets = hostService(ctx, 'agentPresets')
  if (typeof presets?.resolve !== 'function') throw new Error('DSH agentPresets service is unavailable')
  const wanted = typeof preferred === 'string' && preferred.trim() ? preferred.trim() : ROLE_DEFAULT_PRESET
  const candidates = [...new Set([wanted, ROLE_DEFAULT_PRESET])]
  for (const id of candidates) {
    try {
      const result = await presets.resolve(id)
      if (result && result.id === id && !result.broken) return id
    } catch {}
  }
  throw new Error(`role preset ${wanted} is unavailable and no ${ROLE_DEFAULT_PRESET} fallback exists`)
}

async function canonicalRepoPath(repoPath) {
  if (!path.isAbsolute(repoPath)) throw new TypeError('role snapshot repoPath must be an absolute path')
  let canonical
  try {
    canonical = await realpath(repoPath)
  } catch (error) {
    throw new TypeError(`role snapshot repoPath is unavailable: ${error?.message || error}`)
  }
  if (!(await stat(canonical)).isDirectory()) throw new TypeError('role snapshot repoPath must point to a directory')
  return canonical
}

async function prepareSnapshot(raw) {
  const normalized = normalizeRoleSnapshot(raw)
  const snapshot = { ...normalized, repoPath: await canonicalRepoPath(normalized.repoPath) }
  const fingerprint = roleConfigFingerprint(snapshot)
  return { snapshot, fingerprint }
}

async function workspaceForRepo(ctx, repoPath) {
  const registry = hostService(ctx, 'workspaceRegistry')
  if (typeof registry?.resolveByPath === 'function') {
    try {
      const workspace = await registry.resolveByPath(repoPath)
      if (workspace && typeof workspace.id === 'string' && workspace.id
        && typeof workspace.path === 'string' && workspace.path) {
        return { workspaceId: workspace.id, workspace: workspace.path }
      }
    } catch {}
  }
  return { workspaceId: null, workspace: repoPath }
}

async function applyRoleModel(ctx, agent, snapshot) {
  if (!snapshot.provider || !snapshot.model) return { applied: false }
  const current = agent.model?.current?.()
  if (current?.provider === snapshot.provider && current?.model === snapshot.model) {
    return { applied: true, provider: current.provider, model: current.model, ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}) }
  }
  if (typeof agent.model?.select !== 'function' || typeof agent.model?.current !== 'function') {
    throw new Error('role agent does not expose session-local model selection')
  }
  const llm = hostService(ctx, 'llm')
  const reasoningEffort = typeof current?.reasoningEffort === 'string' && current.reasoningEffort ? current.reasoningEffort : 'max'
  if (typeof llm?.resolveCallConfig === 'function') {
    let resolved
    try {
      resolved = await llm.resolveCallConfig({ provider: snapshot.provider, model: snapshot.model, reasoningEffort })
    } catch (error) {
      throw new Error(`role model configuration could not resolve: ${error?.message || error}`)
    }
    if (resolved?.provider !== snapshot.provider || resolved?.model !== snapshot.model || resolved?.reasoningEffort !== reasoningEffort) {
      throw new Error('role model configuration did not resolve to the selected provider, model, and reasoning depth')
    }
  }
  agent.model.select({ provider: snapshot.provider, model: snapshot.model, reasoningEffort })
  const actual = agent.model.current()
  if (!actual || actual.provider !== snapshot.provider || actual.model !== snapshot.model) {
    throw new Error('role agent did not retain the selected model')
  }
  return { applied: true, provider: actual.provider, model: actual.model, ...(actual.reasoningEffort ? { reasoningEffort: actual.reasoningEffort } : {}) }
}

async function canonicalLocationPath(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  let resolved = path.resolve(value.trim())
  try {
    resolved = await realpath(resolved)
  } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function assertRoleSessionLocation(ctx, sessionId, agent, repoPath, expectedWorkspace = {}) {
  const locations = []
  const workingDirectory = hostService(ctx, 'workingDirectory')
  let cwd
  if (typeof workingDirectory?.get === 'function' && agent?.session) {
    try {
      cwd = workingDirectory.get(agent.session)
    } catch {}
  }
  if (typeof cwd !== 'string' || !cwd.trim()) cwd = agent?.session?.header?.cwd
  if (typeof cwd === 'string' && cwd.trim()) locations.push(cwd)
  const registry = hostService(ctx, 'workspaceRegistry')
  const memberships = []
  try {
    const rows = typeof registry?.list === 'function' ? registry.list() : []
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (Array.isArray(row?.sessionIds) && row.sessionIds.includes(sessionId)) {
          memberships.push({ id: typeof row?.id === 'string' ? row.id : undefined, path: row?.path })
          if (typeof row?.path === 'string' && row.path.trim()) locations.push(row.path)
        }
      }
    }
  } catch {}
  const unique = [...new Set(locations)]
  if (!unique.length) {
    throw new Error(`role session ${sessionId} has no verifiable workspace/cwd; refusing to bind repoPath ${repoPath}`)
  }
  const allowed = new Set()
  const expectedRepo = await canonicalLocationPath(repoPath)
  if (expectedRepo) allowed.add(expectedRepo)
  if (typeof expectedWorkspace.path === 'string' && expectedWorkspace.path.trim()) {
    const expectedWorkspacePath = await canonicalLocationPath(expectedWorkspace.path)
    if (expectedWorkspacePath) allowed.add(expectedWorkspacePath)
  }
  if (typeof expectedWorkspace.workspaceId === 'string' && expectedWorkspace.workspaceId
    && memberships.some(member => member.id !== expectedWorkspace.workspaceId)) {
    throw new Error(`role session ${sessionId} workspace membership does not match repoPath ${repoPath}`)
  }
  for (const location of unique) {
    const canonical = await canonicalLocationPath(location)
    if (!canonical || !allowed.has(canonical)) {
      throw new Error(`role session ${sessionId} workspace/cwd ${location} does not match repoPath ${repoPath}`)
    }
  }
  return true
}

async function activateRoleAgent(ctx, { sessionId, workspaceId, workspace, effectivePreset, snapshot, verifyLocation = false }) {
  const controller = hostService(ctx, 'sessionController')
  if (typeof controller?.resolveAgent !== 'function' || typeof controller?.create !== 'function') {
    throw new Error('DSH sessionController create/resolveAgent APIs are unavailable')
  }
  const registry = hostService(ctx, 'workspaceRegistry')
  let unarchived = false
  if (Array.isArray(registry?.archivedSessionIds) && registry.archivedSessionIds.includes(sessionId)) {
    const workspaceController = hostService(ctx, 'workspaceController')
    if (typeof workspaceController?.unarchiveSession !== 'function') {
      throw new Error('DSH workspaceController.unarchiveSession is unavailable')
    }
    await workspaceController.unarchiveSession({ sessionId })
    unarchived = true
  }
  let agent
  let started = false
  let resolved
  try {
    resolved = await controller.resolveAgent(sessionId)
  } catch (error) {
    throw new Error(`sessionController.resolveAgent failed for ${sessionId}: ${error?.message || error}`)
  }
  if (resolved?.error) {
    if (resolved.error.code !== 'session/not-found') {
      const error = new Error(resolved.error.message || `sessionController.resolveAgent failed for ${sessionId}`)
      if (resolved.error.code) error.code = resolved.error.code
      throw error
    }
  } else if (resolved?.agent) {
    agent = resolved.agent
  }
  if (!agent) {
    const request = { sessionId, agentPreset: effectivePreset, ...(workspaceId ? { workspaceId } : { cwd: workspace }) }
    const created = await controller.create(request)
    if (created?.sessionId !== sessionId || created.agentPreset !== effectivePreset) {
      throw new Error(`sessionController.create did not confirm the requested ${effectivePreset} role session`)
    }
    started = true
    const again = await controller.resolveAgent(sessionId)
    if (again?.error) {
      const error = new Error(again.error.message || `role session ${sessionId} could not be resolved after creation`)
      if (again.error.code) error.code = again.error.code
      throw error
    }
    if (!again?.agent) throw new Error(`sessionController.resolveAgent(${sessionId}) returned an invalid result`)
    agent = again.agent
  }
  if (!agent || agent.id !== sessionId || typeof agent.followup !== 'function') {
    throw new Error(`role session ${sessionId} has no live agent`)
  }
  const presets = hostService(ctx, 'agentPresets')
  if (typeof presets?.composedPreset === 'function') {
    const actualPreset = presets.composedPreset(agent.ctx)
    if (actualPreset !== effectivePreset) {
      throw new Error(`role session ${sessionId} is not mounted with ${effectivePreset}`)
    }
  }
  if (verifyLocation) await assertRoleSessionLocation(ctx, sessionId, agent, snapshot.repoPath, { workspaceId, workspace })
  const model = await applyRoleModel(ctx, agent, snapshot)
  return { agent, started, unarchived, model }
}

function receipt(record, extras = {}) {
  return {
    roleId: record.roleId,
    sessionId: record.sessionId,
    configVersion: record.configVersion,
    configFingerprint: record.configFingerprint,
    config: clone(record.config),
    effectivePreset: record.effectivePreset,
    workspaceId: record.workspaceId,
    workspace: record.workspace,
    policy: ROLE_CONFIG_POLICY.id,
    ...(record.display ? { display: clone(record.display) } : {}),
    ...extras,
  }
}

export function createRoleSessionService(ctx, config = {}, deps = {}) {
  const stateFile = resolveRoleStateFile(config, deps.taskFile)

  async function ensure(args) {
    const roleId = roleIdOf(args?.roleId)
    const inputSessionId = optionalSessionId(args?.sessionId)
    const display = normalizeRoleDisplay(args?.display)
    const { snapshot, fingerprint } = await prepareSnapshot(snapshotInput(args))
    return withFileLock(stateFile, async () => {
      const state = await readState(stateFile)
      const now = new Date().toISOString()
      const existing = state.roles.find(record => record.roleId === roleId)
      if (!existing) {
        const effectivePreset = await resolveRolePreset(ctx, snapshot.preset)
        const sessionId = inputSessionId || `session-${randomUUID()}`
        if (state.roles.some(record => record.sessionId === sessionId
          || (Array.isArray(record.retiredSessions) && record.retiredSessions.some(item => item.sessionId === sessionId)))) {
          throw new Error(`sessionId ${sessionId} is already assigned to a role record`)
        }
        const workspace = await workspaceForRepo(ctx, snapshot.repoPath)
        const activation = await activateRoleAgent(ctx, {
          sessionId, workspaceId: workspace.workspaceId, workspace: workspace.workspace, effectivePreset, snapshot,
          verifyLocation: Boolean(inputSessionId),
        })
        const record = {
          roleId, sessionId, configVersion: 1, configFingerprint: fingerprint, config: snapshot,
          effectivePreset, workspaceId: workspace.workspaceId, workspace: workspace.workspace,
          ...(display ? { display } : {}),
          createdAt: now, updatedAt: now, retiredSessions: [],
        }
        state.roles.push(record)
        await writeState(stateFile, state)
        if (activation.started && !inputSessionId) await applyRoleDisplayTitle(ctx, sessionId, display, snapshot, roleId)
        return receipt(record, {
          created: true, reused: false, configChanged: false, sessionRolledOver: false,
          sessionStarted: activation.started, unarchived: activation.unarchived,
          restored: activation.started || activation.unarchived,
          ...(activation.model?.applied ? { model: activation.model } : {}),
        })
      }
      if (inputSessionId && inputSessionId !== existing.sessionId) {
        throw new Error(`role ${roleId} is already bound to ${existing.sessionId}`)
      }
      let configChanged = false
      let rolledOver = false
      let previousSessionId
      let effectivePreset = existing.effectivePreset
      if (existing.configFingerprint !== fingerprint) {
        effectivePreset = await resolveRolePreset(ctx, snapshot.preset)
        const structural = existing.config.preset !== snapshot.preset
          || existing.config.repoPath !== snapshot.repoPath
          || existing.effectivePreset !== effectivePreset
        configChanged = true
        if (structural) {
          previousSessionId = existing.sessionId
          existing.retiredSessions = Array.isArray(existing.retiredSessions) ? existing.retiredSessions : []
          existing.retiredSessions.push({
            sessionId: existing.sessionId, configVersion: existing.configVersion,
            configFingerprint: existing.configFingerprint, retiredAt: now, reason: 'config-structural-change',
          })
          if (existing.retiredSessions.length > MAX_RETIRED_SESSIONS) {
            existing.retiredSessions = existing.retiredSessions.slice(-MAX_RETIRED_SESSIONS)
          }
          existing.sessionId = `session-${randomUUID()}`
          const workspace = await workspaceForRepo(ctx, snapshot.repoPath)
          existing.workspaceId = workspace.workspaceId
          existing.workspace = workspace.workspace
          rolledOver = true
        }
        existing.config = snapshot
        existing.configFingerprint = fingerprint
        existing.effectivePreset = effectivePreset
        existing.configVersion += 1
      }
      const activation = await activateRoleAgent(ctx, {
        sessionId: existing.sessionId, workspaceId: existing.workspaceId, workspace: existing.workspace,
        effectivePreset, snapshot: existing.config,
        verifyLocation: Boolean(inputSessionId),
      })
      existing.updatedAt = new Date().toISOString()
      await writeState(stateFile, state)
      if (rolledOver && activation.started) await applyRoleDisplayTitle(ctx, existing.sessionId, existing.display, existing.config, roleId)
      return receipt(existing, {
        created: false, reused: true, configChanged, sessionRolledOver: rolledOver,
        sessionStarted: activation.started, unarchived: activation.unarchived,
        restored: activation.started || activation.unarchived,
        ...(previousSessionId ? { previousSessionId } : {}),
        ...(activation.model?.applied ? { model: activation.model } : {}),
      })
    })
  }

  async function create(args) {
    const roleId = roleIdOf(args?.roleId)
    const inputSessionId = optionalSessionId(args?.sessionId)
    const display = normalizeRoleDisplay(args?.display)
    const { snapshot, fingerprint } = await prepareSnapshot(snapshotInput(args))
    return withFileLock(stateFile, async () => {
      const state = await readState(stateFile)
      if (state.roles.some(record => record.roleId === roleId)) {
        throw new Error(`role ${roleId} already exists; use ensure to reuse it`)
      }
      const effectivePreset = await resolveRolePreset(ctx, snapshot.preset)
      const sessionId = inputSessionId || `session-${randomUUID()}`
      if (state.roles.some(record => record.sessionId === sessionId
        || (Array.isArray(record.retiredSessions) && record.retiredSessions.some(item => item.sessionId === sessionId)))) {
        throw new Error(`sessionId ${sessionId} is already assigned to a role record`)
      }
      const workspace = await workspaceForRepo(ctx, snapshot.repoPath)
      const activation = await activateRoleAgent(ctx, {
        sessionId, workspaceId: workspace.workspaceId, workspace: workspace.workspace, effectivePreset, snapshot,
        verifyLocation: Boolean(inputSessionId),
      })
      const now = new Date().toISOString()
      const record = {
        roleId, sessionId, configVersion: 1, configFingerprint: fingerprint, config: snapshot,
        effectivePreset, workspaceId: workspace.workspaceId, workspace: workspace.workspace,
        ...(display ? { display } : {}),
        createdAt: now, updatedAt: now, retiredSessions: [],
      }
      state.roles.push(record)
      await writeState(stateFile, state)
      if (activation.started && !inputSessionId) await applyRoleDisplayTitle(ctx, sessionId, display, snapshot, roleId)
      return receipt(record, {
        created: true, reused: false, configChanged: false, sessionRolledOver: false,
        sessionStarted: activation.started, unarchived: activation.unarchived,
        restored: activation.started || activation.unarchived,
        ...(activation.model?.applied ? { model: activation.model } : {}),
      })
    })
  }

  async function restore(args) {
    const roleId = roleIdOf(args?.roleId)
    const inputSessionId = optionalSessionId(args?.sessionId)
    return withFileLock(stateFile, async () => {
      const state = await readState(stateFile)
      const record = state.roles.find(item => item.roleId === roleId)
      if (!record) throw new Error(`unknown role: ${roleId}`)
      if (inputSessionId && inputSessionId !== record.sessionId) {
        throw new Error(`role ${roleId} is bound to ${record.sessionId}`)
      }
      const activation = await activateRoleAgent(ctx, {
        sessionId: record.sessionId, workspaceId: record.workspaceId, workspace: record.workspace,
        effectivePreset: record.effectivePreset, snapshot: record.config,
        verifyLocation: Boolean(inputSessionId),
      })
      record.updatedAt = new Date().toISOString()
      await writeState(stateFile, state)
      return receipt(record, {
        created: false, reused: true, configChanged: false, sessionRolledOver: false,
        sessionStarted: activation.started, unarchived: activation.unarchived, restored: true,
        ...(activation.model?.applied ? { model: activation.model } : {}),
      })
    })
  }

  async function get(roleId) {
    const id = roleIdOf(roleId)
    const state = await withFileLock(stateFile, () => readState(stateFile))
    return state.roles.find(record => record.roleId === id) || null
  }

  async function list() {
    const state = await withFileLock(stateFile, () => readState(stateFile))
    return state.roles
  }

  function describe() {
    return describeSessionApi().roleSessions
  }

  return {
    ensure, create, restore, get, list, describe, stateFile,
    version: describeSessionApi().roleSessions.version,
    displayMetadata: describeSessionApi().roleSessions.displayMetadata,
  }
}
