import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

let mod = null
try {
  mod = await import('../chat-store.js')
} catch {
  // Red phase: chat-store.js is implemented in stage 2.
}
const { ChatStore, ChatStoreError, validateChatState, resolveChatFile, CHAT_LIMITS } = mod || {}

const MODULE_URL = new URL('../chat-store.js', import.meta.url).href
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function tempRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-chat-store-'))
  t.after(async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try { await rm(root, { recursive: true, force: true }); break }
      catch (error) {
        if (error?.code !== 'ENOTEMPTY' || attempt === 7) throw error
        await sleep(20)
      }
    }
  })
  return root
}

function runChild(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk.toString() })
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }))
  })
}

function blankState() {
  return { version: 1, threads: {}, messages: {} }
}

function sampleThread(a = 'session-alice', b = 'session-bob', id = 'thread-1') {
  return { id, a, b, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastSeq: 0, readBy: {} }
}

function sampleMessage(overrides = {}) {
  return {
    id: 'msg-1', threadId: 'thread-1', seq: 1,
    from: 'session-alice', to: 'session-bob', text: 'hello', hop: 0,
    delivery: { state: 'sent', at: '2026-01-01T00:00:00.000Z' },
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

test('B7 schema validation rejects corrupted or invalid chats.json without overwriting it', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  await writeFile(file, '{broken json')
  const store = new ChatStore({ filePath: file, ownerId: 'owner-a', lockTimeoutMs: 200 })
  await assert.rejects(() => store.init(), /invalid|JSON|format/i)
  assert.equal(await readFile(file, 'utf8'), '{broken json', 'corrupted file must not be overwritten')
  await writeFile(file, JSON.stringify({ version: 2, threads: {}, messages: {} }))
  await assert.rejects(() => store.init(), /unsupported|invalid/i)
  assert.throws(() => validateChatState({ version: 1, threads: [], messages: {} }), TypeError)
  assert.throws(() => validateChatState({
    version: 1, threads: { 'thread-1': { ...sampleThread(), lastSeq: 1 } },
    messages: { 'msg-1': sampleMessage({ requestId: 'req-1' }) },
  }), /fingerprint/i, 'requestId requires a 64-hex requestFingerprint')
})

test('B7 resolveChatFile places chats.json next to tasks.json', async t => {
  assert.ok(resolveChatFile, 'resolveChatFile must be exported')
  const root = await tempRoot(t)
  const tasks = path.join(root, 'tasks.json')
  assert.equal(resolveChatFile({ stateFile: tasks }), path.join(root, 'chats.json'))
})

test('B3 two processes contend for the directory lock and only one wins', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  const script = `
    const { ChatStore } = await import(process.argv[1]);
    const store = new ChatStore({ filePath: process.argv[2], ownerId: process.argv[3], lockStaleMs: 3000, lockTimeoutMs: 400 });
    try {
      await store.acquire();
      console.log('ACQUIRED');
      await new Promise(r => setTimeout(r, 600));
      await store.release();
      console.log('RELEASED');
    } catch (error) { console.log('FAILED:' + (error.code || error.message)); }
  `
  const [first, second] = await Promise.all([
    runChild(script, [MODULE_URL, file, 'proc-a']),
    runChild(script, [MODULE_URL, file, 'proc-b']),
  ])
  assert.equal(first.code, 0, first.stderr)
  assert.equal(second.code, 0, second.stderr)
  const acquired = [first.stdout, second.stdout].filter(text => text.startsWith('ACQUIRED'))
  const failed = [first.stdout, second.stdout].filter(text => text.startsWith('FAILED:'))
  assert.equal(acquired.length, 1, 'exactly one process acquires the lock')
  assert.equal(failed.length, 1, 'the other process fails with CHAT_LOCK_TIMEOUT')
  assert.match(failed[0], /CHAT_LOCK_TIMEOUT/)
})

test('B3 two processes each mutate 20 times without losing updates', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  await writeFile(file, JSON.stringify(blankState()))
  const script = `
    const { ChatStore } = await import(process.argv[1]);
    const store = new ChatStore({ filePath: process.argv[2], ownerId: process.argv[3], lockStaleMs: 5000, lockTimeoutMs: 5000 });
    for (let i = 0; i < 20; i += 1) {
      const id = 'm-' + process.argv[3] + '-' + i;
      await store.mutate(state => {
        const now = new Date().toISOString();
        let thread = state.threads['thread-1'];
        if (!thread) thread = state.threads['thread-1'] = {
          id: 'thread-1', a: 'session-alice', b: 'session-bob',
          createdAt: now, updatedAt: now, lastSeq: 0, readBy: {},
        };
        const seq = thread.lastSeq + 1;
        state.messages[id] = {
          id, threadId: 'thread-1', seq,
          from: 'session-alice', to: 'session-bob', text: 'hello', hop: 0,
          delivery: { state: 'sent' }, createdAt: now,
        };
        thread.lastSeq = seq;
        thread.updatedAt = now;
        return { changed: true };
      });
    }
    console.log('DONE');
  `
  const [a, b] = await Promise.all([
    runChild(script, [MODULE_URL, file, 'alpha']),
    runChild(script, [MODULE_URL, file, 'beta']),
  ])
  assert.equal(a.code, 0, a.stderr)
  assert.equal(b.code, 0, b.stderr)
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(Object.keys(saved.messages).length, 40, 'no lost mutations')
})

test('B3 stale takeover succeeds after heartbeat stops and old owner write is fenced', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  await writeFile(file, JSON.stringify(blankState()))
  // a keeps a long heartbeat interval so the test can age the owner file without a concurrent renewal.
  const a = new ChatStore({ filePath: file, ownerId: 'owner-a', lockStaleMs: 60_000, lockTimeoutMs: 100, leaseTtlMs: 5000 })
  await a.init()
  await a.acquire()
  const ownerPath = path.join(`${file}.lock`, 'owner.json')
  const owner = JSON.parse(await readFile(ownerPath, 'utf8'))
  owner.heartbeatAt = new Date(Date.now() - 1000).toISOString()
  await writeFile(ownerPath, JSON.stringify(owner))
  const b = new ChatStore({ filePath: file, ownerId: 'owner-b', lockStaleMs: 150, lockTimeoutMs: 400, leaseTtlMs: 5000 })
  await b.init()
  await b.acquire()
  await assert.rejects(() => a.assertHeld(), error => error?.code === 'CHAT_LOCK_LOST')
  await assert.rejects(() => a.mutate(state => {
    state.messages.stale = sampleMessage({ id: 'stale' })
    return { changed: true }
  }), error => error?.code === 'CHAT_LOCK_LOST')
  await b.release()
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.messages.stale, undefined, 'fenced old owner cannot write')
  await a.release()
})

test('B3 crashed child holding the lock is taken over after stale timeout', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  await writeFile(file, JSON.stringify(blankState()))
  const script = `
    const { ChatStore } = await import(process.argv[1]);
    const store = new ChatStore({ filePath: process.argv[2], ownerId: 'crashed', lockStaleMs: 5000, lockTimeoutMs: 500 });
    await store.acquire();
    process.exit(0);
  `
  const crashed = await runChild(script, [MODULE_URL, file])
  assert.equal(crashed.code, 0, crashed.stderr)
  assert.ok(await stat(`${file}.lock`))
  const b = new ChatStore({ filePath: file, ownerId: 'owner-b', lockStaleMs: 150, lockTimeoutMs: 600 })
  await b.init()
  await b.acquire()
  await b.release()
})

test('B4 idempotency fingerprint conflict and duplicate do not double-append', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  const a = new ChatStore({ filePath: file, ownerId: 'owner-a' })
  await a.init()
  const first = await a.appendOutgoing({
    from: 'session-alice', to: 'session-bob', text: 'hello ', threadId: 'thread-1',
    requestId: 'req-1', fingerprint: 'a'.repeat(64),
  })
  assert.equal(first.duplicate, false)
  const same = await a.appendOutgoing({
    from: 'session-alice', to: 'session-bob', text: 'hello', threadId: 'thread-1',
    requestId: 'req-1', fingerprint: 'a'.repeat(64),
  })
  assert.equal(same.duplicate, true)
  assert.equal(same.message.id, first.message.id)
  assert.equal(same.message.seq, first.message.seq)
  await assert.rejects(() => a.appendOutgoing({
    from: 'session-alice', to: 'session-bob', text: 'different', threadId: 'thread-1',
    requestId: 'req-1', fingerprint: 'b'.repeat(64),
  }), error => error?.code === 'CHAT_REQUEST_CONFLICT')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(Object.keys(saved.messages).length, 1)
})

test('B4 multi-instance init migrates only expired other-owner sending; stale markDelivery rejected', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  const a = new ChatStore({ filePath: file, ownerId: 'owner-a', leaseTtlMs: 100 })
  await a.init()
  const appended = await a.appendOutgoing({
    from: 'session-alice', to: 'session-bob', text: 'hello', threadId: 'thread-1',
    requestId: 'req-1', fingerprint: 'a'.repeat(64),
  })
  const b = new ChatStore({ filePath: file, ownerId: 'owner-b', leaseTtlMs: 100 })
  await b.init()
  const withinLease = await b.read(state => state.messages[appended.message.id].delivery.state)
  assert.equal(withinLease, 'sending', 'lease not expired must stay sending')
  await sleep(160)
  await b.init()
  const migrated = await b.read(state => state.messages[appended.message.id].delivery)
  assert.equal(migrated.state, 'unknown')
  assert.equal(migrated.error, 'restart-interrupted')
  await assert.rejects(() => a.markDelivery(appended.message.id, { state: 'sent' }), error => error?.code === 'CHAT_DELIVERY_STALE')
})

test('B8 deleting a thread with sending messages is busy, and markDelivery fails after deletion', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  const store = new ChatStore({ filePath: file, ownerId: 'owner-a' })
  await store.init()
  const appended = await store.appendOutgoing({
    from: 'session-alice', to: 'session-bob', text: 'hello', threadId: 'thread-1',
    requestId: 'req-1', fingerprint: 'a'.repeat(64),
  })
  await assert.rejects(() => store.deleteThread({ threadId: 'thread-1', sessionId: 'session-alice', confirm: true }),
    error => error?.code === 'CHAT_THREAD_BUSY')
  await store.markDelivery(appended.message.id, { state: 'sent' })
  await store.deleteThread({ threadId: 'thread-1', sessionId: 'session-alice', confirm: true })
  await assert.rejects(() => store.markDelivery(appended.message.id, { state: 'sent' }),
    error => error?.code === 'CHAT_THREAD_NOT_FOUND')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.threads['thread-1'], undefined)
  assert.equal(Object.keys(saved.messages).length, 0)
})

test('B7 read pagination and readBy only updated by readThread', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  const store = new ChatStore({ filePath: file, ownerId: 'owner-a' })
  await store.init()
  await store.mutate(state => {
    state.threads['thread-1'] = sampleThread()
    for (let seq = 1; seq <= 5; seq += 1) {
      const id = `msg-${seq}`
      state.messages[id] = sampleMessage({ id, seq, text: `text-${seq}` })
    }
    state.threads['thread-1'].lastSeq = 5
    return { changed: true }
  })
  const summary = await store.summaryFor('session-bob')
  assert.equal(summary.unreadTotal, 5)
  assert.equal(await store.read(state => state.threads['thread-1'].readBy['session-bob']), undefined)
  const page = await store.readThread({ threadId: 'thread-1', sessionId: 'session-bob', after: 0, limit: 2 })
  assert.deepEqual(page.messages.map(m => m.seq), [1, 2])
  assert.equal(page.readThrough, 2)
  assert.equal(page.hasMore, true)
  assert.equal(page.unread, 3)
  assert.equal(await store.read(state => state.threads['thread-1'].readBy['session-bob']), 2)
})

test('B7 constants match approved limits', () => {
  assert.ok(CHAT_LIMITS, 'CHAT_LIMITS must be exported')
  assert.equal(CHAT_LIMITS.MAX_TEXT, 8000)
  assert.equal(CHAT_LIMITS.MAX_HOP, 8)
  assert.equal(CHAT_LIMITS.MAX_UNREPLIED, 3)
  assert.equal(CHAT_LIMITS.RATE_GLOBAL, 30)
  assert.equal(CHAT_LIMITS.RATE_THREAD, 10)
  assert.equal(CHAT_LIMITS.MAX_THREADS, 100)
  assert.equal(CHAT_LIMITS.MAX_MESSAGES_PER_THREAD, 500)
  assert.equal(CHAT_LIMITS.MAX_TOTAL, 20000)
})

test('B3 same-process contender never steals a fresh lock', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  const a = new ChatStore({ filePath: file, ownerId: 'owner-a', lockStaleMs: 150, lockTimeoutMs: 100 })
  const b = new ChatStore({ filePath: file, ownerId: 'owner-b', lockStaleMs: 150, lockTimeoutMs: 120 })
  await a.acquire()
  await assert.rejects(() => b.acquire(), error => error?.code === 'CHAT_LOCK_TIMEOUT')
  await a.assertHeld()
  assert.equal(await a.read(state => state.version), 1)
  await a.release()
  await b.acquire()
  await b.release()
})

test('B3 heartbeat keeps ownership beyond lockStaleMs', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  const a = new ChatStore({ filePath: file, ownerId: 'owner-a', lockStaleMs: 150, lockTimeoutMs: 100 })
  await a.acquire()
  await sleep(450)
  await a.assertHeld()
  await a.mutate(state => {
    state.threads['thread-1'] = sampleThread()
    return { changed: true }
  })
  const b = new ChatStore({ filePath: file, ownerId: 'owner-b', lockStaleMs: 150, lockTimeoutMs: 100 })
  await assert.rejects(() => b.acquire(), error => error?.code === 'CHAT_LOCK_TIMEOUT')
  await a.assertHeld()
  await a.release()
})

test('B3 owner file is replaced atomically and unreadable owner counts as lost', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  const a = new ChatStore({ filePath: file, ownerId: 'owner-a', lockStaleMs: 150, lockTimeoutMs: 100 })
  await a.acquire()
  const lockDir = `${file}.lock`
  const ownerPath = path.join(lockDir, 'owner.json')
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await sleep(30)
    const owner = JSON.parse(await readFile(ownerPath, 'utf8'))
    assert.equal(typeof owner.token, 'string')
    await a.assertHeld()
  }
  await writeFile(ownerPath, '{broken')
  await assert.rejects(() => a.assertHeld(), error => error?.code === 'CHAT_LOCK_LOST')
})

test('B3 stale takeover happens only after the last heartbeat expires', async t => {
  assert.ok(ChatStore, 'chat-store module must load')
  const root = await tempRoot(t)
  const file = path.join(root, 'chats.json')
  const lockDir = `${file}.lock`
  await mkdir(lockDir)
  const ownerPath = path.join(lockDir, 'owner.json')
  const writeOwner = at => writeFile(ownerPath, JSON.stringify({
    token: 'dead-owner', pid: 999999, hostname: 'other-host', acquiredAt: at, heartbeatAt: at,
  }))
  await writeOwner(new Date().toISOString())
  const b = new ChatStore({ filePath: file, ownerId: 'owner-b', lockStaleMs: 200, lockTimeoutMs: 100 })
  await assert.rejects(() => b.acquire(), error => error?.code === 'CHAT_LOCK_TIMEOUT')
  assert.ok(await stat(lockDir), 'fresh owner keeps its lock')
  await writeOwner(new Date(Date.now() - 1000).toISOString())
  await b.acquire()
  await b.release()
  await assert.rejects(() => stat(lockDir), error => error?.code === 'ENOENT')
})

test('B7 schema rejects cross-reference violations', () => {
  assert.ok(validateChatState, 'validateChatState must be exported')
  const base = () => ({
    version: 1,
    threads: { 'thread-1': { ...sampleThread(), lastSeq: 2 } },
    messages: {
      'msg-1': sampleMessage({ id: 'msg-1', seq: 1 }),
      'msg-2': sampleMessage({ id: 'msg-2', seq: 2, from: 'session-bob', to: 'session-alice' }),
    },
  })
  assert.doesNotThrow(() => validateChatState(base()))
  const dupSeq = base()
  dupSeq.messages['msg-2'].seq = 1
  assert.throws(() => validateChatState(dupSeq), /sequence|seq/i, 'duplicate seq')
  const badFrom = base()
  badFrom.messages['msg-1'].from = 'session-carol'
  assert.throws(() => validateChatState(badFrom), /participants/i, 'from outside thread')
  const selfSend = base()
  selfSend.messages['msg-1'].to = 'session-alice'
  assert.throws(() => validateChatState(selfSend), /participants/i, 'from must differ from to')
  const crossReply = base()
  crossReply.threads['thread-2'] = { ...sampleThread('session-alice', 'session-carol', 'thread-2'), lastSeq: 1 }
  crossReply.messages['msg-3'] = sampleMessage({ id: 'msg-3', threadId: 'thread-2', to: 'session-carol', seq: 1 })
  crossReply.messages['msg-2'].replyTo = 'msg-3'
  assert.throws(() => validateChatState(crossReply), /replyTo/i, 'replyTo must reference the same thread')
  const dupRequest = base()
  Object.assign(dupRequest.messages['msg-1'], { from: 'session-alice', to: 'session-bob', requestId: 'req-1', requestFingerprint: 'a'.repeat(64) })
  Object.assign(dupRequest.messages['msg-2'], { from: 'session-alice', to: 'session-bob', requestId: 'req-1', requestFingerprint: 'a'.repeat(64) })
  assert.throws(() => validateChatState(dupRequest), /duplicate|requestId/i, 'same from+requestId must be unique')
  const badReader = base()
  badReader.threads['thread-1'].readBy['session-carol'] = 1
  assert.throws(() => validateChatState(badReader), /readBy/i, 'readBy keys must be participants')
  const overRead = base()
  overRead.threads['thread-1'].readBy['session-alice'] = 3
  assert.throws(() => validateChatState(overRead), /readBy/i, 'readBy must not exceed lastSeq')
  const gap = base()
  gap.messages['msg-2'].seq = 3
  assert.throws(() => validateChatState(gap), /sequence|lastSeq/i, 'seq gap')
  const missing = base()
  delete missing.messages['msg-2']
  assert.throws(() => validateChatState(missing), /sequence|lastSeq/i, 'lastSeq must match message count')
  const badHop = base()
  badHop.messages['msg-1'].hop = CHAT_LIMITS.MAX_HOP + 1
  assert.throws(() => validateChatState(badHop), /invalid/i, 'hop limit stays enforced')
})
