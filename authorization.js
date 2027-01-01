// 任务授权投影的纯函数：从当前 tasks 派生每个 target 的同步 O(1) 授权状态。
// 复用 collaboration.normalizeAccessControl 与 task-states.isActiveGrantTask，避免写守卫全量扫描。
import path from 'node:path'
import { normalizeAccessControl } from './collaboration.js'
import { TASK_STATES, isActiveGrantTask } from './task-states.js'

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

export function taskGrantAccess(task) {
  if (typeof task.repoPath !== 'string' || !task.repoPath.trim() || !path.isAbsolute(task.repoPath.trim())) {
    throw new TypeError('repoPath must be an absolute path')
  }
  const repoPath = path.resolve(task.repoPath.trim())
  if (reviewTask(task)) return { repoPath, ...normalizeAccessControl('read', []) }
  return { repoPath, ...normalizeAccessControl(task.accessMode, task.writeScopes ?? []) }
}

export function authorizationRevision(grant) {
  return JSON.stringify([
    grant.taskId, grant.accessMode, grant.writeScopes, grant.repoPath, grant.readOnlyReferenceRoots,
  ])
}

export function buildActiveIndex(tasks) {
  const index = new Map()
  if (!Array.isArray(tasks)) return index
  const byTarget = new Map()
  for (const task of tasks) {
    // 1.11.0 软删除墓碑视为不存在：既不授予授权，也不参与未知状态校验。
    if (typeof task?.deletedAt === 'string' && task.deletedAt) continue
    const id = task?.targetSessionId
    if (typeof id !== 'string' || !id) continue
    if (!byTarget.has(id)) byTarget.set(id, [])
    byTarget.get(id).push(task)
  }
  for (const [id, rows] of byTarget) {
    const invalid = rows.some(task => typeof task?.status !== 'string' || !TASK_STATES.has(task.status))
    if (invalid) {
      index.set(id, { kind: 'invalid', reason: 'unknown-task-status' })
      continue
    }
    const active = rows.filter(task => isActiveGrantTask(task))
    if (active.length > 1) {
      index.set(id, { kind: 'conflict', taskIds: active.map(task => task.id) })
      continue
    }
    if (!active.length) {
      index.set(id, null)
      continue
    }
    const task = active[0]
    try {
      const access = taskGrantAccess(task)
      const grant = {
        kind: 'active',
        taskId: task.id,
        accessMode: access.accessMode,
        writeScopes: Object.freeze([...access.writeScopes]),
        repoPath: access.repoPath,
        readOnlyReferenceRoots: Object.freeze(Array.isArray(task.readOnlyReferenceRoots) ? task.readOnlyReferenceRoots.filter(root => typeof root === 'string') : []),
        notificationStatus: task.notificationStatus,
        stopRequestedAt: task.stopRequestedAt,
      }
      grant.authorizationRevision = authorizationRevision(grant)
      index.set(id, Object.freeze(grant))
    } catch {
      index.set(id, { kind: 'invalid', reason: 'invalid-task-access' })
    }
  }
  return index
}
