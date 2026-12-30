import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { dshHome } from './store.js'

export const CHAT_FORMAT_VERSION = 1
export const CHAT_LIMITS = Object.freeze({
  MAX_TEXT: 8000,
  MAX_HOP: 8,
  MAX_UNREPLIED: 3,
  RATE_GLOBAL: 30,
  RATE_THREAD: 10,
  MAX_THREADS: 100,
  MAX_MESSAGES_PER_THREAD: 500,
  MAX_TOTAL: 20000,
  READ_DEFAULT_LIMIT: 50,
  READ_MAX_LIMIT: 200,
})
const DELIVERY_STATES = new Set(['sending', 'sent', 'failed', 'unknown'])
const HEX64 = /^[a-f0-9]{64}$/
const SESSION_ID = /^session-[\w.-]+$/

export class ChatStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ChatStoreError'
    this.code = code
  }
}

export function resolveChatFile(config = {}, env = process.env) {
  const configured = typeof config.chatFile === 'string' && config.chatFile.trim()
    ? config.chatFile.trim()
    : typeof config.stateFile === 'string' && config.stateFile.trim()
      ? path.join(path.dirname(path.resolve(config.stateFile.trim())), 'chats.json')
      : path.join(dshHome(env), 'session-collab', 'chats.json')
  return path.resolve(configured)
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype)
}

export function validateChatState(value) {
  if (!isPlainObject(value) || value.version !== CHAT_FORMAT_VERSION
    || !isPlainObject(value.threads) || !isPlainObject(value.messages)) {
    throw new TypeError('peer chat state has an unsupported or invalid format')
  }
  const threadMessages = new Map()
  for (const id of Object.keys(value.threads)) threadMessages.set(id, [])
  for (const [id, thread] of Object.entries(value.threads)) {
    if (!isPlainObject(thread) || thread.id !== id
      || typeof thread.a !== 'string' || typeof thread.b !== 'string' || thread.a >= thread.b
      || typeof thread.createdAt !== 'string' || typeof thread.updatedAt !== 'string'
      || !Number.isSafeInteger(thread.lastSeq) || thread.lastSeq < 0
      || !isPlainObject(thread.readBy)) {
      throw new TypeError(`peer chat thread ${id} is invalid`)
    }
    for (const [reader, seq] of Object.entries(thread.readBy)) {
      if ((reader !== thread.a && reader !== thread.b) || !Number.isSafeInteger(seq) || seq < 0 || seq > thread.lastSeq) {
        throw new TypeError(`peer chat thread ${id} readBy is invalid`)
      }
    }
  }
  const seenRequests = new Set()
  for (const [id, message] of Object.entries(value.messages)) {
    if (!isPlainObject(message) || message.id !== id
      || typeof message.threadId !== 'string' || !Object.hasOwn(value.threads, message.threadId)
      || !Number.isSafeInteger(message.seq) || message.seq < 1
      || typeof message.from !== 'string' || typeof message.to !== 'string'
      || typeof message.text !== 'string' || typeof message.createdAt !== 'string'
      || !Number.isSafeInteger(message.hop) || message.hop < 0
      || message.hop > CHAT_LIMITS.MAX_HOP
      || !isPlainObject(message.delivery) || !DELIVERY_STATES.has(message.delivery.state)) {
      throw new TypeError(`peer chat message ${id} is invalid`)
    }
    const thread = value.threads[message.threadId]
    if ((message.from !== thread.a && message.from !== thread.b)
      || (message.to !== thread.a && message.to !== thread.b) || message.from === message.to) {
      throw new TypeError(`peer chat message ${id} participants are invalid`)
    }
    if (message.seq > thread.lastSeq) {
      throw new TypeError(`peer chat message ${id} seq exceeds thread lastSeq`)
    }
    if (message.requestId !== undefined) {
      if (typeof message.requestId !== 'string' || !message.requestId.trim()
        || typeof message.requestFingerprint !== 'string' || !HEX64.test(message.requestFingerprint)) {
        throw new TypeError(`peer chat message ${id} request fingerprint is invalid`)
      }
      const requestKey = JSON.stringify([message.from, message.requestId])
      if (seenRequests.has(requestKey)) throw new TypeError(`peer chat message ${id} duplicates requestId`)
      seenRequests.add(requestKey)
    } else if (message.requestFingerprint !== undefined) {
      throw new TypeError(`peer chat message ${id} request fingerprint is invalid`)
    }
    const delivery = message.delivery
    if (delivery.ownerId !== undefined && typeof delivery.ownerId !== 'string') throw new TypeError(`peer chat message ${id} delivery owner is invalid`)
    if (delivery.leaseAt !== undefined && typeof delivery.leaseAt !== 'string') throw new TypeError(`peer chat message ${id} delivery lease is invalid`)
    if (delivery.state === 'sending' && (!delivery.ownerId || !delivery.leaseAt || !Number.isFinite(Date.parse(delivery.leaseAt)))) {
      throw new TypeError(`peer chat message ${id} sending lease is invalid`)
    }
    if (delivery.error !== undefined && typeof delivery.error !== 'string') throw new TypeError(`peer chat message ${id} delivery error is invalid`)
    if (delivery.messageId !== undefined && typeof delivery.messageId !== 'string') throw new TypeError(`peer chat message ${id} delivery messageId is invalid`)
    threadMessages.get(message.threadId).push(message)
  }
  for (const [threadId, messages] of threadMessages) {
    const thread = value.threads[threadId]
    const seqs = messages.map(message => message.seq).sort((a, b) => a - b)
    for (let index = 0; index < seqs.length; index += 1) {
      if (seqs[index] !== index + 1) throw new TypeError(`peer chat thread ${threadId} sequence is invalid`)
    }
    if (seqs.length !== thread.lastSeq) throw new TypeError(`peer chat thread ${threadId} lastSeq is inconsistent`)
  }
  for (const [id, message] of Object.entries(value.messages)) {
    if (message.replyTo === undefined) continue
    const target = typeof message.replyTo === 'string' ? value.messages[message.replyTo] : undefined
    if (!target || target.threadId !== message.threadId) throw new TypeError(`peer chat message ${id} replyTo is invalid`)
  }
  return value
}

function blankState() {
  return { version: CHAT_FORMAT_VERSION, threads: {}, messages: {} }
}

function clone(value) {
  return structuredClone(value)
}

function chatError(code, message) {
  return new ChatStoreError(code, message)
}

export class ChatStore {
  #filePath
  #lockDir
  #ownerPath
  #ownerId
  #lockStaleMs
  #lockTimeoutMs
  #leaseTtlMs
  #tail = Promise.resolve()
  #lockDepth = 0
  #heartbeat
  #heartbeatLost = false
  #token

  constructor(options = {}) {
    const filePath = typeof options === 'string' ? options : options?.filePath
    if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('chat store filePath is required')
    this.#filePath = path.resolve(filePath.trim())
    this.#lockDir = `${this.#filePath}.lock`
    this.#ownerPath = path.join(this.#lockDir, 'owner.json')
    this.#ownerId = typeof options?.ownerId === 'string' && options.ownerId ? options.ownerId : randomUUID()
    this.#lockStaleMs = Number.isSafeInteger(options?.lockStaleMs) && options.lockStaleMs >= 50 ? options.lockStaleMs : 15_000
    this.#lockTimeoutMs = Number.isSafeInteger(options?.lockTimeoutMs) && options.lockTimeoutMs >= 0 ? options.lockTimeoutMs : 3000
    this.#leaseTtlMs = Number.isSafeInteger(options?.leaseTtlMs) && options.leaseTtlMs >= 0 ? options.leaseTtlMs : 15_000
  }

  get filePath() { return this.#filePath }
  get ownerId() { return this.#ownerId }

  #exclusive(operation) {
    const next = this.#tail.then(operation, operation)
    this.#tail = next.catch(() => {})
    return next
  }

  async #readOwner() {
    try {
      return JSON.parse(await readFile(this.#ownerPath, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT' || error instanceof SyntaxError) return undefined
      throw error
    }
  }

  async #writeOwner(owner) {
    const temporary = path.join(this.#lockDir, `owner.${process.pid}.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, `${JSON.stringify(owner)}\n`, { encoding: 'utf8', flag: 'wx' })
      await rename(temporary, this.#ownerPath)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  #ownerFresh(owner, now = Date.now()) {
    const heartbeatAt = typeof owner?.heartbeatAt === 'string' ? Date.parse(owner.heartbeatAt) : NaN
    return Number.isFinite(heartbeatAt) && now - heartbeatAt <= this.#lockStaleMs
  }

  async assertHeld() {
    let owner
    try {
      owner = await this.#readOwner()
    } catch {
      owner = undefined
    }
    if (!owner || owner.token !== this.#token || this.#heartbeatLost || !this.#ownerFresh(owner)) {
      this.#heartbeatLost = true
      this.#stopHeartbeat()
      throw chatError('CHAT_LOCK_LOST', 'peer chat lock ownership was lost')
    }
  }

  #stopHeartbeat() {
    if (this.#heartbeat !== undefined) {
      clearInterval(this.#heartbeat)
      this.#heartbeat = undefined
    }
  }

  async #takeoverStaleLock(myToken) {
    let owner
    try {
      owner = await this.#readOwner()
    } catch {
      return false
    }
    let lastSeen
    const heartbeatAt = Date.parse(owner?.heartbeatAt ?? owner?.acquiredAt ?? '')
    if (Number.isFinite(heartbeatAt)) {
      lastSeen = heartbeatAt
    } else {
      try {
        lastSeen = (await stat(this.#lockDir)).mtimeMs
      } catch {
        return false
      }
    }
    // Fresh locks belong to their owner no matter which process holds them.
    if (Date.now() - lastSeen <= this.#lockStaleMs) return false
    const staleDir = `${this.#lockDir}.stale-${myToken}`
    try {
      await rename(this.#lockDir, staleDir)
    } catch (error) {
      // Windows reports EPERM when another process is racing the same directory rename.
      if (['ENOENT', 'EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error?.code)) return false
      throw error
    }
    await rm(staleDir, { recursive: true, force: true }).catch(() => {})
    return true
  }

  async acquire() {
    return this.#exclusive(async () => {
      if (this.#token && !this.#heartbeatLost) {
        await this.assertHeld()
        this.#lockDepth += 1
        return
      }
      const deadline = Date.now() + this.#lockTimeoutMs
      const token = randomUUID()
      while (true) {
        try {
          await mkdir(this.#lockDir)
          const now = new Date().toISOString()
          const owner = { token, pid: process.pid, hostname: os.hostname(), acquiredAt: now, heartbeatAt: now }
          try {
            await this.#writeOwner(owner)
          } catch (error) {
            await rm(this.#lockDir, { recursive: true, force: true }).catch(() => {})
            throw error
          }
          this.#token = token
          this.#heartbeatLost = false
          this.#lockDepth = 1
          const interval = Math.max(50, Math.floor(this.#lockStaleMs / 3))
          this.#heartbeat = setInterval(() => {
            void (async () => {
              const current = await this.#readOwner()
              if (!current || current.token !== token || this.#token !== token) {
                this.#heartbeatLost = true
                this.#stopHeartbeat()
                return
              }
              await this.#writeOwner({ ...current, heartbeatAt: new Date().toISOString() })
            })().catch(() => {})
          }, interval)
          this.#heartbeat.unref?.()
          return
        } catch (error) {
          // Windows may report EPERM instead of EEXIST when the lock directory already exists.
          if (!['EEXIST', 'EPERM', 'ENOENT'].includes(error?.code)) throw error
          await this.#takeoverStaleLock(token)
          if (Date.now() > deadline) throw chatError('CHAT_LOCK_TIMEOUT', 'timed out acquiring peer chat lock')
          await new Promise(resolve => setTimeout(resolve, 25))
        }
      }
    })
  }

  async release() {
    return this.#exclusive(async () => {
      if (!this.#token) return
      this.#lockDepth = Math.max(0, this.#lockDepth - 1)
      if (this.#lockDepth > 0) return
      this.#stopHeartbeat()
      const token = this.#token
      this.#token = undefined
      this.#heartbeatLost = false
      const owner = await this.#readOwner().catch(() => undefined)
      if (owner?.token === token) {
        for (let attempt = 0; attempt < 6; attempt += 1) {
          try {
            await rm(this.#lockDir, { recursive: true, force: true })
            break
          } catch (error) {
            if (attempt === 5) break
            await new Promise(resolve => setTimeout(resolve, 15))
          }
        }
      }
    })
  }

  async #readState() {
    let raw
    try {
      raw = await readFile(this.#filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return blankState()
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw chatError('CHAT_STORE_INVALID', `peer chat file is not valid JSON: ${error.message}`)
    }
    return validateChatState(parsed)
  }

  async #writeState(state) {
    await this.assertHeld()
    await mkdir(path.dirname(this.#filePath), { recursive: true })
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
      await this.assertHeld()
      await rename(temporary, this.#filePath)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  #migrateExpiredSending(state, now = Date.now()) {
    let changed = false
    for (const message of Object.values(state.messages)) {
      if (message.delivery.state !== 'sending') continue
      if (message.delivery.ownerId === this.#ownerId) continue
      const leaseAt = Date.parse(message.delivery.leaseAt)
      if (Number.isFinite(leaseAt) && now - leaseAt <= this.#leaseTtlMs) continue
      message.delivery = { ...message.delivery, state: 'unknown', error: 'restart-interrupted' }
      changed = true
    }
    return changed
  }

  async #withLock(operation, migration = false) {
    if (this.#token) throw chatError('CHAT_LOCK_REENTRANT', 'chat store lock is not reentrant')
    await this.acquire()
    try {
      const state = await this.#readState()
      const migrated = migration ? this.#migrateExpiredSending(state, Date.now() + this.#leaseTtlMs + 1) : false
      const result = await operation(state)
      if (result?.changed || migrated) {
        await this.#writeState(state)
      }
      return result?.value !== undefined ? result.value : (migrated ? clone(state) : undefined)
    } finally {
      await this.release()
    }
  }

  async init() {
    return this.#withLock(() => ({ changed: false }), true)
  }

  async read(operation) {
    return this.#exclusive(async () => {
      const state = await this.#readState()
      return operation ? operation(state) : clone(state)
    })
  }

  async mutate(mutator) {
    if (this.#token) {
      const state = await this.#readState()
      const migrated = this.#migrateExpiredSending(state)
      const result = mutator(state)
      if (result?.changed || migrated) await this.#writeState(state)
      return result?.value !== undefined ? result.value : (migrated ? clone(state) : undefined)
    }
    return this.#withLock(state => {
      const result = mutator(state)
      return { changed: result?.changed !== false, value: result?.value }
    }, true)
  }

  async findByIdempotencyKey(from, requestId) {
    if (typeof from !== 'string' || typeof requestId !== 'string' || !requestId) return undefined
    return this.read(state => Object.values(state.messages).find(message => message.from === from && message.requestId === requestId))
  }

  async appendOutgoing({ from, to, text, threadId, replyTo, hop = 0, requestId, fingerprint, cwd }) {
    return this.#withLock(state => {
      if (requestId) {
        const existing = Object.values(state.messages).find(message => message.from === from && message.requestId === requestId)
        if (existing) {
          if (existing.requestFingerprint !== fingerprint) {
            throw chatError('CHAT_REQUEST_CONFLICT', 'requestId was already used with different content')
          }
          return { changed: false, value: { duplicate: true, message: clone(existing), thread: clone(state.threads[existing.threadId]) } }
        }
      }
      const now = new Date().toISOString()
      const at = Date.now()
      if (!state.threads[threadId]) {
        const pair = [from, to].sort()
        state.threads[threadId] = { id: threadId, a: pair[0], b: pair[1], createdAt: now, updatedAt: now, lastSeq: 0, readBy: {} }
      }
      if (cwd) {
        const thread = state.threads[threadId]
        const count = Object.keys(state.threads).length
        if (!thread && count >= CHAT_LIMITS.MAX_THREADS) throw chatError('CHAT_THREAD_LIMIT', 'thread limit reached')
        const total = Object.keys(state.messages).length
        if (total >= CHAT_LIMITS.MAX_TOTAL) throw chatError('CHAT_CAPACITY_LIMIT', 'message limit reached')
        if (thread && Object.values(state.messages).filter(message => message.threadId === threadId).length >= CHAT_LIMITS.MAX_MESSAGES_PER_THREAD) {
          throw chatError('CHAT_THREAD_CAPACITY', 'thread message limit reached')
        }
        const recent = Object.values(state.messages).filter(message => message.from === from && at - Date.parse(message.createdAt) < 60_000)
        if (recent.length >= CHAT_LIMITS.RATE_GLOBAL) throw chatError('CHAT_RATE_LIMIT', 'global chat rate limit reached')
        const threadRecent = recent.filter(message => message.threadId === threadId)
        if (threadRecent.length >= CHAT_LIMITS.RATE_THREAD) throw chatError('CHAT_RATE_LIMIT', 'thread chat rate limit reached')
        const threadMessages = Object.values(state.messages).filter(message => message.threadId === threadId).sort((a, b) => a.seq - b.seq)
        let sinceReply = 0
        for (let i = threadMessages.length - 1; i >= 0; i -= 1) {
          if (threadMessages[i].from !== from) break
          sinceReply += 1
          if (sinceReply >= CHAT_LIMITS.MAX_UNREPLIED) throw chatError('CHAT_UNREPLIED_LIMIT', 'too many consecutive messages without a reply')
        }
        if (!thread) {
          const pair = [from, to].sort()
          state.threads[threadId] = { id: threadId, a: pair[0], b: pair[1], createdAt: now, updatedAt: now, lastSeq: 0, readBy: {} }
        }
      }
      const thread = state.threads[threadId]
      const id = randomUUID()
      const seq = thread.lastSeq + 1
      const message = {
        id, threadId, seq, from, to, text, hop,
        ...(replyTo ? { replyTo } : {}),
        ...(requestId ? { requestId, requestFingerprint: fingerprint } : {}),
        delivery: { state: 'sending', at: now, ownerId: this.#ownerId, leaseAt: new Date(at + this.#leaseTtlMs).toISOString() },
        createdAt: now,
      }
      state.messages[id] = message
      thread.lastSeq = seq
      thread.updatedAt = now
      return { changed: true, value: { duplicate: false, message: clone(message), thread: clone(thread) } }
    }, true)
  }

  async markDelivery(messageId, patch) {
    return this.#withLock(state => {
      const message = state.messages[messageId]
      if (!message) throw chatError('CHAT_THREAD_NOT_FOUND', 'message or thread no longer exists')
      if (message.delivery.state !== 'sending' || message.delivery.ownerId !== this.#ownerId) {
        throw chatError('CHAT_DELIVERY_STALE', 'delivery is no longer owned by this instance')
      }
      const at = new Date().toISOString()
      message.delivery = { ...message.delivery, state: patch.state, at, ...(patch.error ? { error: patch.error } : {}) }
      if (patch.messageId) message.delivery.messageId = patch.messageId
      return { changed: true, value: clone(message) }
    })
  }

  async readThread({ threadId, sessionId, after = 0, limit = CHAT_LIMITS.READ_DEFAULT_LIMIT }) {
    return this.#withLock(state => {
      const thread = state.threads[threadId]
      if (!thread) throw chatError('CHAT_THREAD_NOT_FOUND', 'thread does not exist')
      if (sessionId !== thread.a && sessionId !== thread.b) throw chatError('CHAT_THREAD_FORBIDDEN', 'not a thread participant')
      const messages = Object.values(state.messages)
        .filter(message => message.threadId === threadId && message.seq > after)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit)
      const readThrough = messages.length ? messages.at(-1).seq : thread.lastSeq
      const previous = Number.isSafeInteger(thread.readBy[sessionId]) ? thread.readBy[sessionId] : 0
      if (readThrough > previous) thread.readBy[sessionId] = readThrough
      const peer = sessionId === thread.a ? thread.b : thread.a
      return {
        changed: readThrough > previous,
        value: {
          ok: true,
          thread: { id: thread.id, a: thread.a, b: thread.b, lastSeq: thread.lastSeq, updatedAt: thread.updatedAt, peer },
          messages: clone(messages),
          readThrough,
          unread: Math.max(0, thread.lastSeq - (thread.readBy[sessionId] || 0)),
          hasMore: thread.lastSeq > (messages.length ? messages.at(-1).seq : after),
        },
      }
    })
  }

  async summaryFor(sessionId) {
    return this.read(state => {
      const threads = Object.values(state.threads)
        .filter(thread => thread.a === sessionId || thread.b === sessionId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.lastSeq - a.lastSeq)
        .map(thread => ({
          id: thread.id, a: thread.a, b: thread.b, peer: thread.a === sessionId ? thread.b : thread.a,
          lastSeq: thread.lastSeq, updatedAt: thread.updatedAt,
          lastReadSeq: thread.readBy[sessionId] || 0,
          unread: Math.max(0, thread.lastSeq - (thread.readBy[sessionId] || 0)),
        }))
      return { threads, unreadTotal: threads.reduce((total, thread) => total + thread.unread, 0) }
    })
  }

  async deleteThread({ threadId, sessionId, confirm }) {
    if (confirm !== true) throw chatError('CHAT_CONFIRM_REQUIRED', 'deleting a chat thread requires confirm:true')
    return this.#withLock(state => {
      const thread = state.threads[threadId]
      if (!thread) return { changed: false, value: { deleted: false } }
      if (sessionId !== thread.a && sessionId !== thread.b) throw chatError('CHAT_THREAD_FORBIDDEN', 'not a thread participant')
      if (Object.values(state.messages).some(message => message.threadId === threadId && message.delivery.state === 'sending')) {
        throw chatError('CHAT_THREAD_BUSY', 'thread has an in-flight message')
      }
      delete state.threads[threadId]
      for (const [id, message] of Object.entries(state.messages)) {
        if (message.threadId === threadId) delete state.messages[id]
      }
      return { changed: true, value: { deleted: true, threadId } }
    })
  }
}
