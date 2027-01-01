import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { defaultStateFile } from './store.js'
import { COLLAB_ROLE_IDS } from './collab-roles.js'

export const REVIEW_PRESET = 'dsh-stack'
export const FALLBACK_REVIEW_PRESET = 'standard'
export const SCHEDULING_POLICY = 'target-session'
export const COLLAB_PROACTIVITY_LEVELS = Object.freeze(['manual', 'low', 'normal', 'high'])
const WORKSPACE_POLICY_FIELDS = new Set(['enabled', 'proactivity', 'maxAutoCollabPerTask'])
export const DEFAULT_REVIEW_SETTINGS = Object.freeze({
  reviewProvider: '',
  reviewModel: '',
  routePool: [],
  readOnlyReferenceRoots: [],
  defaultWorkspace: 'D:\\code_review',
  smartWorkspace: true,
  maxConcurrent: 0,
  archiveConcurrency: 1,
  pollIntervalMs: 5000,
  reviewPreset: REVIEW_PRESET,
  sessionDefaults: Object.freeze({ permissionPreset: 'danger-full-access', subagents: true }),
  roleOverrides: Object.freeze({}),
  reviewFullAccess: true,
  reviewSubagents: true,
  spawnPermissionPreset: 'danger-full-access',
  roleDefaultAccessModes: {},
  roleModelRoutes: {},
  defaultView: 'relationships',
  showStats: true,
  moveCompletedToHistory: true,
  moveCancelledToHistory: true,
  autoArchiveEnabled: true,
  hideArchivedCollabSessions: true,
  collabProactivity: 'normal',
  maxAutoCollabPerTask: 0,
  workspacePolicies: {},
  temporaryArchiveMinutes: 30,
  reusedArchiveHours: 24,
  pinnedCollaborations: [],
  historyRetentionDays: 0,
  schedulingPolicy: SCHEDULING_POLICY,
  modules: Object.freeze({ peerChat: true, archiveCleanup: true, roleManager: true }),
})

const FORMAT_VERSION = 1
const STATE_SCHEMA_VERSION = 2
const SETTING_KEYS = new Set(Object.keys(DEFAULT_REVIEW_SETTINGS))
const LEGACY_PERMISSION_SETTING_KEYS = new Set(['reviewFullAccess', 'reviewSubagents', 'spawnPermissionPreset'])
export const WRITABLE_SETTING_KEYS = new Set([...SETTING_KEYS].filter(key =>
  key !== 'maxConcurrent' && key !== 'pinnedCollaborations' && key !== 'schedulingPolicy' && !LEGACY_PERMISSION_SETTING_KEYS.has(key)))
const SESSION_RUNTIME_PERMISSION_PRESETS = new Set(['danger-full-access', 'workspace-write'])
const SESSION_RUNTIME_FIELDS = new Set(['permissionPreset', 'subagents'])
const READ_ONLY_MIGRATION_ERROR_CODES = new Set(['EACCES', 'EROFS', 'EBUSY', 'EPERM', 'ETXTBSY', 'ELOCKED'])
const LEGACY_STATE_MARKERS = Symbol('legacyStateMarkers')
const DEFAULT_FILE_OPS = { readFile, writeFile, rename, rm, mkdir }
const migratedStateCache = new Map()
// 1.8.3：默认文件 IO 下的读路径内存快路径，用 mtime+size 做轻量校验；自定义 fileOps（测试/只读夹具）不走缓存。
const stateFastCache = new Map()
const MAX_PINNED_COLLABORATIONS = 256
const MAX_RELATION_KEY_LENGTH = 600
const MAX_WORKSPACE_POLICIES = 256
const locks = new Map()

function initialSettings(config) {
  return normalizeSettings({ ...DEFAULT_REVIEW_SETTINGS, ...(config.reviewSettings || {}) })
}

function foldPath(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved
}

function containsFoldedPath(root, target) {
  const relative = path.relative(foldPath(root), foldPath(target))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

const SENSITIVE_REFERENCE_SEGMENTS = new Set([
  '.git', '.dsh', '.ssh', '.aws', '.gnupg', 'sessions', 'profiles', 'credentials', 'secrets',
])
const MODEL_ROUTE_EFFORTS = new Set(['max', 'xhigh', 'high', 'medium', 'low', 'off'])
const MODEL_ROUTE_FIELDS = new Set(['provider', 'model', 'reasoningEffort', 'routePool', 'fallback'])

function normalizeRouteText(value, name, max = 128) {
  if (typeof value !== 'string' || value.includes('\0') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError(`${name} must be plain text`)
  }
  const text = value.trim()
  if (!text || text.length > max) throw new TypeError(`${name} is empty or too long`)
  return text
}

function normalizeRoleRouteCandidate(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name} must be an object`)
  for (const key of Object.keys(value)) {
    if (!['provider', 'model', 'reasoningEffort'].includes(key)) throw new TypeError(`${name} has an unknown field`)
  }
  const provider = normalizeRouteText(value.provider, `${name}.provider`)
  const model = normalizeRouteText(value.model, `${name}.model`)
  if (value.reasoningEffort === undefined) return { provider, model }
  if (typeof value.reasoningEffort !== 'string' || !MODEL_ROUTE_EFFORTS.has(value.reasoningEffort)) {
    throw new TypeError(`${name}.reasoningEffort is unsupported`)
  }
  return { provider, model, reasoningEffort: value.reasoningEffort }
}

function normalizeRoleRouteList(value, name) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 10) throw new TypeError(`${name} must be an array of at most 10 routes`)
  const rows = value.map((item, index) => normalizeRoleRouteCandidate(item, `${name}[${index}]`))
  const seen = new Set()
  return rows.filter(row => {
    const key = JSON.stringify([row.provider, row.model, row.reasoningEffort ?? null])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function normalizeRoleModelRoute(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('role model route must be an object')
  for (const key of Object.keys(value)) if (!MODEL_ROUTE_FIELDS.has(key)) throw new TypeError('role model route has an unknown field')
  const hasProvider = value.provider !== undefined
  const hasModel = value.model !== undefined
  if (hasProvider !== hasModel) throw new TypeError('role model route provider and model must be provided together')
  let primary
  if (hasProvider) {
    primary = {
      provider: normalizeRouteText(value.provider, 'role model route provider'),
      model: normalizeRouteText(value.model, 'role model route model'),
    }
    if (value.reasoningEffort !== undefined) {
      if (typeof value.reasoningEffort !== 'string' || !MODEL_ROUTE_EFFORTS.has(value.reasoningEffort)) {
        throw new TypeError('role model route reasoningEffort is unsupported')
      }
      primary.reasoningEffort = value.reasoningEffort
    }
  } else if (value.reasoningEffort !== undefined) {
    throw new TypeError('role model route reasoningEffort requires provider and model')
  }
  const routePool = normalizeRoleRouteList(value.routePool, 'role model route routePool')
  const fallback = normalizeRoleRouteList(value.fallback, 'role model route fallback')
  if (!primary && !routePool?.length && !fallback?.length) {
    throw new TypeError('role model route requires provider/model or route candidates')
  }
  return {
    ...(primary || {}),
    ...(routePool === undefined ? {} : { routePool }),
    ...(fallback === undefined ? {} : { fallback }),
  }
}

function normalizeWorkspacePolicyId(value, name = 'workspacePolicies key') {
  if (typeof value !== 'string' || [...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
    throw new TypeError(`${name} must be plain text`)
  }
  const normalized = value.trim()
  if (!normalized || normalized.length > 256) throw new TypeError(`${name} is empty or too long`)
  return normalized
}

export function normalizeWorkspacePolicies(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('workspacePolicies must be an object keyed by workspace id')
  }
  const entries = Object.entries(value)
  if (entries.length > MAX_WORKSPACE_POLICIES) throw new TypeError(`workspacePolicies must contain at most ${MAX_WORKSPACE_POLICIES} workspaces`)
  const policies = {}
  for (const [rawWorkspaceId, policy] of entries) {
    const workspaceId = normalizeWorkspacePolicyId(rawWorkspaceId)
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) || Object.getPrototypeOf(policy) !== Object.prototype) {
      throw new TypeError(`workspacePolicies.${workspaceId} must be an object`)
    }
    for (const key of Object.keys(policy)) {
      if (!WORKSPACE_POLICY_FIELDS.has(key)) throw new TypeError(`workspacePolicies.${workspaceId} has an unknown field: ${key}`)
    }
    const normalized = {}
    if (policy.enabled !== undefined) {
      if (typeof policy.enabled !== 'boolean') throw new TypeError(`workspacePolicies.${workspaceId}.enabled must be a boolean`)
      normalized.enabled = policy.enabled
    }
    if (policy.proactivity !== undefined) {
      if (!COLLAB_PROACTIVITY_LEVELS.includes(policy.proactivity)) {
        throw new TypeError(`workspacePolicies.${workspaceId}.proactivity must be one of manual, low, normal, high`)
      }
      normalized.proactivity = policy.proactivity
    }
    if (policy.maxAutoCollabPerTask !== undefined) {
      if (!Number.isSafeInteger(policy.maxAutoCollabPerTask) || policy.maxAutoCollabPerTask < 0) {
        throw new RangeError(`workspacePolicies.${workspaceId}.maxAutoCollabPerTask must be a non-negative safe integer`)
      }
      normalized.maxAutoCollabPerTask = policy.maxAutoCollabPerTask
    }
    policies[workspaceId] = normalized
  }
  return policies
}

function workspaceRegistryRows(registry) {
  try {
    const rows = registry?.list?.()
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

export function resolveWorkspacePolicy(settings = {}, context = {}) {
  const global = {
    proactivity: COLLAB_PROACTIVITY_LEVELS.includes(settings.collabProactivity) ? settings.collabProactivity : 'normal',
    maxAutoCollabPerTask: Number.isSafeInteger(settings.maxAutoCollabPerTask) && settings.maxAutoCollabPerTask >= 0
      ? settings.maxAutoCollabPerTask
      : 0,
  }
  const policies = normalizeWorkspacePolicies(settings.workspacePolicies || {})
  const rows = workspaceRegistryRows(context.workspaceRegistry)
  let workspaceId = typeof context.workspaceId === 'string' && context.workspaceId.trim() ? context.workspaceId.trim() : ''
  let workspaceKnown = Boolean(workspaceId && rows.some(row => (row?.id || row?.workspaceId) === workspaceId))
  if (!workspaceId && typeof context.sessionId === 'string' && context.sessionId.trim()) {
    const row = rows.find(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(context.sessionId))
    workspaceId = typeof row?.id === 'string' && row.id ? row.id : typeof row?.workspaceId === 'string' ? row.workspaceId : ''
    workspaceKnown = Boolean(workspaceId)
  }
  if (!workspaceId && typeof context.cwd === 'string' && context.cwd.trim()) {
    const target = path.resolve(context.cwd.trim())
    const row = rows.find(item => typeof item?.path === 'string' && item.path && containsFoldedPath(item.path, target))
    workspaceId = typeof row?.id === 'string' && row.id ? row.id : typeof row?.workspaceId === 'string' ? row.workspaceId : ''
    workspaceKnown = Boolean(workspaceId)
  }
  const override = workspaceId && Object.hasOwn(policies, workspaceId) ? policies[workspaceId] : undefined
  return {
    ...global,
    ...(override || {}),
    workspaceId: workspaceId || undefined,
    workspaceKnown,
    policySource: override ? 'workspace' : 'global',
  }
}

export function normalizeSessionDefaults(value = {}) {
  if (value === undefined) value = {}
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('sessionDefaults must be an object')
  }
  for (const key of Object.keys(value)) {
    if (!SESSION_RUNTIME_FIELDS.has(key)) throw new TypeError(`sessionDefaults has an unknown field: ${key}`)
  }
  const normalized = { ...DEFAULT_REVIEW_SETTINGS.sessionDefaults }
  if (value.permissionPreset !== undefined) {
    if (typeof value.permissionPreset !== 'string' || !SESSION_RUNTIME_PERMISSION_PRESETS.has(value.permissionPreset)) {
      throw new TypeError('sessionDefaults.permissionPreset must be danger-full-access or workspace-write')
    }
    normalized.permissionPreset = value.permissionPreset
  }
  if (value.subagents !== undefined) {
    if (typeof value.subagents !== 'boolean') throw new TypeError('sessionDefaults.subagents must be a boolean')
    normalized.subagents = value.subagents
  }
  return normalized
}

export function normalizeRoleOverrides(value = {}) {
  if (value === undefined) value = {}
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('roleOverrides must be an object keyed by built-in collaboration role')
  }
  const overrides = {}
  for (const [roleId, raw] of Object.entries(value)) {
    if (!COLLAB_ROLE_IDS.includes(roleId)) throw new TypeError(`roleOverrides has unknown role: ${roleId}`)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
      throw new TypeError(`roleOverrides.${roleId} must be an object`)
    }
    for (const key of Object.keys(raw)) {
      if (!SESSION_RUNTIME_FIELDS.has(key)) throw new TypeError(`roleOverrides.${roleId} has an unknown field: ${key}`)
    }
    const override = {}
    if (raw.permissionPreset !== undefined) {
      if (typeof raw.permissionPreset !== 'string' || !SESSION_RUNTIME_PERMISSION_PRESETS.has(raw.permissionPreset)) {
        throw new TypeError(`roleOverrides.${roleId}.permissionPreset must be danger-full-access or workspace-write`)
      }
      override.permissionPreset = raw.permissionPreset
    }
    if (raw.subagents !== undefined) {
      if (typeof raw.subagents !== 'boolean') throw new TypeError(`roleOverrides.${roleId}.subagents must be a boolean`)
      override.subagents = raw.subagents
    }
    overrides[roleId] = override
  }
  return overrides
}

// Only session runtime lives here: task accessMode/writeScopes stay with resolveCollabRoleAccess.
export function resolveSessionRuntime(roleId, settings = {}, explicit) {
  const defaults = normalizeSessionDefaults(settings?.sessionDefaults)
  const overrides = normalizeRoleOverrides(settings?.roleOverrides)
  const override = typeof roleId === 'string' && Object.hasOwn(overrides, roleId) ? overrides[roleId] : undefined
  let explicitPermissionPreset
  let explicitSubagents
  if (explicit !== undefined) {
    if (!explicit || typeof explicit !== 'object' || Array.isArray(explicit)) throw new TypeError('explicit session runtime must be an object')
    if (explicit.permissionPreset !== undefined) {
      if (typeof explicit.permissionPreset !== 'string' || !SESSION_RUNTIME_PERMISSION_PRESETS.has(explicit.permissionPreset)) {
        throw new TypeError('explicit permissionPreset must be danger-full-access or workspace-write')
      }
      explicitPermissionPreset = explicit.permissionPreset
    }
    if (explicit.subagents !== undefined) {
      if (typeof explicit.subagents !== 'boolean') throw new TypeError('explicit subagents must be a boolean')
      explicitSubagents = explicit.subagents
    }
  }
  const permissionPreset = explicitPermissionPreset ?? override?.permissionPreset ?? defaults.permissionPreset
  const subagents = explicitSubagents ?? override?.subagents ?? defaults.subagents
  const source = explicitPermissionPreset !== undefined || explicitSubagents !== undefined
    ? 'explicit'
    : override ? 'roleOverrides' : 'sessionDefaults'
  return { permissionPreset, subagents, roleId, source }
}

export function normalizeModules(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('modules must be an object')
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(DEFAULT_REVIEW_SETTINGS.modules, key)) throw new TypeError(`unknown module: ${key}`)
    if (typeof value[key] !== 'boolean') throw new TypeError(`module ${key} must be a boolean`)
  }
  return { ...DEFAULT_REVIEW_SETTINGS.modules, ...value }
}

export function normalizeSettings(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('settings must be an object')
  const merged = { ...DEFAULT_REVIEW_SETTINGS, ...value, schedulingPolicy: SCHEDULING_POLICY }
  const settings = Object.fromEntries(Object.keys(DEFAULT_REVIEW_SETTINGS).map(key => [key, key === 'modules' ? normalizeModules(merged[key]) : merged[key]]))
  for (const key of ['reviewProvider', 'reviewModel', 'defaultWorkspace']) {
    if (typeof settings[key] !== 'string') throw new TypeError(`${key} must be text`)
    settings[key] = settings[key].trim()
  }
  if (typeof settings.reviewPreset !== 'string' || !settings.reviewPreset.trim() || settings.reviewPreset.length > 64) {
    throw new TypeError('reviewPreset must be non-empty text')
  }
  settings.reviewPreset = settings.reviewPreset.trim()
  if (!settings.defaultWorkspace) throw new TypeError('defaultWorkspace must not be empty')
  if (settings.reviewModel && !settings.reviewProvider) {
    throw new TypeError('reviewModel requires reviewProvider')
  }
  if (settings.defaultView !== 'relationships' && settings.defaultView !== 'tasks') {
    throw new TypeError('defaultView must be relationships or tasks')
  }
  if (!COLLAB_PROACTIVITY_LEVELS.includes(settings.collabProactivity)) {
    throw new TypeError('collabProactivity must be one of manual, low, normal, high')
  }
  if (!['danger-full-access', 'workspace-write'].includes(settings.spawnPermissionPreset)) {
    throw new TypeError('spawnPermissionPreset must be danger-full-access or workspace-write')
  }
  settings.sessionDefaults = normalizeSessionDefaults(settings.sessionDefaults)
  settings.roleOverrides = normalizeRoleOverrides(settings.roleOverrides)
  if (!settings.roleDefaultAccessModes || typeof settings.roleDefaultAccessModes !== 'object' || Array.isArray(settings.roleDefaultAccessModes)) {
    throw new TypeError('roleDefaultAccessModes must be an object')
  }
  const roleDefaultAccessModes = {}
  for (const [roleId, mode] of Object.entries(settings.roleDefaultAccessModes)) {
    if (!COLLAB_ROLE_IDS.includes(roleId)) throw new TypeError(`roleDefaultAccessModes has unknown role: ${roleId}`)
    if (mode !== 'read' && mode !== 'write') throw new TypeError(`roleDefaultAccessModes.${roleId} must be read or write`)
    roleDefaultAccessModes[roleId] = mode
  }
  settings.roleDefaultAccessModes = roleDefaultAccessModes
  if (!settings.roleModelRoutes || typeof settings.roleModelRoutes !== 'object' || Array.isArray(settings.roleModelRoutes)) {
    throw new TypeError('roleModelRoutes must be an object keyed by built-in collaboration role')
  }
  const roleModelRoutes = {}
  for (const [roleId, routeValue] of Object.entries(settings.roleModelRoutes)) {
    if (!COLLAB_ROLE_IDS.includes(roleId)) throw new TypeError(`roleModelRoutes has unknown role: ${roleId}`)
    roleModelRoutes[roleId] = normalizeRoleModelRoute(routeValue)
  }
  settings.roleModelRoutes = roleModelRoutes
  settings.workspacePolicies = normalizeWorkspacePolicies(settings.workspacePolicies)
  for (const key of ['smartWorkspace', 'showStats', 'moveCompletedToHistory', 'moveCancelledToHistory', 'autoArchiveEnabled', 'hideArchivedCollabSessions', 'reviewFullAccess', 'reviewSubagents']) {
    if (typeof settings[key] !== 'boolean') throw new TypeError(`${key} must be a boolean`)
  }
  for (const key of ['maxConcurrent', 'maxAutoCollabPerTask', 'archiveConcurrency', 'temporaryArchiveMinutes', 'reusedArchiveHours', 'historyRetentionDays']) {
    if (!Number.isSafeInteger(settings[key]) || settings[key] < 0) {
      throw new RangeError(`${key} must be a non-negative safe integer`)
    }
  }
  if (!Number.isInteger(settings.pollIntervalMs) || settings.pollIntervalMs < 2000 || settings.pollIntervalMs > 60000) {
    throw new RangeError('pollIntervalMs must be an integer from 2000 to 60000')
  }
  if (!Array.isArray(settings.pinnedCollaborations) || settings.pinnedCollaborations.length > MAX_PINNED_COLLABORATIONS) {
    throw new TypeError(`pinnedCollaborations must be an array of at most ${MAX_PINNED_COLLABORATIONS} relation keys`)
  }
  const pins = new Set()
  for (const key of settings.pinnedCollaborations) {
    if (typeof key !== 'string' || !key.trim() || key.length > MAX_RELATION_KEY_LENGTH
      || [...key].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
      throw new TypeError(`pinnedCollaborations entries must be nonempty strings of at most ${MAX_RELATION_KEY_LENGTH} characters`)
    }
    pins.add(key.trim())
  }
  settings.pinnedCollaborations = [...pins]
  if (!Array.isArray(settings.routePool) || settings.routePool.length > 64) {
    throw new TypeError('routePool must be an array of at most 64 provider/model entries')
  }
  const routePool = []
  for (const entry of settings.routePool) {
    if (typeof entry !== 'string') throw new TypeError('routePool entries must be provider/model text')
    const normalized = entry.trim()
    if (!normalized) continue
    if (normalized.length > 160 || !/^[^\s/]+\/[^\s/]+$/.test(normalized)) {
      throw new TypeError('routePool entries must use provider/model format')
    }
    if (!routePool.includes(normalized)) routePool.push(normalized)
  }
  settings.routePool = routePool
  if (!Array.isArray(settings.readOnlyReferenceRoots) || settings.readOnlyReferenceRoots.length > 32) {
    throw new TypeError('readOnlyReferenceRoots must be an array of at most 32 absolute directory paths')
  }
  const roots = []
  const rootKeys = new Set()
  for (const entry of settings.readOnlyReferenceRoots) {
    if (typeof entry !== 'string') throw new TypeError('readOnlyReferenceRoots entries must be absolute directory paths')
    const trimmed = entry.trim()
    if (!trimmed) continue
    if (trimmed.length > 1024 || /[\u0000-\u001f\u007f]/.test(trimmed) || !path.isAbsolute(trimmed)) {
      throw new TypeError('readOnlyReferenceRoots entries must be absolute directory paths')
    }
    const normalized = path.normalize(trimmed)
    const { root } = path.parse(normalized)
    const withoutTrailing = normalized.length > root.length ? normalized.replace(/[\\/]+$/, '') : normalized
    const home = foldPath(os.homedir())
    const dshHome = foldPath(process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'))
    if (foldPath(withoutTrailing) === foldPath(root)
      || withoutTrailing.split(/[\\/]/).some(segment => SENSITIVE_REFERENCE_SEGMENTS.has(segment.toLocaleLowerCase('en-US')))
      || containsFoldedPath(withoutTrailing, home) || containsFoldedPath(withoutTrailing, dshHome)) {
      throw new TypeError('readOnlyReferenceRoots must not expose a filesystem root, home, DSH home, sessions/profiles, credentials, or .git directory')
    }
    const key = foldPath(withoutTrailing)
    if (rootKeys.has(key)) continue
    rootKeys.add(key)
    roots.push(withoutTrailing)
  }
  settings.readOnlyReferenceRoots = roots
  return settings
}

export function resolveReviewStateFile(config = {}) {
  if (typeof config.reviewStateFile === 'string' && config.reviewStateFile.trim()) {
    return path.resolve(config.reviewStateFile.trim())
  }
  const taskFile = typeof config.stateFile === 'string' && config.stateFile.trim()
    ? path.resolve(config.stateFile.trim())
    : defaultStateFile()
  return path.join(path.dirname(taskFile), 'reviews.json')
}

function blankState(config) {
  return { version: FORMAT_VERSION, schemaVersion: STATE_SCHEMA_VERSION, settings: initialSettings(config), requests: [], settingsFileGeneration: 0 }
}

function validateState(value, config) {
  if (!value || typeof value !== 'object' || value.version !== FORMAT_VERSION || !Array.isArray(value.requests)) {
    throw new TypeError('review state has an unsupported or invalid format')
  }
  if (value.schemaVersion !== undefined && value.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new TypeError('review state has an unsupported schemaVersion')
  }
  if (value.settingsFileGeneration !== undefined && (!Number.isSafeInteger(value.settingsFileGeneration) || value.settingsFileGeneration < 0)) {
    throw new TypeError('review state settings file generation is invalid')
  }
  const rawSettings = value.settings && typeof value.settings === 'object' && !Array.isArray(value.settings) ? value.settings : {}
  const markers = {
    explicitSpawnPermissionPreset: Object.hasOwn(rawSettings, 'spawnPermissionPreset'),
    explicitReviewFullAccess: Object.hasOwn(rawSettings, 'reviewFullAccess'),
  }
  const settings = normalizeSettings(value.settings)
  for (const request of value.requests) {
    if (!request || typeof request !== 'object' || typeof request.requesterId !== 'string'
      || typeof request.requestId !== 'string' || typeof request.fingerprint !== 'string') {
      throw new TypeError('review state contains an invalid request record')
    }
  }
  const state = {
    version: FORMAT_VERSION,
    ...(value.schemaVersion === STATE_SCHEMA_VERSION ? { schemaVersion: STATE_SCHEMA_VERSION } : {}),
    settings,
    settingsFileGeneration: value.settingsFileGeneration ?? 0,
    requests: value.requests,
  }
  Object.defineProperty(state, LEGACY_STATE_MARKERS, { value: markers, enumerable: false })
  return state
}

export function migrateLegacyRuntimeSettings(state) {
  if (!state || state.schemaVersion === STATE_SCHEMA_VERSION) return false
  const settings = state.settings
  const markers = state[LEGACY_STATE_MARKERS]
  let permissionPreset
  if (markers?.explicitSpawnPermissionPreset) {
    permissionPreset = settings.spawnPermissionPreset === 'workspace-write' ? 'workspace-write' : 'danger-full-access'
  } else if (markers?.explicitReviewFullAccess) {
    permissionPreset = settings.reviewFullAccess === false ? 'workspace-write' : 'danger-full-access'
  } else {
    permissionPreset = settings.sessionDefaults?.permissionPreset || 'danger-full-access'
  }
  settings.sessionDefaults = normalizeSessionDefaults({ permissionPreset, subagents: settings.reviewSubagents })
  settings.roleOverrides = {}
  state.schemaVersion = STATE_SCHEMA_VERSION
  return true
}

function fileOps(config) {
  const custom = config?.fileOps
  return custom ? { ...DEFAULT_FILE_OPS, ...custom } : DEFAULT_FILE_OPS
}

async function readState(file, config) {
  try {
    return validateState(JSON.parse(await fileOps(config).readFile(file, 'utf8')), config)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return blankState(config)
  }
}

function withFileLock(file, operation) {
  const previous = locks.get(file) || Promise.resolve()
  const current = previous.then(operation, operation)
  const settled = current.then(() => undefined, () => undefined)
  locks.set(file, settled)
  return current.finally(() => {
    if (locks.get(file) === settled) locks.delete(file)
  })
}

async function writeState(file, state, config) {
  const io = fileOps(config)
  // settingsFileGeneration 随 settings.json 原子落盘：写盘成功后才在调用方持有的 state 上生效。
  const next = { ...state, settingsFileGeneration: (Number.isSafeInteger(state.settingsFileGeneration) ? state.settingsFileGeneration : 0) + 1 }
  await io.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await io.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    await io.rename(temporary, file)
  } catch (error) {
    await io.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  state.settingsFileGeneration = next.settingsFileGeneration
}

async function stateSignature(file) {
  try {
    const info = await stat(file)
    return `${info.mtimeMs}:${info.size}`
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing'
    throw error
  }
}

function cacheState(file, state, signature) {
  stateFastCache.set(file, { signature, state: structuredClone(state) })
}

// rpc 组合 snapshot generation 的 settings 分量；只读内存快路径，不回读磁盘。
export function settingsFileGeneration(config = {}) {
  const file = resolveReviewStateFile(config)
  const cached = stateFastCache.get(file) || migratedStateCache.get(file)
  return Number.isSafeInteger(cached?.state?.settingsFileGeneration ?? cached?.settingsFileGeneration)
    ? (cached?.state?.settingsFileGeneration ?? cached?.settingsFileGeneration)
    : 0
}

export async function loadReviewState(config = {}) {
  const file = resolveReviewStateFile(config)
  return withFileLock(file, async () => {
    if (migratedStateCache.has(file)) return structuredClone(migratedStateCache.get(file))
    const useFastPath = !config?.fileOps
    if (useFastPath) {
      const signature = await stateSignature(file)
      const cached = stateFastCache.get(file)
      if (cached && cached.signature === signature) return structuredClone(cached.state)
    }
    const state = await readState(file, config)
    if (migrateLegacyRuntimeSettings(state)) {
      try {
        await writeState(file, state, config)
      } catch (error) {
        if (!READ_ONLY_MIGRATION_ERROR_CODES.has(error?.code)) throw error
        config.logger?.warn?.(`session-collab: settings migration could not be persisted yet: ${error?.message || error}`)
        migratedStateCache.set(file, structuredClone(state))
      }
    }
    if (useFastPath) cacheState(file, state, await stateSignature(file))
    return structuredClone(state)
  })
}

export async function updateReviewState(config = {}, update) {
  if (typeof update !== 'function') throw new TypeError('review state update must be a function')
  const file = resolveReviewStateFile(config)
  return withFileLock(file, async () => {
    const state = await readState(file, config)
    migrateLegacyRuntimeSettings(state)
    const result = update(state)
    state.settings = normalizeSettings(state.settings)
    await writeState(file, state, config)
    migratedStateCache.delete(file)
    if (!config?.fileOps) cacheState(file, state, await stateSignature(file))
    return structuredClone(result)
  })
}

export async function loadSettings(config = {}) {
  return (await loadReviewState(config)).settings
}

export async function listCreatedReviewSessionIds(config = {}) {
  const { requests } = await loadReviewState(config)
  return [...new Set(requests.flatMap(request => request.status === 'delegated'
    && typeof request.sessionId === 'string' && request.sessionId.startsWith('session-')
    ? [request.sessionId]
    : []))]
}

export async function saveSettings(config = {}, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('settings patch must be an object')
  for (const key of Object.keys(patch)) {
    if (!SETTING_KEYS.has(key)) throw new TypeError(`unknown review setting: ${key}`)
    if (LEGACY_PERMISSION_SETTING_KEYS.has(key)) throw new TypeError(`legacy review permission setting is read-only: ${key}`)
  }
  return updateReviewState(config, (state) => {
    const next = { ...patch }
    if (Object.hasOwn(next, 'sessionDefaults')) {
      if (!next.sessionDefaults || typeof next.sessionDefaults !== 'object' || Array.isArray(next.sessionDefaults)) throw new TypeError('sessionDefaults must be an object')
      // A partial runtime patch updates only the named defaults; it must not silently reset the other field.
      next.sessionDefaults = { ...state.settings.sessionDefaults, ...next.sessionDefaults }
    }
    if (Object.hasOwn(next, 'modules')) {
      next.modules = normalizeModules({ ...state.settings.modules, ...next.modules })
    }
    state.settings = normalizeSettings({ ...state.settings, ...next })
    return state.settings
  })
}
