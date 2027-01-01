// 1.8.2 历史档案清理的纯函数：候选判定、脱敏审计备份、trash.json 校验与 GC。
// 这里不碰磁盘也不碰时钟以外的状态，便于单测；写盘与事务在 store.js。
import { relationshipKey } from './collaboration.js'
import { CLEANUP_TERMINAL_STATUSES } from './task-states.js'

export const TRASH_FORMAT_VERSION = 1
export const TRASH_MAX_BYTES = 64 * 1024 * 1024
export const TRASH_MAX_ITEMS_PER_BATCH = 20000
export const TRASH_RETENTION_DAYS = 7
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000

// 可被历史档案清理选中的状态（范围过滤的合法取值）。delivery-unknown 仍只走 cleanup-stale 判据。
export const CLEANUP_SCOPE_STATUSES = Object.freeze(['completed', 'cancelled', 'stopped', 'failed', 'delivery-unknown'])
const CANDIDATE_STATUSES = new Set(['completed', 'cancelled', 'stopped', 'failed'])
const NONE_NOTICE_STATUSES = new Set(['completed', 'cancelled', 'stopped'])
const TERMINAL_STATUSES = CLEANUP_TERMINAL_STATUSES
const ACTIVE_RETAINED_STATUSES = new Set(['queued', 'dispatching', 'dispatched', 'delivery-unknown'])
// cleanup-stale 的通知状态白名单：只有明确未通知或已消费才可清理；未知/缺失一律保留。
const STALE_NOTIFICATION_STATUSES = new Set(['none', 'consumed'])
const STALE_STATUSES = new Set(['failed', 'delivery-unknown'])

// 脱敏备份每行只允许这些字段；正文、结果、命令输出、凭据与提示一律不写。
export const BACKUP_FIELDS = Object.freeze([
  'id', 'status', 'sequence', 'createdAt', 'updatedAt', 'completedAt', 'cancelledAt',
  'requesterId', 'targetSessionId', 'relationshipKey', 'isPinned', 'roleTag', 'origin',
  'collabRoleId', 'notificationStatus', 'deletedAt', 'batchId',
])

export function shortTaskId(id) {
  return String(id).replace(/^collab-/, '').slice(0, 8)
}

export function normalizeCleanupScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw new TypeError('cleanup scope must be an object')
  const keys = Object.keys(scope)
  if (scope.kind === 'all') {
    if (keys.length !== 1) throw new TypeError('cleanup scope kind=all accepts no other fields')
    return { kind: 'all' }
  }
  if (scope.kind === 'older-than') {
    if (keys.some(key => !['kind', 'days'].includes(key))) throw new TypeError('cleanup scope kind=older-than accepts only days')
    if (!Number.isSafeInteger(scope.days) || scope.days < 1 || scope.days > 3650) {
      throw new TypeError('cleanup scope days must be an integer from 1 to 3650')
    }
    return { kind: 'older-than', days: scope.days }
  }
  if (scope.kind === 'statuses') {
    if (keys.some(key => !['kind', 'statuses'].includes(key))) throw new TypeError('cleanup scope kind=statuses accepts only statuses')
    if (!Array.isArray(scope.statuses) || scope.statuses.length < 1 || scope.statuses.length > CLEANUP_SCOPE_STATUSES.length) {
      throw new TypeError('cleanup scope statuses must be a non-empty list')
    }
    const seen = new Set()
    for (const status of scope.statuses) {
      if (typeof status !== 'string' || !CLEANUP_SCOPE_STATUSES.includes(status)) throw new TypeError(`unsupported cleanup status: ${String(status)}`)
      if (seen.has(status)) throw new TypeError(`duplicate cleanup status: ${status}`)
      seen.add(status)
    }
    return { kind: 'statuses', statuses: [...scope.statuses] }
  }
  throw new TypeError('unsupported cleanup scope kind')
}

function setOf(value) {
  return value instanceof Set ? value : new Set(Array.isArray(value) ? value : [])
}

function protectionReason(task, pins, roleSessionIds) {
  if (pins.has(relationshipKey(task))) return 'pinned'
  if (typeof task.roleTag === 'string' && task.roleTag.startsWith('jingwei:')) return 'jingwei'
  if (roleSessionIds.has(task.targetSessionId)) return 'role-session'
  return null
}

export function taskReferenceTime(task) {
  for (const key of ['updatedAt', 'completedAt', 'cancelledAt', 'createdAt']) {
    const at = Date.parse(task?.[key])
    if (Number.isFinite(at)) return at
  }
  return NaN
}

// stopRequestedAt 有值但任务尚未进入 stopped 终态：停止请求未终结，一律保护。
export function isUnresolvedStopRequest(task) {
  return Boolean(task?.stopRequestedAt) && task.status !== 'stopped' && !task.stoppedAt
}

// cleanup-stale 的纯判据（runtime 预览与 store 原子重检共用）：
// 仅 failed/delivery-unknown、通知状态 none/consumed、无未终结停止请求、不受保护、超过 24h。
export function classifyStaleFailure(task, { now = Date.now(), pins = [], roleSessionIds = [] } = {}) {
  if (!task || typeof task !== 'object' || !STALE_STATUSES.has(task.status)) {
    return { candidate: false, reason: `status:${task?.status || 'unknown'}` }
  }
  const protectedBy = protectionReason(task, setOf(pins), setOf(roleSessionIds))
  if (protectedBy) return { candidate: false, reason: `protected:${protectedBy}`, protected: true }
  if (isUnresolvedStopRequest(task)) return { candidate: false, reason: 'stop-pending', protected: true }
  const notice = task.notificationStatus
  if (!STALE_NOTIFICATION_STATUSES.has(notice)) {
    return { candidate: false, reason: typeof notice === 'string' && notice ? `notification:${notice}` : 'notification:missing' }
  }
  const at = new Date(task.updatedAt || task.completedAt || task.cancelledAt || task.createdAt).getTime()
  if (!Number.isFinite(at)) return { candidate: false, reason: 'invalid-time' }
  if (now - at < 24 * 60 * 60 * 1000) return { candidate: false, reason: 'younger-than-24-hours' }
  return { candidate: true, at }
}

// 返回 { candidate, reason?, protected?, refTime? }；未知或缺失 notificationStatus 一律跳过（fail closed）。
export function classifyArchiveCandidate(task, { scope, now = Date.now(), pins = [], roleSessionIds = [] } = {}) {
  const protectedBy = protectionReason(task, setOf(pins), setOf(roleSessionIds))
  if (protectedBy) return { candidate: false, reason: protectedBy, protected: true }
  const status = task?.status
  if (status !== 'delivery-unknown' && !CANDIDATE_STATUSES.has(status)) return { candidate: false, reason: 'active' }
  if (task.stopRequestedAt && !TERMINAL_STATUSES.has(status)) return { candidate: false, reason: 'stop-pending' }
  // delivery-unknown 仅走 cleanup-stale 的 24h 判据，这里永不候选。
  if (status === 'delivery-unknown') return { candidate: false, reason: 'delivery-unknown' }
  const notice = task.notificationStatus
  const noticeEligible = notice === 'consumed' || (notice === 'none' && NONE_NOTICE_STATUSES.has(status))
  if (!noticeEligible) {
    return { candidate: false, reason: typeof notice === 'string' && notice ? `notification:${notice}` : 'notification:missing' }
  }
  const refTime = taskReferenceTime(task)
  if (scope.kind === 'older-than') {
    if (!Number.isFinite(refTime)) return { candidate: false, reason: 'invalid-time' }
    if (now - refTime < scope.days * 24 * 60 * 60 * 1000) return { candidate: false, reason: 'too-recent' }
  } else if (scope.kind === 'statuses') {
    if (!scope.statuses.includes(status)) return { candidate: false, reason: 'status-not-selected' }
  }
  return { candidate: true, refTime }
}

export function previewArchiveCleanup(tasks, { scope, now = Date.now(), pins = [], roleSessionIds = [] } = {}) {
  const normalized = normalizeCleanupScope(scope)
  const pinSet = setOf(pins)
  const roleSet = setOf(roleSessionIds)
  const candidateIds = []
  const statusDistribution = {}
  const dateDistribution = {}
  const skipped = {}
  let protectedCount = 0
  let retainedActiveCount = 0
  for (const task of tasks) {
    if (ACTIVE_RETAINED_STATUSES.has(task?.status)) retainedActiveCount += 1
    const verdict = classifyArchiveCandidate(task, { scope: normalized, now, pins: pinSet, roleSessionIds: roleSet })
    if (verdict.protected) protectedCount += 1
    if (!verdict.candidate) {
      skipped[verdict.reason] = (skipped[verdict.reason] || 0) + 1
      continue
    }
    candidateIds.push(task.id)
    statusDistribution[task.status] = (statusDistribution[task.status] || 0) + 1
    const date = new Date(verdict.refTime).toISOString().slice(0, 10)
    dateDistribution[date] = (dateDistribution[date] || 0) + 1
  }
  return {
    dryRun: true,
    scope: normalized,
    candidateCount: candidateIds.length,
    candidateIds,
    previewIds: candidateIds.slice(0, 10).map(shortTaskId),
    statusDistribution,
    dateDistribution,
    retainedActiveCount,
    protectedCount,
    skipped,
    expectedCount: candidateIds.length,
  }
}

export function sanitizeBackupRow(task, { batchId, deletedAt, pins = [] }) {
  const row = {}
  for (const field of ['id', 'status', 'sequence', 'createdAt', 'updatedAt', 'completedAt', 'cancelledAt',
    'requesterId', 'targetSessionId', 'roleTag', 'origin', 'collabRoleId', 'notificationStatus']) {
    const value = task?.[field]
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) row[field] = value
  }
  row.relationshipKey = relationshipKey(task)
  row.isPinned = setOf(pins).has(row.relationshipKey)
  row.deletedAt = deletedAt
  row.batchId = batchId
  return row
}

// 预览结果 + 供 store.cleanupArchiveTasks 复核的候选快照（同一份 pins/roleSessionIds 快照）。
export function planArchiveCleanup(tasks, { scope, now = Date.now(), pins = [], roleSessionIds = [] } = {}) {
  const preview = previewArchiveCleanup(tasks, { scope, now, pins, roleSessionIds })
  const ids = new Set(preview.candidateIds)
  const candidates = tasks.filter(task => ids.has(task.id)).map(task => ({
    id: task.id,
    expectedUpdatedAt: task.updatedAt,
    expectedStatus: task.status,
    expectedNotificationStatus: task.notificationStatus,
    expectedStopRequestedAt: task.stopRequestedAt ?? null,
  }))
  return {
    preview,
    plan: {
      scope: preview.scope,
      expectedCount: preview.candidateCount,
      candidates,
      pins: [...setOf(pins)],
      roleSessionIds: [...setOf(roleSessionIds)],
      now,
    },
  }
}

export function buildBackupNdjson(tasks, { batchId, deletedAt, pins = [] }) {
  const rows = tasks.map(task => JSON.stringify(sanitizeBackupRow(task, { batchId, deletedAt, pins })))
  return rows.length ? `${rows.join('\n')}\n` : ''
}

function isIsoTime(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function invalid(message) {
  return new TypeError(`session-collab trash is invalid: ${message}`)
}

// 格式/上限校验失败一律抛错（fail closed）；返回原值便于链式使用。
export function validateTrash(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== TRASH_FORMAT_VERSION || !Array.isArray(value.batches)) {
    throw invalid('unsupported or missing format version')
  }
  const batchIds = new Set()
  for (const batch of value.batches) {
    if (!batch || typeof batch !== 'object' || Array.isArray(batch)) throw invalid('batch must be an object')
    if (typeof batch.batchId !== 'string' || !batch.batchId.trim() || batch.batchId.length > 128) throw invalid('batchId')
    if (batchIds.has(batch.batchId)) throw invalid(`duplicate batchId ${batch.batchId}`)
    batchIds.add(batch.batchId)
    if (!isIsoTime(batch.deletedAt) || !isIsoTime(batch.retainedUntil)) throw invalid(`batch ${batch.batchId} timestamps`)
    if (!Array.isArray(batch.taskIds) || !batch.taskIds.every(id => typeof id === 'string' && id)) throw invalid(`batch ${batch.batchId} taskIds`)
    if (!Array.isArray(batch.items)) throw invalid(`batch ${batch.batchId} items`)
    if (batch.items.length > TRASH_MAX_ITEMS_PER_BATCH) throw invalid(`batch ${batch.batchId} exceeds ${TRASH_MAX_ITEMS_PER_BATCH} items`)
    if (batch.items.length !== batch.taskIds.length) throw invalid(`batch ${batch.batchId} item count`)
    for (const item of batch.items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid('item must be an object')
      if (typeof item.taskId !== 'string' || !item.taskId) throw invalid('item taskId')
      if (typeof item.expectedUpdatedAt !== 'string' || !item.expectedUpdatedAt) throw invalid(`item ${item.taskId} expectedUpdatedAt`)
      if (typeof item.expectedStatus !== 'string' || !item.expectedStatus) throw invalid(`item ${item.taskId} expectedStatus`)
      if (typeof item.expectedNotificationStatus !== 'string' || !item.expectedNotificationStatus) throw invalid(`item ${item.taskId} expectedNotificationStatus`)
      if (item.expectedStopRequestedAt !== undefined && item.expectedStopRequestedAt !== null && typeof item.expectedStopRequestedAt !== 'string') {
        throw invalid(`item ${item.taskId} expectedStopRequestedAt`)
      }
      const snapshot = item.snapshot
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
        || snapshot.id !== item.taskId
        || typeof snapshot.status !== 'string' || !snapshot.status
        || typeof snapshot.requesterId !== 'string' || typeof snapshot.targetSessionId !== 'string'
        || typeof snapshot.repoPath !== 'string' || typeof snapshot.task !== 'string') {
        throw invalid(`item ${item.taskId} snapshot`)
      }
      if (!Number.isSafeInteger(snapshot.sequence) || snapshot.sequence <= 0) throw invalid(`item ${item.taskId} snapshot sequence`)
    }
    const byId = new Set(batch.items.map(item => item.taskId))
    if (byId.size !== batch.items.length || batch.taskIds.some(id => !byId.has(id))) throw invalid(`batch ${batch.batchId} taskIds do not match items`)
  }
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > TRASH_MAX_BYTES) {
    throw new RangeError(`session-collab trash exceeds ${TRASH_MAX_BYTES} bytes`)
  }
  return value
}

export function emptyTrash() {
  return { version: TRASH_FORMAT_VERSION, batches: [] }
}

export function isBatchExpired(batch, now = Date.now()) {
  const until = Date.parse(batch?.retainedUntil)
  return Number.isFinite(until) && until <= now
}

export function pruneExpiredTrash(trash, now = Date.now()) {
  const kept = []
  const purged = []
  for (const batch of trash.batches) {
    if (isBatchExpired(batch, now)) purged.push({ batchId: batch.batchId, taskIds: [...batch.taskIds], retainedUntil: batch.retainedUntil })
    else kept.push(batch)
  }
  return { trash: { version: TRASH_FORMAT_VERSION, batches: kept }, purged }
}

// 回收站 UI/回执只拿脱敏字段；绝不返回 snapshot 正文、结果或事件。
export function publicTrashView(trash, now = Date.now()) {
  let total = 0
  let expiredCount = 0
  const batches = trash.batches.map(batch => {
    const expired = isBatchExpired(batch, now)
    const items = batch.items.map(item => {
      const row = sanitizeBackupRow(item.snapshot, { batchId: batch.batchId, deletedAt: batch.deletedAt })
      delete row.batchId
      delete row.deletedAt
      delete row.isPinned
      return { ...row, taskId: item.taskId }
    })
    total += items.length
    if (expired) expiredCount += items.length
    return {
      batchId: batch.batchId,
      deletedAt: batch.deletedAt,
      retainedUntil: batch.retainedUntil,
      expired,
      scope: batch.scope ?? null,
      backupPath: typeof batch.backupPath === 'string' ? batch.backupPath : '',
      items,
    }
  })
  return { version: TRASH_FORMAT_VERSION, batches, total, expiredCount, now: new Date(now).toISOString() }
}
