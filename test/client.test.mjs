import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { classifyTask, taskStats } from '../collaboration.js'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
let stateValues = []
let stateIndex = 0
let plugin
const sessionStore = new Map()
const storageControl = { failure: false }
const React = {
  Fragment: Symbol('Fragment'),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity).filter(value => value !== null && value !== undefined && value !== false) } }),
  useState(initial) {
    const index = stateIndex++
    if (index >= stateValues.length) stateValues[index] = typeof initial === 'function' ? initial() : initial
    return [stateValues[index], value => { stateValues[index] = typeof value === 'function' ? value(stateValues[index]) : value }]
  },
  useEffect: () => {},
  useRef: value => ({ current: value }),
  useMemo: callback => callback(),
  useCallback: callback => callback,
}
vm.runInNewContext(source, {
  window: { sessionStorage: { getItem(key) { if (storageControl.failure) throw new Error('storage denied'); return sessionStore.get(key) ?? null }, setItem(key, value) { if (storageControl.failure) throw new Error('storage denied'); sessionStore.set(key, String(value)) }, removeItem(key) { if (storageControl.failure) throw new Error('storage denied'); sessionStore.delete(key) } }, __ModuleLoader__: { load(definition) { plugin = definition.factory(name => { assert.equal(name, 'react'); return React }) } } },
  Intl, Date, Set, Map, Math, console, setTimeout, clearTimeout, crypto: { randomUUID },
}, { filename: 'client.js' })
const ui = plugin.__test
const plain = value => JSON.parse(JSON.stringify(value))
function component(fn, props, states = []) { stateIndex = 0; stateValues = states; return fn(props) }
function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.props?.children || []) { const result = find(child, predicate); if (result) return result }
}
function text(node) {
  if (node === undefined || node === null || node === false) return ''
  if (typeof node !== 'object') return String(node)
  if (typeof node.type === 'function') return text(node.type(node.props))
  return (node.props?.children || []).map(text).join(' ')
}
const task = {
  id: 'task-one', requesterId: 'session-author', targetSessionId: 'session-reviewer',
  task: '检查协作状态回传', acceptance: '给出可复现依据', repoPath: 'D:\\repo',
  status: 'dispatched', createdAt: '2026-12-13T16:00:00Z', updatedAt: '2026-12-13T16:01:00Z',
}
const sessions = [{ id: 'session-author', title: '主开发会话' }, { id: 'session-reviewer', title: '审查会话' }]

test('Connection RPC uses the shared API channel with slash-separated feature endpoints', async () => {
  const calls = []
  const responses = {
    'session-collab/snapshot': { tasks: [], sessions: [] }, 'session-collab/settings/get': { settings: ui.DEFAULTS, providers: [] },
    'session-collab/settings/update': { settings: ui.DEFAULTS, providers: [] }, 'session-collab/session/catalog': { workspaces: [{ id: 'workspace', title: '样本工作区', path: 'D:\\workspace' }], sessions: [], truncated: false }, 'session-collab/review/create': { taskId: task.id, status: 'queued' },
    'session-collab/task/action': { taskId: task.id, status: 'cancelled' }, 'session-collab/styles': '.ty-root{}',
  }
  const api = ui.createApi(async (...args) => { calls.push(args); return { ok: true, value: responses[args[1]] } })
  assert.deepEqual(plain(await api.snapshot()), { tasks: [], sessions: [] })
  await api.snapshot('session-author')
  await api.snapshot('session-author', 100)
  assert.deepEqual(plain(await api.getSessionCatalog()), responses['session-collab/session/catalog'])
  await api.getSettings()
  await api.updateSettings({ reviewModel: 'review-model' })
  await api.createReview({ sourceSessionId: 'session-author', task: 'review', acceptance: 'proof', requestId: 'stable' })
  await api.taskAction({ taskId: task.id, sourceSessionId: task.requesterId, action: 'cancel' })
  await api.styles()
  assert.deepEqual(plain(calls), [
    ['/api', 'session-collab/snapshot', { cursor: true }],
    ['/api', 'session-collab/snapshot', { sessionId: 'session-author', cursor: true }],
    ['/api', 'session-collab/snapshot', { sessionId: 'session-author', offset: 100, cursor: true }],
    ['/api', 'session-collab/session/catalog', null],
    ['/api', 'session-collab/settings/get', null],
    ['/api', 'session-collab/settings/update', { patch: { reviewModel: 'review-model' } }],
    ['/api', 'session-collab/review/create', { sourceSessionId: 'session-author', task: 'review', acceptance: 'proof', requestId: 'stable' }],
    ['/api', 'session-collab/task/action', { taskId: task.id, sourceSessionId: task.requesterId, action: 'cancel' }],
    ['/api', 'session-collab/styles', null],
  ])
})

test('spawn API uses collab/spawn without changing legacy review/create', async () => {
  const calls = []
  const api = ui.createApi(async (...args) => {
    calls.push(args)
    return { ok: true, value: { taskId: 'spawn-1', status: 'queued', collabRoleId: 'develop' } }
  })
  await api.spawn({ sourceSessionId: 'session-author', collabRoleId: 'develop', task: '实现', acceptance: '测试', repoPath: 'D:\\repo', accessMode: 'write', writeScopes: ['src'], requestId: 'spawn-key' })
  assert.deepEqual(plain(calls), [['/api', 'session-collab/collab/spawn', {
    sourceSessionId: 'session-author', collabRoleId: 'develop', task: '实现', acceptance: '测试', repoPath: 'D:\\repo', accessMode: 'write', writeScopes: ['src'], requestId: 'spawn-key',
  }]])
})

test('collab role management API uses dedicated endpoints and validates receipts', async () => {
  const calls = []
  const roles = [{ id: 'review', label: '审查', builtin: true }]
  const api = ui.createApi(async (...args) => {
    calls.push(args)
    if (args[1] === 'session-collab/collab/roles/save') return { ok: true, value: { role: { id: 'custom.architect', label: '架构' }, roles: [...roles, { id: 'custom.architect', label: '架构', custom: true }] } }
    if (args[1] === 'session-collab/collab/roles/delete') return { ok: true, value: { id: 'custom.architect', roles } }
    return { ok: true, value: { roles } }
  })
  await api.listCollabRoles()
  await api.saveCollabRole({ role: { id: 'custom.architect', label: '架构' } })
  await api.deleteCollabRole({ id: 'custom.architect' })
  assert.deepEqual(plain(calls), [
    ['/api', 'session-collab/collab/roles/list', {}],
    ['/api', 'session-collab/collab/roles/save', { role: { id: 'custom.architect', label: '架构' } }],
    ['/api', 'session-collab/collab/roles/delete', { id: 'custom.architect' }],
  ])
})

test('RPC failures and incomplete mutation receipts cannot produce success', async () => {
  const failed = ui.createApi(async () => ({ ok: false, error: { message: '配置无效' } }))
  await assert.rejects(failed.getSettings(), /配置无效/)
  for (const value of [undefined, {}, { ok: false, error: '拒绝操作' }]) {
    const incomplete = ui.createApi(async () => ({ ok: true, value }))
    await assert.rejects(incomplete.updateSettings({}))
    await assert.rejects(incomplete.createReview({}))
    await assert.rejects(incomplete.taskAction({ taskId: task.id, action: 'cancel' }))
  }
  const mismatch = ui.createApi(async () => ({ ok: true, value: { taskId: 'wrong-task', status: 'cancelled' } }))
  await assert.rejects(mismatch.taskAction({ taskId: task.id, action: 'cancel' }))
  for (const taskId of [0, {}, '   ']) {
    const malformed = ui.createApi(async () => ({ ok: true, value: { taskId, status: 'queued' } }))
    await assert.rejects(malformed.createReview({ requestId: 'stable' }), /回执不完整/)
  }
  const unknownStatus = ui.createApi(async () => ({ ok: true, value: { taskId: 'valid-id', status: 'future-state' } }))
  await assert.rejects(unknownStatus.createReview({ requestId: 'stable' }), /回执不完整/)
})

test('loadSnapshot exposes the first page before all remaining pages finish loading', async () => {
  const older = { ...task, id: 'older' }
  const pages = [
    { tasks: [task], sessions, settings: ui.DEFAULTS, capabilities: {}, nextOffset: 1 },
    { tasks: [older], sessions, settings: ui.DEFAULTS, capabilities: {}, nextOffset: null },
  ]
  const offsets = []
  const partials = []
  const api = { snapshot: async (_sessionId, offset) => { offsets.push(offset ?? 0); return pages[offset ? 1 : 0] } }
  const result = await ui.loadSnapshot(api, 'session-author', value => partials.push(value))
  assert.deepEqual(offsets, [0, 1])
  assert.equal(partials.length, 1)
  assert.deepEqual(plain(partials[0].tasks.map(row => row.id)), [task.id])
  assert.deepEqual(plain(result.tasks.map(row => row.id)), [task.id, 'older'])
})

test('partial snapshot failure is labeled as partial rather than a complete prior result', () => {
  const data = { tasks: [task], sessions, settings: ui.DEFAULTS, capabilities: { createReview: true, taskActions: true } }
  const view = component(ui.CollaborationView, { api: {}, sessionId: 'session-author' }, [
    'session-author', null, { data, error: '读取失败', loading: false, partial: true }, 0, null, false, false, null, null,
    { current: false, query: '', filter: 'all' },
  ])
  assert.match(text(view), /仅加载了部分记录/)
  assert.doesNotMatch(text(view), /上次成功读取/)
})

test('snapshot keeps every collaboration task and prioritizes current participation', () => {
  const older = { ...task, id: 'older', updatedAt: '2026-12-13T15:01:00Z' }
  const multi = { ...task, id: 'multi', requesterId: 'session-other', targetSessionId: 'session-third', participants: [{ sessionId: 'session-author', role: 'editor' }], updatedAt: '2026-12-13T16:02:00Z' }
  const other = { ...task, id: 'private', requesterId: 'session-other', targetSessionId: 'session-third' }
  const snapshot = ui.normalizeSnapshot({ tasks: [older, task, task, other, multi], sessions }, 'session-author')
  assert.deepEqual(plain(snapshot.tasks.map(row => row.id)), ['multi', 'task-one', 'older', 'private'])
  const noRelated = ui.normalizeSnapshot({ tasks: [older, other], sessions }, 'session-absent')
  assert.deepEqual(plain(noRelated.tasks.map(row => row.id)), ['private', 'older'])
  assert.throws(() => ui.normalizeSnapshot({}, 'session-author'), /数据格式/)
})

test('empty current-session filter keeps the rail and can return to global tasks without fetching', () => {
  let fetches = 0
  const api = { snapshot() { fetches++; throw new Error('filtering must not fetch') } }
  const unrelated = { ...task, id: 'global-other', requesterId: 'session-other', targetSessionId: 'session-third' }
  const data = { tasks: [unrelated], sessions, capabilities: { createReview: true, taskActions: true } }
  const states = current => ['session-author', null, { data, error: '', loading: false }, 0, null, false, false, null, null, { current, query: '', filter: 'all' }]
  const filtered = component(ui.CollaborationView, { api, sessionId: 'session-author' }, states(true))
  const emptyRail = find(filtered, node => node.type === ui.TaskRail)
  assert.ok(emptyRail, 'the task rail and its scope controls remain mounted for zero matches')
  assert.equal(emptyRail.props.tasks.length, 0)
  const railText = text(component(ui.TaskRail, emptyRail.props))
  assert.match(railText, /所有会话/)
  assert.match(railText, /当前会话/)
  const all = component(ui.CollaborationView, { api, sessionId: 'session-author' }, states(false))
  const fullRail = find(all, node => node.type === ui.TaskRail)
  assert.equal(fullRail.props.tasks[0].id, 'global-other')
  assert.equal(fetches, 0)
})

test('participant structure reserves additional participants without duplicating the principals', () => {
  const value = ui.participantsOf({ ...task, participants: [{ sessionId: 'session-reviewer', role: 'editor', status: 'modifying' }, { sessionId: 'session-third', role: 'collaborator' }] })
  assert.equal(value.length, 3)
  assert.equal(value.find(row => row.sessionId === 'session-reviewer').role, 'editor')
})

test('timeline uses recorded events without inventing review progress', () => {
  const milestones = ui.timelineOf(task)
  assert.deepEqual(plain(milestones.map(row => row.id)), ['created'])
  assert.equal(milestones[0].text, task.task)
  const events = ui.timelineOf({ ...task, events: [{ id: 'review-log', type: 'review', at: '2026-12-13T16:01:00Z', text: '<script>not HTML</script>' }] })
  assert.equal(events.length, 1)
  assert.equal(events[0].text, '<script>not HTML</script>')
  assert.equal(events[0].title, '审查记录')
})

test('legacy results and delivery failures are visible as actual milestones', () => {
  const rows = ui.timelineOf({ ...task, deliveryError: '连接中断', dispatchedAt: task.updatedAt, completedAt: '2026-12-13T16:02:00Z', result: { summary: '两项已核实' } })
  assert.deepEqual(plain(rows.map(row => row.id)), ['created', 'dispatched', 'delivery-error', 'completed'])
  assert.equal(rows.at(-1).text, '两项已核实')
})

test('review preset defaults to dsh-stack and accepts selectable presets', () => {
  assert.equal(ui.DEFAULTS.defaultWorkspace, 'D:\\code_review')
  assert.equal(ui.DEFAULTS.reviewPreset, 'dsh-stack')
  assert.equal(ui.normalizeSettings({ reviewPreset: 'standard' }).reviewPreset, 'standard')
  assert.equal(ui.settingsPatch({ ...ui.DEFAULTS, reviewPreset: 'standard' }).reviewPreset, 'standard')
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, reviewPreset: ' ' }), /请选择审查预设/)
  assert.deepEqual(plain(ui.DEFAULTS.sessionDefaults), { permissionPreset: 'danger-full-access', subagents: true })
  assert.deepEqual(plain(ui.DEFAULTS.roleOverrides), {})
  // Legacy permission fields stay readable but are never produced as a patch.
  const legacy = ui.settingsPatch({ ...ui.DEFAULTS, reviewFullAccess: false, reviewSubagents: false, spawnPermissionPreset: 'workspace-write' })
  assert.equal(Object.hasOwn(legacy, 'reviewFullAccess'), false)
  assert.equal(Object.hasOwn(legacy, 'reviewSubagents'), false)
  assert.equal(Object.hasOwn(legacy, 'spawnPermissionPreset'), false)
  assert.deepEqual(plain(legacy.sessionDefaults), { permissionPreset: 'danger-full-access', subagents: true })
})

test('sessionDefaults and roleOverrides are the only writable session runtime patch fields', () => {
  const patch = ui.settingsPatch({
    ...ui.DEFAULTS,
    sessionDefaults: { permissionPreset: 'workspace-write', subagents: false },
    roleOverrides: { review: { permissionPreset: 'danger-full-access' }, develop: { subagents: false }, research: {} },
  })
  assert.deepEqual(plain(patch.sessionDefaults), { permissionPreset: 'workspace-write', subagents: false })
  assert.deepEqual(plain(patch.roleOverrides), { review: { permissionPreset: 'danger-full-access' }, develop: { subagents: false } })
  assert.deepEqual(plain(patch.roleDefaultAccessModes), {})
  assert.deepEqual(plain(patch.roleModelRoutes), {})
  for (const value of [null, [], 'x']) assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, sessionDefaults: value }), /会话默认运行时/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, sessionDefaults: { permissionPreset: 'turbo' } }), /会话默认权限/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, sessionDefaults: { subagents: 'yes' } }), /子代理/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, sessionDefaults: { defaultAccessMode: 'write' } }), /未知字段/)
  for (const value of [null, [], 'x']) assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, roleOverrides: value }), /角色覆盖/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, roleOverrides: { 'custom.architect': { permissionPreset: 'danger-full-access' } } }), /未知内置角色/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, roleOverrides: { review: { defaultAccessMode: 'write' } } }), /未知字段/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, roleOverrides: { review: { modelRoute: { provider: 'p', model: 'm' } } } }), /未知字段/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, roleOverrides: { review: { permissionPreset: 'turbo' } } }), /权限预设/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, roleOverrides: { review: { subagents: 'yes' } } }), /子代理/)
})

test('settings accept nonnegative safe archive concurrency integers and a nonempty workspace', () => {
  assert.equal(ui.DEFAULTS.archiveConcurrency, 1)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, archiveConcurrency: '' }), /非负安全整数/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, archiveConcurrency: -1 }), /非负安全整数/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, archiveConcurrency: 1.5 }), /非负安全整数/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, archiveConcurrency: Number.NaN }), /非负安全整数/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, archiveConcurrency: Number.MAX_SAFE_INTEGER + 1 }), /非负安全整数/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, pollIntervalMs: 1000 }), /2–60/)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, defaultWorkspace: ' ' }), /工作区/)
  const unlimited = ui.settingsPatch({ ...ui.DEFAULTS, archiveConcurrency: '0' })
  assert.equal(unlimited.archiveConcurrency, 0)
  const patch = ui.settingsPatch({ ...ui.DEFAULTS, archiveConcurrency: '12', pollIntervalMs: 12000, defaultWorkspace: ' D:\\review ' })
  assert.equal(patch.archiveConcurrency, 12)
  assert.equal(patch.defaultWorkspace, 'D:\\review')
  assert.equal(ui.stamp('invalid'), '时间未记录')
  assert.equal(ui.statusOf('unrecognized')[0], '状态未知')
})

test('session catalog validates directory metadata independently of mutation receipts', async () => {
  const catalog = { workspaces: [{ id: 'workspace', path: 'D:\\workspace', title: 'Workspace' }], sessions: [{ id: 'session', title: 'Session', workspaceId: 'workspace', cwd: 'D:\\workspace\\repo', status: 'idle', selectable: true }], truncated: false }
  assert.deepEqual(plain(await ui.createApi(async (channel, endpoint, payload) => { assert.equal(channel, '/api'); assert.equal(endpoint, 'session-collab/session/catalog'); assert.equal(payload, null); return { ok: true, value: catalog } }).getSessionCatalog()), catalog)
  for (const value of [{ workspaces: [], sessions: [], truncated: true }, { workspaces: [], sessions: [{ id: 'x', title: 'X', workspaceId: 'missing', cwd: '', status: 'idle', selectable: true }], truncated: false }]) {
    await assert.rejects(ui.createApi(async () => ({ ok: true, value })).getSessionCatalog(), /目录不完整/)
  }
})

test('detail renders requester, reviewer, recorded process, and acceptance', () => {
  const detail = component(ui.TaskDetail, { task, sessions, onBack() {} })
  const output = text(detail)
  assert.match(output, /主开发会话/)
  assert.match(output, /审查会话/)
  assert.match(output, /发起委托/)
  assert.match(output, /任务里程碑/)
  assert.match(output, /给出可复现依据/)
})

test('recovery requires explicit confirmation and otherwise sends no action', async () => {
  const calls = []
  const api = { taskAction: async value => calls.push(value) }
  let done = false
  const dialog = checked => component(ui.ActionDialog, { api, sessionId: task.requesterId, task: { ...task, status: 'delivery-unknown' }, action: 'retry', onClose() {}, onDone() { done = true } }, [checked, false, ''])
  await find(dialog(false), node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls.length, 0)
  assert.equal(done, false)
  await find(dialog(true), node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(plain(calls), [{ taskId: task.id, sourceSessionId: task.requesterId, action: 'retry', confirmedSafe: true }])
  assert.equal(done, true)
})

test('create collaboration confirms and submits a spawn request without touching legacy review pending', async () => {
  sessionStore.clear()
  sessionStore.set('session-collab-pending-review', JSON.stringify({ sourceSessionId: 'session-old', task: 'legacy pending', acceptance: 'legacy', requestId: 'legacy-key' }))
  const calls = []
  let created = null
  const api = { spawn: async payload => { calls.push(plain(payload)); return { taskId: 'spawn-1', status: 'queued', targetSessionId: 'session-new', collabRoleId: payload.collabRoleId } } }
  const props = { api, sessionId: 'session-author', onClose() {}, onCreated: task => { created = task } }
  let dialog = component(ui.CreateCollaboration, props, [
    null, { collabRoleId: 'review', task: '审查新入口', acceptance: '检查证据', repoPath: 'D:\\repo', accessMode: 'read', writeScopes: '' }, false, '', false,
  ])
  await find(dialog, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls.length, 0)
  dialog = component(ui.CreateCollaboration, props, stateValues)
  assert.match(text(dialog), /确认发起协作/)
  await find(dialog, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].origin, undefined)
  assert.equal(calls[0].collabRoleId, 'review')
  assert.equal(calls[0].accessMode, 'read')
  assert.equal(calls[0].sourceSessionId, 'session-author')
  assert.equal(typeof calls[0].requestId, 'string')
  assert.equal(created.task.targetSessionId, 'session-new')
  assert.equal(created.task.origin, 'spawn')
  assert.equal(created.task.collabRoleId, 'review')
  assert.ok(sessionStore.has('session-collab-pending-review'))
  assert.equal(sessionStore.has('session-collab-pending-collaboration'), false)
  sessionStore.clear()
})

test('create collaboration rejects write without repoPath/scopes and retains pending key on transport failure', async () => {
  sessionStore.clear()
  let calls = 0
  const api = { spawn: async () => { calls++; throw new Error('transport unavailable') } }
  const props = { api, sessionId: 'session-author', onClose() {}, onCreated() {} }
  let invalid = component(ui.CreateCollaboration, props, [
    null, { collabRoleId: 'develop', task: '写任务', acceptance: '测试', repoPath: '', accessMode: 'write', writeScopes: '' }, false, '', false,
  ])
  await find(invalid, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls, 0)
  invalid = component(ui.CreateCollaboration, props, stateValues)
  assert.match(text(invalid), /write 必须填写/)
  const relativeRepo = component(ui.CreateCollaboration, props, [
    null, { collabRoleId: 'develop', task: '写任务', acceptance: '测试', repoPath: 'relative\\repo', accessMode: 'write', writeScopes: 'src' }, false, '', false,
  ])
  await find(relativeRepo, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls, 0)
  assert.match(text(component(ui.CreateCollaboration, props, stateValues)), /repoPath 必须是绝对路径/)
  for (const badScope of ['../outside', 'package.json', '.github/workflows', 'src/a:b.js', '/abs']) {
    const withBadScope = component(ui.CreateCollaboration, props, [
      null, { collabRoleId: 'develop', task: '写任务', acceptance: '测试', repoPath: 'D:\\repo', accessMode: 'write', writeScopes: badScope }, false, '', false,
    ])
    await find(withBadScope, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    assert.equal(calls, 0, `${badScope} must be rejected before RPC`)
    assert.match(text(component(ui.CreateCollaboration, props, stateValues)), /writeScopes 必须是/)
  }
  invalid = component(ui.CreateCollaboration, props, [
    null, { collabRoleId: 'develop', task: '写任务', acceptance: '测试', repoPath: 'D:\\repo', accessMode: 'write', writeScopes: 'src' }, false, '', true,
  ])
  await find(invalid, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls, 1)
  const pending = JSON.parse(sessionStore.get('session-collab-pending-collaboration'))
  assert.deepEqual(plain(pending.writeScopes), ['src'])
  assert.equal(pending.repoPath, 'D:\\repo')
  assert.equal(pending.accessMode, 'write')
  sessionStore.clear()
})

test('pending collaboration request restores role/access/scopes and retries with the same key', async () => {
  sessionStore.clear()
  const original = {
    origin: 'spawn', sourceSessionId: 'session-author', collabRoleId: 'develop',
    task: '恢复写协作', acceptance: '保留范围和键', repoPath: 'D:\\repo', accessMode: 'write',
    writeScopes: ['src', 'docs'], requestId: 'collab-pending-key',
  }
  sessionStore.set('session-collab-pending-collaboration', JSON.stringify(original))
  storageControl.failure = true
  const calls = []
  let completed = 0
  const api = { spawn: async payload => { calls.push(plain(payload)); return { taskId: 'spawn-restored', status: 'queued', targetSessionId: 'session-new' } } }
  const props = { api, sessionId: 'session-author', onClose() {}, onCreated() { completed++ } }
  const blocked = component(ui.CreateCollaboration, props)
  assert.match(text(blocked), /无法读取当前标签页的待核查协作请求/)
  assert.equal(calls.length, 0)
  storageControl.failure = false
  const reread = find(blocked, node => typeof node.props?.onClick === 'function' && text(node).includes('重读待核查请求'))
  assert.ok(reread)
  reread.props.onClick()
  const restored = component(ui.CreateCollaboration, props, stateValues)
  assert.match(text(restored), /恢复写协作/)
  assert.match(text(restored), /保留范围和键/)
  assert.match(text(restored), /角色：开发（develop）；访问模式：可写；写入范围：src、docs/)
  assert.match(text(restored), /使用原请求键重试核查/)
  await find(restored, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls[0].origin, undefined)
  assert.deepEqual(calls, [{ ...original, origin: undefined }].map(({ origin: _origin, ...rest }) => rest))
  assert.equal(completed, 1)
  assert.equal(sessionStore.has('session-collab-pending-collaboration'), false)
  sessionStore.clear()
})

test('deterministic spawn rejection unlocks pending for editing while unknown failures stay locked', async () => {
  sessionStore.clear()
  const props = { api: { spawn: async () => { throw Object.assign(new Error('请求字段不符合要求。'), { code: 'invalid-input' }) } }, sessionId: 'session-author', onClose() {}, onCreated() {} }
  let dialog = component(ui.CreateCollaboration, props, [
    null, { collabRoleId: 'review', task: '确定性拒绝', acceptance: '可修改重试', repoPath: '', accessMode: 'read', writeScopes: '' }, false, '', true,
  ])
  await find(dialog, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(sessionStore.has('session-collab-pending-collaboration'), false)
  dialog = component(ui.CreateCollaboration, props, stateValues)
  assert.match(text(dialog), /未创建协作会话，可修改后重新发起/)
  assert.doesNotMatch(text(dialog), /使用原请求键重试核查/)
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-role').props.disabled, false)

  sessionStore.clear()
  const unknownProps = { api: { spawn: async () => { throw new Error('网络中断') } }, sessionId: 'session-author', onClose() {}, onCreated() {} }
  let unknown = component(ui.CreateCollaboration, unknownProps, [
    null, { collabRoleId: 'review', task: '未知投递', acceptance: '保持锁定', repoPath: '', accessMode: 'read', writeScopes: '' }, false, '', true,
  ])
  await find(unknown, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.ok(sessionStore.has('session-collab-pending-collaboration'))
  unknown = component(ui.CreateCollaboration, unknownProps, stateValues)
  assert.match(text(unknown), /使用原请求键重试核查/)
  assert.equal(find(unknown, node => node.props?.id === 'ty-collab-role'), undefined)
  sessionStore.clear()
})

test('writeScopes enforces 50-item and 1024-character backend limits before RPC', async () => {
  sessionStore.clear()
  let calls = 0
  const api = { spawn: async () => { calls++; return { taskId: 'spawn-limit', status: 'queued' } } }
  const props = { api, sessionId: 'session-author', onClose() {}, onCreated() {} }
  for (const scopes of [Array.from({ length: 51 }, (_, i) => `src/f${i}.js`).join('\n'), 'a'.repeat(1025)]) {
    const rejected = component(ui.CreateCollaboration, props, [
      null, { collabRoleId: 'develop', task: '写任务', acceptance: '测试', repoPath: 'D:\\repo', accessMode: 'write', writeScopes: scopes }, false, '', false,
    ])
    await find(rejected, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    assert.equal(calls, 0)
    const textValue = text(component(ui.CreateCollaboration, props, stateValues))
    assert.match(textValue, scopes.includes('\n') ? /writeScopes 最多 50 项/ : /单个 writeScope 最长 1024 字符/)
  }
  for (const scopes of [Array.from({ length: 50 }, (_, i) => `src/f${i}.js`).join('\n'), 'a'.repeat(1024)]) {
    let accepted = 0
    const okApi = { spawn: async () => { accepted++; return { taskId: 'spawn-limit-ok', status: 'queued' } } }
    const ok = component(ui.CreateCollaboration, { ...props, api: okApi }, [
      null, { collabRoleId: 'develop', task: '写任务', acceptance: '测试', repoPath: 'D:\\repo', accessMode: 'write', writeScopes: scopes }, false, '', true,
    ])
    await find(ok, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    assert.equal(accepted, 1)
    sessionStore.clear()
  }
})

test('selecting a loaded custom role updates the collaboration form without falling back to review', async () => {
  sessionStore.clear()
  const roleOptions = [...ui.COLLAB_ROLE_OPTIONS, { id: 'custom.architect', label: '架构', titlePrefix: '同砚·架构：', defaultAccessMode: 'write', repoPath: 'D:\\repo', suggestedWriteScopes: ['docs', 'src'], hint: '自定义角色' }]
  const props = { api: {}, sessionId: 'session-author', onClose() {}, onCreated() {} }
  const initialForm = { collabRoleId: 'review', task: '', acceptance: '', repoPath: '', accessMode: 'read', writeScopes: '' }
  let dialog = component(ui.CreateCollaboration, props, [null, initialForm, false, '', false, roleOptions])
  await find(dialog, node => node.props?.id === 'ty-collab-role').props.onChange({ target: { value: 'custom.architect' } })
  dialog = component(ui.CreateCollaboration, props, stateValues)
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-role').props.value, 'custom.architect')
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-access').props.value, 'write')
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-repo').props.value, 'D:\\repo')
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-scopes').props.value, 'docs\nsrc')
  assert.match(text(dialog), /自定义角色/)
})

test('role list load failure is visible with a retry action in the collaboration dialog', () => {
  sessionStore.clear()
  const props = { api: {}, sessionId: 'session-author', onClose() {}, onCreated() {} }
  const dialog = component(ui.CreateCollaboration, props, [
    null, { collabRoleId: 'review', task: '', acceptance: '', repoPath: '', accessMode: 'read', writeScopes: '' }, false, '', false, ui.COLLAB_ROLE_OPTIONS, '自定义角色列表读取失败。',
  ])
  assert.match(text(dialog), /当前仅显示内置角色/)
  const retry = find(dialog, node => typeof node.props?.onClick === 'function' && text(node).includes('重试加载角色'))
  assert.ok(retry)
})

test('custom role options exclude disabled roles and selection resets previous write prefill', async () => {
  const merged = ui.mergeRoleOptions([
    { id: 'review', label: '审查', builtin: true },
    { id: 'custom.enabled', label: '启用', custom: true, enabled: true, defaultAccessMode: 'write', repoPath: 'D:\\repo-a', suggestedWriteScopes: ['src/a'] },
    { id: 'custom.cleared', label: '无预填', custom: true, enabled: true, defaultAccessMode: 'write' },
    { id: 'custom.disabled', label: '禁用', custom: true, enabled: false },
  ])
  assert.equal(merged.some(row => row.id === 'custom.disabled'), false)
  assert.equal(merged.some(row => row.id === 'custom.enabled'), true)
  sessionStore.clear()
  const props = { api: {}, sessionId: 'session-author', onClose() {}, onCreated() {} }
  const roleOptions = merged
  const initialForm = { collabRoleId: 'custom.enabled', task: '', acceptance: '', repoPath: 'D:\\repo-a', accessMode: 'write', writeScopes: 'src/a' }
  let dialog = component(ui.CreateCollaboration, props, [null, initialForm, false, '', false, roleOptions])
  await find(dialog, node => node.props?.id === 'ty-collab-role').props.onChange({ target: { value: 'review' } })
  dialog = component(ui.CreateCollaboration, props, stateValues)
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-access').props.value, 'read')
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-repo').props.value, '')
  await find(dialog, node => node.props?.id === 'ty-collab-role').props.onChange({ target: { value: 'custom.cleared' } })
  dialog = component(ui.CreateCollaboration, props, stateValues)
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-access').props.value, 'write')
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-repo').props.value, '')
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-scopes').props.value, '')
  await find(dialog, node => node.props?.id === 'ty-collab-role').props.onChange({ target: { value: 'custom.enabled' } })
  dialog = component(ui.CreateCollaboration, props, stateValues)
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-repo').props.value, 'D:\\repo-a')
  assert.equal(find(dialog, node => node.props?.id === 'ty-collab-scopes').props.value, 'src/a')
})

test('role manager routes built-in access and model route edits through onPatch without direct settings RPC', async () => {
  const calls = []
  const patches = []
  const api = { updateSettings: async patch => { calls.push(plain(patch)); return { settings: ui.DEFAULTS, providers: [] } } }
  const roles = [{ id: 'review', label: '审查', builtin: true, defaultAccessMode: 'read' }, { id: 'develop', label: '开发', builtin: true, defaultAccessMode: 'write' }]
  const providers = [{ id: 'sample-local', name: 'A', models: [{ id: 'sample-review', name: 'M' }] }]
  const states = [roles, false, false, '', { id: '', label: '', titlePrefix: '', defaultAccessMode: 'read', repoPath: '', suggestedWriteScopes: '', defaultAgentPreset: 'standard', modelProvider: '', modelModel: '', modelEffort: '', routePool: '', fallback: '', systemPrompt: '', rules: '', enabled: true }, '', {}, {}, providers, '', { modelProvider: '', modelModel: '', modelEffort: '', routePool: '', fallback: '' }]
  const props = { api, onClose() {}, draft: { roleDefaultAccessModes: {}, roleModelRoutes: {} }, onPatch: patch => patches.push(plain(patch)) }
  let dialog = component(ui.RoleManager, props, states)
  const access = find(dialog, node => node.props?.['data-role-default'] === 'review')
  assert.ok(access)
  await access.props.onChange({ target: { value: 'write' } })
  assert.equal(calls.length, 0)
  assert.deepEqual(patches.at(-1), { roleDefaultAccessModes: { review: 'write' } })
  dialog = component(ui.RoleManager, props, states)
  find(dialog, node => node.props?.['data-role-model'] === 'review').props.onClick()
  dialog = component(ui.RoleManager, props, states)
  const providerSelect = find(dialog, node => node.props?.id === 'ty-builtin-route-provider')
  assert.ok(providerSelect, 'route editor opens with providers')
  providerSelect.props.onChange({ target: { value: 'sample-local' } })
  dialog = component(ui.RoleManager, props, states)
  find(dialog, node => node.props?.id === 'ty-builtin-route-model').props.onChange({ target: { value: 'sample-review' } })
  find(dialog, node => node.props?.id === 'ty-builtin-route-effort').props.onChange({ target: { value: 'xhigh' } })
  dialog = component(ui.RoleManager, props, states)
  const routeForm = find(dialog, node => String(node.props?.className || '').includes('ty-role-route-editor'))
  assert.ok(routeForm)
  await routeForm.props.onSubmit({ preventDefault() {} })
  assert.equal(calls.length, 0, 'no direct settings RPC while editing inside the settings draft')
  assert.deepEqual(patches.at(-1), { roleModelRoutes: { review: { provider: 'sample-local', model: 'sample-review', reasoningEffort: 'xhigh' } } })
})

test('role manager parses model routes and saves a custom role through the role API', async () => {
  const calls = []
  const api = {
    saveCollabRole: async payload => { calls.push(plain(payload.role)); return { role: payload.role, roles: [{ id: 'review', label: '审查', builtin: true }, { ...payload.role, custom: true }] } },
  }
  const form = {
    id: 'custom.architect', label: '架构', titlePrefix: '同砚·架构：', defaultAccessMode: 'read', repoPath: 'D:\\repo',
    suggestedWriteScopes: 'docs\nsrc', defaultAgentPreset: 'standard', modelProvider: 'openminds-me', modelModel: 'gpt-6.3-astra',
    modelEffort: 'xhigh', routePool: 'xingchiapi-me/gpt-6.1-sol/high', fallback: '', systemPrompt: '只读并引用证据', rules: '不自动 commit\n不编造', enabled: true,
  }
  const dialog = component(ui.RoleManager, { api, onClose() {} }, [[], false, false, '', form, '', {}, {}, [], '', { modelProvider: '', modelModel: '', modelEffort: '', routePool: '', fallback: '' }])
  await find(dialog, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 'custom.architect')
  assert.equal(calls[0].label, '架构')
  assert.equal(calls[0].titlePrefix, '同砚·架构：')
  assert.deepEqual(calls[0].suggestedWriteScopes, ['docs', 'src'])
  assert.deepEqual(calls[0].modelRoute, {
    provider: 'openminds-me', model: 'gpt-6.3-astra', reasoningEffort: 'xhigh',
    routePool: [{ provider: 'xingchiapi-me', model: 'gpt-6.1-sol', reasoningEffort: 'high' }],
  })
  assert.deepEqual(calls[0].rules, ['不自动 commit', '不编造'])
  assert.match(text(dialog), /默认访问模式可调/)
})

test('role management helper rejects partially specified routes and validates custom role IDs', () => {
  assert.deepEqual(plain(ui.parseRoleRouteLines('p/m\nq/n/high')), [{ provider: 'p', model: 'm' }, { provider: 'q', model: 'n', reasoningEffort: 'high' }])
  assert.throws(() => ui.parseRoleRouteLines('broken'), /格式应为/)
  assert.throws(() => ui.parseRoleRouteLines('p/m/high/extra'), /格式应为/)
  assert.throws(() => ui.formToRole({
    id: 'custom.x', label: 'x', titlePrefix: '', defaultAccessMode: 'read', repoPath: '', suggestedWriteScopes: '', defaultAgentPreset: 'standard',
    modelProvider: 'p', modelModel: '', modelEffort: '', routePool: '', fallback: '', systemPrompt: '', rules: '', enabled: true,
  }, false), /必须同时填写/)
  const role = ui.formToRole({
    id: 'custom.x', label: 'x', titlePrefix: '', defaultAccessMode: 'read', repoPath: '', suggestedWriteScopes: '', defaultAgentPreset: 'standard',
    modelProvider: '', modelModel: '', modelEffort: '', routePool: '', fallback: '', systemPrompt: '', rules: '', enabled: false,
  }, false)
  assert.equal(role.enabled, false)
  assert.equal(Object.hasOwn(role, 'modelRoute'), false)
})

test('create collaboration can submit a custom role loaded from role management', async () => {
  sessionStore.clear()
  const calls = []
  let created = null
  const api = { spawn: async payload => { calls.push(plain(payload)); return { taskId: 'spawn-custom', status: 'queued', targetSessionId: 'session-custom' } } }
  const roleOptions = [...ui.COLLAB_ROLE_OPTIONS, { id: 'custom.architect', label: '架构', titlePrefix: '同砚·架构：', defaultAccessMode: 'read', hint: '自定义角色' }]
  const dialog = component(ui.CreateCollaboration, { api, sessionId: 'session-author', onClose() {}, onCreated: task => { created = task } }, [
    null, { collabRoleId: 'custom.architect', task: '设计接口', acceptance: '引用证据', repoPath: '', accessMode: 'read', writeScopes: '' }, false, '', true, roleOptions,
  ])
  await find(dialog, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].collabRoleId, 'custom.architect')
  assert.equal(calls[0].accessMode, 'read')
  assert.equal(created.task.title, '同砚·架构：设计接口')
  assert.equal(created.task.collabRoleId, 'custom.architect')
  assert.equal(sessionStore.has('session-collab-pending-collaboration'), false)
})

test('review fails closed when pending session storage cannot be read or is corrupt', async () => {
  sessionStore.clear()
  const original = { sourceSessionId: 'session-author', targetSessionId: 'session-reviewer', task: 'old unknown request', acceptance: 'old acceptance', requestId: 'old-stable-key' }
  sessionStore.set('session-collab-pending-review', JSON.stringify(original))
  storageControl.failure = true
  let calls = 0
  const api = { createReview: async () => { calls++; return { taskId: 'must-not-send', status: 'queued' } } }
  const blocked = component(ui.CreateReview, { api, sessionId: 'session-author', onClose() {}, onCreated() {} })
  const blockedForm = find(blocked, node => node.type === 'form')
  await blockedForm.props.onSubmit({ preventDefault() {} })
  assert.match(text(blocked), /无法读取当前标签页的待核查委托/)
  assert.equal(calls, 0)
  assert.equal(sessionStore.get('session-collab-pending-review'), JSON.stringify(original))
  storageControl.failure = false
  sessionStore.set('session-collab-pending-review', '{invalid json')
  const corrupt = component(ui.CreateReview, { api, sessionId: 'session-author', onClose() {}, onCreated() {} })
  await find(corrupt, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    assert.match(text(corrupt), /待核查委托数据损坏/)
  assert.equal(calls, 0)
  sessionStore.clear()
})

test('rereading an unknown pending request restores the original form and key', async () => {
  sessionStore.clear()
  const original = { sourceSessionId: 'session-author', targetSessionId: 'session-reviewer', task: 'old unknown request', acceptance: 'old acceptance', requestId: 'old-stable-key' }
  sessionStore.set('session-collab-pending-review', JSON.stringify(original))
  storageControl.failure = true
  const calls = []
  let followups = 1
  let completed = 0
  const api = { createReview: async payload => { calls.push(plain(payload)); if (payload.requestId !== original.requestId) followups++; return { taskId: 'old-task', status: 'queued' } } }
  const props = { api, sessionId: 'session-author', onClose() {}, onCreated() { completed++ } }
  const blocked = component(ui.CreateReview, props)
  assert.match(text(blocked), /无法读取当前标签页的待核查委托/)
  assert.equal(calls.length, 0)
  storageControl.failure = false
  const reread = find(blocked, node => typeof node.props?.onClick === 'function' && text(node).includes('重读待核查请求'))
  assert.ok(reread)
  reread.props.onClick()
  const restored = component(ui.CreateReview, props, stateValues)
  assert.match(text(restored), /old unknown request/)
  assert.match(text(restored), /old acceptance/)
  assert.match(text(restored), /使用原请求键重试核查/)
  assert.ok(!text(restored).includes('返回修改'))
  await find(restored, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(calls, [original])
  assert.equal(followups, 1)
  assert.equal(completed, 1)
  assert.equal(sessionStore.has('session-collab-pending-review'), false)
  sessionStore.clear()
})

test('malformed taskId receipts retain the exact pending request', async () => {
  const catalog = { workspaces: [{ id: 'workspace-source', title: '来源工作区', path: 'D:\\source' }], sessions: [{ id: 'session-author', title: '被审对话', workspaceId: 'workspace-source', cwd: 'D:\\source\\repo', status: 'idle', selectable: true }], truncated: false }
  for (const taskId of [0, {}, '   ']) {
    sessionStore.clear()
    let received = 0
    const api = { createReview: async () => ({ taskId, status: 'queued' }) }
    const dialog = component(ui.CreateReview, { api, sessionId: 'session-author', onClose() {}, onCreated() { received++ } }, [
      null, { task: 'original task', acceptance: 'original acceptance', repoPath: '' }, false, '', { data: catalog, loading: false, error: '' },
      { sourceWorkspaceId: 'workspace-source', sourceSessionId: 'session-author', targetMode: 'new', targetWorkspaceId: 'workspace-source', targetSessionId: '' }, 0, true,
    ])
    await find(dialog, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    const pending = JSON.parse(sessionStore.get('session-collab-pending-review'))
    assert.equal(pending.task, 'original task')
    assert.equal(pending.acceptance, 'original acceptance')
    assert.equal(typeof pending.requestId, 'string')
    assert.equal(received, 0)
  }
  sessionStore.clear()
})

test('review retry preserves request id and selected source and target sessions', async () => {
  sessionStore.clear()
  const calls = []
  const catalog = { workspaces: [{ id: 'workspace-source', title: '来源工作区', path: 'D:\\source' }, { id: 'workspace-target', title: '目标工作区', path: 'D:\\target' }], sessions: [
    { id: 'session-author', title: '被审对话', workspaceId: 'workspace-source', cwd: 'D:\\source\\repo', status: 'running', selectable: true },
    { id: 'session-target', title: '已有目标', workspaceId: 'workspace-target', cwd: 'D:\\target\\repo', status: 'inactive', selectable: true },
  ], truncated: false }
  const api = { createReview: async value => { calls.push(value); throw new Error('transport unavailable') } }
  const dialog = component(ui.CreateReview, { api, sessionId: 'session-author', onClose() {}, onCreated() {} }, [
    null, { task: ' 审查范围 ', acceptance: ' 依据 ', repoPath: '' }, false, '', { data: catalog, loading: false, error: '' },
    { sourceWorkspaceId: 'workspace-source', sourceSessionId: 'session-author', targetMode: 'existing', targetWorkspaceId: 'workspace-target', targetSessionId: 'session-target' }, 0, true,
  ])
  assert.equal(calls.length, 0)
  const submit = find(dialog, node => node.type === 'form').props.onSubmit
  await submit({ preventDefault() {} })
  await submit({ preventDefault() {} })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].requestId, calls[1].requestId)
  assert.deepEqual(plain(calls[0]), {
    sourceSessionId: 'session-author', targetSessionId: 'session-target', task: '审查范围', acceptance: '依据', requestId: calls[0].requestId,
  })
  assert.deepEqual(JSON.parse(sessionStore.get('session-collab-pending-review')), plain(calls[0]))
  sessionStore.clear()
})

test('inspector gates actions by host capability, requester, and actual task state', () => {
  const queued = { ...task, status: 'queued' }
  const owner = text(component(ui.Inspector, { task: queued, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.match(owner, /取消排队/)
  const other = text(component(ui.Inspector, { task: queued, sessions, sessionId: task.targetSessionId, canAct: true, onAction() {} }))
  assert.ok(!other.includes('取消排队'))
  assert.match(other, /发起会话管理/)
  const denied = text(component(ui.Inspector, { task: queued, sessions, sessionId: task.requesterId, canAct: false, onAction() {} }))
  assert.ok(!denied.includes('取消排队'))
})

test('inspector distinguishes notification pending, sent, and unknown without claiming requester handling', () => {
  const render = notificationStatus => text(component(ui.Inspector, { task: { ...task, status: 'completed', notificationStatus, notificationError: notificationStatus === 'unknown' ? '模拟：来源回传结果不明' : undefined }, sessions, sessionId: task.requesterId, canAct: false, onAction() {} }))
  assert.match(render('pending'), /结果已保存\/待自动回传/)
  const sent = render('sent')
  assert.match(sent, /已送入来源（待来源处理）/)
  assert.ok(!sent.includes('来源已处理'))
  const unknown = render('unknown')
  assert.match(unknown, /回传待核实/)
  assert.match(unknown, /模拟：来源回传结果不明/)
})

test('completed review keeps legacy delivery errors only in timeline and shows active notification errors', () => {
  const completed = { ...task, status: 'completed', deliveryError: '旧交接错误', notificationStatus: 'sent', notificationError: '旧通知错误' }
  const inspector = text(component(ui.Inspector, { task: completed, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.match(inspector, /已送入来源（待来源处理）/)
  assert.ok(!inspector.includes('旧交接错误'))
  assert.ok(!inspector.includes('旧通知错误'))
  assert.equal(ui.timelineOf(completed).find(row => row.id === 'delivery-error')?.text, '旧交接错误')
  const sentNextStep = text(component(ui.Inspector, { task: { ...completed, notificationStatus: 'sent', notificationTarget: 'next-step' }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.match(sentNextStep, /已送入来源下一步队列（待来源处理）/)
  const sentNextTurn = text(component(ui.Inspector, { task: { ...completed, notificationStatus: 'sent', notificationTarget: 'next-turn' }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.match(sentNextTurn, /已送入来源下一轮队列（待来源处理）/)
  const consumed = text(component(ui.Inspector, { task: { ...completed, notificationStatus: 'consumed', notificationTurn: 3, notificationConsumedAt: '2026-12-14T15:20:00+08:00' }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.match(consumed, /来源已取出通知（待处理）/)
  assert.match(consumed, /来源轮次：3/)
  assert.match(consumed, /取出时间：/)
  const consumedWithoutDetails = text(component(ui.Inspector, { task: { ...completed, notificationStatus: 'consumed' }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.ok(!consumedWithoutDetails.includes('来源轮次：'))
  assert.ok(!consumedWithoutDetails.includes('取出时间：'))
  const pending = text(component(ui.Inspector, { task: { ...completed, notificationStatus: 'pending', notificationError: '自动回传暂不可用' }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.match(pending, /结果已保存\/待自动回传/)
  assert.match(pending, /自动回传暂不可用/)
  const uncertain = text(component(ui.Inspector, { task: { ...completed, status: 'delivery-unknown', deliveryError: '当前交接不明', notificationStatus: 'unknown', notificationError: '回传状态不明' }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.match(uncertain, /当前交接不明/)
  assert.match(uncertain, /回传待核实/)
  assert.match(uncertain, /回传状态不明/)
})

test('plain event text stays a React text child, never raw HTML', () => {
  assert.ok(!source.includes('dangerouslySetInnerHTML'))
  assert.ok(!source.includes('innerHTML'))
  const detail = component(ui.TaskDetail, { task: { ...task, events: [{ title: '<img>', text: '<script>alert(1)</script>' }] }, sessions, onBack() {} })
  const prose = find(detail, node => node.props?.className === 'ty-event-detail ty-prose')
  assert.equal(prose.props.children[0], '<script>alert(1)</script>')
})

test('inspector shows the actual review selection and reason without replacing its preset', () => {
  const review = { workspace: 'D:\\chosen-review', workspaceReason: 'explicit-repo', provider: 'configured-provider', model: 'configured-model', preset: 'recorded-preset', reasoningEffort: 'xhigh', fallbackReason: 'recorded-primary-error' }
  const output = text(component(ui.Inspector, { task: { ...task, phase: 'awaiting-result', review }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  for (const value of Object.values(review)) assert.ok(output.includes(value), value)
  assert.ok(output.includes('awaiting-result'))
  assert.ok(!output.includes('dsh-stack'))
})

test('missing review fields and unknown status remain visibly unrecorded', () => {
  const output = text(component(ui.Inspector, { task: { ...task, status: 'future-state' }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.ok((output.match(/尚未记录/g) || []).length >= 6)
  assert.ok(!output.includes('dsh-stack'))
  assert.ok(!output.includes('本次协作已结束'))
  assert.match(output, /任务状态未知/)
  const legacy = text(component(ui.Inspector, { task: { ...task, reviewWorkspace: 'D:\\legacy' }, sessions, sessionId: task.requesterId, canAct: false, onAction() {} }))
  assert.ok(legacy.includes('D:\\legacy'))
})

test('detail phase follows task.phase and is never inferred from the task status', () => {
  const props = { sessions, onBack() {} }
  const recorded = text(component(ui.TaskDetail, { ...props, task: { ...task, phase: 'checking-local-files' } }))
  assert.match(recorded, /当前阶段 checking-local-files/)
  const absent = text(component(ui.TaskDetail, { ...props, task }))
  assert.match(absent, /当前阶段 尚未记录/)
  assert.ok(!absent.includes('checking-local-files'))
})

test('all supported event kinds keep their files, commands, author and recorded time', () => {
  const kinds = ['review', 'modification', 'check', 'blocked', 'status', 'result']
  const events = kinds.map((type, index) => ({ type, at: task.updatedAt, sessionId: 'session-reviewer', changedFiles: [`src/${index}.js`], checks: [`node --check src/${index}.js`] }))
  const rows = ui.timelineOf({ ...task, events })
  assert.deepEqual(plain(rows.map(row => row.title)), ['审查记录', '修改记录', '验证记录', '受阻记录', '状态记录', '结果回传'])
  const output = text(component(ui.TaskDetail, { task: { ...task, events }, sessions, onBack() {} }))
  for (let index = 0; index < 6; index++) assert.ok(output.includes(`node --check src/${index}.js`))
  assert.ok(output.includes('审查会话'))
  assert.deepEqual(plain(rows[0].changedFiles), ['src/0.js'])
  assert.equal(rows[0].at, task.updatedAt)
})

test('evidence preserves actual command outcomes including zero exit codes without claiming success', () => {
  const output = text(component(ui.Evidence, { changedFiles: ['src/<literal>.js'], checks: ['node --check client.js', { command: 'node --test', exitCode: 0, status: 'unknown', output: '<literal output>' }, { command: 'npm run build', exitCode: 7 }] }))
  for (const value of ['src/<literal>.js', 'node --check client.js', 'node --test', '退出码： 0', 'unknown', '<literal output>', '退出码： 7']) assert.ok(output.includes(value), value)
  assert.ok(!output.includes('验证通过'))
  assert.equal(component(ui.Evidence, { changedFiles: null, checks: null }), null)
})

test('legacy result milestones retain their recorded files and verification commands', () => {
  const rows = ui.timelineOf({ ...task, result: { summary: '已返回', changedFiles: ['client.js'], checks: ['node --check client.js'] } })
  assert.deepEqual(plain(rows.at(-1).checks), ['node --check client.js'])
  assert.deepEqual(plain(rows.at(-1).changedFiles), ['client.js'])
})


test('fixed model strategy is a read-only note and offers no reasoning-depth control', () => {
  const view=component(ui.SettingsView, { api: {} }, [{ ...ui.DEFAULTS, version: '1.0.8' }, [], '', false, false, 0])
  const output=text(view)
  assert.match(output, /同砚 v1\.0\.8/)
  for(const value of ['没有内置模型或兜底名单','自定义路由池','max / xhigh']) assert.ok(output.includes(value))
  assert.ok(find(view, node=>node.props?.role==='note'))
  assert.ok(!find(view, node=>['input','select'].includes(node.type)&&/reasoning|effort|depth/i.test(node.props?.name||'')))
})


test('settings page groups legacy sections into four accessible groups with summary jumps', () => {
  const view = component(ui.SettingsView, { api: {} }, [{ ...ui.DEFAULTS, version: '1.0.8' }, [], '', false, false, 0])
  const groups = []
  const collect = node => { if (!node || typeof node !== 'object') return; if (node.props?.className === 'ty-settings-group') groups.push(node); for (const child of node.props?.children || []) collect(child) }
  collect(view)
  assert.deepEqual(groups.map(g => g.props['data-group']), ['session-runtime', 'collaboration-policy', 'review-model', 'history-runtime'])
  for (const group of groups) {
    const id = group.props['data-group']
    assert.equal(group.props.id, 'ty-group-' + id)
    const toggle = find(group, node => node.type === 'button' && node.props['data-group-toggle'] === id)
    assert.ok(toggle, id)
    assert.equal(toggle.props['aria-expanded'], ['session-runtime', 'collaboration-policy'].includes(id) ? 'true' : 'false')
    assert.equal(toggle.props['aria-controls'], 'ty-group-' + id)
    assert.equal(toggle.props.type, 'button')
  }
  const jumps = []
  const collectJumps = node => { if (!node || typeof node !== 'object') return; if (node.props?.['data-jump']) jumps.push(node); for (const child of node.props?.children || []) collectJumps(child) }
  collectJumps(view)
  assert.deepEqual(jumps.map(j => j.props['data-jump']), ['session-runtime', 'collaboration-policy', 'review-model', 'history-runtime'])
  assert.ok(jumps.every(j => j.type === 'button' && j.props.type === 'button' && typeof j.props.onClick === 'function'))
  const output = text(view)
  for (const label of ['会话与角色', '协作策略', '审查与模型', '历史与运行', '会话运行时', '审查预设：dsh-stack', '旧权限字段（只读兼容）']) assert.ok(output.includes(label), label)
  const legacy = find(view, node => node.props?.['data-legacy-permissions'])
  assert.ok(legacy)
  for (const name of ['reviewFullAccess', 'reviewSubagents', 'spawnPermissionPreset']) {
    const control = find(legacy, node => node.props?.name === name)
    assert.ok(control, name)
    assert.equal(control.props.disabled, true, name)
    assert.equal(control.props.onChange, undefined, name)
  }
  const sections = []
  const collectSections = node => { if (!node || typeof node !== 'object') return; if (node.type === 'section' && String(node.props?.className || '').includes('ty-settings-section')) sections.push(node); for (const child of node.props?.children || []) collectSections(child) }
  collectSections(view)
  assert.deepEqual(sections.map(s => text(find(s, node => node.type === 'h3'))), ['协作热情度', '按工作区覆盖策略', '审查会话', '自动重跑兜底路由池', '只读参考根（外部参考资料）', '审查工作区', '运行与刷新', '默认展示', '会话归档与历史', '可禁用模块（重载后生效）'])
  const names = new Set()
  const collectNames = node => { if (!node || typeof node !== 'object') return; if (node.props?.name) names.add(node.props.name); for (const child of node.props?.children || []) collectNames(child) }
  collectNames(view)
  for (const name of ['reviewPreset', 'reviewProvider', 'reviewModel', 'routePoolProvider', 'routePoolModel', 'routePool', 'readOnlyReferenceRoots', 'defaultWorkspace', 'collabProactivity', 'maxAutoCollabPerTask', 'legacyMaxConcurrent', 'archiveConcurrency', 'pollIntervalMs', 'defaultView', 'temporaryArchiveMinutes', 'reusedArchiveHours', 'historyRetentionDays', 'sessionDefaultPermissionPreset', 'sessionDefaultSubagents', 'roleOverridePermission:review', 'roleOverrideSubagents:docs']) assert.ok(names.has(name), name)
  assert.equal(find(view, node => node.type === 'form').props.noValidate, true)
  assert.equal(find(view, node => node.props?.className === 'ty-savebar').props.children.length >= 2, true)
})

test('saving reveals the first invalid control inside a collapsed group without calling the API', async () => {
  const calls = []
  const api = { updateSettings: async patch => { calls.push(patch); return { settings: { ...ui.DEFAULTS, ...patch }, providers: [], presets: [] } } }
  const states = [{ ...ui.DEFAULTS, version: '1.0.8' }, [], '', false, false, 0]
  const view = component(ui.SettingsView, { api }, states)
  const form = find(view, node => node.type === 'form')
  let focused = 0, reported = 0
  const control = { focus() { focused += 1 }, reportValidity() { reported += 1 }, closest(selector) { return selector === '[data-group]' ? { getAttribute: () => 'history-runtime' } : null } }
  await form.props.onSubmit({ preventDefault() {}, currentTarget: { querySelector: selector => selector === ':invalid' ? control : null } })
  assert.equal(calls.length, 0)
  assert.equal(focused, 1)
  assert.equal(reported, 1)
  assert.equal(states[10]['history-runtime'], true, 'the collapsed group owning the invalid control is expanded')
  assert.match(states[2], /有必填或无效的设置项/)
  assert.equal(states[12], true, 'unsaved changes stay flagged')
})

test('saving a valid settings draft submits one whitelisted patch with session runtime fields', async () => {
  const calls = []
  const api = { updateSettings: async patch => { calls.push(patch); return { settings: { ...ui.DEFAULTS, ...patch }, providers: [], presets: [] } } }
  const draft = { ...ui.DEFAULTS, sessionDefaults: { permissionPreset: 'workspace-write', subagents: false }, roleOverrides: { review: { permissionPreset: 'danger-full-access' } } }
  const states = [{ ...draft, version: '1.0.8' }, [], '', false, false, 0]
  const view = component(ui.SettingsView, { api }, states)
  const form = find(view, node => node.type === 'form')
  await form.props.onSubmit({ preventDefault() {}, currentTarget: { querySelector: () => null } })
  assert.equal(calls.length, 1)
  assert.deepEqual(plain(calls[0].sessionDefaults), { permissionPreset: 'workspace-write', subagents: false })
  assert.deepEqual(plain(calls[0].roleOverrides), { review: { permissionPreset: 'danger-full-access' } })
  for (const legacy of ['reviewFullAccess', 'reviewSubagents', 'spawnPermissionPreset']) assert.equal(Object.hasOwn(calls[0], legacy), false)
  assert.equal(states[4], true, 'saved acknowledgement is set')
  assert.equal(states[12], false, 'dirty flag clears after a successful save')
})

test('relationship keys fold repeated reviews and isolate not-yet-assigned targets', () => {
  const one = { ...task, id: 'one' }, two = { ...task, id: 'two' }
  const completed = { ...task, id: 'done', status: 'completed' }
  const groups = ui.relationshipsOf([one, two], [one, two, completed])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].tasks.length, 2)
  assert.equal(groups[0].completed, 1)
  assert.equal(groups[0].key, JSON.stringify([task.requesterId, task.targetSessionId]))
  assert.notEqual(ui.relationshipKey({ ...one, targetSessionId: undefined }), ui.relationshipKey({ ...two, targetSessionId: undefined }))
  assert.equal(ui.relationshipKey({ ...one, relationshipKey: 'server-key' }), 'server-key')
})

test('only settled completed or cancelled tasks move to history', () => {
  const recent = new Date('2026-12-14T01:00:00+08:00').getTime()
  assert.equal(ui.inHistory({ ...task, status: 'completed' }, ui.DEFAULTS), true)
  assert.equal(ui.inHistory({ ...task, status: 'cancelled' }, ui.DEFAULTS), true)
  for (const status of ['queued', 'reviewing', 'failed', 'delivery-unknown', 'waiting', 'future-state']) assert.equal(ui.inHistory({ ...task, status }, ui.DEFAULTS, recent), false, status)
  const staleFailed = { ...task, status: 'failed', autoRecoverable: false, updatedAt: '2026-12-12T15:00:00Z' }
  assert.equal(ui.inHistory(staleFailed, ui.DEFAULTS, recent), true)
  assert.equal(ui.needsAttention(staleFailed, recent), false)
  assert.equal(ui.inHistory(staleFailed, { ...ui.DEFAULTS, moveCancelledToHistory: false }, recent), true)
  assert.equal(ui.needsAttention({ ...staleFailed, status: 'delivery-unknown' }, recent), false)
  for (const notificationStatus of ['pending', 'sending', 'unknown', 'failed']) {
    const waiting = { ...staleFailed, notificationStatus }
    assert.equal(ui.inHistory(waiting, ui.DEFAULTS, recent), false, notificationStatus)
    assert.equal(ui.needsAttention(waiting, recent), true, notificationStatus)
  }
  for (const notificationStatus of ['pending', 'sending', 'unknown', 'failed']) {
    const pending = { ...task, status: 'completed', notificationStatus, isHistory: true }
    assert.equal(ui.inHistory(pending, ui.DEFAULTS), false, notificationStatus)
    assert.equal(ui.needsAttention(pending), true)
  }
  assert.equal(ui.inHistory({ ...task, status: 'completed' }, { ...ui.DEFAULTS, moveCompletedToHistory: false }), false)
  assert.equal(ui.inHistory({ ...task, status: 'cancelled' }, { ...ui.DEFAULTS, moveCancelledToHistory: false }), false)
  assert.equal(ui.needsAttention({ ...task, status: 'reviewing' }), false)
  assert.equal(ui.needsAttention({ ...task, status: 'queued' }), false)
})

test('new flat settings preserve defaults and validate booleans, numbers and view before saving', () => {
  const normalized = ui.normalizeSettings({ settings: { defaultWorkspace: 'D:\\review' } })
  for (const key of ['showStats', 'moveCompletedToHistory', 'moveCancelledToHistory', 'autoArchiveEnabled', 'hideArchivedCollabSessions']) assert.equal(normalized[key], true)
  assert.equal(ui.settingsPatch({ ...ui.DEFAULTS, hideArchivedCollabSessions: false }).hideArchivedCollabSessions, false)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, hideArchivedCollabSessions: 'false' }), /布尔/)
  assert.equal(ui.DEFAULTS.collabProactivity, 'normal')
  for (const level of ['manual', 'low', 'normal', 'high']) assert.equal(ui.settingsPatch({ ...ui.DEFAULTS, collabProactivity: level }).collabProactivity, level)
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, collabProactivity: 'turbo' }), /热情度/)
  assert.equal(ui.DEFAULTS.maxAutoCollabPerTask, 0)
  assert.equal(ui.settingsPatch({ ...ui.DEFAULTS, maxAutoCollabPerTask: '3' }).maxAutoCollabPerTask, 3)
  for (const value of ['', ' ', null, -1, 1.5, 'abc']) assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, maxAutoCollabPerTask: value }), /自动协作上限/)
  assert.deepEqual(plain(ui.DEFAULTS.workspacePolicies), {})
  const policies = ui.settingsPatch({ ...ui.DEFAULTS, workspacePolicies: { 'workspace-off': { enabled: false, proactivity: 'high', maxAutoCollabPerTask: '2' } } }).workspacePolicies
  assert.deepEqual(plain(policies), { 'workspace-off': { enabled: false, proactivity: 'high', maxAutoCollabPerTask: 2 } })
  assert.deepEqual(plain(ui.resolveWorkspacePolicy({ ...ui.DEFAULTS, workspacePolicies: policies }, { workspaceId: 'workspace-off', cwd: 'D:\\workspace\\repo' }, [{ id: 'workspace-off', path: 'D:\\workspace' }])), { enabled: false, proactivity: 'high', maxAutoCollabPerTask: 2, workspaceId: 'workspace-off', policySource: 'workspace' })
  for (const value of [null, [], { 'workspace-off': { enabled: 'false' } }, { 'workspace-off': { proactivity: 'turbo' } }, { 'workspace-off': { maxAutoCollabPerTask: -1 } }, { 'workspace-off': { unknown: true } }]) assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, workspacePolicies: value }), /工作区策略/)
  assert.equal(normalized.defaultView, 'relationships')
  assert.equal(normalized.temporaryArchiveMinutes, 30)
  assert.equal(normalized.reusedArchiveHours, 24)
  assert.equal(normalized.historyRetentionDays, 0)
  assert.deepEqual(plain(normalized.pinnedCollaborations), [])
  assert.deepEqual(plain(normalized.routePool), [])
  assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, defaultView: 'unknown' }), /默认视角/)
  for (const key of ['showStats', 'moveCompletedToHistory', 'moveCancelledToHistory', 'autoArchiveEnabled', 'hideArchivedCollabSessions']) assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, [key]: 'false' }), /布尔/)
  for (const key of ['temporaryArchiveMinutes', 'reusedArchiveHours', 'historyRetentionDays']) for (const value of ['', ' ', null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, [key]: value }), /安全整数/, key + ':' + value)
  for (const key of ['temporaryArchiveMinutes', 'reusedArchiveHours']) assert.equal(ui.settingsPatch({ ...ui.DEFAULTS, [key]: 0 })[key], 0, 'zero means zero wait')
  for (const value of [null, 'not-a-route', ['bad'], ['a/b/c'], ['x'.repeat(161)], Array.from({ length: 65 }, (_, i) => `p/m${i}`)]) {
    assert.throws(() => ui.settingsPatch({ ...ui.DEFAULTS, routePool: value }), /路由池|provider\/model/, JSON.stringify(value))
  }
  assert.deepEqual(plain(ui.settingsPatch({ ...ui.DEFAULTS, routePool: [' openminds-me/gpt-6.1-sol ', 'openminds-me/gpt-6.1-sol', 'jarvisai/gpt-6.3-astra'] }).routePool), [
    'openminds-me/gpt-6.1-sol', 'jarvisai/gpt-6.3-astra',
  ])
  const key = JSON.stringify(['source', 'target'])
  const patch = ui.settingsPatch({ ...ui.DEFAULTS, defaultView: 'tasks', showStats: false, moveCompletedToHistory: false, moveCancelledToHistory: false, autoArchiveEnabled: false, temporaryArchiveMinutes: '45', reusedArchiveHours: '48', historyRetentionDays: '7', pinnedCollaborations: [key, key] })
  assert.equal(patch.defaultView, 'tasks')
  assert.equal(patch.showStats, false)
  assert.equal(patch.temporaryArchiveMinutes, 45)
  assert.equal(patch.reusedArchiveHours, 48)
  assert.equal(patch.historyRetentionDays, 7)
  assert.equal(Object.hasOwn(patch, 'pinnedCollaborations'), false, 'pin changes require the requester-validated relationship RPC')
})

test('statistics count normal work separately from exceptions and use the local completion day', () => {
  const now = new Date('2026-12-15T12:00:00+08:00')
  const rows = [task, { ...task, id: 'queue', status: 'queued' }, { ...task, id: 'fail', status: 'failed', updatedAt: new Date(now.getTime() - 3600000).toISOString() }, { ...task, id: 'stale-fail', status: 'failed', autoRecoverable: false, updatedAt: '2026-12-13T00:00:00Z' }, { ...task, id: 'done', status: 'completed', completedAt: now.toISOString() }, { ...task, id: 'older', status: 'completed', completedAt: new Date(now.getTime() - 86400000).toISOString() }, { ...task, id: 'pending', status: 'completed', notificationStatus: 'pending', completedAt: now.toISOString() }]
  assert.deepEqual(plain(ui.statisticsOf(rows, now)), { running: 1, queued: 1, attention: 2, completedToday: 2 })
})

test('reports remain visible even when task events exist and search covers the report', () => {
  const report = { ...task, status: 'completed', events: [{ type: 'review', text: '真实过程记录' }], result: { summary: '唯一报告 <script>literal</script>', checks: [{ command: 'node --check client.js', exitCode: 0 }], openIssues: ['仍需复核'] } }
  const detail = component(ui.TaskDetail, { task: report, sessions, onBack() {} })
  const output = text(detail)
  assert.match(output, /审查报告/)
  assert.match(output, /唯一报告 <script>literal<\/script>/)
  assert.match(output, /退出码： 0/)
  assert.equal(ui.filterTasks([report], sessions, task.requesterId, { current: false, query: '唯一报告', filter: 'all' }).length, 1)
  assert.equal(ui.filterTasks([report], sessions, task.requesterId, { current: false, query: '仍需复核', filter: 'all' }).length, 1)
})

test('pinning uses the requester-validated relation RPC and its persisted pin receipt', async () => {
  const old = JSON.stringify(['other-source', 'other-target'])
  const key = ui.relationshipKey(task)
  const calls = []
  const api = { relationshipAction: async input => { calls.push(plain(input)); return { taskId: task.id, relationshipKey: key, pinned: true, pinnedCollaborations: [old, key] } } }
  const data = { tasks: [task], sessions, settings: ui.DEFAULTS, capabilities: {} }
  const states = ['session-author', null, { data, error: '', loading: false }, 0, null, false, false, null, null, { current: false, query: '', filter: 'all' }]
  const view = component(ui.CollaborationView, { api, sessionId: 'session-author' }, states)
  await find(view, node => node.type === ui.Inspector).props.onPin()
  assert.deepEqual(calls, [{ taskId: task.id, sourceSessionId: task.requesterId, action: 'pin' }])
  assert.deepEqual(plain(stateValues[12].pinnedCollaborations), [old, key])
})

test('failed pin saving leaves acknowledged settings unchanged and reports the error', async () => {
  const api = { relationshipAction: async () => { throw Error('sample save rejected') } }
  const data = { tasks: [task], sessions, settings: ui.DEFAULTS, capabilities: {} }
  const view = component(ui.CollaborationView, { api, sessionId: 'session-author' }, ['session-author', null, { data, error: '', loading: false }, 0, null, false, false, null, null, { current: false, query: '', filter: 'all' }])
  await find(view, node => node.type === ui.Inspector).props.onPin()
  assert.equal(stateValues[12], null)
  assert.equal(stateValues[8].error, true)
  assert.match(stateValues[8].text, /sample save rejected/)
})

test('relationship RPC rejects incomplete and mismatched pin receipts', async () => {
  const input = { taskId: task.id, sourceSessionId: task.requesterId, action: 'pin' }
  const key = ui.relationshipKey(task)
  for (const value of [{}, { taskId: 'other', relationshipKey: key, pinned: true, pinnedCollaborations: [key] }, { taskId: task.id, relationshipKey: key, pinned: false, pinnedCollaborations: [] }, { taskId: task.id, relationshipKey: key, pinned: true, pinnedCollaborations: [] }]) await assert.rejects(ui.createApi(async () => ({ ok: true, value })).relationshipAction(input), /回执不完整/)
  const good = { taskId: task.id, relationshipKey: key, pinned: true, pinnedCollaborations: [key] }
  assert.deepEqual(plain(await ui.createApi(async () => ({ ok: true, value: good })).relationshipAction(input)), good)
})

test('redelegation prefills original principals and report scope but never supersedes a pending request', () => {
  sessionStore.clear()
  component(ui.CreateReview, { api: {}, sessionId: 'session-current', initialTask: task, onClose() {}, onCreated() {} })
  assert.equal(stateValues[1].task, task.task)
  assert.equal(stateValues[1].acceptance, task.acceptance)
  assert.equal(stateValues[5].sourceSessionId, task.requesterId)
  assert.equal(stateValues[5].targetSessionId, task.targetSessionId)
  assert.equal(stateValues[5].targetMode, 'existing')
  const original = { requestId: 'pending-original', sourceSessionId: 'original-source', targetSessionId: 'original-target', task: 'original task', acceptance: 'original acceptance' }
  sessionStore.set('session-collab-pending-review', JSON.stringify(original))
  component(ui.CreateReview, { api: {}, sessionId: 'session-current', initialTask: task, onClose() {}, onCreated() {} })
  assert.equal(stateValues[1].task, original.task)
  assert.equal(stateValues[5].sourceSessionId, original.sourceSessionId)
  assert.equal(stateValues[5].targetSessionId, original.targetSessionId)
  sessionStore.clear()
})

test('spawn redelegation retains role access model and provenance with a fresh request key', async () => {
  for (const collabRoleId of ['develop', 'docs']) {
    sessionStore.clear()
    const initialTask = { ...task, origin: 'spawn', collabRoleId, accessMode: 'write', writeScopes: ['src', 'docs'], requestId: 'old-request', delegateRoleTag: 'jingwei:architect', modelRoute: { provider: 'sample', model: 'model', reasoningEffort: 'high' } }
    const calls = []
    const props = { api: { spawn: async payload => { calls.push(plain(payload)); return { taskId: 'new-task', status: 'queued' } } }, initialTask, sessionId: task.requesterId, onClose() {}, onCreated() {} }
    let dialog = component(ui.CreateCollaboration, props)
    assert.equal(find(dialog, node => node.props?.id === 'ty-collab-role').props.value, collabRoleId)
    assert.equal(find(dialog, node => node.props?.id === 'ty-collab-access').props.value, 'write')
    assert.equal(find(dialog, node => node.props?.id === 'ty-collab-scopes').props.value, 'src\ndocs')
    await find(dialog, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    dialog = component(ui.CreateCollaboration, props, stateValues)
    assert.match(text(dialog), /sample\/model.*high/)
    assert.match(text(dialog), /jingwei:architect/)
    await find(dialog, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
    assert.equal(calls.length, 1)
    assert.notEqual(calls[0].requestId, initialTask.requestId)
    for (const key of ['collabRoleId', 'accessMode', 'writeScopes', 'repoPath', 'modelRoute']) assert.deepEqual(calls[0][key], initialTask[key])
    assert.equal(calls[0].roleTag, initialTask.delegateRoleTag)
  }
  sessionStore.clear()
})

test('redelegation chooses the spawn dialog only for spawn-origin tasks', () => {
  for (const origin of ['spawn', undefined]) {
    const row = { ...task, origin }
    const data = { tasks: [row], sessions, settings: ui.DEFAULTS, capabilities: { createReview: true } }
    const props = { api: {}, sessionId: task.requesterId }
    let view = component(ui.CollaborationView, props, [task.requesterId, null, { data, loading: false, error: '' }, 0])
    find(view, node => node.type === ui.Inspector).props.onRedelegate()
    view = component(ui.CollaborationView, props, stateValues)
    assert.equal(find(view, node => node.type === (origin === 'spawn' ? ui.CreateCollaboration : ui.CreateReview)).props.initialTask.id, row.id)
    assert.equal(find(view, node => node.type === (origin === 'spawn' ? ui.CreateReview : ui.CreateCollaboration)), undefined)
  }
})

test('a pending spawn request takes priority over a redelegation snapshot', () => {
  const original = { origin: 'spawn', requestId: 'pending-spawn', sourceSessionId: task.requesterId, collabRoleId: 'research', task: 'pending task', acceptance: 'pending acceptance', accessMode: 'read', modelRoute: { provider: 'pending', model: 'model' } }
  sessionStore.set('session-collab-pending-collaboration', JSON.stringify(original))
  const dialog = component(ui.CreateCollaboration, { api: {}, sessionId: task.requesterId, initialTask: { ...task, origin: 'spawn', collabRoleId: 'develop' }, onClose() {}, onCreated() {} })
  assert.equal(stateValues[1].collabRoleId, 'research')
  assert.match(text(dialog), /pending\/model/)
  sessionStore.clear()
})


test('relationship current task favors actual running work over a newer queued task and reports latest status separately', () => {
  const running = { ...task, id: 'running', status: 'reviewing', updatedAt: '2026-12-14T00:00:00Z' }
  const queued = { ...task, id: 'queued', status: 'queued', updatedAt: '2026-12-15T00:00:00Z' }
  const group = ui.relationshipsOf([queued, running])[0]
  assert.equal(group.task.id, 'running')
  assert.equal(group.latest.id, 'queued')
  assert.deepEqual(plain(group.tasks.map(task => task.id)), ['running', 'queued'])
})


test('today completion statistics require a recorded completion time rather than a recent metadata update', () => {
  const now = new Date('2026-12-15T12:00:00+08:00')
  assert.equal(ui.statisticsOf([{ ...task, status: 'completed', updatedAt: now.toISOString() }], now).completedToday, 0)
  assert.equal(ui.statisticsOf([{ ...task, status: 'completed', completedAt: now.toISOString() }], now).completedToday, 1)
})


test('archive concurrency has its own control and retired review concurrency is read only and never submitted', () => {
  const patch = ui.settingsPatch({ ...ui.DEFAULTS, maxConcurrent: 'legacy-only', archiveConcurrency: '0' })
  assert.equal(patch.archiveConcurrency, 0)
  assert.equal(Object.hasOwn(patch, 'maxConcurrent'), false)
  const view = component(ui.SettingsView, { api: {} }, [ui.DEFAULTS, [], '', false, false, 0])
  const legacy = find(view, node => node.type === 'input' && node.props.name === 'legacyMaxConcurrent')
  const archive = find(view, node => node.type === 'input' && node.props.name === 'archiveConcurrency')
  assert.equal(legacy.props.readOnly, true)
  assert.equal(legacy.props.onChange, undefined)
  assert.equal(archive.props.min, 0)
  assert.equal(archive.props.value, 1)
})


test('completion day falls back only to a valid result or completed event and keeps completedAt authoritative', () => {
  const now = new Date('2026-12-15T12:00:00+08:00'), yesterday = new Date(now.getTime() - 86400000).toISOString()
  for (const event of [{ type: 'result', at: now.toISOString() }, { type: 'completed', createdAt: now.toISOString() }]) assert.equal(ui.statisticsOf([{ ...task, status: 'completed', events: [event] }], now).completedToday, 1)
  assert.equal(ui.statisticsOf([{ ...task, status: 'completed', completedAt: yesterday, events: [{ type: 'result', at: now.toISOString() }] }], now).completedToday, 0)
  assert.equal(ui.statisticsOf([{ ...task, status: 'completed', completedAt: 'invalid', events: [{ type: 'result', at: now.toISOString() }, { type: 'result', at: 'invalid' }] }], now).completedToday, 1)
  assert.equal(ui.statisticsOf([{ ...task, status: 'completed', updatedAt: now.toISOString(), events: [{ type: 'message', at: now.toISOString() }, { type: 'thinking', at: now.toISOString() }] }], now).completedToday, 0)
  assert.equal(ui.statisticsOf([{ ...task, status: 'queued', events: [{ type: 'result', at: now.toISOString() }] }], now).completedToday, 0)
})

test('complete matching snapshot statistics use the server day rather than the browser day', () => {
  const now = new Date('2026-12-15T12:00:00+08:00')
  const rows = [{ ...task, status: 'completed', completedAt: now.toISOString() }]
  assert.equal(ui.statisticsOf(rows, now, { total: 1, completed: 1, completedToday: 0 }).completedToday, 0)
})

test('partial filtered optimistic or malformed snapshot statistics cannot replace the full-task count', () => {
  const now = new Date('2026-12-15T12:00:00+08:00')
  const rows = [{ ...task, status: 'completed', completedAt: now.toISOString() }]
  for (const stats of [{ total: 2, completed: 1, completedToday: 0 }, { total: 1, completed: 0, completedToday: 0 }, { total: 1, completed: 1, completedToday: -1 }, { total: 1, completed: 1, completedToday: 2 }, { total: 1, completed: 1, completedToday: '0' }]) assert.equal(ui.statisticsOf(rows, now, stats).completedToday, 1)
  assert.equal(ui.statisticsOf([], now, { total: 1, completed: 1, completedToday: 1 }).completedToday, 0)
  assert.equal(ui.statisticsOf([...rows, { ...rows[0], id: 'optimistic' }], now, { total: 1, completed: 1, completedToday: 0 }).completedToday, 2)
})

test('other observed sessions can directly unpin an existing relationship but cannot create one', async () => {
  const data = { tasks: [task], sessions, settings: ui.DEFAULTS, capabilities: {} }
  const view = component(ui.CollaborationView, { api: {}, sessionId: 'session-other' }, ['session-other', null, { data, error: '', loading: false }, 0, null, false, false, null, null, { current: false, query: '', filter: 'all' }])
  assert.equal(typeof find(view, node => node.type === ui.Inspector).props.onPin, 'function')
  const inspector = component(ui.Inspector, { task, sessions, sessionId: 'session-other', onPin() {} })
  assert.ok(!find(inspector, node => node.props?.onClick && text(node).includes('固定协作')))
  const pinnedData = { ...data, settings: { ...ui.DEFAULTS, pinnedCollaborations: [ui.relationshipKey(task)] } }
  const pinnedView = component(ui.CollaborationView, { api: {}, sessionId: 'session-other' }, ['session-other', null, { data: pinnedData, error: '', loading: false }, 0, null, false, false, null, null, { current: false, query: '', filter: 'all' }])
  assert.equal(typeof find(pinnedView, node => node.type === ui.Inspector).props.onPin, 'function')
  const pinnedInspector = component(ui.Inspector, { task, sessions, sessionId: 'session-other', pinned: true, onPin() {} })
  assert.ok(find(pinnedInspector, node => node.props?.onClick && text(node).includes('取消固定')))
})

test('a stale pin handler rechecks the observed requester before sending any RPC', async () => {
  let calls = 0
  const row = { ...task }, data = { tasks: [row], sessions, settings: ui.DEFAULTS, capabilities: {} }
  const view = component(ui.CollaborationView, { api: { relationshipAction: async () => { calls++ } }, sessionId: task.requesterId }, [task.requesterId, null, { data, error: '', loading: false }, 0, null, false, false, null, null, { current: false, query: '', filter: 'all' }])
  const onPin = find(view, node => node.type === ui.Inspector).props.onPin
  assert.equal(typeof onPin, 'function')
  row.requesterId = 'session-other'
  await onPin()
  assert.equal(calls, 0)
  assert.equal(stateValues[8].error, true)
})

test('history exposes a cleanup action for stale failed records', async () => {
  const calls = []
  const api = {
    snapshot: async () => ({ tasks: [], sessions: [] }),
    settings: async () => ({ settings: ui.DEFAULTS }),
    styles: async () => '.ty-root{}',
    cleanupStaleFailures: async payload => {
      calls.push(payload)
      return payload.dryRun ? { dryRun: true, candidateCount: 2, candidates: [{ id: 'collab-a', status: 'failed', ageMs: 90000000 }, { id: 'collab-b', status: 'delivery-unknown', ageMs: 100000000 }], skipped: { 'younger-than-24-hours': 1 } } : { removed: 2, ids: ['collab-a', 'collab-b'], retained: 0 }
    },
  }
  const view = component(ui.CollaborationView, { api, sessionId: 'session-author', navigate() {} }, [
    'session-author', { data: { tasks: [], sessions: [], settings: ui.DEFAULTS, capabilities: { createReview: true, taskActions: true } }, error: '', loading: false, partial: false }, 0,
    null, false, false, null, null, null, { filter: 'all', query: '', current: false }, 'history', null, false, null, false, false, false, false, false, false, false, false,
  ])
  const button = find(view, node => node.props?.['data-cleanup-stale'] === 'true')
  assert.ok(button)
  await button.props.onClick()
  assert.deepEqual(plain(calls), [{ confirm: false, dryRun: true }])
  const confirmedView = component(ui.CollaborationView, { api, sessionId: 'session-author', navigate() {} }, stateValues)
  const confirm = find(confirmedView, node => node.props?.['data-cleanup-stale'] === 'true')
  assert.match(text(confirmedView), /待清理 2 条/)
  await confirm.props.onClick()
  assert.deepEqual(plain(calls), [{ confirm: false, dryRun: true }, { confirm: true, candidateIds: ['collab-a', 'collab-b'] }])
})

test('report search covers displayed file check and public timeline fields without indexing private payloads', () => {
  const row = { ...task, result: { summary: 'summary', changedFiles: ['changed-file-token'], checks: ['check-string-token', { command: 'check-command-token', status: 'check-status-token', output: 'check-output-token', reasoning: 'private-check-token' }] }, events: [{ type: 'review', title: 'event-title-token', text: 'event-text-token', changedFiles: ['event-file-token'], checks: [{ command: 'event-command-token', output: 'event-output-token' }], reasoning: 'private-event-token' }, { type: 'thinking', text: 'private-thinking-token' }], messages: ['private-chat-token'] }
  const match = query => ui.filterTasks([row], sessions, task.requesterId, { current: false, query, filter: 'all' }).length
  for (const token of ['changed-file-token', 'check-string-token', 'CHECK-COMMAND-TOKEN', 'check-status-token', 'check-output-token', 'event-title-token', 'event-text-token', 'event-file-token', 'event-command-token', 'event-output-token']) assert.equal(match(token), 1, token)
  for (const token of ['private-check-token', 'private-event-token', 'private-thinking-token', 'private-chat-token']) assert.equal(match(token), 0, token)
})

test('archive list hides collab sessions by default and restores them when configured off', () => {
  assert.equal(ui.readArchiveCollabHidden(), true)
  for (const title of ['同砚·审查：调查会话加载', '同砚·开发：修复', '审查：方案', '审查: 方案']) assert.equal(ui.isCollabArchivedTitle(title), true, title)
  for (const title of ['我的开发对话', '修复登录', '审查员会议']) assert.equal(ui.isCollabArchivedTitle(title), false, title)
  const row = title => {
    const attrs = new Map()
    const link = { getAttribute(name) { return name === 'title' ? title : null }, textContent: title }
    return {
      querySelector(selector) { return selector === '.dsham_settingsTitleLink' ? link : null },
      getAttribute(name) { return attrs.get(name) ?? null },
      setAttribute(name, value) { attrs.set(name, String(value)) },
      removeAttribute(name) { attrs.delete(name) },
    }
  }
  const collabRow = row('同砚·审查：调查会话加载')
  const devRow = row('我的开发对话')
  const group = rows => {
    const attrs = new Map()
    return {
      rows,
      querySelectorAll(selector) { return selector === '.dsham_settingsRow' ? this.rows : [] },
      getAttribute(name) { return attrs.get(name) ?? null },
      setAttribute(name, value) { attrs.set(name, String(value)) },
      removeAttribute(name) { attrs.delete(name) },
    }
  }
  const onlyCollab = group([collabRow])
  const mixed = group([collabRow, devRow])
  const root = { querySelectorAll(selector) {
    if (selector === '.dsham_settings .dsham_settingsRow') return [collabRow, devRow]
    if (selector === '.dsham_settings .dsham_settingsGroup') return [onlyCollab, mixed]
    return []
  } }
  ui.applyArchiveCollabFilter(root, true)
  assert.equal(collabRow.getAttribute('data-session-collab-hidden'), 'true')
  assert.equal(devRow.getAttribute('data-session-collab-hidden'), null)
  assert.equal(onlyCollab.getAttribute('data-session-collab-group-hidden'), 'true')
  assert.equal(mixed.getAttribute('data-session-collab-group-hidden'), null)
  ui.applyArchiveCollabFilter(root, false)
  assert.equal(collabRow.getAttribute('data-session-collab-hidden'), null)
  assert.equal(devRow.getAttribute('data-session-collab-hidden'), null)
  assert.equal(onlyCollab.getAttribute('data-session-collab-group-hidden'), null)
  assert.doesNotThrow(() => ui.syncArchiveCollabVisibility(false))
})

test('workflowPhaseChip maps only active dispatched phases and hides after stop request', () => {
  assert.equal(ui.workflowPhaseChip({ status: 'dispatched', phase: 'review' }), '正在审查')
  assert.equal(ui.workflowPhaseChip({ status: 'dispatching', phase: 'modification' }), '正在修改')
  assert.equal(ui.workflowPhaseChip({ status: 'dispatched', phase: 'check' }), '检查中')
  assert.equal(ui.workflowPhaseChip({ status: 'dispatched', phase: 'blocked' }), '遇到阻碍')
  assert.equal(ui.workflowPhaseChip({ status: 'completed', phase: 'review' }), null)
  assert.equal(ui.workflowPhaseChip({ status: 'queued', phase: 'review' }), null)
  assert.equal(ui.workflowPhaseChip({ status: 'dispatched', phase: 'review', stopRequestedAt: '2026-12-13T16:05:00Z' }), null)
  assert.equal(ui.workflowPhaseChip({ status: 'dispatched', phase: 'unknown' }), null)
  assert.equal(ui.workflowPhaseChip(null), null)
})

test('workflowNotificationChip never says handled and shows stop request', () => {
  for (const [status, expected] of [['pending', '结果待回传'], ['sending', '正在回传结果'], ['sent', '结果已送达'], ['consumed', '来源已收到结果'], ['unknown', '回传待核实'], ['failed', '回传失败']]) {
    const chip = ui.workflowNotificationChip({ notificationStatus: status })
    assert.equal(chip, expected)
    assert.doesNotMatch(chip, /已处理/)
  }
  assert.equal(ui.workflowNotificationChip({ notificationStatus: 'sent' }), '结果已送达')
  assert.equal(ui.workflowNotificationChip({ notificationStatus: 'consumed' }), '来源已收到结果')
  assert.equal(ui.workflowNotificationChip({ notificationStatus: 'sent', stopRequestedAt: '2026-12-13T16:05:00Z' }), '已请求停止')
  assert.equal(ui.workflowNotificationChip({}), null)
})

test('buildWorkflowGraph caps nodes at 11, groups at 8, prioritizes active/attention and keeps autonomyBudget raw', () => {
  const tasks = []
  for (let i = 0; i < 14; i++) {
    tasks.push({
      ...task, id: `g${i}-a`, requesterId: `session-r${i}`, targetSessionId: `session-t${i}`,
      status: i % 3 === 0 ? 'dispatched' : 'completed', phase: i === 0 ? 'review' : undefined,
      updatedAt: `2026-12-13T16:${String(i).padStart(2, '0')}:00Z`,
    })
  }
  tasks.push({
    ...task, id: 'g0-b', requesterId: 'session-r0', targetSessionId: 'session-t0',
    status: 'failed', notificationStatus: 'failed', updatedAt: '2026-12-13T16:59:00Z',
  })
  const budget = { used: 2, limit: 5, blocked: false, scope: 'scope-a' }
  const graph = ui.buildWorkflowGraph({ tasks, sessions, autonomyBudget: budget })
  assert.ok(graph.nodes.length <= 11, 'node cap')
  assert.ok(graph.groupCount <= 8, 'group cap')
  assert.equal(graph.nodes[0].active, true, 'active nodes come first')
  assert.equal(graph.nodes.some(node => node.id === 'g0-a'), true)
  assert.equal(graph.nodes.some(node => node.id === 'g0-b'), true)
  assert.ok(graph.nodes.findIndex(node => node.id === 'g0-a') < graph.nodes.findIndex(node => node.id === 'g0-b'))
  assert.ok(graph.edges.length >= 1, 'same-group tasks are chained')
  assert.equal(graph.autonomyBudget, budget, 'autonomyBudget is passed through raw')
  assert.equal(graph.budgetChip.raw, budget)
  assert.match(graph.budgetChip.text, /2\/5/)
  assert.equal(graph.nodes.find(node => node.id === 'g0-a').phase, '正在审查')
  assert.equal(graph.nodes.find(node => node.id === 'g0-b').notification, '回传失败')
  const layout = ui.workflowLayout(graph.nodes)
  assert.equal(layout.nodes.length, graph.nodes.length)
  assert.ok(layout.columns <= 4)
  assert.ok(layout.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y)))
})

test('TaskDetail and Inspector render the workflow graph at their top', () => {
  const workflow = ui.buildWorkflowGraph({ tasks: [task], sessions, autonomyBudget: { used: 1, limit: 3, blocked: false } })
  const detail = component(ui.TaskDetail, { task, sessions, workflow, onSelectTask() {} })
  assert.equal(detail.props.children[1].type, ui.WorkflowGraph)
  const inspector = component(ui.Inspector, { task, sessions, sessionId: 'session-author', workflow, onSelectTask() {} })
  assert.equal(inspector.props.children[0].type, ui.WorkflowGraph)
  assert.match(text(detail), /实时工作流/)
  assert.match(text(detail), /自主协作预算 1\/3/)
})

test('buildWorkflowGraph keeps the focused task group when it falls outside the recent 8', () => {
  const tasks = []
  for (let i = 0; i < 9; i++) {
    tasks.push({
      ...task, id: `g${i}-a`, requesterId: `session-r${i}`, targetSessionId: `session-t${i}`,
      status: 'completed', updatedAt: `2026-12-13T16:${String(30 - i).padStart(2, '0')}:00Z`,
    })
  }
  const focus = tasks[8]
  const graph = ui.buildWorkflowGraph({ tasks, sessions, focusTaskId: focus.id })
  assert.ok(graph.nodes.length <= 11, 'node cap still applies')
  assert.ok(graph.groupCount <= 8, 'group cap still applies')
  const node = graph.nodes.find(row => row.id === focus.id)
  assert.ok(node, 'focused task must be in the graph even when its group is older than the recent 8')
  assert.equal(node.focus, true, 'focused node is marked')
  assert.equal(graph.focusTaskId, focus.id)
  assert.equal(graph.focusGroupKey, JSON.stringify([focus.requesterId, focus.targetSessionId]))
  assert.equal(graph.nodes.some(row => row.id === 'g7-a'), false, 'the oldest non-focused group yields its slot')
  assert.equal(graph.nodes.some(row => row.id === 'g0-a'), true, 'recent groups stay visible')
  const rendered = component(ui.WorkflowGraph, { graph, taskId: focus.id, onSelect() {} })
  assert.match(text(rendered), /当前：/)
  const focused = find(rendered, child => child?.props?.['data-workflow-task-id'] === focus.id)
  assert.equal(focused.props['data-focus'], 'true')
})

test('buildWorkflowGraph keeps the focused task inside a crowded recent group', () => {
  const tasks = []
  for (let i = 0; i < 12; i++) {
    tasks.push({
      ...task, id: `same-${i}`, status: i < 11 ? 'dispatched' : 'completed',
      updatedAt: `2026-12-13T16:${String(10 + i).padStart(2, '0')}:00Z`,
    })
  }
  const focus = tasks[11]
  const graph = ui.buildWorkflowGraph({ tasks, sessions, focusTaskId: focus.id })
  assert.equal(graph.nodes.length, 11, 'node cap still applies')
  assert.equal(graph.groupCount, 1)
  assert.ok(graph.nodes.some(row => row.id === focus.id), 'focused task survives the node cap')
  assert.equal(graph.nodes.find(row => row.id === focus.id).focus, true)
  assert.equal(graph.nodes.filter(row => row.focus).length, 1)
})

test('PeerChatView lists snapshot threads without fetching and reads only when opened', async () => {
  const calls = []
  const api = {
    peerChatRead: async input => {
      calls.push(['read', plain(input)])
      return {
        ok: true, thread: { id: input.threadId, a: 'session-author', b: 'session-peer', lastSeq: 1, updatedAt: '2026-12-13T16:00:00Z', peer: 'session-peer' },
        messages: [{ id: 'm1', seq: 1, from: 'session-peer', to: 'session-author', text: 'hi', delivery: { state: 'sent' }, createdAt: '2026-12-13T16:00:00Z' }],
        readThrough: 1, unread: 0, hasMore: false,
      }
    },
    peerChatSend: async () => { throw new Error('must not send') },
    peerChatDeleteThread: async () => { throw new Error('must not delete') },
  }
  const chats = { threads: [{ id: 'thread-1', peer: 'session-peer', lastSeq: 1, updatedAt: '2026-12-13T16:00:00Z', unread: 1, lastReadSeq: 0, a: 'session-author', b: 'session-peer' }], unreadTotal: 1 }
  const props = { api, sessionId: 'session-author', sessions: [{ id: 'session-peer', title: '对等会话' }], chats, onRefresh() {} }
  let view = component(ui.PeerChatView, props, [null, null, '', false, '', '', false])
  assert.equal(calls.length, 0, 'opening the chat pane must not fetch a thread')
  assert.equal(view.props.className, 'ty-chat')
  assert.match(text(view), /对等会话/)
  assert.match(text(view), /1 条未读/)
  const threadButton = find(view, node => node.type === 'button' && node.props['data-thread-id'] === 'thread-1')
  assert.ok(threadButton)
  await threadButton.props.onClick()
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1].threadId, 'thread-1')
  view = component(ui.PeerChatView, props, stateValues)
  const log = find(view, node => node.props?.role === 'log')
  assert.ok(log, 'message list uses role=log')
  assert.equal(log.props['aria-live'], 'polite')
  assert.match(text(view), /hi/)
})

test('PeerChatView paginates long threads using readThrough until hasMore is false', async () => {
  const calls = []
  const total = 450
  const api = {
    peerChatRead: async input => {
      calls.push(plain(input))
      const after = input.after || 0
      const messages = Array.from({ length: Math.min(200, total - after) }, (_, index) => ({
        id: `m${after + index + 1}`, seq: after + index + 1, from: 'session-peer', to: 'session-author',
        text: `消息 ${after + index + 1}`, delivery: { state: 'sent' }, createdAt: '2026-12-13T16:00:00Z',
      }))
      const readThrough = messages.length ? messages.at(-1).seq : after
      return { thread: { id: input.threadId, a: 'session-author', b: 'session-peer', lastSeq: total, updatedAt: '2026-12-13T16:00:00Z', peer: 'session-peer' }, messages, readThrough, unread: 0, hasMore: total > readThrough }
    },
    peerChatSend: async () => { throw new Error('must not send') },
    peerChatDeleteThread: async () => { throw new Error('must not delete') },
  }
  const chats = { threads: [{ id: 'thread-1', peer: 'session-peer', lastSeq: total, updatedAt: '2026-12-13T16:00:00Z', unread: 0, lastReadSeq: 0, a: 'session-author', b: 'session-peer' }], unreadTotal: 0 }
  const props = { api, sessionId: 'session-author', sessions: [{ id: 'session-peer', title: '对等会话' }], chats, onRefresh() {} }
  let view = component(ui.PeerChatView, props, [null, null, '', false, '', '', false])
  const threadButton = find(view, node => node.type === 'button' && node.props['data-thread-id'] === 'thread-1')
  await threadButton.props.onClick()
  assert.deepEqual(calls, [
    { sessionId: 'session-author', threadId: 'thread-1', after: 0, limit: 200 },
    { sessionId: 'session-author', threadId: 'thread-1', after: 200, limit: 200 },
    { sessionId: 'session-author', threadId: 'thread-1', after: 400, limit: 200 },
  ])
  view = component(ui.PeerChatView, props, stateValues)
  const log = find(view, node => node.props?.role === 'log')
  assert.equal(log.props.children.length, 450)
  assert.match(text(view), /消息 450/)
})

test('PeerChatView textarea does not hijack bare Enter, Ctrl+Enter sends, delete requires confirmation', async () => {
  const calls = []
  const api = {
    peerChatRead: async () => ({ ok: true, thread: { id: 'thread-1', a: 'session-author', b: 'session-peer', lastSeq: 2, updatedAt: '2026-12-13T16:00:00Z', peer: 'session-peer' }, messages: [], readThrough: 2, unread: 0, hasMore: false }),
    peerChatSend: async input => { calls.push(['send', plain(input)]); return { ok: true, message: { id: 'm' }, thread: { id: 'thread-1' } } },
    peerChatDeleteThread: async input => { calls.push(['delete', plain(input)]); return { ok: true, deleted: true } },
  }
  const chats = { threads: [{ id: 'thread-1', peer: 'session-peer', lastSeq: 2, updatedAt: '2026-12-13T16:00:00Z', unread: 0 }], unreadTotal: 0 }
  const props = { api, sessionId: 'session-author', sessions: [], chats, onRefresh() {} }
  let view = component(ui.PeerChatView, props, ['thread-1', null, 'hello', false, '', '', false])
  const textarea = find(view, node => node.type === 'textarea')
  assert.ok(textarea)
  let prevented = 0
  textarea.props.onKeyDown({ key: 'Enter', ctrlKey: false, metaKey: false, preventDefault() { prevented++ } })
  assert.equal(calls.length, 0, 'bare Enter must not send')
  assert.equal(prevented, 0, 'bare Enter must not be prevented')
  textarea.props.onKeyDown({ key: 'Enter', ctrlKey: true, metaKey: false, preventDefault() { prevented++ } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(prevented, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'send')
  assert.equal(calls[0][1].to, 'session-peer')
  assert.equal(calls[0][1].text, 'hello')
  view = component(ui.PeerChatView, props, ['thread-1', null, '', false, '', '', false])
  const deleteButton = find(view, node => node.type === ui.Button && text(node) === '删除线程')
  assert.ok(deleteButton)
  deleteButton.props.onClick()
  assert.equal(calls.filter(call => call[0] === 'delete').length, 0, 'delete must not fire before confirm')
  view = component(ui.PeerChatView, props, stateValues)
  assert.match(text(view), /确认删除这个线程/)
  const confirm = find(view, node => node.type === ui.Button && text(node) === '确认删除')
  assert.ok(confirm)
  await confirm.props.onClick()
  assert.equal(calls.filter(call => call[0] === 'delete').length, 1)
  assert.equal(calls.find(call => call[0] === 'delete')[1].confirm, true)
})

test('createApi exposes peer chat endpoints with receipt validation', async () => {
  const calls = []
  const api = ui.createApi(async (...args) => {
    calls.push(args)
    if (args[1] === 'session-collab/peer_chat_send') return { ok: true, value: { ok: true, message: { id: 'm1' }, thread: { id: 't1' } } }
    if (args[1] === 'session-collab/peer_chat_read') return { ok: true, value: { ok: true, thread: { id: 't1' }, messages: [] } }
    if (args[1] === 'session-collab/peer_chat_thread_delete') return { ok: true, value: { ok: true, deleted: true } }
  })
  await api.peerChatSend({ sessionId: 'session-author', to: 'session-peer', text: 'hi' })
  await api.peerChatRead({ sessionId: 'session-author', threadId: 't1' })
  await api.peerChatDeleteThread({ sessionId: 'session-author', threadId: 't1', confirm: true })
  assert.deepEqual(calls.map(call => call[1]), ['session-collab/peer_chat_send', 'session-collab/peer_chat_read', 'session-collab/peer_chat_thread_delete'])
})

test('archive cleanup API routes to the new endpoints and rejects malformed receipts', async () => {
  const calls = []
  let next
  const api = ui.createApi(async (...args) => { calls.push(args); return { ok: true, value: next } })
  const preview = { dryRun: true, scope: { kind: 'all' }, previewToken: 'preview-token-1', candidateCount: 2, candidateIds: ['collab-a', 'collab-b'], previewIds: ['a', 'b'], statusDistribution: { completed: 2 }, dateDistribution: { '2026-10-01': 2 }, retainedActiveCount: 1, protectedCount: 1, skipped: { pinned: 1 }, expectedCount: 2 }
  next = { version: 1, batches: [], total: 0, expiredCount: 0, now: '2026-12-30T12:00:00.000Z' }
  assert.equal((await api.archiveCleanup({ action: 'trash-list' })).total, 0)
  next = preview
  assert.equal((await api.archiveCleanup({ dryRun: true, scope: { kind: 'all' } })).candidateCount, 2)
  next = { batchId: 'cleanup-1', removed: 2, retained: 3, backupPath: 'D:\\b.ndjson', retainedUntil: '2027-01-06T12:00:00.000Z' }
  assert.equal((await api.archiveCleanup({ confirm: true, previewToken: 'preview-token-1', expectedCount: 2, scope: { kind: 'all' } })).removed, 2)
  next = { purged: 1, purgedTaskIds: ['a'], retained: 0 }
  assert.equal((await api.archiveCleanup({ action: 'purge-expired', confirm: true, expectedCount: 1 })).purged, 1)
  next = { dryRun: true, expiredCount: 0, expiredTaskIds: [], total: 0 }
  assert.equal((await api.archiveCleanup({ action: 'purge-expired', dryRun: true })).expiredCount, 0)
  next = { restored: 1, restoredTaskIds: ['a'], skipped: [], conflicts: [] }
  assert.equal((await api.archiveRestore({ taskId: 'a' })).restored, 1)
  assert.deepEqual(plain(calls.map(call => call[1])), [
    'session-collab/task/archive-cleanup', 'session-collab/task/archive-cleanup', 'session-collab/task/archive-cleanup',
    'session-collab/task/archive-cleanup', 'session-collab/task/archive-cleanup', 'session-collab/task/archive-restore',
  ])
  const rejects = async (call, pattern) => { await assert.rejects(call, pattern) }
  next = { batches: [] }; await rejects(() => api.archiveCleanup({ action: 'trash-list' }), /回收站回执/)
  next = { version: 1, batches: [{ batchId: 'b', items: [{ taskId: 1 }] }], total: 1, expiredCount: 0 }; await rejects(() => api.archiveCleanup({ action: 'trash-list' }), /回收站回执/)
  next = { dryRun: true, expiredCount: 0 }; await rejects(() => api.archiveCleanup({ action: 'purge-expired', dryRun: true }), /过期条目预览回执/)
  next = { purged: 1, purgedTaskIds: [], retained: 0 }; await rejects(() => api.archiveCleanup({ action: 'purge-expired', confirm: true, expectedCount: 1 }), /清空回收站回执/)
  next = { ...preview, expectedCount: 3 }; await rejects(() => api.archiveCleanup({ dryRun: true, scope: { kind: 'all' } }), /历史档案清理预览回执/)
  next = { ...preview, skipped: [] }; await rejects(() => api.archiveCleanup({ dryRun: true, scope: { kind: 'all' } }), /历史档案清理预览回执/)
  next = { ...preview, previewToken: '' }; await rejects(() => api.archiveCleanup({ dryRun: true, scope: { kind: 'all' } }), /历史档案清理预览回执/)
  next = { ...preview, previewToken: undefined }; await rejects(() => api.archiveCleanup({ dryRun: true, scope: { kind: 'all' } }), /历史档案清理预览回执/)
  next = { batchId: 'cleanup-1', removed: 1, retained: 3, backupPath: 'D:\\b.ndjson', retainedUntil: '2027-01-06T12:00:00.000Z' }
  await rejects(() => api.archiveCleanup({ confirm: true, previewToken: 'preview-token-1', expectedCount: 2, scope: { kind: 'all' } }), /历史档案清理回执/)
  next = { batchId: '', removed: 2, retained: 3, backupPath: 'D:\\b.ndjson', retainedUntil: '2027-01-06T12:00:00.000Z' }
  await rejects(() => api.archiveCleanup({ confirm: true, previewToken: 'preview-token-1', expectedCount: 2, scope: { kind: 'all' } }), /历史档案清理回执/)
  next = { restored: 1, restoredTaskIds: [], skipped: [], conflicts: [] }; await rejects(() => api.archiveRestore({ taskId: 'a' }), /恢复回执/)
  next = { restored: 0, restoredTaskIds: [], skipped: 'no' }; await rejects(() => api.archiveRestore({ taskId: 'a' }), /恢复回执/)
})

test('history separates archive cleanup from stale cleanup and walks preview → exact-count confirm → result → undo → trash restore', async () => {
  const calls = []
  const trashList = () => ({ version: 1, batches: [{ batchId: 'cleanup-1', deletedAt: '2026-12-30T12:00:00.000Z', retainedUntil: '2027-01-06T12:00:00.000Z', expired: false, scope: { kind: 'all' }, backupPath: 'D:\\backups\\cleanup-1.ndjson', items: [{ taskId: 'collab-arch-a', status: 'completed', requesterId: 'session-author', targetSessionId: 'session-reviewer', updatedAt: '2026-10-01T00:00:00.000Z' }] }], total: 1, expiredCount: 0, now: '2026-12-30T12:00:00.000Z' })
  const preview = { dryRun: true, scope: { kind: 'all' }, previewToken: 'preview-token-1', candidateCount: 2, candidateIds: ['collab-arch-a', 'collab-arch-b'], previewIds: ['arch-a', 'arch-b'], statusDistribution: { completed: 1, failed: 1 }, dateDistribution: { '2026-10-01': 2 }, retainedActiveCount: 3, protectedCount: 2, skipped: { pinned: 1, jingwei: 1 }, expectedCount: 2 }
  const api = {
    snapshot: async () => ({ tasks: [], sessions: [] }),
    settings: async () => ({ settings: ui.DEFAULTS }),
    styles: async () => '.ty-root{}',
    cleanupStaleFailures: async () => { throw new Error('must not call stale cleanup') },
    archiveCleanup: async payload => {
      calls.push(payload)
      if (payload.action === 'trash-list') return trashList()
      if (payload.action === 'purge-expired') return { purged: 0, purgedTaskIds: [], retained: 1 }
      if (payload.dryRun) return payload.scope.kind === 'statuses' ? { ...preview, candidateCount: 1, candidateIds: ['collab-arch-b'], previewIds: ['arch-b'], expectedCount: 1, statusDistribution: { failed: 1 } } : preview
      return { batchId: 'cleanup-1', removed: 2, retained: 3, backupPath: 'D:\\backups\\cleanup-1.ndjson', retainedUntil: '2027-01-06T12:00:00.000Z' }
    },
    archiveRestore: async payload => {
      calls.push(payload)
      return payload.batchId ? { restored: 2, restoredTaskIds: ['collab-arch-a', 'collab-arch-b'], skipped: [], conflicts: [] } : { restored: 1, restoredTaskIds: [payload.taskId], skipped: [], conflicts: [] }
    },
  }
  const props = { api, sessionId: 'session-author', navigate() {} }
  const base = ['session-author', { data: { tasks: [], sessions: [], settings: ui.DEFAULTS, capabilities: { createReview: true, taskActions: true } }, error: '', loading: false, partial: false }, 0, null, false, false, null, null, null, { filter: 'all', query: '', current: false }, 'history', null, false, null, false, false, false, false, false, false, false, false]
  let view = component(ui.CollaborationView, props, base)
  const staleButton = find(view, node => node.props?.['data-cleanup-stale'] === 'true')
  const entry = find(view, node => node.props?.['data-archive-cleanup'] === 'true')
  assert.ok(staleButton, 'stale cleanup entry stays')
  assert.ok(entry, 'archive cleanup entry exists separately')
  assert.notEqual(staleButton.props.onClick, entry.props.onClick)
  assert.equal(find(view, node => node.props?.['data-archive-cleanup-panel'] === 'true'), undefined)
  await entry.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  view = component(ui.CollaborationView, props, stateValues)
  assert.deepEqual(plain(calls), [{ action: 'trash-list' }])
  const panel = find(view, node => node.props?.['data-archive-cleanup-panel'] === 'true')
  assert.ok(panel)
  assert.match(text(panel), /固定协作/)
  assert.match(text(panel), /角色会话/)
  assert.match(text(panel), /经纬链接/)
  assert.ok(!find(panel, node => node.type === 'input' && /pinned|jingwei|role/i.test(String(node.props?.name || ''))), 'no opt-out for protections')
  assert.ok(find(panel, node => node.props?.['data-trash-restore'] === 'collab-arch-a'), 'trash item restore entry')
  assert.match(text(panel), /arch-a/)
  assert.equal(text(panel).includes('SECRET'), false)
  // preview with the default scope (all)
  await find(panel, node => node.props?.['data-archive-preview'] === 'true').props.onClick()
  view = component(ui.CollaborationView, props, stateValues)
  assert.deepEqual(plain(calls.at(-1)), { dryRun: true, scope: { kind: 'all' } })
  const previewBlock = find(view, node => node.props?.['data-archive-preview-result'] === 'true')
  assert.match(text(previewBlock), /将清理 2 条/)
  assert.match(text(previewBlock), /固定协作 1/)
  const dateDistribution = find(previewBlock, node => node.props?.['data-archive-date-distribution'] === 'true')
  assert.ok(dateDistribution, 'date distribution is rendered')
  assert.match(text(dateDistribution), /日期分布/)
  assert.match(text(dateDistribution), /2026-10-01 2 条/)
  const confirmButton = find(view, node => node.props?.['data-archive-confirm'] === 'true')
  assert.match(text(confirmButton), /确认清理 2 条/)
  await confirmButton.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  view = component(ui.CollaborationView, props, stateValues)
  assert.deepEqual(plain(calls.find(call => call.confirm === true)), { confirm: true, previewToken: 'preview-token-1', expectedCount: 2, scope: { kind: 'all' } })
  const result = find(view, node => node.props?.['data-archive-result'] === 'true')
  assert.match(text(result), /已清理 2 条、保留 3 条/)
  assert.match(text(result), /cleanup-1\.ndjson/)
  assert.match(text(result), /2027-01-06/)
  const undo = find(view, node => node.props?.['data-archive-undo'] === 'true')
  await undo.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  view = component(ui.CollaborationView, props, stateValues)
  assert.ok(calls.some(call => call.batchId === 'cleanup-1'))
  assert.match(stateValues[8].text, /已恢复 2 条/)
  const itemRestore = find(view, node => node.props?.['data-trash-restore'] === 'collab-arch-a')
  await itemRestore.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(calls.some(call => call.taskId === 'collab-arch-a'))
  // scope variants build server-validated payloads
  stateValues[21] = { ...stateValues[21], scope: 'older-than', days: '45', preview: null }
  view = component(ui.CollaborationView, props, stateValues)
  await find(view, node => node.props?.['data-archive-preview'] === 'true').props.onClick()
  assert.deepEqual(plain(calls.at(-1)), { dryRun: true, scope: { kind: 'older-than', days: 45 } })
  view = component(ui.CollaborationView, props, stateValues)
  stateValues[21] = { ...stateValues[21], scope: 'statuses', statuses: ['failed'], preview: null }
  view = component(ui.CollaborationView, props, stateValues)
  await find(view, node => node.props?.['data-archive-preview'] === 'true').props.onClick()
  assert.deepEqual(plain(calls.at(-1)), { dryRun: true, scope: { kind: 'statuses', statuses: ['failed'] } })
  view = component(ui.CollaborationView, props, stateValues)
  assert.match(text(find(view, node => node.props?.['data-archive-confirm'] === 'true')), /确认清理 1 条/)
  // purge-expired entry requires an explicit second confirmation before sending the exact expired count; no full-clear action exists
  stateValues[21] = { ...stateValues[21], trash: { ...trashList(), expiredCount: 1 }, trashBusy: false, purgeConfirm: false }
  view = component(ui.CollaborationView, props, stateValues)
  const purge = find(view, node => node.props?.['data-trash-purge'] === 'true')
  assert.ok(purge)
  const purgeCalls = () => calls.filter(call => call.action === 'purge-expired').length
  await purge.props.onClick()
  assert.equal(purgeCalls(), 0, 'first click on purge must not send a request')
  view = component(ui.CollaborationView, props, stateValues)
  assert.ok(find(view, node => node.props?.['data-trash-purge-confirm'] === 'true'), 'first click shows an explicit confirmation prompt')
  assert.match(text(view), /确认清空回收站中已过期的 1 条记录/)
  const purgeConfirmButton = find(view, node => node.props?.['data-trash-purge'] === 'true')
  assert.match(text(purgeConfirmButton), /确认清空已过期 1 条/)
  await purgeConfirmButton.props.onClick()
  assert.equal(purgeCalls(), 1)
  assert.deepEqual(plain(calls.find(call => call.action === 'purge-expired')), { action: 'purge-expired', confirm: true, expectedCount: 1 })
})

// ===== 1.8.3：增量快照合并、自适应轮询、50 条分页、工作流图 SVG 流程示意 =====
const withCursor = (page, extra = {}) => ({ ...page, generation: { store: 2, settings: 3 }, baseSeq: 0, latestSeq: 4, mutationRevision: 5, resetCursor: true, afterSeq: 4, ...extra })

test('1.8.3 loadSnapshot uses the opt-in incremental tuple and merges changed tasks and sessions by id', async () => {
  const previous = ui.normalizeSnapshot(withCursor({ tasks: [task, { ...task, id: 'task-two', updatedAt: '2026-12-13T15:00:00Z' }], sessions, settings: ui.DEFAULTS, capabilities: {}, nextOffset: null }), 'session-author')
  previous.cursor = ui.snapshotCursorOf(previous)
  assert.deepEqual(plain(previous.cursor), { generation: { store: 2, settings: 3 }, baseSeq: 0, afterSeq: 4, mutationRevision: 5 })
  const calls = []
  const delta = {
    tasks: [{ ...task, id: 'task-two', title: '增量标题', updatedAt: '2026-12-13T16:30:00Z' }],
    sessions: [{ id: 'session-reviewer', title: '新标题', status: 'running' }],
    settings: ui.DEFAULTS, stats: { total: 2 }, capabilities: {},
    generation: { store: 2, settings: 3 }, baseSeq: 0, latestSeq: 4, mutationRevision: 6, resetCursor: false, afterSeq: 4, nextOffset: null,
  }
  const api = { snapshot: async (...args) => { calls.push(args); return delta } }
  const result = await ui.loadSnapshot(api, 'session-author', undefined, { previous })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'session-author')
  assert.equal(calls[0][1], undefined)
  assert.deepEqual(plain(calls[0][2]), { afterSeq: 4, generation: { store: 2, settings: 3 }, baseSeq: 0, mutationRevision: 5 })
  assert.deepEqual(plain(result.tasks.map(row => row.id)).sort(), ['task-one', 'task-two'])
  assert.equal(result.tasks.find(row => row.id === 'task-two').title, '增量标题')
  assert.equal(result.sessions.find(row => row.id === 'session-reviewer').title, '新标题')
  assert.equal(result.sessions.find(row => row.id === 'session-reviewer').status, 'running')
  assert.deepEqual(plain(result.cursor), { generation: { store: 2, settings: 3 }, baseSeq: 0, afterSeq: 4, mutationRevision: 6 })
  assert.equal(result.stats.total, 2)
  // 无游标元数据的旧服务端/夹具响应不会被当成增量基线。
  assert.equal(ui.snapshotCursorOf({ tasks: [], resetCursor: true }), null)
  assert.equal(ui.snapshotCursorOf({ tasks: [], generation: { store: 1 }, resetCursor: true }), null)
})

test('1.8.3 resetCursor full rebuilds the baseline and drops tasks missing from the server list', async () => {
  const previous = ui.normalizeSnapshot(withCursor({ tasks: [task, { ...task, id: 'task-two' }], sessions, settings: ui.DEFAULTS, capabilities: {}, nextOffset: null }), 'session-author')
  previous.cursor = ui.snapshotCursorOf(previous)
  const resetPage = withCursor({ tasks: [task], sessions, settings: ui.DEFAULTS, capabilities: {}, nextOffset: 1, truncated: true }, { generation: { store: 3, settings: 3 }, baseSeq: 4, latestSeq: 6, mutationRevision: 7, afterSeq: 6 })
  const lastPage = { tasks: [], sessions: [], settings: ui.DEFAULTS, capabilities: {}, nextOffset: null, truncated: false }
  const calls = []
  const api = { snapshot: async (sessionId, offset, options) => { calls.push([offset ?? 0, options]); return offset ? lastPage : resetPage } }
  const result = await ui.loadSnapshot(api, 'session-author', undefined, { previous })
  assert.deepEqual(calls.map(call => call[0]), [0, 1])
  assert.equal(calls[0][1].afterSeq, 4)
  assert.equal(calls[1][1], undefined, 'follow-up full pages never carry incremental opt-in fields')
  assert.deepEqual(plain(result.tasks.map(row => row.id)), ['task-one'])
  assert.deepEqual(plain(result.cursor), { generation: { store: 3, settings: 3 }, baseSeq: 4, afterSeq: 6, mutationRevision: 7 })
})

test('1.8.3 adaptive poll interval clamps active polling to 2-5s and idles at 30s', () => {
  assert.equal(ui.effectivePollInterval({ pollIntervalMs: 5000 }, true), 5000)
  assert.equal(ui.effectivePollInterval({ pollIntervalMs: 2000 }, true), 2000)
  assert.equal(ui.effectivePollInterval({ pollIntervalMs: 60000 }, true), 5000)
  assert.equal(ui.effectivePollInterval({}, true), 3000)
  assert.equal(ui.effectivePollInterval({ pollIntervalMs: 5000 }, false), 30000)
  assert.equal(ui.effectivePollInterval({ pollIntervalMs: 60000 }, false), 60000)
  assert.equal(ui.effectivePollInterval({}, false), 30000)
  const active = { status: 'dispatched' }
  const idle = { status: 'completed', notificationStatus: 'consumed' }
  assert.equal(ui.snapshotIsActive({ tasks: [idle, active] }), true)
  assert.equal(ui.snapshotIsActive({ tasks: [idle] }), false)
  assert.equal(ui.snapshotIsActive({ tasks: [{ status: 'completed', notificationStatus: 'pending' }] }), true)
  assert.equal(ui.snapshotIsActive(null), false)
})

test('1.8.3 TaskRail windows rows into 50-item pages with prev/next controls and stable row keys', () => {
  const many = Array.from({ length: 120 }, (_, index) => ({
    ...task, id: `rail-${index}`, title: `分页样本 ${index + 1}`, status: 'reviewing',
    updatedAt: `2026-12-13T16:${String(59 - Math.floor(index / 60)).padStart(2, '0')}:${String(59 - (index % 60)).padStart(2, '0')}Z`,
  }))
  const props = { tasks: many, allTasks: many, sessions, sessionId: 'session-author', selected: 'rail-0', onSelect() {}, filters: { current: false, query: '', filter: 'all' }, onFilter() {}, viewMode: 'tasks', area: 'current', pinned: [] }
  const first = component(ui.TaskRail, props, [0])
  const nav = find(first, node => node.props?.className === 'ty-task-list')
  assert.equal(nav.props.children.length, 50)
  assert.equal(text(find(first, node => node.props?.['data-list-count'] === true)), '120')
  assert.equal(text(find(first, node => node.props?.['data-rail-page-info'] === true)), '第 1 / 3 页')
  assert.deepEqual(nav.props.children.map(row => row.props.key).slice(0, 2), ['rail-0', 'rail-1'])
  assert.equal(nav.props.children[49].props.key, 'rail-49')
  assert.equal(nav.props.children[0].props['aria-current'], 'true')
  assert.equal(find(first, node => node.props?.['data-rail-page-prev'] === true).props.disabled, true)
  const second = component(ui.TaskRail, props, [1])
  const nav2 = find(second, node => node.props?.className === 'ty-task-list')
  assert.equal(nav2.props.children.length, 50)
  assert.equal(nav2.props.children[0].props.key, 'rail-50')
  assert.equal(nav2.props.children[49].props.key, 'rail-99')
  assert.equal(text(find(second, node => node.props?.['data-rail-page-info'] === true)), '第 2 / 3 页')
  assert.equal(find(second, node => node.props?.['aria-current'] === 'true'), undefined, 'selection stays in the parent while the window moves')
  const third = component(ui.TaskRail, props, [2])
  const nav3 = find(third, node => node.props?.className === 'ty-task-list')
  assert.equal(nav3.props.children.length, 20)
  assert.equal(nav3.props.children[0].props.key, 'rail-100')
  assert.equal(find(third, node => node.props?.['data-rail-page-next'] === true).props.disabled, true)
  assert.equal(find(third, node => node.props?.['data-rail-page-prev'] === true).props.disabled, false)
})

test('1.8.3 buildWorkflowGraph lays out one lane per relationship with chronological arrows and latest-event chips', () => {
  const older = { ...task, id: 'flow-old', status: 'completed', updatedAt: '2026-12-13T15:00:00Z', events: [{ type: 'thinking', title: '隐藏' }, { type: 'review', title: '较早记录', at: '2026-12-13T14:59:00Z' }] }
  const newer = { ...task, id: 'flow-new', status: 'dispatched', phase: 'check', updatedAt: '2026-12-13T16:00:00Z', events: [{ type: 'check', title: '最新检查', at: '2026-12-13T15:59:00Z' }] }
  const other = { ...task, id: 'flow-other', requesterId: 'session-other', targetSessionId: 'session-third', status: 'queued', updatedAt: '2026-12-13T16:10:00Z' }
  const graph = ui.buildWorkflowGraph({ tasks: [newer, older, other], sessions, focusTaskId: 'flow-new' })
  assert.equal(graph.layout.lanes.length, 2)
  assert.ok(graph.layout.columns <= 4)
  const placed = graph.layout.nodes
  assert.equal(placed.length, graph.nodes.length)
  const oldNode = placed.find(node => node.id === 'flow-old')
  const newNode = placed.find(node => node.id === 'flow-new')
  assert.equal(oldNode.y, newNode.y, 'same relationship stays in one lane')
  assert.ok(oldNode.x < newNode.x, 'earlier task flows to the newer task')
  assert.ok(graph.edges.some(edge => edge.from === 'flow-old' && edge.to === 'flow-new'), 'arrows follow chronological direction')
  assert.equal(graph.nodes.find(node => node.id === 'flow-old').latestEvent.title, '较早记录')
  assert.equal(graph.nodes.find(node => node.id === 'flow-new').latestEvent.title, '最新检查')
  assert.equal(graph.nodes.find(node => node.id === 'flow-new').phase, '检查中')
  assert.ok(placed.every(node => node.lane === node.groupKey))
  const crowded = Array.from({ length: 6 }, (_, index) => ({ ...task, id: `crowd-${index}`, status: 'completed', updatedAt: `2026-12-13T16:0${index}:00Z` }))
  const crowdedGraph = ui.buildWorkflowGraph({ tasks: crowded, sessions })
  assert.ok(crowdedGraph.layout.columns <= 4)
  assert.equal(crowdedGraph.layout.nodes.length, 6)
  assert.ok(crowdedGraph.layout.nodes.every(node => node.x >= crowdedGraph.layout.labelWidth))
})

test('1.8.3 WorkflowGraph renders SVG edges with arrow markers, lane labels and focus styling', () => {
  const graph = ui.buildWorkflowGraph({
    tasks: [
      { ...task, id: 'flow-old', status: 'completed', updatedAt: '2026-12-13T15:00:00Z' },
      { ...task, id: 'flow-new', status: 'dispatched', updatedAt: '2026-12-13T16:00:00Z', events: [{ type: 'review', title: '最近记录' }] },
    ],
    sessions, focusTaskId: 'flow-new',
  })
  const rendered = component(ui.WorkflowGraph, { graph, taskId: 'flow-new', onSelect() {} })
  const svg = find(rendered, node => node.type === 'svg')
  assert.ok(svg, 'svg edge layer exists')
  assert.equal(svg.props.className, 'ty-workflow-edges')
  const marker = find(rendered, node => node.type === 'marker')
  assert.ok(marker && marker.props.id.startsWith('ty-wf-arrow-'))
  const paths = []
  const collect = node => { if (!node || typeof node !== 'object') return; if (node.type === 'path' && node.props?.className === 'ty-workflow-edge') paths.push(node); for (const child of node.props?.children || []) collect(child) }
  collect(svg)
  assert.equal(paths.length, 1)
  assert.equal(paths[0].props['data-from'], 'flow-old')
  assert.equal(paths[0].props['data-to'], 'flow-new')
  assert.match(paths[0].props.d, /^M [\d.]+ [\d.]+ C /)
  assert.equal(paths[0].props.markerEnd, `url(#${marker.props.id})`)
  const buttons = []
  const collectButtons = node => { if (!node || typeof node !== 'object') return; if (node.type === 'button' && node.props?.['data-workflow-task-id']) buttons.push(node); for (const child of node.props?.children || []) collectButtons(child) }
  collectButtons(rendered)
  assert.equal(buttons.length, 2)
  assert.ok(buttons.every(button => button.props.type === 'button'))
  assert.equal(buttons.find(button => button.props['data-workflow-task-id'] === 'flow-new').props['aria-pressed'], true)
  assert.match(text(rendered), /最近记录/)
  assert.ok(find(rendered, node => node.props?.className === 'ty-workflow-lane-label'))
})

test('1.8.3 slimmed completed tasks keep completion-day evidence and report search coverage', () => {
  const completedAt = new Date().toISOString()
  const completed = {
    ...task, id: 'slim', status: 'completed', notificationStatus: 'consumed', completedAt,
    result: { summary: '报告正文', openIssues: ['遗留问题'], changedFiles: ['a.js'], checks: [{ name: 'c', status: 'passed', command: 'npm test', output: 'ok' }] },
    events: [{ type: 'result', at: completedAt, title: '结果回传', text: '完成' }],
  }
  assert.equal(ui.statisticsOf([completed], new Date()).completedToday, 1)
  const legacy = {
    ...task, id: 'legacy', status: 'completed', notificationStatus: 'consumed',
    events: Array.from({ length: 50 }, (_, index) => ({ type: 'check', title: `check-${index}`, text: '公开' })).concat([{ type: 'result', at: completedAt, title: '结果回传', text: '完成' }]),
  }
  assert.equal(ui.statisticsOf([legacy], new Date()).completedToday, 1, 'the last trustworthy result event time still proves completion')
  for (const needle of ['遗留问题', 'a.js', 'npm test', 'ok', '报告正文']) {
    assert.equal(ui.filterTasks([completed], sessions, 'session-author', { current: false, query: needle, filter: 'all' }).length, 1, needle)
  }
  assert.equal(ui.filterTasks([legacy], sessions, 'session-author', { current: false, query: 'check-49', filter: 'all' }).length, 1)
})

test('1.12.0 createApi snapshot opts into cursor metadata and falls back to legacy shape when the server rejects cursor', async () => {
  const calls = []
  const api = ui.createApi(async (...args) => { calls.push(args); return { ok: true, value: { tasks: [] } } })
  await api.snapshot('session-author')
  await api.snapshot('session-author', undefined, { afterSeq: 3, generation: { store: 2, settings: 1 }, baseSeq: 0, mutationRevision: 4 })
  assert.deepEqual(plain(calls[0][2]), { sessionId: 'session-author', cursor: true })
  assert.deepEqual(plain(calls[1][2]), { sessionId: 'session-author', afterSeq: 3, generation: { store: 2, settings: 1 }, baseSeq: 0, mutationRevision: 4, cursor: true })

  // 旧服务端严格拒绝未知字段 cursor → 自动改发旧形状并记住 legacy，后续不再带 cursor。
  const legacyCalls = []
  const legacy = ui.createApi(async (...args) => {
    legacyCalls.push(args)
    if (args[2]?.cursor !== undefined) return { ok: false, error: { code: 'invalid-input', message: '请求字段不符合要求。' } }
    return { ok: true, value: { tasks: [], sessions: [] } }
  })
  assert.deepEqual(plain(await legacy.snapshot('session-author')), { tasks: [], sessions: [] })
  assert.deepEqual(legacyCalls.map(call => plain(call[2])), [{ sessionId: 'session-author', cursor: true }, { sessionId: 'session-author' }])
  await legacy.snapshot('session-author')
  assert.deepEqual(plain(legacyCalls[2][2]), { sessionId: 'session-author' })
  assert.equal(legacyCalls.length, 3)

  // 非 cursor 的 invalid-input 也回退一次；回退仍失败则把错误抛出，不吞掉。
  const failing = ui.createApi(async () => ({ ok: false, error: { code: 'invalid-input', message: 'sessionId 格式不正确。' } }))
  await assert.rejects(() => failing.snapshot('session-author'), /sessionId 格式不正确/)
})

test('1.8.3 createApi exposes task/events/replay with receipt validation', async () => {
  const calls = []
  const receipt = { version: 1, events: [{ id: 'e1', type: 'review', text: '公开' }], after: 0, taskId: 'task-one', nextCursor: 1, latestSeq: 1, hasMore: false, generation: { store: 1, settings: 0 } }
  const api = ui.createApi(async (...args) => { calls.push(args); return { ok: true, value: receipt } })
  assert.deepEqual(plain(await api.replayTaskEvents({ taskId: 'task-one', after: 0, limit: 50 })), receipt)
  assert.deepEqual(plain(calls[0]), ['/api', 'session-collab/task/public-events', { taskId: 'task-one', after: 0, limit: 50 }])
  const broken = ui.createApi(async () => ({ ok: true, value: { ...receipt, events: 'nope' } }))
  await assert.rejects(() => broken.replayTaskEvents({ taskId: 'task-one' }), /回放回执不完整/)
  const mismatched = ui.createApi(async () => ({ ok: true, value: { ...receipt, taskId: 'other' } }))
  await assert.rejects(() => mismatched.replayTaskEvents({ taskId: 'task-one' }), /回放回执不完整/)
  const failed = ui.createApi(async () => ({ ok: false, error: { code: 'not-found', message: '未找到对应协作任务。' } }))
  await assert.rejects(() => failed.replayTaskEvents({ taskId: 'task-one' }), /未找到对应协作任务/)
})

test('1.8.3 TaskDetail loads older public events on demand for trimmed completed tasks', async () => {
  const recent = Array.from({ length: 50 }, (_, index) => ({ id: `recent-${index}`, type: 'review', at: '2026-12-30T10:00:00Z', title: `近期记录 ${index}`, text: '近期内容' }))
  const trimmed = { ...task, status: 'completed', events: recent }
  const calls = []
  const api = { replayTaskEvents: async payload => { calls.push(plain(payload)); return { events: [{ id: 'old-1', type: 'review', at: '2026-12-30T09:00:00Z', title: '更早记录', text: '早先证据' }, { id: 'old-r', type: 'reasoning', at: '2026-12-30T09:01:00Z', title: '隐藏推理', text: '不应显示' }], nextCursor: 2, latestSeq: 52, hasMore: false, generation: {} } } }
  const states = []
  let detail = component(ui.TaskDetail, { task: trimmed, sessions: [], api, onBack() {} }, states)
  const button = find(detail, node => node.props?.['data-load-older-events'])
  assert.ok(button, 'trimmed task shows load older events button')
  assert.equal(text(detail).includes('更早记录'), false)
  await button.props.onClick()
  assert.deepEqual(calls[0], { taskId: trimmed.id, after: 0, limit: 100 })
  detail = component(ui.TaskDetail, { task: trimmed, sessions: [], api, onBack() {} }, states)
  assert.ok(text(detail).includes('更早记录'))
  assert.equal(text(detail).includes('隐藏推理'), false)
  assert.equal(find(detail, node => node.props?.['data-load-older-events']).props.disabled, true)
})

function countNodes(node, predicate) {
  if (!node || typeof node !== 'object') return 0
  let total = predicate(node) ? 1 : 0
  for (const child of node.props?.children || []) total += countNodes(child, predicate)
  return total
}

test('1.8.4 acknowledged failed/delivery-unknown tasks leave attention and move to history consistently with server taskStats', () => {
  const recent = new Date('2026-12-14T01:00:00+08:00').getTime()
  const ack = { acknowledgedAt: '2026-12-14T00:40:00+08:00', acknowledgedBy: task.requesterId }
  const failed = { ...task, status: 'failed', notificationStatus: 'failed', updatedAt: '2026-12-14T00:30:00+08:00' }
  const unknown = { ...task, id: 'task-two', status: 'delivery-unknown', updatedAt: '2026-12-14T00:30:00+08:00' }
  assert.equal(ui.needsAttention(failed, recent), true)
  assert.equal(ui.inHistory(failed, ui.DEFAULTS, recent), false)
  assert.equal(ui.needsAttention(unknown, recent), true)
  assert.equal(ui.inHistory(unknown, ui.DEFAULTS, recent), false)
  for (const base of [failed, unknown]) {
    const acknowledged = { ...base, ...ack }
    assert.equal(ui.needsAttention(acknowledged, recent), false)
    assert.equal(ui.inHistory(acknowledged, ui.DEFAULTS, recent), true)
    assert.deepEqual(plain(classifyTask(acknowledged, ui.DEFAULTS)), { isHistory: true, needsAttention: false })
    assert.equal(ui.inHistory(acknowledged, { ...ui.DEFAULTS, moveCancelledToHistory: false, moveCompletedToHistory: false }, recent), true)
    assert.equal(ui.needsAttention(acknowledged, recent + 72 * 3600 * 1000), false)
  }
  assert.deepEqual(plain(classifyTask(failed, ui.DEFAULTS)), { isHistory: false, needsAttention: true })
  assert.deepEqual(plain(classifyTask(unknown, ui.DEFAULTS)), { isHistory: false, needsAttention: true })
  // 普通任务与其它状态不受 acknowledgedAt 字段影响：与去掉该字段的同状态任务结果一致。
  for (const status of ['queued', 'dispatched', 'completed', 'cancelled', 'reviewing', 'stopped', 'future-state']) {
    const plainTask = { ...task, status, notificationStatus: 'none', updatedAt: '2026-12-14T00:30:00+08:00' }
    const stray = { ...plainTask, ...ack }
    assert.equal(ui.needsAttention(stray, recent), ui.needsAttention(plainTask, recent), status)
    assert.equal(ui.inHistory(stray, ui.DEFAULTS, recent), ui.inHistory(plainTask, ui.DEFAULTS, recent), status)
    assert.deepEqual(plain(classifyTask(stray, ui.DEFAULTS)), plain(classifyTask(plainTask, ui.DEFAULTS)), status)
  }
  for (const status of ['queued', 'dispatched', 'reviewing', 'completed', 'cancelled', 'future-state']) {
    const plainTask = { ...task, status, notificationStatus: 'none', updatedAt: '2026-12-14T00:30:00+08:00' }
    assert.deepEqual(plain(classifyTask({ ...plainTask, ...ack }, ui.DEFAULTS)), plain(classifyTask(plainTask, ui.DEFAULTS)), status)
  }
  assert.equal(ui.inHistory({ ...task, status: 'completed', ...ack }, ui.DEFAULTS, recent), true)
  assert.equal(ui.inHistory({ ...task, status: 'completed', ...ack }, { ...ui.DEFAULTS, moveCompletedToHistory: false }, recent), false)

  const tasks = [failed, unknown, { ...task, id: 'task-three', status: 'completed', notificationStatus: 'none' }, { ...task, id: 'task-four', status: 'queued' }]
  const before = taskStats(tasks, ui.DEFAULTS)
  assert.equal(before.needsAttention, 2)
  assert.equal(before.history, 1)
  assert.equal(before.current, 3)
  assert.equal(ui.statisticsOf(tasks, new Date(recent)).attention, 2)
  assert.equal(ui.snapshotIsActive({ tasks }), true)
  const archived = tasks.map(row => ['failed', 'delivery-unknown'].includes(row.status) ? { ...row, ...ack } : row)
  const after = taskStats(archived, ui.DEFAULTS)
  assert.equal(after.needsAttention, 0)
  assert.equal(after.history, 3)
  assert.equal(after.current, 1)
  assert.equal(after.failed, 1)
  assert.equal(ui.statisticsOf(archived, new Date(recent)).attention, 0)
  assert.equal(archived.filter(row => ui.inHistory(row, ui.DEFAULTS, recent)).length, after.history)
  assert.equal(archived.filter(row => !ui.inHistory(row, ui.DEFAULTS, recent)).length, after.current)
  assert.equal(ui.snapshotIsActive({ tasks: archived.filter(row => ['failed', 'delivery-unknown'].includes(row.status)) }), false)
  assert.equal(ui.snapshotIsActive({ tasks: [{ ...failed }] }), true)
})

test('1.8.4 inspector offers exactly one acknowledge button only for the requester on unacknowledged failed/delivery-unknown tasks', () => {
  const clicks = []
  const failed = { ...task, status: 'failed' }
  const owner = component(ui.Inspector, { task: failed, sessions, sessionId: task.requesterId, canAct: true, onAction: kind => clicks.push(kind) })
  const buttons = []
  const collect = node => {
    if (!node || typeof node !== 'object') return
    if (node.props?.['data-acknowledge']) buttons.push(node)
    for (const child of node.props?.children || []) collect(child)
  }
  collect(owner)
  assert.equal(buttons.length, 1)
  assert.match(buttons[0].props['aria-label'], /移入历史档案/)
  assert.match(buttons[0].props['aria-label'], /不删除任务与事件/)
  assert.match(buttons[0].props.title, /移入历史档案/)
  assert.match(buttons[0].props.title, /不删除任务与事件/)
  assert.match(text(owner), /标记已处理/)
  assert.match(text(owner), /核实后重新交接/)
  buttons[0].props.onClick()
  assert.deepEqual(clicks, ['acknowledge'])
  // TaskDetail 不重复渲染归档按钮。
  assert.equal(countNodes(component(ui.TaskDetail, { task: failed, sessions, onBack() {} }), node => Boolean(node.props?.['data-acknowledge'])), 0)

  const unknown = component(ui.Inspector, { task: { ...task, status: 'delivery-unknown' }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} })
  assert.equal(countNodes(unknown, node => Boolean(node.props?.['data-acknowledge'])), 1)
  for (const props of [
    { task: failed, sessionId: task.targetSessionId, canAct: true },
    { task: failed, sessionId: task.requesterId, canAct: false },
    { task: { ...failed, acknowledgedAt: '2026-12-14T00:40:00+08:00', acknowledgedBy: task.requesterId }, sessionId: task.requesterId, canAct: true },
    { task: { ...task, status: 'queued' }, sessionId: task.requesterId, canAct: true },
    { task: { ...task, status: 'dispatched' }, sessionId: task.requesterId, canAct: true },
    { task: { ...task, status: 'completed' }, sessionId: task.requesterId, canAct: true },
    { task: { ...task, status: 'cancelled' }, sessionId: task.requesterId, canAct: true },
  ]) {
    const output = component(ui.Inspector, { ...props, sessions, onAction() {} })
    assert.equal(countNodes(output, node => Boolean(node.props?.['data-acknowledge'])), 0, JSON.stringify(props.task.status) + ':' + props.sessionId + ':' + props.canAct)
    assert.ok(!text(output).includes('标记已处理'), 'button label absent when not actionable')
  }
  const archived = text(component(ui.Inspector, { task: { ...failed, acknowledgedAt: '2026-12-14T00:40:00+08:00', acknowledgedBy: task.requesterId }, sessions, sessionId: task.requesterId, canAct: true, onAction() {} }))
  assert.match(archived, /已标记为已处理/)
  assert.match(archived, /移入历史档案/)
})

test('1.8.4 acknowledge dialog submits expectedUpdatedAt without a confirmation checkbox and surfaces failures as role=alert', async () => {
  const failed = { ...task, status: 'failed', updatedAt: '2026-12-13T16:05:00Z' }
  const receipt = { taskId: failed.id, status: 'failed', requesterId: failed.requesterId, acknowledgedAt: '2026-12-13T16:06:00Z', acknowledgedBy: failed.requesterId, alreadyAcknowledged: false }
  const calls = []
  let done = null
  const api = { taskAction: async value => { calls.push(value); return receipt } }
  let dialog = component(ui.ActionDialog, { api, sessionId: failed.requesterId, task: failed, action: 'acknowledge', onClose() {}, onDone(value) { done = value } }, [false, false, ''])
  const output = text(dialog)
  assert.match(output, /标记已处理/)
  assert.match(output, /移入历史档案，不删除任务与事件/)
  assert.match(output, /不会触发通知或自动续跑/)
  assert.equal(find(dialog, node => node.props?.type === 'checkbox'), undefined)
  await find(dialog, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(plain(calls), [{ taskId: failed.id, sourceSessionId: failed.requesterId, action: 'acknowledge', expectedUpdatedAt: failed.updatedAt }])
  assert.deepEqual(plain(done), receipt)

  const failing = { taskAction: async () => { throw new Error('归档回执不完整，请刷新核对。') } }
  let finished = false
  const states = [false, false, '']
  let dialogFail = component(ui.ActionDialog, { api: failing, sessionId: failed.requesterId, task: failed, action: 'acknowledge', onClose() {}, onDone() { finished = true } }, states)
  await find(dialogFail, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  dialogFail = component(ui.ActionDialog, { api: failing, sessionId: failed.requesterId, task: failed, action: 'acknowledge', onClose() {}, onDone() { finished = true } }, states)
  const alert = find(dialogFail, node => node.props?.role === 'alert')
  assert.ok(alert)
  assert.match(text(alert), /归档回执不完整/)
  assert.equal(finished, false)
})

test('1.8.4 acknowledge receipts require task id, failed status, ISO time and matching requester while other task actions stay compatible', async () => {
  const payload = { taskId: task.id, sourceSessionId: task.requesterId, action: 'acknowledge', expectedUpdatedAt: task.updatedAt }
  const good = { taskId: task.id, status: 'failed', acknowledgedAt: '2026-12-13T16:06:00.000Z', acknowledgedBy: task.requesterId, alreadyAcknowledged: false }
  const api = ui.createApi(async () => ({ ok: true, value: good }))
  assert.deepEqual(plain(await api.taskAction(payload)), good)
  for (const value of [
    undefined, {},
    { ...good, taskId: 'other-task' },
    { ...good, status: 'completed' },
    { ...good, status: 'cancelled' },
    { ...good, status: 'queued' },
    { ...good, acknowledgedAt: '' },
    { ...good, acknowledgedAt: 'not-a-date' },
    { ...good, acknowledgedAt: undefined },
    { ...good, acknowledgedBy: 'session-someone-else' },
    { ...good, acknowledgedBy: undefined },
  ]) {
    const bad = ui.createApi(async () => ({ ok: true, value }))
    await assert.rejects(bad.taskAction(payload), /归档回执不完整/, JSON.stringify(value))
  }
  const unknown = ui.createApi(async () => ({ ok: true, value: { ...good, status: 'delivery-unknown' } }))
  assert.equal((await unknown.taskAction(payload)).status, 'delivery-unknown')
  const cancel = ui.createApi(async () => ({ ok: true, value: { taskId: task.id, status: 'cancelled' } }))
  assert.deepEqual(plain(await cancel.taskAction({ taskId: task.id, sourceSessionId: task.requesterId, action: 'cancel' })), { taskId: task.id, status: 'cancelled' })
})
