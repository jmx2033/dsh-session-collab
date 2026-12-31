import path from 'node:path'
import os from 'node:os'
import { realpathSync } from 'node:fs'
import { normalizeAccessControl } from './collaboration.js'
import { ACTIVE_TASK_STATES } from './store.js'

const TASK_STATUSES = new Set(['queued', 'dispatching', 'dispatched', 'delivery-unknown', 'completed', 'cancelled', 'stopped', 'failed'])
const READ_TOOLS = new Set(['read', 'read_image'])
const SEARCH_TOOLS = new Set(['grep', 'glob', 'ops_grep', 'ops_glob'])
const MUTATION_TOOLS = new Set(['write', 'edit'])
const CONFIG_FILES = new Set([
  '.editorconfig', '.gitattributes', '.gitignore', '.npmrc', '.yarnrc', '.yarnrc.yml',
  'bun.lock', 'bun.lockb', 'lerna.json', 'nx.json', 'package-lock.json', 'package.json',
  'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'turbo.json', 'tsconfig.json', 'yarn.lock',
])
const CONFIG_DIRECTORIES = new Set(['.dsh', '.github', '.husky', '.vscode'])
const REFERENCE_DENY_DIRS = new Set([
  '.git', '.dsh', '.ssh', '.aws', '.gnupg', 'sessions', 'profiles', 'credentials', 'secrets',
])
const REFERENCE_DENY_FILES = new Set([
  '.env', '.netrc', '.npmrc', '.pypirc', '.git-credentials', 'credentials', 'credentials.json',
  'secrets', 'secrets.json', 'auth.json', 'cookies', 'cookies.txt', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  'login data', 'login data for account',
])
const REFERENCE_DENY_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.kdbx', '.ppk'])
const ALL_AGENT_INSTALLATIONS = (globalThis[Symbol.for('dsh-session-collab.write-safety.installations')] ??= new WeakMap())
const KNOWN_COLLAB_TARGETS = (globalThis[Symbol.for('dsh-session-collab.write-safety.known-targets')] ??= new Set())
const DISPOSE_IDLE_TIMEOUT_MS = 30_000

async function waitForIdle(agent, timeoutMs) {
  let timer
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) })
  try {
    return await Promise.race([
      Promise.resolve().then(() => agent.whenIdle()).then(() => true, () => false),
      timeout,
    ])
  } finally {
    clearTimeout(timer)
  }
}

function pathIsAbsolute(value) {
  return path.isAbsolute(value) || path.win32.isAbsolute(value)
}

function canonicalPath(value) {
  const normalized = path.normalize(value)
  try {
    return realpathSync.native(normalized)
  } catch {}
  const parent = path.dirname(normalized)
  if (parent === normalized) return normalized
  return path.join(canonicalPath(parent), path.basename(normalized))
}

function normalizedAbsolute(value, name) {
  if (typeof value !== 'string' || !value.trim() || !pathIsAbsolute(value)) {
    throw new TypeError(`${name} must be an absolute path`)
  }
  return canonicalPath(path.normalize(value))
}

function foldPath(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved
}

function relativePath(root, target) {
  return path.relative(foldPath(root), foldPath(target))
}

function containsPath(root, target) {
  const relative = relativePath(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function safeScopeSegments(scope) {
  if (typeof scope !== 'string' || !scope.trim() || scope.includes('\0')) {
    throw new TypeError('writeScopes entries must be non-empty relative paths')
  }
  const slashPath = scope.trim().replaceAll('\\', '/')
  if (slashPath.startsWith('/') || /^[a-z]:/i.test(slashPath) || slashPath.startsWith('//')) {
    throw new TypeError(`write scope must be repo-relative: ${scope}`)
  }
  const segments = slashPath.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes(':'))) {
    throw new TypeError(`write scope is not a normalized relative path: ${scope}`)
  }
  if (isProtectedRelative(segments.join('/'))) {
    throw new TypeError(`write scope is protected shared configuration or repository metadata: ${scope}`)
  }
  return segments
}

function isProtectedRelative(relative) {
  const segments = relative.replaceAll('\\', '/').split('/').filter(Boolean)
  const folded = segments.map(segment => segment.toLocaleLowerCase('en-US'))
  const base = folded.at(-1) || ''
  return folded.includes('.git')
    || folded.some(segment => CONFIG_DIRECTORIES.has(segment))
    || CONFIG_FILES.has(base)
    || /^tsconfig(?:\..+)?\.json$/.test(base)
    || /^package(?:-lock)?\.json$/.test(base)
}

function resolveScopes(task, scopes) {
  const root = normalizedAbsolute(task.repoPath, 'repoPath')
  return scopes.map(scope => {
    const absolute = path.resolve(root, ...safeScopeSegments(scope))
    if (!containsPath(root, absolute) || foldPath(root) === foldPath(absolute)) {
      throw new TypeError(`write scope must stay below repoPath: ${scope}`)
    }
    return { relative: scope.replaceAll('\\', '/'), absolute }
  })
}

export function normalizeWriteAccess({ repoPath, accessMode, writeScopes } = {}) {
  const root = normalizedAbsolute(repoPath, 'repoPath')
  const access = normalizeAccessControl(accessMode, writeScopes)
  resolveScopes({ repoPath: root }, access.writeScopes)
  return access
}

function reviewTask(task) {
  if (task.origin === 'spawn') return false
  if (task.taskKind === 'review') return true
  if (task.taskKind !== undefined) return false
  const review = task.review
  return Boolean(review && !review.existingSession
    && typeof review.preset === 'string' && review.preset.trim()
    && review.provider && review.model
    && ['max', 'xhigh', 'high', 'medium', 'low', 'off'].includes(review.reasoningEffort))
}

function taskAccess(task) {
  if (reviewTask(task)) return normalizeWriteAccess({ repoPath: task.repoPath, accessMode: 'read', writeScopes: [] })
  return normalizeWriteAccess({
    repoPath: task.repoPath,
    accessMode: task.accessMode,
    writeScopes: task.writeScopes ?? [],
  })
}

function taskPolicy(tasks, agentId) {
  if (!Array.isArray(tasks)) return { kind: 'unknown' }
  const matching = tasks.filter(task => task?.targetSessionId === agentId)
  if (matching.some(task => typeof task.status !== 'string' || !TASK_STATUSES.has(task.status))) return { kind: 'unknown' }
  const active = matching.filter(task => ACTIVE_TASK_STATES.has(task.status) && !(typeof task.acknowledgedAt === 'string' && task.acknowledgedAt))
  if (active.length > 1) return { kind: 'unknown' }
  if (active.length === 1) {
    const task = active[0]
    try {
      return { kind: 'active', task, ...taskAccess(task) }
    } catch {
      return { kind: 'unknown' }
    }
  }
  return { kind: 'none' }
}

function policyIsRelevant(policy) {
  return policy.kind !== 'none'
}

function denial(reason) {
  return { reason: `session-collab write safety: ${reason}` }
}

function resolveTaskPath(ctx, exec, field = 'file_path', fallback) {
  return Promise.resolve().then(async () => {
    const requested = typeof exec.arguments?.[field] === 'string' && exec.arguments[field].trim()
      ? exec.arguments[field]
      : fallback
    if (typeof requested !== 'string' || !requested.trim()) throw new Error(`${field} is required`)
    const fs = hostService(ctx, 'fs')
    const workingDirectory = hostService(ctx, 'workingDirectory')
    if (typeof fs?.resolve !== 'function' || typeof fs?.processPath !== 'function') {
      throw new Error('Host filesystem path resolution is unavailable')
    }
    const cwd = exec.agent && typeof workingDirectory?.ensure === 'function'
      ? await workingDirectory.ensure(exec.agent, exec.signal)
      : undefined
    const target = await fs.resolve(requested, {
      ...(cwd !== undefined ? { cwd } : {}),
      signal: exec.signal,
    })
    const actual = await fs.processPath(target)
    return normalizedAbsolute(actual, 'Host-resolved target')
  })
}

function repoReadPathAllowed(task, actualPath) {
  const root = normalizedAbsolute(task.repoPath, 'repoPath')
  if (!containsPath(root, actualPath) || foldPath(root) === foldPath(actualPath)) return false
  const relative = path.relative(foldPath(root), foldPath(actualPath))
  return !relative.split(path.sep).some(segment => segment.toLocaleLowerCase('en-US') === '.git')
}

function hasGitSegment(value) {
  return value.split(/[\\/]/).some(segment => segment.toLocaleLowerCase('en-US') === '.git')
}

function forbiddenReferenceSegments(value) {
  return value.split(/[\\/]/).filter(Boolean).map(segment => segment.toLocaleLowerCase('en-US'))
}

function referenceRootAllowed(absolute) {
  const { root } = path.parse(absolute)
  if (foldPath(absolute) === foldPath(root)) return false
  if (forbiddenReferenceSegments(absolute).some(segment => REFERENCE_DENY_DIRS.has(segment))) return false
  const home = canonicalPath(os.homedir())
  const dshHome = canonicalPath(process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'))
  if (containsPath(absolute, home) || containsPath(absolute, dshHome)) return false
  return true
}

function configuredReferenceRoots(task) {
  const roots = []
  for (const value of Array.isArray(task?.readOnlyReferenceRoots) ? task.readOnlyReferenceRoots : []) {
    try {
      if (typeof value !== 'string' || !value.trim() || !pathIsAbsolute(value.trim())) continue
      const absolute = normalizedAbsolute(value.trim(), 'readOnlyReferenceRoots')
      if (!referenceRootAllowed(absolute)) continue
      roots.push(absolute)
    } catch {}
  }
  return roots
}

function referenceRelativeAllowed(relative) {
  const segments = relative.split(path.sep).filter(Boolean).map(segment => segment.toLocaleLowerCase('en-US'))
  if (segments.some(segment => REFERENCE_DENY_DIRS.has(segment))) return false
  const base = segments.at(-1) || ''
  if (!base || REFERENCE_DENY_FILES.has(base) || /^\.env(?:\.|$)/.test(base)) return false
  return !REFERENCE_DENY_EXTENSIONS.has(path.extname(base))
}

function referencePathAllowed(task, actualPath, { allowRoot = false } = {}) {
  for (const root of configuredReferenceRoots(task)) {
    if (!containsPath(root, actualPath)) continue
    if (foldPath(root) === foldPath(actualPath)) {
      if (allowRoot) return true
      continue
    }
    const relative = path.relative(foldPath(root), foldPath(actualPath))
    if (referenceRelativeAllowed(relative)) return true
  }
  return false
}

function readPathAllowed(task, actualPath) {
  return repoReadPathAllowed(task, actualPath) || referencePathAllowed(task, actualPath)
}

function searchPathAllowed(task, actualPath) {
  const root = normalizedAbsolute(task.repoPath, 'repoPath')
  if (containsPath(root, actualPath)) {
    const relative = path.relative(foldPath(root), foldPath(actualPath))
    if (!relative.split(path.sep).some(segment => segment.toLocaleLowerCase('en-US') === '.git')) return true
  }
  return referencePathAllowed(task, actualPath, { allowRoot: true })
}

function actualPathAllowed(task, actualPath) {
  if (!repoReadPathAllowed(task, actualPath)) return false
  const root = normalizedAbsolute(task.repoPath, 'repoPath')
  const relative = path.relative(foldPath(root), foldPath(actualPath))
  return !isProtectedRelative(relative)
}

function writePathAllowed(task, actualPath) {
  if (!actualPathAllowed(task, actualPath)) return false
  const scopes = resolveScopes(task, taskAccess(task).writeScopes)
  return scopes.some(scope => containsPath(scope.absolute, actualPath))
}

function decideTool(exec, policy, actualPath) {
  if (policy.kind === 'none') return undefined
  if (exec.name === 'collab_status') return undefined
  if (policy.kind !== 'active') return denial('task state is unknown; execution is denied')
  if (exec.name === 'working_directory' || exec.name === 'todo_write') return undefined
  if (['collab_progress', 'collab_finish'].includes(exec.name)) {
    return exec.arguments?.taskId === policy.task.id
      ? undefined
      : denial(`collaboration task ID does not match the active task; pass taskId "${policy.task.id}" (include the full collab- prefix)`)
  }
  if (MUTATION_TOOLS.has(exec.name)) {
    if (policy.accessMode !== 'write') return denial('task is read-only; write authorization is required')
    if (!actualPath) return denial('Host-resolved file path is unavailable')
    if (!actualPathAllowed(policy.task, actualPath)) return denial('Host-resolved path is outside repoPath or is protected')
    if (!writePathAllowed(policy.task, actualPath)) return denial('Host-resolved path is outside the explicit writeScopes')
    return undefined
  }
  if (READ_TOOLS.has(exec.name)) {
    if (!actualPath) return denial('Host-resolved file path is unavailable')
    if (!readPathAllowed(policy.task, actualPath)) return denial('Host-resolved path is outside repoPath')
    return undefined
  }
  if (SEARCH_TOOLS.has(exec.name)) {
    if (!actualPath) return denial('Host-resolved search path is unavailable')
    if (!searchPathAllowed(policy.task, actualPath)) return denial('Host-resolved search path is outside repoPath or is .git')
    return undefined
  }
  // 其余工具（shell/脚本/技能/MCP/Godot/新工具等）全部放行：只读约束靠 write/edit 硬校验维持。
  return undefined
}

function latestPolicyFrom(tasks, agentId) {
  return taskPolicy(tasks, agentId)
}

function hostService(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]
  } catch {
    return undefined
  }
}

function hostRootContext(ctx) {
  const bySymbol = ctx?.[Symbol.for('cordis.root')]
  if (bySymbol && typeof bySymbol.on === 'function') return bySymbol
  try {
    const byProperty = ctx?.root
    if (byProperty && typeof byProperty.on === 'function') return byProperty
  } catch {}
  return ctx
}

export async function installWriteSafetyGuard(ctx, { listTasks } = {}) {
  if (typeof listTasks !== 'function') throw new TypeError('listTasks must be a function')
  if (typeof ctx?.on !== 'function' || !ctx.tools) throw new TypeError('Host context must provide event and tools services')

  const eventCtx = hostRootContext(ctx)
  const registryKey = eventCtx
  const previous = ALL_AGENT_INSTALLATIONS.get(registryKey)
  // 监听器挂在宿主 root 上，使旧实例在 HMR 卸载等待期间仍能计算策略；
  // 否则插件 fiber 释放会先移除监听器，旧守卫对一切工具报 task state is unknown。
  // 注册表也以 root 为键：HMR 每次产生新的插件 ctx，只有 root 稳定可跨实例找到旧守卫。

  const knownTargets = KNOWN_COLLAB_TARGETS
  const installations = new Map()
  const policiesByExecution = new WeakMap()
  const resolvedPathsByExecution = new WeakMap()
  const boundTasks = new WeakMap()
  const pathLeases = new Map()
  let disposed = false
  let draining = false

  async function readTasks() {
    const tasks = await listTasks()
    if (!Array.isArray(tasks)) throw new TypeError('TaskStore listTasks did not return an array')
    for (const task of tasks) if (typeof task?.targetSessionId === 'string') knownTargets.add(task.targetSessionId)
    return tasks
  }

  function installAgent(agent) {
    if (disposed) throw new Error('session-collab write safety is disposed')
    const agentId = agent?.id
    if (typeof agentId !== 'string' || !agentId) throw new TypeError('write safety requires an Agent with an id')
    const existing = installations.get(agentId)
    if (existing?.agent === agent) return
    if (existing) {
      existing.disposeGuard?.()
      installations.delete(agentId)
    }
    if (!agent.ctx?.tools || typeof agent.ctx.tools.guard !== 'function') {
      throw new Error(`Agent ${agentId} has no scoped tools.guard context`)
    }
    const installation = { agent, disposeGuard: undefined, lastPolicy: undefined }
    installation.disposeGuard = agent.ctx.tools.guard(exec => {
      if (exec.agent?.id !== agentId) return undefined
      const policy = policiesByExecution.get(exec) ?? installation.lastPolicy
      if (!policy) return denial('task state is unknown; execution is denied')
      return decideTool(exec, policy, resolvedPathsByExecution.get(exec))
    })
    installations.set(agentId, installation)
  }

  async function freshPolicy(agentId) {
    try {
      const tasks = await readTasks()
      return latestPolicyFrom(tasks, agentId)
    } catch {
      return knownTargets.has(agentId) ? { kind: 'unknown' } : { kind: 'none' }
    }
  }

  async function ensureAgent(agent) {
    if (disposed) throw new Error('write safety is disposed')
    const policy = await freshPolicy(agent?.id)
    if (disposed) throw new Error('write safety is disposed')
    if (policy.kind !== 'active') {
      throw new Error(`Agent ${agent?.id || '(unknown)'} has no unique active collaboration task`)
    }
    installAgent(agent)
    return {
      taskId: policy.task.id,
      accessMode: policy.accessMode,
      writeScopes: [...policy.writeScopes],
    }
  }

  async function withPathLease(actualPath, operation) {
    const key = foldPath(actualPath)
    const previous = pathLeases.get(key) || Promise.resolve()
    let release
    const current = new Promise(resolve => { release = resolve })
    const tail = previous.then(() => current)
    pathLeases.set(key, tail)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (pathLeases.get(key) === tail) pathLeases.delete(key)
    }
  }

  const disposeCreated = eventCtx.on('agent/created', async ({ agent }) => {
    if (disposed) return
    const policy = await freshPolicy(agent?.id)
    if (disposed) return
    if (policyIsRelevant(policy)) installAgent(agent)
  }, { global: true })
  const disposeRemoved = eventCtx.on('agent/disposed', ({ agent }) => {
    const installation = installations.get(agent?.id)
    if (installation && (!agent || installation.agent === agent)) {
      installations.delete(agent.id)
      void Promise.resolve(installation.disposeGuard?.()).catch(() => {})
      if (draining && installations.size === 0) void cleanupAll()
    }
  }, { global: true })
  const disposePreExecute = eventCtx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec?.agent
    if (typeof agent?.id !== 'string') return next()
    const policy = await freshPolicy(agent.id)
    if (disposed) throw new Error('session-collab write safety is disposed')
    if (policyIsRelevant(policy)) installAgent(agent)
    if (installations.has(agent.id)) {
      policiesByExecution.set(exec, policy)
      installations.get(agent.id).lastPolicy = policy
      if (policy.kind === 'active') boundTasks.set(exec, policy.task.id)
      else boundTasks.delete(exec)
    } else {
      policiesByExecution.delete(exec)
      boundTasks.delete(exec)
    }

    const needsTaskPath = READ_TOOLS.has(exec.name) || MUTATION_TOOLS.has(exec.name) || SEARCH_TOOLS.has(exec.name)
    if (policy.kind === 'active' && needsTaskPath) {
      try {
        resolvedPathsByExecution.set(exec, await resolveTaskPath(
          ctx,
          exec,
          SEARCH_TOOLS.has(exec.name) ? 'path' : 'file_path',
          SEARCH_TOOLS.has(exec.name) ? '.' : undefined,
        ))
      } catch {
        resolvedPathsByExecution.delete(exec)
      }
    } else {
      resolvedPathsByExecution.delete(exec)
    }
    return next()
  }, { global: true })

  const disposeExecute = eventCtx.on('tools/execute', async (exec, next) => {
    const boundTaskId = boundTasks.get(exec)
    if (boundTaskId === undefined) return next()
    const agentId = exec?.agent?.id
    if (typeof agentId !== 'string') throw new Error('session-collab write safety: execution has no target agent')
    const policy = await freshPolicy(agentId)
    if (policy.kind !== 'active' || policy.task.id !== boundTaskId) {
      throw new Error('session-collab write safety: task authorization ended before execution')
    }
    policiesByExecution.set(exec, policy)
    const executing = installations.get(agentId)
    if (executing) executing.lastPolicy = policy
    if (READ_TOOLS.has(exec.name) || MUTATION_TOOLS.has(exec.name) || SEARCH_TOOLS.has(exec.name)) {
      resolvedPathsByExecution.set(exec, await resolveTaskPath(
        ctx,
        exec,
        SEARCH_TOOLS.has(exec.name) ? 'path' : 'file_path',
        SEARCH_TOOLS.has(exec.name) ? '.' : undefined,
      ))
    }
    const blocked = decideTool(exec, policy, resolvedPathsByExecution.get(exec))
    if (blocked) throw new Error(blocked.reason)
    const actualPath = resolvedPathsByExecution.get(exec)
    if (MUTATION_TOOLS.has(exec.name) && actualPath) {
      return withPathLease(actualPath, async () => {
        const latest = await freshPolicy(agentId)
        if (latest.kind !== 'active' || latest.task.id !== boundTaskId) {
          throw new Error('session-collab write safety: task authorization ended while waiting for the path lease')
        }
        policiesByExecution.set(exec, latest)
        const blockedAfterLease = decideTool(exec, latest, resolvedPathsByExecution.get(exec))
        if (blockedAfterLease) throw new Error(blockedAfterLease.reason)
        return next()
      })
    }
    return next()
  }, { global: true })

  async function checkFilesystemIntent(target, exec, next) {
    const agentId = exec?.agent?.id
    if (typeof agentId !== 'string') return next()
    const boundTaskId = boundTasks.get(exec)
    const policy = await freshPolicy(agentId)
    if (policy.kind === 'none') {
      if (boundTaskId !== undefined) {
        throw new Error('session-collab write safety: task authorization ended before filesystem mutation')
      }
      return next()
    }
    if (policy.kind !== 'active') {
      throw new Error('session-collab write safety: task state is unknown; filesystem mutation is denied')
    }
    if (boundTaskId !== undefined && policy.task.id !== boundTaskId) {
      throw new Error('session-collab write safety: task authorization changed before filesystem mutation')
    }
    if (policy.accessMode !== 'write') {
      throw new Error('session-collab write safety: no active write authorization for this filesystem mutation')
    }
    const fs = hostService(ctx, 'fs')
    if (typeof fs?.processPath !== 'function') {
      throw new Error('session-collab write safety: Host-resolved filesystem path is unavailable')
    }
    const actualPath = normalizedAbsolute(await fs.processPath(target), 'Host-resolved target')
    if (!writePathAllowed(policy.task, actualPath)) {
      throw new Error('session-collab write safety: Host-resolved path is outside explicit writeScopes or is protected')
    }
    return next()
  }

  const disposeIntents = [
    eventCtx.on('fs/write-intent', checkFilesystemIntent, { global: true }),
    eventCtx.on('fs/edit-intent', checkFilesystemIntent, { global: true }),
    eventCtx.on('fs/delete-intent', checkFilesystemIntent, { global: true }),
  ]

  try {
    await readTasks()
    const agents = typeof hostService(ctx, 'agents')?.list === 'function' ? hostService(ctx, 'agents').list() : []
    if (Array.isArray(agents)) {
      for (const agent of agents) {
        const policy = await freshPolicy(agent?.id)
        if (policyIsRelevant(policy)) installAgent(agent)
        const installation = installations.get(agent?.id)
        if (installation) installation.lastPolicy = policy
      }
    }
  } catch (error) {
    disposeCreated?.()
    disposeRemoved?.()
    disposePreExecute?.()
    disposeExecute?.()
    for (const remove of disposeIntents) remove?.()
    for (const installation of installations.values()) installation.disposeGuard?.()
    throw error
  }
  if (previous) {
    await previous.forceCleanup?.()
  }

  let disposePromise
  const cleanupAll = async () => {
    if (disposed) return
    disposed = true
    disposeCreated?.()
    disposeRemoved?.()
    disposePreExecute?.()
    disposeExecute?.()
    for (const remove of disposeIntents) remove?.()
    await Promise.allSettled([...installations.values()].map(({ disposeGuard }) => disposeGuard?.()))
    installations.clear()
    pathLeases.clear()
    if (ALL_AGENT_INSTALLATIONS.get(registryKey) === dispose) ALL_AGENT_INSTALLATIONS.delete(registryKey)
  }

  const dispose = async () => {
    if (disposed) return
    if (disposePromise) return disposePromise
    draining = true
    disposePromise = (async () => {
      const stalled = new Set()
      for (const [agentId, installation] of [...installations]) {
        const policy = await freshPolicy(agentId)
        if (!policyIsRelevant(policy)) continue
        const agent = installation.agent
        if (typeof agent?.whenIdle === 'function') {
          if (!await waitForIdle(agent, DISPOSE_IDLE_TIMEOUT_MS)) stalled.add(agentId)
        } else if (agent?.status === 'running') {
          throw new Error('session-collab write safety: cannot dispose while an active target agent is still running')
        }
      }
      if (stalled.size === 0) {
        await cleanupAll()
        return
      }
      for (const [agentId, installation] of [...installations]) {
        if (stalled.has(agentId)) continue
        await installation.disposeGuard?.()
        installations.delete(agentId)
      }
      ctx.logger?.warn?.(`session-collab write safety: target(s) ${[...stalled].join(', ')} did not become idle within ${DISPOSE_IDLE_TIMEOUT_MS}ms; keeping their guards until they stop`)
      for (const agentId of stalled) {
        const installation = installations.get(agentId)
        const agent = installation?.agent
        const wait = typeof agent?.whenIdle === 'function' ? Promise.resolve().then(() => agent.whenIdle()) : Promise.resolve()
        wait.then(async () => {
          const current = installations.get(agentId)
          if (!current) return
          await current.disposeGuard?.()
          installations.delete(agentId)
          if (installations.size === 0) await cleanupAll()
        }, () => {})
      }
    })()
    try {
      await disposePromise
    } catch (error) {
      disposePromise = undefined
      throw error
    }
  }
  dispose.forceCleanup = cleanupAll
  dispose.ensureAgent = ensureAgent
  ALL_AGENT_INSTALLATIONS.set(registryKey, dispose)
  return dispose
}
