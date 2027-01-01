import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { REVIEW_PRESET, FALLBACK_REVIEW_PRESET, DEFAULT_REVIEW_SETTINGS, listCreatedReviewSessionIds, loadReviewState, loadSettings, resolveSessionRuntime, saveSettings, updateReviewState } from './settings.js'
import { normalizeAccessControl } from './collaboration.js'
import { buildCollabSessionTitleForRole, collabRolePolicyForDefinition, getBuiltinCollabRole, resolveCollabRoleAccess } from './collab-roles.js'
import { listCustomRoles, normalizeModelRoute, resolveConfiguredCollabRole, saveCustomRole, softDeleteCustomRole } from './collab-role-config.js'
import { resolveReviewWorkspace } from './workspace.js'
import { PLUGIN_VERSION } from './version.js'

function currentPluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || PLUGIN_VERSION
  } catch {
    return PLUGIN_VERSION
  }
}

export { loadSettings }

const EFFORT_PRIORITY = ['max', 'xhigh', 'high', 'medium', 'low', 'off']
const FLOATING_SESSION_APPEND = /cannot append outside a SessionStore/i
const PROVIDER_CATALOG_CALL_TIMEOUT_MS = 5000
const PRESET_LIST_TIMEOUT_MS = 3000
const requestLocks = new Map()

function withTimeout(promise, ms, label) {
  let timer
  return Promise.race([
    Promise.resolve().then(() => promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
}

function hostService(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]
  } catch {
    return undefined
  }
}

function inputText(value, name, max = 24000) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must not be empty`)
  const normalized = value.trim()
  if (normalized.length > max) throw new RangeError(`${name} exceeds ${max} characters`)
  return normalized
}

function inputRoleTag(value) {
  if (value === undefined) return undefined
  const roleTag = inputText(value, 'roleTag', 128)
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(roleTag)) {
    throw new TypeError('roleTag must be an opaque system:id label')
  }
  return roleTag
}

function requestLock(key, operation) {
  const previous = requestLocks.get(key) || Promise.resolve()
  const current = previous.then(operation, operation)
  const settled = current.then(() => undefined, () => undefined)
  requestLocks.set(key, settled)
  return current.finally(() => {
    if (requestLocks.get(key) === settled) requestLocks.delete(key)
  })
}

function reviewSessionTitle(sourceTitle, sourceSessionId, fallbackPath = '') {
  const clean = typeof sourceTitle === 'string'
    ? sourceTitle.replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim()
    : ''
  const repoName = typeof fallbackPath === 'string'
    ? fallbackPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop().trim()
    : ''
  // 宿主偶发把会话首句提示词当成标题（如"（你的上下文非常宝贵，因此"），
  // 这类标题既不可辨识又会截断成乱码；识别后降级为仓库名或会话 ID。
  const promptLike = /^[（(【\[]|(你的上下文|上下文非常宝贵|请注意|你是一个|你是|system|instruction)/i.test(clean)
  const usable = clean && clean !== sourceSessionId && !promptLike ? clean : ''
  const base = usable || repoName || sourceSessionId
  const chars = [...`审查：${base}`]
  return chars.length > 48 ? `${chars.slice(0, 47).join('')}…` : chars.join('')
}

async function sourceSessionTitle(ctx, sourceSessionId) {
  const query = hostService(ctx, 'sessionQuery')
  if (typeof query?.observeSession === 'function') {
    try {
      const observation = await query.observeSession(sourceSessionId)
      try {
        const title = observation?.projections?.values?.title
        if (typeof title === 'string' && title.trim()) return title
      } finally {
        observation?.[Symbol.dispose]?.()
      }
    } catch {}
  }
  const controller = hostService(ctx, 'sessionController')
  if (typeof controller?.list === 'function') {
    try {
      const page = await controller.list({}, new AbortController().signal)
      const row = Array.isArray(page?.items) ? page.items.find(item => item?.sessionId === sourceSessionId) : undefined
      const title = row?.projections?.values?.title
      if (typeof title === 'string' && title.trim()) return title
    } catch {}
  }
  return undefined
}

async function applyReviewSessionTitle(ctx, controller, sessionId, title) {
  if (!title || typeof controller?.rename !== 'function') return false
  try {
    const result = await controller.rename({ sessionId, title })
    if (!result || typeof result.title !== 'string' || !result.title) {
      throw new Error('sessionController.rename returned no confirmed title')
    }
    return true
  } catch (error) {
    ctx.logger?.warn?.(`session-collab: review session title could not be set for ${sessionId}: ${error?.message || error}`)
    return false
  }
}

async function enableReviewTeamMode(ctx, agent, sessionId, enabled = true) {
  const agentTeams = hostService(ctx, 'agentTeams')
  if (typeof agentTeams?.setEnabled !== 'function') return false
  const desired = enabled !== false
  try {
    const current = typeof agentTeams.isEnabled === 'function' ? agentTeams.isEnabled(agent) : undefined
    if (current === desired) return true
    await agentTeams.setEnabled(agent, desired)
    return true
  } catch (error) {
    ctx.logger?.warn?.(`session-collab: review session team mode could not be ${desired ? 'enabled' : 'disabled'} for ${sessionId}: ${error?.message || error}`)
    return false
  }
}

async function applyReviewPermissionMode(ctx, agent, sessionId, preset = 'danger-full-access') {
  const permissionPresets = hostService(ctx, 'permissionPresets')
  if (typeof permissionPresets?.set !== 'function') return false
  let name = preset === 'workspace-write' ? 'workspace-write' : 'danger-full-access'
  try {
    if (typeof permissionPresets.resolve === 'function') {
      try {
        permissionPresets.resolve(name)
      } catch {
        name = undefined
      }
    }
    if (!name) return false
    const current = typeof permissionPresets.current === 'function' ? permissionPresets.current(agent.session) : undefined
    if (current === name) return true
    permissionPresets.set(agent.session, name)
    const sessions = hostService(ctx, 'sessions')
    if (typeof sessions?.flush === 'function') await sessions.flush(agent.session)
    return true
  } catch (error) {
    ctx.logger?.warn?.(`session-collab: review session permission preset could not be applied for ${sessionId}: ${error?.message || error}`)
    return false
  }
}

async function applySessionRuntimeMode(ctx, agent, sessionId, effective) {
  await enableReviewTeamMode(ctx, agent, sessionId, effective?.subagents !== false)
  await applyReviewPermissionMode(ctx, agent, sessionId, effective?.permissionPreset)
}

function isCompleteSessionRuntime(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (value.permissionPreset === 'danger-full-access' || value.permissionPreset === 'workspace-write')
    && typeof value.subagents === 'boolean')
}

function sessionRuntimeSnapshot(roleId, settings) {
  const effective = resolveSessionRuntime(roleId, settings)
  return {
    permissionPreset: effective.permissionPreset,
    subagents: effective.subagents,
    roleId,
    source: effective.source === 'roleOverrides' ? 'roleOverrides' : 'sessionDefaults',
  }
}

function modelIdentity(value) {
  return value && typeof value.provider === 'string' && typeof value.model === 'string'
    ? { provider: value.provider, model: value.model }
    : undefined
}

async function providerCatalog(ctx) {
  const llm = hostService(ctx, 'llm')
  if (typeof llm?.listProviders !== 'function' || typeof llm?.listModels !== 'function') {
    ctx.logger?.warn?.('session-collab: llm provider catalog is unavailable; settings will load without provider models')
    return []
  }
  let rows
  try {
    rows = await withTimeout(llm.listProviders(), PRESET_LIST_TIMEOUT_MS, 'llm.listProviders')
  } catch (error) {
    ctx.logger?.warn?.(`session-collab: llm.listProviders failed: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
  if (!Array.isArray(rows)) {
    ctx.logger?.warn?.('session-collab: llm.listProviders returned a non-array; settings will load without provider models')
    return []
  }
  const providers = []
  for (const provider of rows) {
    if (provider && typeof provider.id === 'string' && provider.id) providers.push(provider)
    else ctx.logger?.warn?.('session-collab: llm.listProviders returned an invalid provider entry')
  }
  return Promise.all(providers.map(async provider => {
    try {
      const models = await withTimeout(llm.listModels(provider.id), PROVIDER_CATALOG_CALL_TIMEOUT_MS, `llm.listModels(${provider.id})`)
      return {
        ...provider,
        models: (Array.isArray(models) ? models : [])
          .filter(model => model && typeof model.id === 'string' && model.id)
          .map(model => ({ id: model.id, name: typeof model.name === 'string' && model.name ? model.name : model.id })),
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`session-collab: llm.listModels(${provider.id}) failed: ${reason}`)
      return { ...provider, models: [], modelError: reason }
    }
  }))
}

async function findRoutes(ctx, providerIds, model) {
  const llm = hostService(ctx, 'llm')
  const providers = [...new Set(providerIds)]
  const routes = []
  const errors = []
  for (const provider of providers) {
    try {
      const models = await llm.listModels(provider)
      if (!models.some(row => row.id === model)) {
        errors.push(`${provider}/${model} is absent from the live model catalog`)
        continue
      }
      const info = await llm.resolveModelInfo(provider, model)
      const supported = new Set((info?.reasoning?.efforts || []).map(row => row.id))
      const reasoningEffort = EFFORT_PRIORITY.find(value => supported.has(value))
      if (!reasoningEffort) {
        errors.push(`${provider}/${model} supports none of max/xhigh/high/medium/low/off reasoning`)
        continue
      }
      const resolved = await llm.resolveCallConfig({ provider, model, reasoningEffort })
      const actual = modelIdentity(resolved)
      if (!actual || actual.provider !== provider || actual.model !== model || resolved.reasoningEffort !== reasoningEffort) {
        errors.push(`${provider}/${model} did not resolve to the requested route and reasoning depth`)
        continue
      }
      routes.push({ provider, model, reasoningEffort })
    } catch (error) {
      errors.push(`${provider}/${model}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { routes, errors }
}

function routeKey(route) {
  return `${route.provider}\u0000${route.model}\u0000${route.reasoningEffort}`
}

async function routePool(ctx, catalog, candidates = []) {
  const available = new Set(catalog.map(provider => provider.id))
  return (await Promise.all(candidates.filter(([provider]) => available.has(provider))
    .map(([provider, model]) => findRoutes(ctx, [provider], model)))).flatMap(result => result.routes)
}

function orderedFallbackRoutes(pool, primary) {
  const seen = new Set([routeKey(primary)])
  return pool.filter(route => {
    const key = routeKey(route)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function fallbackCandidates(settings) {
  if (!Array.isArray(settings?.routePool)) return []
  return settings.routePool.map(entry => {
    const slash = entry.indexOf('/')
    return [entry.slice(0, slash), entry.slice(slash + 1)]
  })
}

function fallbackFields(fallbackRoutes) {
  const fallback = fallbackRoutes[0]
  return {
    fallbackProvider: fallback?.provider || '',
    fallbackModel: fallback?.model || '',
    fallbackReasoningEffort: fallback?.reasoningEffort || '',
    fallbackRoutes,
  }
}

async function chooseRoutePlan(ctx, catalog, settings) {
  if (settings.reviewProvider && !settings.reviewModel) {
    throw new TypeError('已指定审查供应商，请同时选择一个模型；系统不会猜测供应商默认模型。')
  }
  if (!settings.reviewProvider && settings.reviewModel) {
    throw new TypeError('已指定审查模型，请同时选择审查供应商。')
  }
  const configuredPool = await routePool(ctx, catalog, fallbackCandidates(settings))
  let primary
  let fallbackReason = ''
  if (settings.reviewProvider) {
    const primaryResult = await findRoutes(ctx, [settings.reviewProvider], settings.reviewModel)
    primary = primaryResult.routes[0]
    if (!primary) throw new Error(`审查模型不可用；所选 ${settings.reviewProvider}/${settings.reviewModel} 没有支持 max/xhigh/high/medium/low/off 的可用路由。`)
  } else {
    if (configuredPool.length === 0) {
      throw new Error('尚未配置审查模型；请在设置中选择审查供应商与模型，或填写自动重跑兜底路由池。')
    }
    primary = configuredPool[0]
    fallbackReason = `未指定首选模型，使用配置的路由池首选 ${primary.provider}/${primary.model} (${primary.reasoningEffort})。`
  }
  return {
    ...primary,
    ...fallbackFields(orderedFallbackRoutes(configuredPool, primary)),
    fallbackReason,
  }
}

function reviewPresetOf(review) {
  return typeof review?.preset === 'string' && review.preset.trim() ? review.preset.trim() : REVIEW_PRESET
}

async function availablePresets(ctx) {
  const presets = hostService(ctx, 'agentPresets')
  if (typeof presets?.list !== 'function') return []
  try {
    const rows = await withTimeout(presets.list(), PRESET_LIST_TIMEOUT_MS, 'agentPresets.list')
    if (!Array.isArray(rows)) return []
    return rows
      .filter(row => row && typeof row.id === 'string' && row.id)
      .map(row => ({
        id: row.id,
        name: typeof row.name === 'string' && row.name ? row.name : row.id,
        description: typeof row.description === 'string' ? row.description : '',
      }))
  } catch (error) {
    ctx.logger?.warn?.(`session-collab: agentPresets.list failed: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

async function resolveReviewPreset(ctx, preferred) {
  const presets = hostService(ctx, 'agentPresets')
  if (typeof presets?.resolve !== 'function') throw new Error('DSH agentPresets service is unavailable')
  const wanted = typeof preferred === 'string' && preferred.trim() ? preferred.trim() : REVIEW_PRESET
  const candidates = [wanted]
  if (!candidates.includes(FALLBACK_REVIEW_PRESET)) candidates.push(FALLBACK_REVIEW_PRESET)
  for (const id of candidates) {
    try {
      const result = await presets.resolve(id)
      if (result && result.id === id && !result.broken) return id
    } catch {}
  }
  throw new Error(`review preset ${wanted} is unavailable and no ${FALLBACK_REVIEW_PRESET} fallback exists`)
}

function workspaceRegistry(ctx) {
  const registry = hostService(ctx, 'workspaceRegistry')
  if (!registry || typeof registry.resolveByPath !== 'function') throw new Error('DSH workspaceRegistry is unavailable')
  return registry
}

async function resolveSessionAgent(controller, id) {
  const result = await controller.resolveAgent(id)
  if (result?.error) return { error: result.error }
  if (!result?.agent) throw new Error(`sessionController.resolveAgent(${id}) returned an invalid result`)
  return { agent: result.agent }
}

function resolutionError(error) {
  return Object.assign(new Error(error?.message || `sessionController.resolveAgent failed: ${String(error)}`), {
    rpcCode: error?.code,
  })
}

async function assertLiveReviewAgent(ctx, id, review, agent) {
  if (!agent || agent.id !== id || typeof agent.followup !== 'function') {
    throw new Error(`sessionController.resolveAgent(${id}) returned no live review agent`)
  }
  const presets = hostService(ctx, 'agentPresets')
  const actualPreset = typeof presets?.composedPreset === 'function' ? presets.composedPreset(agent.ctx) : undefined
  const expectedPreset = reviewPresetOf(review)
  if (actualPreset !== expectedPreset || review?.preset !== expectedPreset) {
    throw new Error(`review session ${id} is not physically mounted with ${expectedPreset}`)
  }
  const registry = workspaceRegistry(ctx)
  if (review.workspaceId === null) {
    const assigned = registry.list().some(workspace => workspace.sessionIds.includes(id))
    if (assigned || agent.session?.header?.cwd !== review.workspace) throw new Error(`review session ${id} no longer has its verified unassigned workspace identity`)
  } else {
    const workspace = typeof review.workspaceId === 'string' ? registry.get(review.workspaceId) : await registry.resolveByPath(review.workspace)
    const workspaces = typeof registry.list === 'function' ? registry.list() : []
    const conflicting = workspaces.find(other => other && other.id !== workspace?.id && Array.isArray(other.sessionIds) && other.sessionIds.includes(id))
    const memberOfWorkspace = workspace && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(id)
    let cwdMatchesWorkspace = false
    if (!memberOfWorkspace && !conflicting && workspace && agent.session?.header?.cwd) {
      const cwdWorkspace = await registry.resolveByPath(agent.session.header.cwd)
      cwdMatchesWorkspace = !!cwdWorkspace && cwdWorkspace.id === workspace.id && workspace.path === review.workspace
    }
    if (!workspace || workspace.path !== review.workspace || conflicting || (!memberOfWorkspace && !cwdMatchesWorkspace)) {
      throw new Error(`review session ${id} is not attached to workspace ${review.workspace}`)
    }
  }
  return agent
}

export async function verifyReviewSession(ctx, id, review) {
  const controller = hostService(ctx, 'sessionController')
  if (typeof controller?.resolveAgent !== 'function') throw new Error('DSH sessionController.resolveAgent is unavailable')
  const result = await resolveSessionAgent(controller, id)
  if (result.error) throw resolutionError(result.error)
  return assertLiveReviewAgent(ctx, id, review, result.agent)
}

async function applyModelSelection(ctx, agent, route) {
  const llm = hostService(ctx, 'llm')
  if (typeof llm?.resolveCallConfig !== 'function') throw new Error('DSH llm.resolveCallConfig is unavailable')
  const resolved = await llm.resolveCallConfig({
    provider: route.provider,
    model: route.model,
    reasoningEffort: route.reasoningEffort,
  })
  const exact = modelIdentity(resolved)
  if (!exact || exact.provider !== route.provider || exact.model !== route.model
    || resolved.reasoningEffort !== route.reasoningEffort) {
    throw new Error('review model configuration did not resolve to the selected provider, model, and reasoning depth')
  }
  if (typeof agent?.model?.select !== 'function' || typeof agent?.model?.current !== 'function') {
    throw new Error('review Agent does not expose session-local model selection')
  }
  agent.model.select({ provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort })
  const actual = agent.model.current()
  if (actual?.provider !== route.provider || actual?.model !== route.model
    || actual?.reasoningEffort !== route.reasoningEffort) {
    throw new Error('review Agent did not retain the selected model and reasoning depth')
  }
}

async function resolveRoleModelRoute(ctx, route) {
  const llm = hostService(ctx, 'llm')
  if (typeof llm?.listModels !== 'function' || typeof llm?.resolveModelInfo !== 'function' || typeof llm?.resolveCallConfig !== 'function') {
    throw new Error('DSH model catalog APIs are unavailable for the role model route')
  }
  const candidates = []
  const seen = new Set()
  const push = candidate => {
    if (!candidate?.provider || !candidate?.model) return
    const key = `${candidate.provider}\u0000${candidate.model}\u0000${candidate.reasoningEffort ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(candidate)
  }
  if (route.provider && route.model) push({ provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) })
  for (const candidate of route.routePool || []) push(candidate)
  for (const candidate of route.fallback || []) push(candidate)
  if (!candidates.length) throw new Error('role modelRoute has no candidates')
  const errors = []
  for (const candidate of candidates) {
    try {
      const models = await llm.listModels(candidate.provider)
      if (!Array.isArray(models) || !models.some(row => row.id === candidate.model)) {
        errors.push(`${candidate.provider}/${candidate.model} is absent from the live model catalog`)
        continue
      }
      const info = await llm.resolveModelInfo(candidate.provider, candidate.model)
      const supported = new Set((info?.reasoning?.efforts || []).map(row => row.id))
      const effort = candidate.reasoningEffort || EFFORT_PRIORITY.find(value => supported.has(value))
      if (!effort || !supported.has(effort)) {
        errors.push(`${candidate.provider}/${candidate.model} does not support ${candidate.reasoningEffort || 'a known reasoning depth'}`)
        continue
      }
      const resolved = await llm.resolveCallConfig({ provider: candidate.provider, model: candidate.model, reasoningEffort: effort })
      const exact = modelIdentity(resolved)
      if (!exact || exact.provider !== candidate.provider || exact.model !== candidate.model || resolved.reasoningEffort !== effort) {
        errors.push(`${candidate.provider}/${candidate.model} did not resolve exactly at ${effort}`)
        continue
      }
      return { provider: candidate.provider, model: candidate.model, reasoningEffort: effort }
    } catch (error) {
      errors.push(`${candidate.provider}/${candidate.model}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`角色模型路由不可用：${errors.join('；')}`)
}

function sameSelection(left, right) {
  return Boolean(left && right && left.provider === right.provider && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort)
}

async function availableLiveRoute(llm, selection) {
  if (!selection?.provider || !selection?.model || !EFFORT_PRIORITY.includes(selection.reasoningEffort)) return undefined
  const candidate = { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort }
  try {
    const resolved = await llm.resolveCallConfig(candidate)
    const exact = modelIdentity(resolved)
    if (!exact || exact.provider !== candidate.provider || exact.model !== candidate.model
      || resolved.reasoningEffort !== candidate.reasoningEffort) return undefined
    return candidate
  } catch {
    return undefined
  }
}

export async function acquireReviewAgent(ctx, id, review, config) {
  const agent = await verifyReviewSession(ctx, id, review)
  let route = { provider: review?.provider, model: review?.model, reasoningEffort: review?.reasoningEffort }
  if (!route.provider || !route.model || !EFFORT_PRIORITY.includes(route.reasoningEffort)) {
    throw new Error('review record has no verified provider, model, and supported reasoning depth')
  }
  const llm = hostService(ctx, 'llm')
  // 后续唤醒时如果会话已有可用且完整的模型选择（例如用户手动切到可用路由），
  // 沿用该选择并同步回任务记录，不再强行切回已失效的旧主路由。
  const live = await availableLiveRoute(llm, agent.model?.current?.())
  if (live && !sameSelection(live, route)) {
    route = live
    if (review && typeof review === 'object') {
      review.provider = live.provider
      review.model = live.model
      review.reasoningEffort = live.reasoningEffort
    }
  }
  const resolved = await llm.resolveCallConfig(route)
  const exact = modelIdentity(resolved)
  if (!exact || exact.provider !== route.provider || exact.model !== route.model
    || resolved.reasoningEffort !== route.reasoningEffort) {
    throw new Error('persisted review model route is no longer available')
  }
  const current = agent.model?.current?.()
  if (!sameSelection(current, route)) {
    try {
      await applyModelSelection(ctx, agent, route)
    } catch (error) {
      const after = agent.model?.current?.()
      if (!FLOATING_SESSION_APPEND.test(String(error?.message || error)) || !sameSelection(after, route)) throw error
      ctx.logger?.warn?.(`review session ${id} could not persist its model selection (${error.message}); using its live route ${after.provider}/${after.model}`)
    }
  }
  let effective
  if (config === undefined) {
    // Without config we must not read the host's real reviews.json; only the safe defaults apply.
    effective = resolveSessionRuntime('review', DEFAULT_REVIEW_SETTINGS)
    ctx.logger?.warn?.(`session-collab: sessionRuntime missing for ${id}; falling back to current settings`)
  } else {
    const state = await loadReviewState({ ...config, logger: config.logger || ctx.logger })
    const record = state.requests.filter(row => row && row.sessionId === id && row.status === 'delegated').at(-1)
    if (isCompleteSessionRuntime(record?.sessionRuntime)) {
      effective = record.sessionRuntime
    } else {
      const roleId = record ? (record.origin === 'spawn' ? (record.collabRoleId || 'review') : 'review') : 'review'
      effective = resolveSessionRuntime(roleId, state.settings)
      ctx.logger?.warn?.(`session-collab: sessionRuntime missing for ${id}; falling back to current settings`)
    }
  }
  await applySessionRuntimeMode(ctx, agent, id, effective)
  return agent
}

function requestFingerprint(args, sourceSessionId) {
  return createHash('sha256').update(JSON.stringify({
    sourceSessionId,
    task: args.task,
    acceptance: args.acceptance,
    repoPath: typeof args.repoPath === 'string' ? args.repoPath.trim() : '',
  })).digest('hex')
}

function explicitModelRouteMatchesSnapshot(route, snapshot) {
  if (!route || !snapshot || typeof snapshot.provider !== 'string' || typeof snapshot.model !== 'string') return false
  const candidates = []
  if (route.provider && route.model) candidates.push({ provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) })
  for (const candidate of [...(route.routePool || []), ...(route.fallback || [])]) {
    if (candidate?.provider && candidate?.model) candidates.push(candidate)
  }
  return candidates.some(candidate => candidate.provider === snapshot.provider && candidate.model === snapshot.model
    && (!candidate.reasoningEffort || candidate.reasoningEffort === snapshot.reasoningEffort))
}

function spawnRequestFingerprint(args, sourceSessionId, access) {
  if (args.collabRoleId === 'review' && access.accessMode === 'read' && access.writeScopes.length === 0 && !args.modelRoute && args.roleTag === undefined) {
    return requestFingerprint({ task: args.task, acceptance: args.acceptance, repoPath: args.repoPath }, sourceSessionId)
  }
  return createHash('sha256').update(JSON.stringify({
    kind: 'collab-spawn-v1',
    sourceSessionId,
    collabRoleId: args.collabRoleId,
    ...(args.modelRoute ? { modelRoute: args.modelRoute } : {}),
    ...(args.roleTag !== undefined ? { roleTag: args.roleTag } : {}),
    task: args.task,
    acceptance: args.acceptance,
    repoPath: typeof args.repoPath === 'string' ? args.repoPath.trim() : '',
    accessMode: access.accessMode,
    writeScopes: access.writeScopes,
  })).digest('hex')
}

function requestRecord(state, requesterId, requestId) {
  return state.requests.find(row => row.requesterId === requesterId && row.requestId === requestId)
}

export function createReviewService(ctx, config = {}, service, archiver) {
  const settingsConfig = { ...config, logger: config.logger || ctx.logger }

  async function assertRequesterNotCollaborator(requesterId) {
    const tasks = await service?.store?.list?.()
    if (Array.isArray(tasks) && tasks.some(task => task.targetSessionId === requesterId)) {
      throw Object.assign(new Error('collaborator sessions cannot create or delegate other collaboration tasks'), { rpcCode: 'COLLAB_RECURSIVE_FORBIDDEN', code: 'COLLAB_RECURSIVE_FORBIDDEN' })
    }
  }

  async function persistSessionRuntime(record, roleId) {
    if (isCompleteSessionRuntime(record.sessionRuntime)) return record.sessionRuntime
    const snapshot = sessionRuntimeSnapshot(roleId, await loadSettings(settingsConfig))
    record.sessionRuntime = snapshot
    try {
      await updateReviewState(settingsConfig, next => {
        const stored = requestRecord(next, record.requesterId, record.requestId)
        if (!stored) return false
        if (!isCompleteSessionRuntime(stored.sessionRuntime)) stored.sessionRuntime = snapshot
        return true
      })
    } catch (error) {
      ctx.logger?.warn?.(`session-collab: sessionRuntime could not be persisted for ${record.sessionId}: ${error?.message || error}`)
    }
    return snapshot
  }

  function failureText(error) {
    return error instanceof Error ? `${error.name || 'Error'}: ${error.message}` : String(error)
  }

  async function getSettings() {
    const started = Date.now()
    const [settingsResult, providersResult, presetsResult] = await Promise.allSettled([
      loadSettings(settingsConfig), providerCatalog(ctx), availablePresets(ctx),
    ])
    for (const [label, result] of [['settings', settingsResult], ['providers', providersResult], ['presets', presetsResult]]) {
      if (result.status === 'rejected') {
        ctx.logger?.warn?.(`session-collab: getSettings ${label} failed: ${failureText(result.reason)}`)
      }
    }
    if (settingsResult.status !== 'fulfilled') throw settingsResult.reason
    const providers = providersResult.status === 'fulfilled' ? providersResult.value : []
    const presets = presetsResult.status === 'fulfilled' ? presetsResult.value : []
    const elapsed = Date.now() - started
    if (elapsed >= 2500) {
      ctx.logger?.warn?.(`session-collab: getSettings slow ${elapsed}ms settings=ok providers=${providers.length} presets=${presets.length}`)
    }
    return { settings: settingsResult.value, providers, presets, version: currentPluginVersion() }
  }

  async function updateSettings(patch) {
    const [settingsResult, providersResult, presetsResult] = await Promise.allSettled([
      saveSettings(settingsConfig, patch), providerCatalog(ctx), availablePresets(ctx),
    ])
    if (settingsResult.status !== 'fulfilled') {
      ctx.logger?.warn?.(`session-collab: updateSettings save failed: ${failureText(settingsResult.reason)}`)
      throw settingsResult.reason
    }
    for (const [label, result] of [['providers', providersResult], ['presets', presetsResult]]) {
      if (result.status === 'rejected') {
        ctx.logger?.warn?.(`session-collab: updateSettings ${label} failed: ${failureText(result.reason)}`)
      }
    }
    const result = {
      settings: settingsResult.value,
      providers: providersResult.status === 'fulfilled' ? providersResult.value : [],
      presets: presetsResult.status === 'fulfilled' ? presetsResult.value : [],
      version: currentPluginVersion(),
    }
    service?.setAutonomyPolicy?.(result.settings)
    return result
  }

  async function continueSpawn(record, { task, acceptance, requestId, roleTag }, exec) {
    const effectiveRoleTag = inputRoleTag(roleTag === undefined ? record.roleTag : roleTag)
    const role = { id: record.collabRoleId, label: record.roleLabel || record.collabRoleId, titlePrefix: record.titlePrefix || '同砚·协作：', defaultAgentPreset: record.preset || 'standard', policy: record.rolePolicy }
    const requesterId = record.requesterId
    const controller = hostService(ctx, 'sessionController')
    if (typeof controller?.create !== 'function' || typeof controller?.resolveAgent !== 'function') {
      throw new Error('DSH sessionController create/resolveAgent APIs are unavailable')
    }
    let effectivePreset = record.agentPresetId || record.preset
    if (!effectivePreset) {
      effectivePreset = await resolveReviewPreset(ctx, role.defaultAgentPreset)
      record.preset = effectivePreset
      record.agentPresetId = effectivePreset
      await updateReviewState(settingsConfig, next => {
        const stored = requestRecord(next, requesterId, requestId)
        if (!stored) return false
        stored.preset = effectivePreset
        stored.agentPresetId = effectivePreset
        return true
      })
    }
    const resolved = await resolveSessionAgent(controller, record.sessionId)
    if (resolved.error && resolved.error.code !== 'session/not-found') throw resolutionError(resolved.error)
    let targetAgent = resolved.agent
    if (!resolved.agent) {
      let candidateRegistered = false
      if (archiver !== undefined) {
        if (typeof archiver?.registerCreatedCandidate !== 'function'
          || typeof archiver?.confirmCreatedCandidate !== 'function'
          || typeof archiver?.discardCreatedCandidate !== 'function') {
          throw new Error('review archive candidate API is incomplete')
        }
        try {
          candidateRegistered = await archiver.registerCreatedCandidate(record.sessionId) === true
        } catch (error) {
          ctx.logger?.warn?.(`session-collab: collaboration observer setup failed for ${record.sessionId}: ${error?.message || error}`)
          throw new Error(`collaboration source observer did not become ready for ${record.sessionId}`, { cause: error })
        }
        if (!candidateRegistered) throw new Error(`collaboration source observer did not become ready for ${record.sessionId}`)
      }
      try {
        const created = await controller.create({
          sessionId: record.sessionId,
          ...(record.workspaceId === null ? { cwd: record.workspace } : { workspaceId: record.workspaceId }),
          agentPreset: effectivePreset,
        })
        if (created?.sessionId !== record.sessionId || created.agentPreset !== effectivePreset) {
          throw new Error(`sessionController.create did not confirm the requested ${effectivePreset} collaboration session`)
        }
        const again = await resolveSessionAgent(controller, record.sessionId)
        if (again.error) throw resolutionError(again.error)
        if (!again.agent) throw new Error(`collaboration session ${record.sessionId} could not be resolved`)
        targetAgent = again.agent
        if (candidateRegistered && typeof archiver?.confirmCreatedCandidate === 'function') {
          await archiver.confirmCreatedCandidate(record.sessionId)
        }
      } catch (error) {
        if (candidateRegistered && typeof archiver?.discardCreatedCandidate === 'function') {
          try {
            await archiver.discardCreatedCandidate(record.sessionId)
          } catch (discardError) {
            ctx.logger?.warn?.(`session-collab: collaboration observer cleanup failed for ${record.sessionId}: ${discardError?.message || discardError}`)
          }
        }
        throw error
      }
    }
    if (record.modelRoute) await applyModelSelection(ctx, targetAgent, record.modelRoute)
    else {
      try {
        const current = targetAgent?.model?.current?.()
        if (current && typeof current.provider === 'string' && current.provider && typeof current.model === 'string' && current.model
          && EFFORT_PRIORITY.includes(current.reasoningEffort)) {
          record.modelRoute = { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort }
          record.modelRouteExplicit = false
          await updateReviewState(settingsConfig, next => {
            const stored = requestRecord(next, requesterId, requestId)
            if (!stored) return false
            stored.modelRoute = record.modelRoute
            stored.modelRouteExplicit = false
            return true
          })
        }
      } catch {}
    }
    const effectiveRuntime = await persistSessionRuntime(record, record.collabRoleId || 'review')
    await applySessionRuntimeMode(ctx, targetAgent, record.sessionId, effectiveRuntime)
    await applyReviewSessionTitle(ctx, controller, record.sessionId, record.sessionTitle)
    await service.initialize?.()

    const delegation = service?.tools?.delegate
    if (typeof delegation !== 'function') throw new Error('service.tools.delegate is unavailable')
    const receipt = await delegation.call(service.tools, {
      targetSessionId: record.sessionId,
      repoPath: record.repoPath,
      task,
      acceptance,
      accessMode: record.accessMode,
      writeScopes: record.writeScopes,
      requestId,
      ...(effectiveRoleTag !== undefined ? { roleTag: effectiveRoleTag } : {}),
    }, exec, undefined, {
      metadata: {
        origin: 'spawn',
        collabRoleId: role.id,
        roleLabel: role.label,
        titlePrefix: role.titlePrefix,
        agentPresetId: effectivePreset,
        ...(record.rolePolicy ? { rolePolicy: record.rolePolicy } : {}),
        ...(record.modelRoute ? { modelRoute: record.modelRoute } : {}),
      },
    })
    if (!receipt || typeof receipt.taskId !== 'string' || typeof receipt.status !== 'string') {
      throw new Error('collaboration delegate returned an incomplete task receipt')
    }
    const result = {
      ...receipt,
      repoPath: record.repoPath,
      sessionId: record.sessionId,
      targetSessionId: record.sessionId,
      collabRoleId: role.id,
      roleLabel: role.label,
      titlePrefix: role.titlePrefix,
      accessMode: record.accessMode,
      writeScopes: record.writeScopes,
      agentPresetId: effectivePreset,
      ...(effectiveRoleTag !== undefined ? { roleTag: effectiveRoleTag } : {}),
      ...(record.modelRoute ? { modelRoute: record.modelRoute } : {}),
      duplicateRequest: Boolean(receipt.duplicateRequest),
    }
    await updateReviewState(settingsConfig, next => {
      const stored = requestRecord(next, requesterId, requestId)
      if (!stored) throw new Error('collaboration request record disappeared before receipt persistence')
      stored.status = 'delegated'
      stored.receipt = result
      stored.updatedAt = new Date().toISOString()
      return result
    })
    return result
  }

  async function create(args, exec) {
    const requesterId = inputText(exec?.agent?.id, 'exec.agent.id', 256)
    await assertRequesterNotCollaborator(requesterId)
    const sourceSessionId = inputText(args?.sourceSessionId || requesterId, 'sourceSessionId', 256)
    if (sourceSessionId !== requesterId) throw new TypeError('sourceSessionId must match the calling DSH session')
    const task = inputText(args?.task, 'task')
    const acceptance = inputText(args?.acceptance, 'acceptance')
    const suppliedRequestId = typeof args?.requestId === 'string' ? args.requestId.trim() : ''
    if (suppliedRequestId.length > 160) throw new RangeError('requestId exceeds 160 characters')
    const requestId = suppliedRequestId || randomUUID()
    const fingerprint = requestFingerprint({ ...args, task, acceptance }, sourceSessionId)
    const lockKey = `${requesterId}\u0000${requestId}`

    return requestLock(lockKey, async () => {
      await service?.assertAutonomyBudget?.({ requestId }, exec)
      let state = await loadReviewState(settingsConfig)
      let record = requestRecord(state, requesterId, requestId)
      if (record && record.fingerprint !== fingerprint) {
        throw new Error('requestId was already used for a different review request')
      }
      if (record?.receipt) {
        if (archiver !== undefined) {
          if (typeof archiver.restore !== 'function') throw new Error('review archive restore API is unavailable')
          await archiver.restore(record.sessionId)
        }
        await persistSessionRuntime(record, record.origin === 'spawn' ? (record.collabRoleId || 'review') : 'review')
        return { ...record.receipt, duplicateRequest: true }
      }
      if (record && record.origin === 'spawn') {
        return continueSpawn(record, { task, acceptance, requestId }, exec)
      }
      if (record && !record.sessionTitle) {
        record.sessionTitle = reviewSessionTitle(await sourceSessionTitle(ctx, sourceSessionId), sourceSessionId, record.review?.repoPath)
        await updateReviewState(settingsConfig, next => {
          const stored = requestRecord(next, requesterId, requestId)
          if (!stored || stored.sessionTitle) return false
          stored.sessionTitle = record.sessionTitle
          return true
        })
      }

      if (!record) {
        const settings = await loadSettings(settingsConfig)
        const workspace = await resolveReviewWorkspace(ctx, { ...args, sourceSessionId }, settings, exec)
        const catalog = await providerCatalog(ctx)
        const route = await chooseRoutePlan(ctx, catalog, settings)
        const sessionTitle = reviewSessionTitle(await sourceSessionTitle(ctx, sourceSessionId), sourceSessionId, workspace.repoPath)
        const preset = await resolveReviewPreset(ctx, settings.reviewPreset)
        const review = {
          workspace: workspace.workspace,
          workspaceId: workspace.workspaceId,
          repoPath: workspace.repoPath,
          workspaceReason: workspace.workspaceReason,
          provider: route.provider,
          model: route.model,
          reasoningEffort: route.reasoningEffort,
          fallbackProvider: route.fallbackProvider,
          fallbackModel: route.fallbackModel,
          fallbackReasoningEffort: route.fallbackReasoningEffort,
          fallbackReason: route.fallbackReason,
          fallbackRoutes: route.fallbackRoutes,
          preset,
        }
        record = {
          requesterId,
          requestId,
          fingerprint,
          sessionId: `session-${randomUUID()}`,
          workspaceId: workspace.workspaceId,
          review,
          sessionTitle,
          sessionRuntime: sessionRuntimeSnapshot('review', settings),
          status: 'creating',
          createdAt: new Date().toISOString(),
        }
        await updateReviewState(settingsConfig, next => {
          const raced = requestRecord(next, requesterId, requestId)
          if (raced) throw new Error('review request reservation changed unexpectedly')
          next.requests.push(record)
          return true
        })
      }

      const controller = hostService(ctx, 'sessionController')
      if (typeof controller?.create !== 'function' || typeof controller?.resolveAgent !== 'function') {
        throw new Error('DSH sessionController create/resolveAgent APIs are unavailable')
      }
      const effectivePreset = await resolveReviewPreset(ctx, reviewPresetOf(record.review))
      if (record.review.preset !== effectivePreset) {
        record.review = { ...record.review, preset: effectivePreset }
        await updateReviewState(settingsConfig, next => {
          const stored = requestRecord(next, requesterId, requestId)
          if (!stored) return false
          stored.review = { ...stored.review, preset: effectivePreset }
          return true
        })
      }
      let agent
      const resolved = await resolveSessionAgent(controller, record.sessionId)
      if (resolved.error && resolved.error.code !== 'session/not-found') throw resolutionError(resolved.error)
      if (resolved.agent) {
        agent = await assertLiveReviewAgent(ctx, record.sessionId, record.review, resolved.agent)
      } else {
        let candidateRegistered = false
        if (archiver !== undefined) {
          if (!archiver || typeof archiver.registerCreatedCandidate !== 'function'
            || typeof archiver.confirmCreatedCandidate !== 'function'
            || typeof archiver.discardCreatedCandidate !== 'function') {
            throw new Error('review archive candidate API is incomplete')
          }
          try {
            candidateRegistered = await archiver.registerCreatedCandidate(record.sessionId) === true
          } catch (error) {
            ctx.logger?.warn?.(`session-collab: review observer setup failed for ${record.sessionId}: ${error?.message || error}`)
            throw new Error(`review source observer did not become ready for ${record.sessionId}`, { cause: error })
          }
          if (!candidateRegistered) throw new Error(`review source observer did not become ready for ${record.sessionId}`)
        }
        try {
          const created = await controller.create({ sessionId: record.sessionId, ...(record.workspaceId === null ? { cwd: record.review.workspace } : { workspaceId: record.workspaceId }), agentPreset: effectivePreset })
          if (created?.sessionId !== record.sessionId || created.agentPreset !== effectivePreset) {
            throw new Error(`sessionController.create did not confirm the requested ${effectivePreset} review session`)
          }
          agent = await verifyReviewSession(ctx, record.sessionId, record.review)
          if (candidateRegistered && typeof archiver?.confirmCreatedCandidate === 'function') {
            await archiver.confirmCreatedCandidate(record.sessionId)
          }
        } catch (error) {
          if (candidateRegistered && typeof archiver?.discardCreatedCandidate === 'function') {
            try {
              await archiver.discardCreatedCandidate(record.sessionId)
            } catch (discardError) {
              ctx.logger?.warn?.(`session-collab: review observer cleanup failed for ${record.sessionId}: ${discardError?.message || discardError}`)
            }
          }
          throw error
        }
      }
      await applyReviewSessionTitle(ctx, controller, record.sessionId, record.sessionTitle)
      const effectiveRuntime = await persistSessionRuntime(record, 'review')
      await applySessionRuntimeMode(ctx, agent, record.sessionId, effectiveRuntime)
      await service.initialize?.()
      const previous = service.store && (await service.store.list()).find(row => row.requesterId === requesterId && row.requestId === requestId)
      if (previous) record.review = previous.review || record.review
      else await applyModelSelection(ctx, agent, record.review)

      const delegation = service?.tools?.delegate
      if (typeof delegation !== 'function') throw new Error('service.tools.delegate is unavailable')
      const receipt = await delegation.call(service.tools, {
        targetSessionId: record.sessionId,
        repoPath: record.review.repoPath || record.review.workspace,
        task,
        acceptance,
        accessMode: 'read',
        writeScopes: [],
        requestId,
      }, exec, record.review)
      if (!receipt || typeof receipt.taskId !== 'string' || typeof receipt.status !== 'string') {
        throw new Error('review delegate returned an incomplete task receipt')
      }
      const result = {
        ...receipt,
        repoPath: record.review.repoPath || record.review.workspace,
        review: record.review,
        duplicateRequest: Boolean(receipt.duplicateRequest),
      }
      await updateReviewState(settingsConfig, next => {
        const stored = requestRecord(next, requesterId, requestId)
        if (!stored) throw new Error('review request record disappeared before receipt persistence')
        stored.status = 'delegated'
        stored.receipt = result
        stored.updatedAt = new Date().toISOString()
        return result
      })
      if (archiver && typeof archiver.archiveNow === 'function') {
        const archivedIds = hostService(ctx, 'workspaceRegistry')?.archivedSessionIds
        const archived = new Set(Array.isArray(archivedIds) ? archivedIds : [])
        for (const previous of state.requests) {
          if (!previous || previous.sessionId === record.sessionId || previous.requesterId !== requesterId
            || previous.status !== 'delegated' || archived.has(previous.sessionId)) continue
          try {
            await archiver.archiveNow(previous.sessionId)
          } catch (error) {
            ctx.logger?.warn?.(`session-collab: previous review session ${previous.sessionId} could not be archived immediately: ${error?.message || error}`)
          }
        }
      }
      return result
    })
  }

  async function spawn(args, exec) {
    const requesterId = inputText(exec?.agent?.id, 'exec.agent.id', 256)
    await assertRequesterNotCollaborator(requesterId)
    const sourceSessionId = inputText(args?.sourceSessionId || requesterId, 'sourceSessionId', 256)
    if (sourceSessionId !== requesterId) throw new TypeError('sourceSessionId must match the calling DSH session')
    const task = inputText(args?.task, 'task')
    const acceptance = inputText(args?.acceptance, 'acceptance')
    const roleTag = inputRoleTag(args?.roleTag)
    const suppliedRequestId = typeof args?.requestId === 'string' ? args.requestId.trim() : ''
    if (suppliedRequestId.length > 160) throw new RangeError('requestId exceeds 160 characters')
    const requestId = suppliedRequestId || randomUUID()
    const lockKey = `${requesterId}\u0000${requestId}`
    let resumeLegacy = false
    const outcome = await requestLock(lockKey, async () => {
      await service?.assertAutonomyBudget?.({ requestId }, exec)
      let state = await loadReviewState(settingsConfig)
      let record = requestRecord(state, requesterId, requestId)
      if (record) {
        const recordRoleId = record.collabRoleId || 'review'
        if (args?.collabRoleId !== recordRoleId) {
          throw new Error('requestId was already used for a different collaboration request')
        }
        if (record.modelRouteExplicit === true && args?.modelRoute === undefined) {
          throw new Error('requestId was already used for a different collaboration request')
        }
        let recordAccess
        let recordExplicitRoute
        try {
          const mode = args?.accessMode === undefined ? (record.accessMode ?? 'read') : args.accessMode
          const scopes = args?.writeScopes === undefined
            ? (args?.accessMode === undefined ? (record.writeScopes ?? []) : [])
            : args.writeScopes
          recordAccess = normalizeAccessControl(mode, scopes)
          recordExplicitRoute = args?.modelRoute === undefined ? undefined : normalizeModelRoute(args.modelRoute)
        } catch (error) {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { rpcCode: 'invalid-input' })
        }
        const recordFingerprint = spawnRequestFingerprint({ ...args, collabRoleId: recordRoleId, modelRoute: recordExplicitRoute, task, acceptance, roleTag }, sourceSessionId, recordAccess)
        if (record.fingerprint !== recordFingerprint) {
          const legacyFingerprint = spawnRequestFingerprint({ ...args, collabRoleId: recordRoleId, modelRoute: undefined, task, acceptance, roleTag }, sourceSessionId, recordAccess)
          const legacyCompatible = recordRoleId === 'review' && recordAccess.accessMode === 'read' && recordAccess.writeScopes.length === 0
            && recordExplicitRoute && record.modelRoute && record.fingerprint === legacyFingerprint
            && explicitModelRouteMatchesSnapshot(recordExplicitRoute, record.modelRoute)
          if (!legacyCompatible) throw new Error('requestId was already used for a different collaboration request')
        }
        if (record.receipt) {
          if (record.accessMode !== 'write' && archiver !== undefined) {
            if (typeof archiver.restore !== 'function') throw new Error('review archive restore API is unavailable')
            await archiver.restore(record.sessionId)
          }
          await persistSessionRuntime(record, record.collabRoleId || 'review')
          return { ...record.receipt, ...(record.roleTag !== undefined ? { roleTag: record.roleTag } : {}), duplicateRequest: true }
        }
        if (record.origin !== 'spawn') {
          resumeLegacy = true
          return null
        }
        return continueSpawn(record, { task, acceptance, requestId, roleTag }, exec)
      }
      const collabRoleId = typeof args?.collabRoleId === 'string' ? args.collabRoleId.trim() : ''
      if (collabRoleId.startsWith('custom.') && service?.effectiveModules?.roleManager === false) {
        throw Object.assign(new Error('角色管理模块已禁用。'), { rpcCode: 'ROLE_MANAGER_DISABLED' })
      }

      let role
      let access
      let explicitModelRoute
      let requestedModelRoute
      let resolvedModelRoute
      let fingerprint
      const spawnSettings = await loadSettings(settingsConfig)
      try {
        role = await resolveConfiguredCollabRole(config, args?.collabRoleId)
        if (!role.custom && spawnSettings.roleDefaultAccessModes?.[role.id]) {
          role = { ...role, defaultAccessMode: spawnSettings.roleDefaultAccessModes[role.id] }
        }
        if (!role.custom && spawnSettings.roleModelRoutes?.[role.id]) {
          role = { ...role, modelRoute: spawnSettings.roleModelRoutes[role.id] }
        }
        access = resolveCollabRoleAccess(role, { accessMode: args?.accessMode, writeScopes: args?.writeScopes, repoPath: args?.repoPath })
        explicitModelRoute = args?.modelRoute === undefined ? undefined : normalizeModelRoute(args.modelRoute)
        requestedModelRoute = explicitModelRoute || role.modelRoute
        if (!requestedModelRoute && spawnSettings.reviewProvider && spawnSettings.reviewModel) {
          requestedModelRoute = { provider: spawnSettings.reviewProvider, model: spawnSettings.reviewModel }
        }
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { rpcCode: 'invalid-input' })
      }
      if (requestedModelRoute) {
        resolvedModelRoute = await resolveRoleModelRoute(ctx, requestedModelRoute).catch(error => {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { rpcCode: 'invalid-input' })
        })
      }
      fingerprint = spawnRequestFingerprint({ ...args, collabRoleId: role.id, modelRoute: explicitModelRoute, task, acceptance, roleTag }, sourceSessionId, access)

      if (!record) {
        const settings = spawnSettings
        let workspace
        try {
          workspace = await resolveReviewWorkspace(ctx, { ...args, repoPath: args?.repoPath, sourceSessionId }, settings, exec)
        } catch (error) {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { rpcCode: 'invalid-input' })
        }
        const effectivePreset = await resolveReviewPreset(ctx, role.defaultAgentPreset)
        const sessionTitle = buildCollabSessionTitleForRole(role, task, await sourceSessionTitle(ctx, sourceSessionId), sourceSessionId, workspace.repoPath)
        record = {
          requesterId,
          requestId,
          fingerprint,
          origin: 'spawn',
          collabRoleId: role.id,
          ...(roleTag !== undefined ? { roleTag } : {}),
          roleLabel: role.label,
          titlePrefix: role.titlePrefix,
          rolePolicy: collabRolePolicyForDefinition(role, access.accessMode),
          modelRouteExplicit: Boolean(explicitModelRoute),
          ...(resolvedModelRoute ? { modelRoute: resolvedModelRoute } : {}),
          sessionId: `session-${randomUUID()}`,
          workspaceId: workspace.workspaceId,
          workspace: workspace.workspace,
          workspaceReason: workspace.workspaceReason,
          repoPath: workspace.repoPath,
          accessMode: access.accessMode,
          writeScopes: access.writeScopes,
          sessionTitle,
          sessionRuntime: sessionRuntimeSnapshot(role.id, spawnSettings),
          preset: effectivePreset,
          agentPresetId: effectivePreset,
          status: 'creating',
          createdAt: new Date().toISOString(),
        }
        await updateReviewState(settingsConfig, next => {
          const raced = requestRecord(next, requesterId, requestId)
          if (raced) throw new Error('collaboration request reservation changed unexpectedly')
          next.requests.push(record)
          return true
        })
      }

      return continueSpawn(record, { task, acceptance, requestId, roleTag }, exec)
    })
    return resumeLegacy ? create(args, exec) : outcome
  }

  async function backfillReviewTitles() {
    const controller = hostService(ctx, 'sessionController')
    if (typeof controller?.rename !== 'function') return { renamed: 0, failed: 0 }
    const state = await loadReviewState(settingsConfig)
    const delegated = state.requests.filter(record => record && typeof record.sessionId === 'string' && record.status === 'delegated' && record.origin !== 'spawn')
    // 已记录过 sessionTitle 的请求无需每次启动复核：回填只为补历史上缺失的标题。
    // 每条记录都要查一次会话投影，量大且老会话会触发宿主冷读，所以只处理真正缺标题的记录。
    const pending = delegated.filter(record => !(typeof record.sessionTitle === 'string' && record.sessionTitle.trim() && record.sessionTitle !== record.sessionId))
    if (pending.length === 0) return { renamed: 0, failed: 0 }
    const signal = new AbortController().signal
    // 优先按单个会话查投影（controller.projections），避免每次回填都 controller.list() 全量枚举：
    // 会话多、投影缓存冷时 list() 会把所有历史会话日志解码一遍，正是启动卡顿的来源。
    // 只有宿主确实缺少单会话投影 API 时才懒加载一次 list() 兜底（兼容旧宿主/测试桩）；
    // 投影查询报错或返回 undefined 视为本次查不到标题，绝不退回全量枚举，并留下可观测告警。
    const supportsProjections = typeof controller.projections === 'function'
    const titleCache = new Map()
    let legacyListFallbackWarned = false
    let allRowsPromise
    const allRows = () => {
      if (!allRowsPromise) {
        allRowsPromise = (async () => {
          if (typeof controller.list !== 'function') return null
          try {
            const page = await controller.list({}, signal)
            return new Map((Array.isArray(page?.items) ? page.items : []).map(row => [row?.sessionId, row]))
          } catch (error) {
            ctx.logger?.warn?.('session-collab: legacy sessionController.list() fallback failed during review title backfill: ' + (error?.message || error))
            return null
          }
        })()
      }
      return allRowsPromise
    }
    const titleOf = async sessionId => {
      if (typeof sessionId !== 'string' || !sessionId) return undefined
      if (titleCache.has(sessionId)) return titleCache.get(sessionId)
      let title
      if (supportsProjections) {
        try {
          const projection = await controller.projections({ sessionId }, signal)
          if (projection !== undefined) {
            const value = projection?.values?.title
            if (typeof value === 'string') title = value
          }
        } catch (error) {
          ctx.logger?.warn?.(`session-collab: review title projection failed for ${sessionId}: ${error?.message || error}`)
        }
      } else if (typeof controller.list === 'function') {
        if (!legacyListFallbackWarned) {
          legacyListFallbackWarned = true
          ctx.logger?.warn?.('session-collab: review title backfill is using legacy sessionController.list() because single-session projections API is unavailable')
        }
        const rows = await allRows()
        const value = rows?.get(sessionId)?.projections?.values?.title
        if (typeof value === 'string') title = value
      }
      titleCache.set(sessionId, title)
      return title
    }
    let renamed = 0
    let failed = 0
    for (const record of pending) {
      const currentTitle = await titleOf(record.sessionId)
      if (typeof currentTitle === 'string' && currentTitle.trim() && currentTitle !== record.sessionId) continue
      const requesterTitle = await titleOf(record.requesterId)
      const title = record.sessionTitle || reviewSessionTitle(requesterTitle, record.requesterId, record.review?.repoPath)
      const ok = await applyReviewSessionTitle(ctx, controller, record.sessionId, title)
      if (!ok) {
        failed += 1
        continue
      }
      renamed += 1
      try {
        await updateReviewState(settingsConfig, next => {
          const stored = next.requests.find(row => row.sessionId === record.sessionId)
          if (!stored || stored.sessionTitle === title) return false
          stored.sessionTitle = title
          return true
        })
      } catch {}
    }
    return { renamed, failed }
  }

  async function refreshReviewRoutes(review) {
    if (!review || !review.provider || !review.model || !EFFORT_PRIORITY.includes(review.reasoningEffort)) return undefined
    const catalog = await providerCatalog(ctx)
    const settings = await loadSettings(settingsConfig)
    const pool = await routePool(ctx, catalog, fallbackCandidates(settings))
    const primary = { provider: review.provider, model: review.model, reasoningEffort: review.reasoningEffort }
    return fallbackFields(orderedFallbackRoutes(pool, primary))
  }

  return {
    getSettings,
    getSnapshotSettings: async () => ({ settings: await loadSettings(settingsConfig) }),
    updateSettings,
    create,
    spawn,
    refreshReviewRoutes,
    backfillReviewTitles,
    listCreatedReviewSessionIds: () => listCreatedReviewSessionIds(settingsConfig),
    listCustomCollabRoles: () => listCustomRoles(config),
    saveCustomCollabRole: input => saveCustomRole(config, input),
    deleteCustomCollabRole: id => softDeleteCustomRole(config, id),
    restoreReviewTarget: async (sessionId, afterRestore, options) => {
      if (!archiver || typeof archiver.restore !== 'function') throw new Error('review archive restore API is unavailable')
      const created = await listCreatedReviewSessionIds(settingsConfig)
      if (!created.includes(sessionId)) throw new Error(`session ${sessionId} has no verified review provenance`)
      return archiver.restore(sessionId, afterRestore, options)
    },
  }
}
