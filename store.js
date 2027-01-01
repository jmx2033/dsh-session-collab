import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fingerprintTaskPayload, normalizeAccessControl } from './collaboration.js'
import { ACTIVE_TASK_STATES, TASK_STATES } from './task-states.js'
import { buildActiveIndex } from './authorization.js'
import { TASK_EVENT_API_VERSION } from './session-api.js'
import {
  TRASH_FORMAT_VERSION, TRASH_MAX_BYTES, TRASH_MAX_ITEMS_PER_BATCH, TRASH_RETENTION_MS,
  buildBackupNdjson, classifyArchiveCandidate, classifyStaleFailure, emptyTrash, normalizeCleanupScope, pruneExpiredTrash,
  publicTrashView, validateTrash,
} from './archive-cleanup.js'

const FORMAT_VERSION = 1
const PROGRESS_EVENT_TYPES = new Set(['review', 'modification', 'check', 'blocked'])
const REPLAY_DEFAULT_LIMIT = 100
const REPLAY_MAX_LIMIT = 500
export { ACTIVE_TASK_STATES, TASK_STATES }

export function dshHome(env = process.env, home = os.homedir()) {
  const configured = env.DSH_HOME
  if (typeof configured === 'string' && configured.trim()) return path.resolve(configured.trim())
  const userHome = env.USERPROFILE || env.HOME || home
  return path.join(userHome, '.dsh')
}

export function defaultStateFile(env = process.env, home = os.homedir()) {
  return path.join(dshHome(env, home), 'session-collab', 'tasks.json')
}

function clone(value) {
  return structuredClone(value)
}

function sameStringSet(left, right) {
  const a = new Set(Array.isArray(left) ? left : [])
  const b = new Set(Array.isArray(right) ? right : [])
  return a.size === b.size && [...a].every(value => b.has(value))
}

function sameProtectionSnapshot(current, expected) {
  return Boolean(current) && sameStringSet(current.pins, expected.pins) && sameStringSet(current.roleSessionIds, expected.roleSessionIds)
}

function validateState(value) {
  if (!value || typeof value !== 'object' || value.version !== FORMAT_VERSION || !Array.isArray(value.tasks)) {
    throw new TypeError('session-collab state has an unsupported or invalid format')
  }
  const ids = new Set()
  for (const task of value.tasks) {
    if (!task || typeof task !== 'object' || typeof task.id !== 'string' || ids.has(task.id)) {
      throw new TypeError('session-collab state contains an invalid or duplicate task id')
    }
    if (!TASK_STATES.has(task.status) || typeof task.repoPath !== 'string' || typeof task.requesterId !== 'string' || typeof task.targetSessionId !== 'string') {
      throw new TypeError(`session-collab task ${task.id} is invalid`)
    }
    if (Object.hasOwn(task, 'accessMode') || Object.hasOwn(task, 'writeScopes')) {
      const access = normalizeAccessControl(task.accessMode, task.writeScopes)
      if ((task.accessMode !== undefined && task.accessMode !== access.accessMode)
        || (task.writeScopes !== undefined && JSON.stringify(task.writeScopes) !== JSON.stringify(access.writeScopes))) {
        throw new TypeError(`session-collab task ${task.id} access scope is not canonical`)
      }
    }
    if (task.requestFingerprint !== undefined
      && (typeof task.requestFingerprint !== 'string' || task.requestFingerprint !== fingerprintTaskPayload(task))) {
      throw new TypeError(`session-collab task ${task.id} request fingerprint is invalid`)
    }
    if (task.lastMutationRevision !== undefined && (!Number.isSafeInteger(task.lastMutationRevision) || task.lastMutationRevision < 0)) {
      throw new TypeError(`session-collab task ${task.id} last mutation revision is invalid`)
    }
    // 1.8.4 标记已处理：可选成对字段；存在时必须是合法时间与非空发起会话 ID。
    const hasAcknowledgedAt = task.acknowledgedAt !== undefined
    const hasAcknowledgedBy = task.acknowledgedBy !== undefined
    if (hasAcknowledgedAt !== hasAcknowledgedBy) {
      throw new TypeError(`session-collab task ${task.id} acknowledgement is incomplete`)
    }
    if (hasAcknowledgedAt && (typeof task.acknowledgedAt !== 'string' || !task.acknowledgedAt || task.acknowledgedAt.length > 64 || !Number.isFinite(Date.parse(task.acknowledgedAt))
      || typeof task.acknowledgedBy !== 'string' || !task.acknowledgedBy || task.acknowledgedBy.length > 256)) {
      throw new TypeError(`session-collab task ${task.id} acknowledgement is invalid`)
    }
    ids.add(task.id)
  }
  // 1.8.3 增量快照游标：可选持久字段，缺失时由 init 补默认值，不写入 taskEvents/eventSequence。
  for (const key of ['mutationRevision', 'snapshotGeneration', 'baseSeq']) {
    if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || value[key] < 0)) {
      throw new TypeError(`session-collab state ${key} is invalid`)
    }
  }
  if (value.eventSequence !== undefined && (!Number.isSafeInteger(value.eventSequence) || value.eventSequence < 0)) {
    throw new TypeError('session-collab state event sequence is invalid')
  }
  if (value.taskEvents !== undefined) {
    if (!Array.isArray(value.taskEvents)) throw new TypeError('session-collab task event log is invalid')
    let lastSeq = 0
    for (const event of value.taskEvents) {
      if (!event || typeof event !== 'object' || Array.isArray(event)
        || !Number.isSafeInteger(event.seq) || event.seq <= lastSeq
        || typeof event.taskId !== 'string' || !event.taskId
        || typeof event.type !== 'string' || !event.type
        || typeof event.at !== 'string' || !event.at
        || !event.data || typeof event.data !== 'object' || Array.isArray(event.data)) {
        throw new TypeError('session-collab task event log contains an invalid event')
      }
      lastSeq = event.seq
    }
    if (value.eventSequence !== undefined && lastSeq > value.eventSequence) {
      throw new TypeError('session-collab task event log exceeds its sequence')
    }
  }
  return value
}

function appendTaskEvent(state, taskId, type, data, at) {
  if (!Array.isArray(state.taskEvents)) state.taskEvents = []
  if (!Number.isSafeInteger(state.eventSequence) || state.eventSequence < 0) state.eventSequence = 0
  state.eventSequence += 1
  state.taskEvents.push({ seq: state.eventSequence, taskId, type, at, data: { ...data } })
  return state.eventSequence
}

function recordLifecycleEvents(state, task, info, at) {
  if (!state) return
  const previous = info.previousStatus
  const next = task.status
  if (!info.previousStopRequestedAt && task.stopRequestedAt) {
    appendTaskEvent(state, task.id, 'task.stop-requested', {
      status: next,
      stopRequestedAt: task.stopRequestedAt,
      ...(task.deliveryMessageId ? { deliveryMessageId: task.deliveryMessageId } : {}),
    }, at)
  }
  if (previous !== next) {
    const recovered = (previous === 'delivery-unknown' || previous === 'failed') && (next === 'queued' || next === 'cancelled')
    if (recovered) {
      appendTaskEvent(state, task.id, 'task.recovered', {
        fromStatus: previous,
        toStatus: next,
        action: next === 'queued' ? 'retry' : 'abandon',
        ...(task.recoveryNote ? { note: task.recoveryNote } : {}),
      }, at)
    }
    if (next === 'queued') appendTaskEvent(state, task.id, 'task.queued', { fromStatus: previous, status: 'queued' }, at)
    if (next === 'dispatched') {
      appendTaskEvent(state, task.id, 'task.dispatched', {
        status: 'dispatched',
        ...(task.dispatchedAt ? { dispatchedAt: task.dispatchedAt } : {}),
      }, at)
    }
    if (next === 'failed') {
      appendTaskEvent(state, task.id, 'task.failed', {
        status: 'failed',
        ...(task.failureStage ? { failureStage: task.failureStage } : {}),
        ...(task.deliveryError ? { deliveryError: task.deliveryError } : {}),
      }, at)
    }
    if (next === 'delivery-unknown') {
      appendTaskEvent(state, task.id, 'task.delivery-unknown', {
        status: 'delivery-unknown',
        ...(task.deliveryError ? { deliveryError: task.deliveryError } : {}),
      }, at)
    }
    if (next === 'completed') {
      appendTaskEvent(state, task.id, 'task.completed', {
        status: 'completed',
        summary: typeof task.result?.summary === 'string' ? task.result.summary : '',
        changedFiles: Array.isArray(task.result?.changedFiles) ? task.result.changedFiles : [],
        openIssues: Array.isArray(task.result?.openIssues) ? task.result.openIssues : [],
        artifactCount: Array.isArray(task.result?.artifacts) ? task.result.artifacts.length : 0,
        checkCount: Array.isArray(task.result?.checks) ? task.result.checks.length : 0,
      }, at)
    }
    if (next === 'cancelled') {
      appendTaskEvent(state, task.id, 'task.cancelled', {
        fromStatus: previous,
        status: 'cancelled',
        ...(task.recoveryNote ? { note: task.recoveryNote } : {}),
      }, at)
    }
    if (next === 'stopped') {
      appendTaskEvent(state, task.id, 'task.stopped', {
        fromStatus: previous,
        status: 'stopped',
        ...(task.stoppedAt ? { stoppedAt: task.stoppedAt } : {}),
        ...(task.recoveryNote ? { note: task.recoveryNote } : {}),
      }, at)
    }
  }
  for (const added of info.addedEvents) {
    const phase = added?.type
    if (!PROGRESS_EVENT_TYPES.has(phase)) continue
    appendTaskEvent(state, task.id, 'task.progress', {
      phase,
      summary: typeof added.text === 'string' ? added.text : '',
      changedFiles: Array.isArray(added.changedFiles) ? added.changedFiles : [],
      checks: Array.isArray(added.checks) ? added.checks : [],
      ...(typeof added.sessionId === 'string' ? { sessionId: added.sessionId } : {}),
    }, added.at || at)
  }
  if (info.previousNotice !== 'consumed' && task.notificationStatus === 'consumed') {
    appendTaskEvent(state, task.id, 'task.notification-consumed', {
      notificationStatus: 'consumed',
      ...(task.notificationMessageId ? { notificationMessageId: task.notificationMessageId } : {}),
      ...(task.notificationConsumedAt ? { notificationConsumedAt: task.notificationConsumedAt } : {}),
      ...(Number.isInteger(task.notificationTurn) ? { notificationTurn: task.notificationTurn } : {}),
    }, at)
  }
}

function applyChanges(task, changes, state) {
  const previous = task.status
  const previousNotice = task.notificationStatus
  const previousStopRequestedAt = task.stopRequestedAt
  const previousEventIds = new Set((task.events || []).map(event => event?.id).filter(Boolean))
  Object.assign(task, changes, { updatedAt: typeof changes?.updatedAt === 'string' ? changes.updatedAt : new Date().toISOString() })
  // undefined 表示清除可选字段（例如重试时清掉归档标记），不把 undefined 写进持久对象。
  for (const key of Object.keys(changes)) if (changes[key] === undefined) delete task[key]
  // 任务级定位依据：与本次 #commit 写盘前推进的 mutationRevision 同值（state 此刻仍是旧值）。
  task.lastMutationRevision = (state.mutationRevision || 0) + 1
  const labels = { queued: '重新排队', dispatching: '正在交接', dispatched: '任务已投递', 'delivery-unknown': '交接待核实', failed: '未能唤醒', completed: '结果回传', cancelled: '任务已取消', stopped: '任务已停止' }
  const events = task.events || []
  const deliveryError = typeof task.deliveryError === 'string' ? task.deliveryError : task.deliveryError?.message || ''
  if (task.status !== previous) events.push({ id: randomUUID(), at: task.updatedAt, type: task.status === 'completed' ? 'result' : 'status', title: labels[task.status], text: task.result?.summary || deliveryError, sessionId: task.status === 'completed' ? task.targetSessionId : task.requesterId })
  if (task.notificationStatus !== previousNotice && ['sent','unknown'].includes(task.notificationStatus)) events.push({ id: randomUUID(), at: task.updatedAt, type: 'notification', title: task.notificationStatus === 'sent' ? '已通知发起会话' : '回传投递待核实', text: task.notificationError || '', sessionId: task.requesterId })
  task.events = events.slice(-200)
  const addedEvents = task.events.filter(event => event?.id && !previousEventIds.has(event.id))
  recordLifecycleEvents(state, task, { previousStatus: previous, previousNotice, previousStopRequestedAt, addedEvents }, task.updatedAt)
}

// 恢复前校验：快照必须仍是合法 task 行，sequence 为安全正整数且不超过 state.sequence（否则
// 下一次 create 的 ++state.sequence 会与恢复任务重复）、id 已在调用方排除、sequence 唯一、
// requestFingerprint 必须存在且自洽、同 requesterId+requestId 没有别的任务（创建幂等契约）。
function restoreConflict(state, snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return 'invalid-snapshot'
  if (!Number.isSafeInteger(snapshot.sequence) || snapshot.sequence <= 0) return 'invalid-sequence'
  if (!Number.isSafeInteger(state.sequence) || state.sequence < 0 || snapshot.sequence > state.sequence) return 'sequence-out-of-range'
  if (typeof snapshot.requestFingerprint !== 'string' || !snapshot.requestFingerprint) return 'fingerprint-missing'
  let fingerprint
  try {
    fingerprint = fingerprintTaskPayload(snapshot)
  } catch {
    return 'invalid-snapshot'
  }
  if (snapshot.requestFingerprint !== fingerprint) return 'fingerprint-mismatch'
  try {
    validateState({ version: FORMAT_VERSION, tasks: [snapshot] })
  } catch {
    return 'invalid-snapshot'
  }
  if (state.tasks.some(row => row.sequence === snapshot.sequence)) return 'sequence-conflict'
  if (snapshot.requestId && state.tasks.some(row => row.requesterId === snapshot.requesterId && row.requestId === snapshot.requestId)) {
    return 'request-conflict'
  }
  return null
}

export class TaskStore {
  #filePath
  #trashFile
  #backupsDir
  #state = { version: FORMAT_VERSION, tasks: [] }
  #trash = emptyTrash()
  #loaded = false
  #tail = Promise.resolve()
  #skipTrashInit = false
  #activeIndex = new Map()
  #projectionReady = false

  constructor(filePath = defaultStateFile(), options = {}) {
    this.#filePath = path.resolve(filePath)
    const dir = path.dirname(this.#filePath)
    this.#trashFile = path.resolve(typeof options.trashFile === 'string' && options.trashFile ? options.trashFile : path.join(dir, 'trash.json'))
    this.#backupsDir = path.resolve(typeof options.backupsDir === 'string' && options.backupsDir ? options.backupsDir : path.join(dir, 'backups'))
    this.#skipTrashInit = options.skipTrashInit === true
  }

  get filePath() {
    return this.#filePath
  }

  get trashFilePath() {
    return this.#trashFile
  }

  #publishProjection(state) {
    this.#activeIndex = buildActiveIndex(state?.tasks)
    this.#projectionReady = true
  }

  getActiveGrant(sessionId) {
    if (!this.#projectionReady) return undefined
    return this.#activeIndex.get(sessionId) ?? null
  }

  get backupsDir() {
    return this.#backupsDir
  }

  #exclusive(operation) {
    const next = this.#tail.then(operation, operation)
    this.#tail = next.catch(() => {})
    return next
  }

  async #write(state) {
    await mkdir(path.dirname(this.#filePath), { recursive: true })
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
      await rename(temporary, this.#filePath)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  // trash.json 与脱敏备份用同一种落盘方式：tmp+wx+rename，权限 0600（Windows 上 chmod 尽力而为）。
  async #writeAtomic(target, text) {
    await mkdir(path.dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      await chmod(temporary, 0o600).catch(() => {})
      await rename(temporary, target)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  async #writeTrash(trash) {
    validateTrash(trash)
    const text = `${JSON.stringify(trash)}\n`
    if (Buffer.byteLength(text, 'utf8') > TRASH_MAX_BYTES) {
      throw new RangeError(`session-collab trash exceeds ${TRASH_MAX_BYTES} bytes`)
    }
    await this.#writeAtomic(this.#trashFile, text)
  }

  async init() {
    return this.#exclusive(async () => {
      if (this.#loaded) return clone(this.#state)
      let loaded
      try {
        loaded = validateState(JSON.parse(await readFile(this.#filePath, 'utf8')))
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        loaded = { version: FORMAT_VERSION, tasks: [] }
      }
      let trash = emptyTrash()
      if (!this.#skipTrashInit) {
        try {
          trash = validateTrash(JSON.parse(await readFile(this.#trashFile, 'utf8')))
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          trash = emptyTrash()
        }
      }
      const recovered = clone(loaded)
      recovered.sequence = Number.isSafeInteger(recovered.sequence) ? recovered.sequence : 0
      let changed = recovered.sequence !== loaded.sequence
      if (!Array.isArray(recovered.taskEvents)) {
        recovered.taskEvents = []
        changed = true
      }
      const lastEventSeq = recovered.taskEvents.length ? recovered.taskEvents.at(-1).seq : 0
      if (!Number.isSafeInteger(recovered.eventSequence)) {
        recovered.eventSequence = lastEventSeq
        changed = true
      }
      if (lastEventSeq > recovered.eventSequence) {
        recovered.eventSequence = lastEventSeq
        changed = true
      }
      // 1.8.3 增量快照游标：缺失字段只在内存补默认值；有恢复写时再连同修订号一起落盘。
      if (!Number.isSafeInteger(recovered.mutationRevision)) recovered.mutationRevision = 0
      if (!Number.isSafeInteger(recovered.snapshotGeneration)) recovered.snapshotGeneration = 1
      if (!Number.isSafeInteger(recovered.baseSeq)) recovered.baseSeq = recovered.eventSequence || 0
      const recoveryRevision = recovered.mutationRevision + 1
      const recoveredTaskIds = new Set()
      for (const task of recovered.tasks) {
        if (!Number.isSafeInteger(task.sequence)) {
          task.sequence = ++recovered.sequence
          recoveredTaskIds.add(task.id)
          changed = true
        }
        if (task.status === 'dispatching' || task.status === 'dispatched') {
          const now = new Date().toISOString()
          const fromStatus = task.status
          task.status = 'delivery-unknown'
          task.updatedAt = now
          task.deliveryError = 'DSH restarted before the collaborator reported completion; verify the target session before retrying.'
          appendTaskEvent(recovered, task.id, 'task.delivery-unknown', {
            status: 'delivery-unknown',
            fromStatus,
            reason: 'startup-recovery',
            deliveryError: task.deliveryError,
          }, now)
          recoveredTaskIds.add(task.id)
          changed = true
        }
        if (['completed', 'failed'].includes(task.status) && task.notificationStatus === 'sending') {
          const now = new Date().toISOString()
          task.notificationStatus = 'unknown'
          task.notificationError = 'DSH restarted before notification delivery was confirmed.'
          task.updatedAt = now
          task.events = [...(task.events || []), {
            id: randomUUID(), at: now, type: 'notification', title: '回传状态待核实',
            text: task.notificationError, sessionId: task.requesterId,
          }].slice(-200)
          appendTaskEvent(recovered, task.id, 'task.notification-recovered', {
            taskStatus: task.status,
            fromNotificationStatus: 'sending',
            toNotificationStatus: 'unknown',
            reason: 'startup-recovery',
            notificationError: task.notificationError,
          }, now)
          recoveredTaskIds.add(task.id)
          changed = true
        }
      }
      if (changed) {
        // 先推进再落盘：写盘失败时 #state 保持未加载，磁盘与内存都不出现半截修订号。
        recovered.mutationRevision = recoveryRevision
        for (const task of recovered.tasks) if (recoveredTaskIds.has(task.id)) task.lastMutationRevision = recoveryRevision
        recovered.snapshotGeneration += 1
        recovered.baseSeq = recovered.eventSequence || 0
        await this.#write(recovered)
      }
      // N1 启动对账：trash 里有、tasks 里还在的是假 tombstone（trash 已写而 tasks 未写，或恢复后崩溃）。
      // 对账只删假条目、不碰 taskEvents/eventSequence；写盘失败直接抛出，保持 #loaded=false（fail closed）。
      const liveIds = new Set(recovered.tasks.map(task => task.id))
      let reconciled = false
      const reconciledBatches = []
      for (const batch of trash.batches) {
        const items = batch.items.filter(item => !liveIds.has(item.taskId))
        if (items.length !== batch.items.length) reconciled = true
        if (!items.length) continue
        reconciledBatches.push({ ...batch, taskIds: items.map(item => item.taskId), items })
      }
      const nextTrash = reconciled ? { version: TRASH_FORMAT_VERSION, batches: reconciledBatches } : trash
      if (reconciled) await this.#writeTrash(nextTrash)
      this.#trash = nextTrash
      this.#state = recovered
      this.#publishProjection(this.#state)
      this.#loaded = true
      return clone(this.#state)
    })
  }

  async #commit(mutator) {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      const next = clone(this.#state)
      const result = mutator(next)
      if (result?.changed === false) return clone(result.value)
      // 1.8.3：mutator 返回且确实要写盘后、#write 之前递增修订号；写盘失败 #state 与磁盘都不推进。
      // 普通提交只增 mutationRevision；结构性重置（remove）才递增 snapshotGeneration 并把 baseSeq 推到当时 latestSeq。
      next.mutationRevision = (this.#state.mutationRevision || 0) + 1
      if (result?.structural === true) {
        next.snapshotGeneration = (this.#state.snapshotGeneration || 1) + 1
        next.baseSeq = next.eventSequence || 0
      }
      await this.#write(next)
      this.#state = next
      this.#publishProjection(this.#state)
      return clone(result?.value)
    })
  }

  async list() {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      return clone(this.#state.tasks)
    })
  }

  async listReadOnly() {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      return this.#state.tasks.slice()
    })
  }

  async latestTaskEventSeq() {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      return this.#state.eventSequence || 0
    })
  }

  // 1.8.3 增量快照读取：单次 #exclusive 内原子返回任务浅拷贝与游标元数据，不等待模型目录或投影。
  // lastEventSeq 由内存里的 taskEvents 按 taskId 聚合最新 seq，只挂在返回的浅拷贝上，不落盘。
  async snapshotRead() {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      const state = this.#state
      const latestSeq = state.eventSequence || 0
      const lastEventSeq = new Map()
      for (const event of Array.isArray(state.taskEvents) ? state.taskEvents : []) lastEventSeq.set(event.taskId, event.seq)
      return {
        tasks: state.tasks.map(task => ({ ...task, lastEventSeq: lastEventSeq.get(task.id) || 0 })),
        latestSeq,
        baseSeq: Number.isSafeInteger(state.baseSeq) ? state.baseSeq : latestSeq,
        snapshotGeneration: Number.isSafeInteger(state.snapshotGeneration) ? state.snapshotGeneration : 1,
        mutationRevision: Number.isSafeInteger(state.mutationRevision) ? state.mutationRevision : 0,
      }
    })
  }

  async latestTaskEvent(taskId) {
    if (typeof taskId !== 'string' || !taskId.trim()) throw new TypeError('taskId must be non-empty text')
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      const events = Array.isArray(this.#state.taskEvents) ? this.#state.taskEvents : []
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index].taskId === taskId) return clone(events[index])
      }
      return undefined
    })
  }

  async replayTaskEvents(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('task event replay options must be an object')
    }
    for (const key of Object.keys(options)) {
      if (!['after', 'limit', 'taskId'].includes(key)) throw new TypeError(`unknown task event replay option: ${key}`)
    }
    const after = options.after === undefined ? 0 : options.after
    if (!Number.isSafeInteger(after) || after < 0) throw new TypeError('after must be a non-negative safe integer')
    const limit = options.limit === undefined ? REPLAY_DEFAULT_LIMIT : options.limit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > REPLAY_MAX_LIMIT) {
      throw new RangeError(`limit must be an integer from 1 to ${REPLAY_MAX_LIMIT}`)
    }
    let taskId = options.taskId
    if (taskId !== undefined) {
      if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 256) {
        throw new TypeError('taskId filter must be non-empty text of at most 256 characters')
      }
      taskId = taskId.trim()
    }
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      const log = Array.isArray(this.#state.taskEvents) ? this.#state.taskEvents : []
      const latestSeq = this.#state.eventSequence || 0
      const events = []
      let cursor = after
      let hasMore = false
      for (const event of log) {
        if (event.seq <= after) continue
        if (taskId !== undefined && event.taskId !== taskId) continue
        if (events.length >= limit) {
          hasMore = true
          break
        }
        events.push(clone(event))
        cursor = event.seq
      }
      if (!hasMore) cursor = latestSeq
      const liveIds = new Set((this.#state.tasks || []).map(task => task.id))
      const deletedTaskIds = [...new Set(events.map(event => event.taskId))].filter(taskId => !liveIds.has(taskId))
      return {
        version: TASK_EVENT_API_VERSION,
        events,
        after,
        ...(taskId !== undefined ? { taskId } : {}),
        nextCursor: cursor,
        latestSeq,
        hasMore,
        ...(deletedTaskIds.length ? { deletedTaskIds } : {}),
      }
    })
  }

  async create(task) {
    if (!task || typeof task !== 'object' || Array.isArray(task)) throw new TypeError('collaboration task must be an object')
    const access = normalizeAccessControl(task.accessMode, task.writeScopes)
    const input = { ...task, ...access }
    const requestFingerprint = fingerprintTaskPayload(input)
    return this.#commit((state) => {
      if (input.requestId) {
        const existing = state.tasks.find(
          (row) => row.requesterId === input.requesterId && row.requestId === input.requestId,
        )
        if (existing) {
          const savedFingerprint = fingerprintTaskPayload(existing)
          if (existing.requestFingerprint !== undefined && existing.requestFingerprint !== savedFingerprint) {
            throw new Error('stored request fingerprint does not match its task payload')
          }
          if (savedFingerprint !== requestFingerprint) {
            throw new Error('requestId was already used for a different task payload')
          }
          return { changed: false, value: { task: existing, duplicate: true } }
        }
      }
      const now = new Date().toISOString()
      const created = {
        ...input,
        requestFingerprint,
        id: input.id || `collab-${randomUUID()}`,
        sequence: ++state.sequence,
        status: 'queued',
        createdAt: now,
        updatedAt: now,
        notificationStatus: 'none',
        lastMutationRevision: (state.mutationRevision || 0) + 1,
        events: [{ id: randomUUID(), at: now, type: 'created', title: '发起委托', text: input.task, sessionId: input.requesterId }],
      }
      state.tasks.push(created)
      appendTaskEvent(state, created.id, 'task.created', {
        status: 'queued',
        requesterId: created.requesterId,
        targetSessionId: created.targetSessionId,
        taskKind: created.taskKind ?? 'delegate',
        repoPath: created.repoPath,
        accessMode: created.accessMode ?? 'read',
        writeScopes: created.writeScopes ?? [],
      }, now)
      appendTaskEvent(state, created.id, 'task.queued', { fromStatus: null, status: 'queued' }, now)
      return { value: { task: created, duplicate: false } }
    })
  }

  async update(id, update) {
    return this.#commit((state) => {
      const task = state.tasks.find((row) => row.id === id)
      if (!task) return { changed: false, value: undefined }
      const patch = typeof update === 'function' ? update(clone(task)) : update
      if (!patch || typeof patch !== 'object') return { changed: false, value: task }
      applyChanges(task, patch, state)
      return { value: task }
    })
  }

  async remove(id, expectedStatuses, expectedUpdatedAt) {
    return this.#commit((state) => {
      const index = state.tasks.findIndex((row) => row.id === id)
      if (index < 0) return { changed: false, value: { changed: false, task: undefined } }
      const task = state.tasks[index]
      if (Array.isArray(expectedStatuses) && !expectedStatuses.includes(task.status)) {
        return { changed: false, value: { changed: false, task } }
      }
      if (typeof expectedUpdatedAt === 'string' && task.updatedAt !== expectedUpdatedAt) {
        return { changed: false, value: { changed: false, task } }
      }
      state.tasks.splice(index, 1)
      // taskEvents 是只追加的全局日志：删任务行不能删事件、不能重排或消耗 seq（M1/C1/N3）。
      return { value: { changed: true, task }, structural: true }
    })
  }

  // cleanup-stale 的原子执行：同一 #exclusive 串行域内按候选快照重检 expected 字段与
  // 白名单判据（status/notificationStatus/stopRequestedAt/保护项）。保护快照在域内重新读取，
  // 任一保护项变化即 fail closed 全部保留；不再符合的候选也保留。
  async cleanupStaleTasks(candidates, options = {}) {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      if (!Array.isArray(candidates)) throw new TypeError('stale cleanup candidates must be an array')
      const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
      const pins = Array.isArray(options.pins) ? options.pins : []
      const roleSessionIds = Array.isArray(options.roleSessionIds) ? options.roleSessionIds : []
      if (typeof options.refreshProtection === 'function') {
        const current = await options.refreshProtection()
        if (!sameProtectionSnapshot(current, { pins, roleSessionIds })) return { removed: 0, ids: [], retained: candidates.length }
      }
      const removed = []
      const removeIds = new Set()
      for (const candidate of candidates) {
        if (!candidate || typeof candidate !== 'object' || typeof candidate.id !== 'string' || !candidate.id) continue
        if (removeIds.has(candidate.id)) continue
        const task = this.#state.tasks.find(row => row.id === candidate.id)
        if (!task) continue
        if (task.updatedAt !== candidate.expectedUpdatedAt
          || task.status !== candidate.expectedStatus
          || task.notificationStatus !== candidate.expectedNotificationStatus
          || (task.stopRequestedAt ?? null) !== (candidate.expectedStopRequestedAt ?? null)) continue
        if (!classifyStaleFailure(task, { now: nowMs, pins, roleSessionIds }).candidate) continue
        removeIds.add(task.id)
        removed.push(task.id)
      }
      if (!removed.length) return { removed: 0, ids: [], retained: candidates.length }
      const nextState = clone(this.#state)
      nextState.tasks = nextState.tasks.filter(task => !removeIds.has(task.id))
      nextState.mutationRevision = (nextState.mutationRevision || 0) + 1
      nextState.snapshotGeneration = (nextState.snapshotGeneration || 1) + 1
      nextState.baseSeq = nextState.eventSequence || 0
      await this.#write(nextState)
      this.#state = nextState
      this.#publishProjection(this.#state)
      return { removed: removed.length, ids: removed, retained: candidates.length - removed.length }
    })
  }

  // 历史档案清理：同一 #exclusive 串行域内完成「按预览快照重检 → 备份 → trash → 仅删 tasks 行」。
  // 备份失败在写 trash 之前中止；trash 写失败 tasks 未改；tasks 写失败回滚 trash 与备份。
  // plan 必须来自预览快照（而不是执行时重新生成的当前候选）：候选集合/数量/expected 字段/
  // 保护项任一变化都抛 CLEANUP_CONFLICT，要求重新预览，绝不清理预览之外的任务。
  async cleanupArchiveTasks(plan, options = {}) {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new TypeError('archive cleanup plan must be an object')
      const scope = normalizeCleanupScope(plan.scope)
      const expectedCount = plan.expectedCount
      if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) throw new TypeError('expectedCount must be a non-negative safe integer')
      const candidates = Array.isArray(plan.candidates) ? plan.candidates : []
      const pins = Array.isArray(plan.pins) ? plan.pins : []
      const roleSessionIds = Array.isArray(plan.roleSessionIds) ? plan.roleSessionIds : []
      const nowMs = Number.isFinite(plan.now) ? plan.now : Date.now()
      if (candidates.length > TRASH_MAX_ITEMS_PER_BATCH) throw new RangeError(`一次最多清理 ${TRASH_MAX_ITEMS_PER_BATCH} 条历史档案`)
      const conflict = () => Object.assign(new Error('候选历史档案在预览后已变化，请重新预览后再确认。'), { code: 'CLEANUP_CONFLICT' })
      // 保护快照必须在同一串行域内重新读取；任一保护项变化都要求重新预览。
      if (typeof options?.refreshProtection === 'function') {
        const current = await options.refreshProtection()
        if (!sameProtectionSnapshot(current, { pins, roleSessionIds })) throw conflict()
      }
      if (expectedCount !== candidates.length) throw conflict()
      const expectedById = new Map()
      for (const candidate of candidates) {
        if (!candidate || typeof candidate !== 'object' || typeof candidate.id !== 'string' || !candidate.id
          || typeof candidate.expectedUpdatedAt !== 'string' || typeof candidate.expectedStatus !== 'string'
          || typeof candidate.expectedNotificationStatus !== 'string'
          || (candidate.expectedStopRequestedAt !== undefined && candidate.expectedStopRequestedAt !== null && typeof candidate.expectedStopRequestedAt !== 'string')
          || expectedById.has(candidate.id)) throw conflict()
        expectedById.set(candidate.id, candidate)
      }
      // 按预览快照重新计算当前候选集合：集合/数量任一变化都拒绝，绝不清理预览之外的任务。
      const currentIds = new Set()
      for (const task of this.#state.tasks) {
        if (classifyArchiveCandidate(task, { scope, now: nowMs, pins, roleSessionIds }).candidate) currentIds.add(task.id)
      }
      if (currentIds.size !== expectedById.size || [...currentIds].some(id => !expectedById.has(id))) throw conflict()
      const actual = []
      for (const candidate of candidates) {
        const task = this.#state.tasks.find(row => row.id === candidate?.id)
        if (!task) throw conflict()
        if (task.updatedAt !== candidate.expectedUpdatedAt
          || task.status !== candidate.expectedStatus
          || task.notificationStatus !== candidate.expectedNotificationStatus
          || (task.stopRequestedAt ?? null) !== (candidate.expectedStopRequestedAt ?? null)) throw conflict()
        actual.push(task)
      }
      if (actual.length === 0) throw conflict()
      const deletedAt = new Date(nowMs).toISOString()
      const retainedUntil = new Date(nowMs + TRASH_RETENTION_MS).toISOString()
      const stamp = deletedAt.replace(/[-:.]/g, '')
      const suffix = randomUUID().slice(0, 8)
      const batchId = `cleanup-${stamp}-${suffix}`
      const backupPath = path.join(this.#backupsDir, `cleanup-${stamp}-${suffix}.ndjson`)
      const backupText = buildBackupNdjson(actual, { batchId, deletedAt, pins })
      await this.#writeAtomic(backupPath, backupText)
      try {
        const pruned = pruneExpiredTrash(this.#trash, nowMs)
        const nextTrash = {
          version: TRASH_FORMAT_VERSION,
          batches: [...pruned.trash.batches, {
            batchId,
            taskIds: actual.map(task => task.id),
            scope,
            backupPath,
            deletedAt,
            retainedUntil,
            items: actual.map(task => ({
              taskId: task.id,
              expectedUpdatedAt: task.updatedAt,
              expectedStatus: task.status,
              expectedNotificationStatus: task.notificationStatus,
              expectedStopRequestedAt: task.stopRequestedAt ?? null,
              snapshot: clone(task),
            })),
          }],
        }
        await this.#writeTrash(nextTrash)
        const removedIds = new Set(actual.map(task => task.id))
        const nextState = clone(this.#state)
        nextState.tasks = nextState.tasks.filter(task => !removedIds.has(task.id))
        nextState.mutationRevision = (nextState.mutationRevision || 0) + 1
        nextState.snapshotGeneration = (nextState.snapshotGeneration || 1) + 1
        nextState.baseSeq = nextState.eventSequence || 0
        try {
          await this.#write(nextState)
        } catch (error) {
          await this.#writeTrash(this.#trash).catch(() => {})
          throw error
        }
        this.#trash = nextTrash
        this.#state = nextState
        this.#publishProjection(this.#state)
        return {
          batchId,
          removed: actual.length,
          retained: nextState.tasks.length,
          backupPath,
          retainedUntil,
          removedTaskIds: actual.map(task => task.id),
        }
      } catch (error) {
        await rm(backupPath, { force: true }).catch(() => {})
        throw error
      }
    })
  }

  // 恢复只把完整 task 快照放回 tasks，不重放事件、不消耗 seq、不改写 eventSequence。
  // 冲突条目保留 tombstone，其余继续；同 id 内容一致视为已恢复 → skipped（幂等）。
  async restoreArchiveTasks(selector = {}) {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      const batchId = typeof selector?.batchId === 'string' && selector.batchId ? selector.batchId : undefined
      const taskId = typeof selector?.taskId === 'string' && selector.taskId ? selector.taskId : undefined
      if (!batchId && !taskId) throw new TypeError('restore needs batchId or taskId')
      const nextState = clone(this.#state)
      const nextTrash = clone(this.#trash)
      const restoredTaskIds = []
      const skipped = []
      const conflicts = []
      let touched = false
      const targetBatches = nextTrash.batches.filter(batch => batchId ? batch.batchId === batchId : batch.items.some(item => item.taskId === taskId))
      if (!targetBatches.length) {
        return { restored: 0, restoredTaskIds, skipped: [{ taskId: taskId ?? null, batchId: batchId ?? null, reason: 'not-found' }], conflicts }
      }
      for (const batch of targetBatches) {
        const remaining = []
        for (const item of batch.items) {
          if (taskId && item.taskId !== taskId) { remaining.push(item); continue }
          const snapshot = item.snapshot
          const existing = nextState.tasks.find(row => row.id === item.taskId)
          if (existing) {
            if (JSON.stringify(existing) === JSON.stringify(snapshot)) {
              skipped.push({ taskId: item.taskId, reason: 'already-restored' })
              touched = true
            } else {
              conflicts.push({ taskId: item.taskId, reason: 'id-conflict' })
              remaining.push(item)
            }
            continue
          }
          const problem = restoreConflict(nextState, snapshot)
          if (problem) {
            conflicts.push({ taskId: item.taskId, reason: problem })
            remaining.push(item)
            continue
          }
          nextState.tasks.push(clone(snapshot))
          restoredTaskIds.push(item.taskId)
          touched = true
        }
        batch.items = remaining
        batch.taskIds = remaining.map(item => item.taskId)
      }
      nextTrash.batches = nextTrash.batches.filter(batch => batch.items.length > 0)
      if (!touched) return { restored: 0, restoredTaskIds, skipped, conflicts }
      nextState.mutationRevision = (nextState.mutationRevision || 0) + 1
      nextState.snapshotGeneration = (nextState.snapshotGeneration || 1) + 1
      nextState.baseSeq = nextState.eventSequence || 0
      await this.#write(nextState)
      try {
        await this.#writeTrash(nextTrash)
      } catch (error) {
        await this.#write(this.#state).catch(() => {})
        throw error
      }
      this.#state = nextState
      this.#publishProjection(this.#state)
      this.#trash = nextTrash
      return { restored: restoredTaskIds.length, restoredTaskIds, skipped, conflicts }
    })
  }

  async listTrash(now = Date.now()) {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      return publicTrashView(this.#trash, now)
    })
  }

  // 回收站只清过期批次（purge-expired），不做全清；数量必须与确认一致。
  async purgeExpiredTrash({ expectedCount, confirm, now } = {}) {
    return this.#exclusive(async () => {
      if (!this.#loaded) throw new Error('session-collab task store is not initialized')
      if (confirm !== true) throw new TypeError('purge requires confirm: true')
      if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) throw new TypeError('expectedCount must be a non-negative safe integer')
      const pruned = pruneExpiredTrash(this.#trash, Number.isFinite(now) ? now : Date.now())
      const expiredIds = pruned.purged.flatMap(batch => batch.taskIds)
      const retained = this.#trash.batches.reduce((sum, batch) => sum + batch.items.length, 0) - expiredIds.length
      if (expiredIds.length !== expectedCount) {
        throw Object.assign(new Error('过期条目数量与确认不一致，请重新读取回收站。'), { code: 'PURGE_CONFLICT' })
      }
      if (expiredIds.length === 0) return { purged: 0, purgedTaskIds: [], retained }
      await this.#writeTrash(pruned.trash)
      this.#trash = pruned.trash
      return { purged: expiredIds.length, purgedTaskIds: expiredIds, retained }
    })
  }

  // 启动后的惰性 GC：只清已过 retainedUntil 的批次；没有过期项就不写盘。
  async expireTrash(now = Date.now()) {
    return this.#exclusive(async () => {
      if (!this.#loaded) return { purged: 0, purgedTaskIds: [] }
      const pruned = pruneExpiredTrash(this.#trash, now)
      const ids = pruned.purged.flatMap(batch => batch.taskIds)
      if (!ids.length) return { purged: 0, purgedTaskIds: [] }
      await this.#writeTrash(pruned.trash)
      this.#trash = pruned.trash
      return { purged: ids.length, purgedTaskIds: ids }
    })
  }

  async transition(id, expectedStatuses, patch) {
    const expected = new Set(expectedStatuses)
    return this.#commit((state) => {
      const task = state.tasks.find((row) => row.id === id)
      if (!task) return { changed: false, value: { changed: false, task: undefined } }
      if (!expected.has(task.status)) return { changed: false, value: { changed: false, task } }
      const changes = typeof patch === 'function' ? patch(clone(task)) : patch
      if (!changes) return { changed: false, value: { changed: false, task } }
      applyChanges(task, changes, state)
      return { value: { changed: true, task } }
    })
  }

  // 1.8.4 标记已处理：单次 #exclusive 内原子检查状态与 expectedUpdatedAt，只写 acknowledged 字段；
  // 不改 status/result/notificationStatus、不追加事件、不推进 eventSequence；已标记时幂等返回且不写盘。
  async acknowledgeTask(id, options = {}) {
    const acknowledgedBy = options?.acknowledgedBy
    const expectedUpdatedAt = options?.expectedUpdatedAt
    if (typeof acknowledgedBy !== 'string' || !acknowledgedBy) throw new TypeError('acknowledgedBy must be non-empty text')
    if (expectedUpdatedAt !== undefined && (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt)) {
      throw new TypeError('expectedUpdatedAt must be non-empty text')
    }
    return this.#commit((state) => {
      const task = state.tasks.find((row) => row.id === id)
      if (!task) return { changed: false, value: { changed: false, reason: 'not-found', task: undefined } }
      if (!['failed', 'delivery-unknown'].includes(task.status)) {
        return { changed: false, value: { changed: false, reason: 'conflict', task } }
      }
      if (task.acknowledgedAt) return { changed: false, value: { changed: true, already: true, task } }
      if (expectedUpdatedAt !== undefined && task.updatedAt !== expectedUpdatedAt) {
        return { changed: false, value: { changed: false, reason: 'conflict', task } }
      }
      applyChanges(task, { acknowledgedAt: new Date().toISOString(), acknowledgedBy }, state)
      return { value: { changed: true, already: false, task } }
    })
  }
}
