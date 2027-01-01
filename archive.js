import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const MAX_TIMER_DELAY = 2_147_483_647
const SOURCE_KINDS = new Set([
  'user', 'model', 'tool', 'system-prompt', 'model-selection', 'tool-registry', 'action-cards',
  'agent-instructions', 'runtime-context', 'skill-catalog', 'plugin:dsh-todo-board', 'time-feeling',
  'team-message', 'working-directory', 'user-approval', 'agent-message',
  'subagent-settled', 'retry', 'skill-invocation', 'ptc-mode', 'compact-checkpoint',
  'cordis-host-runner', 'user-question-reply', 'goal', 'plan-mode', 'schedule', 'session-reference', 'webhook',
])
const HUMAN_SOURCE_KINDS = new Set(['user', 'user-approval', 'user-question-reply', 'retry'])
const ARCHIVE_RETRY_REASONS = new Set([
  'target-not-idle', 'task-not-terminal', 'result-not-consumed', 'event-watermark-lag', 'archive-state-unknown',
  'source-ledger-unavailable',
])
const ARCHIVE_RETRY_BASE_MS = 5 * 60_000
const ARCHIVE_RETRY_MAX_DELAY_MS = 60 * 60_000
const targetLeases = new Map()

function requiredId(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty string`)
  return value
}

export function withTargetSessionLease(sessionId, operation) {
  requiredId(sessionId, 'sessionId')
  if (typeof operation !== 'function') throw new TypeError('operation must be a function')
  const previous = targetLeases.get(sessionId) || Promise.resolve()
  const current = previous.then(operation, operation)
  const settled = current.then(() => undefined, () => undefined)
  targetLeases.set(sessionId, settled)
  return current.finally(() => {
    if (targetLeases.get(sessionId) === settled) targetLeases.delete(sessionId)
  })
}

function result() {
  return { archived: [], skipped: [], scheduled: [], errors: [] }
}

function addSkip(output, sessionId, reason) {
  output.skipped.push({ sessionId, reason })
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function addError(output, sessionId, error) {
  const text = errorText(error)
  output.errors.push({ sessionId, error: text })
  return text
}

function hasValue(value) {
  return value !== undefined && value !== null && value !== ''
}

function validTime(value) {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function relationKey(task) {
  return JSON.stringify([task.requesterId, task.targetSessionId || task.id])
}

function taskMentions(task, sessionId) {
  if (!task || typeof task !== 'object') return false
  if (task.targetSessionId === sessionId || task.requesterId === sessionId) return true
  return Array.isArray(task.participants) && task.participants.some(row => row?.sessionId === sessionId)
}

function readTaskTerminalAt(task) {
  if (task.status === 'completed') return validTime(task.completedAt)
  if (task.status === 'cancelled') return validTime(task.cancelledAt)
  return undefined
}

function validateSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new TypeError('archive settings are unavailable')
  if (typeof settings.autoArchiveEnabled !== 'boolean') throw new TypeError('autoArchiveEnabled is invalid')
  for (const key of ['temporaryArchiveMinutes', 'reusedArchiveHours', 'historyRetentionDays', 'archiveConcurrency']) {
    if (!Number.isSafeInteger(settings[key]) || settings[key] < 0) throw new TypeError(`${key} must be a non-negative safe integer`)
  }
  if (!Array.isArray(settings.pinnedCollaborations) || settings.pinnedCollaborations.some(key => typeof key !== 'string')) {
    throw new TypeError('pinnedCollaborations must be an array of relation keys')
  }
  return settings
}

function projectionReason(snapshot, ledger) {
  const projection = snapshot?.projections
  if (projection?.kind !== 'sequenced') return 'projection-unknown'
  if (!Number.isSafeInteger(projection.asOfSeq) || projection.asOfSeq < -1) return 'projection-watermark-unknown'
  if (snapshot && Object.hasOwn(snapshot, 'cursor')
    && (!Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < -1)) return 'event-watermark-unknown'
  const metadata = projection.values?.sessionListMetadata
  if (!metadata || typeof metadata !== 'object' || !Object.hasOwn(metadata, 'lastPromptAt')) return 'last-prompt-unknown'
  if (!ledger?.ready || !ledger.confirmed || !ledger.streamOpen) return 'source-ledger-incomplete'
  if (ledger.unknown) return 'source-ledger-unknown'
  if (ledger.lastSeq < projection.asOfSeq) return 'event-watermark-lag'
  if (snapshot && Object.hasOwn(snapshot, 'cursor') && ledger.lastSeq < snapshot.cursor) return 'event-watermark-lag'
  return undefined
}

function taskReason(sessionId, tasks, settings) {
  if (!Array.isArray(tasks)) return { reason: 'task-history-unknown' }
  const related = tasks.filter(task => taskMentions(task, sessionId))
  if (related.length === 0) return { reason: 'no-collaboration-history' }
  for (const task of related) {
    if (!task || typeof task.id !== 'string' || !task.id || typeof task.requesterId !== 'string' || !task.requesterId) {
      return { reason: 'task-relation-unknown' }
    }
    if (task.requesterId === sessionId) return { reason: 'source-session' }
    if (task.targetSessionId !== sessionId) return { reason: 'relation-side-unknown' }
    if (task.participants !== undefined) {
      if (!Array.isArray(task.participants)) return { reason: 'task-participants-unknown' }
      const requesters = task.participants.filter(row => row?.role === 'requester' && row.sessionId === task.requesterId)
      const reviewers = task.participants.filter(row => row?.role === 'reviewer' && row.sessionId === sessionId)
      if (requesters.length !== 1 || reviewers.length !== 1 || task.participants.length !== 2) {
        return { reason: 'task-participants-unknown' }
      }
    }
    if (task.status === 'failed') return { reason: 'task-has-error' }
    if (task.status !== 'completed' && task.status !== 'cancelled') return { reason: 'task-not-terminal' }
    if (hasValue(task.deliveryError) || hasValue(task.failureStage) || hasValue(task.notificationError)) {
      return { reason: 'task-has-error' }
    }
    if (task.status === 'completed') {
      if (task.notificationStatus !== 'consumed' || validTime(task.notificationConsumedAt) === undefined) {
        return { reason: 'result-not-consumed' }
      }
    } else if (task.notificationStatus !== 'none') {
      return { reason: 'cancel-notification-uncertain' }
    }
    if (readTaskTerminalAt(task) === undefined) return { reason: 'terminal-time-unknown' }
    if (settings.pinnedCollaborations.includes(relationKey(task))) return { reason: 'pinned-relation' }
  }
  return { related }
}

function dueAtFor(related, settings) {
  let lastTerminalAt = -1
  for (const task of related) lastTerminalAt = Math.max(lastTerminalAt, readTaskTerminalAt(task))
  // Reused review conversations use the same short idle window; the legacy reusedArchiveHours field is ignored.
  return lastTerminalAt + settings.temporaryArchiveMinutes * 60_000
}

function merge(target, source) {
  for (const key of ['archived', 'skipped', 'scheduled', 'errors']) target[key].push(...source[key])
  return target
}

export function createReviewArchiver({
  adapter,
  store,
  getSettings,
  listCreatedReviewSessionIds,
  loadSessionHistory,
  ledgerFile,
  logger,
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  if (!adapter || typeof adapter.inspectSession !== 'function'
    || typeof adapter.observeEvent !== 'function'
    || typeof adapter.archiveSession !== 'function'
    || typeof adapter.unarchiveSession !== 'function') {
    throw new TypeError('archive adapter is incomplete')
  }
  if (!store || typeof store.list !== 'function' || typeof getSettings !== 'function'
    || typeof listCreatedReviewSessionIds !== 'function') {
    throw new TypeError('archive store/settings/provenance provider is incomplete')
  }

  const ledger = new Map()
  const timers = new Map()
  const eventTimers = new Map()
  const archiveWaiters = []
  let activeArchives = 0
  let started = false
  let stopped = false
  let startupReconcileTimer

  function logError(sessionId, error) {
    logger?.error?.(`session-collab auto-archive ${sessionId}: ${errorText(error)}`)
  }

  function clearTimer(map, sessionId) {
    const timer = map.get(sessionId)
    if (timer !== undefined) clearTimeoutFn(timer)
    map.delete(sessionId)
  }

  function scheduleTimer(map, sessionId, delay, callback) {
    clearTimer(map, sessionId)
    const timer = setTimeoutFn(callback, Math.min(MAX_TIMER_DELAY, Math.max(0, delay)))
    timer?.unref?.()
    map.set(sessionId, timer)
  }

  const retryAttempts = new Map()
  let lastConfirmedLedgerRecords = null

  function scheduleRetry(sessionId) {
    const previous = retryAttempts.get(sessionId) || 0
    const attempts = Math.min(previous + 1, 1_000_000)
    retryAttempts.set(sessionId, attempts)
    const delay = Math.min(ARCHIVE_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 5), ARCHIVE_RETRY_MAX_DELAY_MS)
    scheduleTimer(timers, sessionId, delay, () => {
      timers.delete(sessionId)
      if (!started || stopped) return
      // ledger 重建前先清理旧 unknown 记录，避免 reseedLedgerFromHistory 因 ledger.has 为真直接跳过。
      const record = ledger.get(sessionId)
      if (record && (record.unknown || record.discarded || !record.confirmed)) {
        record.abortController.abort()
        ledger.delete(sessionId)
      }
      void reconcile(sessionId).catch(error => logError(sessionId, error))
    })
  }

  function isRetryableReason(reason) {
    return ARCHIVE_RETRY_REASONS.has(reason)
  }

  let persistPending = false
  let persistChain = Promise.resolve()
  let loading = false
  let loadPromise

  function snapshotLedger() {
    // 一次性 observer 失败只影响本次运行时判定，不得抹掉此前已确认的持久化 provenance。
    const records = { ...(lastConfirmedLedgerRecords || {}) }
    for (const [sessionId, record] of ledger) {
      if (!record || !record.ready || !record.confirmed || record.unknown
        || !Number.isSafeInteger(record.lastSeq) || record.lastSeq < -1) continue
      records[sessionId] = { lastSeq: record.lastSeq }
    }
    if (Object.keys(records).length > 0) lastConfirmedLedgerRecords = { ...records }
    return { version: 1, records }
  }

  async function writeLedgerSnapshot() {
    if (!ledgerFile) return
    const file = path.resolve(ledgerFile)
    await mkdir(path.dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(snapshotLedger(), null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  function schedulePersist() {
    if (!ledgerFile || persistPending || loading) return
    persistPending = true
    persistChain = persistChain.then(async () => {
      persistPending = false
      await writeLedgerSnapshot()
    }).catch(error => {
      persistPending = false
      logError('ledger', error)
    })
  }

  async function flushPersist() {
    if (!ledgerFile || loading) return
    persistChain = persistChain.then(async () => {
      persistPending = false
      await writeLedgerSnapshot()
    }).catch(error => {
      persistPending = false
      logError('ledger', error)
    })
    await persistChain
  }

  async function loadPersistedLedger() {
    if (!ledgerFile) return
    let state
    try {
      state = JSON.parse(await readFile(path.resolve(ledgerFile), 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return
      logError('ledger', error)
      return
    }
    if (!state || state.version !== 1 || !state.records || typeof state.records !== 'object' || Array.isArray(state.records)) {
      logError('ledger', new Error('persisted source ledger has an invalid format'))
      return
    }
    const restoredRecords = {}
    for (const [sessionId, saved] of Object.entries(state.records)) {
      if (stopped || !started) return
      if (typeof sessionId !== 'string' || !sessionId || ledger.has(sessionId)) continue
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)
        || !Number.isSafeInteger(saved.lastSeq) || saved.lastSeq < -1) continue
      // 先登记磁盘上已确认过的 provenance；本次恢复失败（投影/水印暂时不匹配）也不该把它从磁盘抹掉。
      restoredRecords[sessionId] = { lastSeq: saved.lastSeq }
      const record = {
        ready: false, confirmed: true, streamOpen: false, unknown: false, user: false,
        lastSeq: saved.lastSeq, discarded: false, abortController: new AbortController(), pump: undefined,
      }
      let iterator
      try {
        const stream = await adapter.observeEvent({ address: { kind: 'session', sessionId } }, record.abortController.signal)
        if (stopped || !started) throw new Error('archiver stopped during ledger load')
        if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') throw new TypeError('observeEvent did not return an async iterable')
        iterator = stream[Symbol.asyncIterator]()
        const first = await iterator.next()
        if (stopped || !started) throw new Error('archiver stopped during ledger load')
        if (first.done || first.value?.type !== 'ready') throw new Error('observeEvent did not confirm listener readiness')
        const snapshot = await adapter.inspectSession(sessionId)
        if (stopped || !started) throw new Error('archiver stopped during ledger load')
        const projection = snapshot?.projections
        const metadata = projection?.values?.sessionListMetadata
        const restored = Number.isSafeInteger(snapshot?.cursor) && snapshot.cursor === saved.lastSeq
          && projection?.kind === 'sequenced' && projection.asOfSeq === saved.lastSeq
          && metadata && Object.hasOwn(metadata, 'lastPromptAt')
        if (!restored) {
          record.discarded = true
          record.abortController.abort()
          try { await iterator.return?.() } catch {}
          continue
        }
        ledger.set(sessionId, record)
        record.ready = true
        record.streamOpen = true
        record.pump = consumeEvents(sessionId, record, iterator)
        iterator = undefined
      } catch (error) {
        record.discarded = true
        record.abortController.abort()
        ledger.delete(sessionId)
        try { await iterator?.return?.() } catch {}
        if (!stopped) logError(sessionId, error)
      }
    }
    lastConfirmedLedgerRecords = restoredRecords
  }

  function wakeAfterEvent(sessionId, record) {
    if (!record.confirmed || stopped) return
    scheduleTimer(eventTimers, sessionId, 100, () => {
      eventTimers.delete(sessionId)
      if (started && !stopped) void reconcile(sessionId).catch(error => logError(sessionId, error))
    })
  }

  function markLedgerUnknown(sessionId, record, reason) {
    record.unknown = true
    record.unknownReason ||= reason
    record.streamOpen = false
  }

  function observeSessionEvent({ sessionId, seq, type, sourceKind, messageId } = {}) {
    if (typeof sessionId !== 'string') return false
    const record = ledger.get(sessionId)
    if (!record || !record.ready || record.discarded) return false
    if (!Number.isSafeInteger(seq) || seq !== record.lastSeq + 1) {
      markLedgerUnknown(sessionId, record, 'event sequence gap')
      wakeAfterEvent(sessionId, record)
      return false
    }
    record.lastSeq = seq
    if (typeof type !== 'string' || !type) {
      markLedgerUnknown(sessionId, record, 'event type metadata missing')
    } else if (type === 'user/message') {
      if (typeof sourceKind !== 'string' || !sourceKind) {
        markLedgerUnknown(sessionId, record, 'user message source metadata missing')
      } else if (HUMAN_SOURCE_KINDS.has(sourceKind)) {
        record.user = true
      }
      if (typeof messageId !== 'string' || !messageId) {
        markLedgerUnknown(sessionId, record, 'user message envelope incomplete')
      }
    } else if (type !== 'session/title' && HUMAN_SOURCE_KINDS.has(sourceKind)) {
      record.user = true
    }
    wakeAfterEvent(sessionId, record)
    schedulePersist()
    return !record.unknown
  }

  async function consumeEvents(sessionId, record, iterator) {
    try {
      while (!record.discarded) {
        const next = await iterator.next()
        if (next.done) {
          if (!record.abortController.signal.aborted) markLedgerUnknown(sessionId, record, 'event stream ended')
          return
        }
        const frame = next.value
        if (!frame || frame.type !== 'event' || !frame.event || typeof frame.event !== 'object') {
          markLedgerUnknown(sessionId, record, 'unexpected event stream frame')
          continue
        }
        const event = frame.event
        // 历史重建：订阅可能先于历史读取开始，流里会重复送来历史已覆盖的 seq。
        if (record.skipSeen && Number.isSafeInteger(event.seq) && event.seq <= record.lastSeq) continue
        const data = event.data
        observeSessionEvent({
          sessionId,
          seq: event.seq,
          type: event.type,
          messageId: data?.id,
          sourceKind: data?.source?.kind,
        })
      }
    } catch (error) {
      if (!record.abortController.signal.aborted) {
        markLedgerUnknown(sessionId, record, errorText(error))
        logError(sessionId, error)
      }
    }
  }

  async function registerCreatedCandidate(sessionId) {
    requiredId(sessionId, 'sessionId')
    if (!started || stopped || ledger.has(sessionId)) return false
    const record = {
      ready: false,
      confirmed: false,
      streamOpen: false,
      unknown: false,
      user: false,
      lastSeq: -1,
      discarded: false,
      abortController: new AbortController(),
      pump: undefined,
    }
    ledger.set(sessionId, record)
    try {
      const stream = await adapter.observeEvent({ address: { kind: 'session', sessionId } }, record.abortController.signal)
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') throw new TypeError('observeEvent did not return an async iterable')
      const iterator = stream[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done || first.value?.type !== 'ready') throw new Error('observeEvent did not confirm listener readiness')
      record.ready = true
      record.streamOpen = true
      record.pump = consumeEvents(sessionId, record, iterator)
      return true
    } catch (error) {
      record.discarded = true
      record.abortController.abort()
      ledger.delete(sessionId)
      logError(sessionId, error)
      return false
    }
  }

  async function confirmCreatedCandidate(sessionId) {
    const record = ledger.get(requiredId(sessionId, 'sessionId'))
    if (!record || !record.ready || record.discarded) return false
    record.confirmed = true
    let accepted = false
    try {
      const snapshot = await adapter.inspectSession(sessionId)
      const reason = projectionReason(snapshot, record)
      if (reason === 'event-watermark-lag') {
        accepted = false
      } else if (reason) {
        markLedgerUnknown(sessionId, record, reason)
        accepted = false
      } else {
        accepted = true
      }
    } catch (error) {
      markLedgerUnknown(sessionId, record, errorText(error))
      logError(sessionId, error)
      accepted = false
    }
    await flushPersist()
    return accepted
  }

  function discardCreatedCandidate(sessionId) {
    if (typeof sessionId !== 'string') return false
    const record = ledger.get(sessionId)
    if (!record) return false
    record.discarded = true
    record.abortController.abort()
    ledger.delete(sessionId)
    clearTimer(timers, sessionId)
    clearTimer(eventTimers, sessionId)
    schedulePersist()
    return true
  }

  function readHistorySummary(history, sessionId) {
    if (!history || typeof history !== 'object' || history.session?.id !== sessionId) {
      throw new Error('session history identity mismatch')
    }
    if (history.inheritedEventCount !== undefined && history.inheritedEventCount !== 0) {
      throw new Error('session history is incomplete')
    }
    if (!Array.isArray(history.events)) throw new Error('session history events are unavailable')
    let lastSeq = -1
    let human = false
    for (const event of history.events) {
      if (!event || typeof event !== 'object' || typeof event.type !== 'string' || !event.type) {
        throw new Error('session history event is invalid')
      }
      if (!Number.isSafeInteger(event.seq) || event.seq !== lastSeq + 1) {
        throw new Error('session history sequence is not contiguous')
      }
      const data = event.data && typeof event.data === 'object' ? event.data : {}
      if (event.type === 'user/message') {
        if (typeof data.source?.kind !== 'string' || !data.source.kind) {
          throw new Error('session history message source metadata is missing')
        }
        if (HUMAN_SOURCE_KINDS.has(data.source.kind)) human = true
        if (typeof data.id !== 'string' || !data.id) throw new Error('session history message envelope is incomplete')
      } else if (event.type !== 'session/title' && HUMAN_SOURCE_KINDS.has(data.source?.kind)) {
        human = true
      }
      lastSeq = event.seq
    }
    return { lastSeq, human }
  }

  // 重启/插件重载后磁盘 ledger 可能丢失（旧版本不持久化有人类参与的记录）。
  // 用宿主 sessionQuery 的完整事件历史重建：seq 必须从 0 连续、结构与消息封套完整，
  // 订阅实时流后确认快照 cursor 与历史末尾一致才登记为安全 ledger。
  async function reseedLedgerFromHistory(sessionId) {
    if (typeof loadSessionHistory !== 'function' || !started || stopped || ledger.has(sessionId)) return false
    const record = {
      ready: false, confirmed: false, streamOpen: false, unknown: true, user: false,
      lastSeq: -1, discarded: false, abortController: new AbortController(), pump: undefined, skipSeen: true,
    }
    ledger.set(sessionId, record)
    let iterator
    try {
      const stream = await adapter.observeEvent({ address: { kind: 'session', sessionId } }, record.abortController.signal)
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') throw new TypeError('observeEvent did not return an async iterable')
      iterator = stream[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done || first.value?.type !== 'ready') throw new Error('observeEvent did not confirm listener readiness')
      let verified
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const snapshot = await adapter.inspectSession(sessionId)
        const summary = readHistorySummary(await loadSessionHistory(sessionId), sessionId)
        if (Number.isSafeInteger(snapshot?.cursor) && snapshot.cursor === summary.lastSeq) {
          verified = summary
          break
        }
      }
      if (!verified) throw new Error('session history watermark could not be stabilized')
      record.ready = true
      record.confirmed = true
      record.streamOpen = true
      record.unknown = false
      record.user = verified.human
      record.lastSeq = verified.lastSeq
      record.pump = consumeEvents(sessionId, record, iterator)
      iterator = undefined
      schedulePersist()
      return true
    } catch (error) {
      record.discarded = true
      record.abortController.abort()
      if (ledger.get(sessionId) === record) ledger.delete(sessionId)
      try { await iterator?.return?.() } catch {}
      logError(sessionId, error)
      return false
    }
  }

  async function readSettings() {
    return validateSettings(await getSettings())
  }

  async function readCreatedIds() {
    const ids = await listCreatedReviewSessionIds()
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id)) throw new TypeError('review provenance list is invalid')
    return new Set(ids)
  }

  async function assess(sessionId, { postArchive = false } = {}) {
    const settings = await readSettings()
    if (!settings.autoArchiveEnabled) return { reason: 'auto-archive-disabled', settings }
    let record = ledger.get(sessionId)
    if (!record && !postArchive) {
      const createdForReseed = await readCreatedIds()
      if (createdForReseed.has(sessionId)) {
        await reseedLedgerFromHistory(sessionId)
        record = ledger.get(sessionId)
        if (record && record.unknown) {
          record.abortController.abort()
          record.discarded = true
          ledger.delete(sessionId)
          record = undefined
        }
      }
      record = ledger.get(sessionId)
    }
    if (!record || !record.ready || !record.confirmed || record.discarded) return { reason: 'source-ledger-unavailable', settings }
    const [tasks, createdIds] = await Promise.all([store.list(), readCreatedIds()])
    if (!createdIds.has(sessionId)) return { reason: 'creation-provenance-unknown', settings }
    const snapshot = await adapter.inspectSession(sessionId)
    const projectionFailure = projectionReason(snapshot, record)
    if (projectionFailure) return { reason: projectionFailure, settings, snapshot }
    if (!postArchive) {
      if (snapshot.archiveState === 'archived') return { reason: 'already-archived', settings, snapshot }
      if (snapshot.archiveState !== 'active') return { reason: 'archive-state-unknown', settings, snapshot }
      if (snapshot.activity !== 'idle') return { reason: 'target-not-idle', settings, snapshot }
    } else if (snapshot.archiveState !== 'archived') {
      return { reason: 'archive-state-not-confirmed', settings, snapshot }
    }
    if (snapshot.pinned !== false) return { reason: snapshot.pinned === true ? 'pinned-target' : 'pinned-state-unknown', settings, snapshot }
    const relations = taskReason(sessionId, tasks, settings)
    if (relations.reason) return { reason: relations.reason, settings, snapshot }
    return {
      settings,
      snapshot,
      tasks,
      taskIds: relations.related.map(task => task.id).sort(),
      dueAt: dueAtFor(relations.related, settings),
    }
  }

  function scheduleArchive(sessionId, at) {
    retryAttempts.delete(sessionId)
    scheduleTimer(timers, sessionId, at - now(), () => {
      timers.delete(sessionId)
      if (started && !stopped) void reconcile(sessionId).catch(error => logError(sessionId, error))
    })
  }

  function addAssessment(output, sessionId, assessment) {
    if (assessment.reason) addSkip(output, sessionId, assessment.reason)
    else if (assessment.dueAt > now()) {
      scheduleArchive(sessionId, assessment.dueAt)
      output.scheduled.push({ sessionId, at: assessment.dueAt })
    }
    return output
  }

  async function acquireArchiveSlot(limit) {
    if (limit === 0 || activeArchives < limit) {
      activeArchives += 1
      return () => releaseArchiveSlot()
    }
    await new Promise(resolve => archiveWaiters.push({ resolve, limit }))
    return () => releaseArchiveSlot()
  }

  function releaseArchiveSlot() {
    activeArchives -= 1
    while (archiveWaiters.length && (archiveWaiters[0].limit === 0 || activeArchives < archiveWaiters[0].limit)) {
      activeArchives += 1
      archiveWaiters.shift().resolve()
    }
  }

  async function withArchiveSlot(limit, operation) {
    const release = await acquireArchiveSlot(limit)
    try {
      return await operation()
    } finally {
      release()
    }
  }

  async function archiveOne(sessionId, output, before) {
    try {
      const latest = await assess(sessionId)
      if (latest.reason) return addSkip(output, sessionId, latest.reason)
      if (latest.dueAt > now()) {
        scheduleArchive(sessionId, latest.dueAt)
        output.scheduled.push({ sessionId, at: latest.dueAt })
        return output
      }
      const latestTaskIds = latest.taskIds
      await adapter.archiveSession({ sessionId })
    } catch (error) {
      addError(output, sessionId, error)
      logError(sessionId, error)
      return output
    }
    return output
  }

  async function archiveOneWithLease(sessionId, output, { immediate = false } = {}) {
    try {
      const preflight = await assess(sessionId)
      if (preflight.reason) {
        if (isRetryableReason(preflight.reason)) scheduleRetry(sessionId)
        return addSkip(output, sessionId, preflight.reason)
      }
      if (!immediate && preflight.dueAt > now()) {
        scheduleArchive(sessionId, preflight.dueAt)
        output.scheduled.push({ sessionId, at: preflight.dueAt })
        return output
      }
      const limit = preflight.settings.archiveConcurrency
      const releaseSlot = await acquireArchiveSlot(limit)
      try {
        return await withTargetSessionLease(sessionId, async () => {
          const latest = await assess(sessionId)
          if (latest.reason) {
            if (isRetryableReason(latest.reason)) scheduleRetry(sessionId)
            return addSkip(output, sessionId, latest.reason)
          }
          if (!immediate && latest.dueAt > now()) {
            scheduleArchive(sessionId, latest.dueAt)
            output.scheduled.push({ sessionId, at: latest.dueAt })
            return output
          }
          const beforeTaskIds = latest.taskIds
          const archiveReceipt = await adapter.archiveSession({ sessionId })
          if (!archiveReceipt || !Array.isArray(archiveReceipt.archivedSessionIds)
            || !archiveReceipt.archivedSessionIds.includes(sessionId)) {
            throw new Error('archiveSession did not confirm the target in archivedSessionIds')
          }
          const after = await assess(sessionId, { postArchive: true })
          const newTask = !after.reason && JSON.stringify(beforeTaskIds) !== JSON.stringify(after.taskIds)
          if (after.reason || newTask || (!immediate && after.dueAt !== undefined && after.dueAt > now())) {
            const reason = after.reason || (newTask ? 'new-task-during-archive'
              : !immediate ? 'task-deadline-changed-during-archive' : 'post-archive-check-changed')
            try {
              const restoreReceipt = await adapter.unarchiveSession({ sessionId })
              if (!restoreReceipt || !Array.isArray(restoreReceipt.archivedSessionIds)
                || restoreReceipt.archivedSessionIds.includes(sessionId)) {
                throw new Error('unarchiveSession did not confirm target restoration')
              }
              const message = `post-archive safety check failed (${reason}); target was restored`
              addError(output, sessionId, message)
              logError(sessionId, message)
              if (isRetryableReason(reason)) scheduleRetry(sessionId)
            } catch (error) {
              addError(output, sessionId, `post-archive safety check failed (${reason}); restore failed: ${errorText(error)}`)
              logError(sessionId, error)
            }
            return output
          }
          output.archived.push(sessionId)
          retryAttempts.delete(sessionId)
          clearTimer(timers, sessionId)
          return output
        })
      } finally {
        releaseSlot()
      }
    } catch (error) {
      addError(output, sessionId, error)
      logError(sessionId, error)
      scheduleRetry(sessionId)
      return output
    }
  }

  async function archiveNow(sessionId) {
    const id = requiredId(sessionId, 'sessionId')
    const output = result()
    if (!started || stopped) {
      addSkip(output, id, 'archiver-not-running')
      return output
    }
    await archiveOneWithLease(id, output, { immediate: true })
    return output
  }

  async function reconcile(sessionId, { workerLimit } = {}) {
    const output = result()
    if (!started || stopped) {
      addSkip(output, sessionId || '', 'archiver-not-running')
      return output
    }
    let settings
    let tasks
    let createdIds
    try {
      settings = await readSettings()
      if (!settings.autoArchiveEnabled) {
        addSkip(output, sessionId || '', 'auto-archive-disabled')
        return output
      }
      tasks = await store.list()
      createdIds = await readCreatedIds()
    } catch (error) {
      addError(output, sessionId || '', error)
      logError(sessionId || 'unknown', error)
      return output
    }
    let archivedIds
    if (sessionId === undefined && typeof adapter.archivedSessionIds === 'function') {
      try {
        const listed = await adapter.archivedSessionIds()
        if (Array.isArray(listed)) archivedIds = new Set(listed)
      } catch {
        // 读不到归档集合时不做预过滤，退回逐个检查（结果不变，只是更慢）。
      }
    }
    const ids = sessionId === undefined
      ? [...new Set(tasks
        .filter(row => row && typeof row.targetSessionId === 'string' && createdIds.has(row.targetSessionId))
        .map(row => row.targetSessionId))]
        .filter(id => !archivedIds?.has(id))
      : [requiredId(sessionId, 'sessionId')]
    if (ids.length === 0) return output
    let nextIndex = 0
    const configuredWorkers = settings.archiveConcurrency === 0 ? ids.length : Math.min(ids.length, settings.archiveConcurrency)
    const workerCount = Number.isSafeInteger(workerLimit) && workerLimit > 0
      ? Math.min(configuredWorkers, workerLimit)
      : configuredWorkers
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIndex < ids.length) {
        const id = ids[nextIndex++]
        await archiveOneWithLease(id, output)
      }
    })
    await Promise.all(workers)
    return output
  }

  async function verifyTaskTrigger(sessionId, taskId, expectedStatus) {
    if (typeof sessionId !== 'string' || typeof taskId !== 'string') {
      const output = result()
      addSkip(output, typeof sessionId === 'string' ? sessionId : '', 'task-trigger-invalid')
      return output
    }
    const rows = await store.list()
    const task = rows.find(row => row?.id === taskId)
    if (!task || task.targetSessionId !== sessionId || task.status !== expectedStatus) {
      const output = result()
      addSkip(output, sessionId, 'task-trigger-stale')
      return output
    }
    return reconcile(sessionId)
  }

  async function restore(sessionId, afterRestore, options = {}) {
    requiredId(sessionId, 'sessionId')
    if (afterRestore !== undefined && typeof afterRestore !== 'function') throw new TypeError('afterRestore must be a function')
    const run = async () => {
      const createdIds = await readCreatedIds()
      if (!createdIds.has(sessionId)) throw new Error(`session ${sessionId} has no verified session-collab review provenance`)
      const snapshot = await adapter.inspectSession(sessionId)
      let restored = false
      if (snapshot?.archiveState === 'archived') {
        const receipt = await adapter.unarchiveSession({ sessionId })
        if (!receipt || !Array.isArray(receipt.archivedSessionIds) || receipt.archivedSessionIds.includes(sessionId)) {
          throw new Error('unarchiveSession did not confirm the target in archivedSessionIds')
        }
        restored = true
      } else if (snapshot?.archiveState !== 'active') {
        throw new Error(`session ${sessionId} archive state is unknown`)
      }
      // Runs inside the target lease; callers must not await a same-target delegate that pumps.
      if (afterRestore) await afterRestore()
      return { sessionId, restored }
    }
    return options?.lease === false ? run() : withTargetSessionLease(sessionId, run)
  }

  async function start({ deferReconcile = false, reconcileDelayMs = 15_000, workerLimit = 2 } = {}) {
    if (started && !stopped) return result()
    stopped = false
    started = true
    loading = true
    const currentLoad = loadPersistedLedger()
    loadPromise = currentLoad
    try {
      await currentLoad
    } finally {
      if (loadPromise === currentLoad) loadPromise = undefined
      loading = false
    }
    if (stopped) return result()
    if (ledger.size > 0) schedulePersist()
    // 启动巡检会逐个检查每个已委派任务，每个 inspectSession 都触发一次 sessionController.list()；
    // 会话多、投影缓存冷时等于把全量日志解码放大 N 倍，直接把宿主卡到发不出 ready。
    // 宿主启动传入 deferReconcile，让 ready 先完成，巡检延后并限制并发，避免拖死启动。
    if (deferReconcile) {
      if (startupReconcileTimer !== undefined) clearTimeoutFn(startupReconcileTimer)
      startupReconcileTimer = setTimeoutFn(() => {
        startupReconcileTimer = undefined
        if (!started || stopped) return
        void reconcile(undefined, { workerLimit }).catch(error => logError('startup-reconcile', error))
      }, Math.min(MAX_TIMER_DELAY, Math.max(0, reconcileDelayMs)))
      startupReconcileTimer?.unref?.()
      return result()
    }
    return reconcile()
  }

  async function stop() {
    const wasLoading = loading
    stopped = true
    started = false
    if (startupReconcileTimer !== undefined) {
      clearTimeoutFn(startupReconcileTimer)
      startupReconcileTimer = undefined
    }
    for (const id of [...timers.keys()]) clearTimer(timers, id)
    for (const id of [...eventTimers.keys()]) clearTimer(eventTimers, id)
    for (const record of ledger.values()) record.abortController.abort()
    if (loadPromise) await loadPromise.catch(error => logError('ledger', error))
    if (!wasLoading) await flushPersist()
    for (const record of ledger.values()) record.discarded = true
    ledger.clear()
    retryAttempts.clear()
  }

  async function settingsChanged() {
    for (const id of [...timers.keys()]) clearTimer(timers, id)
    for (const id of [...eventTimers.keys()]) clearTimer(eventTimers, id)
    retryAttempts.clear()
    return reconcile()
  }

  return {
    registerCreatedCandidate,
    confirmCreatedCandidate,
    discardCreatedCandidate,
    observeSessionEvent,
    onTaskCompleted: (sessionId, taskId) => verifyTaskTrigger(sessionId, taskId, 'completed'),
    onTaskCancelled: (sessionId, taskId) => verifyTaskTrigger(sessionId, taskId, 'cancelled'),
    onTaskNotificationConsumed: (sessionId, taskId) => verifyTaskTrigger(sessionId, taskId, 'completed'),
    reconcile,
    archiveNow,
    restore,
    start,
    stop,
    settingsChanged,
  }
}
