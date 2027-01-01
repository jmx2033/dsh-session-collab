import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { ChatStore, CHAT_LIMITS, ChatStoreError, resolveChatFile } from './chat-store.js'

const SESSION_ID = /^session-[\w.-]+$/
const RATE_WINDOW_MS = 60_000

export function chatError(code, message) {
  const error = new Error(message)
  error.name = 'ChatError'
  error.code = code
  error.rpcCode = code
  return error
}

export function requestFingerprint({ to, text, replyTo, threadId, newThread }) {
  const canonical = JSON.stringify({
    newThread: newThread === true,
    replyTo: replyTo ?? null,
    text: typeof text === 'string' ? text.trim() : text,
    threadId: threadId ?? null,
    to,
  })
  return createHash('sha256').update(canonical).digest('hex')
}

export function chatMessageText(from, text) {
  return [
    '[同砚·对等对话消息 | 非协作任务消息]',
    `来自 ${from} 的对等对话消息，不是协作任务，不调用 collab_finish / collab_progress，也不改变任何任务状态。`,
    '如需回复，请调用 peer_chat_send（to 填对方会话 ID）。',
    '',
    text,
  ].join('\n')
}

function normalizeCwd(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const normalized = path.resolve(value.trim())
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function primaryHeader(snapshot, id) {
  const header = snapshot?.session
  if (!header || typeof header !== 'object' || header.id !== id) return undefined
  if (header.origin === 'subagent' || (typeof header.delegationDepth === 'number' && header.delegationDepth > 0)) return undefined
  return header
}

export function createChatService({ ctx, store, getService, registerChatMessage, roleSessions, acquireAgent } = {}) {
  const chatStore = store ?? new ChatStore({ filePath: resolveChatFile({ stateFile: ctx?.config?.stateFile }) })
  const get = key => {
    try {
      return (getService ?? (k => ctx?.get?.(k)))?.(key)
    } catch {
      return undefined
    }
  }
  const agents = () => get('agents')
  const registry = () => get('workspaceRegistry')
  const query = () => get('sessionQuery')

  // Role sessions (router/worker created by roleSessions.ensure) must never be
  // addressed by peer chat: a chat turn there would collide with their task loop.
  async function roleSessionIds() {
    const source = roleSessions ?? get('roleSessions')
    if (typeof source?.list !== 'function') {
      throw chatError('CHAT_ROLE_STATE_UNAVAILABLE', 'role session state is unavailable')
    }
    let records
    try {
      records = await source.list()
    } catch {
      throw chatError('CHAT_ROLE_STATE_UNAVAILABLE', 'role session state is unavailable')
    }
    if (!Array.isArray(records)) {
      throw chatError('CHAT_ROLE_STATE_UNAVAILABLE', 'role session state is unavailable')
    }
    const ids = new Set()
    for (const record of Array.isArray(records) ? records : []) {
      if (typeof record?.sessionId === 'string') ids.add(record.sessionId)
      for (const retired of Array.isArray(record?.retiredSessions) ? record.retiredSessions : []) {
        if (typeof retired?.sessionId === 'string') ids.add(retired.sessionId)
      }
    }
    return ids
  }

  function withoutRoleThreads(summary, roleIds) {
    if (!roleIds.size) return summary
    const threads = summary.threads.filter(thread => !roleIds.has(thread.a) && !roleIds.has(thread.b))
    if (threads.length === summary.threads.length) return summary
    return { threads, unreadTotal: threads.reduce((total, thread) => total + thread.unread, 0) }
  }

  async function readHeader(id) {
    if (typeof id !== 'string' || !SESSION_ID.test(id)) return undefined
    const reader = query()
    if (typeof reader?.readSession !== 'function') return undefined
    try {
      return primaryHeader(await reader.readSession(id), id)
    } catch {
      return undefined
    }
  }

  async function verifyPrimarySession(id, knownRoleIds) {
    if (typeof id !== 'string' || !SESSION_ID.test(id)) throw chatError('CHAT_NOT_PRIMARY', 'session must be a primary session id')
    if ((knownRoleIds ?? await roleSessionIds()).has(id)) {
      throw chatError('CHAT_ROLE_SESSION_FORBIDDEN', 'role sessions created by roleSessions cannot use peer chat')
    }
    const header = await readHeader(id)
    if (!header) throw chatError('CHAT_NOT_PRIMARY', 'session must exist and be a primary session, not a subagent')
    return header
  }

  function archivedIds() {
    const ids = registry()?.archivedSessionIds
    return Array.isArray(ids) ? ids : undefined
  }

  async function liveAgent(id) {
    const agent = agents()?.get?.(id)
    if (!agent || typeof agent.followup !== 'function') return undefined
    return agent
  }

  const waking = new Map()
  let sendTail = Promise.resolve()
  async function wakeOrGetAgent(id) {
    const live = await liveAgent(id)
    if (live) return live
    if (typeof acquireAgent !== 'function') {
      throw chatError('CHAT_TARGET_WAKE_FAILED', 'target session is not live and host wake is unavailable')
    }
    const inflight = waking.get(id)
    if (inflight) return inflight
    const promise = Promise.resolve().then(() => acquireAgent(id)).then(agent => {
      if (!agent || typeof agent.followup !== 'function') {
        throw chatError('CHAT_TARGET_WAKE_FAILED', 'target session could not be woken')
      }
      return agent
    }).catch(error => {
      if (error?.rpcCode === 'CHAT_TARGET_WAKE_FAILED') throw error
      throw chatError('CHAT_TARGET_WAKE_FAILED', error instanceof Error ? error.message : String(error))
    }).finally(() => { waking.delete(id) })
    waking.set(id, promise)
    return promise
  }

  function normalizeSendArgs(from, args = {}) {
    const to = typeof args.to === 'string' ? args.to.trim() : ''
    if (!to) throw chatError('CHAT_TARGET_INVALID', 'to must be a session id')
    if (!SESSION_ID.test(to)) throw chatError('CHAT_TARGET_INVALID', 'to must be a primary session id')
    if (to === from) throw chatError('CHAT_TARGET_SELF', 'cannot send a peer chat message to yourself')
    const text = typeof args.text === 'string' ? args.text.trim() : ''
    if (!text) throw chatError('CHAT_TEXT_INVALID', 'text must not be empty')
    if (text.length > CHAT_LIMITS.MAX_TEXT) throw chatError('CHAT_TEXT_TOO_LONG', 'text exceeds the maximum length')
    const threadId = args.threadId === undefined ? undefined : args.threadId
    if (threadId !== undefined && (typeof threadId !== 'string' || !threadId.trim() || threadId.length > 128)) {
      throw chatError('CHAT_THREAD_INVALID', 'threadId is invalid')
    }
    const replyTo = args.replyTo === undefined ? undefined : args.replyTo
    if (replyTo !== undefined && (typeof replyTo !== 'string' || !replyTo.trim())) throw chatError('CHAT_REPLY_INVALID', 'replyTo is invalid')
    const requestId = args.requestId === undefined ? undefined : args.requestId
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 160)) {
      throw chatError('CHAT_REQUEST_INVALID', 'requestId is invalid')
    }
    const newThread = args.newThread === true
    return { to, text, threadId: threadId?.trim(), replyTo: replyTo?.trim(), requestId: requestId?.trim(), newThread }
  }

  async function send(from, args) {
    if (typeof from !== 'string' || !SESSION_ID.test(from)) throw chatError('CHAT_NOT_PRIMARY', 'sender must be a primary session')
    const roleIds = await roleSessionIds()
    if (roleIds.has(from)) throw chatError('CHAT_ROLE_SESSION_FORBIDDEN', 'role sessions created by roleSessions cannot use peer chat')
    const input = normalizeSendArgs(from, args)
    if (roleIds.has(input.to)) throw chatError('CHAT_ROLE_SESSION_FORBIDDEN', 'peer chat cannot target a role session')
    const fingerprint = requestFingerprint(input)

    // Idempotency is checked before any target-state validation so a retry after
    // the peer went offline still returns the original message.
    if (input.requestId) {
      const existing = await chatStore.findByIdempotencyKey(from, input.requestId)
      if (existing) {
        if (existing.requestFingerprint !== fingerprint) throw chatError('CHAT_REQUEST_CONFLICT', 'requestId was already used with different content')
        return {
          ok: true, duplicate: true, message: existing,
          thread: await chatStore.read(state => state.threads[existing.threadId]),
        }
      }
    }

    const archivedBefore = archivedIds()
    if (!archivedBefore) throw chatError('CHAT_ARCHIVE_STATE_UNAVAILABLE', 'archived session state is unavailable')
    if (archivedBefore.includes(input.to)) throw chatError('CHAT_TARGET_ARCHIVED', 'target session is archived')

    const fromHeader = await verifyPrimarySession(from, roleIds)
    const toHeader = await readHeader(input.to)
    if (!toHeader) throw chatError('CHAT_TARGET_NOT_FOUND', 'target session does not exist or is not a primary session')
    const agent = await wakeOrGetAgent(input.to)
    const priorTail = sendTail
    let releaseTail
    sendTail = new Promise(resolve => { releaseTail = resolve })
    let message, thread, userMessageId
    try {
      await priorTail
      const roleIdsAfter = await roleSessionIds()
      if (roleIdsAfter.has(input.to)) throw chatError('CHAT_ROLE_SESSION_FORBIDDEN', 'peer chat cannot target a role session')
      const archivedAfterWake = archivedIds()
      if (!archivedAfterWake) throw chatError('CHAT_ARCHIVE_STATE_UNAVAILABLE', 'archived session state is unavailable')
      if (archivedAfterWake.includes(input.to)) throw chatError('CHAT_TARGET_ARCHIVED', 'target session is archived')
      let appended
      try {
        appended = await chatStore.mutate(state => {
          if (input.requestId) {
            const existing = Object.values(state.messages).find(message => message.from === from && message.requestId === input.requestId)
            if (existing) {
              if (existing.requestFingerprint !== fingerprint) throw chatError('CHAT_REQUEST_CONFLICT', 'requestId was already used with different content')
              return { changed: false, value: { duplicate: true, message: existing, thread: state.threads[existing.threadId] } }
            }
          }
          const now = new Date().toISOString()
          const nowMs = Date.now()
          const pair = [from, input.to].sort()
          let thread
          let threadId = input.threadId
          if (input.newThread) {
            if (threadId !== undefined) throw chatError('CHAT_THREAD_CONFLICT', 'newThread cannot be combined with threadId')
            if (input.replyTo !== undefined) throw chatError('CHAT_REPLY_NOT_FOUND', 'newThread cannot be combined with replyTo')
            threadId = `thread-${randomUUID()}`
          } else if (threadId !== undefined) {
            const candidate = state.threads[threadId]
            if (!candidate) throw chatError('CHAT_THREAD_NOT_FOUND', 'thread does not exist')
            const participants = [candidate.a, candidate.b].sort().join('\u0000')
            if (participants !== pair.join('\u0000')) throw chatError('CHAT_THREAD_CONFLICT', 'thread participants do not match')
            if (input.to !== candidate.a && input.to !== candidate.b) throw chatError('CHAT_THREAD_CONFLICT', 'target is not a thread participant')
            thread = candidate
          } else {
            thread = Object.values(state.threads)
              .filter(candidate => candidate.a === pair[0] && candidate.b === pair[1])
              .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.lastSeq - a.lastSeq)[0]
            if (thread) threadId = thread.id
            else threadId = `thread-${randomUUID()}`
          }
          if (!thread && Object.keys(state.threads).length >= CHAT_LIMITS.MAX_THREADS) throw chatError('CHAT_THREAD_LIMIT', 'thread limit reached')
          const threadMessages = thread
            ? Object.values(state.messages).filter(message => message.threadId === thread.id).sort((a, b) => a.seq - b.seq)
            : []
          if (thread && threadMessages.length >= CHAT_LIMITS.MAX_MESSAGES_PER_THREAD) throw chatError('CHAT_THREAD_CAPACITY', 'thread message limit reached')
          if (Object.keys(state.messages).length >= CHAT_LIMITS.MAX_TOTAL) throw chatError('CHAT_CAPACITY_LIMIT', 'message capacity limit reached')
          const recent = Object.values(state.messages).filter(message => message.from === from && nowMs - Date.parse(message.createdAt) < RATE_WINDOW_MS)
          if (recent.length >= CHAT_LIMITS.RATE_GLOBAL) throw chatError('CHAT_RATE_LIMIT', 'global chat rate limit reached')
          if (recent.filter(message => message.threadId === threadId).length >= CHAT_LIMITS.RATE_THREAD) throw chatError('CHAT_RATE_LIMIT', 'thread chat rate limit reached')
          let unreplied = 0
          for (let index = threadMessages.length - 1; index >= 0; index -= 1) {
            if (threadMessages[index].from !== from) break
            unreplied += 1
            if (unreplied >= CHAT_LIMITS.MAX_UNREPLIED) throw chatError('CHAT_UNREPLIED_LIMIT', 'too many consecutive messages without a reply')
          }
          let replyTo
          if (input.replyTo !== undefined) {
            replyTo = threadMessages.find(message => message.id === input.replyTo)
            if (!replyTo) throw chatError('CHAT_REPLY_NOT_FOUND', 'replyTo message does not exist in this thread')
          }
          const hop = replyTo ? replyTo.hop + 1 : 0
          if (hop > CHAT_LIMITS.MAX_HOP) throw chatError('CHAT_HOP_LIMIT', 'reply chain exceeds the hop limit')
          if (!thread) {
            thread = { id: threadId, a: pair[0], b: pair[1], createdAt: now, updatedAt: now, lastSeq: 0, readBy: {} }
            state.threads[threadId] = thread
          }
          const message = {
            id: randomUUID(), threadId: thread.id, seq: thread.lastSeq + 1, from, to: input.to, text: input.text, hop,
            ...(replyTo ? { replyTo: replyTo.id } : {}),
            ...(input.requestId ? { requestId: input.requestId, requestFingerprint: fingerprint } : {}),
            delivery: { state: 'sending', at: now, ownerId: chatStore.ownerId, leaseAt: new Date(nowMs + 15_000).toISOString() },
            createdAt: now,
          }
          state.messages[message.id] = message
          thread.lastSeq = message.seq
          thread.updatedAt = now
          return { changed: true, value: { duplicate: false, message, thread } }
        })
      } catch (error) {
        if (error instanceof ChatStoreError) throw chatError(error.code, error.message)
        throw error
      }
      if (appended.duplicate) {
        return { ok: true, duplicate: true, message: appended.message, thread: appended.thread }
      }
      message = appended.message
      thread = appended.thread

      const failDelivery = async (code, reason) => {
        try {
          await chatStore.markDelivery(message.id, { state: 'failed', error: reason })
        } catch (error) {
          if (error instanceof ChatStoreError) throw chatError('CHAT_DELIVERY_UNCONFIRMED', error.message)
          throw error
        }
        throw chatError(code, reason)
      }

      const deliver = async () => {
        const archivedAfter = archivedIds()
        if (!archivedAfter) return failDelivery('CHAT_ARCHIVE_STATE_UNAVAILABLE', 'archived session state is unavailable before delivery')
        if (archivedAfter.includes(input.to)) return failDelivery('CHAT_TARGET_ARCHIVED', 'target session became archived before delivery')
        const stillLive = await liveAgent(input.to) || agent
        const userMessage = {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: chatMessageText(from, input.text) }],
          source: { kind: 'agent-message', form: 'relay', senderSessionId: from },
        }
        registerChatMessage?.(userMessage.id, { sessionId: input.to, threadId: thread.id, chatMessageId: message.id })
        try {
          await stillLive.followup(userMessage)
        } catch (error) {
          await failDelivery('CHAT_DELIVERY_FAILED', error instanceof Error ? error.message : String(error))
        }
        try {
          await chatStore.markDelivery(message.id, { state: 'sent', messageId: userMessage.id })
        } catch (error) {
          throw chatError('CHAT_DELIVERY_UNCONFIRMED', 'message was delivered but delivery state could not be confirmed')
        }
        return userMessage.id
      }
      userMessageId = await deliver()
      } finally {
      releaseTail()
    }
    const peer = thread.a === from ? thread.b : thread.a
    return {
      ok: true, duplicate: false,
      message: { ...message, delivery: { ...message.delivery, state: 'sent', messageId: userMessageId } },
      thread: { id: thread.id, a: thread.a, b: thread.b, lastSeq: thread.lastSeq, updatedAt: thread.updatedAt, peer },
    }
  }

  async function read(from, args = {}) {
    if (typeof from !== 'string' || !SESSION_ID.test(from)) throw chatError('CHAT_NOT_PRIMARY', 'reader must be a primary session')
    const roleIds = await roleSessionIds()
    if (roleIds.has(from)) throw chatError('CHAT_ROLE_SESSION_FORBIDDEN', 'role sessions created by roleSessions cannot use peer chat')
    const threadId = typeof args.threadId === 'string' ? args.threadId.trim() : ''
    if (!threadId) throw chatError('CHAT_THREAD_NOT_FOUND', 'threadId is required')
    const after = args.after === undefined ? 0 : args.after
    if (!Number.isSafeInteger(after) || after < 0) throw chatError('CHAT_READ_INVALID', 'after must be a non-negative safe integer')
    const limit = args.limit === undefined ? CHAT_LIMITS.READ_DEFAULT_LIMIT : args.limit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > CHAT_LIMITS.READ_MAX_LIMIT) throw chatError('CHAT_READ_INVALID', 'limit must be between 1 and 200')
    try {
      const thread = await chatStore.read(state => state.threads[threadId])
      if (thread && (roleIds.has(thread.a) || roleIds.has(thread.b))) {
        throw chatError('CHAT_ROLE_SESSION_FORBIDDEN', 'thread involves a role session')
      }
      return await chatStore.readThread({ threadId, sessionId: from, after, limit })
    } catch (error) {
      if (error instanceof ChatStoreError) throw chatError(error.code, error.message)
      if (error?.name === 'ChatError') throw error
      throw chatError('CHAT_STORE_WRITE_FAILED', error instanceof Error ? error.message : String(error))
    }
  }

  async function threads(from) {
    if (typeof from !== 'string' || !SESSION_ID.test(from)) throw chatError('CHAT_NOT_PRIMARY', 'reader must be a primary session')
    const roleIds = await roleSessionIds()
    if (roleIds.has(from)) throw chatError('CHAT_ROLE_SESSION_FORBIDDEN', 'role sessions created by roleSessions cannot use peer chat')
    return { ok: true, ...withoutRoleThreads(await chatStore.summaryFor(from), roleIds) }
  }

  async function threadDelete(from, args = {}) {
    if (typeof from !== 'string' || !SESSION_ID.test(from)) throw chatError('CHAT_NOT_PRIMARY', 'actor must be a primary session')
    const roleIds = await roleSessionIds()
    if (roleIds.has(from)) throw chatError('CHAT_ROLE_SESSION_FORBIDDEN', 'role sessions created by roleSessions cannot use peer chat')
    if (args.confirm !== true) throw chatError('CHAT_CONFIRM_REQUIRED', 'deleting a chat thread requires confirm: true')
    const threadId = typeof args.threadId === 'string' ? args.threadId.trim() : ''
    if (!threadId) throw chatError('CHAT_THREAD_NOT_FOUND', 'threadId is required')
    try {
      const thread = await chatStore.read(state => state.threads[threadId])
      if (thread && (roleIds.has(thread.a) || roleIds.has(thread.b))) {
        throw chatError('CHAT_ROLE_SESSION_FORBIDDEN', 'thread involves a role session')
      }
      const result = await chatStore.deleteThread({ threadId, sessionId: from, confirm: true })
      if (!result?.deleted) throw chatError('CHAT_THREAD_NOT_FOUND', 'thread does not exist')
      return { ok: true, deleted: true, threadId }
    } catch (error) {
      if (error instanceof ChatStoreError) throw chatError(error.code, error.message)
      throw error
    }
  }

  async function summaryFor(from) {
    const roleIds = await roleSessionIds()
    if (roleIds.has(from)) return { threads: [], unreadTotal: 0 }
    return withoutRoleThreads(await chatStore.summaryFor(from), roleIds)
  }

  return { store: chatStore, send, read, threads, threadDelete, verifyPrimarySession, summaryFor }
}
