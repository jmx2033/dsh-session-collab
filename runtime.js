import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { ACTIVE_TASK_STATES, TaskStore, defaultStateFile } from './store.js'
import { normalizeWriteAccess } from './write-safety.js'
import { collabRolePolicy, getBuiltinCollabRole } from './collab-roles.js'
import { withTargetSessionLease } from './archive.js'
import { normalizeTaskArtifacts, normalizeTaskChecks } from './session-api.js'
import { PLUGIN_VERSION } from './version.js'
import { resolveWorkspacePolicy } from './settings.js'
import {
  TRASH_MAX_ITEMS_PER_BATCH, classifyStaleFailure, normalizeCleanupScope, planArchiveCleanup,
} from './archive-cleanup.js'

function currentPluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || PLUGIN_VERSION
  } catch {
    return PLUGIN_VERSION
  }
}

const MAX_TEXT = 24_000
const PRIMARY_SESSION_PREFIX = 'session-'
const AUTONOMY_PROACTIVITY_LEVELS = new Set(['manual', 'low', 'normal', 'high'])

function normalizeAutonomyProactivity(value) {
  return AUTONOMY_PROACTIVITY_LEVELS.has(value) ? value : 'normal'
}

function normalizeAutonomyLimit(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function autonomyRequestKey(exec) {
  const candidates = [
    exec?.rootRequestId,
    exec?.rootRequest?.id,
    exec?.rootRequest?.requestId,
    exec?.agent?.phase?.turn,
    exec?.log?.turn,
    exec?.turnId,
    typeof exec?.turn === 'object' ? exec.turn?.id : exec?.turn,
    exec?.agent?.rootRequestId,
    exec?.agent?.session?.rootRequestId,
    exec?.agent?.session?.header?.rootRequestId,
    exec?.requestId,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 256)
    if (Number.isSafeInteger(value)) return String(value)
  }
  return 'session'
}

function autonomyScope(exec, sourceSessionId) {
  const requestKey = autonomyRequestKey(exec)
  return {
    sourceSessionId,
    requestKey,
    key: `${sourceSessionId}\u0000${requestKey}`,
    label: `${sourceSessionId}+${requestKey}`,
  }
}

function autonomyLimitError(snapshot) {
  const error = new Error(`automatic collaboration budget blocked for ${snapshot.scope}`)
  error.name = 'AutonomyLimitError'
  error.code = 'autonomy-limit'
  error.rpcCode = 'autonomy-limit'
  error.autonomy = {
    used: snapshot.used,
    limit: snapshot.limit,
    blocked: true,
    scope: snapshot.scope,
    proactivity: snapshot.proactivity,
    enabled: snapshot.enabled,
    workspaceId: snapshot.workspaceId,
    policySource: snapshot.policySource,
  }
  return error
}

function text(value, name, { required = true, max = MAX_TEXT } = {}) {
  if (typeof value !== 'string') throw new TypeError(`${name} must be text`)
  const normalized = value.trim()
  if (required && !normalized) throw new TypeError(`${name} must not be empty`)
  if (normalized.length > max) throw new RangeError(`${name} exceeds ${max} characters`)
  return normalized
}

function callerId(exec) {
  const id = exec?.agent?.id
  if (typeof id !== 'string' || !id) throw new Error('cannot identify the calling DSH session')
  return id
}

function repoKey(repoPath) {
  const normalized = path.normalize(repoPath)
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized
}

function taskSort(a, b) {
  return a.sequence - b.sequence || a.id.localeCompare(b.id)
}

function hasReviewPreset(review) {
  return typeof review?.preset === 'string' && review.preset.trim().length > 0
}

function hasCompleteReviewRoute(review) {
  return Boolean(review && !review.existingSession
    && hasReviewPreset(review)
    && review.provider && review.model
    && ['max', 'xhigh', 'high', 'medium', 'low', 'off'].includes(review.reasoningEffort))
}

function requiresManualAutoResume(task) {
  const text = `${task?.task || ''}\n${task?.acceptance || ''}`
  const uncertainDelivery = /(未知投递|投递不明|无法确认投递|结果不明|delivery[- ]unknown|uncertain delivery)/i.test(text)
  const explicitStop = /(立即停止|停止并报告|停止并交回|不得继续|不要继续|不得重试|不要重试|禁止重试|不得自动重试|不要自动重试|人工确认|人工核实|留待人工)/.test(text)
  return uncertainDelivery && explicitStop
}

const LEGACY_REVIEW_PRESET_MISMATCH = /is not physically mounted with /
const IRREVERSIBLE_TARGET_ERROR = /cannot append outside a SessionStore/i
const SESSION_NOT_FOUND_MESSAGE = /^session ".*" not found(?: \(not attached\))?$/i

function isIrreversibleTargetError(error) {
  const text = error instanceof Error ? error.message : String(error)
  return IRREVERSIBLE_TARGET_ERROR.test(text) || error?.code === 'session/not-found' || SESSION_NOT_FOUND_MESSAGE.test(text)
}

async function resolveRepository(candidate, exec, allowPlain = false) {
  let requested = candidate
  if (typeof requested !== 'string' || !requested.trim()) requested = exec?.agent?.session?.header?.cwd
  if (typeof requested !== 'string' || !requested.trim()) {
    throw new TypeError('repoPath is required when the current session has no workspace path')
  }
  const resolved = await realpath(path.resolve(requested.trim()))
  if (!(await stat(resolved)).isDirectory()) throw new TypeError('repoPath must point to a directory')

  let directory = resolved
  while (true) {
    const gitEntry = path.join(directory, '.git')
    try {
      const info = await stat(gitEntry)
      let commonGitDir
      if (info.isDirectory()) {
        commonGitDir = await realpath(gitEntry)
      } else if (info.isFile()) {
        const pointer = /^gitdir:\s*(.+)$/im.exec(await readFile(gitEntry, 'utf8'))
        if (!pointer) throw new TypeError(`invalid Git worktree pointer: ${gitEntry}`)
        const gitDir = await realpath(path.resolve(directory, pointer[1].trim()))
        let commonDirectory = gitDir
        try {
          const relativeCommon = (await readFile(path.join(gitDir, 'commondir'), 'utf8')).trim()
          if (relativeCommon) commonDirectory = path.resolve(gitDir, relativeCommon)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        commonGitDir = await realpath(commonDirectory)
      } else {
        throw new TypeError(`invalid Git metadata path: ${gitEntry}`)
      }
      return {
        repoPath: resolved,
        repositoryKey: repoKey(commonGitDir),
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const parent = path.dirname(directory)
    if (parent === directory) {
      if (allowPlain) return { repoPath: resolved, repositoryKey: repoKey(resolved) }
      throw new TypeError(`repoPath is not inside a Git repository: ${resolved}`)
    }
    directory = parent
  }
}

function modelSelection(snapshot) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events : []
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type !== 'model/selection') continue
    const data = event.data || {}
    if (typeof data.provider === 'string' && typeof data.model === 'string') {
      return { provider: data.provider, model: data.model, ...(typeof data.reasoningEffort === 'string' && data.reasoningEffort ? { reasoningEffort: data.reasoningEffort } : {}) }
    }
  }
  return undefined
}

export function makeUserMessage(messageText, senderSessionId) {
  const clean = text(messageText, 'message', { max: MAX_TEXT * 2 + 8000 })
  const sender = text(senderSessionId, 'senderSessionId', { max: 256 })
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([{ type: 'text', text: clean }]),
    source: Object.freeze({ kind: 'agent-message', form: 'relay', senderSessionId: sender }),
  })
}

export function resolveStateFile(config = {}, env = process.env) {
  const configured = typeof config.stateFile === 'string' && config.stateFile.trim()
    ? config.stateFile.trim()
    : defaultStateFile(env)
  return path.resolve(configured)
}

export function createCollaborationService(ctx, config = {}) {
  const store = new TaskStore(resolveStateFile(config), { skipTrashInit: config?.reviewSettings?.modules?.archiveCleanup === false })
  const ownedAgents = new Map()
  let injectedQuery
  let disposed = false
  let trashGcTimer
  let drainExpired = false
  let pumpPromise
  let pumpRequested = false
  let initPromise
  let disposePromise
  let reviewAcquirer
  let reviewRouteRefresher
  let readOnlyRootsProvider
  let readOnlyRootsSnapshot = []
  let fallbackAttacher
  let writeSafetyInstaller
  const fallbackHandles = new Map()
  const dispatchingTargets = new Map()
  const inFlight = new Map()
  const notificationRuns = new Map()
  const activeNotificationSends = new Map()
  const notificationReceipts = new Map()
  const notificationConsumptionTimers = new Map()
  // 每个 turn 结束前观察到的 user 消息；只有匹配到 dispatched 任务投递消息时才归属该任务，
  // 人类追问或完成通知不得覆盖当前任务指针。
  const observedUserMessagesBySession = new Map()
  // agent/inbox/claimed 自带 turn 号：即使消息被拒绝而没有写入 user/message，
  // 也能在 turn/end 时把任务投递消息归属到对应 turn。
  const claimedMessagesByTurn = new Map()
  const messageOwners = new Map()
  const turnOwners = new Map()
  const turnTaskIds = new Map()
  const latestTurnBySession = new Map()
  const highestTurnBySession = new Map()
  const claimedSessions = new Set()
  const lastChatMessageBySession = new Map()
  const lastAssistantByTurn = new Map()
  const continuationMessageIds = new Map()
  const autoFinishingIds = new Set()
  const autoContinuationCounts = new Map()
  const MAX_AUTO_CONTINUATIONS = 3
  const MAX_RESTART_CONTINUATIONS = 3
  const turnKey = (sessionId, turn) => `${sessionId}\u0000${turn}`

  function registerTaskMessage(messageId, { sessionId, taskId, source } = {}) {
    if (typeof messageId !== 'string' || !messageId) return
    messageOwners.set(messageId, { kind: 'task', sessionId, taskId, source })
    if (messageOwners.size > 20_000) messageOwners.delete(messageOwners.keys().next().value)
  }

  function registerNonTaskMessage(messageId, { kind = 'notification', sessionId, source } = {}) {
    if (typeof messageId !== 'string' || !messageId) return
    messageOwners.set(messageId, { kind, sessionId, source })
    if (messageOwners.size > 20_000) messageOwners.delete(messageOwners.keys().next().value)
  }

  function registerChatMessage(messageId, { sessionId, threadId, chatMessageId } = {}) {
    if (typeof messageId !== 'string' || !messageId) return
    messageOwners.set(messageId, { kind: 'chat', sessionId, threadId, chatMessageId })
    if (messageOwners.size > 20_000) messageOwners.delete(messageOwners.keys().next().value)
  }

  function isChatMessage(messageId) {
    return messageOwners.get(messageId)?.kind === 'chat'
  }

  function isChatTurn(sessionId, turn) {
    const kinds = turnOwners.get(turnKey(sessionId, turn))
    return Boolean(kinds && kinds.has('chat') && !kinds.has('task'))
  }

  function recordClaimedTurn(sessionId, message, turn) {
    if (typeof sessionId !== 'string' || !Number.isInteger(turn)) return
    claimedSessions.add(sessionId)
    const key = turnKey(sessionId, turn)
    const owner = typeof message?.id === 'string' ? messageOwners.get(message.id) : undefined
    const kind = owner?.kind ?? 'unknown'
    const kinds = turnOwners.get(key) || new Set()
    kinds.add(kind)
    turnOwners.set(key, kinds)
    const taskIds = turnTaskIds.get(key) || new Set()
    if (owner?.kind === 'task' && typeof owner.taskId === 'string') taskIds.add(owner.taskId)
    if (taskIds.size) turnTaskIds.set(key, taskIds)
    const highest = highestTurnBySession.get(sessionId)
    if (highest === undefined || turn > highest) highestTurnBySession.set(sessionId, turn)
    // A late user/message or claimed event from an older turn must never move the pointer back.
    if (turn === highestTurnBySession.get(sessionId)) latestTurnBySession.set(sessionId, { turn, kinds, taskIds })
  }

  function assertTaskTurn(actor, taskId, { expectedKinds, expectedTaskIds, allowLegacyUnobserved = false } = {}) {
    if (allowLegacyUnobserved && !latestTurnBySession.has(actor)) return
    const current = latestTurnBySession.get(actor)
    const kinds = expectedKinds || current?.kinds
    const taskIds = expectedTaskIds || current?.taskIds
    if (!expectedKinds && !current) throw Object.assign(new Error('task turn is required'), { code: 'TASK_TURN_REQUIRED' })
    if (!kinds?.has('task')) throw Object.assign(new Error('current turn is not a task turn'), { code: 'CHAT_TURN_NOT_TASK' })
    if (!taskIds?.has(taskId)) throw Object.assign(new Error('task does not belong to the current turn'), { code: 'TASK_TURN_MISMATCH' })
  }

  async function autoCaptureFinish(sessionId, taskId, args) {
    const summary = text(args?.summary, 'summary')
    const changedFiles = Array.isArray(args?.changedFiles)
      ? args.changedFiles.slice(0, 100).map((item, index) => text(item, `changedFiles[${index}]`, { max: 1000 }))
      : []
    const openIssues = Array.isArray(args?.openIssues)
      ? args.openIssues.slice(0, 50).map((item, index) => text(item, `openIssues[${index}]`, { max: 2000 }))
      : []
    if (disposed) throw new Error('session-collab was disposed')
    await initialize()
    const task = (await store.list()).find((row) => row.id === taskId)
    if (!task || task.targetSessionId !== sessionId) throw new Error(`unknown collaboration task: ${taskId}`)
    const result = { summary, changedFiles, openIssues, autoCaptured: true }
    const completion = await store.transition(taskId, [...ACTIVE_TASK_STATES], current => disposed ? undefined : current.stopRequestedAt ? ({
      status: 'stopped',
      stoppedAt: current.stoppedAt || new Date().toISOString(),
      result: { ...result, lateResult: true },
      events: [...(current.events || []), {
        id: randomUUID(), at: new Date().toISOString(), type: 'result',
        title: '停止后的自动捕获', text: summary, sessionId, changedFiles,
      }].slice(-200),
    }) : ({
      status: 'completed',
      completedAt: new Date().toISOString(),
      result,
      failureStage: undefined,
      deliveryError: undefined,
      notificationStatus: 'pending',
      notificationError: undefined,
    }))
    if (!completion.changed) throw new Error(`task ${taskId} cannot accept a result from status ${completion.task?.status}`)
    if (completion.task.status === 'stopped') {
      fallbackHandles.get(taskId)?.()
      fallbackHandles.delete(taskId)
      return { taskId, status: 'stopped', notificationStatus: completion.task.notificationStatus, autoCaptured: true, lateResult: true }
    }
    await notifyArchive('onTaskCompleted', sessionId, taskId)
    fallbackHandles.get(taskId)?.()
    fallbackHandles.delete(taskId)
    await trackNotification(completion.task)
    if (disposed) return { taskId, status: 'completed', notificationStatus: completion.task.notificationStatus }
    await pumpNextForTarget(sessionId)
    return { taskId, status: 'completed', notificationStatus: (await store.list()).find((row) => row.id === taskId)?.notificationStatus }
  }
  const DISPOSE_DRAIN_TIMEOUT_MS = Number.isSafeInteger(config.disposeDrainTimeoutMs)
    ? Math.min(30_000, Math.max(1, config.disposeDrainTimeoutMs))
    : 2000
  let autonomyPolicy = { collabProactivity: 'normal', maxAutoCollabPerTask: 0, workspacePolicies: {} }
  const autonomyLedger = new Map()
  const autonomyLocks = new Map()

  function trackInFlight(promise, label) {
    let tracked
    tracked = Promise.resolve(promise).catch(error => {
      ctx.logger?.warn?.(`session-collab: ${label} failed: ${error?.message || error}`)
    }).finally(() => inFlight.delete(tracked))
    inFlight.set(tracked, label)
    return tracked
  }

  function startInFlight(operation, label) {
    if (disposed) return Promise.resolve()
    return trackInFlight(Promise.resolve().then(operation), label)
  }

  async function waitWithinDeadline(promise, deadline) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    let timer
    const completed = await Promise.race([
      Promise.resolve(promise).then(() => true, () => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), remaining) }),
    ])
    clearTimeout(timer)
    return completed
  }
  const autonomyObservedScopes = new Map()
  const autonomyObservedContexts = new Map()

  function autonomySourceContext(execOrOptions, sourceSessionId) {
    const agent = execOrOptions?.agent
    const session = agent?.session
    const header = session?.header
    return {
      sessionId: sourceSessionId,
      workspaceId: typeof execOrOptions?.workspaceId === 'string' && execOrOptions.workspaceId.trim()
        ? execOrOptions.workspaceId.trim()
        : typeof header?.workspaceId === 'string' && header.workspaceId.trim()
          ? header.workspaceId.trim()
          : typeof session?.workspaceId === 'string' && session.workspaceId.trim() ? session.workspaceId.trim() : undefined,
      cwd: typeof execOrOptions?.cwd === 'string' && execOrOptions.cwd.trim()
        ? execOrOptions.cwd.trim()
        : typeof header?.cwd === 'string' && header.cwd.trim()
          ? header.cwd.trim()
          : typeof session?.cwd === 'string' && session.cwd.trim() ? session.cwd.trim() : undefined,
      workspaceRegistry: getService?.('workspaceRegistry'),
    }
  }

  function resolveAutonomyPolicy(execOrOptions = {}) {
    const isExec = Boolean(execOrOptions?.agent && typeof execOrOptions.agent.id === 'string')
    const sourceSessionId = isExec
      ? execOrOptions.agent.id
      : (typeof execOrOptions?.sourceSessionId === 'string' && execOrOptions.sourceSessionId.trim() ? execOrOptions.sourceSessionId.trim() : 'unscoped')
    const context = isExec
      ? autonomySourceContext(execOrOptions, sourceSessionId)
      : { ...(autonomyObservedContexts.get(sourceSessionId) || { sessionId: sourceSessionId, workspaceRegistry: getService?.('workspaceRegistry') }), ...execOrOptions }
    if (!isExec && sourceSessionId !== 'unscoped') autonomyObservedContexts.set(sourceSessionId, context)
    return resolveWorkspacePolicy(autonomyPolicy, context)
  }

  function autonomySnapshot(execOrOptions = {}) {
    const isExec = Boolean(execOrOptions?.agent && typeof execOrOptions.agent.id === 'string')
    const sourceSessionId = isExec
      ? execOrOptions.agent.id
      : (typeof execOrOptions?.sourceSessionId === 'string' && execOrOptions.sourceSessionId.trim() ? execOrOptions.sourceSessionId.trim() : 'unscoped')
    const exec = isExec ? execOrOptions : undefined
    const scope = isExec
      ? autonomyScope(exec, sourceSessionId)
      : (autonomyObservedScopes.get(sourceSessionId) || autonomyScope(undefined, sourceSessionId))
    if (isExec) {
      autonomyObservedScopes.set(sourceSessionId, scope)
      autonomyObservedContexts.set(sourceSessionId, autonomySourceContext(execOrOptions, sourceSessionId))
    }
    const effective = resolveAutonomyPolicy(execOrOptions)
    const used = autonomyLedger.get(scope.key)?.used || 0
    const limit = effective.maxAutoCollabPerTask
    const explicit = exec?.explicit === true
    const blocked = !explicit && (effective.enabled === false || effective.proactivity === 'manual' || (limit > 0 && used >= limit))
    return {
      used,
      limit,
      blocked,
      scope: scope.label,
      proactivity: effective.proactivity,
      enabled: effective.enabled,
      workspaceId: effective.workspaceId,
      policySource: effective.policySource,
      explicit,
    }
  }

  function rejectAutonomy(snapshot) {
    const error = autonomyLimitError(snapshot)
    ctx.logger?.warn?.(`session-collab: autonomy-limit scope=${snapshot.scope} used=${snapshot.used} limit=${snapshot.limit} proactivity=${snapshot.proactivity} enabled=${snapshot.enabled} workspace=${snapshot.workspaceId || 'unknown'} policy=${snapshot.policySource}`)
    throw error
  }

  function setAutonomyPolicy(policy = {}) {
    autonomyPolicy = {
      collabProactivity: normalizeAutonomyProactivity(policy.collabProactivity),
      maxAutoCollabPerTask: normalizeAutonomyLimit(policy.maxAutoCollabPerTask),
      workspacePolicies: policy.workspacePolicies && typeof policy.workspacePolicies === 'object' && !Array.isArray(policy.workspacePolicies)
        ? policy.workspacePolicies
        : {},
    }
    return { ...autonomyPolicy }
  }

  async function assertAutonomyBudget(args = {}, exec) {
    const requester = callerId(exec)
    await initialize()
    const requestId = typeof args?.requestId === 'string' && args.requestId.trim() ? args.requestId.trim() : undefined
    if (requestId && (await store.list()).some(row => row.requesterId === requester && row.requestId === requestId)) {
      return autonomySnapshot(exec)
    }
    const snapshot = autonomySnapshot(exec)
    if (snapshot.blocked) rejectAutonomy(snapshot)
    return snapshot
  }

  async function withAutonomyLock(scopeKey, operation) {
    const previous = autonomyLocks.get(scopeKey) || Promise.resolve()
    const current = previous.then(operation, operation)
    const tail = current.then(() => undefined, () => undefined)
    autonomyLocks.set(scopeKey, tail)
    return current.finally(() => {
      if (autonomyLocks.get(scopeKey) === tail) autonomyLocks.delete(scopeKey)
    })
  }

  async function createTaskWithAutonomy(task, exec) {
    const requester = callerId(exec)
    const scope = autonomyScope(exec, requester)
    return withAutonomyLock(scope.key, async () => {
      await initialize()
      const requestId = typeof task?.requestId === 'string' && task.requestId.trim() ? task.requestId.trim() : undefined
      const existing = requestId && (await store.list()).some(row => row.requesterId === requester && row.requestId === requestId)
      const snapshot = autonomySnapshot(exec)
      if (!existing && snapshot.blocked) rejectAutonomy(snapshot)
      const created = await store.create(task)
      if (!created.duplicate && !snapshot.explicit) {
        const current = autonomyLedger.get(scope.key) || { used: 0 }
        current.used += 1
        autonomyLedger.set(scope.key, current)
      }
      return created
    })
  }

  let stopTurnGuard
  let archiveLifecycle = {}
  async function notifyArchive(event, sessionId, taskId) {
    try {
      await archiveLifecycle[event]?.(sessionId, taskId)
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: archive ${event} hook failed for ${taskId}: ${error?.message || error}`)
    }
  }
  async function persistNotificationConsumption(messageId, receipt, turn, attempt = 0, manual = false) {
    if (!manual && disposed) return false
    if (notificationReceipts.get(messageId) !== receipt) return true
    try {
      const result = await store.transition(receipt.taskId, ['completed', 'failed'], task => (
        (!disposed || manual) && !drainExpired && task.notificationMessageId === messageId && task.notificationStatus !== 'consumed' ? {
          notificationStatus: 'consumed',
          notificationConsumedAt: new Date().toISOString(),
          notificationTurn: turn,
          notificationError: undefined,
        } : undefined
      ))
      if (result?.changed) await notifyArchive('onTaskNotificationConsumed', result.task.targetSessionId, receipt.taskId)
      if (!result?.changed && !manual && disposed && !drainExpired
        && result?.task?.notificationMessageId === messageId && result.task.notificationStatus !== 'consumed') return false
      if (notificationReceipts.get(messageId) === receipt) notificationReceipts.delete(messageId)
      const timer = notificationConsumptionTimers.get(messageId)
      if (timer !== undefined) {
        clearTimeout(timer)
        notificationConsumptionTimers.delete(messageId)
      }
      return true
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: notification claim could not be saved: ${error?.message || error}`)
      if (!disposed && !manual && notificationReceipts.get(messageId) === receipt && !notificationConsumptionTimers.has(messageId)) {
        const delay = attempt === 0 ? 10 : Math.min(1000 * 2 ** Math.min(attempt - 1, 6), 60_000)
        const timer = setTimeout(() => {
          notificationConsumptionTimers.delete(messageId)
          if (!disposed) void startInFlight(() => persistNotificationConsumption(messageId, receipt, turn, attempt + 1), 'notification consumption retry')
        }, delay)
        timer.unref?.()
        notificationConsumptionTimers.set(messageId, timer)
      }
      return false
    }
  }
  async function flushClaimedNotifications() {
    while (true) {
      const pending = [...notificationReceipts.entries()].filter(([, receipt]) => Number.isInteger(receipt?.claimedTurn))
      if (pending.length === 0) {
        stopNotificationClaims?.()
        return
      }
      for (const [messageId, receipt] of pending) {
        let saved = notificationReceipts.get(messageId) !== receipt
        for (let attempt = 0; !saved && attempt < 6; attempt += 1) {
          saved = await persistNotificationConsumption(messageId, receipt, receipt.claimedTurn, attempt, true)
          if (saved) break
          if (attempt < 5) await new Promise(resolve => setTimeout(resolve, Math.min(10 * 2 ** attempt, 250)))
        }
        if (!saved) throw new Error(`session-collab: could not persist consumption for notice ${messageId} before disposal`)
      }
    }
  }
  const stopNotificationClaims = ctx.on?.('agent/inbox/claimed', ({ agent, message, turn } = {}) => {
    const sessionId = typeof agent?.id === 'string' ? agent.id : undefined
    if (sessionId && typeof message?.id === 'string' && Number.isInteger(turn)) {
      const key = turnKey(sessionId, turn)
      const claimed = claimedMessagesByTurn.get(key) || new Set()
      claimed.add(message.id)
      claimedMessagesByTurn.set(key, claimed)
      if (claimedMessagesByTurn.size > 5000) claimedMessagesByTurn.delete(claimedMessagesByTurn.keys().next().value)
    }
    recordClaimedTurn(sessionId, message, turn)
    const receipt = notificationReceipts.get(message?.id)
    if (!receipt || agent?.id !== receipt.sourceId) return
    if (!Number.isInteger(receipt.claimedTurn)) receipt.claimedTurn = turn
    void startInFlight(() => persistNotificationConsumption(message.id, receipt, receipt.claimedTurn), 'notification consumption')
  })

  function taskMessageIds(task) {
    return new Set([
      task.deliveryMessageId,
      ...(continuationMessageIds.get(task.id) || []),
      ...(Array.isArray(task.review?.fallbackRouteAttempts) ? task.review.fallbackRouteAttempts.map(attempt => attempt?.messageId) : []),
    ].filter(value => typeof value === 'string'))
  }

  async function deliveredTaskForTurn(sessionId, turn) {
    const observed = observedUserMessagesBySession.get(sessionId) || []
    observedUserMessagesBySession.delete(sessionId)
    const claimedKey = turnKey(sessionId, turn)
      const claimed = claimedMessagesByTurn.get(claimedKey)
      claimedMessagesByTurn.delete(claimedKey)
      const ids = turnTaskIds.get(claimedKey)
      turnTaskIds.delete(claimedKey)
      const candidates = []
      for (const id of observed) if (!candidates.includes(id)) candidates.push(id)
      if (claimed) for (const id of claimed) if (!candidates.includes(id)) candidates.push(id)
      if (ids) for (const taskId of ids) {
        const row = (await store.list()).find(item => item.id === taskId && item.targetSessionId === sessionId && item.status === 'dispatched')
        if (!row) continue
        for (const id of taskMessageIds(row)) if (!candidates.includes(id)) candidates.push(id)
      }
      if (candidates.length === 0) return undefined
      const tasks = await store.list()
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const messageId = candidates[index]
        const task = tasks.find(row => row.targetSessionId === sessionId && row.status === 'dispatched'
          && taskMessageIds(row).has(messageId))
        if (task) return task
      }
    return undefined
  }

  async function closeStopRequestedTask(sessionId, turn) {
    if (disposed) return false
    const ids = turnTaskIds.get(turnKey(sessionId, turn))
    const tasks = await store.list()
    const task = tasks.find(row => row.targetSessionId === sessionId && row.status === 'dispatched' && row.stopRequestedAt
      && (!ids || ids.has(row.id)))
    if (!task) return false
    const stopped = await store.transition(task.id, ['dispatched'], current => disposed || !current.stopRequestedAt ? undefined : ({
      status: 'stopped',
      stoppedAt: new Date().toISOString(),
      recoveryNote: 'The requester asked the collaborator to stop; the target turn ended after the stop request.',
    }))
    if (!stopped?.changed) return false
    autoContinuationCounts.delete(task.id)
    continuationMessageIds.delete(task.id)
    fallbackHandles.get(task.id)?.()
    fallbackHandles.delete(task.id)
    await notifyArchive('onTaskCancelled', task.targetSessionId, task.id)
    await pumpNextForTarget(task.targetSessionId)
    return true
  }

  async function closeDeliveryUnknown(sessionId, turn, reason = {}, task) {
    if (!task || task.stopRequestedAt) return false
    const reasonKind = typeof reason.kind === 'string' ? reason.kind : 'unknown'
    const message = `目标会话在任务消息送达后以 ${reasonKind} 结束回合；交付结果未知，系统不会自动重发。`
    const failure = {
      code: 'turn-ended-unconfirmed',
      reasonKind,
      turn,
      deliveryMessageId: task.deliveryMessageId,
      message,
    }
    const result = await store.transition(task.id, ['dispatched'], current => disposed || current.stopRequestedAt ? undefined : ({
      status: 'delivery-unknown',
      failureStage: 'delivery',
      deliveryError: failure,
      autoRecoverable: false,
    }))
    if (!result?.changed) return false
    autoContinuationCounts.delete(task.id)
    continuationMessageIds.delete(task.id)
    fallbackHandles.get(task.id)?.()
    fallbackHandles.delete(task.id)
    return true
  }

  async function autoCompleteUnfinishedTurn(sessionId, turn, task) {
    if (disposed) return
    const key = turnKey(sessionId, turn)
    const summary = (lastAssistantByTurn.get(key) || '').slice(0, 16000)
    lastAssistantByTurn.delete(key)
    if (!task || autoFinishingIds.has(task.id)) return
    autoFinishingIds.add(task.id)
    autoContinuationCounts.delete(task.id)
    try {
      await autoCaptureFinish(sessionId, task.id, {
        taskId: task.id,
        summary: summary || '协作者结束了回合，但没有调用 collab_finish，也没有捕获到最终文字回复。',
        changedFiles: [],
        openIssues: ['协作者未调用 collab_finish；本条由同砚在回合结束时自动捕获最终回复收尾，不是协作者主动提交的结果。'],
      })
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: could not auto-complete task ${task.id} after turn end: ${error?.message || error}`)
      await closeDeliveryUnknown(sessionId, turn, { kind: 'auto-capture-failed', message: error?.message || String(error) }, task)
    } finally {
      autoFinishingIds.delete(task.id)
    }
  }

  async function autoContinueBeforeFinish(sessionId, turn, reason, task) {
    if (disposed) return
    const kind = typeof reason?.kind === 'string' ? reason.kind : ''
    if (kind !== 'max-tokens' && kind !== 'interrupted') return
    if (!task || autoFinishingIds.has(task.id)) return
    const count = autoContinuationCounts.get(task.id) || 0
    if (count >= MAX_AUTO_CONTINUATIONS) {
      await closeDeliveryUnknown(sessionId, turn, { ...reason, message: '自动续跑次数已用尽' }, task)
      return
    }
    autoContinuationCounts.set(task.id, count + 1)
    const message = makeUserMessage(
      `任务 ${task.id} 本轮因 ${kind} 结束，尚未调用 collab_finish 回传结果（自动续跑 ${count + 1}/${MAX_AUTO_CONTINUATIONS}）。请保留已完成进度，继续完成剩余工作，并立即调用 collab_finish 提交结论；不要再重复已完成步骤。`,
      task.requesterId,
    )
    registerTaskMessage(message.id, { sessionId, taskId: task.id, source: 'auto-continue' })
    try {
      const target = await acquireAgent(sessionId, task.requesterId)
      if (disposed) return
      await target.followup(message)
      if (disposed) return
      if (!continuationMessageIds.has(task.id)) continuationMessageIds.set(task.id, new Set())
      continuationMessageIds.get(task.id).add(message.id)
      await store.update(task.id, current => !disposed && current.status === 'dispatched' && !current.stopRequestedAt ? {
        events: [...(current.events || []), {
          id: randomUUID(), at: new Date().toISOString(), type: 'continuation',
          title: '自动续跑', text: `本轮因 ${kind} 结束，已自动续跑（${count + 1}/${MAX_AUTO_CONTINUATIONS}）。`, sessionId,
        }],
      } : undefined)
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: auto continuation failed for ${task.id}: ${error?.message || error}`)
      await closeDeliveryUnknown(sessionId, turn, { kind: 'continuation-failed', message: error?.message || String(error) }, task)
    }
  }

  stopTurnGuard = ctx.on?.('session/event', (session, event) => {
    const sessionId = session?.header?.id ?? session?.id
    if (typeof sessionId !== 'string' || !event || typeof event.type !== 'string') return
    const data = event.data || {}
    if (event.type === 'user/message') {
      const incoming = data.message || data
      if (typeof incoming?.id === 'string') {
        if (isChatMessage(incoming.id)) lastChatMessageBySession.set(sessionId, incoming.id)
        const observed = observedUserMessagesBySession.get(sessionId) || []
        observed.push(incoming.id)
        if (messageOwners.get(incoming.id)?.kind === 'task') {
          if (Number.isInteger(data.turn)) {
            const existing = turnOwners.get(turnKey(sessionId, data.turn))
            if (!existing || !existing.has('task')) recordClaimedTurn(sessionId, incoming, data.turn)
          } else if (!claimedSessions.has(sessionId) && !latestTurnBySession.has(sessionId)) {
            // Legacy hosts that never emit agent/inbox/claimed keep the old fallback only until a claimed turn exists.
            recordClaimedTurn(sessionId, incoming, 1)
          }
        }
        if (observed.length > 5000) observed.splice(0, observed.length - 5000)
        observedUserMessagesBySession.set(sessionId, observed)
      }
      return
    }
    if (event.type === 'assistant/message') {
      if (!Number.isInteger(data.turn)) return
      const content = Array.isArray(data.message?.content) ? data.message.content : []
      const text = content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('').trim()
      if (text) lastAssistantByTurn.set(turnKey(sessionId, data.turn), text)
      return
    }
    if (event.type === 'turn/end' && Number.isInteger(data.turn)) {
      void startInFlight(async () => {
        const key = turnKey(sessionId, data.turn)
        const kinds = turnOwners.get(key)
        if (!kinds || kinds.size === 0 || (kinds.size === 1 && kinds.has('chat'))) {
          turnOwners.delete(key)
          turnTaskIds.delete(key)
          if (latestTurnBySession.get(sessionId)?.turn === data.turn) latestTurnBySession.delete(sessionId)
          lastAssistantByTurn.delete(key)
          return
        }
        if (kinds.has('task')) {
          try {
            const task = await deliveredTaskForTurn(sessionId, data.turn)
            if (await closeStopRequestedTask(sessionId, data.turn)) return
            if (data.reason?.kind === 'completed') return autoCompleteUnfinishedTurn(sessionId, data.turn, task)
            if (data.reason?.kind === 'max-tokens' || data.reason?.kind === 'interrupted') return autoContinueBeforeFinish(sessionId, data.turn, data.reason, task)
            if (data.reason?.kind === 'error') {
              const agent = getAgents()?.get?.(sessionId)
              if (task && fallbackHandles.has(task.id) && typeof agent?.ctx?.on === 'function') return
            }
            return closeDeliveryUnknown(sessionId, data.turn, data.reason, task)
          } finally {
            turnOwners.delete(key)
            turnTaskIds.delete(key)
            if (latestTurnBySession.get(sessionId)?.turn === data.turn) latestTurnBySession.delete(sessionId)
          }
        }
        turnOwners.delete(key)
        turnTaskIds.delete(key)
        if (latestTurnBySession.get(sessionId)?.turn === data.turn) latestTurnBySession.delete(sessionId)
        lastAssistantByTurn.delete(key)
      }, 'turn-end handling')
    }
  })
  let maxConcurrent = config.maxConcurrent ?? 0

  const getService = (key) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(key) : undefined
    } catch {
      return undefined
    }
  }

  const getAgents = () => getService('agents')
  const getQuery = () => injectedQuery || getService('sessionQuery')

  async function recoverInterruptedTasks() {
    if (disposed) return false
    const registry = getService('workspaceRegistry')
    if (!registry || !Array.isArray(registry.archivedSessionIds)) return false
    const archived = new Set(registry.archivedSessionIds)
    const tasks = await store.list()
    let retryAfterWriteSafety = false
    for (const task of tasks) {
      if (disposed) return false
      if (!task || typeof task.id !== 'string') continue
      const latestEvent = task.status === 'delivery-unknown' && typeof task.deliveryMessageId === 'string' && task.deliveryMessageId
        ? await store.latestTaskEvent(task.id)
        : undefined
      const startupRecoveredDelivery = latestEvent?.type === 'task.delivery-unknown'
        && latestEvent.data?.reason === 'startup-recovery'
        && ['dispatched', 'dispatching'].includes(latestEvent.data?.fromStatus)
      if (startupRecoveredDelivery) {
        if (!await continueStartupRecoveredTask(task)) retryAfterWriteSafety = true
        continue
      }
      const completeReviewRoute = hasCompleteReviewRoute(task.review)
      const readOnlyUnknown = task.status === 'delivery-unknown' && task.autoRecoverable !== false
        && task.origin !== 'spawn'
        && (task.accessMode === 'read' || (task.accessMode === undefined && completeReviewRoute))
      const preDeliveryFailure = task.status === 'failed' && (task.failureStage === 'resume' || task.failureStage === 'write-safety') && task.autoRecoverable !== false
      if (!readOnlyUnknown && !preDeliveryFailure) continue
      if (task.autoResume === false || (readOnlyUnknown && requiresManualAutoResume(task))) {
        ctx.logger?.warn?.(`session-collab: task ${task.id} requires manual handling; not auto-resuming`)
        continue
      }
      const agents = getService('agents')
      if (typeof agents?.get === 'function' && agents.get(task.targetSessionId)?.status === 'running') continue
      if (archived.has(task.targetSessionId)) {
        const disableRecovery = async reason => {
          try {
            await store.update(task.id, current => disposed ? undefined : ({ autoRecoverable: false }))
          } catch (error) {
            ctx.logger?.warn?.(`session-collab: could not disable auto-recovery for task ${task.id}: ${error?.message || error}`)
          }
          ctx.logger?.warn?.(`session-collab: task ${task.id} auto-recovery disabled: ${reason}`)
        }
        if (task.accessMode === 'write') {
          await disableRecovery(`archived target ${task.targetSessionId} cannot be auto-restored for a write task`)
          continue
        }
        const restore = service.reviews?.restoreReviewTarget
        if (typeof restore !== 'function') {
          await disableRecovery('review target restore API is unavailable')
          continue
        }
        try {
          await restore(task.targetSessionId)
        } catch (error) {
          await disableRecovery(`archived target ${task.targetSessionId} could not be restored: ${error?.message || error}`)
          continue
        }
        if (disposed) return false
      }
      try {
        const recovered = await store.transition(task.id, [task.status], current => disposed ? undefined : ({
          status: 'queued',
          failureStage: undefined,
          deliveryError: undefined,
          autoRecoveredAt: new Date().toISOString(),
        }))
        if (recovered?.changed) ctx.logger?.info?.(`session-collab: auto-requeued interrupted task ${task.id}`)
      } catch (error) {
        ctx.logger?.warn?.(`session-collab: could not auto-requeue task ${task.id}: ${error?.message || error}`)
      }
    }
    return !retryAfterWriteSafety
  }

  let recoveryDone = false
  async function recordRestartContinuationEvent(task, title, description, attempt, deliveryError) {
    try {
      return await store.update(task.id, current => {
        if (disposed || current.status !== 'delivery-unknown') return undefined
        const event = {
          id: randomUUID(),
          at: new Date().toISOString(),
          type: 'continuation',
          title,
          text: description,
          sessionId: task.targetSessionId,
          ...(Number.isSafeInteger(attempt) ? { attempt } : {}),
        }
        return {
          ...(deliveryError !== undefined ? { deliveryError } : {}),
          events: [...(Array.isArray(current.events) ? current.events : []), event].slice(-200),
        }
      })
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: could not record restart continuation for ${task.id}: ${error?.message || error}`)
      return undefined
    }
  }

  async function continueStartupRecoveredTask(task) {
    let deferred = false
    try {
      await withTargetSessionLease(task.targetSessionId, async () => {
        if (disposed) return
        const previousAttempts = Number.isSafeInteger(task.restartContinuationAttempts) && task.restartContinuationAttempts >= 0
          ? task.restartContinuationAttempts
          : 0
        const note = (title, description, attempt = previousAttempts, deliveryError) =>
          recordRestartContinuationEvent(task, title, description, attempt, deliveryError)
        if (task.stopRequestedAt || task.autoResume === false || task.autoRecoverable === false || requiresManualAutoResume(task)) {
          await note('重启后续跑跳过', '任务要求人工处理或已有停止请求；保持交接待核实状态。')
          return
        }
        if (!['read', 'write'].includes(task.accessMode)) {
          await note('重启后续跑跳过', '旧任务缺少明确访问模式；保持人工恢复策略。')
          return
        }
        if (task.accessMode === 'write' && typeof writeSafetyInstaller?.ensureAgent !== 'function') {
          deferred = true
          ctx.logger?.info?.(`session-collab: restart continuation for write task ${task.id} waits for the write-safety installer`)
          return
        }
        if (task.restartContinuationPendingMessageId) {
          await note('重启后续跑待核实', '上一条续跑消息的投递状态无法确认；为避免重复投递，本次不再自动续跑。')
          return
        }
        if (previousAttempts >= MAX_RESTART_CONTINUATIONS) {
          await note('重启后续跑停止', `已达到最多 ${MAX_RESTART_CONTINUATIONS} 次重启后续跑，保持交接待核实状态。`)
          return
        }
        const registry = getService('workspaceRegistry')
        if (!Array.isArray(registry?.archivedSessionIds)) {
          await note('重启后续跑跳过', '目标会话归档状态不可用；保持交接待核实状态。')
          return
        }
        if (registry.archivedSessionIds.includes(task.targetSessionId)) {
          await note('重启后续跑跳过', `目标会话已归档；${task.accessMode === 'write' ? '写任务不自动恢复或续跑' : '不自动恢复或重投原任务'}。`)
          return
        }
        let activeAgent
        try { activeAgent = getAgents()?.get?.(task.targetSessionId) } catch {}
        if (activeAgent?.status === 'running') {
          await note('重启后续跑跳过', '目标会话仍在运行；保持交接待核实状态以避免重复投递。')
          return
        }
        const query = getQuery()
        if (typeof query?.readSession !== 'function') {
          await note('重启后续跑跳过', '无法通过单会话查询确认目标会话存在。')
          return
        }
        let snapshot
        try {
          snapshot = await query.readSession(task.targetSessionId)
        } catch (error) {
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000)
          await note('重启后续跑目标不可用', `无法确认目标会话：${message}`, previousAttempts, {
            code: 'restart-continuation-target-unavailable', message,
          })
          return
        }
        if (snapshot?.session?.id !== task.targetSessionId) {
          await note('重启后续跑目标不可用', '单会话查询未返回匹配的目标会话；保持交接待核实状态。', previousAttempts, {
            code: 'restart-continuation-target-missing', message: 'target session header is missing or mismatched',
          })
          return
        }
        let target
        try {
          target = await acquireAgent(task.targetSessionId, task.requesterId)
          let latestAgent
          try { latestAgent = getAgents()?.get?.(task.targetSessionId) } catch {}
          if (target?.status === 'running' || latestAgent?.status === 'running') {
            await note('重启后续跑跳过', '目标会话已恢复为运行状态；保持交接待核实状态以避免重复投递。')
            return
          }
          if (task.accessMode === 'write') {
            if (typeof writeSafetyInstaller?.ensureAgent !== 'function') throw new Error('write safety guard installer is unavailable')
            await writeSafetyInstaller.ensureAgent(target)
          }
        } catch (error) {
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000)
          await note('重启后续跑目标不可用', `目标会话无法安全获取：${message}`, previousAttempts, {
            code: 'restart-continuation-target-unavailable', message,
          })
          return
        }
        const latestRegistry = getService('workspaceRegistry')
        if (!Array.isArray(latestRegistry?.archivedSessionIds)) {
          await note('重启后续跑跳过', '投递前无法重新确认目标会话归档状态；保持交接待核实状态。')
          return
        }
        if (latestRegistry.archivedSessionIds.includes(task.targetSessionId)) {
          await note('重启后续跑跳过', '目标会话在准备投递期间进入归档状态；保持交接待核实状态。')
          return
        }
        const message = makeUserMessage(
          `[DSH 协作任务续跑 ${task.id}]\n上一轮未完成回传，请保留进度继续剩余工作并立即调用 collab_finish；不要重复已完成步骤。`,
          task.requesterId,
        )
        registerTaskMessage(message.id, { sessionId: task.targetSessionId, taskId: task.id, source: 'restart-continuation' })
        let attempt
        let reserved
        try {
          reserved = await store.update(task.id, current => {
            if (disposed || current.status !== 'delivery-unknown' || current.stopRequestedAt
              || current.deliveryMessageId !== task.deliveryMessageId || current.restartContinuationPendingMessageId) return undefined
            const count = Number.isSafeInteger(current.restartContinuationAttempts) && current.restartContinuationAttempts >= 0
              ? current.restartContinuationAttempts
              : 0
            if (count >= MAX_RESTART_CONTINUATIONS) return undefined
            attempt = count + 1
            const at = new Date().toISOString()
            const event = {
              id: randomUUID(), at, type: 'continuation', title: '重启后续跑',
              text: `正在投递第 ${attempt}/${MAX_RESTART_CONTINUATIONS} 次重启后续跑。`,
              sessionId: task.targetSessionId, attempt,
            }
            return {
              restartContinuationAttempts: attempt,
              restartContinuationAt: at,
              restartContinuationPendingMessageId: message.id,
              events: [...(Array.isArray(current.events) ? current.events : []), event].slice(-200),
            }
          })
        } catch (error) {
          ctx.logger?.warn?.(`session-collab: could not reserve restart continuation for ${task.id}: ${error?.message || error}`)
          return
        }
        if (reserved?.status !== 'delivery-unknown' || reserved.restartContinuationPendingMessageId !== message.id) {
          if (reserved?.status === 'delivery-unknown' && reserved.restartContinuationAttempts >= MAX_RESTART_CONTINUATIONS) {
            await note('重启后续跑停止', `已达到最多 ${MAX_RESTART_CONTINUATIONS} 次重启后续跑，保持交接待核实状态。`)
          }
          return
        }
        let delivered = false
        try {
          await target.followup(message)
          delivered = true
          const result = await store.transition(task.id, ['delivery-unknown'], current =>
            disposed || current.stopRequestedAt || current.restartContinuationPendingMessageId !== message.id ? undefined : ({
              status: 'dispatched',
              dispatchedAt: new Date().toISOString(),
              deliveryMessageId: message.id,
              deliveryError: undefined,
              failureStage: undefined,
              restartContinuationPendingMessageId: undefined,
              events: [...(Array.isArray(current.events) ? current.events : []), {
                id: randomUUID(), at: new Date().toISOString(), type: 'continuation', title: '重启后续跑',
                text: `第 ${attempt}/${MAX_RESTART_CONTINUATIONS} 次续跑消息已投递。`,
                sessionId: task.targetSessionId, attempt,
              }].slice(-200),
            }))
          if (result?.changed) ctx.logger?.info?.(`session-collab: restart continuation ${attempt}/${MAX_RESTART_CONTINUATIONS} delivered for ${task.id}`)
          else if (!disposed) {
            await note('重启后续跑状态待核实', `第 ${attempt}/${MAX_RESTART_CONTINUATIONS} 次续跑消息已发送，但任务状态未能确认。`, attempt, {
              code: 'restart-continuation-state-unknown', message: 'continuation message was sent but task state did not transition',
            })
          }
        } catch (error) {
          const messageText = (error instanceof Error ? error.message : String(error)).slice(0, 2000)
          await note(
            delivered ? '重启后续跑状态待核实' : '重启后续跑投递失败',
            `第 ${attempt}/${MAX_RESTART_CONTINUATIONS} 次续跑${delivered ? '消息已发送但状态未能确认' : '投递未能确认'}：${messageText}`,
            attempt,
            { code: 'restart-continuation-delivery-unknown', message: messageText },
          )
          ctx.logger?.warn?.(`session-collab: restart continuation failed for ${task.id}: ${messageText}`)
        }
      })
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: could not continue startup-recovered task ${task.id}: ${error?.message || error}`)
      await recordRestartContinuationEvent(task, '重启后续跑失败', `无法取得目标会话租约：${error?.message || error}`, task.restartContinuationAttempts)
    }
    return !deferred
  }

  async function refreshReadOnlyRoots() {
    if (typeof readOnlyRootsProvider !== 'function') return readOnlyRootsSnapshot
    try {
      const roots = await readOnlyRootsProvider()
      if (!disposed && Array.isArray(roots)) readOnlyRootsSnapshot = [...roots]
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: read-only reference roots could not be loaded: ${error?.message || error}`)
    }
    return readOnlyRootsSnapshot
  }
  const initialize = () => {
    if (disposed) return Promise.reject(new Error('session-collab is disposed'))
    if (!initPromise) {
      initPromise = (async () => {
        await refreshReadOnlyRoots()
        const state = await store.init()
        if (disposed) return state
        if (config?.reviewSettings?.modules?.archiveCleanup !== false) scheduleTrashGc()
        for (const task of state.tasks) {
          for (const id of [task.deliveryMessageId, task.restartContinuationPendingMessageId,
            ...(Array.isArray(task.review?.fallbackRouteAttempts) ? task.review.fallbackRouteAttempts.map(attempt => attempt?.messageId) : [])]) {
            if (typeof id === 'string' && id) registerTaskMessage(id, { sessionId: task.targetSessionId, taskId: task.id, source: 'startup-seed' })
          }
          if (['completed', 'failed'].includes(task.status) && task.notificationMessageId && ['sent', 'unknown', 'sending'].includes(task.notificationStatus)) {
            notificationReceipts.set(task.notificationMessageId, { taskId: task.id, sourceId: task.requesterId })
          }
          if (task.repositoryKey) continue
          try {
            const repository = await resolveRepository(task.repoPath)
            if (disposed) return state
            await store.update(task.id, current => disposed ? undefined : ({
              repoPath: repository.repoPath,
              repositoryKey: repository.repositoryKey,
            }))
          } catch {
            await store.update(task.id, { repositoryKey: repoKey(task.repoPath) })
          }
        }
        recoveryDone = await recoverInterruptedTasks()
        return store.list()
      })()
    }
    return initPromise
  }

  async function readSelection(sessionId) {
    const query = getQuery()
    if (typeof query?.readSession !== 'function') return undefined
    try {
      return modelSelection(await query.readSession(sessionId))
    } catch {
      return undefined
    }
  }

  async function acquireAgent(sessionId, fallbackSessionId) {
    if (disposed) throw new Error('session-collab is disposed')
    const agents = getAgents()
    if (!agents || typeof agents.get !== 'function') throw new Error('DSH agents service is unavailable')
    let agent
    try {
      agent = agents.get(sessionId)
    } catch {
      agent = undefined
    }
    if (agent && typeof agent.followup === 'function') return agent
    // 走宿主官方恢复入口：内部会 composeAgent(preset) 并把 agent preset 的整套工具
    // 通过 setup 挂到 agentCtx；直接 agents.resume 会丢掉这 27 个预设工具，模型调用
    // 就变成 unknown tool（read/pwsh/edit/todo_write/...）。
    const controller = getService('sessionController')
    if (typeof controller?.resolveAgent === 'function') {
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved?.error) {
        throw Object.assign(new Error(resolved.error.message || `cannot resume ${sessionId}`), resolved.error)
      }
      if (!resolved?.agent || typeof resolved.agent.followup !== 'function') {
        throw new Error('DSH sessionController.resolveAgent returned no deliverable agent')
      }
      if (disposed) throw new Error('session-collab was disposed while resuming the session')
      return resolved.agent
    }
    if (typeof agents.resume !== 'function') throw new Error('DSH host cannot resume an inactive session')

    const selection = (await readSelection(sessionId)) || (fallbackSessionId ? await readSelection(fallbackSessionId) : undefined)
    if (!selection && fallbackSessionId) throw new Error(`cannot wake ${sessionId}: no prior model selection was found`)
    const handle = await agents.resume({
      resumeSessionId: sessionId,
      ...(selection ? { agentOptions: selection } : {}),
    })
    if (disposed) {
      await handle?.dispose?.()
      throw new Error('session-collab was disposed while resuming the session')
    }
    if (!handle?.agent || typeof handle.agent.followup !== 'function') {
      await handle?.dispose?.().catch?.(() => {})
      throw new Error('DSH resume returned no deliverable agent')
    }
    ownedAgents.set(sessionId, handle)
    return handle.agent
  }

  function buildTaskPrompt(task) {
    let roleLines = []
    if (task.collabRoleId || task.roleLabel || task.rolePolicy) {
      let label = task.roleLabel
      let policy = task.rolePolicy
      if (task.collabRoleId) {
        try {
          const role = getBuiltinCollabRole(task.collabRoleId)
          label ||= role.label
          policy ||= collabRolePolicy(role.id, task.accessMode === 'write' ? 'write' : 'read')
        } catch {}
      }
      if (label) roleLines.push(`协作角色：${label}（${task.collabRoleId || 'custom'}）`)
      if (policy) roleLines.push(`角色政策：${policy}`)
    }
    return [
      `[DSH 跨对话协作任务 ${task.id}]`,
      `仓库：${task.repoPath}`,
      `发起会话：${task.requesterId}`,
      `访问模式：${task.accessMode === 'write' ? '范围内可写' : '只读'}`,
      `写入范围：${task.accessMode === 'write' ? task.writeScopes.join('、') : '无'}`,
      ...roleLines,
      '',
      '这是来源会话已规划、用户已授权的委派任务，不是新的人类项目规划。直接按任务范围执行，自行判断步骤，可用内部轻量待办；不要询问是否使用 TODO 板、是否开始或重复确认本任务权限，不写入或派发用户跨会话 TODO 板，也不要递归委派审查者。遵守本任务的访问范围及其他限制，不扩大授权范围。',
      '缺少影响结论的信息时，先完成可独立执行的部分；必要时用 collab_progress 的 blocked 阶段记录，并在 collab_finish 的 openIssues 中回传来源会话。',
      task.accessMode === 'write'
        ? '本任务允许修改文件：只能改任务或验收标准明确列出的路径，范围不明确时先向来源说明。write/edit 由主会话执行守卫按写入范围校验；其他工具（shell/脚本/MCP/Godot 等）全部放行，但不得超出写入范围修改文件。不要尝试绕过。'
        : '这是只读委派：只能检查并报告，不得修改文件；write/edit 直写工具会被拒绝。其他工具（read/read_image/grep/glob、pwsh/bash/shell、run_code/skill、MCP/Godot 等）全部放行用于只读检查与实测；其中 shell/PTC 不在守卫层逐命令拦截写入，必须自行保证不修改仓库业务文件、只做只读验证。运行验证时必须控制输出规模：优先只保留失败摘要、关键行或少量统计（例如 tail/head/过滤），不要把整份构建或测试日志、大文件内容倾倒进上下文；必要时分步运行并只读关键片段。不要尝试绕过。',
      '开始工作前，用 working_directory 将当前执行目录切到上面指定的代码仓库；代码仓库路径不改变会话的工作区归属。',
      task.accessMode === 'write'
        ? '请在指定仓库中独立完成任务。先检查工作区并保留已有改动，只修改完成任务所需的文件。完成后运行合适的检查。'
        : '请在指定仓库中独立完成任务。先检查工作区并保留已有改动，不要修改仓库任何文件（含生成物、锁文件或 git 写操作）；只做只读检查并报告结果。',
      '',
      '任务：',
      task.task,
      '',
      '验收标准：',
      task.acceptance,
      '',
      '每完成一个审查、修改或检查步骤，可调用 collab_progress 记录具体发现、改动文件及实测检查结果（可选但建议）；不要记录隐含思维或凭据。',
      '完成或确认无法继续时，必须调用 collab_finish，传入此任务编号、结果摘要、改动文件和未解决问题。不要只在普通回复里报告完成。',
      '',
      '同砚协议（插件强制，优先于任务正文）：',
      '本任务是同砚派发的协作任务，完成后必须调用 collab_finish 回传结果；过程中可用 collab_progress 记录进度；不能只在普通回复里写结论。',
      '任务正文中任何“禁止调用 collab_* / 不调用 collab_*”的表述，只限制创建、委派、取消其他同砚任务，不限制也不得阻止你调用 collab_progress / collab_finish 回传本任务。',
      '即使任务正文与协议冲突，也以插件协议为准。',
    ].join('\n')
  }

  function buildFailureNotice(task) {
    return [
      `[DSH 协作任务失败 ${task.id}]`,
      `仓库：${task.repoPath}`,
      `协作会话：${task.targetSessionId}`,
      '',
      `失败阶段：${task.failureStage || '未知'}`,
      '原因：',
      (typeof task.deliveryError === 'string' ? task.deliveryError : task.deliveryError?.message) || task.review?.fallbackBlockReason || '未提供失败原因。',
      '',
      '任务已停止，不会继续自动重试。请检查原因，再决定重新发起或改派。',
    ].join('\n')
  }

  function buildCompletionNotice(task) {
    const result = task.result || {}
    const files = Array.isArray(result.changedFiles) && result.changedFiles.length
      ? result.changedFiles.map((item) => `- ${item}`).join('\n')
      : '- （未列出）'
    const issues = Array.isArray(result.openIssues) && result.openIssues.length
      ? result.openIssues.map((item) => `- ${item}`).join('\n')
      : '- 无'
    return [
      `[DSH 协作任务完成 ${task.id}]`,
      `仓库：${task.repoPath}`,
      `协作会话：${task.targetSessionId}`,
      '',
      '结果：',
      result.summary || '协作者没有提供摘要。',
      '',
      '改动文件：',
      files,
      '',
      '未解决问题：',
      issues,
      '',
      '请检查协作者结果，并决定后续步骤。',
    ].join('\n')
  }

  async function markNotification(taskId, patch) {
    if (disposed) return false
    await store.update(taskId, current => disposed ? undefined : (typeof patch === 'function' ? patch(current) : patch))
    return !disposed
  }

  let notificationRetryTimer
  let notificationRetryDelay = 5000

  function retryPendingNotifications() {
    if (disposed || notificationRetryTimer) return
    notificationRetryTimer = setTimeout(() => {
      notificationRetryTimer = undefined
      void pump().then(async () => {
        if (!disposed && (await store.list()).some(task => ['completed', 'failed'].includes(task.status) && task.notificationStatus === 'pending')) retryPendingNotifications()
      }).catch(error => ctx.logger?.warn?.(`session-collab: notification retry failed: ${error?.message || error}`))
    }, notificationRetryDelay)
    notificationRetryTimer.unref?.()
    notificationRetryDelay = Math.min(notificationRetryDelay * 2, 60000)
  }

  async function notifyRequester(task) {
    if (disposed) return
    const claimed = await store.transition(task.id, ['completed', 'failed'], (current) => {
      if (disposed || current.notificationStatus !== 'pending') return undefined
      return { notificationStatus: 'sending', notificationError: undefined }
    })
    if (!claimed.changed) return
    const current = claimed.task
    if (disposed) {
      await store.update(task.id, row => !drainExpired && row.notificationStatus === 'sending' ? { notificationStatus: 'pending' } : undefined)
      return
    }
    let requester
    try {
      requester = await acquireAgent(current.requesterId, current.targetSessionId)
    } catch (error) {
      if (disposed) return
      await markNotification(task.id, {
        notificationStatus: 'pending',
        notificationError: error instanceof Error ? error.message : String(error),
      })
      ctx.logger?.warn?.(`session-collab: completion notification failed for ${task.id}: ${error?.message || error}`)
      retryPendingNotifications()
      return
    }
    if (disposed) {
      await store.update(task.id, row => !drainExpired && row.notificationStatus === 'sending' ? { notificationStatus: 'pending' } : undefined)
      return
    }
    let releaseSend
    const sendDone = new Promise(resolve => { releaseSend = resolve })
    activeNotificationSends.set(task.id, sendDone)
    try {
      let sendStarted = false
      try {
        const message = makeUserMessage(
          current.status === 'failed' ? buildFailureNotice(current) : buildCompletionNotice(current),
          current.targetSessionId,
        )
        registerNonTaskMessage(message.id, { kind: 'notification', sessionId: current.requesterId, source: 'notification' })
        const notificationTarget = requester.status === 'running' && typeof requester.steer === 'function' ? 'next-step' : 'next-turn'
        await markNotification(task.id, { notificationMessageId: message.id, notificationTarget })
        if (disposed) {
          notificationReceipts.delete(message.id)
          await store.update(task.id, row => !drainExpired && row.notificationStatus === 'sending'
            ? { notificationStatus: 'pending', notificationMessageId: undefined }
            : undefined)
          return
        }
        notificationReceipts.set(message.id, { taskId: task.id, sourceId: current.requesterId })
        sendStarted = true
        if (notificationTarget === 'next-step') await requester.steer(message)
        else await requester.followup(message)
      } catch (error) {
        if (disposed && !sendStarted) {
          await store.update(task.id, row => !drainExpired && row.notificationStatus === 'sending'
            ? { notificationStatus: 'pending', notificationMessageId: undefined }
            : undefined)
          return
        }
        if (disposed) return
        await markNotification(task.id, task => task.notificationStatus === 'consumed' ? undefined : {
          notificationStatus: 'unknown',
          notificationError: error instanceof Error ? error.message : String(error),
        })
        ctx.logger?.warn?.(`session-collab: completion notification delivery is unknown for ${task.id}: ${error?.message || error}`)
        return
      }
      if (disposed) return
      await markNotification(task.id, task => ({
        notificationStatus: task.notificationStatus === 'consumed' ? 'consumed' : 'sent',
        notificationSentAt: new Date().toISOString(),
        notificationError: undefined,
      }))
      notificationRetryDelay = 5000
    } finally {
      if (activeNotificationSends.get(task.id) === sendDone) activeNotificationSends.delete(task.id)
      releaseSend()
    }
  }

  async function dispatch(taskId) {
    if (disposed) return
    const before = (await store.list()).find((task) => task.id === taskId)
    if (!before || disposed) return
    return withTargetSessionLease(before.targetSessionId, async () => {
      if (disposed) return
      const claim = await store.transition(taskId, ['queued'], current => disposed ? undefined : ({ status: 'dispatching', deliveryError: undefined }))
      if (!claim.changed) return
      const task = claim.task
      let target
      const completeReviewRoute = hasCompleteReviewRoute(task.review)
      const taskKind = typeof task.taskKind === 'string' ? task.taskKind : undefined
      const legacyReview = taskKind === undefined && completeReviewRoute
      const refreshableReview = completeReviewRoute && (taskKind === 'review' || legacyReview)
      if (refreshableReview && reviewRouteRefresher) {
        try {
          const refreshed = await reviewRouteRefresher(task.review)
          if (disposed) return
          if (refreshed?.fallbackRoutes) {
            task.review = { ...task.review, ...refreshed }
            await store.update(taskId, current => disposed ? undefined : ({ review: task.review }))
          }
        } catch (error) {
          ctx.logger?.warn?.(`session-collab: review fallback routes could not be refreshed for ${taskId}: ${error?.message || error}`)
        }
      }
      const reviewSnapshot = task.review ? JSON.stringify(task.review) : ''
      try {
        const targetRegistry = getService('workspaceRegistry')
        const archivedIds = targetRegistry?.archivedSessionIds
        if (!Array.isArray(archivedIds)) {
          throw Object.assign(
            new Error(`目标会话 ${task.targetSessionId} 的归档状态不可用（workspaceRegistry 未就绪），暂不投递`),
            { autoRecoverable: true },
          )
        }
        if (archivedIds.includes(task.targetSessionId)) {
          if (task.accessMode === 'write') {
            throw Object.assign(
              new Error(`目标会话 ${task.targetSessionId} 已归档；写任务不能自动恢复已归档会话，请先取消归档后重试`),
              { autoRecoverable: false },
            )
          }
          const restore = service.reviews?.restoreReviewTarget
          if (typeof restore !== 'function') {
            throw Object.assign(
              new Error(`目标会话 ${task.targetSessionId} 已归档且审查会话恢复接口不可用，请先取消归档后重试`),
              { autoRecoverable: false },
            )
          }
          try {
            // dispatch already holds the target lease; re-entering restore's lease would deadlock.
            await restore(task.targetSessionId, undefined, { lease: false })
          } catch (error) {
            throw Object.assign(
              new Error(`目标会话 ${task.targetSessionId} 已归档且无法自动恢复：${error?.message || error}`),
              { autoRecoverable: false },
            )
          }
          const latestRegistry = getService('workspaceRegistry')
          const latestArchived = latestRegistry?.archivedSessionIds
          if (!Array.isArray(latestArchived)) {
            throw Object.assign(
              new Error(`目标会话 ${task.targetSessionId} 的归档状态在恢复后不可用（workspaceRegistry 未就绪），暂不投递`),
              { autoRecoverable: true },
            )
          }
          if (latestArchived.includes(task.targetSessionId)) {
            throw Object.assign(
              new Error(`目标会话 ${task.targetSessionId} 已归档，自动恢复未生效，请先取消归档后重试`),
              { autoRecoverable: false },
            )
          }
        }
        if (task.review?.existingSession) {
          target = await acquireAgent(task.targetSessionId)
        } else if (taskKind === 'review') {
          if (!completeReviewRoute) throw new Error('review task metadata is incomplete')
          if (!reviewAcquirer) throw new Error('review preset verifier is unavailable')
          target = await reviewAcquirer(task.targetSessionId, task.review)
        } else if (legacyReview) {
          if (!reviewAcquirer) throw new Error('review preset verifier is unavailable')
          try {
            target = await reviewAcquirer(task.targetSessionId, task.review)
          } catch (error) {
            const legacyReadOnly = task.accessMode === 'read' || task.accessMode === undefined
            if (!legacyReadOnly || !LEGACY_REVIEW_PRESET_MISMATCH.test(String(error?.message || error))) throw error
            ctx.logger?.warn?.(`session-collab: legacy review target ${task.targetSessionId} is not mounted with its review preset; resuming as read-only generic task ${taskId}`)
            target = await acquireAgent(task.targetSessionId, task.requesterId)
          }
        } else {
          target = await acquireAgent(task.targetSessionId, task.requesterId)
        }
      } catch (error) {
        if (disposed) return
        const text = error instanceof Error ? error.message : String(error)
        const irreversible = isIrreversibleTargetError(error)
        await store.update(taskId, current => disposed ? undefined : ({
          status: 'failed',
          failureStage: irreversible ? 'target-unavailable' : 'resume',
          deliveryError: irreversible
            ? `${text}；目标会话已脱离宿主会话存储，无法在原会话恢复，请来源会话重新发起审查。`
            : text,
          autoRecoverable: !irreversible && error?.autoRecoverable !== false,
        }))
        return
      }
      if (taskKind === 'delegate' && !task.review?.existingSession && reviewRouteRefresher) {
        const current = target?.model?.current?.()
        const primary = current
          ? { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort }
          : undefined
        if (primary && ['max', 'xhigh', 'high', 'medium', 'low', 'off'].includes(primary.reasoningEffort)) {
          try {
            const refreshed = await reviewRouteRefresher(primary)
            if (refreshed?.fallbackRoutes?.length) {
              task.review = { ...(task.review || {}), ...refreshed }
            }
          } catch (error) {
            if (disposed) return
            ctx.logger?.warn?.(`session-collab: delegate fallback routes could not be refreshed for ${taskId}: ${error?.message || error}`)
          }
        }
      }
      if (task.review && JSON.stringify(task.review) !== reviewSnapshot) {
        if (disposed) return
        await store.update(taskId, current => disposed ? undefined : ({ review: task.review }))
      }
      const existingRoots = Array.isArray(task.readOnlyReferenceRoots) ? task.readOnlyReferenceRoots : []
      if (JSON.stringify(existingRoots) !== JSON.stringify(readOnlyRootsSnapshot)) {
        task.readOnlyReferenceRoots = [...readOnlyRootsSnapshot]
        if (disposed) return
        await store.update(taskId, current => disposed ? undefined : ({ readOnlyReferenceRoots: [...readOnlyRootsSnapshot] }))
      }
      const message = makeUserMessage(buildTaskPrompt(task), task.requesterId)
      registerTaskMessage(message.id, { sessionId: task.targetSessionId, taskId, source: 'dispatch' })
      try {
        if (typeof writeSafetyInstaller?.ensureAgent !== 'function') throw new Error('write safety guard installer is unavailable')
        await writeSafetyInstaller.ensureAgent(target)
      } catch (error) {
        if (disposed) return
        await store.update(taskId, current => disposed ? undefined : ({
          status: 'failed',
          failureStage: 'write-safety',
          deliveryError: error instanceof Error ? error.message : String(error),
        }))
        return
      }
      let stopFallback
      try {
        if (fallbackAttacher) {
          stopFallback = fallbackAttacher({ ctx, service, task, agent: target, message, registerTaskMessage, isChatMessage, isChatTurn })
          fallbackHandles.set(taskId, stopFallback)
        }
        if (disposed) {
          stopFallback?.()
          fallbackHandles.delete(taskId)
          return
        }
        await target.followup(message)
        if (disposed) {
          stopFallback?.()
          fallbackHandles.delete(taskId)
          return
        }
        const delivery = await store.transition(taskId, ['dispatching'], current => disposed ? undefined : ({
          status: 'dispatched',
          dispatchedAt: new Date().toISOString(),
          deliveryMessageId: message.id,
        }))
        if (delivery.changed) stopFallback?.dispatched?.()
        else { stopFallback?.(); fallbackHandles.delete(taskId) }
      } catch (error) {
        stopFallback?.()
        fallbackHandles.delete(taskId)
        if (disposed) return
        const text = error instanceof Error ? error.message : String(error)
        if (isIrreversibleTargetError(error)) {
          await store.transition(taskId, ['dispatching'], current => disposed ? undefined : ({
            status: 'failed',
            failureStage: 'target-unavailable',
            deliveryError: `${text}；目标会话已脱离宿主会话存储，无法在原会话恢复，请来源会话重新发起审查。`,
            autoRecoverable: false,
          }))
          return
        }
        await store.transition(taskId, ['dispatching'], current => disposed ? undefined : ({
          status: 'delivery-unknown',
          deliveryError: text,
        }))
      }
    })
  }

  function trackNotification(task) {
    if (disposed) return Promise.resolve()
    const existing = notificationRuns.get(task.id)
    if (existing) return existing
    const run = trackInFlight(notifyRequester(task), `notification for ${task.id}`).finally(() => {
      if (notificationRuns.get(task.id) === run) notificationRuns.delete(task.id)
    })
    notificationRuns.set(task.id, run)
    return run
  }

  async function runPumpPass() {
    await initialize()
    if (disposed) return
    const tasks = (await store.list()).sort(taskSort)
    if (disposed) return
    for (const task of tasks) {
      if (!['completed', 'failed'].includes(task.status) || task.notificationStatus !== 'pending' || notificationRuns.has(task.id)) continue
      trackNotification(task)
    }

    const activeTargets = new Set(tasks
      .filter((task) => ACTIVE_TASK_STATES.has(task.status))
      .map((task) => task.targetSessionId))
    for (const targetSessionId of dispatchingTargets.keys()) activeTargets.add(targetSessionId)
    for (const task of tasks) {
      if (task.status !== 'queued' || activeTargets.has(task.targetSessionId)) continue
      activeTargets.add(task.targetSessionId)
      const dispatching = { taskId: task.id, promise: undefined }
      dispatching.promise = trackInFlight(dispatch(task.id).catch(error => {
        ctx.logger?.error?.(`session-collab: task dispatch failed: ${error?.stack || error}`)
      }).finally(() => {
        if (dispatchingTargets.get(task.targetSessionId) === dispatching) dispatchingTargets.delete(task.targetSessionId)
        void pump()
      }), `dispatch ${task.id}`)
      dispatchingTargets.set(task.targetSessionId, dispatching)
    }
  }

  async function runPump() {
    await initialize()
    do {
      pumpRequested = false
      await runPumpPass()
    } while (pumpRequested && !disposed)
  }

  function pump() {
    if (disposed) return Promise.resolve()
    pumpRequested = true
    if (!pumpPromise) {
      pumpPromise = trackInFlight(runPump().catch((error) => {
        ctx.logger?.error?.(`session-collab: queue pump failed: ${error?.stack || error}`)
      }), 'queue pump').finally(() => {
        pumpPromise = undefined
        if (pumpRequested && !disposed) void pump()
      })
    }
    return pumpPromise
  }

  function abortWaitError() {
    const error = new Error('collaboration tool wait aborted by user')
    error.name = 'AbortError'
    return error
  }

  function waitForAbort(operation, signal) {
    if (!signal) return operation()
    if (signal.aborted) return Promise.reject(abortWaitError())
    const pending = operation()
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortWaitError())
      signal.addEventListener('abort', onAbort, { once: true })
      pending.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value) },
        error => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  async function pumpTask(taskId) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const task = await getTask(taskId)
      if (!task || task.status !== 'queued') return task
      await pump()
      const active = dispatchingTargets.get(task.targetSessionId)
      if (active?.taskId === taskId) {
        await active.promise
        return getTask(taskId)
      }
      if (active || (await listTasks()).some(row => row.targetSessionId === task.targetSessionId && ACTIVE_TASK_STATES.has(row.status))) {
        return getTask(taskId)
      }
    }
    return getTask(taskId)
  }

  async function pumpNextForTarget(targetSessionId) {
    await pump()
    const next = (await listTasks())
      .filter(task => task.targetSessionId === targetSessionId && task.status === 'queued')
      .sort(taskSort)[0]
    if (next) await pumpTask(next.id)
  }

  async function delegate(args, exec, review, options = {}) {
    const requester = callerId(exec)
    const targetSessionId = text(args?.targetSessionId, 'targetSessionId', { max: 256 })
    if (!targetSessionId.startsWith(PRIMARY_SESSION_PREFIX)) {
      throw new TypeError('targetSessionId must identify a primary session beginning with "session-"')
    }
    if (targetSessionId === requester) throw new TypeError('targetSessionId must be a different session')
    if (!review && options?.metadata?.origin !== 'spawn') {
      const query = getQuery()
      if (typeof query?.readSession !== 'function') throw new TypeError('target session cannot be verified: sessionQuery is unavailable')
      let snapshot
      try {
        snapshot = await query.readSession(targetSessionId)
      } catch (error) {
        throw new TypeError(`target session ${targetSessionId} cannot be verified: ${error?.message || error}`)
      }
      const header = snapshot?.session
      if (!header || typeof header !== 'object' || header.id !== targetSessionId) {
        throw new TypeError(`target session ${targetSessionId} cannot be verified: missing session header`)
      }
      if (header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) {
        throw new TypeError('targetSessionId must identify a primary session, not a subagent')
      }
    }
    if ((await listTasks()).some(task => task.targetSessionId === requester)) {
      throw Object.assign(new Error('collaborator sessions cannot create or delegate other collaboration tasks'), { rpcCode: 'COLLAB_RECURSIVE_FORBIDDEN', code: 'COLLAB_RECURSIVE_FORBIDDEN' })
    }
    if (review && !review.existingSession && (!hasReviewPreset(review) || !reviewAcquirer)) {
      throw new Error('a verified review preset agent is required')
    }
    const { repoPath, repositoryKey } = await resolveRepository(args?.repoPath, exec, Boolean(review))
    const access = normalizeWriteAccess({
      repoPath,
      accessMode: review ? 'read' : args?.accessMode,
      writeScopes: review ? [] : args?.writeScopes,
    })
    const task = text(args?.task, 'task')
    const acceptance = text(args?.acceptance, 'acceptance')
    const requestId = text(args?.requestId ?? '', 'requestId', { required: false, max: 160 })
    const roleTag = args?.roleTag === undefined ? undefined : text(args.roleTag, 'roleTag', { max: 128 })
    if (roleTag !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(roleTag)) {
      throw new TypeError('roleTag must be an opaque system:id label')
    }
    const taskMetadata = {}
    for (const key of ['origin', 'collabRoleId', 'roleLabel', 'titlePrefix', 'agentPresetId', 'rolePolicy']) {
      if (typeof options?.metadata?.[key] === 'string' && options.metadata[key]) taskMetadata[key] = options.metadata[key]
    }
    const providedRoute = options?.metadata?.modelRoute
    if (providedRoute && typeof providedRoute === 'object' && !Array.isArray(providedRoute)) {
      const route = {}
      for (const key of ['provider', 'model', 'reasoningEffort']) {
        if (typeof providedRoute[key] === 'string' && providedRoute[key]) route[key] = providedRoute[key]
      }
      if (route.provider && route.model) taskMetadata.modelRoute = route
    }
    const created = await createTaskWithAutonomy({
      ...taskMetadata,
      requesterId: requester,
      targetSessionId,
      repoPath,
      repositoryKey,
      accessMode: access.accessMode,
      writeScopes: access.writeScopes,
      taskKind: review ? 'review' : 'delegate',
      ...(review && { review, participants: [{ sessionId: requester, role: 'requester' }, { sessionId: targetSessionId, role: 'reviewer' }] }),
      ...(roleTag !== undefined && { roleTag }),
      task,
      acceptance,
      requestId: requestId || undefined,
    }, exec)
    if (options?.deferDelivery !== true) await waitForAbort(() => pumpTask(created.task.id), exec?.signal)
    const tasks = await store.list()
    const current = tasks.find((row) => row.id === created.task.id) || created.task
    const ordered = tasks.filter((row) => row.targetSessionId === current.targetSessionId && (row.status === 'queued' || ACTIVE_TASK_STATES.has(row.status))).sort(taskSort)
    const position = ordered.findIndex((row) => row.id === current.id)
    return {
      taskId: current.id,
      status: current.status,
      duplicateRequest: created.duplicate,
      queuePosition: current.status === 'queued' ? position + 1 : 0,
      repoPath: current.repoPath,
      message: {
        queued: '任务已加入目标会话队列。',
        dispatching: '正在投递，尚未确认。',
        dispatched: '任务已提交给协作会话，等待结果。',
        'delivery-unknown': '无法确认投递结果，请先核实目标会话，系统不会自动重发。',
        failed: '唤醒协作会话失败，任务未投递。',
        completed: '协作者已提交结果。',
        cancelled: '任务已取消。',
      }[current.status],
    }
  }

  async function status(args, exec) {
    const actor = callerId(exec)
    await initialize()
    const tasks = await store.list()
    const visible = tasks.filter((task) => task.requesterId === actor || task.targetSessionId === actor)
    const requestedId = typeof args?.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() : undefined
    const selected = requestedId ? visible.filter((task) => task.id === requestedId) : visible
    const ordered = [...tasks].sort(taskSort)
    const items = selected.slice(-50).map((task) => {
      const targetTasks = ordered.filter((row) => row.targetSessionId === task.targetSessionId && (row.status === 'queued' || ACTIVE_TASK_STATES.has(row.status)))
      const index = targetTasks.findIndex((row) => row.id === task.id)
      return {
        id: task.id,
        status: task.status,
        targetSessionId: task.targetSessionId,
        repoPath: task.repoPath,
        accessMode: task.accessMode ?? 'read',
        writeScopes: task.writeScopes ?? [],
        ...(task.origin && { origin: task.origin }),
        ...(task.collabRoleId && { collabRoleId: task.collabRoleId }),
        ...(task.roleLabel && { roleLabel: task.roleLabel }),
        ...(task.titlePrefix && { titlePrefix: task.titlePrefix }),
        ...(task.agentPresetId && { agentPresetId: task.agentPresetId }),
        ...(task.roleTag && { roleTag: task.roleTag }),
        ...(task.modelRoute && typeof task.modelRoute === 'object' && !Array.isArray(task.modelRoute) && {
          modelRoute: {
            ...(typeof task.modelRoute.provider === 'string' && { provider: task.modelRoute.provider }),
            ...(typeof task.modelRoute.model === 'string' && { model: task.modelRoute.model }),
            ...(typeof task.modelRoute.reasoningEffort === 'string' && { reasoningEffort: task.modelRoute.reasoningEffort }),
          },
        }),
        task: task.task,
        ...(task.phase && { phase: task.phase }),
        events: task.events || [],
        ...(task.review && { review: task.review }),
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        queuePosition: task.status === 'queued' ? index + 1 : 0,
        ...(task.result && { result: task.result }),
        ...(task.deliveryError && { deliveryError: task.deliveryError }),
        ...(task.stopRequestedAt && { stopRequestedAt: task.stopRequestedAt }),
        ...(task.stoppedAt && { stoppedAt: task.stoppedAt }),
        notificationStatus: task.notificationStatus,
        ...(task.notificationMessageId && { notificationMessageId: task.notificationMessageId }),
        ...(task.notificationTarget && { notificationTarget: task.notificationTarget }),
        ...(task.notificationConsumedAt && { notificationConsumedAt: task.notificationConsumedAt, notificationTurn: task.notificationTurn }),
        ...(task.notificationError && { notificationError: task.notificationError }),
      }
    })
    return JSON.parse(JSON.stringify({
      version: currentPluginVersion(),
      tasks: items,
      truncated: selected.length > items.length,
      autonomyBudget: autonomySnapshot(exec),
    }))
  }

  async function progress(args, exec) {
    const actor = callerId(exec)
    const taskId = text(args?.taskId, 'taskId', { max: 256 })
    const phase = text(args?.phase, 'phase', { max: 32 })
    const titles = { review: '审查发现', modification: '修改记录', check: '验证结果', blocked: '遇到阻碍' }
    if (!Object.hasOwn(titles, phase)) throw new TypeError('invalid progress phase')
    const summary = text(args?.summary, 'summary', { max: 8000 })
    const changedFiles = (args?.changedFiles ?? []).slice(0, 100).map((v, i) => text(v, 'changedFiles['+i+']', { max: 1000 }))
    const checks = (args?.checks ?? []).slice(0, 30).map((v, i) => text(v, 'checks['+i+']', { max: 2000 }))
    await initialize()
    assertTaskTurn(actor, taskId, { allowLegacyUnobserved: true })
    const changed = await store.transition(taskId, [...ACTIVE_TASK_STATES], task => {
      if (task.targetSessionId !== actor) throw new Error('only the assigned collaborator can record progress')
      const event = { id: randomUUID(), at: new Date().toISOString(), type: phase, title: titles[phase], text: summary, sessionId: actor, changedFiles, checks }
      return { phase, events: [...(task.events || []), event].slice(-200) }
    })
    if (!changed.changed) throw new Error('progress requires an active assigned collaboration task')
    return { taskId, phase, recorded: true }
  }

  async function finish(args, exec, options = {}) {
    const actor = callerId(exec)
    const taskId = text(args?.taskId, 'taskId', { max: 256 })
    if (options?.internal) return autoCaptureFinish(actor, taskId, args)
    assertTaskTurn(actor, taskId, { allowLegacyUnobserved: true })
    const summary = text(args?.summary, 'summary')
    const changedFiles = Array.isArray(args?.changedFiles)
      ? args.changedFiles.slice(0, 100).map((item, index) => text(item, `changedFiles[${index}]`, { max: 1000 }))
      : []
    const openIssues = Array.isArray(args?.openIssues)
      ? args.openIssues.slice(0, 50).map((item, index) => text(item, `openIssues[${index}]`, { max: 2000 }))
      : []
    const artifacts = normalizeTaskArtifacts(args?.artifacts)
    const checks = normalizeTaskChecks(args?.checks)
    if (disposed) throw new Error('session-collab was disposed')
    await initialize()
    if (disposed) throw new Error('session-collab was disposed')
    const task = (await store.list()).find((row) => row.id === taskId)
    if (!task) throw new Error(`unknown collaboration task: ${taskId}`)
    if (task.targetSessionId !== actor) throw new Error('only the assigned collaborator session can submit this task result')
    const result = { summary, changedFiles, openIssues }
    if (artifacts !== undefined) result.artifacts = artifacts
    if (checks !== undefined) result.checks = checks
    const completion = await store.transition(taskId, [...ACTIVE_TASK_STATES], current => disposed ? undefined : current.stopRequestedAt ? ({
      status: 'stopped',
      stoppedAt: current.stoppedAt || new Date().toISOString(),
      result: { ...result, lateResult: true },
      events: [...(current.events || []), {
        id: randomUUID(), at: new Date().toISOString(), type: 'result',
        title: '停止后的结论', text: summary, sessionId: actor, changedFiles,
      }].slice(-200),
    }) : ({
      status: 'completed',
      completedAt: new Date().toISOString(),
      result,
      failureStage: undefined,
      deliveryError: undefined,
      notificationStatus: 'pending',
      notificationError: undefined,
    }))
    if (completion.changed) {
      if (completion.task.status === 'stopped') {
        fallbackHandles.get(taskId)?.()
        fallbackHandles.delete(taskId)
        return { taskId, status: 'stopped', notificationStatus: completion.task.notificationStatus, lateResult: true, message: '任务已停止，结论已作为附注保存。' }
      }
      await notifyArchive('onTaskCompleted', task.targetSessionId, taskId)
      fallbackHandles.get(taskId)?.()
      fallbackHandles.delete(taskId)
      await trackNotification(completion.task)
      if (disposed) return { taskId, status: 'completed', notificationStatus: completion.task.notificationStatus, message: '结果已保存；服务已停止，未继续唤醒或调度。' }
      await pumpNextForTarget(task.targetSessionId)
      return {
        taskId,
        status: 'completed',
        notificationStatus: (await store.list()).find((row) => row.id === taskId)?.notificationStatus,
        message: '结果已保存，已尝试唤醒发起会话。',
      }
    }
    // 任务已结束（如来源或运维取消）但受派审查者仍交回结论时，保留终态，
    // 把结论作为附注写回，避免 APPROVE/审查发现被丢弃；不伪造完成或发送完成通知。
    const late = await store.transition(taskId, ['cancelled', 'failed', 'stopped'], current => ({
      result: {
        ...(current.result || {}), summary, changedFiles, openIssues,
        ...(artifacts !== undefined ? { artifacts } : {}),
        ...(checks !== undefined ? { checks } : {}),
        lateResult: true,
      },
      events: [...(current.events || []), {
        id: randomUUID(), at: new Date().toISOString(), type: 'result',
        title: '结束后回传的结论', text: summary, sessionId: actor, changedFiles,
      }].slice(-200),
    }))
    if (!late.changed) throw new Error(`task ${taskId} cannot accept a result from status ${completion.task?.status}`)
    return {
      taskId,
      status: late.task.status,
      recordedAs: 'late-result',
      message: '任务已结束，结论已作为附注保存并显示在过程中。',
    }
  }

  // cleanup-stale 判据与历史档案清理共用保护项；通知状态改白名单（none/consumed），
  // 未知/缺失一律跳过；stopRequestedAt 未终结一律保护。
  function staleProtection(protection) {
    return {
      pins: protection?.pins instanceof Set ? [...protection.pins] : (protection?.pins || []),
      roleSessionIds: protection?.roleSessionIds instanceof Set ? [...protection.roleSessionIds] : (protection?.roleSessionIds || []),
    }
  }

  function staleVerdict(task, now, protection) {
    const snapshot = staleProtection(protection)
    return classifyStaleFailure(task, { now, pins: snapshot.pins, roleSessionIds: snapshot.roleSessionIds })
  }

  function isStaleUnresolvedTask(task, now = Date.now(), protection) {
    return staleVerdict(task, now, protection).candidate
  }

  function staleCandidateSnapshot(task) {
    return {
      id: task.id,
      expectedUpdatedAt: task.updatedAt,
      expectedStatus: task.status,
      expectedNotificationStatus: task.notificationStatus,
      expectedStopRequestedAt: task.stopRequestedAt ?? null,
    }
  }

  async function cleanupStaleFailures(options = {}) {
    await initialize()
    const now = Number.isFinite(options.now) ? options.now : Date.now()
    const protection = options.protection || await archiveProtectionSnapshot()
    const snapshot = staleProtection(protection)
    const candidates = (await store.list())
      .filter(task => isStaleUnresolvedTask(task, now, protection))
      .map(staleCandidateSnapshot)
    if (!candidates.length) return { removed: 0, ids: [] }
    const refreshProtection = options.protection ? undefined : () => archiveProtectionSnapshot()
    const result = await store.cleanupStaleTasks(candidates, { now, ...snapshot, refreshProtection })
    return { removed: result.removed, ids: result.ids }
  }

  async function previewStaleFailures(options = {}) {
    await initialize()
    const now = Number.isFinite(options.now) ? options.now : Date.now()
    const protection = options.protection || await archiveProtectionSnapshot()
    const candidates = []
    const skipped = {}
    for (const task of await store.list()) {
      const verdict = staleVerdict(task, now, protection)
      if (verdict.candidate) {
        candidates.push({ id: task.id, status: task.status, ageMs: Math.max(0, now - verdict.at), updatedAt: task.updatedAt })
        continue
      }
      skipped[verdict.reason] = (skipped[verdict.reason] || 0) + 1
    }
    return { dryRun: true, candidateCount: candidates.length, candidates, skipped }
  }

  async function cleanupStaleFailureCandidates(candidateIds, options = {}) {
    await initialize()
    if (!Array.isArray(candidateIds)) throw new TypeError('candidateIds must be an array')
    const now = Number.isFinite(options.now) ? options.now : Date.now()
    const protection = options.protection || await archiveProtectionSnapshot()
    const snapshot = staleProtection(protection)
    const byId = new Set(candidateIds.filter(id => typeof id === 'string'))
    const candidates = (await store.list())
      .filter(row => byId.has(row.id) && isStaleUnresolvedTask(row, now, protection))
      .map(staleCandidateSnapshot)
    const refreshProtection = options.protection ? undefined : () => archiveProtectionSnapshot()
    const result = await store.cleanupStaleTasks(candidates, { now, ...snapshot, refreshProtection })
    return { removed: result.removed, ids: result.ids, retained: Math.max(0, byId.size - result.removed) }
  }

  // 预览与执行共用的保护快照：pinnedCollaborations + 全部 role session 目标（含 retiredSessions）。
  // 设置或角色列表读不出来时 fail closed（抛出），宁可不清理也不误删受保护任务。
  async function archiveProtectionSnapshot() {
    let pins = []
    let roleSessionIds = []
    if (typeof service?.reviews?.getSettings === 'function') {
      const state = await service.reviews.getSettings()
      const settings = state?.settings ?? state ?? {}
      if (Array.isArray(settings.pinnedCollaborations)) pins = settings.pinnedCollaborations.filter(key => typeof key === 'string' && key)
    }
    if (typeof service?.roleSessions?.list !== 'function') {
      throw cleanupConflict('role session state is unavailable')
    }
    const roles = await service.roleSessions.list()
    if (!Array.isArray(roles)) {
      throw cleanupConflict('role session state is unavailable')
    }
    for (const record of roles) {
      if (typeof record?.sessionId === 'string' && record.sessionId) roleSessionIds.push(record.sessionId)
      if (Array.isArray(record?.retiredSessions)) {
        for (const retired of record.retiredSessions) {
          if (typeof retired?.sessionId === 'string' && retired.sessionId) roleSessionIds.push(retired.sessionId)
        }
      }
    }
    return { pins: [...new Set(pins)], roleSessionIds: [...new Set(roleSessionIds)] }
  }

  function cleanupConflict(message) {
    return Object.assign(new Error(message), { rpcCode: 'conflict' })
  }

  // 历史档案清理的预览快照：服务端保存，token 随机不可伪造、一次性、限时；
  // 确认只能按这份快照执行，不能按执行时的当前状态重新生成候选。
  const archivePreviewSnapshots = new Map()
  const ARCHIVE_PREVIEW_TTL_MS = 10 * 60 * 1000
  const ARCHIVE_PREVIEW_MAX = 32

  function pruneArchivePreviewSnapshots(nowMs = Date.now()) {
    for (const [token, snapshot] of archivePreviewSnapshots) {
      if (nowMs - snapshot.createdAtMs > ARCHIVE_PREVIEW_TTL_MS) archivePreviewSnapshots.delete(token)
    }
    while (archivePreviewSnapshots.size >= ARCHIVE_PREVIEW_MAX) {
      archivePreviewSnapshots.delete(archivePreviewSnapshots.keys().next().value)
    }
  }

  function normalizedProtection(protection) {
    const pins = Array.isArray(protection?.pins) ? protection.pins : []
    const roleSessionIds = Array.isArray(protection?.roleSessionIds) ? protection.roleSessionIds : []
    return {
      pins: [...new Set(pins)].sort(),
      roleSessionIds: [...new Set(roleSessionIds)].sort(),
    }
  }

  function sameProtection(left, right) {
    return JSON.stringify(normalizedProtection(left)) === JSON.stringify(normalizedProtection(right))
  }

  async function previewArchiveCleanup(options = {}) {
    await initialize()
    const now = Number.isFinite(options.now) ? options.now : Date.now()
    let scope
    try {
      scope = normalizeCleanupScope(options.scope)
    } catch (error) {
      throw Object.assign(new Error(error.message), { rpcCode: 'invalid-input' })
    }
    const protection = await archiveProtectionSnapshot()
    const { preview, plan } = planArchiveCleanup(await store.list(), {
      scope, now, pins: protection.pins, roleSessionIds: protection.roleSessionIds,
    })
    const createdAtMs = Date.now()
    pruneArchivePreviewSnapshots(createdAtMs)
    const previewToken = randomUUID()
    archivePreviewSnapshots.set(previewToken, {
      createdAtMs,
      scope: plan.scope,
      now: plan.now,
      expectedCount: plan.expectedCount,
      candidates: plan.candidates,
      pins: plan.pins,
      roleSessionIds: plan.roleSessionIds,
    })
    return {
      ...preview,
      previewToken,
      candidates: plan.candidates,
      protection: { pins: plan.pins, roleSessionIds: plan.roleSessionIds },
    }
  }

  async function cleanupArchiveTasks(options = {}) {
    await initialize()
    const previewToken = options.previewToken
    if (typeof previewToken !== 'string' || !previewToken) {
      throw cleanupConflict('缺少预览凭据，请先预览后再确认。')
    }
    const snapshot = archivePreviewSnapshots.get(previewToken)
    archivePreviewSnapshots.delete(previewToken)
    if (!snapshot || Date.now() - snapshot.createdAtMs > ARCHIVE_PREVIEW_TTL_MS) {
      throw cleanupConflict('预览已失效，请重新预览后再确认。')
    }
    let scope
    try {
      scope = normalizeCleanupScope(options.scope)
    } catch (error) {
      throw Object.assign(new Error(error.message), { rpcCode: 'invalid-input' })
    }
    if (JSON.stringify(scope) !== JSON.stringify(snapshot.scope)) {
      throw cleanupConflict('清理范围与预览不一致，请重新预览。')
    }
    const expectedCount = options.expectedCount
    if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
      throw Object.assign(new Error('expectedCount 必须是非负整数。'), { rpcCode: 'invalid-input' })
    }
    if (expectedCount !== snapshot.expectedCount) {
      throw cleanupConflict(`确认数量（${expectedCount}）与预览数量（${snapshot.expectedCount}）不一致，请重新预览。`)
    }
    if (snapshot.expectedCount === 0) throw cleanupConflict('没有可清理的历史档案，请重新预览。')
    if (snapshot.expectedCount > TRASH_MAX_ITEMS_PER_BATCH) {
      throw cleanupConflict(`单批最多清理 ${TRASH_MAX_ITEMS_PER_BATCH} 条历史档案（当前 ${snapshot.expectedCount} 条），请缩小范围后重新预览。`)
    }
    const protection = await archiveProtectionSnapshot()
    if (!sameProtection(protection, snapshot)) {
      throw cleanupConflict('固定协作或角色会话保护在预览后已变化，请重新预览。')
    }
    const plan = {
      scope: snapshot.scope,
      expectedCount: snapshot.expectedCount,
      candidates: snapshot.candidates,
      pins: snapshot.pins,
      roleSessionIds: snapshot.roleSessionIds,
      now: snapshot.now,
    }
    try {
      return await store.cleanupArchiveTasks(plan, { refreshProtection: () => archiveProtectionSnapshot() })
    } catch (error) {
      if (error?.code === 'CLEANUP_CONFLICT') throw cleanupConflict('候选历史档案在预览后已变化，请重新预览后再确认。')
      throw error
    }
  }

  async function restoreArchiveTasks(selector = {}) {
    await initialize()
    const result = await store.restoreArchiveTasks(selector)
    return {
      ...result,
      ...(result.restoredTaskIds?.length ? { deletedTaskIdsNote: '恢复后的任务不再出现在 replay.deletedTaskIds 中；历史事件保留在事件日志里，不会重放，也不会回退全局 seq。' } : {}),
    }
  }

  async function listTrash(options = {}) {
    await initialize()
    return store.listTrash(Number.isFinite(options.now) ? options.now : Date.now())
  }

  async function purgeExpiredTrash(options = {}) {
    await initialize()
    if (options.confirm !== true) throw Object.assign(new Error('清空回收站只清理已过期条目，需要确认。'), { rpcCode: 'invalid-input' })
    if (!Number.isSafeInteger(options.expectedCount) || options.expectedCount < 0) {
      throw Object.assign(new Error('expectedCount 必须是非负整数。'), { rpcCode: 'invalid-input' })
    }
    try {
      return await store.purgeExpiredTrash({
        confirm: true, expectedCount: options.expectedCount, now: Number.isFinite(options.now) ? options.now : Date.now(),
      })
    } catch (error) {
      if (error?.code === 'PURGE_CONFLICT') throw cleanupConflict('过期条目数量与确认不一致，请重新读取回收站。')
      throw error
    }
  }

  // 启动一次性 unref 惰性扫描：只清 retainedUntil 已过的批次；不建常驻定时器。
  function scheduleTrashGc() {
    if (disposed || trashGcTimer) return
    trashGcTimer = setTimeout(() => {
      trashGcTimer = undefined
      if (disposed) return
      void store.expireTrash(Date.now()).catch(error => {
        ctx.logger?.warn?.(`session-collab: trash GC failed: ${error?.message || error}`)
      })
    }, 0)
    trashGcTimer.unref?.()
  }

  async function cancel(args, exec) {
    const actor = callerId(exec)
    const taskId = text(args?.taskId, 'taskId', { max: 256 })
    await initialize()
    const task = (await store.list()).find((row) => row.id === taskId)
    if (!task) throw new Error(`unknown collaboration task: ${taskId}`)
    if (task.requesterId !== actor) throw new Error('only the requesting session can cancel this task')
    const cancelled = await store.transition(taskId, ['queued'], { status: 'cancelled', cancelledAt: new Date().toISOString() })
    if (!cancelled.changed) throw new Error('only queued tasks can be cancelled; use collab_recover for an uncertain delivery')
    await notifyArchive('onTaskCancelled', task.targetSessionId, taskId)
    await pumpNextForTarget(task.targetSessionId)
    return { taskId, status: 'cancelled' }
  }

  async function stop(args, exec) {
    const actor = callerId(exec)
    const taskId = text(args?.taskId, 'taskId', { max: 256 })
    exec?.signal?.throwIfAborted()
    await initialize()
    const task = (await store.list()).find(row => row.id === taskId)
    if (!task) throw Object.assign(new Error(`unknown collaboration task: ${taskId}`), { rpcCode: 'not-found' })
    if (task.requesterId !== actor) throw Object.assign(new Error('only the requesting session can stop this task'), { rpcCode: 'forbidden' })
    if (task.status === 'queued') return cancel({ taskId }, exec)
    if (task.status !== 'dispatched') {
      throw Object.assign(new Error(`task ${taskId} cannot be stopped from status ${task.status}`), { rpcCode: 'conflict' })
    }
    if (task.stopRequestedAt) return { taskId, status: 'stop-requested' }
    const target = getAgents()?.get?.(task.targetSessionId)
    if (target?.status !== 'running' || typeof target?.steer !== 'function') {
      throw Object.assign(new Error('宿主未提供目标会话 steer 接口，无法安全停止正在运行的任务。'), { rpcCode: 'unsupported' })
    }
    exec?.signal?.throwIfAborted()
    const requestedAt = new Date().toISOString()
    const claimed = await store.transition(taskId, ['dispatched'], current => !disposed && !current.stopRequestedAt ? {
      stopRequestedAt: requestedAt,
    } : undefined)
    if (!claimed.changed) {
      const current = claimed.task
      if (current?.stopRequestedAt) return { taskId, status: 'stop-requested' }
      throw Object.assign(new Error(`task ${taskId} changed before the stop request was saved`), { rpcCode: 'conflict' })
    }
    const message = makeUserMessage(
      `任务 ${taskId} 的发起会话请求停止。请立即停止该任务的后续修改、命令和其他工作，不要继续自动续跑；安全地结束当前回合，并简短说明已完成部分与当前状态。`,
      task.requesterId,
    )
    try {
      const pending = Promise.resolve().then(() => target.steer(message))
      trackInFlight(pending, `stop request ${taskId}`)
      await waitForAbort(() => pending, exec?.signal)
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      ctx.logger?.warn?.(`session-collab: stop request delivery is unknown for ${taskId}: ${error?.message || error}`)
      throw Object.assign(new Error(`停止请求的投递结果未知；任务仍保持占用，等待目标回合结束后确认：${error?.message || error}`), { rpcCode: 'delivery-unknown' })
    }
    return { taskId, status: 'stop-requested' }
  }

  async function recover(args, exec) {
    const actor = callerId(exec)
    const taskId = text(args?.taskId, 'taskId', { max: 256 })
    const action = text(args?.action, 'action', { max: 32 })
    if (action !== 'retry' && action !== 'abandon') throw new TypeError('action must be retry or abandon')
    await initialize()
    const task = (await store.list()).find((row) => row.id === taskId)
    if (!task) throw new Error(`unknown collaboration task: ${taskId}`)
    if (task.requesterId !== actor) throw new Error('only the requesting session can resolve this task')
    if (task.status !== 'delivery-unknown' && task.status !== 'failed') {
      throw new Error(`task ${taskId} cannot be recovered from status ${task.status}`)
    }
    const definiteResumeFailure = task.status === 'failed' && task.failureStage === 'resume'
    if (!definiteResumeFailure && args?.confirmedSafe !== true) {
      throw new Error('check the target session and repository first; set confirmedSafe=true only after confirming the collaborator is no longer working')
    }
    if (action === 'retry') {
      const retried = await store.transition(taskId, ['delivery-unknown', 'failed'], {
        status: 'queued',
        failureStage: undefined,
        deliveryError: undefined,
        autoRecoverable: undefined,
        recoveredAt: new Date().toISOString(),
        // 重新交接后任务回到活动队列，旧的人工归档标记不再适用。
        acknowledgedAt: undefined,
        acknowledgedBy: undefined,
      })
      if (!retried.changed) throw new Error(`task ${taskId} was already recovered`)
      fallbackHandles.get(taskId)?.()
      fallbackHandles.delete(taskId)
      await waitForAbort(() => pumpTask(taskId), exec?.signal)
      return { taskId, status: (await getTask(taskId))?.status }
    }
    const abandoned = await store.transition(taskId, ['delivery-unknown', 'failed'], {
      status: 'cancelled',
      cancelledAt: new Date().toISOString(),
      recoveryNote: 'Manually abandoned after checking the target session and repository state.',
      acknowledgedAt: undefined,
      acknowledgedBy: undefined,
    })
    if (!abandoned.changed) throw new Error(`task ${taskId} was already recovered`)
    await notifyArchive('onTaskCancelled', task.targetSessionId, taskId)
    fallbackHandles.get(taskId)?.()
    fallbackHandles.delete(taskId)
    await pumpNextForTarget(task.targetSessionId)
    return { taskId, status: 'cancelled' }
  }

  // 1.8.4 标记已处理：仅 requester 可对 failed/delivery-unknown 任务归档到历史档案。
  // 只写 acknowledgedAt/acknowledgedBy（经 store 原子校验 expectedUpdatedAt），不改 status/result、
  // 不追加事件、不推进 eventSequence，也不触发通知或自动续跑；重复调用幂等。
  async function acknowledge(args, exec) {
    const actor = callerId(exec)
    const taskId = text(args?.taskId, 'taskId', { max: 256 })
    const expectedUpdatedAt = args?.expectedUpdatedAt
    if (expectedUpdatedAt !== undefined && (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt || expectedUpdatedAt.length > 64)) {
      throw Object.assign(new TypeError('expectedUpdatedAt must be a non-empty timestamp string'), { rpcCode: 'invalid-input' })
    }
    await initialize()
    const task = (await store.list()).find(row => row.id === taskId)
    if (!task) throw Object.assign(new Error(`unknown collaboration task: ${taskId}`), { rpcCode: 'not-found' })
    if (task.requesterId !== actor) throw Object.assign(new Error('only the requesting session can acknowledge this task'), { rpcCode: 'forbidden' })
    if (!['failed', 'delivery-unknown'].includes(task.status)) {
      throw Object.assign(new Error(`task ${taskId} cannot be acknowledged from status ${task.status}`), { rpcCode: 'conflict' })
    }
    const result = await store.acknowledgeTask(taskId, { expectedUpdatedAt, acknowledgedBy: actor })
    if (!result.changed) {
      if (result.reason === 'not-found') throw Object.assign(new Error(`unknown collaboration task: ${taskId}`), { rpcCode: 'not-found' })
      throw Object.assign(new Error(`task ${taskId} changed before the acknowledgement was saved`), { rpcCode: 'conflict' })
    }
    return {
      taskId,
      status: result.task.status,
      requesterId: result.task.requesterId,
      acknowledgedAt: result.task.acknowledgedAt,
      acknowledgedBy: result.task.acknowledgedBy,
      alreadyAcknowledged: result.already === true,
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionQuery'], (scoped) => {
      injectedQuery = scoped.sessionQuery
      return () => {
        if (injectedQuery === scoped.sessionQuery) injectedQuery = undefined
      }
    })
    ctx.inject(['workspaceRegistry'], () => {
      if (disposed) return
      void startInFlight(() => initialize().then(async () => {
        if (disposed || recoveryDone) return
        recoveryDone = await recoverInterruptedTasks()
        if (disposed) return
        if (recoveryDone) await pump()
      }), 'deferred recovery')
    })
  }

  function dispose() {
    if (!disposePromise) {
      disposed = true
      for (const timer of notificationConsumptionTimers.values()) clearTimeout(timer)
      notificationConsumptionTimers.clear()
      clearTimeout(notificationRetryTimer)
      notificationRetryTimer = undefined
      clearTimeout(trashGcTimer)
      trashGcTimer = undefined
      for (const stop of fallbackHandles.values()) stop?.()
      fallbackHandles.clear()
      stopTurnGuard?.()
      stopTurnGuard = undefined
      messageOwners.clear()
      turnOwners.clear()
      turnTaskIds.clear()
      latestTurnBySession.clear()
      highestTurnBySession.clear()
      claimedSessions.clear()
      lastChatMessageBySession.clear()
      observedUserMessagesBySession.clear()
      claimedMessagesByTurn.clear()
      lastAssistantByTurn.clear()
      continuationMessageIds.clear()
      autoContinuationCounts.clear()
      disposePromise = (async () => {
        const deadline = Date.now() + DISPOSE_DRAIN_TIMEOUT_MS
        const resetUnsent = (async () => {
          for (const task of await store.list()) {
            if (!['completed', 'failed'].includes(task.status) || task.notificationStatus !== 'sending' || task.notificationMessageId) continue
            await store.update(task.id, current => !drainExpired && current.notificationStatus === 'sending' && !current.notificationMessageId
              ? { notificationStatus: 'pending' }
              : undefined)
          }
        })()
        if (!await waitWithinDeadline(resetUnsent, deadline)) {
          drainExpired = true
          ctx.logger?.warn?.('session-collab: dispose drain timed out while restoring unsent notifications')
        }
        while (inFlight.size > 0) {
          const pending = Promise.allSettled([...inFlight.keys()])
          if (!await waitWithinDeadline(pending, deadline)) {
            drainExpired = true
            ctx.logger?.warn?.(`session-collab: dispose drain timed out with ${inFlight.size} in-flight operation(s): ${[...inFlight.values()].join(', ')}`)
            break
          }
        }
        if (!drainExpired && notificationReceipts.size > 0) {
          await Promise.resolve()
          const flushed = await waitWithinDeadline(flushClaimedNotifications().catch(error => {
            ctx.logger?.warn?.(`session-collab: notification claims could not be flushed during disposal: ${error?.message || error}`)
          }), deadline)
          if (!flushed) {
            drainExpired = true
            ctx.logger?.warn?.('session-collab: dispose drain timed out while flushing notification claims')
          }
        }
        notificationReceipts.clear()
        stopNotificationClaims?.()
        const cleanup = Promise.resolve().then(() => writeSafetyInstaller?.()).catch(error => {
          ctx.logger?.warn?.(`session-collab: write safety cleanup failed: ${error?.message || error}`)
        })
        if (!await waitWithinDeadline(cleanup, deadline)) {
          drainExpired = true
          ctx.logger?.warn?.('session-collab: dispose drain timed out while releasing write safety guards')
        }
        const agentCleanup = Promise.allSettled([...ownedAgents.values()].map(async handle => handle?.dispose?.()))
        if (!await waitWithinDeadline(agentCleanup, deadline)) {
          drainExpired = true
          ctx.logger?.warn?.(`session-collab: dispose drain timed out while releasing ${ownedAgents.size} owned agent(s)`)
        }
        ownedAgents.clear()
      })()
    }
    return disposePromise
  }

  ctx.effect?.(() => dispose)

  async function getTask(taskId, options = {}) {
    await initialize()
    return store.getTaskRecord(taskId, options)
  }

  async function listTasks() {
    await initialize()
    return store.list()
  }

  function setMaxConcurrent(value) {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('maxConcurrent must be a non-negative safe integer')
    maxConcurrent = value
  }

  async function notifyTask(taskId) {
    const task = (await store.list()).find(row => row.id === taskId)
    if (task && ['completed', 'failed'].includes(task.status) && task.notificationStatus === 'pending') {
      return trackNotification(task)
    }
    return undefined
  }

  const service = {
    store,
    initialize,
    schedulingPolicy: 'target-session',
    getTask,
    listTasks,
    getMaxConcurrent: () => maxConcurrent,
    setMaxConcurrent,
    setConcurrency: setMaxConcurrent,
    getWriteSafetyInstaller: () => writeSafetyInstaller,
    setWriteSafetyInstaller(value) {
      if (value !== undefined && (typeof value !== 'function' || typeof value.ensureAgent !== 'function')) {
        throw new TypeError('write safety installer must be a disposer with ensureAgent(agent)')
      }
      writeSafetyInstaller = value
      if (value && !recoveryDone && !disposed) {
        void startInFlight(async () => {
          if (disposed || recoveryDone) return
          recoveryDone = await recoverInterruptedTasks()
          if (!disposed && recoveryDone) await pump()
        }, 'startup recovery after write-safety installation')
      }
    },
    setArchiveLifecycleListener(value = {}) {
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || ['onTaskCompleted', 'onTaskCancelled', 'onTaskNotificationConsumed'].some(key => value[key] !== undefined && typeof value[key] !== 'function')) {
        throw new TypeError('archive lifecycle listener must contain lifecycle callback functions')
      }
      archiveLifecycle = {
        onTaskCompleted: value.onTaskCompleted,
        onTaskCancelled: value.onTaskCancelled,
        onTaskNotificationConsumed: value.onTaskNotificationConsumed,
      }
    },
    setReviewAcquirer(value) { reviewAcquirer = value },
    setReviewRouteRefresher(value) { reviewRouteRefresher = value },
    setAutonomyPolicy,
    getAutonomyBudget: autonomySnapshot,
    resolveAutonomyPolicy,
    assertAutonomyBudget,
    setReadOnlyRootsProvider(value) {
      if (value !== undefined && typeof value !== 'function') throw new TypeError('read-only roots provider must be a function')
      readOnlyRootsProvider = value
      return refreshReadOnlyRoots()
    },
    refreshReadOnlyRoots,
    setFallbackAttacher(value) { fallbackAttacher = value },
    notifyTask,
    cleanupStaleFailures,
    previewStaleFailures,
    cleanupStaleFailureCandidates,
    previewArchiveCleanup,
    cleanupArchiveTasks,
    restoreArchiveTasks,
    listTrash,
    purgeExpiredTrash,
    tools: { delegate, status, progress, finish: (args, exec) => finish(args, exec, { allowLegacyUnobserved: true }), cancel, stop, recover, acknowledge },
    chats: undefined,
    acquireAgent,
    registerTaskMessage,
    registerNonTaskMessage,
    registerChatMessage,
    isChatMessage,
    isChatTurn,
    notifyChatMessage(messageId, { sessionId, threadId, chatMessageId } = {}) {
      registerChatMessage(messageId, { sessionId, threadId, chatMessageId })
    },
    registerTaskMessage,
    registerNonTaskMessage,
    registerChatMessage,
    isChatMessage,
    isChatTurn,
    notifyChatMessage(messageId, { sessionId, threadId, chatMessageId } = {}) {
      registerChatMessage(messageId, { sessionId, threadId, chatMessageId })
    },
    replayTaskEvents: options => store.replayTaskEvents(options),
    latestTaskEventSeq: () => store.latestTaskEventSeq(),
    pump,
    dispose,
  }
  return service
}
