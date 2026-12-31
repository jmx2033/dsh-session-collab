const TASK_STATUSES = new Set(['queued', 'dispatching', 'dispatched', 'delivery-unknown', 'completed', 'cancelled', 'stopped', 'failed'])
const NOTICE_STATUSES = new Set(['none', 'sending', 'pending', 'sent', 'consumed', 'unknown', 'failed'])
const ATTENTION_NOTICE_STATUSES = new Set(['sending', 'pending', 'unknown', 'failed'])
const MAX_WRITE_SCOPES = 50
const MAX_WRITE_SCOPE_LENGTH = 1024

export function normalizeAccessControl(accessMode, writeScopes) {
  const mode = accessMode === undefined ? 'read' : accessMode
  if (mode !== 'read' && mode !== 'write') throw new TypeError('accessMode must be read or write')
  const supplied = writeScopes === undefined ? [] : writeScopes
  if (!Array.isArray(supplied) || supplied.length > MAX_WRITE_SCOPES) {
    throw new TypeError(`writeScopes must be an array of at most ${MAX_WRITE_SCOPES} relative paths`)
  }
  const scopes = new Set()
  for (const value of supplied) {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_WRITE_SCOPE_LENGTH) {
      throw new TypeError('writeScopes entries must be nonempty relative paths')
    }
    let relative = value.trim().split('\\').join('/')
    if (relative.endsWith('/')) relative = relative.slice(0, -1)
    if (!relative || relative.startsWith('/') || /^[a-z]:/i.test(relative)
      || [...relative].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
      || '*?[]{}'.split('').some(character => relative.includes(character))) {
      throw new TypeError('writeScopes entries must be relative literal paths')
    }
    const parts = relative.split('/')
    if (parts.some(part => !part || part === '.' || part === '..')) {
      throw new TypeError('writeScopes entries cannot contain empty, dot, or parent segments')
    }
    scopes.add(relative)
  }
  const normalized = [...scopes].sort()
  if (mode === 'read' && normalized.length) throw new TypeError('read access must have empty writeScopes')
  if (mode === 'write' && !normalized.length) throw new TypeError('write access requires at least one scope')
  return { accessMode: mode, writeScopes: normalized }
}

export function fingerprintTaskPayload(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) throw new TypeError('task payload must be an object')
  const access = normalizeAccessControl(task.accessMode, task.writeScopes)
  const payload = {
    targetSessionId: task.targetSessionId,
    repoPath: task.repoPath,
    task: task.task,
    acceptance: task.acceptance,
  }
  if (typeof task.collabRoleId === 'string' && task.collabRoleId) payload.collabRoleId = task.collabRoleId
  if (typeof task.roleTag === 'string' && task.roleTag) payload.roleTag = task.roleTag
  if (task.modelRoute && typeof task.modelRoute === 'object' && !Array.isArray(task.modelRoute)) {
    const route = {}
    for (const key of ['provider', 'model', 'reasoningEffort']) {
      if (typeof task.modelRoute[key] === 'string' && task.modelRoute[key]) route[key] = task.modelRoute[key]
    }
    if (route.provider || route.model) payload.modelRoute = route
  }
  if (access.accessMode === 'write') {
    payload.accessMode = access.accessMode
    payload.writeScopes = access.writeScopes
  }
  return JSON.stringify(payload)
}

export function relationshipKey(task) {
  if (typeof task?.requesterId !== 'string' || !task.requesterId || typeof task.id !== 'string' || !task.id) {
    throw new TypeError('collaboration task needs requesterId and id')
  }
  const target = typeof task.targetSessionId === 'string' && task.targetSessionId ? task.targetSessionId : task.id
  return JSON.stringify([task.requesterId, target])
}

export function classifyTask(task, settings = {}) {
  const statusKnown = TASK_STATUSES.has(task?.status)
  const notificationStatus = task?.notificationStatus
  const failure = task?.status === 'failed' || task?.status === 'delivery-unknown'
  // 1.8.4 已标记处理的失败/交接待核实任务归历史档案，不再需要关注；状态本身不变。
  const acknowledged = failure && typeof task?.acknowledgedAt === 'string' && task.acknowledgedAt.length > 0
  const terminal = task?.status === 'completed' || task?.status === 'cancelled' || task?.status === 'stopped'
  const noticeUnknown = terminal && !NOTICE_STATUSES.has(notificationStatus)
  const needsAttention = !acknowledged && (!statusKnown
    || failure
    || ATTENTION_NOTICE_STATUSES.has(notificationStatus)
    || noticeUnknown)
  const isHistory = !needsAttention && (
    acknowledged ? true
      : task.status === 'completed' ? settings.moveCompletedToHistory !== false
        : ['cancelled', 'stopped'].includes(task.status) ? settings.moveCancelledToHistory !== false
          : false
  )
  return { isHistory, needsAttention }
}

function timestamp(value) {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : undefined
}

function completionTime(task) {
  const explicit = timestamp(task.completedAt)
  if (explicit !== undefined) return explicit
  if (!Array.isArray(task.events)) return undefined
  for (const event of [...task.events].reverse()) {
    if (event?.type !== 'result' && event?.type !== 'completed') continue
    const eventTime = timestamp(event.at) ?? timestamp(event.createdAt)
    if (eventTime !== undefined) return eventTime
  }
  return undefined
}

export function taskStats(tasks, settings = {}, now = new Date()) {
  const clock = now instanceof Date ? now : new Date(now)
  if (!Number.isFinite(clock.getTime())) throw new RangeError('now must be a valid date')
  const startOfDay = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate()).getTime()
  const startOfNextDay = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate() + 1).getTime()
  const stats = { total: 0, relationships: 0, pinned: 0, current: 0, history: 0, needsAttention: 0, completed: 0, completedToday: 0, cancelled: 0, failed: 0 }
  const relationships = new Set()
  const pinned = new Set(Array.isArray(settings.pinnedCollaborations) ? settings.pinnedCollaborations : [])
  for (const task of tasks) {
    stats.total++
    const key = relationshipKey(task)
    if (!relationships.has(key)) {
      relationships.add(key)
      stats.relationships++
      if (pinned.has(key)) stats.pinned++
    }
    const state = classifyTask(task, settings)
    stats[state.isHistory ? 'history' : 'current']++
    if (state.needsAttention) stats.needsAttention++
    if (task.status === 'completed') {
      stats.completed++
      const completedAt = completionTime(task)
      if (completedAt !== undefined && completedAt >= startOfDay && completedAt < startOfNextDay) stats.completedToday++
    }
    if (task.status === 'cancelled') stats.cancelled++
    if (task.status === 'failed') stats.failed++
  }
  return stats
}
