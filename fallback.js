import { randomUUID } from 'node:crypto'

const EFFORTS = new Set(['max', 'xhigh', 'high', 'medium', 'low', 'off'])
const OFFICIAL_INJECTION_SOURCES = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'plugin:dsh-todo-board',
  'time-feeling',
  'tide-feeling',
  'xiaofeiyu-bridge',
  'st-stack-loop',
  'repeat-tool-reminder',
  'model-selection',
  'working-directory',
  'system-prompt',
  'tool-registry',
  'action-cards',
  'subagent-settled',
  'ptc-mode',
  'compact-checkpoint',
  'cordis-host-runner',
])
const MAX_FALLBACK_HISTORY = 200
const MAX_STEP_EVIDENCE = 200
const MAX_RECOVERY_WINDOW_MS = 5 * 60 * 1000

function route(value) {
  return value && typeof value.provider === 'string' && value.provider
    && typeof value.model === 'string' && value.model
    && EFFORTS.has(value.reasoningEffort)
    ? { provider: value.provider, model: value.model, reasoningEffort: value.reasoningEffort }
    : undefined
}

function sameRoute(left, right) {
  return Boolean(left && right
    && left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort)
}

const AUTH_MESSAGE = /invalid[\s_-]*api[\s_-]*key|invalid_api_key|incorrect api key|api[\s_-]?key[^.\n]{0,20}(?:invalid|expired|revoked|无效|失效)|密钥(?:无效|失效|错误)|unauthorized|authentication (?:failed|required|invalid)/i
const UPSTREAM_MESSAGE = /^\s*upstream_error\b|upstream service temporarily unavailable|upstream (?:http\/\d+\s+stream|request)\s+failed|^\s*gateway_concurrency_limit\b|concurrency limit exceeded/i

function apiFailure(value, provider) {
  const failure = value?.failure || value
  let status = failure?.status
  if (status === undefined && typeof provider === 'string' && typeof failure?.message === 'string') {
    const prefix = `${provider} API error (`
    if (failure.message.startsWith(prefix)) {
      const match = /^(\d{3})\):/.exec(failure.message.slice(prefix.length))
      if (match) status = Number(match[1])
    }
  }
  if (Number.isInteger(status) && status >= 400 && status <= 599) {
    return { status, code: typeof failure.code === 'string' ? failure.code : 'HTTP' }
  }
  const message = typeof failure === 'string' ? failure : (typeof failure?.message === 'string' ? failure.message : '')
  const code = typeof failure?.code === 'string' ? failure.code : undefined
  if (code === 'AUTH' || AUTH_MESSAGE.test(message)) return { status: undefined, code: code || 'AUTH' }
  if (UPSTREAM_MESSAGE.test(message)) return { status: undefined, code: code || 'UPSTREAM' }
  return undefined
}

function userMessage(message) {
  return message?.source?.kind === 'user'
}

function event(type, title, text, sessionId) {
  return { id: randomUUID(), at: new Date().toISOString(), type, title, text, sessionId }
}

function fallbackMessage(taskId, senderSessionId) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: `继续刚才任务 ${taskId}` }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId },
  }
}

function fallbackRoutes(review, primaryRoute) {
  const candidates = Array.isArray(review?.fallbackRoutes)
    ? review.fallbackRoutes
    : review?.fallbackProvider && review?.fallbackModel
      ? [{ provider: review.fallbackProvider, model: review.fallbackModel, reasoningEffort: review.fallbackReasoningEffort }]
      : []
  const seen = new Set()
  return candidates.flatMap(candidate => {
    const normalized = route(candidate)
    if (!normalized || sameRoute(normalized, primaryRoute)) return []
    const key = JSON.stringify([normalized.provider, normalized.model, normalized.reasoningEffort])
    if (seen.has(key)) return []
    seen.add(key)
    return [normalized]
  })
}

function queued(agent) {
  return Array.isArray(agent?.inbox?.nextTurn) && Array.isArray(agent?.inbox?.nextStep)
    && agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0
}

function routeName(value) {
  return `${value.provider}/${value.model} (${value.reasoningEffort})`
}

export function attachFallback({ ctx, service, task, agent, message, registerTaskMessage, isChatMessage = () => false, isChatTurn = () => false }) {
  let closed = false
  let dispatched = false
  let unsafeReason
  let externalModelChange = false
  let selectingRoute
  let activeAttempt
  let attemptPromise
  let fallbackRouteIndex = 0
  let recoveryStartedAt
  const disposers = []
  const initialRoute = route(agent?.model?.current?.())
  registerTaskMessage?.(message?.id, { sessionId: agent?.id, taskId: task?.id, source: 'fallback-primary' })
  const primaryRoute = task?.review?.existingSession
    ? initialRoute
    : (route(task?.review) || initialRoute)
  const alternateRoutes = fallbackRoutes(task?.review, primaryRoute)
  const usedTurns = new Set()
  const attempts = []
  const routeFailureStreaks = new Map()
  const routeKey = routeValue => JSON.stringify([routeValue.provider, routeValue.model, routeValue.reasoningEffort])

  const makeAttempt = (kind, routeValue, routeIndex, routeAttempt, prompt) => ({
    id: randomUUID(),
    kind,
    route: routeValue,
    routeIndex,
    routeAttempt,
    messageId: prompt.id,
    prompt,
    turn: undefined,
    failure: undefined,
    ended: false,
    endKind: undefined,
    sideEffects: new Map(),
    sideEffectsTruncatedThrough: 0,
    successfulSteps: new Set(),
    successfulStepCount: 0,
    lastSuccessfulStep: undefined,
    requestHeaders: [],
    failureCounted: false,
    sent: false,
    processing: false,
    finalized: false,
  })
  const rememberSideEffect = (attempt, step, reason) => {
    if (!attempt.sideEffects.has(step) && attempt.sideEffects.size >= MAX_STEP_EVIDENCE) {
      const oldestStep = attempt.sideEffects.keys().next().value
      attempt.sideEffects.delete(oldestStep)
      attempt.sideEffectsTruncatedThrough = Math.max(attempt.sideEffectsTruncatedThrough, oldestStep)
    }
    attempt.sideEffects.set(step, reason)
  }
  const rememberSuccessfulStep = (attempt, step) => {
    if (!Number.isInteger(step) || step < 1) return
    if (!attempt.successfulSteps.has(step)) {
      attempt.successfulSteps.add(step)
      attempt.successfulStepCount += 1
      if (attempt.successfulSteps.size > MAX_STEP_EVIDENCE) {
        const oldestStep = attempt.successfulSteps.values().next().value
        attempt.successfulSteps.delete(oldestStep)
      }
    }
    attempt.lastSuccessfulStep = Math.max(attempt.lastSuccessfulStep || 0, step)
  }
  const trackAttempt = attempt => {
    attempts.push(attempt)
    if (attempts.length > MAX_FALLBACK_HISTORY) attempts.shift()
    if (attempt.turn !== undefined) usedTurns.add(attempt.turn)
    while (usedTurns.size > MAX_FALLBACK_HISTORY) usedTurns.delete(usedTurns.values().next().value)
  }
  const originalAttempt = makeAttempt('primary', primaryRoute, 0, 1, message)
  activeAttempt = originalAttempt
  trackAttempt(originalAttempt)

  const on = (name, callback, options) => {
    if (typeof agent?.ctx?.on !== 'function') return
    const stop = agent.ctx.on(name, callback, options)
    if (typeof stop === 'function') disposers.push(stop)
  }
  const safeWarn = (error) => {
    ctx?.logger?.warn?.(`session-collab: fallback evidence write failed for ${task.id}: ${error?.message || error}`)
  }
  const historyWith = (review, updates) => {
    const history = Array.isArray(review?.fallbackRouteAttempts) ? [...review.fallbackRouteAttempts] : []
    for (const { attempt, patch } of updates) {
      const base = {
        id: attempt.id,
        routeIndex: attempt.routeIndex,
        provider: attempt.route.provider,
        model: attempt.route.model,
        reasoningEffort: attempt.route.reasoningEffort,
        attempt: attempt.routeAttempt,
        turn: attempt.turn,
        failedStep: attempt.failure?.step,
        successfulSteps: [...attempt.successfulSteps].slice(-MAX_STEP_EVIDENCE),
        successfulStepCount: attempt.successfulStepCount,
        lastSuccessfulStep: attempt.lastSuccessfulStep,
      }
      const index = history.findIndex(row => row?.id === attempt.id)
      if (index < 0) history.push({ ...base, ...patch })
      else history[index] = { ...history[index], ...base, ...patch }
    }
    return history.slice(-MAX_FALLBACK_HISTORY)
  }
  const routeStreaksWith = (review, record) => {
    const streaks = Array.isArray(review?.fallbackRouteFailureStreaks) ? [...review.fallbackRouteFailureStreaks] : []
    const index = streaks.findIndex(row => row?.provider === record.provider
      && row?.model === record.model && row?.reasoningEffort === record.reasoningEffort)
    if (index < 0) streaks.push(record)
    else streaks[index] = { ...streaks[index], ...record }
    return streaks
  }
  const taskPatch = (reviewPatch, updates, recordEvent, switchRecord, streakRecord) => current => ({
    review: {
      ...(current.review || {}),
      ...reviewPatch,
      ...(updates.length ? { fallbackRouteAttempts: historyWith(current.review, updates) } : {}),
      ...(switchRecord ? {
        fallbackRouteSwitches: [...(current.review?.fallbackRouteSwitches || []), switchRecord].slice(-MAX_FALLBACK_HISTORY),
      } : {}),
      ...(streakRecord ? {
        fallbackRouteFailureStreaks: routeStreaksWith(current.review, streakRecord),
      } : {}),
    },
    ...(recordEvent ? { events: [...(current.events || []), recordEvent].slice(-200) } : {}),
  })
  const persist = async (reviewPatch, updates, title, text, type = 'review', allowChangedState = false, switchRecord, streakRecord, taskPatchExtra) => {
    const recordEvent = title ? event(type, title, text, agent.id) : undefined
    const patch = taskPatch(reviewPatch, updates, recordEvent, switchRecord, streakRecord)
    const result = await service.store.transition(task.id, ['dispatched'], current => ({
      ...patch(current),
      ...(taskPatchExtra || {}),
    }))
    if (result?.changed) return true
    if (allowChangedState) await service.store.update(task.id, patch)
    return false
  }
  const stagePatch = (attempt, status, api, reason) => {
    if (attempt.routeIndex === 0) {
      return {
        retryStatus: status,
        retryFailureStatus: api?.status,
        retryFailureReason: reason,
        retryAttemptNumber: attempt.routeAttempt,
      }
    }
    return {
      fallbackStatus: status,
      fallbackFailureStatus: api?.status,
      fallbackFailureReason: reason,
      fallbackReason: reason,
      fallbackRouteIndex: attempt.routeIndex - 1,
      fallbackAttemptNumber: attempt.routeAttempt,
      fallbackProvider: attempt.route.provider,
      fallbackModel: attempt.route.model,
      fallbackReasoningEffort: attempt.route.reasoningEffort,
    }
  }
  const stageStartPatch = (attempt, reason) => attempt.routeIndex === 0
    ? {
      retryAttempted: true,
      retryStatus: 'selecting',
      retryProvider: attempt.route.provider,
      retryModel: attempt.route.model,
      retryReasoningEffort: attempt.route.reasoningEffort,
      retryFailureReason: reason,
    }
    : {
      fallbackAttempted: true,
      fallbackStatus: 'selecting',
      fallbackReason: reason,
      fallbackRouteIndex: attempt.routeIndex - 1,
      fallbackAttemptNumber: attempt.routeAttempt,
      fallbackProvider: attempt.route.provider,
      fallbackModel: attempt.route.model,
      fallbackReasoningEffort: attempt.route.reasoningEffort,
    }
  const persistStopped = async (attempt, reason, api, status = 'blocked', title = '自动续跑已停止') => {
    if (attempt.finalized || closed) return
    attempt.finalized = true
    const reviewPatch = {
      ...stagePatch(attempt, status, api, reason),
      fallbackStatus: status,
      fallbackBlockReason: reason,
    }
    try {
      await persist(reviewPatch, [{ attempt, patch: {
        status: status === 'unclassified-failure' ? 'unclassified-failure' : 'blocked',
        httpStatus: api?.status,
        failureCode: api?.code,
        reason,
        finishedAt: new Date().toISOString(),
      } }], title, reason, 'blocked', true)
    } catch (error) {
      safeWarn(error)
    }
  }
  const persistTerminalFailure = async (attempt, api, streakRecord, reasonOverride) => {
    const reason = reasonOverride || `已尝试 ${routeName(attempt.route)} 共 ${attempt.routeAttempt} 次；${alternateRoutes.length - fallbackRouteIndex} 个备用路由候选已用尽，停止自动续跑。`
    if (attempt.finalized || closed) return
    attempt.finalized = true
    const reviewPatch = {
      ...stagePatch(attempt, 'failed', api, reason),
      fallbackStatus: 'failed',
      fallbackPoolExhausted: true,
      fallbackBlockReason: reason,
      fallbackFailureStatus: api.status,
    }
    try {
      const recorded = await persist(reviewPatch, [{ attempt, patch: {
        status: 'failed',
        httpStatus: api.status,
        failureCode: api.code,
        reason,
        finishedAt: new Date().toISOString(),
      } }], '备用路由池已用尽，停止续跑', reason, 'blocked', true, undefined, streakRecord, {
        status: 'failed',
        failureStage: 'model-route',
        deliveryError: reason,
        notificationStatus: 'pending',
      })
      if (recorded) await service.notifyTask?.(task.id)
    } catch (error) {
      safeWarn(error)
    }
  }
  const persistSuccess = async (attempt) => {
    if (attempt.finalized || closed) return
    attempt.finalized = true
    const streakRecord = { ...attempt.route, consecutiveFailures: 0, updatedAt: new Date().toISOString() }
    routeFailureStreaks.set(routeKey(attempt.route), 0)
    const reason = `${routeName(attempt.route)} 已返回助手消息；自动续跑到此停止。`
    const reviewPatch = {
      ...stagePatch(attempt, 'succeeded', undefined, reason),
      ...(attempt.routeIndex > 0 ? { fallbackStatus: 'assistant-response' } : {}),
    }
    try {
      await persist(reviewPatch, [{ attempt, patch: {
        status: 'succeeded',
        finishedAt: new Date().toISOString(),
      } }], '模型已返回助手消息，停止自动续跑', reason, 'review', false, undefined, streakRecord)
    } catch (error) {
      safeWarn(error)
    }
  }
  const recordSuccessfulStep = (attempt, step) => {
    if (attempt !== activeAttempt || attempt.finalized || (attempt.ended && attempt.endKind === 'error')) return
    rememberSuccessfulStep(attempt, step)
    const key = routeKey(attempt.route)
    if ((routeFailureStreaks.get(key) || 0) === 0) return
    routeFailureStreaks.set(key, 0)
    const streakRecord = {
      ...attempt.route,
      consecutiveFailures: 0,
      ...(Number.isInteger(step) && step > 0 ? { lastSuccessfulStep: step } : {}),
      updatedAt: new Date().toISOString(),
    }
    void persist({}, [], '模型请求成功，连续失败计数已清零',
      `${routeName(attempt.route)} 的成功step ${step ?? 'turn'} 结束此前的连续失败序列。`,
      'review', true, undefined, streakRecord).catch(safeWarn)
  }
  const currentSafetyReason = (expectedRoute = activeAttempt?.route, { requireIdle = true } = {}) => {
    if (closed) return '监听器已释放，停止自动续跑。'
    if (unsafeReason) return unsafeReason
    if (externalModelChange) return '监听期间模型路由被外部改变，停止自动续跑。'
    if (!sameRoute(initialRoute, primaryRoute)) return '目标会话当前模型与任务记录的初始路由不一致，停止自动续跑。'
    if (!queued(agent)) return '目标会话收件箱仍有待处理消息，停止自动续跑。'
    if (requireIdle && agent.status !== 'idle') return '目标会话尚未确认静默，停止自动续跑。'
    if (!sameRoute(agent.model?.current?.(), expectedRoute)) return '目标会话模型与本次已验证路由不一致，停止自动续跑。'
    return undefined
  }
  const nextAttemptFor = (attempt, failureStreak) => {
    if (failureStreak < 2) {
      const kind = attempt.routeIndex === 0 ? 'retry' : 'fallback'
      return makeAttempt(kind, attempt.route, attempt.routeIndex, failureStreak + 1, fallbackMessage(task.id, task.requesterId))
    }
    const nextRoute = alternateRoutes[attempt.routeIndex]
    if (!nextRoute) return undefined
    fallbackRouteIndex = attempt.routeIndex + 1
    return makeAttempt('fallback', nextRoute, attempt.routeIndex + 1, 1, fallbackMessage(task.id, task.requesterId))
  }
  const processFailure = async (attempt) => {
    const api = attempt.failure.api
    if (attempt.failure.step === undefined || !Number.isInteger(attempt.failure.step) || attempt.failure.step < 1) {
      return persistStopped(attempt, '请求错误没有有效 step，停止自动续跑。', api)
    }
    if (attempt.endKind !== 'error') {
      return persistStopped(attempt, 'Host 未确认本次请求以 error 结束，停止自动续跑。', api)
    }
    const failedStepEffect = attempt.sideEffects.get(attempt.failure.step)
    if (failedStepEffect) return persistStopped(attempt, failedStepEffect, api)
    if (attempt.sideEffectsTruncatedThrough >= attempt.failure.step) {
      return persistStopped(attempt, '失败step的输出证据已裁剪，无法确认请求无副作用，停止自动续跑。', api)
    }
    if (!api) return persistStopped(attempt, '请求失败没有可核实的 HTTP 状态，停止自动续跑。', undefined, 'unclassified-failure')
    if (attempt !== activeAttempt) return persistStopped(attempt, '失败事件不属于当前请求轮次，停止自动续跑。', api)
    if (!dispatched) return persistStopped(attempt, '原任务尚未确认投递成功，停止自动续跑。', api)
    if (!primaryRoute || !initialRoute) return persistStopped(attempt, '初始模型路由不完整，停止自动续跑。', api)
    let reason = currentSafetyReason(attempt.route, { requireIdle: false })
    if (reason) return persistStopped(attempt, reason, api)
    if (typeof agent.whenIdle !== 'function') {
      return persistStopped(attempt, '宿主没有提供会话静默检查，停止自动续跑。', api)
    }
    try {
      await agent.whenIdle()
    } catch {
      return persistStopped(attempt, '无法确认目标会话已静默，停止自动续跑。', api)
    }
    reason = currentSafetyReason(attempt.route)
    if (reason) return persistStopped(attempt, reason, api)

    if (attempt.sideEffects.has(attempt.failure.step)) {
      return persistStopped(attempt, attempt.sideEffects.get(attempt.failure.step), api)
    }
    const key = routeKey(attempt.route)
    if (!attempt.failureCounted) {
      const previousFailures = routeFailureStreaks.get(key) || 0
      routeFailureStreaks.set(key, previousFailures + 1)
      attempt.routeAttempt = previousFailures + 1
      attempt.failureCounted = true
    }
    const failureStreak = routeFailureStreaks.get(key)
    const streakRecord = {
      ...attempt.route,
      consecutiveFailures: failureStreak,
      lastFailureStep: attempt.failure.step,
      updatedAt: new Date().toISOString(),
    }
    if (recoveryStartedAt === undefined) recoveryStartedAt = Date.now()
    const budgetExceeded = Date.now() - recoveryStartedAt >= MAX_RECOVERY_WINDOW_MS
    const next = budgetExceeded ? undefined : nextAttemptFor(attempt, failureStreak)
    if (!next) {
      return persistTerminalFailure(attempt, api, streakRecord, budgetExceeded
        ? `自动恢复已超过 ${MAX_RECOVERY_WINDOW_MS / 60000} 分钟总时限，停止重试并失败任务。`
        : undefined)
    }
    const statusText = Number.isInteger(api.status)
      ? `HTTP ${api.status}`
      : api.code === 'AUTH' ? `认证错误（${api.code}）` : `上游错误（${api.code}）`
    const reasonText = `${routeName(attempt.route)} 连续第 ${failureStreak} 次请求明确返回 ${statusText}；${routeName(next.route)} 将进行本失败序列第 ${next.routeAttempt}/2 次尝试。`
    const historyUpdates = [
      { attempt, patch: { status: 'failed', httpStatus: api.status, failureCode: api.code, finishedAt: new Date().toISOString() } },
      { attempt: next, patch: { status: 'selecting', startedAt: new Date().toISOString() } },
    ]
    const switchRecord = next.routeIndex > attempt.routeIndex ? {
      from: { ...attempt.route },
      to: { ...next.route },
      afterAttempt: attempt.routeAttempt,
      at: new Date().toISOString(),
    } : undefined
    const nextReviewPatch = {
      ...stagePatch(attempt, 'failed', api, reasonText),
      ...stageStartPatch(next, reasonText),
    }
    let started
    try {
      started = await persist(nextReviewPatch, historyUpdates,
        next.routeIndex > attempt.routeIndex ? '路由失败，切换到下一候选' : '路由失败，准备同路由重试',
        reasonText, 'review', false, switchRecord, streakRecord)
    } catch (error) {
      safeWarn(error)
      return persistStopped(attempt, '无法持久记录续跑阶段，停止自动续跑。', api)
    }
    if (!started || closed) {
      return persistStopped(attempt, '任务状态已变化或监听器已释放，停止自动续跑。', api)
    }
    attempt.finalized = true
    reason = currentSafetyReason(attempt.route)
    if (reason) return persistStopped(next, reason, api)

    let sending
    try {
      sending = await persist(stageStartPatch(next, reasonText), [{ attempt: next, patch: { status: 'sending' } }],
        '已确认路由，提交短续跑', `${reasonText} 只提交任务编号短消息，原任务与上下文保留在会话历史。`)
    } catch (error) {
      safeWarn(error)
      return persistStopped(next, '无法持久记录续跑投递阶段，停止自动续跑。', api)
    }
    if (!sending || closed) {
      return persistStopped(next, '提交续跑前任务状态已变化或监听器已释放，停止自动续跑。', api)
    }
    reason = currentSafetyReason(attempt.route)
    if (reason) return persistStopped(next, reason, api)

    if (!sameRoute(next.route, attempt.route)) {
      try {
        selectingRoute = next.route
        agent.model.select(next.route)
      } catch (error) {
        selectingRoute = undefined
        return persistStopped(next, `模型路由切换失败：${error instanceof Error ? error.message : String(error)}`, api)
      } finally {
        selectingRoute = undefined
      }
    }
    if (!sameRoute(agent.model?.current?.(), next.route)) {
      return persistStopped(next, '模型切换后读回的路由与候选路由不一致，停止自动续跑。', api)
    }
    reason = currentSafetyReason(next.route)
    if (reason) return persistStopped(next, reason, api)

    registerTaskMessage?.(next.prompt?.id, { sessionId: agent?.id, taskId: task?.id, source: 'fallback-continuation' })
    activeAttempt = next
    trackAttempt(next)
    try {
      await agent.followup(next.prompt)
      next.sent = true
      if (next.finalized) return
      const stageStatus = 'continuation-sent'
      const sent = await persist(
        next.routeIndex === 0 ? { retryStatus: stageStatus } : {
          fallbackStatus: stageStatus,
          fallbackProvider: next.route.provider,
          fallbackModel: next.route.model,
          fallbackReasoningEffort: next.route.reasoningEffort,
          fallbackRouteIndex: next.routeIndex - 1,
          fallbackAttemptNumber: next.routeAttempt,
          fallbackReason: reasonText,
        },
        [{ attempt: next, patch: { status: 'sent', sentAt: new Date().toISOString() } }],
        '短续跑消息已提交', `${routeName(next.route)} 第 ${next.routeAttempt}/2 次尝试已投递。`,
      )
      if (!sent) {
        next.sent = false
        return persistStopped(next, '续跑消息已调用，但任务状态已变化；按投递结果未知停止自动续跑。', api, 'delivery-unknown', '续跑投递结果待核实')
      }
      trigger(next)
    } catch (error) {
      next.sent = false
      next.finalized = true
      const messageText = `续跑投递结果未知：${error instanceof Error ? error.message : String(error)}`
      const reviewPatch = next.routeIndex === 0
        ? { retryStatus: 'delivery-unknown', retryFailureReason: messageText }
        : {
          fallbackStatus: 'delivery-unknown',
          fallbackFailureReason: messageText,
          fallbackBlockReason: messageText,
        }
      const updates = [{ attempt: next, patch: {
        status: 'delivery-unknown',
        failureCode: 'DELIVERY_UNKNOWN',
        reason: messageText,
        finishedAt: new Date().toISOString(),
      } }]
      const recordEvent = event('blocked', '续跑投递结果待核实', messageText, agent.id)
      const recordPatch = taskPatch(reviewPatch, updates, recordEvent)
      try {
        const result = await service.store.transition(task.id, ['dispatched'], current => ({
          ...recordPatch(current),
          status: 'delivery-unknown',
          deliveryError: messageText,
        }))
        if (!result?.changed) await service.store.update(task.id, recordPatch)
      } catch (recordError) {
        safeWarn(recordError)
      }
    }
  }
  const trigger = (attempt) => {
    if (closed || !dispatched || attempt !== activeAttempt || !attempt.turn || !attempt.failure || !attempt.ended
      || attempt.processing || attempt.finalized || !attempt.sent) return
    attempt.processing = true
    attemptPromise = processFailure(attempt).catch(error => safeWarn(error)).finally(() => {
      attempt.processing = false
    })
    void attemptPromise
  }
  const ownedMessage = id => attempts.some(attempt => attempt.messageId === id)
  const stopActive = reason => {
    unsafeReason = reason
    if (activeAttempt?.sent && !activeAttempt.finalized) {
      void persistStopped(activeAttempt, reason).catch(safeWarn)
    }
  }

  on('agent/inbox/inserted', payload => {
    if (payload?.agent && payload.agent !== agent) return
    const inserted = payload?.message
    if (userMessage(inserted) && !ownedMessage(inserted.id) && !isChatMessage(inserted?.id)) {
      stopActive('原任务投递后出现了另一条用户消息，停止自动续跑。')
    }
  })
  on('agent/inbox/claimed', payload => {
    if (payload?.agent && payload.agent !== agent) return
    const claimed = payload?.message
    const matched = attempts.find(attempt => claimed?.id && attempt.messageId === claimed.id)
    if (matched) {
      if (matched.turn === undefined) {
        if (usedTurns.has(payload.turn)) {
          stopActive('续跑消息认领到了已使用的 turn，停止自动续跑。')
        } else {
          matched.turn = payload.turn
          usedTurns.add(payload.turn)
          while (usedTurns.size > MAX_FALLBACK_HISTORY) usedTurns.delete(usedTurns.values().next().value)
        }
      } else if (matched.turn !== payload.turn) {
        stopActive('同一条任务消息被认领到不同 turn，停止自动续跑。')
      }
      return
    }
    if (userMessage(claimed) && !isChatMessage(claimed?.id)) stopActive('任务 turn 同时认领了另一条用户消息，停止自动续跑。')
  })
  on('agent/request-error', async (payload, next) => {
    const continueWaterfall = () => typeof next === 'function' ? next() : undefined
    if (payload?.agent && payload.agent !== agent) return continueWaterfall()
    const attempt = activeAttempt
    if (!attempt || !attempt.sent || attempt.ended || attempt.finalized || closed) return continueWaterfall()
    if (attempt.turn !== undefined && payload?.turn !== undefined && payload.turn !== attempt.turn) return continueWaterfall()
    const failure = payload?.failure
    if (failure?.code === 'CONTEXT_WINDOW_EXCEEDED' || failure?.code === 'IMAGE_OFFLOAD_REQUIRED' || failure?.offloadImages !== undefined) {
      return continueWaterfall()
    }
    if (!apiFailure(failure, attempt.route?.provider)) return continueWaterfall()
    // Stop DSH retry/compaction consumers before they can swallow an upstream
    // route failure; returning no action surfaces agent/error + turn/end to the
    // evidence-backed state machine above, which owns retry, route switch, and stop.
    return undefined
  }, { prepend: true })
  on('agent/error', payload => {
    if (payload?.agent && payload.agent !== agent) return
    const attempt = attempts.find(item => item.turn !== undefined && item.turn === payload?.turn)
    if (!attempt) {
      if (activeAttempt?.sent && !activeAttempt.finalized) stopActive('请求错误没有匹配到当前已认领的 turn，停止自动续跑。')
      return
    }
    if (attempt !== activeAttempt || attempt.failure || attempt.finalized) return
    attempt.failure = { step: payload.step, api: apiFailure(payload.error, attempt.route?.provider) }
    trigger(attempt)
  })
  on('session/event', (session, value) => {
    if (session !== agent.session) return
    const data = value?.data || {}
    if (value?.type === 'model/selection') {
      const selected = route(data)
      if (selectingRoute && sameRoute(selected, selectingRoute)) return
      if (!sameRoute(selected, activeAttempt?.route || initialRoute)) {
        externalModelChange = true
        stopActive('监听期间模型路由被外部改变，停止自动续跑。')
      }
      return
    }
    if (value?.type === 'user/message') {
      const incoming = data.message || data
      if (!ownedMessage(incoming.id) && !isChatMessage(incoming?.id) && !OFFICIAL_INJECTION_SOURCES.has(incoming?.source?.kind)) {
        stopActive('原任务投递后出现了另一条用户消息，停止自动续跑。')
      }
      return
    }
    if (value?.type === 'assistant/message' || value?.type === 'tool/result') {
      const attempt = attempts.find(item => item.turn !== undefined && item.turn === data.turn)
      if (!attempt || attempt !== activeAttempt || attempt.ended || attempt.finalized) return
      if (!Number.isInteger(data.step) || data.step < 1) {
        void persistStopped(attempt, '助手或工具输出缺少有效 step，无法确认失败请求无副作用，停止自动续跑。').catch(safeWarn)
        return
      }
      const reason = value.type === 'assistant/message'
        ? `失败 step ${data.step} 已产生助手输出，停止后续自动尝试。`
        : `失败 step ${data.step} 已产生工具结果，停止后续自动尝试。`
      rememberSideEffect(attempt, data.step, reason)
      if (value.type === 'assistant/message' && data.interrupted !== true) recordSuccessfulStep(attempt, data.step)
      return
    }
    if (value?.type === 'turn/end') {
      if (Number.isInteger(data.turn) && isChatTurn(agent?.id, data.turn)) return
      const attempt = attempts.find(item => item.turn !== undefined && item.turn === data.turn)
      if (!attempt) {
        if (activeAttempt?.sent) stopActive('turn/end 没有匹配到当前已认领的 turn，停止自动续跑。')
        return
      }
      if (attempt !== activeAttempt || attempt.finalized) return
      attempt.ended = true
      attempt.endKind = data.reason?.kind
      if (attempt.endKind !== 'error' && !attempt.failure) {
        recordSuccessfulStep(attempt)
        if (attempt.kind !== 'primary') void persistSuccess(attempt)
        return
      }
      trigger(attempt)
      return
    }
    if (value?.type === 'request/header') {
      const attempt = data.turn === undefined
        ? activeAttempt
        : attempts.find(item => item.turn !== undefined && item.turn === data.turn)
      if (!attempt) {
        if (activeAttempt?.sent && !activeAttempt.finalized) stopActive('request/header 没有匹配到当前已认领的 turn，停止自动续跑。')
        return
      }
      if (attempt !== activeAttempt || attempt.ended || attempt.finalized) return
      const actual = route(data.header?.config)
      if (!actual) {
        const reason = 'request/header 缺少可核实的完整provider/model/reasoningEffort路由，停止自动续跑。'
        unsafeReason = reason
        void persistStopped(attempt, reason).catch(safeWarn)
        return
      }
      attempt.requestHeaders.push({ ...actual, reason: data.reason })
      if (attempt.requestHeaders.length > MAX_STEP_EVIDENCE) attempt.requestHeaders.shift()
      if (!sameRoute(actual, attempt.route)) {
        const reason = `实际请求路由 ${routeName(actual)} 与计划路由 ${routeName(attempt.route)} 不一致，停止自动续跑。`
        unsafeReason = reason
        void persistStopped(attempt, reason).catch(safeWarn)
        return
      }
      const summary = `实际 request/header：${routeName(actual)}；与本阶段路由一致。${data.reason ? ` 原因：${data.reason}。` : ''} 自动路由尝试 ${attempt.routeAttempt}/2。`
      const reviewPatch = {
        ...(attempt.routeIndex > 0 ? {
          provider: actual.provider,
          model: actual.model,
          reasoningEffort: actual.reasoningEffort,
          fallbackActualProvider: actual.provider,
          fallbackActualModel: actual.model,
          fallbackActualReasoningEffort: actual.reasoningEffort,
        } : {}),
        ...(attempt.kind === 'retry' ? {
          retryActualProvider: actual.provider,
          retryActualModel: actual.model,
          retryActualReasoningEffort: actual.reasoningEffort,
        } : {}),
      }
      void persist(reviewPatch, [], '已记录实际请求路由', summary, 'review', true).catch(safeWarn)
    }
  })

  function dispose() {
    if (closed) return
    closed = true
    for (const stop of disposers.splice(0)) stop()
  }
  dispose.dispatched = () => {
    if (closed) return
    dispatched = true
    originalAttempt.sent = true
    trigger(originalAttempt)
  }
  dispose.dispose = dispose
  return dispose
}
