import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fingerprintTaskPayload, normalizeAccessControl } from './collaboration.js'
import { TASK_EVENT_API_VERSION } from './session-api.js'

const FORMAT_VERSION = 1
const PROGRESS_EVENT_TYPES = new Set(['review', 'modification', 'check', 'blocked'])
const REPLAY_DEFAULT_LIMIT = 100
const REPLAY_MAX_LIMIT = 500
export const ACTIVE_TASK_STATES = new Set(['dispatching', 'dispatched', 'delivery-unknown'])
const TASK_STATES = new Set([
  'queued',
  'dispatching',
  'dispatched',
  'delivery-unknown',
  'completed',
  'cancelled',
  'stopped',
  'failed',
])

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
    ids.add(task.id)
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
  const labels = { queued: '重新排队', dispatching: '正在交接', dispatched: '任务已投递', 'delivery-unknown': '交接待核实', failed: '未能唤醒', completed: '结果回传', cancelled: '任务已取消', stopped: '任务已停止' }
  const events = task.events || []
  const deliveryError = typeof task.deliveryError === 'string' ? task.deliveryError : task.deliveryError?.message || ''
  if (task.status !== previous) events.push({ id: randomUUID(), at: task.updatedAt, type: task.status === 'completed' ? 'result' : 'status', title: labels[task.status], text: task.result?.summary || deliveryError, sessionId: task.status === 'completed' ? task.targetSessionId : task.requesterId })
  if (task.notificationStatus !== previousNotice && ['sent','unknown'].includes(task.notificationStatus)) events.push({ id: randomUUID(), at: task.updatedAt, type: 'notification', title: task.notificationStatus === 'sent' ? '已通知发起会话' : '回传投递待核实', text: task.notificationError || '', sessionId: task.requesterId })
  task.events = events.slice(-200)
  const addedEvents = task.events.filter(event => event?.id && !previousEventIds.has(event.id))
  recordLifecycleEvents(state, task, { previousStatus: previous, previousNotice, previousStopRequestedAt, addedEvents }, task.updatedAt)
}

export class TaskStore {
  #filePath
  #state = { version: FORMAT_VERSION, tasks: [] }
  #loaded = false
  #tail = Promise.resolve()

  constructor(filePath = defaultStateFile()) {
    this.#filePath = path.resolve(filePath)
  }

  get filePath() {
    return this.#filePath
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
      for (const task of recovered.tasks) {
        if (!Number.isSafeInteger(task.sequence)) {
          task.sequence = ++recovered.sequence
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
          changed = true
        }
      }
      if (changed) await this.#write(recovered)
      this.#state = recovered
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
      await this.#write(next)
      this.#state = next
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
      return {
        version: TASK_EVENT_API_VERSION,
        events,
        after,
        ...(taskId !== undefined ? { taskId } : {}),
        nextCursor: cursor,
        latestSeq,
        hasMore,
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
      if (Array.isArray(state.taskEvents)) state.taskEvents = state.taskEvents.filter((event) => event?.taskId !== id)
      return { value: { changed: true, task } }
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
}

export { TASK_STATES }
