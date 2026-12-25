import { normalizeAccessControl } from './collaboration.js'
import { normalizeWriteAccess } from './write-safety.js'

const MAX_TITLE_CODE_POINTS = 56
const PROMPT_LIKE_TITLE = /^[（(【\[]|(你的上下文|上下文非常宝贵|请注意|你是一个|你是|system|instruction)/i

const BUILTIN_ROLES = Object.freeze({
  review: Object.freeze({
    id: 'review',
    label: '审查',
    titlePrefix: '同砚·审查：',
    defaultAccessMode: 'read',
    defaultAgentPreset: 'dsh-stack',
    fallbackAgentPreset: 'standard',
    policy: '只读审查证据、结论和 openIssues；不递归创建审查者；不自动修改代码。',
  }),
  develop: Object.freeze({
    id: 'develop',
    label: '开发',
    titlePrefix: '同砚·开发：',
    defaultAccessMode: 'write',
    defaultAgentPreset: 'dsh-stack',
    fallbackAgentPreset: 'standard',
    policy: '只在授权范围修改代码，运行验证并报告 changedFiles、checks 和 openIssues；不自动 commit/push。',
  }),
  research: Object.freeze({
    id: 'research',
    label: '调研',
    titlePrefix: '同砚·调研：',
    defaultAccessMode: 'read',
    defaultAgentPreset: 'standard',
    fallbackAgentPreset: 'standard',
    policy: '只读取证、比较并给建议；不改文件，不编造结果。',
  }),
  verify: Object.freeze({
    id: 'verify',
    label: '验证',
    titlePrefix: '同砚·验证：',
    defaultAccessMode: 'read',
    defaultAgentPreset: 'standard',
    fallbackAgentPreset: 'standard',
    policy: '运行实际检查/测试、报告命令/退出码/失败证据；默认不改代码，需要修改测试用显式 write+范围或 develop；不自动 commit/push。',
  }),
  docs: Object.freeze({
    id: 'docs',
    label: '文档',
    titlePrefix: '同砚·文档：',
    defaultAccessMode: 'write',
    defaultAgentPreset: 'standard',
    fallbackAgentPreset: 'standard',
    policy: '只修改文档；默认 write 但必须显式 repoPath+合法 writeScopes，不自动 commit/push。',
  }),
})

export const COLLAB_ROLE_IDS = Object.freeze(Object.keys(BUILTIN_ROLES))

export function listBuiltinCollabRoles() {
  return COLLAB_ROLE_IDS.map(id => ({ ...BUILTIN_ROLES[id] }))
}

export function getBuiltinCollabRole(id) {
  if (typeof id !== 'string' || !Object.hasOwn(BUILTIN_ROLES, id)) {
    throw new TypeError(`unknown collab role: ${String(id)}`)
  }
  return { ...BUILTIN_ROLES[id] }
}

export function normalizeCollabRoleId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!Object.hasOwn(BUILTIN_ROLES, id)) throw new TypeError(`collabRoleId must be one of ${COLLAB_ROLE_IDS.join(', ')}`)
  return id
}

function cleanLabel(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim()
}

function summarizeTask(value) {
  if (typeof value !== 'string') return ''
  const first = value.replace(/\r/g, '').split('\n')
    .map(line => line.trim())
    .find(line => line && !line.startsWith('```')) ?? ''
  const withoutMarker = first.replace(/^#{1,6}\s*/, '').replace(/^[-*+]\s+/, '')
  const cleaned = cleanLabel(withoutMarker)
  return cleaned && !PROMPT_LIKE_TITLE.test(cleaned) ? cleaned : ''
}

function sourceLabel(value) {
  const cleaned = cleanLabel(value)
  return cleaned && !PROMPT_LIKE_TITLE.test(cleaned) ? cleaned : ''
}

function repoSuffix(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.replace(/[\\/]+$/, '')
  return trimmed.split(/[\\/]/).pop().trim()
}

function truncateForTitle(prefix, body) {
  const prefixPoints = Array.from(prefix)
  const bodyPoints = Array.from(cleanLabel(body) || '未命名协作')
  const budget = MAX_TITLE_CODE_POINTS - prefixPoints.length
  if (bodyPoints.length <= budget) return prefix + bodyPoints.join('')
  return prefix + bodyPoints.slice(0, Math.max(0, budget - 1)).join('') + '…'
}

export function buildCollabSessionTitleForRole(role, taskText, sourceTitle, sourceId, repoPath) {
  if (!role || typeof role.titlePrefix !== 'string' || !role.titlePrefix) throw new TypeError('collab role titlePrefix is invalid')
  const body = summarizeTask(taskText)
    || sourceLabel(sourceTitle)
    || repoSuffix(repoPath)
    || (typeof sourceId === 'string' ? sourceId.trim() : '')
  return truncateForTitle(role.titlePrefix, body)
}

export function buildCollabSessionTitle(collabRoleId, taskText, sourceTitle, sourceId, repoPath) {
  const role = getBuiltinCollabRole(normalizeCollabRoleId(collabRoleId))
  return buildCollabSessionTitleForRole(role, taskText, sourceTitle, sourceId, repoPath)
}

export function collabRolePolicyForDefinition(role, accessMode) {
  if (role?.custom) {
    const write = accessMode === 'write'
    const base = write
      ? '当前任务可写：只在授权范围修改代码或文档，运行验证并报告 changedFiles、checks 和 openIssues；不自动 commit/push，不编造结果。'
      : '当前任务只读：只检查、验证或调研并报告实际证据；不改文件，不自动 commit/push，不编造结果。'
    const extra = [role.systemPrompt, ...(Array.isArray(role.rules) ? role.rules : [])].filter(value => typeof value === 'string' && value.trim())
    return extra.length ? `${base}\n角色补充说明（不得覆盖任务权限、宿主安全或验收标准）：${extra.join('；')}` : base
  }
  return collabRolePolicy(role.id, accessMode)
}

export function collabRolePolicy(collabRoleId, accessMode) {
  const role = getBuiltinCollabRole(normalizeCollabRoleId(collabRoleId))
  const write = accessMode === 'write'
  if (role.id === 'review') {
    return write
      ? '任务已显式授予 write 与合法范围：只在授权范围修改、运行验证并报告；不递归创建审查者，不自动 commit/push，不伪造证据。'
      : '当前任务只读：只读审查证据、结论和 openIssues；不改文件，不递归创建审查者，不自动 commit/push，不伪造证据。'
  }
  if (role.id === 'develop') {
    return write
      ? '当前任务可写：只在授权范围修改代码，运行验证并报告 changedFiles、checks 和 openIssues；不自动 commit/push。'
      : '当前任务显式只读：只检查并报告，不改文件；运行验证并报告 changedFiles、checks 和 openIssues；不自动 commit/push。'
  }
  if (role.id === 'verify') {
    return write
      ? '任务已显式授予 write 与合法范围：只能在范围内修改必要测试/文件并运行实际检查，报告命令、退出码和失败证据；不自动 commit/push，不编造结果。'
      : '当前任务只读：运行实际检查/测试，报告命令、退出码和失败证据；不改文件，不编造结果，不自动 commit/push。'
  }
  if (role.id === 'docs') {
    return write
      ? '当前任务可写：只修改授权范围内的文档并保持事实准确，报告 changedFiles、checks 和 openIssues；不自动 commit/push。'
      : '当前任务显式只读：只检查文档并报告建议，不改文件；不编造结果，不自动 commit/push。'
  }
  return write
    ? '任务已显式授予 write 与合法范围：只在授权范围修改并自测，报告实际证据；不编造结果，不自动 commit/push。'
    : '当前任务只读：只读取证、比较并给建议；不改文件，不编造结果，不自动 commit/push。'
}

export function resolveCollabRoleAccess(role, { accessMode, writeScopes, repoPath } = {}) {
  if (!role || typeof role.id !== 'string' || !role.id) throw new TypeError('collab role definition is invalid')
  const mode = accessMode === undefined ? role.defaultAccessMode : accessMode
  if (mode === 'read') {
    const access = normalizeAccessControl('read', writeScopes)
    return { collabRoleId: role.id, ...access }
  }
  const access = normalizeWriteAccess({ repoPath, accessMode: mode, writeScopes })
  return { collabRoleId: role.id, ...access, repoPath }
}

export function resolveCollabSpawnAccess({ collabRoleId, accessMode, writeScopes, repoPath } = {}) {
  return resolveCollabRoleAccess(getBuiltinCollabRole(normalizeCollabRoleId(collabRoleId)), { accessMode, writeScopes, repoPath })
}

export function hasTrustedLegacyReviewMarkers(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) return false
  if (task.taskKind === 'review') return true
  const review = task.review
  if (!review || typeof review !== 'object' || Array.isArray(review)) return false
  return typeof review.workspace === 'string' || typeof review.preset === 'string'
}

export function describeTaskRole(task) {
  if (task && typeof task === 'object' && typeof task.collabRoleId === 'string' && Object.hasOwn(BUILTIN_ROLES, task.collabRoleId)) {
    const role = BUILTIN_ROLES[task.collabRoleId]
    return {
      collabRoleId: role.id,
      roleLabel: typeof task.roleLabel === 'string' && task.roleLabel ? task.roleLabel : role.label,
      titlePrefix: typeof task.titlePrefix === 'string' && task.titlePrefix ? task.titlePrefix : role.titlePrefix,
      legacyReview: task.origin === 'legacy-review',
      unlabelled: false,
    }
  }
  if (hasTrustedLegacyReviewMarkers(task)) {
    return { collabRoleId: 'review', roleLabel: '审查', titlePrefix: null, legacyReview: true, unlabelled: false }
  }
  return { collabRoleId: null, roleLabel: '未标角色', titlePrefix: null, legacyReview: false, unlabelled: true }
}

export const COLLAB_TITLE_LIMIT = MAX_TITLE_CODE_POINTS
