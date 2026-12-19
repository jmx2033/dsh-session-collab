function getService(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]
  } catch {
    return undefined
  }
}

function requireService(ctx, key) {
  const service = getService(ctx, key)
  if (!service || typeof service !== 'object') throw new Error(`DSH ${key} service is unavailable`)
  return service
}

function requireMethod(service, name, label) {
  if (typeof service[name] !== 'function') throw new Error(`${label}.${name} is unavailable`)
  return service[name]
}

function stringArray(value, label) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new TypeError(`${label} must be an array of session ids`)
  }
  return value
}

function projectProjection(value) {
  if (!value || typeof value !== 'object') return null
  const metadata = value.values?.sessionListMetadata
  const hasLastPromptAt = metadata && typeof metadata === 'object' && Object.hasOwn(metadata, 'lastPromptAt')
  return {
    kind: value.kind,
    asOfSeq: value.asOfSeq,
    values: {
      sessionListMetadata: hasLastPromptAt ? { lastPromptAt: metadata.lastPromptAt } : {},
    },
  }
}

export function createHostArchiveAdapter(ctx) {
  let legacyListFallbackWarned = false

  function workspaceController() {
    const service = requireService(ctx, 'workspaceController')
    return service
  }

  function sessionController() {
    const service = requireService(ctx, 'sessionController')
    return service
  }

  async function inspectSession(sessionId, signal) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId must be a non-empty string')
    const registry = requireService(ctx, 'workspaceRegistry')
    const archivedIds = stringArray(registry.archivedSessionIds, 'workspaceRegistry.archivedSessionIds')
    const pinnedIds = stringArray(registry.pinnedSessionIds, 'workspaceRegistry.pinnedSessionIds')
    const sessions = sessionController()
    const effectiveSignal = signal ?? new AbortController().signal
    // 只查目标会话本身，绝不调用 sessionController.list()：
    // list() 会枚举并冷摘要全部历史会话（每条都要解压会话日志），会话多时
    // 一次检查就退化成 O(全部会话) 的解码风暴，巡检多个会话会直接拖死宿主启动。
    let projectionValue
    let legacySummary
    let exists = false
    let sessionQueryConflict = false
    if (typeof sessions.projections === 'function') {
      try {
        projectionValue = await requireMethod(sessions, 'projections', 'sessionController').call(sessions, { sessionId }, effectiveSignal)
        exists = projectionValue !== null && projectionValue !== undefined
      } catch (error) {
        if (error?.code !== 'SESSION_QUERY_SOURCE_CONFLICT') throw error
        sessionQueryConflict = true
      }
    } else {
      // 只有旧宿主缺少单会话投影接口时才退回全量列表兜底；退化必须可观测。
      if (!legacyListFallbackWarned) {
        legacyListFallbackWarned = true
        ctx.logger?.warn?.('session-collab: host archive adapter is using legacy sessionController.list() because single-session projections API is unavailable')
      }
      try {
        const list = await requireMethod(sessions, 'list', 'sessionController').call(sessions, {}, effectiveSignal)
        if (!list || !Array.isArray(list.items)) throw new TypeError('sessionController.list returned an invalid result')
        const summaries = list.items.filter(item => item?.sessionId === sessionId)
        legacySummary = summaries.length === 1 ? summaries[0] : undefined
        exists = legacySummary !== undefined
      } catch (error) {
        if (error?.code !== 'SESSION_QUERY_SOURCE_CONFLICT') throw error
        sessionQueryConflict = true
      }
    }
    const archived = archivedIds.includes(sessionId)
    const projections = projectProjection(projectionValue)
    const state = await requireMethod(sessions, 'state', 'sessionController').call(sessions, { sessionId }, effectiveSignal)
    if (!state || !Number.isSafeInteger(state.cursor) || state.cursor < -1) {
      throw new TypeError('sessionController.state returned an invalid event cursor')
    }
    let agent
    try {
      agent = getService(ctx, 'agents')?.get?.(sessionId)
    } catch {
      agent = undefined
    }
    let archiveState
    let activity = 'unknown'
    if (exists || (sessionQueryConflict && agent)) {
      archiveState = archived ? 'archived' : 'active'
      if (legacySummary) {
        if (legacySummary.running === false && typeof legacySummary.agentAvailable === 'boolean') activity = 'idle'
        else if (legacySummary.running === true) activity = 'active'
      } else if (agent) {
        if (agent.status === 'idle') activity = 'idle'
        else if (agent.status === 'running') activity = 'active'
      } else {
        // 未加载到内存的会话不在运行；与旧冷摘要（running: false）语义一致。
        activity = 'idle'
      }
    } else {
      archiveState = archived ? 'archived' : 'unknown'
    }
    return {
      archiveState,
      activity,
      pinned: pinnedIds.includes(sessionId),
      projections,
      cursor: state.cursor,
    }
  }

  function observeEvent(request, signal) {
    const sessions = sessionController()
    const observe = requireMethod(sessions, 'observeEvent', 'sessionController')
    const effectiveSignal = signal ?? new AbortController().signal
    const source = observe.call(sessions, request, effectiveSignal)
    if (!source || typeof source[Symbol.asyncIterator] !== 'function') {
      throw new TypeError('sessionController.observeEvent did not return an async iterable')
    }
    return {
      async *[Symbol.asyncIterator]() {
        const iterator = source[Symbol.asyncIterator]()
        try {
          while (true) {
            const step = await iterator.next()
            if (step.done) return
            const frame = step.value
            if (frame?.type === 'ready') {
              yield { type: 'ready' }
              continue
            }
            if (frame?.type === 'event' && frame.event && typeof frame.event === 'object') {
              const event = frame.event
              const data = event.data && typeof event.data === 'object' ? event.data : undefined
              const sourceField = data?.source && typeof data.source === 'object' ? data.source : undefined
              yield {
                type: 'event',
                event: {
                  type: event.type,
                  seq: event.seq,
                  time: event.time,
                  data: {
                    ...(data && Object.hasOwn(data, 'id') ? { id: data.id } : {}),
                    ...(sourceField && Object.hasOwn(sourceField, 'kind') ? { source: { kind: sourceField.kind } } : {}),
                  },
                },
              }
              continue
            }
            yield { type: 'unexpected-frame' }
          }
        } finally {
          try {
            await iterator.return?.()
          } catch {
            // Closing the Host stream is best-effort after the caller cancels it.
          }
        }
      },
    }
  }

  async function archiveSession({ sessionId }) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId must be a non-empty string')
    const workspace = workspaceController()
    const receipt = await requireMethod(workspace, 'archiveSession', 'workspaceController').call(workspace, { sessionId })
    return receipt && Array.isArray(receipt.archivedSessionIds)
      ? { archivedSessionIds: [...receipt.archivedSessionIds] }
      : receipt
  }

  async function unarchiveSession({ sessionId }) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId must be a non-empty string')
    const workspace = workspaceController()
    const receipt = await requireMethod(workspace, 'unarchiveSession', 'workspaceController').call(workspace, { sessionId })
    return receipt && Array.isArray(receipt.archivedSessionIds)
      ? { archivedSessionIds: [...receipt.archivedSessionIds] }
      : receipt
  }

  function archivedSessionIds() {
    const registry = requireService(ctx, 'workspaceRegistry')
    return stringArray(registry.archivedSessionIds, 'workspaceRegistry.archivedSessionIds')
  }

  return { inspectSession, observeEvent, archiveSession, unarchiveSession, archivedSessionIds }
}
