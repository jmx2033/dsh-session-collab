import { readFile } from 'node:fs/promises'
import { classifyTask, normalizeAccessControl, relationshipKey, taskStats } from './collaboration.js'
import { getBuiltinCollabRole, listBuiltinCollabRoles, normalizeCollabRoleId, resolveCollabRoleAccess } from './collab-roles.js'
import { COLLAB_PROACTIVITY_LEVELS, WRITABLE_SETTING_KEYS, normalizeModules, normalizeRoleOverrides, normalizeSessionDefaults, normalizeWorkspacePolicies, settingsFileGeneration } from './settings.js'
import { TASK_EVENT_API_VERSION } from './session-api.js'
import { normalizeModelRoute } from './collab-role-config.js'
import { normalizeCleanupScope } from './archive-cleanup.js'
import { SNAPSHOT_ACTIVE_STATUSES } from './task-states.js'

function check(condition, message, code = 'invalid-input') {
  if (!condition) throw Object.assign(new Error(message), { rpcCode: code })
}

function fields(value, allowed) {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).every(key => allowed.includes(key)), '请求字段不符合要求。')
}

function text(value, key, limit, optional = false) {
  check(typeof value === 'string' && value.length <= limit && !value.includes('\0') && (optional || value.trim()), `${key} 格式或长度不正确。`)
  return value.trim()
}

function sessionId(value) {
  const id = text(value, 'sessionId', 256)
  check(/^session-[\w.-]+$/.test(id), '需要主会话 ID。')
  return id
}

function settingsPatch(patch) {
  if (patch && typeof patch === 'object' && Object.hasOwn(patch, 'pinnedCollaborations')) {
    check(false, '固定关系必须通过关系动作修改。')
  }
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const legacy of ['reviewFullAccess', 'reviewSubagents', 'spawnPermissionPreset']) {
      check(!Object.hasOwn(patch, legacy), `${legacy} 为只读兼容字段，不再接受更新。`)
    }
  }
  fields(patch, [...WRITABLE_SETTING_KEYS, 'schedulingPolicy'])
  check(Object.keys(patch).length, '请提供需要更新的设置。')
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'reviewPreset') check(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 64, '审查预设须为宿主预设 ID。')
    else if (key === 'schedulingPolicy') check(value === 'target-session', '调度策略固定为 target-session。')
    else if (key === 'defaultView') check(value === 'relationships' || value === 'tasks', '默认视图需为 relationships 或 tasks。')
    else if (['smartWorkspace', 'showStats', 'moveCompletedToHistory', 'moveCancelledToHistory', 'autoArchiveEnabled', 'hideArchivedCollabSessions'].includes(key)) {
      check(typeof value === 'boolean', `${key} 需要布尔值。`)
    } else if (['maxAutoCollabPerTask', 'archiveConcurrency', 'temporaryArchiveMinutes', 'reusedArchiveHours', 'historyRetentionDays'].includes(key)) {
      check(Number.isSafeInteger(value) && value >= 0, `${key} 应为非负安全整数。`)
    } else if (key === 'pollIntervalMs') check(Number.isInteger(value) && value >= 2000 && value <= 60000, '刷新间隔应为 2–60 秒。')
    else if (key === 'defaultWorkspace') text(value, key, 4096)
    else if (key === 'sessionDefaults') {
      try { normalizeSessionDefaults(value) } catch (error) { check(false, error?.message || 'sessionDefaults 格式不正确。') }
    }
    else if (key === 'roleOverrides') {
      try { normalizeRoleOverrides(value) } catch (error) { check(false, error?.message || 'roleOverrides 格式不正确。') }
    }
    else if (key === 'roleDefaultAccessModes') {
      check(value && typeof value === 'object' && !Array.isArray(value), 'roleDefaultAccessModes 须为对象。')
      for (const [roleId, mode] of Object.entries(value)) {
        let known = false
        try { normalizeCollabRoleId(roleId); known = true } catch {}
        check(known, `未知内置角色：${roleId}`)
        check(mode === 'read' || mode === 'write', `角色 ${roleId} 的默认访问须为 read 或 write。`)
      }
    }
    else if (key === 'collabProactivity') check(COLLAB_PROACTIVITY_LEVELS.includes(value), 'collabProactivity 须为 manual、low、normal 或 high。')
    else if (key === 'modules') {
      try { normalizeModules(value) } catch (error) { check(false, error?.message || 'modules 格式不正确。') }
    }
    else if (key === 'workspacePolicies') {
      try { normalizeWorkspacePolicies(value) } catch (error) { check(false, error?.message || 'workspacePolicies 格式不正确。') }
    }
    else if (key === 'routePool') check(Array.isArray(value) && value.length <= 64 && value.every(entry => typeof entry === 'string' && entry.length <= 160), 'routePool 须为 provider/model 字符串数组。')
    else if (key === 'roleModelRoutes') {
      check(value && typeof value === 'object' && !Array.isArray(value), 'roleModelRoutes 须为对象。')
      for (const [roleId, route] of Object.entries(value)) {
        let known = false
        try { normalizeCollabRoleId(roleId); known = true } catch {}
        check(known, `未知内置角色：${roleId}`)
        check(route && typeof route === 'object' && !Array.isArray(route), `角色 ${roleId} 的模型路由须为对象。`)
      }
    }
    else if (key === 'readOnlyReferenceRoots') {
      check(Array.isArray(value) && value.length <= 32 && value.every(entry => typeof entry === 'string' && entry.length <= 1024), 'readOnlyReferenceRoots 须为绝对路径字符串数组。')
    }
    else text(value, key, 256, true)
  }
  return patch
}

function participants(task) {
  const rows = Array.isArray(task.participants) ? task.participants : []
  return [task.requesterId, task.targetSessionId, ...rows.map(row => row && typeof row === 'object' ? row.sessionId : undefined)]
}

async function summaries(ctx, signal) {
  const controller = ctx.get('sessionController')
  return controller ? (await controller.list({}, signal)).items : []
}

const legacySnapshotSummaryWarned = new WeakSet()

// Snapshot only needs summaries for participants of the tasks in the current page.
// Never enumerate all sessions here: sessionController.list() cold-decodes every
// session log and the panel repeats this on every page and every poll.
function targetedSummaryRow(ctx, sessionId, projection) {
  let agent
  try {
    agent = hostService(ctx, 'agents')?.get?.(sessionId)
  } catch {
    agent = undefined
  }
  const running = agent?.status === 'running'
  return {
    sessionId,
    running,
    agentAvailable: running || agent?.status === 'idle',
    ...(typeof projection?.values?.workingDirectory === 'string' ? { cwd: projection.values.workingDirectory } : {}),
    projections: projection,
  }
}

const SUMMARY_PROJECTION_TIMEOUT_MS = 800
const SUMMARY_PREFETCH_WAIT_MS = 700
const SUMMARY_CONCURRENCY = 16
const SUMMARY_CACHE_TTL_MS = 15_000
const snapshotSummaryCaches = new WeakMap()

function snapshotSummaryCache(controller) {
  if (!controller || typeof controller.projections !== 'function') return new Map()
  const now = Date.now()
  let entry = snapshotSummaryCaches.get(controller)
  if (!entry || entry.expiresAt <= now) {
    entry = { expiresAt: now + SUMMARY_CACHE_TTL_MS, rows: new Map() }
    snapshotSummaryCaches.set(controller, entry)
  }
  return entry.rows
}

function withSummaryTimeout(promise, timeoutMs = SUMMARY_PROJECTION_TIMEOUT_MS) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`session projection timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function targetedSummaries(ctx, signal, sessionIds, loadLegacyItems) {
  const controller = hostService(ctx, 'sessionController')
  const ids = [...sessionIds]
  if (!controller || ids.length === 0) return new Map()
  if (typeof controller.projections === 'function') {
    const rows = new Map()
    const concurrency = Math.min(SUMMARY_CONCURRENCY, ids.length)
    let next = 0
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const index = next++
        if (index >= ids.length) return
        const sessionId = ids[index]
        try {
          const projection = await withSummaryTimeout(controller.projections({ sessionId }, signal))
          if (projection !== undefined && projection !== null) {
            rows.set(sessionId, targetedSummaryRow(ctx, sessionId, projection))
          }
        } catch (error) {
          ctx.logger?.warn?.(`session-collab: snapshot session projection failed for ${sessionId}: ${error?.message || error}`)
        }
      }
    })
    await Promise.all(workers)
    return rows
  }
  if (typeof controller.list !== 'function') return new Map()
  if (!legacySnapshotSummaryWarned.has(controller)) {
    legacySnapshotSummaryWarned.add(controller)
    ctx.logger?.warn?.('session-collab: snapshot is using legacy sessionController.list() because single-session projections API is unavailable')
  }
  const items = typeof loadLegacyItems === 'function'
    ? await loadLegacyItems()
    : (await controller.list({}, signal))?.items
  const wanted = new Set(ids)
  return new Map((Array.isArray(items) ? items : [])
    .filter(row => wanted.has(row?.sessionId))
    .map(row => [row.sessionId, row]))
}

const CATALOG_BUDGET = 400_000
const CATALOG_TEXT_LIMIT = 4096

function hostService(ctx, key) {
  try { return ctx.get(key) } catch { return undefined }
}

const UNASSIGNED_WORKSPACE_ID = '__unassigned__'

function loadWorkspaceDirectory(ctx) {
  const registry = hostService(ctx, 'workspaceRegistry')
  check(typeof registry?.list === 'function', '工作区目录不可用。')
  const rows = registry.list()
  check(Array.isArray(rows), '工作区目录返回格式不正确。')
  const archived = registry.archivedSessionIds
  check(Array.isArray(archived), '归档会话目录不可用。')
  const workspaces = []
  const workspaceBySession = new Map()
  let truncated = false
  for (const row of rows) {
    const id = typeof row?.id === 'string' && row.id ? row.id : typeof row?.workspaceId === 'string' ? row.workspaceId : ''
    const workspacePath = typeof row?.path === 'string' ? row.path : ''
    if (!id || id.length > 256 || !workspacePath) {
      truncated = true
      continue
    }
    const title = typeof row.title === 'string' && row.title ? row.title : id
    const workspace = { id, path: workspacePath.slice(0, CATALOG_TEXT_LIMIT), title: title.slice(0, CATALOG_TEXT_LIMIT) }
    if (workspace.path.length !== workspacePath.length || workspace.title.length !== title.length) truncated = true
    workspaces.push(workspace)
    if (Array.isArray(row.sessionIds)) {
      for (const sessionId of row.sessionIds) {
        if (typeof sessionId === 'string' && !workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, id)
      }
    }
  }
  return { archived: new Set(archived), workspaces, workspaceBySession, truncated }
}

function currentWorkingDirectory(ctx, row) {
  if (typeof row?.sessionId !== 'string') return ''
  try {
    const agent = hostService(ctx, 'agents')?.get(row.sessionId)
    const live = agent?.session && hostService(ctx, 'workingDirectory')?.get?.(agent.session)
    if (typeof live === 'string' && live.trim()) return live
  } catch {}
  const projected = row.projections?.values?.workingDirectory
  if (typeof projected === 'string' && projected.trim()) return projected
  return typeof row.cwd === 'string' ? row.cwd : ''
}

function unavailableReason(row, workspaceId, archived, cwd = '', allowArchived = false) {
  if (typeof row?.sessionId !== 'string' || !row.sessionId.startsWith('session-')) return '只支持主会话。'
  if (row.origin === 'subagent' || row.parentSessionId) return '子会话不能作为审查会话。'
  if (archived.has(row.sessionId) && !allowArchived) return '已归档会话不能用于审查。'
  if (row.formatStatus === 'migration-required') return '会话格式需要先迁移。'
  if (typeof cwd !== 'string' || !cwd.trim()) return '会话没有可核实的工作目录。'
  if (!workspaceId) return '无法确认会话工作区归属。'
}

async function createdReviewSessionIds(reviews) {
  if (typeof reviews?.listCreatedReviewSessionIds !== 'function') return new Set()
  const ids = await reviews.listCreatedReviewSessionIds()
  check(Array.isArray(ids) && ids.every(id => typeof id === 'string' && id), '审查会话来源不可用。')
  return new Set(ids)
}

function sessionWorkspaceId(row, directory) {
  return directory.workspaceBySession.get(row?.sessionId) || UNASSIGNED_WORKSPACE_ID
}

async function sessionCatalog(ctx, signal, reviews, service) {
  const controller = hostService(ctx, 'sessionController')
  check(typeof controller?.list === 'function', '会话目录不可用。')
  const [page, directory, createdIds] = await Promise.all([
    controller.list({}, signal),
    Promise.resolve(loadWorkspaceDirectory(ctx)),
    createdReviewSessionIds(reviews),
  ])
  check(Array.isArray(page?.items), '会话目录返回格式不正确。')
  const sessionRows = []
  for (const row of page.items) {
    const id = row?.sessionId
    if (typeof id !== 'string' || id.length > 256) {
      directory.truncated = true
      continue
    }
    const workspaceId = sessionWorkspaceId(row, directory)
    const title = typeof row.projections?.values?.title === 'string' && row.projections.values.title || id
    const cwd = currentWorkingDirectory(ctx, row)
    sessionRows.push({ row, id, workspaceId, title, cwd })
  }
  const hasUnassigned = sessionRows.some(row => row.workspaceId === UNASSIGNED_WORKSPACE_ID)
  const result = { workspaces: [], sessions: [], truncated: directory.truncated, effectiveModules: service.effectiveModules }
  let remaining = CATALOG_BUDGET - JSON.stringify(result).length - 4
  function append(rows, item) {
    const size = JSON.stringify(item).length + 1
    if (size > remaining) {
      result.truncated = true
      return false
    }
    remaining -= size
    rows.push(item)
    return true
  }
  for (const row of directory.workspaces) {
    if (!append(result.workspaces, row)) return result
  }
  if (hasUnassigned && !append(result.workspaces, {
    id: UNASSIGNED_WORKSPACE_ID,
    title: '未分配工作区',
    path: '',
    kind: 'unassigned',
  })) return result
  const returnedWorkspaceIds = new Set(result.workspaces.map(row => row.id))
  for (const { row, id, workspaceId, title, cwd } of sessionRows) {
    const archived = directory.archived.has(id)
    const archivedReview = archived && createdIds.has(id)
    const reason = workspaceId !== UNASSIGNED_WORKSPACE_ID && !returnedWorkspaceIds.has(workspaceId)
      ? '所在工作区未能完整返回。'
      : unavailableReason(row, workspaceId, directory.archived, cwd, archivedReview)
    const session = {
      id,
      title: title.slice(0, CATALOG_TEXT_LIMIT),
      workspaceId,
      cwd: cwd.slice(0, CATALOG_TEXT_LIMIT),
      status: row.running ? 'running' : row.agentAvailable ? 'idle' : 'inactive',
      selectable: !reason && cwd.length <= CATALOG_TEXT_LIMIT && title.length <= CATALOG_TEXT_LIMIT,
      ...(archived ? { archived: true } : {}),
      ...(workspaceId === UNASSIGNED_WORKSPACE_ID ? { workspaceKind: 'unassigned' } : {}),
      ...reason ? { unavailableReason: reason } : {},
    }
    if (session.title.length !== title.length || session.cwd.length !== cwd.length) result.truncated = true
    if (!session.selectable && !session.unavailableReason) session.unavailableReason = '会话元数据超过安全字段长度。'
    if (!append(result.sessions, session)) break
  }
  return result
}

const SNAPSHOT_TASK_TEXT_LIMITS = {
  id: 256,
  sequence: 0,
  requestId: 160,
  requesterId: 256,
  targetSessionId: 256,
  repoPath: 4096,
  task: 8000,
  acceptance: 8000,
  accessMode: 64,
  origin: 64,
  collabRoleId: 128,
  roleLabel: 64,
  titlePrefix: 64,
  agentPresetId: 128,
  roleTag: 128,
  status: 64,
  phase: 64,
  createdAt: 64,
  updatedAt: 64,
  dispatchedAt: 64,
  completedAt: 64,
  cancelledAt: 64,
  recoveredAt: 64,
  stopRequestedAt: 64,
  stoppedAt: 64,
  acknowledgedAt: 64,
  acknowledgedBy: 256,
  notificationMessageId: 256,
  notificationTarget: 256,
  notificationConsumedAt: 64,
  notificationTurn: 0,
  failureStage: 64,
  deliveryError: 2048,
  notificationStatus: 64,
  notificationError: 2048,
}
const SNAPSHOT_REVIEW_FIELDS = [
  'existingSession', 'workspace', 'workspaceReason', 'provider', 'model', 'reasoningEffort',
  'fallbackProvider', 'fallbackModel', 'fallbackReasoningEffort', 'fallbackReason', 'preset',
]

function clippedText(value, limit, state) {
  if (typeof value !== 'string') return undefined
  if (value.length > limit) state.clipped = true
  return value.slice(0, limit)
}

function projectedStrings(value, limit, state, countLimit = Infinity) {
  if (!Array.isArray(value)) return undefined
  if (value.length > countLimit) state.clipped = true
  return value.slice(0, countLimit).flatMap(item => {
    const text = clippedText(item, limit, state)
    return text === undefined ? [] : [text]
  })
}

function projectChecks(value, state) {
  if (!Array.isArray(value)) return undefined
  if (value.length > 30) state.clipped = true
  return value.slice(0, 30).flatMap(row => {
    if (typeof row === 'string') return [clippedText(row, 512, state)]
    if (!row || typeof row !== 'object' || Array.isArray(row)) return []
    const check = {}
    for (const key of ['command', 'status', 'output']) {
      const text = clippedText(row[key], key === 'output' ? 2048 : 512, state)
      if (text !== undefined) check[key] = text
    }
    if (Number.isSafeInteger(row.exitCode)) check.exitCode = row.exitCode
    return [check]
  })
}

function projectReview(value, state) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const review = {}
  for (const key of SNAPSHOT_REVIEW_FIELDS) {
    const item = value[key]
    if (typeof item === 'boolean') review[key] = item
    else {
      const text = clippedText(item, key === 'workspace' ? 4096 : 1024, state)
      if (text !== undefined) review[key] = text
    }
  }
  if (Array.isArray(value.fallbackRoutes)) {
    if (value.fallbackRoutes.length > 10) state.clipped = true
    review.fallbackRoutes = value.fallbackRoutes.slice(0, 10).flatMap(route => {
      if (!route || typeof route !== 'object' || Array.isArray(route)) return []
      const projected = {}
      for (const key of ['provider', 'model', 'reasoningEffort']) {
        const text = clippedText(route[key], 256, state)
        if (text !== undefined) projected[key] = text
      }
      return [projected]
    })
  }
  return review
}

function projectResult(value, state) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const result = {}
  const summary = clippedText(value.summary, 2048, state)
  if (summary !== undefined) result.summary = summary
  const changedFiles = projectedStrings(value.changedFiles, 256, state, 100)
  if (changedFiles !== undefined) result.changedFiles = changedFiles
  const openIssues = projectedStrings(value.openIssues, 512, state, 50)
  if (openIssues !== undefined) result.openIssues = openIssues
  // 1.8.3：completed 任务事件被精简时，最终结果的验证命令/状态/输出仍保留在公开投影里。
  if (Array.isArray(value.checks)) {
    if (value.checks.length > 30) state.clipped = true
    result.checks = value.checks.slice(0, 30).flatMap(row => {
      if (typeof row === 'string') return [clippedText(row, 512, state)]
      if (!row || typeof row !== 'object' || Array.isArray(row)) return []
      const check = {}
      for (const [key, limit] of [['name', 200], ['status', 64], ['command', 512], ['summary', 1024]]) {
        const text = clippedText(row[key], limit, state)
        if (text !== undefined) check[key] = text
      }
      if (Number.isSafeInteger(row.exitCode)) check.exitCode = row.exitCode
      if (Number.isSafeInteger(row.durationMs) && row.durationMs >= 0) check.durationMs = row.durationMs
      const output = clippedText(row.output, 2048, state)
      if (output !== undefined) check.output = output
      return [check]
    })
  }
  if (value.autoCaptured === true) result.autoCaptured = true
  if (value.lateResult === true) result.lateResult = true
  return result
}

function projectParticipant(value, state) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const participant = {}
  const sessionId = clippedText(value.sessionId, 256, state)
  const role = clippedText(value.role, 64, state)
  if (sessionId !== undefined) participant.sessionId = sessionId
  if (role !== undefined) participant.role = role
  return participant.sessionId ? participant : undefined
}

function projectTask(task, state, settings = {}) {
  const projected = { events: [] }
  for (const [key, limit] of Object.entries(SNAPSHOT_TASK_TEXT_LIMITS)) {
    if (key === 'sequence' || key === 'notificationTurn') {
      if (Number.isSafeInteger(task[key])) projected[key] = task[key]
      continue
    }
    const value = clippedText(task[key], limit, state)
    if (value !== undefined) projected[key] = value
  }
  if (Array.isArray(task.participants)) {
    if (task.participants.length > 40) state.clipped = true
    projected.participants = task.participants.slice(0, 40).flatMap(row => {
      const item = projectParticipant(row, state)
      return item ? [item] : []
    })
  }
  const review = projectReview(task.review, state)
  if (review !== undefined) projected.review = review
  if (task.modelRoute && typeof task.modelRoute === 'object' && !Array.isArray(task.modelRoute)) {
    const route = {}
    for (const key of ['provider', 'model', 'reasoningEffort']) {
      const value = clippedText(task.modelRoute[key], key === 'reasoningEffort' ? 16 : 128, state)
      if (value !== undefined) route[key] = value
    }
    if (route.provider && route.model) projected.modelRoute = route
  }
  const result = projectResult(task.result, state)
  if (result !== undefined) projected.result = result
  const access = normalizeAccessControl(task.accessMode, task.writeScopes)
  projected.accessMode = access.accessMode
  projected.writeScopes = projectedStrings(access.writeScopes, 1024, state, 50) ?? []
  const key = relationshipKey(task)
  if (task.deliveryError && typeof task.deliveryError === 'object' && !Array.isArray(task.deliveryError)) {
    const failure = {}
    for (const key of ['code', 'reasonKind', 'message', 'deliveryMessageId']) {
      const value = clippedText(task.deliveryError[key], key === 'message' ? 2048 : 256, state)
      if (value !== undefined) failure[key] = value
    }
    if (Number.isSafeInteger(task.deliveryError.turn)) failure.turn = task.deliveryError.turn
    if (Object.keys(failure).length) projected.deliveryError = failure
  }
  const classification = classifyTask(task, settings)
  projected.relationshipKey = key
  projected.isPinned = Array.isArray(settings.pinnedCollaborations) && settings.pinnedCollaborations.includes(key)
  projected.isHistory = classification.isHistory
  projected.needsAttention = classification.needsAttention
  return projected
}

function projectEvent(event, state) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return undefined
  const projected = {}
  for (const key of ['id', 'at', 'type', 'title', 'sessionId']) {
    const text = clippedText(event[key], 256, state)
    if (text !== undefined) projected[key] = text
  }
  for (const key of ['text', 'content']) {
    const text = clippedText(event[key], 8000, state)
    if (text !== undefined) projected[key] = text
  }
  const changedFiles = projectedStrings(event.changedFiles, 256, state, 40)
  if (changedFiles !== undefined) projected.changedFiles = changedFiles
  const checks = projectChecks(event.checks, state)
  if (checks !== undefined) projected.checks = checks
  return projected
}

function fitSnapshotTask(item, state, maxChars) {
  const textFields = [
    [item, 'task'], [item, 'acceptance'], [item, 'repoPath'], [item, 'roleLabel'], [item, 'titlePrefix'], [item, 'agentPresetId'], [item, 'roleTag'], [item, 'deliveryError'], [item, 'notificationError'],
    [item.result, 'summary'],
    [item.review, 'workspace'], [item.review, 'workspaceReason'], [item.review, 'provider'], [item.review, 'model'],
    [item.review, 'reasoningEffort'], [item.review, 'fallbackProvider'], [item.review, 'fallbackModel'],
    [item.review, 'fallbackReasoningEffort'], [item.review, 'fallbackReason'], [item.review, 'preset'],
  ]
  const arrays = [item.result?.openIssues, item.result?.changedFiles, item.review?.fallbackRoutes, item.participants]
  while (JSON.stringify(item).length > maxChars) {
    let longest
    for (const [row, key] of textFields) {
      if (typeof row?.[key] === 'string' && row[key].length > (longest?.value.length ?? 64)) longest = { row, key, value: row[key] }
    }
    if (longest) {
      longest.row[longest.key] = longest.value.slice(0, Math.max(64, Math.floor(longest.value.length / 2)))
      state.clipped = true
      continue
    }
    const array = arrays.find(value => Array.isArray(value) && value.length)
    if (!array) return false
    array.splice(Math.floor(array.length / 2))
    state.clipped = true
  }
  return true
}

function projectSessionSummary(ctx, row, state) {
  const title = row.projections?.values?.title
  const cwd = currentWorkingDirectory(ctx, row)
  const session = {
    id: clippedText(row.sessionId, 256, state),
    title: clippedText(typeof title === 'string' && title || row.sessionId, 1024, state),
    ...(cwd ? { workspace: clippedText(cwd, 4096, state) } : {}),
    status: row.running ? 'running' : row.agentAvailable ? 'idle' : 'inactive',
  }
  while (JSON.stringify(session).length > 4096) {
    const key = typeof session.workspace === 'string' && session.workspace.length > (session.title?.length ?? 64) ? 'workspace' : 'title'
    const value = session[key]
    if (typeof value !== 'string' || value.length <= 64) break
    session[key] = value.slice(0, Math.max(64, Math.floor(value.length / 2)))
    state.clipped = true
  }
  return session
}

// 1.8.3 快照增量：generation 是持久二元组 {store, settings}；mutationRevision 每次提交递增并给被改任务打 lastMutationRevision。
const SNAPSHOT_AREAS = new Set(['all', 'active', 'history'])
const SNAPSHOT_PAGE_TASKS = 100
const SNAPSHOT_BUDGET_CHARS = 400000
const SNAPSHOT_ACTIVE_RECENT = 20
const TASK_EVENT_REPLAY_DEFAULT_LIMIT = 100
const TASK_EVENT_REPLAY_MAX_LIMIT = 500
const snapshotStatsCaches = new WeakMap()

function serverDayKey(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

// stats 缓存键：两个 generation 分量 + mutationRevision + settingsFingerprint + 服务端本地日。
// 只缓存基于完整任务集算出的全局 taskStats；任一分量变化、跨日或设置改变都会失效重算。
function snapshotStats(service, tasks, settings, generation, mutationRevision, now = new Date()) {
  const key = JSON.stringify([generation.store, generation.settings, mutationRevision, JSON.stringify(settings ?? {}), serverDayKey(now)])
  let cache = snapshotStatsCaches.get(service)
  if (!cache) {
    cache = new Map()
    snapshotStatsCaches.set(service, cache)
  }
  if (cache.has(key)) return { ...cache.get(key) }
  cache.clear()
  const stats = taskStats(tasks, settings)
  cache.set(key, { ...stats })
  return stats
}

function snapshotActive(task, settings) {
  if (classifyTask(task, settings).isHistory) return false
  if (SNAPSHOT_ACTIVE_STATUSES.has(task?.status)) return true
  return classifyTask(task, settings).needsAttention === true
}

// 默认 area=all 保持原始 append 顺序；area=active 先放进行中/需关注任务再补最近 N 条，area=history 只放历史任务。
function snapshotCandidates(tasks, settings, area) {
  if (area === 'history') {
    return tasks.filter(task => classifyTask(task, settings).isHistory)
  }
  if (area !== 'active') return tasks
  const active = tasks.filter(task => snapshotActive(task, settings))
  const activeIds = new Set(active.map(task => task.id))
  const recent = tasks
    .filter(task => !activeIds.has(task.id))
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
    .slice(0, SNAPSHOT_ACTIVE_RECENT)
  return [...active, ...recent]
}

// 事件精简只对 completed 且源事件 > 50 的任务启用：保留最近 50 条公开事件，并确保最后一条可信
// result/completed 事件仍在其中（今日完成证据不削弱）。完整公开事件由 task/events/replay 按需展开，
// 所以这种精简不算快照截断；其它任务保留全部公开事件（仍排除 thinking/reasoning）。
function publicTaskEvents(task, full = false) {
  const source = Array.isArray(task?.events) ? task.events : []
  const visible = source.filter(event => event && typeof event === 'object' && !/thinking|reasoning/i.test(String(event.type || '')))
  if (!full && task?.status === 'completed' && source.length > 50) {
    const recent = visible.slice(-50)
    const completion = [...visible].reverse().find(event => event.type === 'result' || event.type === 'completed')
    return completion && !recent.includes(completion) ? [completion, ...recent] : recent
  }
  return visible
}

function snapshotIncrementalMeta(payload) {
  const keys = ['afterSeq', 'generation', 'baseSeq', 'mutationRevision']
  const present = keys.filter(key => payload[key] !== undefined)
  if (present.length === 0) return null
  check(present.length === keys.length, '增量快照需同时提供 afterSeq、generation、baseSeq、mutationRevision。')
  check(Number.isSafeInteger(payload.afterSeq) && payload.afterSeq >= 0, 'afterSeq 应为非负安全整数。')
  check(Number.isSafeInteger(payload.baseSeq) && payload.baseSeq >= 0, 'baseSeq 应为非负安全整数。')
  check(Number.isSafeInteger(payload.mutationRevision) && payload.mutationRevision >= 0, 'mutationRevision 应为非负安全整数。')
  const generation = payload.generation
  check(generation && typeof generation === 'object' && !Array.isArray(generation)
    && Object.keys(generation).every(key => key === 'store' || key === 'settings'), 'generation 仅接受 {store, settings}。')
  check(Number.isSafeInteger(generation.store) && generation.store >= 0
    && Number.isSafeInteger(generation.settings) && generation.settings >= 0, 'generation 分量应为非负安全整数。')
  return {
    afterSeq: payload.afterSeq, baseSeq: payload.baseSeq, mutationRevision: payload.mutationRevision,
    generation: { store: generation.store, settings: generation.settings },
  }
}

// 增量路径：只投影变更任务与其参与会话，受 100 条 / 400000 字符预算约束；任何截断或投影异常返回 null，
// 由调用方 resetCursor:true 全量回退。这里只允许 controller.projections，绝不调用 controller.list()。
async function incrementalSnapshot(ctx, service, payload, signal, state) {
  const { allTasks, settings, stats, capabilities, autonomyBudget, generation, baseSeq, latestSeq, mutationRevision, incremental } = state
  const controller = hostService(ctx, 'sessionController')
  const changed = allTasks.filter(task => (task.lastEventSeq ?? 0) > incremental.afterSeq || (task.lastMutationRevision ?? 0) > incremental.mutationRevision)
  if (changed.length > SNAPSHOT_PAGE_TASKS) return null
  const result = {
    tasks: [], sessions: [], settings, stats, autonomyBudget, truncated: false, nextOffset: null, capabilities, effectiveModules: service.effectiveModules,
    generation, baseSeq, latestSeq, mutationRevision, resetCursor: false, afterSeq: latestSeq,
  }
  if (payload.sessionId !== undefined && typeof service.chats?.summaryFor === 'function') {
    try {
      result.chats = await service.chats.summaryFor(payload.sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: snapshot chat summary failed: ${error?.message || error}`)
    }
  }
  if (changed.length === 0) return result
  const nextOffsetReserve = String(Number.MAX_SAFE_INTEGER).length - 'null'.length
  let remaining = SNAPSHOT_BUDGET_CHARS - JSON.stringify(result).length - nextOffsetReserve
  const append = (rows, item) => {
    const size = JSON.stringify(item).length + 1
    if (size > remaining) return false
    remaining -= size
    rows.push(item)
    return true
  }
  const participantIds = new Set()
  for (const task of changed) for (const id of participants(task)) if (typeof id === 'string' && id) participantIds.add(id)
  const rows = new Map()
  const ids = [...participantIds]
  const concurrency = Math.min(SUMMARY_CONCURRENCY, ids.length)
  let next = 0
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const index = next++
      if (index >= ids.length) return
      const id = ids[index]
      const projection = await withSummaryTimeout(controller.projections({ sessionId: id }, signal))
      if (projection !== undefined && projection !== null) rows.set(id, targetedSummaryRow(ctx, id, projection))
    }
  })
  await Promise.all(workers)
  const linked = new Set()
  for (const task of changed) {
    const taskState = { clipped: false }
    const item = projectTask(task, taskState, settings)
    if (taskState.clipped) return null
    for (const id of new Set(participants(item).filter(value => typeof value === 'string' && value))) {
      const row = rows.get(id)
      if (!row || linked.has(id)) continue
      linked.add(id)
      const sessionState = { clipped: false }
      const summary = projectSessionSummary(ctx, row, sessionState)
      if (sessionState.clipped || !append(result.sessions, summary)) return null
    }
    const events = []
    const eventState = { clipped: false }
    let eventBytes = 0
    for (const event of publicTaskEvents(task)) {
      const projected = projectEvent(event, eventState)
      if (projected === undefined) continue
      const size = JSON.stringify(projected).length + 1
      if (eventBytes + size > remaining) return null
      eventBytes += size
      events.push(projected)
    }
    if (eventState.clipped) return null
    item.events = events
    if (!append(result.tasks, item)) return null
    remaining -= eventBytes
  }
  return result
}

async function snapshot(ctx, service, reviews, payload, signal) {
  fields(payload, ['sessionId', 'offset', 'afterSeq', 'generation', 'baseSeq', 'mutationRevision', 'area', 'cursor'])
  if (payload.sessionId !== undefined) sessionId(payload.sessionId)
  const offset = payload.offset === undefined ? 0 : payload.offset
  check(Number.isSafeInteger(offset) && offset >= 0, '分页offset应为非负安全整数。')
  const area = payload.area === undefined ? 'all' : payload.area
  check(typeof area === 'string' && SNAPSHOT_AREAS.has(area), '快照范围 area 无效。')
  if (payload.cursor !== undefined) check(typeof payload.cursor === 'boolean', 'cursor 应为布尔值。')
  // 1.12.0 游标元数据 opt-in：只有 cursor:true 才启用增量并返回六游标字段；旧客户端带增量字段但不带 cursor 时忽略并返回普通全量页。
  const cursorRequested = payload.cursor === true
  const incremental = cursorRequested ? snapshotIncrementalMeta(payload) : null
  if (incremental) check(offset === 0 && area === 'all', '增量快照只用于默认分区的首屏请求。')
  const [storeSnapshot, settingsPacket] = await Promise.all([
    typeof service.store.snapshotRead === 'function'
      ? service.store.snapshotRead()
      : (async () => {
        const tasks = typeof service.store.listReadOnly === 'function' ? await service.store.listReadOnly() : await service.store.list()
        return { tasks, latestSeq: 0, baseSeq: 0, snapshotGeneration: 1, mutationRevision: 0 }
      })(),
    typeof reviews.getSnapshotSettings === 'function' ? reviews.getSnapshotSettings() : reviews.getSettings(),
  ])
  const settings = settingsPacket.settings
  const allTasks = Array.isArray(storeSnapshot.tasks) ? storeSnapshot.tasks : []
  const latestSeq = Number.isSafeInteger(storeSnapshot.latestSeq) ? storeSnapshot.latestSeq : 0
  const baseSeq = Number.isSafeInteger(storeSnapshot.baseSeq) ? storeSnapshot.baseSeq : latestSeq
  const mutationRevision = Number.isSafeInteger(storeSnapshot.mutationRevision) ? storeSnapshot.mutationRevision : 0
  const generation = {
    store: Number.isSafeInteger(storeSnapshot.snapshotGeneration) ? storeSnapshot.snapshotGeneration : 1,
    settings: settingsFileGeneration({ stateFile: service.store.filePath }),
  }
  const stats = snapshotStats(service, allTasks, settings, generation, mutationRevision)
  const capabilities = {
    createReview: typeof reviews.create === 'function',
    taskActions: typeof service.tools.cancel === 'function' && typeof service.tools.recover === 'function',
    stopTasks: typeof service.tools.stop === 'function',
    relationshipActions: true,
  }
  const autonomyBudget = service.getAutonomyBudget?.({ sourceSessionId: payload.sessionId })
  const controller = hostService(ctx, 'sessionController')
  if (incremental) {
    // 增量条件写死：两个 generation 分量与 baseSeq 完全匹配、afterSeq 落在 [baseSeq, latestSeq]、有 projections。
    const eligible = incremental.generation.store === generation.store
      && incremental.generation.settings === generation.settings
      && incremental.baseSeq === baseSeq
      && baseSeq <= incremental.afterSeq && incremental.afterSeq <= latestSeq
      && typeof controller?.projections === 'function'
    if (eligible) {
      try {
        const delta = await incrementalSnapshot(ctx, service, payload, signal, {
          allTasks, settings, stats, capabilities, autonomyBudget, generation, baseSeq, latestSeq, mutationRevision, incremental, effectiveModules: service.effectiveModules,
        })
        if (delta) return delta
      } catch (error) {
        ctx.logger?.warn?.(`session-collab: incremental snapshot fell back to full: ${error?.message || error}`)
      }
    }
  }
  // 默认全量（含连续 offset 分页与 area opt-in）；增量不满足、被截断或投影异常都回退到这里并 resetCursor:true。
  const candidates = snapshotCandidates(allTasks, settings, area)
  const result = {
    tasks: [], sessions: [], settings, stats, autonomyBudget, truncated: false, nextOffset: null, capabilities, effectiveModules: service.effectiveModules,
    ...(cursorRequested ? { generation, baseSeq, latestSeq, mutationRevision, resetCursor: true, afterSeq: latestSeq } : {}),
    ...(area === 'all' ? {} : { area }),
  }
  const nextOffsetReserve = String(Number.MAX_SAFE_INTEGER).length - 'null'.length
  let remaining = SNAPSHOT_BUDGET_CHARS - JSON.stringify(result).length - nextOffsetReserve
  function append(rows, item) {
    const size = JSON.stringify(item).length + 1
    if (size > remaining) return false
    remaining -= size
    rows.push(item)
    return true
  }
  const summaryCache = snapshotSummaryCache(hostService(ctx, 'sessionController'))
  let legacyListPromise
  const loadLegacyItems = () => {
    if (!legacyListPromise) {
      const controller = hostService(ctx, 'sessionController')
      legacyListPromise = (async () => {
        if (typeof controller?.list !== 'function') return []
        const page = await controller.list({}, signal)
        return Array.isArray(page?.items) ? page.items : []
      })()
    }
    return legacyListPromise
  }
  const loadSummaries = async ids => {
    const missing = []
    for (const id of ids) {
      if (summaryCache.has(id)) continue
      summaryCache.set(id, null)
      missing.push(id)
    }
    if (missing.length === 0) return
    const rows = await targetedSummaries(ctx, signal, missing, loadLegacyItems)
    for (const id of missing) summaryCache.set(id, rows.get(id) ?? null)
  }
  const linkedSessionIds = new Set()
  let cursor = offset
  let stopAfterTask = false
  const prefetchIds = []
  const prefetchSeen = new Set()
  for (let index = cursor; index < Math.min(candidates.length, cursor + 100); index++) {
    for (const id of participants(candidates[index])) {
      if (typeof id === 'string' && id && !summaryCache.has(id) && !prefetchSeen.has(id)) {
        prefetchSeen.add(id)
        prefetchIds.push(id)
      }
    }
  }
  if (prefetchIds.length) {
    let timer
    await Promise.race([
      loadSummaries(prefetchIds).catch(() => {}),
      new Promise(resolve => {
        timer = setTimeout(resolve, SUMMARY_PREFETCH_WAIT_MS)
        timer.unref?.()
      }),
    ]).finally(() => clearTimeout(timer))
    for (const id of prefetchIds) if (!summaryCache.has(id)) summaryCache.set(id, null)
  }
  for (; cursor < candidates.length && result.tasks.length < 100; cursor++) {
    const task = candidates[cursor]
    const state = { clipped: false }
    const item = projectTask(task, state, settings)
    const needed = new Set(participants(item).filter(value => typeof value === 'string' && value))
    await loadSummaries([...needed].filter(id => !summaryCache.has(id)))
    const projectedSessions = []
    const plannedSessionIds = new Set(linkedSessionIds)
    for (const sessionId of needed) {
      if (plannedSessionIds.has(sessionId)) continue
      const row = summaryCache.get(sessionId)
      if (!row) continue
      plannedSessionIds.add(sessionId)
      const sessionState = { clipped: false }
      projectedSessions.push({ value: projectSessionSummary(ctx, row, sessionState), state: sessionState })
    }
    const sessionCost = projectedSessions.reduce((size, row) => size + JSON.stringify(row.value).length + 1, 0)
    if (!fitSnapshotTask(item, state, remaining - sessionCost - 1)) {
      result.truncated = true
      break
    }
    if (!append(result.tasks, item)) {
      result.truncated = true
      break
    }
    if (state.clipped) result.truncated = true
    const firstSessionIndex = result.sessions.length
    let metadataAccepted = true
    for (const row of projectedSessions) {
      if (!append(result.sessions, row.value)) {
        metadataAccepted = false
        break
      }
      linkedSessionIds.add(row.value.id)
      if (row.state.clipped) result.truncated = true
    }
    if (!metadataAccepted) {
      while (result.sessions.length > firstSessionIndex) {
        const removed = result.sessions.pop()
        remaining += JSON.stringify(removed).length + 1
        linkedSessionIds.delete(removed.id)
      }
      result.tasks.pop()
      remaining += JSON.stringify(item).length + 1
      result.truncated = true
      break
    }
    const recent = item.events
    for (const event of publicTaskEvents(task).reverse()) {
      const eventState = { clipped: false }
      const projected = projectEvent(event, eventState)
      if (projected === undefined) continue
      if (!append(recent, projected)) {
        result.truncated = true
        stopAfterTask = true
        break
      }
      if (eventState.clipped) result.truncated = true
    }
    recent.reverse()
    if (stopAfterTask) {
      cursor++
      break
    }
  }
  result.nextOffset = cursor < candidates.length ? cursor : null
  if (result.nextOffset !== null) result.truncated = true
  if (payload.sessionId !== undefined && typeof service.chats?.summaryFor === 'function') {
    try {
      result.chats = await service.chats.summaryFor(payload.sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: snapshot chat summary failed: ${error?.message || error}`)
    }
  }
  return result
}

async function createSpawn(ctx, service, reviews, payload, signal) {
  fields(payload, ['sourceSessionId', 'collabRoleId', 'task', 'acceptance', 'repoPath', 'writeScopes', 'accessMode', 'requestId', 'modelRoute', 'roleTag'])
  const id = sessionId(payload.sourceSessionId)
  check(typeof reviews?.spawn === 'function', '协作会话创建接口不可用。')
  if (payload.writeScopes !== undefined && !Array.isArray(payload.writeScopes)) throw new TypeError('writeScopes must be an array')
  const args = {
    sourceSessionId: id,
    collabRoleId: text(payload.collabRoleId, 'collabRoleId', 128),
    task: text(payload.task, 'task', 24000),
    acceptance: text(payload.acceptance, 'acceptance', 24000),
    ...(payload.repoPath === undefined ? {} : { repoPath: text(payload.repoPath, 'repoPath', 4096) }),
    ...(payload.writeScopes === undefined ? {} : { writeScopes: payload.writeScopes }),
    ...(payload.accessMode === undefined ? {} : { accessMode: text(payload.accessMode, 'accessMode', 16) }),
    ...(payload.requestId === undefined ? {} : { requestId: text(payload.requestId, 'requestId', 160) }),
    ...(payload.roleTag === undefined ? {} : { roleTag: text(payload.roleTag, 'roleTag', 128) }),
  }
  try {
    if (args.roleTag !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(args.roleTag)) {
      throw new TypeError('roleTag must be an opaque system:id label')
    }
    if (payload.modelRoute !== undefined) args.modelRoute = normalizeModelRoute(payload.modelRoute)
    if (['review', 'develop', 'research', 'verify', 'docs'].includes(args.collabRoleId)) {
      normalizeCollabRoleId(args.collabRoleId)
      const overrides = await roleDefaultAccessOverrides(reviews)
      const role = {
        ...getBuiltinCollabRole(args.collabRoleId),
        ...(overrides[args.collabRoleId] ? { defaultAccessMode: overrides[args.collabRoleId] } : {}),
      }
      resolveCollabRoleAccess(role, { accessMode: args.accessMode, writeScopes: args.writeScopes, repoPath: args.repoPath })
    } else if (!/^custom\.[a-z0-9][a-z0-9_.-]{0,56}$/.test(args.collabRoleId)) {
      throw new TypeError('unknown collab role')
    }
  } catch (error) {
    throw Object.assign(new Error(error?.message || '协作角色、权限或模型路由字段无效。'), { rpcCode: 'invalid-input' })
  }
  let rows
  let row
  let agent = hostService(ctx, 'agents')?.get(id)
  if (!agent) {
    rows = await summaries(ctx, signal)
    row = rows.find(item => item.sessionId === id)
    check(row && row.origin !== 'subagent' && row.formatStatus !== 'migration-required', '来源会话不可用。', 'source-unavailable')
    agent = { id, session: { id, header: { id, cwd: row.cwd } } }
  }
  const header = agent.session?.header
  check(agent.id === id && header && (header.id ?? id) === id && (agent.session.id ?? id) === id
    && header.origin !== 'subagent' && !(header.delegationDepth > 0), '来源会话不匹配。', 'source-unavailable')
  signal?.throwIfAborted()
  try {
    return await reviews.spawn(args, { agent, signal, explicit: true })
  } catch (error) {
    if (error?.message === 'requestId was already used for a different collaboration request') {
      throw Object.assign(new Error('此 requestId 已用于不同协作请求。'), { rpcCode: 'conflict' })
    }
    throw error
  }
}

async function createReview(ctx, service, reviews, payload, signal) {
  fields(payload, ['sourceSessionId', 'targetSessionId', 'repoPath', 'task', 'acceptance', 'requestId'])
  const id = sessionId(payload.sourceSessionId)
  const targetId = payload.targetSessionId === undefined ? undefined : sessionId(payload.targetSessionId)
  const args = {
    sourceSessionId: id,
    task: text(payload.task, 'task', 24000),
    acceptance: text(payload.acceptance, 'acceptance', 24000),
    requestId: text(payload.requestId, 'requestId', 160),
    ...(payload.repoPath === undefined ? {} : { repoPath: text(payload.repoPath, 'repoPath', 4096) }),
  }
  signal?.throwIfAborted()
  let rows
  let row
  let agent = hostService(ctx, 'agents')?.get(id)
  if (!agent || targetId) {
    rows = await summaries(ctx, signal)
    row = rows.find(item => item.sessionId === id)
  }
  if (targetId) {
    check(targetId !== id, '来源与审查会话必须不同。')
    const directory = loadWorkspaceDirectory(ctx)
    const sourceWorkspaceId = sessionWorkspaceId(row, directory)
    const sourceCwd = currentWorkingDirectory(ctx, row)
    check(!unavailableReason(row, sourceWorkspaceId, directory.archived, sourceCwd), '来源会话不可用。', 'source-unavailable')
    const target = rows.find(item => item.sessionId === targetId)
    const targetWorkspaceId = sessionWorkspaceId(target, directory)
    const targetCwd = currentWorkingDirectory(ctx, target)
    const archivedTarget = directory.archived.has(targetId)
    const archivedReview = archivedTarget && (await createdReviewSessionIds(reviews)).has(targetId)
    check(!unavailableReason(target, targetWorkspaceId, directory.archived, targetCwd, archivedReview), '审查会话不可用。', 'target-unavailable')
    const existingRequest = args.requestId && (await service.store.list()).find(task => task.requesterId === id && task.requestId === args.requestId)
    check(!target.running || existingRequest, '目标审查会话正在忙碌，请刷新目录后重试。', 'target-busy')
    if (!agent) agent = { id, session: { id, header: { id, cwd: row.cwd || sourceCwd } } }
    const header = agent.session?.header
    check(agent.id === id && header && (header.id ?? id) === id && (agent.session.id ?? id) === id
      && header.origin !== 'subagent' && !(header.delegationDepth > 0), '来源会话不匹配。', 'source-unavailable')
    const review = {
      existingSession: true,
      workspace: targetCwd,
      workspaceReason: `手动选择已有审查对话 ${targetId}，沿用目标当前工作目录 ${targetCwd}`,
    }
    try {
      const preset = hostService(ctx, 'agentPresets')?.composedPreset(hostService(ctx, 'agents')?.get(targetId)?.ctx)
      if (typeof preset === 'string' && preset) review.preset = preset
    } catch {}
    try {
      const current = hostService(ctx, 'agents')?.get(targetId)?.model?.current?.()
      if (typeof current?.provider === 'string' && current.provider && typeof current.model === 'string' && current.model) {
        review.provider = current.provider
        review.model = current.model
        if (typeof current.reasoningEffort === 'string' && current.reasoningEffort) review.reasoningEffort = current.reasoningEffort
      }
    } catch {}
    if (archivedReview) review.preset = 'dsh-stack'
    const delegation = {
      targetSessionId: targetId,
      repoPath: args.repoPath ?? sourceCwd,
      task: args.task,
      acceptance: args.acceptance,
      requestId: args.requestId,
    }
    if (archivedReview && !existingRequest) {
      if (typeof reviews.restoreReviewTarget !== 'function') {
        throw Object.assign(new Error('归档审查会话恢复接口不可用。'), { rpcCode: 'restore-unavailable' })
      }
      try {
        await reviews.restoreReviewTarget(targetId, async () => {
          await service.tools.delegate(delegation, { agent, signal, explicit: true }, review, { deferDelivery: true })
        })
      } catch (error) {
        if (error?.message === 'requestId was already used for a different task payload') {
          throw Object.assign(new Error('此 requestId 已用于不同任务内容。'), { rpcCode: 'conflict' })
        }
        throw Object.assign(new Error(`恢复归档审查会话失败：${error?.message || error}`), { rpcCode: 'restore-unavailable' })
      }
    }
    try {
      return await service.tools.delegate(delegation, { agent, signal, explicit: true }, review)
    } catch (error) {
      if (error?.message === 'requestId was already used for a different task payload') {
        throw Object.assign(new Error('此 requestId 已用于不同任务内容。'), { rpcCode: 'conflict' })
      }
      throw error
    }
  }
  if (!agent) {
    check(row && row.origin !== 'subagent' && row.formatStatus !== 'migration-required', '来源会话不可用。', 'source-unavailable')
    agent = { id, session: { id, header: { id, cwd: row.cwd } } }
  }
  const header = agent.session?.header
  check(agent.id === id && header && (header.id ?? id) === id && (agent.session.id ?? id) === id
    && header.origin !== 'subagent' && !(header.delegationDepth > 0), '来源会话不匹配。', 'source-unavailable')
  signal?.throwIfAborted()
  return reviews.create(args, { agent, signal, explicit: true })
}

async function roleDefaultAccessOverrides(reviews) {
  try {
    const packet = typeof reviews?.getSnapshotSettings === 'function' ? await reviews.getSnapshotSettings() : await reviews?.getSettings?.()
    return packet?.settings?.roleDefaultAccessModes || {}
  } catch {
    return {}
  }
}

async function roleRows(reviews) {
  const overrides = await roleDefaultAccessOverrides(reviews)
  const builtins = listBuiltinCollabRoles().map(role => ({
    ...role, ...(overrides[role.id] ? { defaultAccessMode: overrides[role.id] } : {}), builtin: true,
  }))
  const custom = (await reviews.listCustomCollabRoles()).map(role => ({ ...role, custom: true }))
  return [...builtins, ...custom]
}

async function rolesList(ctx, service, reviews, payload, signal) {
  fields(payload ?? {}, [])
  check(typeof reviews?.listCustomCollabRoles === 'function', '协作角色管理接口不可用。')
  signal?.throwIfAborted()
  return { roles: await roleRows(reviews) }
}

async function rolesSave(ctx, service, reviews, payload, signal) {
  fields(payload, ['role'])
  check(payload.role && typeof payload.role === 'object' && !Array.isArray(payload.role), 'role must be an object')
  check(typeof reviews?.saveCustomCollabRole === 'function', '协作角色管理接口不可用。')
  signal?.throwIfAborted()
  let role
  try {
    role = await reviews.saveCustomCollabRole(payload.role)
  } catch (error) {
    throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { rpcCode: 'invalid-input' })
  }
  return { role, roles: await roleRows(reviews) }
}

async function rolesDelete(ctx, service, reviews, payload, signal) {
  fields(payload, ['id'])
  const id = text(payload.id, 'id', 64)
  check(typeof reviews?.deleteCustomCollabRole === 'function', '协作角色管理接口不可用。')
  signal?.throwIfAborted()
  let role
  try {
    role = await reviews.deleteCustomCollabRole(id)
  } catch (error) {
    throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { rpcCode: 'invalid-input' })
  }
  return { id, role, roles: await roleRows(reviews) }
}

async function relationshipAction(service, reviews, payload, serializeWrite) {
  fields(payload, ['taskId', 'sourceSessionId', 'action'])
  const taskId = text(payload.taskId, 'taskId', 256)
  const requesterId = sessionId(payload.sourceSessionId)
  check(payload.action === 'pin' || payload.action === 'unpin', '关系动作需为 pin 或 unpin。')
  const task = (await service.store.list()).find(row => row.id === taskId)
  check(task, '未找到对应协作任务。', 'not-found')
  const shouldPin = payload.action === 'pin'
  if (shouldPin) check(task.requesterId === requesterId, '仅任务发起会话可固定协作关系。', 'forbidden')
  const key = relationshipKey(task)
  return serializeWrite(async () => {
    const { settings } = await reviews.getSettings()
    const pins = [...new Set(Array.isArray(settings.pinnedCollaborations) ? settings.pinnedCollaborations : [])]
    const alreadyPinned = pins.includes(key)
    if (alreadyPinned !== shouldPin) {
      const nextPins = shouldPin ? [...pins, key] : pins.filter(value => value !== key)
      const saved = await reviews.updateSettings({ pinnedCollaborations: nextPins })
      check(Array.isArray(saved?.settings?.pinnedCollaborations)
        && saved.settings.pinnedCollaborations.includes(key) === shouldPin,
      '固定关系设置未能持久保存。')
      return {
        taskId,
        relationshipKey: key,
        pinned: shouldPin,
        pinnedCollaborations: saved.settings.pinnedCollaborations,
      }
    }
    return { taskId, relationshipKey: key, pinned: shouldPin, pinnedCollaborations: pins }
  })
}

async function taskAction(service, payload, signal) {
  fields(payload, ['taskId', 'sourceSessionId', 'action', 'confirmedSafe', 'expectedUpdatedAt'])
  const taskId = text(payload.taskId, 'taskId', 256)
  const id = sessionId(payload.sourceSessionId)
  const { action, confirmedSafe, expectedUpdatedAt } = payload
  check(['cancel', 'stop', 'retry', 'abandon', 'acknowledge'].includes(action), '不支持此任务操作。')
  const task = (await service.store.list()).find(row => row.id === taskId)
  check(task && task.requesterId === id, '仅任务发起会话可操作。', 'forbidden')
  const exec = { agent: { id }, signal }
  signal?.throwIfAborted()
  if (action === 'acknowledge') {
    check(expectedUpdatedAt === undefined || (typeof expectedUpdatedAt === 'string' && expectedUpdatedAt.length > 0 && expectedUpdatedAt.length <= 64), 'expectedUpdatedAt 格式不正确。')
    check(['failed', 'delivery-unknown'].includes(task.status), '仅失败或交接待核实的任务可以标记已处理。', 'conflict')
    check(typeof service.tools.acknowledge === 'function', '宿主未提供任务归档接口。', 'unsupported')
    return service.tools.acknowledge({ taskId, ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }) }, exec)
  }
  if (action === 'cancel') {
    check(task.status === 'queued', '仅排队任务可以取消。', 'conflict')
    return service.tools.cancel({ taskId }, exec)
  }
  if (action === 'stop') {
    check(['queued', 'dispatched'].includes(task.status), '仅排队或进行中的任务可以停止。', 'conflict')
    check(typeof service.tools.stop === 'function', '宿主未提供任务停止接口。', 'unsupported')
    return service.tools.stop({ taskId }, exec)
  }
  check(['delivery-unknown', 'failed'].includes(task.status), '任务不处于可恢复状态。', 'conflict')
  check(confirmedSafe === true, '请先核实协作者已停止处理。')
  return service.tools.recover({ taskId, action, confirmedSafe }, exec)
}

async function cleanupStaleTasks(service, payload) {
  fields(payload, ['confirm', 'dryRun', 'candidateIds'])
  if (payload.dryRun === true) {
    check(payload.confirm === false, '预览清理无需确认。')
    check(typeof service.previewStaleFailures === 'function', '清理预览接口不可用。')
    return service.previewStaleFailures()
  }
  check(payload.confirm === true, '请确认清理超过 24 小时的旧异常记录。')
  if (payload.candidateIds !== undefined) {
    check(Array.isArray(payload.candidateIds) && payload.candidateIds.every(id => typeof id === 'string' && id), 'candidateIds 格式不正确。')
    check(typeof service.cleanupStaleFailureCandidates === 'function', '清理候选接口不可用。')
    return service.cleanupStaleFailureCandidates(payload.candidateIds)
  }
  return service.cleanupStaleFailures()
}

function archiveScope(scope) {
  check(scope !== undefined, '需要清理范围。')
  try {
    return normalizeCleanupScope(scope)
  } catch (error) {
    check(false, error.message)
  }
}

async function archiveCleanup(service, payload) {
  fields(payload, ['action', 'dryRun', 'confirm', 'expectedCount', 'scope', 'previewToken'])
  if (payload.action === 'trash-list') {
    check(payload.dryRun === undefined && payload.confirm === undefined && payload.expectedCount === undefined && payload.scope === undefined && payload.previewToken === undefined, '读取回收站无需其他字段。')
    check(typeof service.listTrash === 'function', '回收站接口不可用。', 'unsupported')
    return service.listTrash()
  }
  if (payload.action === 'purge-expired') {
    check(payload.scope === undefined && payload.previewToken === undefined, '清空回收站不接受清理范围或预览凭据。')
    if (payload.dryRun === true) {
      check(payload.confirm === undefined && payload.expectedCount === undefined, '预览清空回收站无需确认字段。')
      check(typeof service.listTrash === 'function', '回收站接口不可用。', 'unsupported')
      const trash = await service.listTrash()
      const expiredTaskIds = trash.batches.filter(batch => batch.expired).flatMap(batch => batch.items.map(item => item.taskId))
      return { dryRun: true, expiredCount: expiredTaskIds.length, expiredTaskIds, total: trash.total }
    }
    check(payload.confirm === true, '清空回收站只清理已过期条目，需要确认。')
    check(Number.isSafeInteger(payload.expectedCount) && payload.expectedCount >= 0, 'expectedCount 必须是非负整数。')
    check(typeof service.purgeExpiredTrash === 'function', '回收站接口不可用。', 'unsupported')
    return service.purgeExpiredTrash({ confirm: true, expectedCount: payload.expectedCount })
  }
  check(payload.action === undefined, '不支持的回收站操作。')
  if (payload.dryRun === true) {
    check(payload.confirm === undefined && payload.expectedCount === undefined && payload.previewToken === undefined, '预览清理无需确认字段。')
    const scope = archiveScope(payload.scope)
    check(typeof service.previewArchiveCleanup === 'function', '历史档案清理接口不可用。', 'unsupported')
    return service.previewArchiveCleanup({ scope })
  }
  check(payload.confirm === true, '请确认清理预览中的确切数量。')
  check(payload.dryRun === undefined, '确认清理时不能同时传 dryRun。')
  check(Number.isSafeInteger(payload.expectedCount) && payload.expectedCount >= 0, 'expectedCount 必须是非负整数。')
  const previewToken = text(payload.previewToken, 'previewToken', 256)
  const scope = archiveScope(payload.scope)
  check(typeof service.cleanupArchiveTasks === 'function', '历史档案清理接口不可用。', 'unsupported')
  return service.cleanupArchiveTasks({ scope, expectedCount: payload.expectedCount, previewToken })
}

async function archiveRestore(service, payload) {
  fields(payload, ['batchId', 'taskId'])
  const batchId = payload.batchId === undefined ? undefined : text(payload.batchId, 'batchId', 256)
  const taskId = payload.taskId === undefined ? undefined : text(payload.taskId, 'taskId', 256)
  check((batchId === undefined) !== (taskId === undefined), '恢复需且只能指定 batchId 或 taskId 之一。')
  check(typeof service.restoreArchiveTasks === 'function', '恢复接口不可用。', 'unsupported')
  return service.restoreArchiveTasks(batchId !== undefined ? { batchId } : { taskId })
}

// 1.8.3 受控只读事件回放：按任务展开被快照精简掉的完整公开事件。
// 游标 after 是本任务公开事件列表（已排除 thinking/reasoning）的下标；latestSeq 是该列表的最新游标。
// 返回形状沿用 taskEvents.replay 的 version/events/after/taskId/nextCursor/latestSeq/hasMore 命名，但不改 sessionApi.taskEvents.replay。
async function replayTaskPublicEvents(service, payload) {
  fields(payload, ['taskId', 'after', 'limit'])
  const taskId = text(payload.taskId, 'taskId', 256)
  const after = payload.after === undefined ? 0 : payload.after
  check(Number.isSafeInteger(after) && after >= 0, 'after 应为非负安全整数。')
  const limit = payload.limit === undefined ? TASK_EVENT_REPLAY_DEFAULT_LIMIT : payload.limit
  check(Number.isSafeInteger(limit) && limit >= 1 && limit <= TASK_EVENT_REPLAY_MAX_LIMIT, `limit 应为 1 到 ${TASK_EVENT_REPLAY_MAX_LIMIT} 的整数。`)
  const storeSnapshot = typeof service.store.snapshotRead === 'function'
    ? await service.store.snapshotRead()
    : { tasks: await service.store.list(), latestSeq: 0, snapshotGeneration: 1 }
  const task = storeSnapshot.tasks.find(row => row.id === taskId)
  check(task, '未找到对应协作任务。', 'not-found')
  const publicEvents = publicTaskEvents(task, true)
  const page = publicEvents.slice(after, after + limit)
  const state = { clipped: false }
  const events = page.flatMap(event => {
    const projected = projectEvent(event, state)
    return projected === undefined ? [] : [projected]
  })
  const consumed = after + page.length
  return {
    version: TASK_EVENT_API_VERSION,
    events,
    after,
    taskId,
    nextCursor: consumed,
    latestSeq: publicEvents.length,
    hasMore: consumed < publicEvents.length,
    generation: {
      store: Number.isSafeInteger(storeSnapshot.snapshotGeneration) ? storeSnapshot.snapshotGeneration : 1,
      settings: settingsFileGeneration({ stateFile: service.store.filePath }),
    },
  }
}

const ENDPOINTS = ['snapshot', 'session/catalog', 'settings/get', 'settings/update', 'review/create', 'collab/spawn', 'collab/roles/list', 'collab/roles/save', 'collab/roles/delete', 'task/action', 'task/cleanup-stale', 'task/archive-cleanup', 'task/archive-restore', 'task/events/replay', 'task/public-events', 'relationship/action', 'styles', 'peer_chat_send', 'peer_chat_read', 'peer_chat_thread_delete']
const INVALID_RPC_ID = 'invalid-request'

async function peerChatActor(service, payload) {
  const actor = sessionId(payload.sessionId)
  await service.chats.verifyPrimarySession(actor)
  return actor
}

async function peerChatSend(service, payload) {
  fields(payload, ['sessionId', 'to', 'text', 'threadId', 'replyTo', 'requestId', 'newThread'])
  const actor = await peerChatActor(service, payload)
  return service.chats.send(actor, {
    to: payload.to, text: payload.text,
    ...(payload.threadId === undefined ? {} : { threadId: payload.threadId }),
    ...(payload.replyTo === undefined ? {} : { replyTo: payload.replyTo }),
    ...(payload.requestId === undefined ? {} : { requestId: payload.requestId }),
    ...(payload.newThread === undefined ? {} : { newThread: payload.newThread }),
  })
}

async function peerChatRead(service, payload) {
  fields(payload, ['sessionId', 'threadId', 'after', 'limit'])
  const actor = await peerChatActor(service, payload)
  return service.chats.read(actor, {
    threadId: payload.threadId,
    ...(payload.after === undefined ? {} : { after: payload.after }),
    ...(payload.limit === undefined ? {} : { limit: payload.limit }),
  })
}

async function peerChatThreadDelete(service, payload) {
  fields(payload, ['sessionId', 'threadId', 'confirm'])
  const actor = await peerChatActor(service, payload)
  return service.chats.threadDelete(actor, { threadId: payload.threadId, confirm: payload.confirm })
}

function response(rpcId, result) {
  return Response.json({ type: 'server-response', rpcId, result })
}

function failure(rpcId, code, message, details = {}) {
  return response(rpcId, { ok: false, error: { code, message, details } })
}

function requestId(body) {
  return typeof body?.rpcId === 'string' && body.rpcId ? body.rpcId : INVALID_RPC_ID
}

async function handleFetch(endpoint, dispatch, ready, request, logger) {
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') return new Response('content type must be application/json', { status: 415 })
  let body
  try {
    body = await request.json()
  } catch {
    return new Response('body is not JSON', { status: 400 })
  }
  const id = requestId(body)
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || body.type !== 'client-request' || typeof body.rpcId !== 'string' || !body.rpcId
    || typeof body.method !== 'string' || !Object.hasOwn(body, 'payload')) {
    return failure(id, 'gateway/bad-request', 'invalid client-request message')
  }
  const method = `session-collab/${endpoint}`
  if (body.method !== method) {
    return failure(body.rpcId, 'gateway/bad-request', 'request method does not match endpoint')
  }
  try {
    await ready
    request.signal.throwIfAborted()
    return response(body.rpcId, { ok: true, value: await dispatch(endpoint, body.payload, request.signal) })
  } catch (error) {
    const code = error?.rpcCode ?? 'operation-failed'
    const message = error?.rpcCode ? error.message : '操作未能确认，请刷新核对状态。'
    const detail = String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 400)
    logger?.warn?.(`session-collab: RPC ${endpoint} failed (${code}) ${error?.name || 'Error'}: ${detail}`)
    const stack = error instanceof Error && error.stack
      ? String(error.stack).split('\n').slice(0, 6).map(line => line.trim()).join(' | ').slice(0, 1200)
      : ''
    if (stack) logger?.warn?.(`session-collab: RPC ${endpoint} stack ${stack}`)
    return failure(body.rpcId, code, message, {
      endpoint,
      ...(error?.autonomy && typeof error.autonomy === 'object' ? { autonomy: error.autonomy } : {}),
    })
  }
}
export function registerRpc(ctx, service, reviews, ready = Promise.resolve()) {
  const scoped = ctx
  let relationshipWriteTail = Promise.resolve()
  function serializeRelationshipWrite(operation) {
    const current = relationshipWriteTail.then(operation, operation)
    relationshipWriteTail = current.then(() => undefined, () => undefined)
    return current
  }
  async function dispatch(endpoint, payload, signal) {
    const modules = service.effectiveModules || { peerChat: true, archiveCleanup: true, roleManager: true }
    if (!modules.peerChat && ['peer_chat_send', 'peer_chat_read', 'peer_chat_thread_delete'].includes(endpoint)) {
      check(false, '对等对话模块已禁用。', 'module-disabled')
    }
    if (!modules.archiveCleanup && ['task/cleanup-stale', 'task/archive-cleanup', 'task/archive-restore'].includes(endpoint)) {
      check(false, '历史档案清理模块已禁用。', 'module-disabled')
    }
    if (!modules.roleManager && ['collab/roles/list', 'collab/roles/save', 'collab/roles/delete'].includes(endpoint)) {
      check(false, '角色管理模块已禁用。', 'module-disabled')
    }
    switch (endpoint) {
      case 'snapshot': return snapshot(scoped, service, reviews, payload, signal)
      case 'session/catalog':
        check(payload === null, '读取会话目录无需参数。')
        return sessionCatalog(scoped, signal, reviews, service)
      case 'settings/get':
        check(payload === null, '读取设置无需参数。')
        return reviews.getSettings()
      case 'settings/update': {
        fields(payload, ['patch'])
        const result = await reviews.updateSettings(settingsPatch(payload.patch))
        await service.pump()
        return result
      }
      case 'review/create': return createReview(scoped, service, reviews, payload, signal)
    case 'collab/spawn': return createSpawn(scoped, service, reviews, payload, signal)
    case 'collab/roles/list': return rolesList(scoped, service, reviews, payload, signal)
    case 'collab/roles/save': return rolesSave(scoped, service, reviews, payload, signal)
    case 'collab/roles/delete': return rolesDelete(scoped, service, reviews, payload, signal)
      case 'task/action': return taskAction(service, payload, signal)
      case 'task/cleanup-stale': return cleanupStaleTasks(service, payload)
      case 'task/archive-cleanup': return archiveCleanup(service, payload)
      case 'task/archive-restore': return archiveRestore(service, payload)
      case 'task/events/replay': return replayTaskPublicEvents(service, payload)
      case 'task/public-events': return replayTaskPublicEvents(service, payload)
      case 'relationship/action': return relationshipAction(service, reviews, payload, serializeRelationshipWrite)
      case 'peer_chat_send': return peerChatSend(service, payload)
      case 'peer_chat_read': return peerChatRead(service, payload)
      case 'peer_chat_thread_delete': return peerChatThreadDelete(service, payload)
      case 'styles':
        check(payload === null, '读取样式无需参数。')
        return readFile(new URL('./client.css', import.meta.url), 'utf8')
      default: check(false, '未知的同砚接口。', 'unknown-endpoint')
    }
  }
  return ENDPOINTS.map(endpoint => ctx.connection.fetch.register({
    path: `/api/session-collab/${endpoint}`,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: request => handleFetch(endpoint, dispatch, ready, request, scoped.logger),
  }))
}
