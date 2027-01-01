// 同砚公开适配契约（给经纬等编排层使用）。
// 契约版本随破坏性变更递增；新增可选字段/事件类型属于向后兼容扩展，不升主版本号。
//
// 文档入口：describeSessionApi()。返回对象同时包含：
// - roleSessions: 通用长期 Worker 会话 ensure/create/restore 契约与配置版本策略
// - taskEvents: 任务生命周期事件类型与游标重放语义
// - finish: finish 结果的可选结构化 artifacts/checks 字段
//
// 约定：
// - 快照/事件/结果均为可 JSON 序列化的纯值；不存放凭据或隐藏思维。
// - 角色的 systemPrompt/rules/skills 由编排层在派发任务时注入，本契约不做 DSH 全局 system prompt 改写。
import { createHash } from 'node:crypto'
import { normalizeAccessControl } from './collaboration.js'

export const SESSION_API_VERSION = 2
// roleSessions 契约本身未变（v2 只改任务可见性/软删除语义），单独版本化避免被 sessionApi 升版连带。
export const ROLE_SESSIONS_API_VERSION = 1
export const SESSION_API_NAME = 'session-collab-adapter'

export const ROLE_DEFAULT_PRESET = 'standard'
export const ROLE_SNAPSHOT_FIELDS = Object.freeze([
  'preset', 'provider', 'model', 'systemPrompt', 'rules', 'skills', 'repoPath', 'accessMode', 'writeScopes',
])

// 配置版本切换策略：
// - roleId 是稳定身份；configVersion 从 1 开始，只有规范化快照指纹变化时才递增。
// - 非结构性变化（provider/model/systemPrompt/rules/skills/accessMode/writeScopes）：
//   复用原 sessionId，configVersion+1；provider/model 应用到存活 agent，其余由编排层按新快照注入任务。
// - 结构性变化（preset 或规范化 repoPath 改变）：换发新 sessionId 并新建会话，configVersion+1；
//   旧会话保留不动，只记入 retiredSessions，避免打断/删除仍在使用的上下文。
// - 指纹不变：幂等返回同一 roleId/sessionId/configVersion；会话被归档或未加载时自动解档/重载。
export const ROLE_CONFIG_POLICY = Object.freeze({
  id: 'versioned-reuse-structural-rollover',
  version: 1,
  structuralFields: Object.freeze(['preset', 'repoPath']),
  description: '快照指纹不变时幂等复用；非结构性配置变化仅递增 configVersion 并复用 sessionId；preset 或 repoPath 变化换发新 sessionId，旧会话保留在 retiredSessions。',
})

export const TASK_READ_API_VERSION = 2
export const TASK_EVENT_API_VERSION = 2
export const TASK_EVENT_TYPES = Object.freeze([
  'task.created',
  'task.queued',
  'task.dispatched',
  'task.progress',
  'task.completed',
  'task.failed',
  'task.cancelled',
  'task.recovered',
  'task.delivery-unknown',
  'task.stop-requested',
  'task.stopped',
  'task.notification-consumed',
])
export const TASK_EVENT_REPLAY_DEFAULT_LIMIT = 100
export const TASK_EVENT_REPLAY_MAX_LIMIT = 500

export const RESULT_EXTENSION_VERSION = 1
export const MAX_RESULT_ARTIFACTS = 50
export const MAX_RESULT_CHECKS = 50
export const RESULT_ARTIFACT_FIELDS = Object.freeze([
  'kind', 'title', 'path', 'url', 'commit', 'sha256', 'description', 'metadata',
])
export const RESULT_CHECK_FIELDS = Object.freeze([
  'name', 'status', 'command', 'exitCode', 'durationMs', 'summary', 'output',
])
export const RESULT_CHECK_STATUSES = Object.freeze(['passed', 'failed', 'skipped', 'unknown'])

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function rejectControlChars(value, label) {
  if ([...value].some(character => character.charCodeAt(0) < 32 && character !== '\n' && character !== '\r' && character !== '\t')) {
    throw new TypeError(`${label} contains control characters`)
  }
  if (value.includes('\0')) throw new TypeError(`${label} contains control characters`)
}

function boundedText(value, label, max, { required = true } = {}) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`)
  const trimmed = value.trim()
  if (required && !trimmed) throw new TypeError(`${label} must be non-empty text`)
  if (value.length > max) throw new RangeError(`${label} exceeds ${max} characters`)
  rejectControlChars(value, label)
  return required ? trimmed : value
}

function optionalText(value, label, max) {
  if (value === undefined || value === null) return ''
  return boundedText(value, label, max, { required: false }).trim()
}

function stringList(value, label, maxItems, maxItemLength) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of strings`)
  if (value.length > maxItems) throw new RangeError(`${label} must contain at most ${maxItems} entries`)
  return value.map((item, index) => boundedText(item, `${label}[${index}]`, maxItemLength))
}

export function normalizeRoleSnapshot(value) {
  if (!isPlainObject(value)) throw new TypeError('role snapshot must be an object')
  for (const key of Object.keys(value)) {
    if (!ROLE_SNAPSHOT_FIELDS.includes(key)) throw new TypeError(`unknown role snapshot field: ${key}`)
  }
  const preset = value.preset === undefined ? ROLE_DEFAULT_PRESET : boundedText(value.preset, 'role snapshot preset', 64)
  const provider = optionalText(value.provider, 'role snapshot provider', 128)
  const model = optionalText(value.model, 'role snapshot model', 160)
  if ((provider && !model) || (model && !provider)) {
    throw new TypeError('role snapshot provider and model must be provided together')
  }
  const systemPrompt = value.systemPrompt === undefined || value.systemPrompt === null
    ? ''
    : boundedText(value.systemPrompt, 'role snapshot systemPrompt', 8000, { required: false })
  const rules = stringList(value.rules, 'role snapshot rules', 50, 2000)
  const skills = [...new Set(stringList(value.skills, 'role snapshot skills', 50, 128))]
  const repoPath = boundedText(value.repoPath, 'role snapshot repoPath', 4096)
  const access = normalizeAccessControl(value.accessMode, value.writeScopes)
  return {
    preset,
    provider,
    model,
    systemPrompt,
    rules,
    skills,
    repoPath,
    accessMode: access.accessMode,
    writeScopes: access.writeScopes,
  }
}

export function roleConfigFingerprint(snapshot) {
  const normalized = normalizeRoleSnapshot(snapshot)
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

function cloneJson(value, label) {
  let serialized
  try {
    serialized = JSON.stringify(value)
  } catch (error) {
    throw new TypeError(`${label} must be JSON-serializable: ${error?.message || error}`)
  }
  if (serialized === undefined) throw new TypeError(`${label} must be JSON-serializable`)
  return JSON.parse(serialized)
}

function normalizeArtifact(value, index) {
  const label = `artifacts[${index}]`
  if (!isPlainObject(value)) throw new TypeError(`${label} must be an object`)
  for (const key of Object.keys(value)) {
    if (!RESULT_ARTIFACT_FIELDS.includes(key)) throw new TypeError(`${label} has unknown field: ${key}`)
  }
  const artifact = { kind: boundedText(value.kind, `${label}.kind`, 64) }
  for (const [key, max] of [['title', 200], ['path', 2000], ['url', 2000], ['commit', 128], ['sha256', 128], ['description', 4000]]) {
    if (value[key] !== undefined && value[key] !== null) {
      const text = boundedText(value[key], `${label}.${key}`, max, { required: false }).trim()
      if (text) artifact[key] = text
    }
  }
  if (value.metadata !== undefined) {
    if (!isPlainObject(value.metadata)) throw new TypeError(`${label}.metadata must be a plain object`)
    const serialized = JSON.stringify(value.metadata)
    if (serialized.length > 4000) throw new RangeError(`${label}.metadata exceeds 4000 serialized characters`)
    artifact.metadata = cloneJson(value.metadata, `${label}.metadata`)
  }
  return artifact
}

export function normalizeTaskArtifacts(value) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new TypeError('artifacts must be an array')
  if (value.length > MAX_RESULT_ARTIFACTS) throw new RangeError(`artifacts must contain at most ${MAX_RESULT_ARTIFACTS} entries`)
  return value.map((entry, index) => normalizeArtifact(entry, index))
}

function normalizeCheck(value, index) {
  const label = `checks[${index}]`
  if (!isPlainObject(value)) throw new TypeError(`${label} must be an object`)
  for (const key of Object.keys(value)) {
    if (!RESULT_CHECK_FIELDS.includes(key)) throw new TypeError(`${label} has unknown field: ${key}`)
  }
  const status = value.status === undefined ? 'unknown' : boundedText(value.status, `${label}.status`, 16)
  if (!RESULT_CHECK_STATUSES.includes(status)) {
    throw new TypeError(`${label}.status must be one of ${RESULT_CHECK_STATUSES.join(', ')}`)
  }
  const check = { name: boundedText(value.name, `${label}.name`, 200), status }
  if (value.command !== undefined && value.command !== null) {
    const command = boundedText(value.command, `${label}.command`, 2000, { required: false }).trim()
    if (command) check.command = command
  }
  if (value.exitCode !== undefined) {
    if (!Number.isSafeInteger(value.exitCode)) throw new TypeError(`${label}.exitCode must be a safe integer`)
    check.exitCode = value.exitCode
  }
  if (value.durationMs !== undefined) {
    if (!Number.isSafeInteger(value.durationMs) || value.durationMs < 0) {
      throw new TypeError(`${label}.durationMs must be a non-negative safe integer`)
    }
    check.durationMs = value.durationMs
  }
  if (value.summary !== undefined && value.summary !== null) {
    const summary = boundedText(value.summary, `${label}.summary`, 2000, { required: false }).trim()
    if (summary) check.summary = summary
  }
  if (value.output !== undefined && value.output !== null) {
    const output = boundedText(value.output, `${label}.output`, 4000, { required: false }).trim()
    if (output) check.output = output
  }
  return check
}

export function normalizeTaskChecks(value) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new TypeError('checks must be an array')
  if (value.length > MAX_RESULT_CHECKS) throw new RangeError(`checks must contain at most ${MAX_RESULT_CHECKS} entries`)
  return value.map((entry, index) => normalizeCheck(entry, index))
}

export function publicTaskSnapshot(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task) || typeof task.id !== 'string' || !task.id) return null
  const requiredFields = { status: 64, requesterId: 256, targetSessionId: 256, task: 24000, acceptance: 24000, repoPath: 4096 }
  for (const [field, max] of Object.entries(requiredFields)) {
    if (typeof task[field] !== 'string' || !task[field].trim() || task[field].length > max) {
      throw new TypeError(`stored task ${field} is invalid`)
    }
  }
  const access = normalizeAccessControl(task.accessMode, task.writeScopes)
  let result
  if (task.result && typeof task.result === 'object' && !Array.isArray(task.result)) {
    const row = {}
    if (typeof task.result.summary === 'string') row.summary = task.result.summary.slice(0, 24000)
    if (Array.isArray(task.result.changedFiles)) row.changedFiles = task.result.changedFiles.filter(item => typeof item === 'string').slice(0, 100).map(item => item.slice(0, 1000))
    if (Array.isArray(task.result.openIssues)) row.openIssues = task.result.openIssues.filter(item => typeof item === 'string').slice(0, 50).map(item => item.slice(0, 2000))
    const artifacts = normalizeTaskArtifacts(task.result.artifacts)
    if (artifacts !== undefined) row.artifacts = artifacts
    const checks = normalizeTaskChecks(task.result.checks)
    if (checks !== undefined) row.checks = checks
    if (task.result.lateResult === true) row.lateResult = true
    if (typeof task.result.recordedAs === 'string' && task.result.recordedAs) row.recordedAs = task.result.recordedAs.slice(0, 64)
    if (Object.keys(row).length) result = row
  }
  const route = task.modelRoute && typeof task.modelRoute === 'object' && !Array.isArray(task.modelRoute)
    ? Object.fromEntries(['provider', 'model', 'reasoningEffort'].flatMap(key => typeof task.modelRoute[key] === 'string' && task.modelRoute[key] ? [[key, task.modelRoute[key].slice(0, 160)]] : []))
    : undefined
  return {
    id: task.id,
    status: task.status,
    requesterId: task.requesterId,
    targetSessionId: task.targetSessionId,
    task: task.task,
    acceptance: task.acceptance,
    repoPath: task.repoPath,
    accessMode: access.accessMode,
    writeScopes: access.writeScopes,
    ...(typeof task.origin === 'string' && task.origin ? { origin: task.origin.slice(0, 64) } : {}),
    ...(typeof task.collabRoleId === 'string' && task.collabRoleId ? { collabRoleId: task.collabRoleId.slice(0, 128) } : {}),
    ...(typeof task.roleLabel === 'string' && task.roleLabel ? { roleLabel: task.roleLabel.slice(0, 64) } : {}),
    ...(typeof task.titlePrefix === 'string' && task.titlePrefix ? { titlePrefix: task.titlePrefix.slice(0, 64) } : {}),
    ...(typeof task.agentPresetId === 'string' && task.agentPresetId ? { agentPresetId: task.agentPresetId.slice(0, 128) } : {}),
    ...(typeof task.roleTag === 'string' && task.roleTag ? { roleTag: task.roleTag.slice(0, 128) } : {}),
    ...(route && route.provider && route.model ? { modelRoute: route } : {}),
    ...(typeof task.phase === 'string' && task.phase ? { phase: task.phase.slice(0, 64) } : {}),
    ...(typeof task.deletedAt === 'string' && task.deletedAt ? { deletedAt: task.deletedAt.slice(0, 64) } : {}),
    ...(typeof task.deletedBy === 'string' && task.deletedBy ? { deletedBy: task.deletedBy.slice(0, 64) } : {}),
    ...(typeof task.deletedBatchId === 'string' && task.deletedBatchId ? { deletedBatchId: task.deletedBatchId.slice(0, 128) } : {}),
    ...(['createdAt', 'updatedAt', 'dispatchedAt', 'completedAt', 'cancelledAt'].reduce((acc, key) => {
      if (typeof task[key] === 'string' && task[key]) acc[key] = task[key].slice(0, 64)
      return acc
    }, {})),
    ...(result ? { result } : {}),
  }
}

export function describeSessionApi() {
  return {
    name: SESSION_API_NAME,
    version: SESSION_API_VERSION,
    service: 'sessionCollab.sessionApi',
    stability: 'public-adapter-contract',
    modulesIndependence: 'This sessionApi is not gated by settings.modules (peerChat/archiveCleanup/roleManager). roleManager=false only hides the same app UI, disables app-owned custom.* spawn and collab/roles/* RPCs; built-in roleSessions.ensure/restore, tools.delegate/recover, taskEvents.replay and tasks.get remain available to external orchestrators.',
    taskDeletion: 'v2 soft delete: archive-cleanup/stale-cleanup/manual remove stamp task rows with deletedAt/deletedBy/deletedBatchId instead of moving them to trash.json. Tombstones are not live: list/snapshot/stats and replay liveIds exclude them, deletedTaskIds keeps its meaning (touched but not live), tasks.get returns null unless includeDeleted:true. Purge/expire are the only physical row removals. Global event seq is append-only and never rewound.',
    roleSessions: {
      version: ROLE_SESSIONS_API_VERSION,
      access: 'sessionCollab.sessionApi.roleSessions (also sessionCollab.roleSessions)',
      methods: {
        ensure: { args: ['roleId', 'config (role snapshot)', 'sessionId (optional)'], returns: 'role session receipt; idempotent for unchanged snapshot' },
        create: { args: ['roleId', 'config (role snapshot)', 'sessionId (optional)'], returns: 'new role record; rejects an existing roleId' },
        restore: { args: ['roleId', 'sessionId (optional)'], returns: 'live agent receipt; unarchives and reloads the current role session' },
        get: { args: ['roleId'], returns: 'persisted role record or null' },
        list: { args: [], returns: 'persisted role records' },
        describe: { args: [], returns: 'this contract section' },
      },
      snapshotFields: ROLE_SNAPSHOT_FIELDS,
      displayMetadata: {
        version: 1, optional: true, fields: ['roleLabel', 'titlePrefix'],
        applies: 'new or rolled-over role sessions only; never part of config snapshot/fingerprint and ignored for existing sessions',
      },
      defaults: { preset: ROLE_DEFAULT_PRESET, provider: '', model: '', systemPrompt: '', rules: [], skills: [], accessMode: 'read', writeScopes: [] },
      presetFallback: 'requested preset, then standard',
      configPolicy: ROLE_CONFIG_POLICY,
      notes: [
        'roleId pattern: [A-Za-z0-9][A-Za-z0-9_.-]{0,127}; sessionId must match session-*.',
        'repoPath is canonicalized with realpath and must be an absolute existing directory.',
        'systemPrompt/rules/skills are returned in the role snapshot for the orchestrator to inject when delegating tasks; session-level DSH system prompts are not rewritten.',
        'accessMode/writeScopes are persisted role defaults; task-level write safety remains enforced by delegate tasks created with that snapshot.',
      ],
    },
    tasks: {
      version: TASK_READ_API_VERSION,
      access: 'sessionCollab.sessionApi.tasks.get({ taskId, includeDeleted? })',
      args: ['taskId', 'includeDeleted? (boolean, default false)'],
      returns: 'safe public task projection including status, access/role metadata and final result summary/changedFiles/openIssues/artifacts/checks; null when absent or soft-deleted; includeDeleted:true returns the tombstone projection with deletedAt/deletedBy/deletedBatchId (audit only)',
      notes: [
        'Versioned public read for orchestrators; does not expose internal review fields, role prompts, raw events or system messages.',
        'Unlike taskEvents.replay, this returns final structured artifacts/checks details needed by external gates.',
        'Soft-deleted tasks (deletedAt present) are not live: default tasks.get returns null; includeDeleted:true is the only tombstone read channel (single task, no tombstone listing).',
      ],
    },
    delegateRoleTag: {
      version: 1, optional: true, field: 'roleTag',
      semantics: 'display/audit label only; does not change permissions, titles, presets, models, or target prompts',
      pattern: 'opaque system:id label (e.g. jingwei:architect)',
    },
    taskEvents: {
      version: TASK_EVENT_API_VERSION,
      access: 'sessionCollab.sessionApi.taskEvents.replay(options) (also sessionCollab.taskEvents)',
      eventTypes: TASK_EVENT_TYPES,
      eventShape: ['seq (global monotonic integer, starts at 1)', 'taskId', 'type', 'at (ISO-8601)', 'data (type-specific JSON)'],
      replayOptions: { after: 'cursor seq (default 0, returns events with seq > after)', limit: `1..${TASK_EVENT_REPLAY_MAX_LIMIT} (default ${TASK_EVENT_REPLAY_DEFAULT_LIMIT})`, taskId: 'optional task filter' },
      replayReturns: ['version', 'events', 'after', 'nextCursor', 'latestSeq', 'hasMore', 'deletedTaskIds?'],
      cursorSemantics: 'Pass nextCursor as the next after value. When hasMore is false, nextCursor equals latestSeq (including events skipped by a taskId filter).',
      deletedTaskIdsSemantics: 'Optional top-level array on replay: taskIds touched by the events in THIS returned window whose task is not live (soft-deleted with deletedAt/deletedBy/deletedBatchId, or physically purged after retention). Omitted when empty. Events keep their original data/seq; no generation/epoch is introduced. Orchestrators must absorb deletedTaskIds before consuming the page: every event of those taskIds (including linked task.completed) is recorded as task.event.skipped without reading results or advancing node state, only the cursor advances. After archive-restore returns restoredTaskIds, ignore that taskId\'s old events through the orchestrator\'s recovery generation; the store never replays old events or rewinds the global seq.',
      distinctFromPublicEventsRpc: 'This sessionApi replay uses the global monotonic seq cursor. The separate HTTP RPC task/public-events (legacy alias task/events/replay) pages one task\'s public event array with array-index cursors and returns generation; its latestSeq/nextCursor are NOT global seq values and must not be mixed with this cursor.',
    },
    finish: {
      extensionVersion: RESULT_EXTENSION_VERSION,
      resultFields: ['summary', 'changedFiles', 'openIssues', 'artifacts?', 'checks?'],
      artifacts: { optional: true, max: MAX_RESULT_ARTIFACTS, fields: RESULT_ARTIFACT_FIELDS, required: ['kind'], metadataLimit: 4000 },
      checks: { optional: true, max: MAX_RESULT_CHECKS, fields: RESULT_CHECK_FIELDS, required: ['name'], statuses: RESULT_CHECK_STATUSES, defaultStatus: 'unknown' },
      compatibility: 'Omitting artifacts/checks keeps the previous result shape unchanged; legacy calls and late results remain valid.',
    },
  }
}
