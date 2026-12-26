import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { normalizeWriteAccess } from './write-safety.js'
import { COLLAB_ROLE_IDS, getBuiltinCollabRole } from './collab-roles.js'
import { resolveReviewStateFile } from './settings.js'

const FORMAT_VERSION = 1
const CUSTOM_ROLE_PATTERN = /^custom\.[a-z0-9][a-z0-9_.-]{0,56}$/
const REASONING_EFFORTS = new Set(['max', 'xhigh', 'high', 'medium', 'low', 'off'])
const INPUT_FIELDS = new Set([
  'id', 'label', 'name', 'titlePrefix', 'defaultAccessMode', 'repoPath', 'suggestedWriteScopes',
  'defaultAgentPreset', 'modelRoute', 'systemPrompt', 'rules', 'enabled',
])
const STORED_FIELDS = new Set([...INPUT_FIELDS, 'createdAt', 'updatedAt', 'deletedAt'])
const ROUTE_FIELDS = new Set(['provider', 'model', 'reasoningEffort'])
const MODEL_ROUTE_FIELDS = new Set(['provider', 'model', 'reasoningEffort', 'routePool', 'fallback'])
const FILE_LOCKS = new Map()

function textField(value, name, { required = false, max = 256 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new TypeError(`${name} is required`)
    return undefined
  }
  if (typeof value !== 'string' || value.includes('\0') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError(`${name} must be plain text`)
  }
  const text = value.trim()
  if (!text || text.length > max) throw new TypeError(`${name} is empty or too long`)
  return text
}

function normalizedLabel(input) {
  const raw = input.label ?? input.name
  const label = textField(raw, 'label', { required: true, max: 64 })
  if (label !== label.replace(/\s+/g, ' ')) return label.replace(/\s+/g, ' ')
  return label
}

function normalizedPrefix(value, label) {
  const prefix = value === undefined ? `同砚·${label}：` : textField(value, 'titlePrefix', { required: true, max: 64 })
  if (!prefix.startsWith('同砚·') || !prefix.endsWith('：') || prefix.length > 64) {
    throw new TypeError('titlePrefix must start with 同砚· and end with ：')
  }
  return prefix
}

function normalizeScopes(value) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new TypeError('suggestedWriteScopes must be an array')
  if (!value.length) return []
  return normalizeWriteAccess({ repoPath: process.cwd(), accessMode: 'write', writeScopes: value }).writeScopes
}

function normalizeRouteCandidate(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name} must be an object`)
  for (const key of Object.keys(value)) if (!ROUTE_FIELDS.has(key)) throw new TypeError(`${name} has an unknown field`)
  const provider = textField(value.provider, `${name}.provider`, { required: true, max: 128 })
  const model = textField(value.model, `${name}.model`, { required: true, max: 128 })
  const effort = value.reasoningEffort === undefined ? undefined : textField(value.reasoningEffort, `${name}.reasoningEffort`, { max: 16 })
  if (effort !== undefined && !REASONING_EFFORTS.has(effort)) throw new TypeError(`${name}.reasoningEffort is unsupported`)
  return { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
}

function normalizeRouteList(value, name) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 10) throw new TypeError(`${name} must be an array of at most 10 routes`)
  const rows = value.map((item, index) => normalizeRouteCandidate(item, `${name}[${index}]`))
  const seen = new Set()
  return rows.filter(row => {
    const key = `${row.provider}\u0000${row.model}\u0000${row.reasoningEffort ?? ''}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function normalizeModelRoute(value) {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('modelRoute must be an object')
  for (const key of Object.keys(value)) if (!MODEL_ROUTE_FIELDS.has(key)) throw new TypeError('modelRoute has an unknown field')
  const hasProvider = value.provider !== undefined
  const hasModel = value.model !== undefined
  if (hasProvider !== hasModel) throw new TypeError('modelRoute provider and model must be provided together')
  const reasoningEffort = value.reasoningEffort === undefined
    ? undefined
    : textField(value.reasoningEffort, 'modelRoute.reasoningEffort', { max: 16 })
  if (reasoningEffort !== undefined && !REASONING_EFFORTS.has(reasoningEffort)) {
    throw new TypeError('modelRoute.reasoningEffort is unsupported')
  }
  if (reasoningEffort !== undefined && !hasProvider) throw new TypeError('modelRoute reasoningEffort requires provider and model')
  const routePool = normalizeRouteList(value.routePool, 'modelRoute.routePool')
  const fallback = normalizeRouteList(value.fallback, 'modelRoute.fallback')
  const primary = hasProvider ? {
    provider: textField(value.provider, 'modelRoute.provider', { required: true, max: 128 }),
    model: textField(value.model, 'modelRoute.model', { required: true, max: 128 }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  } : undefined
  if (!primary && !routePool?.length && !fallback?.length) throw new TypeError('modelRoute requires provider/model or route candidates')
  return {
    ...(primary ?? {}),
    ...(routePool === undefined ? {} : { routePool }),
    ...(fallback === undefined ? {} : { fallback }),
  }
}

function normalizeRules(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20) throw new TypeError('rules must be an array of at most 20 items')
  return value.map((item, index) => textField(item, `rules[${index}]`, { required: true, max: 500 }))
}

function normalizeRepositoryDefault(value) {
  const repoPath = textField(value, 'repoPath', { max: 4096 })
  if (repoPath === undefined) return undefined
  if (!path.isAbsolute(repoPath) && !path.win32.isAbsolute(repoPath)) throw new TypeError('repoPath must be absolute')
  return repoPath
}

function validateCustomRoleId(value) {
  if (typeof value !== 'string' || !CUSTOM_ROLE_PATTERN.test(value) || COLLAB_ROLE_IDS.includes(value)) {
    throw new TypeError('id must be custom.<slug>')
  }
  return value
}

export function normalizeCustomRoleInput(input, { stored = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('custom role must be an object')
  const allowed = stored ? STORED_FIELDS : INPUT_FIELDS
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new TypeError(`custom role has an unknown field: ${key}`)
  const id = validateCustomRoleId(input.id)
  const label = normalizedLabel(input)
  const titlePrefix = normalizedPrefix(input.titlePrefix, label)
  const defaultAccessMode = input.defaultAccessMode === undefined ? 'read' : input.defaultAccessMode
  if (defaultAccessMode !== 'read' && defaultAccessMode !== 'write') throw new TypeError('defaultAccessMode must be read or write')
  const repoPath = normalizeRepositoryDefault(input.repoPath)
  const suggestedWriteScopes = normalizeScopes(input.suggestedWriteScopes)
  const defaultAgentPreset = input.defaultAgentPreset === undefined
    ? 'standard'
    : textField(input.defaultAgentPreset, 'defaultAgentPreset', { required: true, max: 64 })
  const modelRoute = normalizeModelRoute(input.modelRoute)
  const systemPrompt = input.systemPrompt === undefined || input.systemPrompt === '' || input.systemPrompt === null
    ? undefined
    : textField(input.systemPrompt, 'systemPrompt', { max: 4000 })
  const rules = normalizeRules(input.rules)
  const enabled = input.enabled === undefined ? true : input.enabled
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean')
  return {
    id, label, titlePrefix, defaultAccessMode,
    ...(repoPath === undefined ? {} : { repoPath }),
    suggestedWriteScopes,
    defaultAgentPreset,
    ...(modelRoute === undefined ? {} : { modelRoute }),
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    rules,
    enabled,
  }
}

function normalizeStoredRole(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('stored custom role must be an object')
  for (const key of Object.keys(value)) if (!STORED_FIELDS.has(key)) throw new TypeError(`stored custom role has an unknown field: ${key}`)
  const role = normalizeCustomRoleInput(value, { stored: true })
  const createdAt = textField(value.createdAt, 'createdAt', { required: true, max: 64 })
  const updatedAt = textField(value.updatedAt, 'updatedAt', { required: true, max: 64 })
  const deletedAt = value.deletedAt === undefined ? undefined : textField(value.deletedAt, 'deletedAt', { required: true, max: 64 })
  return { ...role, createdAt, updatedAt, ...(deletedAt === undefined ? {} : { deletedAt }) }
}

export function resolveCollabRoleConfigFile(config = {}) {
  if (typeof config.collabRoleConfigFile === 'string' && config.collabRoleConfigFile.trim()) {
    return path.resolve(config.collabRoleConfigFile.trim())
  }
  return path.join(path.dirname(resolveReviewStateFile(config)), 'collab-roles.json')
}

function validateState(value) {
  if (!value || typeof value !== 'object' || value.version !== FORMAT_VERSION || !Array.isArray(value.roles)) {
    throw new TypeError('collab role state has an unsupported or invalid format')
  }
  const roles = value.roles.map(normalizeStoredRole)
  if (new Set(roles.map(role => role.id)).size !== roles.length) throw new TypeError('collab role state has duplicate ids')
  return { version: FORMAT_VERSION, roles }
}

async function readState(file) {
  try {
    return validateState(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return { version: FORMAT_VERSION, roles: [] }
  }
}

function withLock(file, operation) {
  const previous = FILE_LOCKS.get(file) || Promise.resolve()
  const current = previous.then(operation, operation)
  const settled = current.then(() => undefined, () => undefined)
  FILE_LOCKS.set(file, settled)
  return current.finally(() => { if (FILE_LOCKS.get(file) === settled) FILE_LOCKS.delete(file) })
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

export async function loadCustomRoleConfig(config = {}) {
  return readState(resolveCollabRoleConfigFile(config))
}

export async function listCustomRoles(config = {}, { includeDeleted = false } = {}) {
  const state = await loadCustomRoleConfig(config)
  return state.roles.filter(role => includeDeleted || !role.deletedAt).map(role => structuredClone(role))
}

export async function getCustomRole(config = {}, id, { includeDeleted = false } = {}) {
  validateCustomRoleId(id)
  const state = await loadCustomRoleConfig(config)
  const role = state.roles.find(row => row.id === id && (includeDeleted || !row.deletedAt))
  return role ? structuredClone(role) : undefined
}

export async function saveCustomRole(config = {}, input) {
  const normalized = normalizeCustomRoleInput(input)
  const file = resolveCollabRoleConfigFile(config)
  return withLock(file, async () => {
    const state = await readState(file)
    const now = new Date().toISOString()
    const index = state.roles.findIndex(role => role.id === normalized.id)
    let stored
    if (index >= 0) {
      if (state.roles[index].deletedAt) throw new TypeError('deleted custom role ids cannot be reused')
      stored = { ...normalized, createdAt: state.roles[index].createdAt, updatedAt: now }
      state.roles[index] = stored
    } else {
      stored = { ...normalized, createdAt: now, updatedAt: now }
      state.roles.push(stored)
    }
    await writeState(file, state)
    return structuredClone(stored)
  })
}

export async function softDeleteCustomRole(config = {}, id) {
  validateCustomRoleId(id)
  const file = resolveCollabRoleConfigFile(config)
  return withLock(file, async () => {
    const state = await readState(file)
    const role = state.roles.find(row => row.id === id)
    if (!role) throw new TypeError(`unknown custom role: ${id}`)
    if (!role.deletedAt) {
      role.deletedAt = new Date().toISOString()
      role.updatedAt = role.deletedAt
      await writeState(file, state)
    }
    return structuredClone(role)
  })
}

export async function resolveConfiguredCollabRole(config = {}, collabRoleId) {
  if (typeof collabRoleId === 'string' && COLLAB_ROLE_IDS.includes(collabRoleId)) return getBuiltinCollabRole(collabRoleId)
  if (typeof collabRoleId !== 'string' || !CUSTOM_ROLE_PATTERN.test(collabRoleId)) throw new TypeError(`unknown collab role: ${collabRoleId}`)
  const role = await getCustomRole(config, collabRoleId)
  if (!role || role.deletedAt || !role.enabled) throw new TypeError(`unknown or disabled collab role: ${collabRoleId}`)
  return { ...role, custom: true }
}
