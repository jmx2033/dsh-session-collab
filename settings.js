import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { defaultStateFile } from './store.js'
import { COLLAB_ROLE_IDS } from './collab-roles.js'

export const REVIEW_PRESET = 'dsh-stack'
export const FALLBACK_REVIEW_PRESET = 'standard'
export const SCHEDULING_POLICY = 'target-session'
export const DEFAULT_REVIEW_SETTINGS = Object.freeze({
  reviewProvider: '',
  reviewModel: '',
  routePool: [],
  defaultWorkspace: 'D:\\code_review',
  smartWorkspace: true,
  maxConcurrent: 0,
  archiveConcurrency: 1,
  pollIntervalMs: 5000,
  reviewPreset: REVIEW_PRESET,
  reviewFullAccess: true,
  reviewSubagents: true,
  spawnPermissionPreset: 'danger-full-access',
  roleDefaultAccessModes: {},
  defaultView: 'relationships',
  showStats: true,
  moveCompletedToHistory: true,
  moveCancelledToHistory: true,
  autoArchiveEnabled: true,
  temporaryArchiveMinutes: 30,
  reusedArchiveHours: 24,
  pinnedCollaborations: [],
  historyRetentionDays: 0,
  schedulingPolicy: SCHEDULING_POLICY,
})

const FORMAT_VERSION = 1
const SETTING_KEYS = new Set(Object.keys(DEFAULT_REVIEW_SETTINGS))
const MAX_PINNED_COLLABORATIONS = 256
const MAX_RELATION_KEY_LENGTH = 600
const locks = new Map()

function initialSettings(config) {
  return normalizeSettings({ ...DEFAULT_REVIEW_SETTINGS, ...(config.reviewSettings || {}) })
}

export function normalizeSettings(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('settings must be an object')
  const merged = { ...DEFAULT_REVIEW_SETTINGS, ...value, schedulingPolicy: SCHEDULING_POLICY }
  const settings = Object.fromEntries(Object.keys(DEFAULT_REVIEW_SETTINGS).map(key => [key, merged[key]]))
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
  if (!['danger-full-access', 'workspace-write'].includes(settings.spawnPermissionPreset)) {
    throw new TypeError('spawnPermissionPreset must be danger-full-access or workspace-write')
  }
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
  for (const key of ['smartWorkspace', 'showStats', 'moveCompletedToHistory', 'moveCancelledToHistory', 'autoArchiveEnabled', 'reviewFullAccess', 'reviewSubagents']) {
    if (typeof settings[key] !== 'boolean') throw new TypeError(`${key} must be a boolean`)
  }
  for (const key of ['maxConcurrent', 'archiveConcurrency', 'temporaryArchiveMinutes', 'reusedArchiveHours', 'historyRetentionDays']) {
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
  return { version: FORMAT_VERSION, settings: initialSettings(config), requests: [] }
}

function validateState(value, config) {
  if (!value || typeof value !== 'object' || value.version !== FORMAT_VERSION || !Array.isArray(value.requests)) {
    throw new TypeError('review state has an unsupported or invalid format')
  }
  const settings = normalizeSettings(value.settings)
  for (const request of value.requests) {
    if (!request || typeof request !== 'object' || typeof request.requesterId !== 'string'
      || typeof request.requestId !== 'string' || typeof request.fingerprint !== 'string') {
      throw new TypeError('review state contains an invalid request record')
    }
  }
  return { version: FORMAT_VERSION, settings, requests: value.requests }
}

async function readState(file, config) {
  try {
    return validateState(JSON.parse(await readFile(file, 'utf8')), config)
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

async function writeState(file, state) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

export async function loadReviewState(config = {}) {
  const file = resolveReviewStateFile(config)
  return withFileLock(file, async () => structuredClone(await readState(file, config)))
}

export async function updateReviewState(config = {}, update) {
  if (typeof update !== 'function') throw new TypeError('review state update must be a function')
  const file = resolveReviewStateFile(config)
  return withFileLock(file, async () => {
    const state = await readState(file, config)
    const result = update(state)
    state.settings = normalizeSettings(state.settings)
    await writeState(file, state)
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
  }
  return updateReviewState(config, (state) => {
    state.settings = normalizeSettings({ ...state.settings, ...patch })
    return state.settings
  })
}
