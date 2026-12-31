import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ChatStore } from '../chat-store.js'
import { createChatService } from '../chat.js'

const ALICE = 'session-alice'
const BOB = 'session-bob'

async function setup(t, { archived, live = [ALICE, BOB], cwd = { [ALICE]: 'D:/repo', [BOB]: 'D:/repo' }, agentsImpl, roleSessions = { list: async () => [] } } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-chat-'))
  t.after(async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try { await rm(root, { recursive: true, force: true }); break }
      catch (error) {
        if (error?.code !== 'ENOTEMPTY' || attempt === 7) throw error
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
  })
  const file = path.join(root, 'chats.json')
  const store = new ChatStore({ filePath: file, ownerId: 'owner-a' })
  await store.init()
  const archiveState = { ids: archived ?? [], available: archived !== null }
  const followups = []
  const liveAgents = new Map()
  for (const id of live) {
    liveAgents.set(id, {
      id, status: 'idle',
      followup(message) { followups.push({ id, message }); return Promise.resolve() },
    })
  }
  const registered = []
  const service = createChatService({
    store,
    registerChatMessage: (messageId, info) => registered.push({ messageId, ...info }),
    roleSessions,
    getService: key => {
      if (key === 'agents') return agentsImpl ?? { get: id => liveAgents.get(id) }
      if (key === 'workspaceRegistry') return archiveState.available ? { archivedSessionIds: archiveState.ids } : undefined
      if (key === 'sessionQuery') return {
        async readSession(id) {
          const base = cwd[id]
          if (base === undefined) return undefined
          return { session: { id, cwd: base } }
        },
      }
      return undefined
    },
  })
  return { store, service, followups, archiveState, registered, file }
}

const sendArgs = (to, text, extra = {}) => ({ to, text, ...extra })

test('chat B2 send wraps message text, delivers to live agent, records sent', async t => {
  const { service, followups, registered } = await setup(t)
  const result = await service.send(ALICE, sendArgs(BOB, 'hello peer'))
  assert.equal(result.ok, true)
  assert.equal(result.duplicate, false)
  assert.equal(followups.length, 1)
  assert.equal(followups[0].id, BOB)
  const text = followups[0].message.content[0].text
  assert.match(text, /^\[同砚·对等对话消息 \| 非协作任务消息\]/)
  assert.match(text, /不调用 collab_finish \/ collab_progress/)
  assert.match(text, /peer_chat_send/)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].sessionId, BOB)
  const state = await service.store.read(state => state)
  const message = Object.values(state.messages)[0]
  assert.equal(message.delivery.state, 'sent')
  assert.equal(message.delivery.messageId, followups[0].message.id)
  assert.equal(message.threadId, result.thread.id)
  assert.equal(message.hop, 0)
})

test('chat B2 non-live target is rejected without persisting or resuming', async t => {
  const { service, followups, store } = await setup(t, { live: [ALICE] })
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'hi')), error => error?.code === 'CHAT_TARGET_NOT_LIVE')
  assert.equal(followups.length, 0)
  const state = await store.read(state => state)
  assert.equal(Object.keys(state.messages).length, 0)
  assert.equal(Object.keys(state.threads).length, 0)
})

test('chat B2 archived target and unavailable archive state are rejected before persisting', async t => {
  const archivedCase = await setup(t, { archived: [BOB] })
  await assert.rejects(() => archivedCase.service.send(ALICE, sendArgs(BOB, 'hi')), error => error?.code === 'CHAT_TARGET_ARCHIVED')
  assert.equal(archivedCase.followups.length, 0)
  const unavailable = await setup(t, { archived: null })
  await assert.rejects(() => unavailable.service.send(ALICE, sendArgs(BOB, 'hi')), error => error?.code === 'CHAT_ARCHIVE_STATE_UNAVAILABLE')
  assert.equal(unavailable.followups.length, 0)
})

test('chat B2 archiving between checks fails the persisted message without followup', async t => {
  const { service, followups, archiveState, store } = await setup(t)
  const originalGet = service.store
  // The registry object is read twice: before live check and before followup.
  let reads = 0
  Object.defineProperty(archiveState, 'ids', {
    get() { reads += 1; return reads >= 2 ? [BOB] : [] },
    set() {},
  })
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'hi')), error => error?.code === 'CHAT_TARGET_ARCHIVED')
  assert.equal(followups.length, 0)
  const state = await store.read(state => state)
  const message = Object.values(state.messages)[0]
  assert.equal(message.delivery.state, 'failed')
})

test('chat validation rejects self, non-primary, workspace mismatch and invalid text', async t => {
  const { service } = await setup(t)
  await assert.rejects(() => service.send(ALICE, sendArgs(ALICE, 'hi')), error => error?.code === 'CHAT_TARGET_SELF')
  await assert.rejects(() => service.send(ALICE, sendArgs('not-a-session', 'hi')), error => error?.code === 'CHAT_TARGET_INVALID')
  await assert.rejects(() => service.send(ALICE, sendArgs('session-ghost', 'hi')), error => error?.code === 'CHAT_TARGET_NOT_FOUND')
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'x'.repeat(8001))), error => error?.code === 'CHAT_TEXT_TOO_LONG')
  const mismatch = await setup(t, { cwd: { [ALICE]: 'D:/repo', [BOB]: 'D:/other' } })
  await assert.rejects(() => mismatch.service.send(ALICE, sendArgs(BOB, 'hi')), error => error?.code === 'CHAT_WORKSPACE_MISMATCH')
})

test('chat idempotency: same requestId+payload duplicates, different payload conflicts, retry after archive duplicates', async t => {
  const { service, followups, archiveState } = await setup(t)
  const first = await service.send(ALICE, sendArgs(BOB, 'hello', { requestId: 'req-1' }))
  const duplicate = await service.send(ALICE, sendArgs(BOB, 'hello', { requestId: 'req-1' }))
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.message.id, first.message.id)
  assert.equal(duplicate.message.seq, first.message.seq)
  assert.equal(followups.length, 1)
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'different', { requestId: 'req-1' })),
    error => error?.code === 'CHAT_REQUEST_CONFLICT')
  archiveState.ids = [BOB]
  const afterArchive = await service.send(ALICE, sendArgs(BOB, 'hello', { requestId: 'req-1' }))
  assert.equal(afterArchive.duplicate, true)
  assert.equal(afterArchive.message.id, first.message.id)
  assert.equal(followups.length, 1)
})

test('chat thread selection: default thread reuse, newThread, thread conflict and replyTo/hop rules', async t => {
  const { service, store } = await setup(t)
  const first = await service.send(ALICE, sendArgs(BOB, 'one'))
  const second = await service.send(ALICE, sendArgs(BOB, 'two'))
  assert.equal(second.thread.id, first.thread.id, 'default thread is reused')
  const fresh = await service.send(ALICE, sendArgs(BOB, 'fresh', { newThread: true }))
  assert.notEqual(fresh.thread.id, first.thread.id)
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'bad', { newThread: true, threadId: first.thread.id })),
    error => error?.code === 'CHAT_THREAD_CONFLICT')
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'bad', { threadId: 'thread-unknown-pair' })),
    error => error?.code === 'CHAT_THREAD_NOT_FOUND')
  const afterUnknown = await store.read(state => state)
  assert.equal(Object.hasOwn(afterUnknown.threads, 'thread-unknown-pair'), false, 'unknown explicit threadId must not create a thread')
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'bad', { threadId: '   ' })),
    error => error?.code === 'CHAT_THREAD_INVALID')
  // replyTo must exist in the same thread.
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'reply', { threadId: fresh.thread.id, replyTo: 'missing' })),
    error => error?.code === 'CHAT_REPLY_NOT_FOUND')
  // Hop limit: build a chain of 8 replies alternating directions, then the 9th reply is rejected.
  let last = fresh.message
  let sender = BOB
  let receiver = ALICE
  for (let hop = 1; hop <= 8; hop += 1) {
    const next = await service.send(sender, sendArgs(receiver, `hop-${hop}`, { threadId: fresh.thread.id, replyTo: last.id }))
    assert.equal(next.message.hop, hop)
    last = next.message
    ;[sender, receiver] = [receiver, sender]
  }
  await assert.rejects(() => service.send(sender, sendArgs(receiver, 'hop-9', { threadId: fresh.thread.id, replyTo: last.id })),
    error => error?.code === 'CHAT_HOP_LIMIT')
  const state = await store.read(state => state)
  assert.ok(state.threads[fresh.thread.id])
})

test('chat unreplied and rate limits count every persisted delivery state', async t => {
  const { service, store } = await setup(t)
  await service.send(ALICE, sendArgs(BOB, '1'))
  await service.send(ALICE, sendArgs(BOB, '2'))
  await service.send(ALICE, sendArgs(BOB, '3'))
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, '4')), error => error?.code === 'CHAT_UNREPLIED_LIMIT')
  // Reply clears the streak for the other side.
  await service.send(BOB, sendArgs(ALICE, 'reply'))
  await service.send(ALICE, sendArgs(BOB, '5'))
  const state = await store.read(state => state)
  assert.equal(Object.keys(state.messages).length, 5)
  assert.equal(Object.values(state.messages).every(message => message.delivery.state === 'sent'), true)
})

test('chat read pagination, readBy update only by read, threads summary unread', async t => {
  const { service } = await setup(t)
  const first = await service.send(ALICE, sendArgs(BOB, 'm1'))
  await service.send(BOB, sendArgs(ALICE, 'm2', { threadId: first.thread.id }))
  await service.send(BOB, sendArgs(ALICE, 'm3', { threadId: first.thread.id }))
  const summaryBefore = await service.threads(ALICE)
  assert.equal(summaryBefore.unreadTotal, 3)
  await assert.rejects(() => service.read(ALICE, { threadId: first.thread.id, after: -1 }), error => error?.code === 'CHAT_READ_INVALID')
  await assert.rejects(() => service.read(ALICE, { threadId: first.thread.id, limit: 201 }), error => error?.code === 'CHAT_READ_INVALID')
  const page = await service.read(ALICE, { threadId: first.thread.id, after: 0, limit: 2 })
  assert.deepEqual(page.messages.map(message => message.seq), [1, 2])
  assert.equal(page.readThrough, 2)
  assert.equal(page.hasMore, true)
  assert.equal(page.unread, 1)
  const summaryAfter = await service.threads(ALICE)
  assert.equal(summaryAfter.unreadTotal, 1)
  const rest = await service.read(ALICE, { threadId: first.thread.id, after: 2 })
  assert.deepEqual(rest.messages.map(message => message.seq), [3])
  assert.equal(rest.unread, 0)
})

test('chat thread delete requires confirm, forbids non-participants and removes thread/messages', async t => {
  const { service, store } = await setup(t)
  const first = await service.send(ALICE, sendArgs(BOB, 'hello'))
  await assert.rejects(() => service.threadDelete(ALICE, { threadId: first.thread.id }), error => error?.code === 'CHAT_CONFIRM_REQUIRED')
  await assert.rejects(() => service.threadDelete('session-carol', { threadId: first.thread.id, confirm: true }), error => error?.code === 'CHAT_THREAD_FORBIDDEN')
  const deleted = await service.threadDelete(ALICE, { threadId: first.thread.id, confirm: true })
  assert.equal(deleted.deleted, true)
  const state = await store.read(state => state)
  assert.equal(state.threads[first.thread.id], undefined)
  assert.equal(Object.keys(state.messages).length, 0)
  await assert.rejects(() => service.threadDelete(ALICE, { threadId: first.thread.id, confirm: true }), error => error?.code === 'CHAT_THREAD_NOT_FOUND')
})

const ROLE = 'session-role-worker'
const ROLE_RETIRED = 'session-role-retired'
const roleForbidden = error => error?.code === 'CHAT_ROLE_SESSION_FORBIDDEN'

test('chat rejects role session as target without persisting, followup or agent acquire', async t => {
  // ROLE is not live and not archived: the role check must win before live/archive state.
  const roleSessions = { list: async () => [{ roleId: 'jingwei-worker', sessionId: ROLE, retiredSessions: [{ sessionId: ROLE_RETIRED }] }] }
  const { service, followups, registered, store, file } = await setup(t, { live: [ALICE, BOB], roleSessions })
  await assert.rejects(() => service.send(ALICE, sendArgs(ROLE, 'to role')), roleForbidden)
  await assert.rejects(() => service.send(ALICE, sendArgs(ROLE, 'to role', { requestId: 'req-role' })), roleForbidden)
  await assert.rejects(() => service.send(ALICE, sendArgs(ROLE_RETIRED, 'to retired role')), roleForbidden)
  await assert.rejects(() => service.send(ALICE, sendArgs(ROLE, 'to role', { newThread: true })), roleForbidden)
  assert.equal(followups.length, 0)
  assert.equal(registered.length, 0)
  const exists = await stat(file).then(() => true, () => false)
  assert.equal(exists, false, 'chats.json must not be written when a role target is rejected')
  const state = await store.read(state => state)
  assert.equal(Object.keys(state.messages).length, 0)
  assert.equal(Object.keys(state.threads).length, 0)
})

test('chat rejects role session as sender, reader and thread actor', async t => {
  const roleSessions = { list: async () => [{ roleId: 'jingwei-worker', sessionId: ROLE }] }
  const { service, followups, registered, store } = await setup(t, { live: [ALICE, BOB, ROLE], roleSessions })
  await assert.rejects(() => service.send(ROLE, sendArgs(ALICE, 'from role')), roleForbidden)
  await assert.rejects(() => service.send(ROLE, sendArgs(BOB, 'from role', { requestId: 'req-from-role' })), roleForbidden)
  await assert.rejects(() => service.read(ROLE, { threadId: 'thread-any' }), roleForbidden)
  await assert.rejects(() => service.threads(ROLE), roleForbidden)
  await assert.rejects(() => service.threadDelete(ROLE, { threadId: 'thread-any', confirm: true }), roleForbidden)
  await assert.rejects(() => service.verifyPrimarySession(ROLE), roleForbidden)
  assert.equal(followups.length, 0)
  assert.equal(registered.length, 0)
  const state = await store.read(state => state)
  assert.equal(Object.keys(state.messages).length, 0)
  assert.equal(Object.keys(state.threads).length, 0)
})

test('chat hides and refuses threads that involve a role session while normal peer chat keeps working', async t => {
  const roleState = { records: [] }
  const roleSessions = { list: async () => roleState.records }
  const { service, followups, store, file } = await setup(t, {
    live: [ALICE, BOB, ROLE], roleSessions,
    cwd: { [ALICE]: 'D:/repo', [BOB]: 'D:/repo', [ROLE]: 'D:/repo' },
  })
  // Threads persisted before the role record existed (the 1.8.0 leak) stay in the store.
  const legacy = await service.send(ALICE, sendArgs(ROLE, 'legacy to role'))
  await service.send(ROLE, sendArgs(ALICE, 'legacy from role', { threadId: legacy.thread.id }))
  const normal = await service.send(ALICE, sendArgs(BOB, 'normal peer'))
  roleState.records = [{ roleId: 'jingwei-worker', sessionId: ROLE }]
  const fileBefore = await readFile(file, 'utf8')
  await assert.rejects(() => service.read(ALICE, { threadId: legacy.thread.id }), roleForbidden)
  await assert.rejects(() => service.send(ALICE, sendArgs(ROLE, 'again', { threadId: legacy.thread.id })), roleForbidden)
  await assert.rejects(() => service.send(ROLE, sendArgs(ALICE, 'again')), roleForbidden)
  await assert.rejects(() => service.threadDelete(ALICE, { threadId: legacy.thread.id, confirm: true }), roleForbidden)
  assert.equal(await readFile(file, 'utf8'), fileBefore, 'rejected role reads/sends/deletes must not touch chats.json')
  const list = await service.threads(ALICE)
  assert.deepEqual(list.threads.map(thread => thread.id), [normal.thread.id])
  assert.equal(list.unreadTotal, 1)
  const summary = await service.summaryFor(ALICE)
  assert.deepEqual(summary.threads.map(thread => thread.id), [normal.thread.id])
  assert.equal(summary.unreadTotal, 1)
  assert.deepEqual(await service.summaryFor(ROLE), { threads: [], unreadTotal: 0 })
  const state = await store.read(state => state)
  assert.equal(state.threads[legacy.thread.id].readBy[ALICE], undefined, 'refused read must not advance readBy')
  assert.equal(state.threads[legacy.thread.id].lastSeq, 2)
  // Normal primary-session chat is unaffected.
  const ok = await service.send(ALICE, sendArgs(BOB, 'still works'))
  assert.equal(ok.ok, true)
  const page = await service.read(ALICE, { threadId: normal.thread.id })
  assert.deepEqual(page.messages.map(message => message.seq), [1, 2])
  assert.equal(followups.length, 4, 'only the legacy sends and the normal sends reached followup')
})

test('chat fails closed when role session state is unavailable', async t => {
  const roleSessions = { list: async () => { throw new Error('role state broken') } }
  const { service, followups } = await setup(t, { roleSessions })
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'hi')), error => error?.code === 'CHAT_ROLE_STATE_UNAVAILABLE')
  await assert.rejects(() => service.read(ALICE, { threadId: 'thread-any' }), error => error?.code === 'CHAT_ROLE_STATE_UNAVAILABLE')
  await assert.rejects(() => service.threads(ALICE), error => error?.code === 'CHAT_ROLE_STATE_UNAVAILABLE')
  await assert.rejects(() => service.summaryFor(ALICE), error => error?.code === 'CHAT_ROLE_STATE_UNAVAILABLE')
  assert.equal(followups.length, 0)
})

test('chat fails closed when roleSessions.list is missing', async t => {
  const { service, followups } = await setup(t, { roleSessions: {} })
  await assert.rejects(() => service.send(ALICE, sendArgs(BOB, 'hi')), error => error?.code === 'CHAT_ROLE_STATE_UNAVAILABLE')
  await assert.rejects(() => service.read(ALICE, { threadId: 'thread-any' }), error => error?.code === 'CHAT_ROLE_STATE_UNAVAILABLE')
  await assert.rejects(() => service.threads(ALICE), error => error?.code === 'CHAT_ROLE_STATE_UNAVAILABLE')
  await assert.rejects(() => service.summaryFor(ALICE), error => error?.code === 'CHAT_ROLE_STATE_UNAVAILABLE')
  assert.equal(followups.length, 0)
})
