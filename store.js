import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fingerprintTaskPayload, normalizeAccessControl } from './collaboration.js'

const FORMAT_VERSION = 1
export const ACTIVE_TASK_STATES = new Set(['dispatching', 'dispatched', 'delivery-unknown'])
const TASK_STATES = new Set([
  'queued',
  'dispatching',
  'dispatched',
  'delivery-unknown',
  'completed',
  'cancelled',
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
  return value
}

function applyChanges(task, changes) {
  const previous = task.status
  const previousNotice = task.notificationStatus
  Object.assign(task, changes, { updatedAt: new Date().toISOString() })
  const labels = { queued: '重新排队', dispatching: '正在交接', dispatched: '任务已投递', 'delivery-unknown': '交接待核实', failed: '未能唤醒', completed: '结果回传', cancelled: '任务已取消' }
  const events = task.events || []
  if (task.status !== previous) events.push({ id: randomUUID(), at: task.updatedAt, type: task.status === 'completed' ? 'result' : 'status', title: labels[task.status], text: task.result?.summary || task.deliveryError || '', sessionId: task.status === 'completed' ? task.targetSessionId : task.requesterId })
  if (task.notificationStatus !== previousNotice && ['sent','unknown'].includes(task.notificationStatus)) events.push({ id: randomUUID(), at: task.updatedAt, type: 'notification', title: task.notificationStatus === 'sent' ? '已通知发起会话' : '回传投递待核实', text: task.notificationError || '', sessionId: task.requesterId })
  task.events = events.slice(-200)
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
      for (const task of recovered.tasks) {
        if (!Number.isSafeInteger(task.sequence)) {
          task.sequence = ++recovered.sequence
          changed = true
        }
        if (task.status === 'dispatching' || task.status === 'dispatched') {
          task.status = 'delivery-unknown'
          task.updatedAt = new Date().toISOString()
          task.deliveryError = 'DSH restarted before the collaborator reported completion; verify the target session before retrying.'
          changed = true
        }
        if (task.status === 'completed' && task.notificationStatus === 'sending') {
          task.notificationStatus = 'unknown'
          task.notificationError = 'DSH restarted before notification delivery was confirmed.'
          task.updatedAt = new Date().toISOString()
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
      return { value: { task: created, duplicate: false } }
    })
  }

  async update(id, update) {
    return this.#commit((state) => {
      const task = state.tasks.find((row) => row.id === id)
      if (!task) return { changed: false, value: undefined }
      const patch = typeof update === 'function' ? update(clone(task)) : update
      if (!patch || typeof patch !== 'object') return { changed: false, value: task }
      applyChanges(task, patch)
      return { value: task }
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
      applyChanges(task, changes)
      return { value: { changed: true, task } }
    })
  }
}

export { TASK_STATES }
