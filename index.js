import path from 'node:path'
import { readFileSync } from 'node:fs'
import { createCollaborationService } from './runtime.js'
import { createReviewService, loadSettings, acquireReviewAgent } from './review.js'
import { attachFallback } from './fallback.js'
import { registerRpc } from './rpc.js'
import { createReviewArchiver } from './archive.js'
import { createHostArchiveAdapter } from './host-archive.js'
import { installWriteSafetyGuard } from './write-safety.js'
import { createRoleSessionService } from './role-sessions.js'
import { createChatService } from './chat.js'
import { ChatStore, resolveChatFile } from './chat-store.js'
import { SESSION_API_VERSION, TASK_EVENT_API_VERSION, TASK_EVENT_TYPES, TASK_READ_API_VERSION, describeSessionApi, publicTaskSnapshot } from './session-api.js'
import { COLLAB_PROACTIVITY_LEVELS, listCreatedReviewSessionIds, normalizeModules, resolveReviewStateFile } from './settings.js'
import { PLUGIN_VERSION } from './version.js'

function currentPluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || PLUGIN_VERSION
  } catch {
    return PLUGIN_VERSION
  }
}

export const name = 'session-collab'
export const version = currentPluginVersion()
export const inject = ['tools', 'connection']

const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true }
const SPAWN_POLICY = '同砚新协作入口 collab_spawn 可按 collabRoleId 创建独立会话：review（审查，默认只读）、develop（开发，默认写，必须显式 repoPath 与非空 writeScopes）、research（调研，默认只读）、verify（验证，默认只读，运行实际检查并报告命令/退出码/证据）、docs（文档，默认写，必须显式 repoPath 与非空 writeScopes）。角色只给默认，任务显式 accessMode/writeScopes 决定最终权限；任何角色显式 write+合法范围可用。新会话标题使用“同砚·<角色>：”，旧 collab_review 保持兼容；collab_delegate 可选 roleTag 仅展示与对账，不改变权限、标题、预设或模型，也不向目标注入政策。'
const PROACTIVITY_POLICIES = Object.freeze({
  manual: '同砚协作工具仅在主人（用户）明确要求使用同砚、协作、审查、派发或指定协作会话时才使用；用户未明确要求时不要主动发起、不要主动建议，也不要自行创建协作会话。',
  low: '同砚协作默认按需：只在用户明确要求，或遇到权限、安全、数据风险且改动跨文件、无法自证时，才先说明理由再发起复核；普通任务、小改动、已有证据充分时不要主动调用同砚。',
  normal: '同砚：非平凡代码变更、复杂逻辑或风险较大的修复完成自测后，可主动安排独立复核，无需用户点按钮、点名功能或再次提醒；标点等低风险小改动不必审查。调研/验证只在证据不足、跨仓库或需要独立复核时按需使用；可用 collab_review 新建或 collab_delegate 复用既有审查者。',
  high: '同砚协作保持积极：复杂任务默认先评估是否需要 collab_spawn 的 research/verify 先拆解、取证或验证；多文件、核心逻辑或风险较大的改动完成自测后主动安排 review；能独立并行的子任务主动派发。只在实际需要时发起，避免重复派发、重复审查或为了使用同砚而拆分任务；简单问答和小改动仍不要调用。',
})
const REVIEW_POLICY = '先用 collab_status 查看本会话已有协作关系和任务状态；用户明确指定审查目标时优先遵从，否则自主选择 collab_delegate 复用旧审查者或 collab_review 新建。同一改动复审或旧上下文适合时优先复用；独立任务、旧上下文过长或不适合、旧审查者忙或持续失败时可新建。历史审查存在不强制复用，也不必每次询问用户。在 task 文本中写清复用或新建理由、范围、自测证据和验收标准。新审查使用同砚设置的审查预设（默认 dsh-stack，宿主无该预设时自动退化到 standard），默认与被审来源会话使用同一实际工作区。作为被分配的审查者，任务已由来源规划并获授权，不是新的直接人类项目规划请求；收到任务后按 scope 与验收标准自行判断并直接执行，不得询问用户是否使用 TODO 板、是否开始或再次请求规划授权。可用 todo_write 记内部步骤，不得创建、派发或修改跨会话 TODO 板。阻碍写入 collab_progress，最终在 collab_finish 的 openIssues 中交回来源，不弹规划问句；此规则仅限被分配的审查任务，来源会话的人类新任务规划流程照常。不得再创建或委派审查者；用 collab_progress 记录实际发现与检查，再用 collab_finish 提交结果与未决问题。通知自动回传来源并尝试唤醒；来源自行核对结果，必要时修复，再按上述原则选择复审，无问题即结束，避免无休止审查链。只调用当前可用工具。并发策略固定为 target-session：同一目标会话的任务严格串行，不同目标会话即使同仓库、同目录或权限范围重叠也并行，不按同仓库或全局并发数排队。maxConcurrent 仅为兼容保留；archiveConcurrency 控制自动归档worker 数量。活动任务的执行受主会话守卫限制：只读任务拒绝 write/edit，其余工具（read/read_image、grep/glob、shell/脚本/PTC、技能、MCP/Godot 等）全部放行；写任务按 writeScopes 校验 write/edit；shell/PTC 须自行保证不越权修改业务文件并控制输出规模；无法执行的验证如实列入未决项。'

function normalizeProactivity(value) {
  return COLLAB_PROACTIVITY_LEVELS.includes(value) ? value : 'normal'
}

function normalizeAutoCollabLimit(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function proactivityPolicy(level, maxAutoCollabPerTask, enabled = true, policySource = 'global', workspaceId) {
  const source = policySource === 'workspace'
    ? `当前来源会话工作区 ${workspaceId || '未命名'} 使用本工作区覆盖策略。`
    : `当前来源会话工作区 ${workspaceId || '未确认'} 继承全局策略。`
  if (enabled === false) return `${source} 当前工作区已静默同砚自动协作；除非主人明确要求，不要主动发起、建议或创建协作会话。`
  const base = PROACTIVITY_POLICIES[level] || PROACTIVITY_POLICIES.normal
  const limit = level === 'manual' || !(maxAutoCollabPerTask > 0) ? '' : ` 每任务自动发起的协作不超过 ${maxAutoCollabPerTask} 个。`
  return `${source} ${base}${limit}`
}

function register(ctx, service, definition) {
  ctx.tools.register({
    ...definition,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: definition.execute.bind(service.tools),
  })
}

export function apply(ctx, config = {}) {
  let effectiveModules
  try {
    const persisted = JSON.parse(readFileSync(resolveReviewStateFile(config), 'utf8'))
    effectiveModules = Object.freeze(normalizeModules(persisted?.settings?.modules))
  } catch {
    effectiveModules = Object.freeze(normalizeModules(config?.reviewSettings?.modules))
  }
  const service = createCollaborationService(ctx, { ...config, reviewSettings: { ...(config?.reviewSettings || {}), modules: effectiveModules } })
  service.effectiveModules = effectiveModules
  let collabProactivity = normalizeProactivity(config?.reviewSettings?.collabProactivity)
  let maxAutoCollabPerTask = normalizeAutoCollabLimit(config?.reviewSettings?.maxAutoCollabPerTask)
  let workspacePolicies = config?.reviewSettings?.workspacePolicies || {}
  const applyAutonomySettings = settings => {
    collabProactivity = normalizeProactivity(settings?.collabProactivity)
    maxAutoCollabPerTask = normalizeAutoCollabLimit(settings?.maxAutoCollabPerTask)
    workspacePolicies = settings?.workspacePolicies && typeof settings.workspacePolicies === 'object' && !Array.isArray(settings.workspacePolicies)
      ? settings.workspacePolicies
      : {}
    service.setAutonomyPolicy?.({ collabProactivity, maxAutoCollabPerTask, workspacePolicies })
  }
  applyAutonomySettings(config?.reviewSettings)
  let injectedQuery
  let backfillTimer
  let disposed = false
  const clearBackfillTimer = () => {
    if (backfillTimer === undefined) return
    clearTimeout(backfillTimer)
    backfillTimer = undefined
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionQuery'], (scoped) => {
      injectedQuery = scoped.sessionQuery
      return () => {
        if (injectedQuery === scoped.sessionQuery) injectedQuery = undefined
      }
    })
  }
  const historyQuery = () => {
    if (typeof injectedQuery?.readSession === 'function') return injectedQuery
    try {
      return ctx.get('sessionQuery')
    } catch {
      return undefined
    }
  }
  const archiver = createReviewArchiver({
    adapter: createHostArchiveAdapter(ctx),
    store: service.store,
    getSettings: () => loadSettings(config),
    listCreatedReviewSessionIds: () => listCreatedReviewSessionIds(config),
    loadSessionHistory: async (sessionId) => {
      const query = historyQuery()
      if (typeof query?.readSession !== 'function') throw new Error('DSH sessionQuery.readSession is unavailable')
      return query.readSession(sessionId)
    },
    ledgerFile: path.join(path.dirname(resolveReviewStateFile(config)), 'archive-ledger.json'),
    logger: ctx.logger,
  })
  service.setReadOnlyRootsProvider?.(async () => (await loadSettings(config)).readOnlyReferenceRoots)
  const reviews = createReviewService(ctx, config, service, archiver)
  void loadSettings(config).then(settings => {
    applyAutonomySettings(settings)
  }).catch(error => ctx.logger?.warn?.('session-collab proactivity settings load failed: ' + (error?.message || error)))
  const updateReviewSettings = reviews.updateSettings
  reviews.updateSettings = async (patch) => {
    const result = await updateReviewSettings(patch)
    applyAutonomySettings(result?.settings)
    await service.refreshReadOnlyRoots?.()
    try {
      await archiver.settingsChanged()
    } catch (error) {
      ctx.logger?.warn?.('session-collab archive settings refresh failed: ' + (error?.message || error))
    }
    return result
  }
  service.setReviewAcquirer((id, review) => acquireReviewAgent(ctx, id, review, config))
  service.setFallbackAttacher(args => attachFallback(args))
  service.setArchiveLifecycleListener({
    onTaskCompleted: (sessionId, taskId) => archiver.onTaskCompleted(sessionId, taskId),
    onTaskCancelled: (sessionId, taskId) => archiver.onTaskCancelled(sessionId, taskId),
    onTaskNotificationConsumed: (sessionId, taskId) => archiver.onTaskNotificationConsumed(sessionId, taskId),
  })
  service.reviews = reviews
  const roleSessions = createRoleSessionService(ctx, config, { taskFile: service.store.filePath })
  const taskEvents = {
    version: TASK_EVENT_API_VERSION,
    types: TASK_EVENT_TYPES,
    replay: options => service.replayTaskEvents(options),
    latestSeq: () => service.latestTaskEventSeq(),
    describe: () => describeSessionApi().taskEvents,
  }
  const tasks = {
    version: TASK_READ_API_VERSION,
    get: async options => {
      const taskId = typeof options?.taskId === 'string' ? options.taskId.trim() : ''
      if (!taskId) throw new TypeError('taskId must be non-empty text')
      const task = await service.getTask(taskId, { includeDeleted: options?.includeDeleted === true })
      return task ? publicTaskSnapshot(task) : null
    },
    describe: () => describeSessionApi().tasks,
  }
  service.roleSessions = roleSessions
  service.taskEvents = taskEvents
  service.tasks = tasks
  let chatServiceAvailable = false
  try {
    chatServiceAvailable = Boolean(ctx.get?.('agents'))
  } catch {
    chatServiceAvailable = false
  }
  let chats
  if (effectiveModules.peerChat) {
    const chatStore = new ChatStore({ filePath: resolveChatFile({ stateFile: service.store.filePath }) })
    chats = createChatService({ ctx, store: chatStore, registerChatMessage: service.registerChatMessage, roleSessions, acquireAgent: service.acquireAgent })
    service.chats = chats
    service.chatStore = chatStore
  }
  service.sessionApi = {
    version: SESSION_API_VERSION,
    describe: () => describeSessionApi(),
    delegateRoleTag: describeSessionApi().delegateRoleTag,
    roleSessions,
    taskEvents,
    tasks,
  }
  service.version = currentPluginVersion()
  service.setReviewRouteRefresher?.(review => reviews.refreshReviewRoutes(review))
  service.ready = (async () => {
    await service.initialize()
    if (chatServiceAvailable && effectiveModules.peerChat) await service.chatStore.init().catch(error => ctx.logger?.warn?.('session-collab chat store init failed: ' + (error?.message || error)))
    if (disposed) return undefined
    const disposeWriteSafety = await installWriteSafetyGuard(ctx, { getActiveGrant: id => service.store.getActiveGrant(id) })
    if (disposed) {
      await disposeWriteSafety()
      return undefined
    }
    try {
      service.setWriteSafetyInstaller(disposeWriteSafety)
    } catch (error) {
      await disposeWriteSafety()
      throw error
    }
    await archiver.start({ deferReconcile: true, reconcileDelayMs: 20_000, workerLimit: 2 })
    if (disposed) {
      await archiver.stop().catch(error => ctx.logger?.warn?.('session-collab archive stop failed: ' + (error?.message || error)))
      return undefined
    }
    const settings = await loadSettings(config)
    service.setConcurrency(settings.maxConcurrent)
    const pumping = service.pump()
    // 回填只是补历史标题，没必要在宿主启动时和界面加载抢 CPU：
    // 它内部会调 sessionController.list()，会话多且投影缓存冷时是全量日志解码。
    // 延迟到启动稳定后再跑，并按需只查询缺标题的会话（见 review.js backfillReviewTitles）。
    if (!disposed) {
      clearBackfillTimer()
      backfillTimer = setTimeout(() => {
        backfillTimer = undefined
        void reviews.backfillReviewTitles?.().catch(error => {
          ctx.logger?.warn?.('session-collab review title backfill failed: ' + (error?.message || error))
        })
      }, 45_000)
      backfillTimer?.unref?.()
    }
    return pumping
  })()
  service.ready.catch(error => ctx.logger?.error?.('session-collab initialization: ' + (error?.message || error)))
  const disposeRuntime = service.dispose
  service.dispose = async () => {
    disposed = true
    clearBackfillTimer()
    const runtimeDisposal = disposeRuntime()
    await service.ready.catch(() => {})
    clearBackfillTimer()
    await archiver.stop().catch(error => ctx.logger?.warn?.('session-collab archive stop failed: ' + (error?.message || error)))
    await runtimeDisposal
  }
  ctx.effect?.(() => () => {
    disposed = true
    clearBackfillTimer()
    return archiver.stop().catch(error => ctx.logger?.warn?.('session-collab archive stop failed: ' + (error?.message || error)))
  })
  ctx.provide?.('sessionCollab', service)
  ctx.inject?.(['systemPrompt', 'tools'], scoped => {
    scoped.systemPrompt.context({
      name: 'session-collab:review-policy',
      order: scoped.systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 1,
      required: true,
      text: ({ scope, toolSet }) => {
        const hasReview = Boolean(scoped.tools.get('collab_review', scope, toolSet))
        const hasSpawn = Boolean(scoped.tools.get('collab_spawn', scope, toolSet))
        if (!hasReview && !hasSpawn) return ''
        const agent = scope?.agent || scope
        const session = agent?.session || scope?.session
        const header = session?.header
        const sourceSessionId = typeof agent?.id === 'string' ? agent.id : typeof scope?.id === 'string' ? scope.id : undefined
        const effective = service.resolveAutonomyPolicy?.({
          sourceSessionId,
          workspaceId: header?.workspaceId || session?.workspaceId || scope?.workspaceId,
          cwd: header?.cwd || session?.cwd || scope?.cwd,
        }) || { collabProactivity, maxAutoCollabPerTask, enabled: true, policySource: 'global' }
        return [
          proactivityPolicy(effective.proactivity, effective.maxAutoCollabPerTask, effective.enabled, effective.policySource, effective.workspaceId),
          hasReview ? REVIEW_POLICY : '',
          hasSpawn ? SPAWN_POLICY : '',
        ].filter(Boolean).join('\n\n')
      },
    })
  })
  registerRpc(ctx, service, reviews, service.ready)

  register(ctx, service, {
    name: 'collab_delegate',
    description:
      '把开发任务交给指定的另一个 DSH 会话。用户明确指定目标时优先交给该会话；否则可参考 collab_status 自主复用合适的原审查者或选择其他会话，无需询问用户。修复后的复审可继续委派同一审查者，但历史上存在审查者不代表必须复用。任务文字写清选择该目标的理由和验收标准；完成后自动回传摘要并尝试唤醒来源会话。调度固定 target-session：同一目标会话串行，不同目标会话并行（即使同仓库或目录/权限范围重叠）。自动派发预算按来源会话+当前 turn/root request 强制执行；主人明确触发仅以宿主 exec.explicit=true 标记豁免，模型不得用 userRequested 自报绕过。可选 roleTag 仅作展示/对账标签（如 jingwei:architect），不改变权限、标题、预设、模型或目标提示词。',
    parameters: {
      type: 'object',
      properties: {
        targetSessionId: { type: 'string', description: '协作会话 ID，必须是主会话（session- 开头）。' },
        repoPath: { type: 'string', description: '代码仓库的绝对路径；省略时使用当前会话的工作区路径。' },
        accessMode: { type: 'string', enum: ['read', 'write'], description: '任务访问模式，默认 read；write 必须同时提供 writeScopes。' },
        writeScopes: { type: 'array', items: { type: 'string' }, description: 'write 模式下相对 repoPath 的允许写入路径列表；省略或为空只读。' },
        roleTag: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$', description: '可选展示/对账标签（建议 system:id），不改变权限、标题、预设、模型或提示词。' },
        task: { type: 'string', description: '独立、明确的开发任务。' },
        acceptance: { type: 'string', description: '协作者完成任务时必须满足的验收标准。' },
        requestId: { type: 'string', description: '可选幂等键；重试同一委派调用时传入相同值，避免重复建任务。' },
      },
      required: ['targetSessionId', 'task', 'acceptance'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      return service.tools.delegate(args, exec)
    },
  })

  register(ctx, service, {
    name: 'collab_status',
    description: '查看本会话作为发起方或协作者参与的任务、审查者状态、按目标会话计算的队列位置、结果和投递错误，以及当前自动协作预算的 used/limit/blocked；发起或安排复审前可先检查这些信息来选择复用既有审查者或新建审查。',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string', description: '可选，只查看一条任务。' } },
      additionalProperties: false,
    },
    async execute(args, exec) {
      return service.tools.status(args, exec)
    },
  })

  register(ctx, service, {
    name: 'collab_finish',
    description: '协作者完成任务后用 collab_finish 提交结论、实际检查结果、改动文件与未决问题；过程通过 collab_progress 记录。可选 artifacts（结构化产物：kind/title/path/url/commit/sha256/description/metadata）与 checks（结构化检查：name/status/command/exitCode/durationMs/summary/output）；省略时保持旧结果形状。被分配审查者遇到阻碍时通过 collab_progress 记录，最终在 openIssues 中交回来源；不得询问 TODO 板规划或开始许可。结果自动回传并尝试唤醒来源会话，由来源自行核对、必要时修复和复审。只有指定目标会话可调用。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '协作任务编号。' },
        summary: { type: 'string', description: '完成结果摘要，包含实际检查结果。' },
        changedFiles: { type: 'array', items: { type: 'string' }, description: '本任务改动的文件路径。' },
        openIssues: { type: 'array', items: { type: 'string' }, description: '尚未解决或无法验证的问题。' },
        artifacts: {
          type: 'array',
          description: '可选结构化产物，最多 50 项。每项必须有 kind（如 diff/commit/file/report/url/note），可选 title/path/url/commit/sha256/description/metadata。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['kind'],
            properties: {
              kind: { type: 'string', description: '产物类型，非空文本，≤64 字符。' },
              title: { type: 'string', description: '可选标题，≤200 字符。' },
              path: { type: 'string', description: '可选文件路径，≤2000 字符。' },
              url: { type: 'string', description: '可选 URL，≤2000 字符。' },
              commit: { type: 'string', description: '可选提交标识，≤128 字符。' },
              sha256: { type: 'string', description: '可选 sha256 摘要，≤128 字符。' },
              description: { type: 'string', description: '可选说明，≤4000 字符。' },
              metadata: { type: 'object', description: '可选 JSON 对象，序列化后 ≤4000 字符。' },
            },
          },
        },
        checks: {
          type: 'array',
          description: '可选结构化检查结果，最多 50 项。每项必须有 name；status 为 passed/failed/skipped/unknown（缺省 unknown）；可选 command/exitCode/durationMs/summary/output。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name'],
            properties: {
              name: { type: 'string', description: '检查名称，≤200 字符。' },
              status: { type: 'string', enum: ['passed', 'failed', 'skipped', 'unknown'], description: '检查状态，缺省 unknown。' },
              command: { type: 'string', description: '可选执行命令，≤2000 字符。' },
              exitCode: { type: 'integer', description: '可选退出码。' },
              durationMs: { type: 'integer', description: '可选耗时（毫秒，非负）。' },
              summary: { type: 'string', description: '可选摘要，≤2000 字符。' },
              output: { type: 'string', description: '可选输出摘要，≤4000 字符。' },
            },
          },
        },
      },
      required: ['taskId', 'summary'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      return service.tools.finish(args, exec)
    },
  })

  register(ctx, service, {
    name: 'collab_cancel',
    description: '取消一条尚未派发的排队任务。已派发任务需先确认协作者已停止，之后用 collab_recover 处理。',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string', description: '排队任务编号。' } },
      required: ['taskId'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      return service.tools.cancel(args, exec)
    },
  })

  register(ctx, service, {
    name: 'collab_recover',
    description:
      '处理派发状态不明或确定未唤醒成功的任务。retry 会重新派发；abandon 会取消任务并释放该目标会话的占用。对 delivery-unknown 必须先人工检查目标会话与仓库，确认协作者不再工作后才能设置 confirmedSafe=true。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '需要恢复的任务编号。' },
        action: { type: 'string', enum: ['retry', 'abandon'], description: '重新排队，或人工确认安全后取消任务并释放该目标会话占用。' },
        confirmedSafe: { type: 'boolean', description: '仅在已确认目标会话不再执行该任务、仓库可安全释放时为 true。' },
      },
      required: ['taskId', 'action'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      return service.tools.recover(args, exec)
    },
  })

  register(ctx, service, {
    name: 'collab_progress',
    description: '协作者记录实际审查发现、修改文件和检查结果，展示在同砚过程视图。仅被分配的会话可记录，不能用它宣布任务完成。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        phase: { type: 'string', enum: ['review', 'modification', 'check', 'blocked'] },
        summary: { type: 'string', description: '可核查的步骤结果，不包含隐含思维或凭据。' },
        changedFiles: { type: 'array', items: { type: 'string' } },
        checks: { type: 'array', items: { type: 'string' }, description: '真实执行的命令和结果。' },
      },
      required: ['taskId', 'phase', 'summary'], additionalProperties: false,
    },
    execute(args, exec) { return service.tools.progress(args, exec) },
  })
  register(ctx, service, {
    name: 'collab_spawn',
    description: `按协作角色创建新的独立协作会话。collabRoleId 可为内置 review（审查，默认 read）、develop（开发，默认 write，需显式 repoPath+writeScopes）、research（调研，默认 read）、verify（验证，默认 read，运行实际检查并报告证据）、docs（文档，默认 write，需显式 repoPath+writeScopes）${effectiveModules.roleManager ? '，或已启用的 custom.<slug> 自定义角色' : '（角色管理模块已禁用，仅内置角色）'}。角色只提供默认值与政策；任务显式 accessMode/writeScopes 决定最终权限，write 必须给绝对 repoPath 和非空合法 writeScopes。自动派发预算按来源会话+当前 turn/root request 强制执行；主人明确触发仅以宿主 exec.explicit=true 标记豁免，模型不得用 userRequested 自报绕过。可选 modelRoute 仅作用于本次 spawn 会话：显式 > 角色默认（内置角色可在 roleModelRoutes 按角色分别配置 provider/model/effort/候选，自定义角色用自己的 modelRoute）> 同砚默认审查供应商/模型（若已配置）> 宿主默认；只在同角色候选内回退，全部不可用则报错。新会话标题使用“同砚·<角色>：”。这是新入口，旧 collab_review 仍兼容；collab_delegate 仍用于已有会话。`,
    parameters: {
      type: 'object',
      properties: {
        collabRoleId: { type: 'string', description: '内置协作角色 ID 或 custom.<slug>。' },
        task: { type: 'string', description: '任务内容。' },
        acceptance: { type: 'string', description: '验收标准。' },
        repoPath: { type: 'string', description: '仓库绝对路径；任何 write 必须显式提供。' },
        accessMode: { type: 'string', enum: ['read', 'write'], description: '可选；覆盖角色默认权限。' },
        writeScopes: { type: 'array', items: { type: 'string' }, description: '可选；write 时必填相对路径数组。' },
        modelRoute: {
          type: 'object',
          additionalProperties: false,
          description: '可选；仅本次 spawn 的模型路由，显式优先于角色默认；只在同角色候选中回退。',
          properties: {
            provider: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: { type: 'string', enum: ['max', 'xhigh', 'high', 'medium', 'low', 'off'] },
            routePool: { type: 'array', maxItems: 10, items: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string' }, model: { type: 'string' }, reasoningEffort: { type: 'string', enum: ['max', 'xhigh', 'high', 'medium', 'low', 'off'] } }, required: ['provider', 'model'] } },
            fallback: { type: 'array', maxItems: 10, items: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string' }, model: { type: 'string' }, reasoningEffort: { type: 'string', enum: ['max', 'xhigh', 'high', 'medium', 'low', 'off'] } }, required: ['provider', 'model'] } },
          },
        },
        requestId: { type: 'string', description: '可选幂等键。' },
      },
      required: ['collabRoleId', 'task', 'acceptance'], additionalProperties: false,
    },
    async execute(args, exec) { await service.ready; return reviews.spawn(args, exec) },
  })
  register(ctx, service, {
    name: 'collab_review',
    description: '是否主动使用由同砚热情度档位决定；新建独立审查会话（使用同砚设置的审查预设，默认 dsh-stack，宿主缺失时退化 standard），默认与被审来源会话使用同一实际工作区。先参考 collab_status 查看现有审查关系：用户明确指定已有目标时优先用 collab_delegate；否则可按任务和上下文选择复用原审查者或新建本审查。自动派发预算按来源会话+当前 turn/root request 强制执行；主人明确触发仅以宿主 exec.explicit=true 标记豁免，模型不得用 userRequested 自报绕过。仅有历史审查不强制复用；在任务文字中说明新建理由、范围、自测证据和验收标准。任务交给审查者后即视为来源已授权；被分配的审查者应按 scope 和验收直接执行，不询问 TODO 板规划或开始许可。审查者以 collab_progress 记录实际发现和检查，再用 collab_finish 提交结论；结果自动回传并尝试唤醒来源会话。被分配的审查者不得再递归创建审查者。模型沿用同砚设置；maxConcurrent 仅为兼容保留；archiveConcurrency 控制自动归档worker 数量。活动任务的执行受主会话守卫限制：只读任务拒绝 write/edit，其余工具（read/read_image、grep/glob、shell/脚本/PTC、技能、MCP/Godot 等）全部放行；写任务按 writeScopes 校验 write/edit；shell/PTC 须自行保证不越权修改业务文件并控制输出规模；无法执行的验证如实列入未决项。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string' }, acceptance: { type: 'string' },
        repoPath: { type: 'string', description: '可选的明确审查工作区绝对路径。' },
        requestId: { type: 'string', description: '同一请求的幂等键。结果未知时不要换键重建。' },
      }, required: ['task','acceptance'], additionalProperties: false,
    },
    async execute(args, exec) { await service.ready; return reviews.create(args, exec) },
  })
  if (chatServiceAvailable && effectiveModules.peerChat) {
  register(ctx, service, {
    name: 'peer_chat_send',
    description: '发送一条同砚对等对话消息（非协作任务消息，不改变任务状态、不需要 collab_finish）。to 为目标主会话 ID，同 DSH 实例的主会话可跨 cwd 互通，目标离线时通过宿主唤醒后投递；cwd 不继承为目标执行目录，peer chat 不是任务授权、不用于跨目录委托修改；归档/role session/subagent 拒绝。唤醒成功但投递失败时不自动重发，同 requestId 返回原失败消息，人工重发需用新 requestId（可能重复投递）；支持 threadId/replyTo/requestId/newThread。',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '目标主会话 ID。' },
        text: { type: 'string', description: '消息正文（最多 8000 字符）。' },
        threadId: { type: 'string', description: '可选线程 ID；省略时复用与对方的最近线程或新建。' },
        replyTo: { type: 'string', description: '可选：回复同线程内的消息 ID。' },
        requestId: { type: 'string', description: '可选幂等键；相同载荷重试返回原消息。' },
        newThread: { type: 'boolean', description: '可选：强制新建线程（不能同时传 threadId/replyTo）。' },
      },
      required: ['to', 'text'], additionalProperties: false,
    },
    async execute(args, exec) { await service.ready; return chats.send(exec?.agent?.id, args) },
  })
  register(ctx, service, {
    name: 'peer_chat_read',
    description: '读取同砚对等对话线程（默认 50 条，最大 200 条）；仅读取会更新该线程的已读位置。',
    parameters: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        after: { type: 'number', description: '可选：只返回 seq 大于该值的消息，默认 0。' },
        limit: { type: 'number', description: '可选：最多返回条数（1-200），默认 50。' },
      },
      required: ['threadId'], additionalProperties: false,
    },
    async execute(args, exec) { await service.ready; return chats.read(exec?.agent?.id, args) },
  })
  register(ctx, service, {
    name: 'peer_chat_threads',
    description: '列出当前会话参与的同砚对等对话线程摘要（含未读数）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(args, exec) { await service.ready; return chats.threads(exec?.agent?.id) },
  })
  }
  return service
}
