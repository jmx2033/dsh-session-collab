window.__ModuleLoader__.load({
  id: '@local/dsh-session-collab',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React
    const PRESET = 'dsh-stack'
    const THEME_KEY = 'session-collab-theme'
    const THEMES = [{ id: 'night', label: '墨蓝书房' }, { id: 'paper', label: '宣纸青墨' }, { id: 'mist', label: '烟青磨砂' }]
    const ARCHIVE_HIDE_KEY = 'session-collab-hide-archived-collab'
    const COLLAB_ARCHIVE_TITLE = /^(?:同砚·|审查\s*[:：])/
    function isCollabArchivedTitle(title) { return COLLAB_ARCHIVE_TITLE.test(String(title || '').trim()) }
    function readArchiveCollabHidden() {
      try { return window.localStorage.getItem(ARCHIVE_HIDE_KEY) !== '0' } catch { return true }
    }
    function syncArchiveCollabVisibility(hidden) {
      try { window.localStorage.setItem(ARCHIVE_HIDE_KEY, hidden ? '1' : '0') } catch {}
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        try { window.dispatchEvent(new window.CustomEvent('session-collab:archive-filter')) } catch {}
      }
    }
    function applyArchiveCollabFilter(root = typeof document !== 'undefined' ? document : undefined, hidden = readArchiveCollabHidden()) {
      if (!root || typeof root.querySelectorAll !== 'function') return
      const rows = root.querySelectorAll('.dsham_settings .dsham_settingsRow')
      for (const row of rows) {
        const link = row.querySelector('.dsham_settingsTitleLink')
        const title = link ? (link.getAttribute('title') || link.textContent || '') : ''
        if (hidden && link && isCollabArchivedTitle(title)) row.setAttribute('data-session-collab-hidden', 'true')
        else row.removeAttribute('data-session-collab-hidden')
      }
      const groups = root.querySelectorAll('.dsham_settings .dsham_settingsGroup')
      for (const group of groups) {
        const titled = [...group.querySelectorAll('.dsham_settingsRow')].filter(row => row.querySelector('.dsham_settingsTitleLink'))
        if (hidden && titled.length > 0 && titled.every(row => row.getAttribute('data-session-collab-hidden') === 'true')) group.setAttribute('data-session-collab-group-hidden', 'true')
        else group.removeAttribute('data-session-collab-group-hidden')
      }
    }
    function validTheme(value) { return THEMES.some(theme => theme.id === value) ? value : 'night' }
    function readTheme() {
      try { return validTheme(window.localStorage.getItem(THEME_KEY)) } catch { return 'night' }
    }
    function useTheme() {
      const [theme, setTheme] = useState(readTheme)
      useEffect(() => {
        const update = event => setTheme(validTheme(event.detail))
        const restore = event => { if (event.key === THEME_KEY || event.key === null) setTheme(readTheme()) }
        window.addEventListener(THEME_KEY, update)
        window.addEventListener('storage', restore)
        return () => { window.removeEventListener(THEME_KEY, update); window.removeEventListener('storage', restore) }
      }, [])
      function cycle() {
        const next = THEMES[(THEMES.findIndex(item => item.id === theme) + 1) % THEMES.length].id
        try { window.localStorage.setItem(THEME_KEY, next) } catch {}
        setTheme(next)
        window.dispatchEvent(new window.CustomEvent(THEME_KEY, { detail: next }))
      }
      return [theme, cycle]
    }
    const SETTINGS_GROUPS = [
      { id: "session-runtime", title: "会话与角色", hint: "会话默认运行时、角色覆盖与旧权限只读兼容", defaultOpen: true },
      { id: "collaboration-policy", title: "协作策略", hint: "热情度、自动协作上限与工作区覆盖", defaultOpen: true },
      { id: "review-model", title: "审查与模型", hint: "审查预设、模型、路由池、参考根与工作区", defaultOpen: false },
      { id: "history-runtime", title: "历史与运行", hint: "刷新、归档与历史展示", defaultOpen: false },
    ]
    const DEFAULTS = Object.freeze({ reviewProvider: '', reviewModel: '', routePool: [], readOnlyReferenceRoots: [], defaultWorkspace: 'D:\\code_review', smartWorkspace: true, maxConcurrent: 0, archiveConcurrency: 1, pollIntervalMs: 5000, reviewPreset: PRESET, sessionDefaults: { permissionPreset: "danger-full-access", subagents: true }, roleOverrides: {}, reviewFullAccess: true, reviewSubagents: true, spawnPermissionPreset: 'danger-full-access', roleDefaultAccessModes: {}, roleModelRoutes: {}, defaultView: 'relationships', showStats: true, moveCompletedToHistory: true, moveCancelledToHistory: true, autoArchiveEnabled: true, hideArchivedCollabSessions: true, collabProactivity: 'normal', maxAutoCollabPerTask: 0, workspacePolicies: {}, temporaryArchiveMinutes: 30, reusedArchiveHours: 24, pinnedCollaborations: [], historyRetentionDays: 0, modules: { peerChat: true, archiveCleanup: true, roleManager: true } })
    const WRITABLE_SETTING_KEYS = Object.freeze(new Set(['reviewProvider', 'reviewModel', 'routePool', 'reviewPreset', 'sessionDefaults', 'roleOverrides', 'roleDefaultAccessModes', 'roleModelRoutes', 'readOnlyReferenceRoots', 'defaultWorkspace', 'smartWorkspace', 'pollIntervalMs', 'defaultView', 'showStats', 'moveCompletedToHistory', 'moveCancelledToHistory', 'autoArchiveEnabled', 'hideArchivedCollabSessions', 'collabProactivity', 'maxAutoCollabPerTask', 'workspacePolicies', 'archiveConcurrency', 'temporaryArchiveMinutes', 'reusedArchiveHours', 'historyRetentionDays', 'schedulingPolicy', 'modules']))
    const STATES = {
      queued: ['排队中', 'muted'], dispatching: ['正在交接', 'active'], dispatched: ['已交接', 'active'],
      reviewing: ['正在审查', 'active'], modifying: ['正在修改', 'active'],
      'stop-requested': ['请求停止中', 'active'],
      'delivery-unknown': ['交接待核实', 'error'], completed: ['已完成', 'muted'],
      cancelled: ['已取消', 'muted'], stopped: ['已停止', 'muted'], failed: ['遇到问题', 'error'],
    }
    const ACTIVE = new Set(['queued', 'dispatching', 'dispatched', 'reviewing', 'modifying', 'stop-requested', 'delivery-unknown'])
    const STALE_UNRESOLVED_MS = 24 * 60 * 60 * 1000
    const ARCHIVE_STATUSES = ['completed', 'cancelled', 'stopped', 'failed', 'delivery-unknown']
    const archiveShortId = value => String(value || '').replace(/^collab-/, '').slice(0, 8)
    const ARCHIVE_SKIP_LABELS = { active: '进行中/排队', pinned: '固定协作', jingwei: '经纬链接', 'role-session': '角色会话', 'delivery-unknown': '交接待核实（另走旧异常清理）', 'too-recent': '未超过所选天数', 'status-not-selected': '不在所选状态', 'stop-pending': '已请求停止未终结', 'invalid-time': '时间无效' }
    const archiveSkipLabel = reason => ARCHIVE_SKIP_LABELS[reason] || (String(reason).startsWith('notification:') ? '通知未消费(' + String(reason).slice('notification:'.length) + ')' : String(reason))
    const PATHS = {
      book: 'M4 5.5c4-1 7-.3 12 2.5 5-2.8 8-3.5 12-2.5v19c-4-1-7-.3-12 2.5-5-2.8-8-3.5-12-2.5z M16 8v19 M8 11l4 1.2 M20 12.2l4-1.2 M8 16l4 1.2 M20 17.2l4-1.2',
      refresh: 'M26 12a10 10 0 1 0 0 8 M26 5v7h-7',
      plus: 'M16 6v20 M6 16h20', arrow: 'M6 16h20 M19 9l7 7-7 7',
      pin: 'M11 5h10l-2 8 5 5H8l5-5-2-8 M16 18v10', archive: 'M5 6h22v6H5z M7 12v15h18V12 M12 17h8', back: 'M26 16H6 M13 9l-7 7 7 7', settings: 'M16 12a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M14 4h4l1 4 3 2 4-1 2 4-3 3v3l3 3-2 4-4-1-3 2-1 3h-4l-1-3-3-2-4 1-2-4 3-3v-3l-3-3 2-4 4 1 3-2z',
    }
    function Icon({ name = 'book', ...props }) {
      return h('svg', { viewBox: '0 0 32 32', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, ...props }, h('path', { d: PATHS[name] || PATHS.book }))
    }
    function statusOf(value) { return Object.hasOwn(STATES, value) ? STATES[value] : ['状态未知', 'muted'] }
    function stamp(value, full = false) {
      if (!value) return '时间未记录'
      const date = new Date(value)
      if (!Number.isFinite(date.getTime())) return '时间未记录'
      return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(full ? { year: 'numeric' } : {}) }).format(date)
    }
    function taskTitle(task) { return task.title || task.task?.split(/\r?\n/)[0]?.slice(0, 80) || '未命名协作任务' }
    function sessionName(sessions, id) { return sessions.find(row => row.id === id)?.title || id || '尚未分配会话' }
    function participantsOf(task) {
      const rows = Array.isArray(task.participants) ? task.participants : []
      const base = [
        { sessionId: task.requesterId, role: 'requester' },
        { sessionId: task.targetSessionId, role: task.origin === 'spawn' ? 'collaborator' : 'reviewer' }, ...rows,
      ]
      const result = new Map()
      for (const row of base) if (row?.sessionId) result.set(row.sessionId, { ...result.get(row.sessionId), ...row })
      return [...result.values()]
    }
    function preferSessionTasks(tasks, sessionId) {
      if (!sessionId) return tasks
      const related = []
      const other = []
      for (const task of tasks) (participantsOf(task).some(row => row.sessionId === sessionId) ? related : other).push(task)
      return related.length ? [...related, ...other] : tasks
    }
    function normalizeSnapshot(value, sessionId) {
      if (!value || !Array.isArray(value.tasks)) throw new Error('同砚返回的数据格式不完整，请刷新重试。')
      const seen = new Set()
      const tasks = value.tasks.filter(task => {
        if (!task || typeof task.id !== 'string' || seen.has(task.id)) return false
        seen.add(task.id)
        return true
      }).sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
      return { ...value, tasks: preferSessionTasks(tasks, sessionId), sessions: Array.isArray(value.sessions) ? value.sessions : [] }
    }
    function timelineOf(task) {
      if (Array.isArray(task.events) && task.events.length) {
        return task.events.filter(row => row && !/reasoning|thinking/i.test(row.type)).map((row, index) => ({ ...row, id: row.id || `event-${index}`, at: row.at || row.createdAt, title: row.title || ({ review: '审查记录', modification: '修改记录', check: '验证记录', blocked: '受阻记录', status: '状态记录', message: '协作记录', result: '结果回传' }[row.type]) || '过程记录', text: row.text || row.content || '' }))
      }
      const rows = []
      if (task.createdAt) rows.push({ id: 'created', at: task.createdAt, title: '发起委托', text: task.task, sessionId: task.requesterId })
      if (task.dispatchedAt) rows.push({ id: 'dispatched', at: task.dispatchedAt, title: '已交给协作会话', sessionId: task.targetSessionId })
      if (task.deliveryError) rows.push({ id: 'delivery-error', at: task.updatedAt, title: '交接需要核实', text: typeof task.deliveryError === 'string' ? task.deliveryError : task.deliveryError.message || '' })
      if (task.recoveredAt) rows.push({ id: 'recovered', at: task.recoveredAt, title: '人工处理交接状态' })
      if (task.completedAt || task.result) rows.push({ id: 'completed', at: task.completedAt, title: '协作结果', text: task.result?.summary || '', sessionId: task.targetSessionId, changedFiles: task.result?.changedFiles, checks: task.result?.checks })
      if (task.cancelledAt) rows.push({ id: 'cancelled', at: task.cancelledAt, title: '已取消委托' })
      return rows
    }
    const PENDING_REVIEW_KEY = 'session-collab-pending-review'
    function readPendingReview() {
      let value
      try { value = window.sessionStorage.getItem(PENDING_REVIEW_KEY) }
      catch { return { state: 'error', error: '无法读取当前标签页的待核查委托。为避免重复发送，已禁止新建；请重试读取。' } }
      if (value === null) return { state: 'empty' }
      let pending
      try { pending = JSON.parse(value) }
      catch { return { state: 'error', error: '待核查委托数据损坏。为避免重复发送，已禁止新建；请刷新后重读原请求。' } }
      const valid = pending && typeof pending.requestId === 'string' && pending.requestId.trim() && typeof pending.sourceSessionId === 'string' && pending.sourceSessionId.trim() && typeof pending.task === 'string' && pending.task.trim() && typeof pending.acceptance === 'string' && pending.acceptance.trim() && (pending.repoPath === undefined || typeof pending.repoPath === 'string') && (pending.targetSessionId === undefined || typeof pending.targetSessionId === 'string')
      return valid ? { state: 'pending', payload: pending } : { state: 'error', error: '待核查委托数据损坏。为避免重复发送，已禁止新建；请刷新后重读原请求。' }
    }
    function savePendingReview(payload) {
      try { window.sessionStorage.setItem(PENDING_REVIEW_KEY, JSON.stringify(payload)); return true } catch { return false }
    }
    function clearPendingReview(requestId) {
      try {
        const pending = readPendingReview()
        if (pending.state === 'pending' && pending.payload.requestId === requestId) window.sessionStorage.removeItem(PENDING_REVIEW_KEY)
      } catch {}
    }
    const PENDING_COLLAB_KEY = 'session-collab-pending-collaboration'
    const COLLAB_ROLE_OPTIONS = [
      { id: 'review', label: '审查', defaultAccessMode: 'read', hint: '默认只读，审查证据与结论；不嵌套审查者' },
      { id: 'develop', label: '开发', defaultAccessMode: 'write', hint: '默认写，需要显式绝对 repoPath + 合法 writeScopes' },
      { id: 'research', label: '调研', defaultAccessMode: 'read', hint: '默认只读，取证、比较并给建议' },
      { id: 'verify', label: '验证', defaultAccessMode: 'read', hint: '默认只读，运行实际检查/测试并报告命令、退出码与失败证据；需改测试时显式 write+范围' },
      { id: 'docs', label: '文档', defaultAccessMode: 'write', hint: '默认写文档，需要显式绝对 repoPath + 合法 writeScopes；不会自动 commit/push' },
    ]
    function collabRoleOption(id, options = COLLAB_ROLE_OPTIONS) { return options.find(row => row.id === id) || options[0] || COLLAB_ROLE_OPTIONS[0] }
    function mergeRoleOptions(roles) {
      const builtinIds = new Set(COLLAB_ROLE_OPTIONS.map(row => row.id))
      const custom = (roles || []).filter(role => role && role.enabled !== false && (role.custom || !builtinIds.has(role.id)))
        .map(role => ({
          id: role.id, label: role.label || role.id, titlePrefix: role.titlePrefix || `同砚·${role.label || role.id}：`,
          defaultAccessMode: role.defaultAccessMode || 'read',
          ...(role.repoPath ? { repoPath: role.repoPath } : {}),
          ...(Array.isArray(role.suggestedWriteScopes) ? { suggestedWriteScopes: role.suggestedWriteScopes } : {}),
          hint: `自定义角色；默认 ${role.defaultAccessMode || 'read'}${role.modelRoute ? '，含角色模型路由' : ''}`,
        }))
      return [...COLLAB_ROLE_OPTIONS, ...custom]
    }
    const SCOPE_CONFIG_FILES = new Set([
      '.editorconfig', '.gitattributes', '.gitignore', '.npmrc', '.yarnrc', '.yarnrc.yml',
      'bun.lock', 'bun.lockb', 'lerna.json', 'nx.json', 'package-lock.json', 'package.json',
      'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'turbo.json', 'tsconfig.json', 'yarn.lock',
    ])
    const SCOPE_CONFIG_DIRS = new Set(['.dsh', '.github', '.husky', '.vscode'])
    function invalidWriteScope(value) {
      let relative = value.trim().replaceAll('\\', '/')
      if (relative.endsWith('/')) relative = relative.slice(0, -1)
      if (!relative || relative.startsWith('/') || relative.startsWith('//') || /^[a-z]:/i.test(relative)) return true
      if (/[*?[\]{}]/.test(relative) || /[\u0000-\u001f\u007f]/.test(relative)) return true
      const segments = relative.split('/')
      if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes(':'))) return true
      const folded = segments.map(segment => segment.toLocaleLowerCase('en-US'))
      const base = folded.at(-1) || ''
      return folded.includes('.git') || folded.some(segment => SCOPE_CONFIG_DIRS.has(segment))
        || SCOPE_CONFIG_FILES.has(base) || /^tsconfig(?:\..+)?\.json$/.test(base) || /^package(?:-lock)?\.json$/.test(base)
    }
    function parseRoleRouteLines(value) {
      const rows = value.split(/\r?\n/).map(row => row.trim()).filter(Boolean).map((row, index) => {
        const parts = row.split('/').map(part => part.trim())
        if (parts.length < 2 || parts.length > 3 || !parts[0] || !parts[1]) throw new Error(`模型路由第 ${index + 1} 行格式应为 provider/model/effort`)
        return { provider: parts[0], model: parts[1], ...(parts[2] ? { reasoningEffort: parts[2] } : {}) }
      })
      return rows
    }
    function formatRoleRouteLines(rows) {
      return Array.isArray(rows) ? rows.map(row => `${row.provider}/${row.model}${row.reasoningEffort ? '/' + row.reasoningEffort : ''}`).join('\n') : ''
    }
    function emptyRoleForm() {
      return {
        id: '', label: '', titlePrefix: '', defaultAccessMode: 'read', repoPath: '', suggestedWriteScopes: '',
        defaultAgentPreset: 'standard', modelProvider: '', modelModel: '', modelEffort: '', routePool: '', fallback: '',
        systemPrompt: '', rules: '', enabled: true,
      }
    }
    function roleToForm(role) {
      const route = role?.modelRoute || {}
      return {
        id: role?.id || '', label: role?.label || '', titlePrefix: role?.titlePrefix || '',
        defaultAccessMode: role?.defaultAccessMode || 'read', repoPath: role?.repoPath || '',
        suggestedWriteScopes: (role?.suggestedWriteScopes || []).join('\n'), defaultAgentPreset: role?.defaultAgentPreset || 'standard',
        modelProvider: route.provider || '', modelModel: route.model || '', modelEffort: route.reasoningEffort || '',
        routePool: formatRoleRouteLines(route.routePool), fallback: formatRoleRouteLines(route.fallback),
        systemPrompt: role?.systemPrompt || '', rules: (role?.rules || []).join('\n'), enabled: role?.enabled !== false,
      }
    }
    function formToRole(form, editing) {
      const role = {
        id: form.id.trim(), label: form.label.trim(),
        ...(form.titlePrefix.trim() ? { titlePrefix: form.titlePrefix.trim() } : {}),
        defaultAccessMode: form.defaultAccessMode, defaultAgentPreset: form.defaultAgentPreset.trim() || 'standard',
        suggestedWriteScopes: form.suggestedWriteScopes.split(/[\n,，]/).map(value => value.trim()).filter(Boolean),
        rules: form.rules.split(/\r?\n/).map(value => value.trim()).filter(Boolean),
        enabled: form.enabled === true,
      }
      if (form.systemPrompt.trim()) role.systemPrompt = form.systemPrompt.trim()
      const repoPath = form.repoPath.trim()
      if (repoPath) role.repoPath = repoPath
      const route = {}
      if (form.modelProvider.trim() || form.modelModel.trim()) {
        if (!form.modelProvider.trim() || !form.modelModel.trim()) throw new Error('模型路由 provider 与 model 必须同时填写。')
        route.provider = form.modelProvider.trim()
        route.model = form.modelModel.trim()
        if (form.modelEffort.trim()) route.reasoningEffort = form.modelEffort.trim()
      } else if (form.modelEffort.trim()) throw new Error('填写 reasoningEffort 前需要 provider 与 model。')
      const routePool = parseRoleRouteLines(form.routePool)
      const fallback = parseRoleRouteLines(form.fallback)
      if (routePool.length) route.routePool = routePool
      if (fallback.length) route.fallback = fallback
      if (Object.keys(route).length) role.modelRoute = route
      return role
    }
    function emptyRouteForm() {
      return { modelProvider: '', modelModel: '', modelEffort: '', routePool: '', fallback: '' }
    }
    function routeToForm(route = {}) {
      return {
        modelProvider: route.provider || '', modelModel: route.model || '', modelEffort: route.reasoningEffort || '',
        routePool: formatRoleRouteLines(route.routePool), fallback: formatRoleRouteLines(route.fallback),
      }
    }
    function routeFromForm(form) {
      const route = {}
      if (form.modelProvider.trim() || form.modelModel.trim()) {
        if (!form.modelProvider.trim() || !form.modelModel.trim()) throw new Error('模型路由 provider 与 model 必须同时填写。')
        route.provider = form.modelProvider.trim()
        route.model = form.modelModel.trim()
        if (form.modelEffort.trim()) route.reasoningEffort = form.modelEffort.trim()
      } else if (form.modelEffort.trim()) throw new Error('填写 reasoningEffort 前需要 provider 与 model。')
      const routePool = parseRoleRouteLines(form.routePool)
      const fallback = parseRoleRouteLines(form.fallback)
      if (routePool.length) route.routePool = routePool
      if (fallback.length) route.fallback = fallback
      return route
    }
    function RoleManager({ api, onClose, draft, onPatch }) {
      const [roles, setRoles] = useState([])
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [form, setForm] = useState(emptyRoleForm)
      const [editingId, setEditingId] = useState('')
      const [roleDefaults, setRoleDefaults] = useState({})
      const [roleRoutes, setRoleRoutes] = useState({})
      const [providers, setProviders] = useState([])
      const [editingRouteId, setEditingRouteId] = useState('')
      const [routeForm, setRouteForm] = useState(emptyRouteForm)
      const ref = useRef(null)
      const close = useCallback(() => { if (!busy) onClose() }, [busy, onClose])
      useDialogFocus(ref, close)
      useBusyDialogFocus(ref, busy)
      async function loadRoleState() {
        const [value, settingsValue] = await Promise.all([
          api.listCollabRoles(),
          typeof api.getSettings === 'function' ? api.getSettings().catch(() => ({ settings: {} })) : Promise.resolve({ settings: {} }),
        ])
        return {
          roles: value.roles || [],
          defaults: draft?.roleDefaultAccessModes || settingsValue?.settings?.roleDefaultAccessModes || {},
          routes: draft?.roleModelRoutes || settingsValue?.settings?.roleModelRoutes || {},
          providers: Array.isArray(settingsValue?.providers) ? settingsValue.providers : [],
        }
      }
      function applyRoleState(state) {
        setRoles(state.roles); setRoleDefaults(state.defaults); setRoleRoutes(state.routes); setProviders(state.providers); setLoading(false)
      }
      function loadRoles() {
        setLoading(true); setError('')
        loadRoleState().then(applyRoleState)
          .catch(err => { setError(err?.message || '无法读取角色列表。'); setLoading(false) })
      }
      useEffect(() => {
        let alive = true
        loadRoleState().then(state => { if (alive) applyRoleState(state) })
          .catch(err => { if (alive) { setError(err?.message || '无法读取角色列表。'); setLoading(false) } })
        return () => { alive = false }
      }, [api])
      function update(key, value) { setForm(old => ({ ...old, [key]: value })); setError('') }
      async function refreshRoles() { const value = await api.listCollabRoles(); setRoles(value.roles || []) }
      function editRole(role) { setEditingId(role.id); setForm(roleToForm(role)); setError('') }
      async function save(event) {
        event.preventDefault()
        if (busy) return
        setBusy(true); setError('')
        try {
          const role = formToRole(form, editingId)
          if (!/^custom\.[a-z0-9][a-z0-9_.-]{0,56}$/.test(role.id)) throw new Error('自定义角色 ID 必须是 custom.<slug>（小写字母/数字/._-）。')
          const value = await api.saveCollabRole({ role })
          setRoles(value.roles || []); setEditingId(''); setForm(emptyRoleForm()); setError('')
        } catch (err) { setError(err?.message || '角色未保存，请核对字段。') }
        setBusy(false)
      }
      async function removeRole(role) {
        if (busy) return
        setBusy(true); setError('')
        try {
          const value = await api.deleteCollabRole({ id: role.id })
          setRoles(value.roles || [])
          if (editingId === role.id) { setEditingId(''); setForm(emptyRoleForm()) }
        } catch (err) { setError(err?.message || '角色未删除，请核对字段。') }
        setBusy(false)
      }
      async function saveRoleDefault(roleId, mode) {
        if (busy) return
        if (typeof onPatch !== 'function') {
          setError('角色默认访问只能在设置页草稿中修改，请从设置页打开角色管理。')
          return
        }
        const next = { ...roleDefaults, [roleId]: mode }
        onPatch({ roleDefaultAccessModes: next })
        setRoleDefaults(next)
        setRoles(old => old.map(role => role.id === roleId ? { ...role, defaultAccessMode: mode } : role))
      }
      function updateRoute(key, value) { setRouteForm(old => ({ ...old, [key]: value })); setError('') }
      function editBuiltinRoute(role) {
        setEditingRouteId(role.id)
        setRouteForm(routeToForm(roleRoutes[role.id] || {}))
        setError('')
      }
      async function saveBuiltinRoute(event) {
        event.preventDefault()
        if (busy || !editingRouteId) return
        if (typeof onPatch !== 'function') {
          setError('内置角色模型路由只能在设置页草稿中修改，请从设置页打开角色管理。')
          return
        }
        const next = { ...roleRoutes }
        try {
          const route = routeFromForm(routeForm)
          if (Object.keys(route).length) next[editingRouteId] = route
          else delete next[editingRouteId]
        } catch (err) { setError(err?.message || '内置角色模型路由未保存，请核对字段。'); return }
        onPatch({ roleModelRoutes: next })
        setRoleRoutes(next); setEditingRouteId(''); setRouteForm(emptyRoleForm()); setError('')
      }
      const customRoles = roles.filter(role => role.custom || /^custom\./.test(role.id))
      return h('div', { className: 'ty-dialog-backdrop' }, h('section', { ref, tabIndex: -1, className: 'ty-dialog', role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'ty-collab-roles-title' },
        h('h3', { id: 'ty-collab-roles-title' }, editingId ? '编辑自定义角色' : '协作角色管理'),
        h('p', null, '内置角色的默认访问模式可调，内置模型路由也可按角色配置，其余内置字段只读；自定义角色只作数据配置，不执行脚本，也不能提升宿主权限或绕过任务显式 writeScopes。', typeof onPatch === 'function' ? ' 默认访问与模型路由修改会写入设置草稿，点击「保存设置」后统一生效。' : ''),
        h('div', { className: 'ty-form' },
          error && h('p', { className: 'ty-form-error', role: 'alert' }, error, !loading && h(Button, { disabled: busy, onClick: loadRoles }, '重试读取角色')),
          loading ? h('p', { className: 'ty-note' }, '正在读取角色列表…') : h('dl', { className: 'ty-facts ty-role-list' },
            roles.map(role => {
              const activeRoute = role.builtin ? roleRoutes[role.id] : role.modelRoute
              const routeLabel = activeRoute
                ? ` · 路由 ${activeRoute.provider || activeRoute.routePool?.[0]?.provider || '候选池'}/${activeRoute.model || activeRoute.routePool?.[0]?.model || ''}`
                : ' · 路由未单独配置（继承默认）'
              return h(React.Fragment, { key: role.id },
                h('dt', { className: 'ty-role-title' }, `${role.label || role.id}（${role.id}）`),
                h('dd', { className: 'ty-role-card' },
                  h('span', { className: 'ty-role-summary' }, `${role.builtin ? '内置' : '自定义'} · 默认 ${role.defaultAccessMode || 'read'} · ${role.titlePrefix || ''}${routeLabel}`),
                  h('div', { className: 'ty-role-controls' },
                    role.builtin ? [
                      h('label', { key: 'access', className: 'ty-role-access' }, h('span', null, '默认访问'), h('select', { 'aria-label': `${role.id} 默认访问`, 'data-role-default': role.id, value: roleDefaults[role.id] || role.defaultAccessMode || 'read', disabled: busy, onChange: event => saveRoleDefault(role.id, event.target.value) },
                        h('option', { value: 'read' }, 'read（默认只读）'), h('option', { value: 'write' }, 'write（默认写，仍需显式范围）'))),
                      h(Button, { key: 'route', icon: 'arrow', className: 'ty-button-link ty-role-route', disabled: busy, onClick: () => editBuiltinRoute(role), 'data-role-model': role.id }, '模型路由'),
                    ] : [
                      h(Button, { key: 'edit', className: 'ty-button-quiet', disabled: busy, onClick: () => editRole(role) }, '编辑'),
                      h(Button, { key: 'remove', className: 'ty-button-quiet ty-button-danger', disabled: busy, onClick: () => { removeRole(role) } }, '软删除'),
                    ]),
                ),
                  editingRouteId === role.id ? h('form', { className: 'ty-form ty-role-route-editor', onSubmit: saveBuiltinRoute },
              h('h4', null, `内置角色模型路由：${editingRouteId}`),
              h('label', null, 'provider', h('select', { id: 'ty-builtin-route-provider', value: routeForm.modelProvider, disabled: busy, onChange: event => setRouteForm(old => ({ ...old, modelProvider: event.target.value, modelModel: '' })) },
                h('option', { value: '' }, '继承同砚默认审查模型'),
                providers.some(row => row.id === routeForm.modelProvider) || !routeForm.modelProvider ? null : h('option', { value: routeForm.modelProvider }, `${routeForm.modelProvider}（当前配置）`),
                providers.map(row => h('option', { key: row.id, value: row.id }, row.name && row.name !== row.id ? `${row.name}（${row.id}）` : row.id)))),
              h('label', null, 'model', h('select', { id: 'ty-builtin-route-model', value: routeForm.modelModel, disabled: busy || !routeForm.modelProvider, onChange: event => updateRoute('modelModel', event.target.value) },
                h('option', { value: '' }, '请选择模型'),
                (providers.find(row => row.id === routeForm.modelProvider)?.models || []).map(row => {
                  const id = typeof row === 'string' ? row : row.id
                  return h('option', { key: id, value: id }, typeof row === 'string' ? row : row.name || id)
                }),
                routeForm.modelModel && !(providers.find(row => row.id === routeForm.modelProvider)?.models || []).some(row => (typeof row === 'string' ? row : row.id) === routeForm.modelModel)
                  ? h('option', { value: routeForm.modelModel }, `${routeForm.modelModel}（当前配置）`) : null)),
              h('label', null, 'reasoningEffort', h('select', { id: 'ty-builtin-route-effort', value: routeForm.modelEffort, disabled: busy || !routeForm.modelProvider, onChange: event => updateRoute('modelEffort', event.target.value) },
                h('option', { value: '' }, '自动选择最高可用等级'),
                ['max', 'xhigh', 'high', 'medium', 'low', 'off'].map(value => h('option', { key: value, value }, value)))),
              h('label', null, 'routePool 候选（每行 provider/model[/effort]）', h('textarea', { id: 'ty-builtin-route-pool', value: routeForm.routePool, disabled: busy, onChange: event => updateRoute('routePool', event.target.value) })),
              h('label', null, 'fallback 候选（每行 provider/model[/effort]）', h('textarea', { id: 'ty-builtin-route-fallback', value: routeForm.fallback, disabled: busy, onChange: event => updateRoute('fallback', event.target.value) })),
              h('p', { className: 'ty-note' }, '每个内置角色可独立选择不同供应商/模型与推理深度；全部留空并保存则继承同砚默认审查模型（未配置时用宿主默认）。'),
              h('div', { className: 'ty-savebar' },
                h(Button, { disabled: busy, onClick: () => { setEditingRouteId(''); setRouteForm(emptyRouteForm()); setError('') } }, '取消'),
                h(Button, { type: 'submit', className: 'ty-button-primary', disabled: busy }, busy ? '正在保存…' : '保存模型路由')))
                  : null
              )
            }),
          ),
        h('form', { className: 'ty-form', onSubmit: save },
          h('h4', null, editingId ? `编辑 ${editingId}` : '新增/更新自定义角色'),
          h('label', null, '角色 ID', h('input', { id: 'ty-role-id', value: form.id, disabled: busy || Boolean(editingId), onChange: event => update('id', event.target.value), placeholder: 'custom.architect' })),
          h('label', null, '展示名', h('input', { id: 'ty-role-label', value: form.label, disabled: busy, onChange: event => update('label', event.target.value), placeholder: '例如 架构' })),
          h('label', null, '标题前缀（留空默认 同砚·<展示名>：）', h('input', { id: 'ty-role-prefix', value: form.titlePrefix, disabled: busy, onChange: event => update('titlePrefix', event.target.value), placeholder: '同砚·架构：' })),
          h('label', null, '默认访问模式', h('select', { id: 'ty-role-access', value: form.defaultAccessMode, disabled: busy, onChange: event => update('defaultAccessMode', event.target.value) }, h('option', { value: 'read' }, 'read（默认只读）'), h('option', { value: 'write' }, 'write（默认写，仍需显式范围）'))),
          h('label', null, '默认仓库策略（可选，绝对路径）', h('input', { id: 'ty-role-repo', value: form.repoPath, disabled: busy, onChange: event => update('repoPath', event.target.value), placeholder: '可留空；write 任务仍需显式 repoPath' })),
          h('label', null, '建议写入范围（仅 UI 预填，不自动授权）', h('textarea', { id: 'ty-role-scopes', value: form.suggestedWriteScopes, disabled: busy, onChange: event => update('suggestedWriteScopes', event.target.value), placeholder: '每行一个相对路径' })),
          h('label', null, '默认 agent preset', h('input', { id: 'ty-role-preset', value: form.defaultAgentPreset, disabled: busy, onChange: event => update('defaultAgentPreset', event.target.value), placeholder: 'standard' })),
          h('label', null, '模型路由 provider', h('input', { id: 'ty-role-model-provider', value: form.modelProvider, disabled: busy, onChange: event => update('modelProvider', event.target.value) })),
          h('label', null, '模型路由 model', h('input', { id: 'ty-role-model-model', value: form.modelModel, disabled: busy, onChange: event => update('modelModel', event.target.value) })),
          h('label', null, '模型路由 reasoningEffort（可选）', h('input', { id: 'ty-role-model-effort', value: form.modelEffort, disabled: busy, onChange: event => update('modelEffort', event.target.value), placeholder: 'max/xhigh/high/medium/low/off' })),
          h('label', null, 'routePool 候选（每行 provider/model[/effort]）', h('textarea', { id: 'ty-role-route-pool', value: form.routePool, disabled: busy, onChange: event => update('routePool', event.target.value) })),
          h('label', null, 'fallback 候选（每行 provider/model[/effort]）', h('textarea', { id: 'ty-role-fallback', value: form.fallback, disabled: busy, onChange: event => update('fallback', event.target.value) })),
          h('label', null, '角色补充 systemPrompt（不覆盖权限/安全）', h('textarea', { id: 'ty-role-system-prompt', value: form.systemPrompt, disabled: busy, onChange: event => update('systemPrompt', event.target.value) })),
          h('label', null, '角色 rules（每行一条）', h('textarea', { id: 'ty-role-rules', value: form.rules, disabled: busy, onChange: event => update('rules', event.target.value) })),
          h('label', null, h('input', { id: 'ty-role-enabled', type: 'checkbox', checked: form.enabled !== false, disabled: busy, onChange: event => update('enabled', event.target.checked) }), ' 启用该角色'),
          h('p', { className: 'ty-note' }, form.label.trim() ? `标题预览：${form.titlePrefix.trim() || `同砚·${form.label.trim()}：`}某任务摘要` : '保存前请填写展示名。'),
          h('div', { className: 'ty-savebar' },
            h(Button, { disabled: busy, onClick: close }, '关闭'),
            editingId && h(Button, { disabled: busy, onClick: () => { setEditingId(''); setForm(emptyRoleForm()); setError('') } }, '取消编辑'),
            h(Button, { type: 'submit', className: 'ty-button-primary', disabled: busy }, busy ? '正在保存…' : editingId ? '保存修改' : '保存自定义角色'))))))
    }
    function readPendingCollab() {
      let value
      try { value = window.sessionStorage.getItem(PENDING_COLLAB_KEY) }
      catch { return { state: 'error', error: '无法读取当前标签页的待核查协作请求。为避免重复发送，已禁止新建；请重试读取。' } }
      if (value === null) return { state: 'empty' }
      let pending
      try { pending = JSON.parse(value) } catch { return { state: 'error', error: '待核查协作请求数据损坏。为避免重复发送，已禁止新建；请刷新后重读原请求。' } }
      const valid = pending && typeof pending === 'object'
        && typeof pending.requestId === 'string' && pending.requestId.trim()
        && typeof pending.sourceSessionId === 'string' && pending.sourceSessionId.trim()
        && (COLLAB_ROLE_OPTIONS.some(row => row.id === pending.collabRoleId) || /^custom\.[a-z0-9][a-z0-9_.-]{0,56}$/.test(pending.collabRoleId))
        && typeof pending.task === 'string' && pending.task.trim()
        && typeof pending.acceptance === 'string' && pending.acceptance.trim()
        && (pending.accessMode === undefined || ['read', 'write'].includes(pending.accessMode))
        && (pending.repoPath === undefined || typeof pending.repoPath === 'string')
        && (pending.writeScopes === undefined || (Array.isArray(pending.writeScopes) && pending.writeScopes.every(scope => typeof scope === 'string')))
      return valid ? { state: 'pending', payload: pending } : { state: 'error', error: '待核查协作请求数据损坏。为避免重复发送，已禁止新建；请刷新后重读原请求。' }
    }
    function savePendingCollab(payload) {
      try { window.sessionStorage.setItem(PENDING_COLLAB_KEY, JSON.stringify(payload)); return true } catch { return false }
    }
    function clearPendingCollab(requestId) {
      try {
        const pending = readPendingCollab()
        if (pending.state === 'pending' && pending.payload.requestId === requestId) window.sessionStorage.removeItem(PENDING_COLLAB_KEY)
      } catch {}
    }
    function normalizeSettings(value) {
      const settings = value?.settings || value || {}
      const normalized = { ...DEFAULTS, ...settings }
      if (typeof normalized.routePool === 'string') normalized.routePool = normalized.routePool.split(/\r?\n/).map(row => row.trim()).filter(Boolean)
      if (typeof normalized.readOnlyReferenceRoots === 'string') normalized.readOnlyReferenceRoots = normalized.readOnlyReferenceRoots.split(/\r?\n/).map(row => row.trim()).filter(Boolean)
      if (normalized.workspacePolicies && typeof normalized.workspacePolicies === 'object' && !Array.isArray(normalized.workspacePolicies)) {
        normalized.workspacePolicies = { ...normalized.workspacePolicies }
      }
      const rawSessionDefaults = normalized.sessionDefaults
      const sessionDefaults = rawSessionDefaults && typeof rawSessionDefaults === 'object' && !Array.isArray(rawSessionDefaults) ? rawSessionDefaults : {}
      normalized.sessionDefaults = {
        permissionPreset: sessionDefaults.permissionPreset ?? DEFAULTS.sessionDefaults.permissionPreset,
        subagents: typeof sessionDefaults.subagents === 'boolean' ? sessionDefaults.subagents : DEFAULTS.sessionDefaults.subagents,
      }
      const rawOverrides = normalized.roleOverrides
      normalized.roleOverrides = rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)
        ? Object.fromEntries(Object.entries(rawOverrides).map(([roleId, override]) => [roleId, override && typeof override === 'object' && !Array.isArray(override) ? { ...override } : override]))
        : {}
      const rawModules = normalized.modules
      normalized.modules = {
        peerChat: rawModules && typeof rawModules === 'object' && rawModules.peerChat === false ? false : true,
        archiveCleanup: rawModules && typeof rawModules === 'object' && rawModules.archiveCleanup === false ? false : true,
        roleManager: rawModules && typeof rawModules === 'object' && rawModules.roleManager === false ? false : true,
      }
      return normalized
    }
    function routePoolPatch(value) {
      if (!Array.isArray(value) && typeof value !== 'string') throw new Error('路由池须每行一个 provider/model。')
      const rows = Array.isArray(value) ? value : String(value ?? '').split(/\r?\n/)
      const routes = []
      for (const row of rows) {
        const entry = typeof row === 'string' ? row.trim() : ''
        if (!entry) continue
        if (entry.length > 160 || !/^[^\s/]+\/[^\s/]+$/.test(entry)) throw new Error('路由池须每行一个 provider/model。')
        if (!routes.includes(entry)) routes.push(entry)
      }
      if (routes.length > 64) throw new Error('自动重跑路由池最多 64 条。')
      return routes
    }
    function readOnlyReferenceRootsPatch(value) {
      if (!Array.isArray(value) && typeof value !== 'string') throw new Error('只读参考根须每行一个绝对路径。')
      const rows = Array.isArray(value) ? value : String(value ?? '').split(/\r?\n/)
      const roots = []
      for (const row of rows) {
        const root = typeof row === 'string' ? row.trim() : ''
        if (!root) continue
        if (root.length > 1024) throw new Error('只读参考根路径过长。')
        if (!roots.includes(root)) roots.push(root)
      }
      if (roots.length > 32) throw new Error('只读参考根最多 32 条。')
      return roots
    }
    function workspacePoliciesPatch(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('工作区策略须为对象。')
      const policies = {}
      const entries = Object.entries(value)
      if (entries.length > 256) throw new Error('工作区策略最多 256 条。')
      for (const [rawId, rawPolicy] of entries) {
        const workspaceId = String(rawId || '').trim()
        if (!workspaceId || workspaceId.length > 256 || /[\u0000-\u001f\u007f]/.test(workspaceId)) throw new Error('工作区策略 ID 无效。')
        if (!rawPolicy || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) throw new Error('工作区策略内容无效。')
        const policy = {}
        for (const key of Object.keys(rawPolicy)) if (!['enabled', 'proactivity', 'maxAutoCollabPerTask'].includes(key)) throw new Error('工作区策略字段无效。')
        if (rawPolicy.enabled !== undefined) {
          if (typeof rawPolicy.enabled !== 'boolean') throw new Error('工作区策略启用开关须为布尔值。')
          policy.enabled = rawPolicy.enabled
        }
        if (rawPolicy.proactivity !== undefined) {
          if (!['manual', 'low', 'normal', 'high'].includes(rawPolicy.proactivity)) throw new Error('工作区策略热情度无效。')
          policy.proactivity = rawPolicy.proactivity
        }
        if (rawPolicy.maxAutoCollabPerTask !== undefined) {
          const limit = Number(rawPolicy.maxAutoCollabPerTask)
          if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('工作区策略自动协作上限须为非负安全整数。')
          policy.maxAutoCollabPerTask = limit
        }
        policies[workspaceId] = policy
      }
      return policies
    }
    function pathContains(root, target) {
      const normalize = value => String(value || '').trim().replaceAll('\\', '/').replace(/\/+$/, '').toLocaleLowerCase()
      const parent = normalize(root), child = normalize(target)
      return Boolean(parent && child && (parent === child || child.startsWith(`${parent}/`)))
    }
    function resolveWorkspacePolicy(settings, session, workspaces = []) {
      const global = {
        proactivity: ['manual', 'low', 'normal', 'high'].includes(settings?.collabProactivity) ? settings.collabProactivity : 'normal',
        maxAutoCollabPerTask: Number.isSafeInteger(settings?.maxAutoCollabPerTask) && settings.maxAutoCollabPerTask >= 0 ? settings.maxAutoCollabPerTask : 0,
      }
      const policies = workspacePoliciesPatch(settings?.workspacePolicies || {})
      let workspaceId = typeof session?.workspaceId === 'string' && session.workspaceId.trim() ? session.workspaceId.trim() : ''
      if (!workspaceId && typeof session?.cwd === 'string' && session.cwd.trim()) {
        const row = workspaces.find(item => pathContains(item.path, session.cwd))
        workspaceId = row?.id || row?.workspaceId || ''
      }
      const override = workspaceId && Object.hasOwn(policies, workspaceId) ? policies[workspaceId] : undefined
      return { ...global, ...(override || {}), workspaceId: workspaceId || undefined, policySource: override ? 'workspace' : 'global' }
    }
    function settingsPatch(draft) {
      if (draft?.sessionDefaults !== undefined) {
        if (!draft.sessionDefaults || typeof draft.sessionDefaults !== 'object' || Array.isArray(draft.sessionDefaults)) throw new Error('会话默认运行时配置无效。')
        for (const key of Object.keys(draft.sessionDefaults)) if (!['permissionPreset', 'subagents'].includes(key)) throw new Error(`会话默认运行时包含未知字段：${key}`)
        if (draft.sessionDefaults.permissionPreset !== undefined && !['danger-full-access', 'workspace-write'].includes(draft.sessionDefaults.permissionPreset)) throw new Error('请选择会话默认权限预设。')
        if (draft.sessionDefaults.subagents !== undefined && typeof draft.sessionDefaults.subagents !== 'boolean') throw new Error('会话默认子代理开关须为布尔值。')
      }
      if (draft?.roleOverrides !== undefined && (!draft.roleOverrides || typeof draft.roleOverrides !== 'object' || Array.isArray(draft.roleOverrides))) throw new Error('角色覆盖配置无效。')
      const settings = normalizeSettings(draft)
      const archiveConcurrencyValue = settings.archiveConcurrency
      const archiveConcurrency = Number(archiveConcurrencyValue)
      const pollIntervalMs = Number(settings.pollIntervalMs)
      if (archiveConcurrencyValue === null || archiveConcurrencyValue === undefined || (typeof archiveConcurrencyValue === 'string' && !archiveConcurrencyValue.trim()) || !Number.isSafeInteger(archiveConcurrency) || archiveConcurrency < 0) throw new Error('后台归档并发须为非负安全整数，0 为不限制。')
      if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 2000 || pollIntervalMs > 60000) throw new Error('刷新间隔须为 2–60 秒。')
      const defaultWorkspace = String(settings.defaultWorkspace || '').trim()
      if (!defaultWorkspace) throw new Error('请填写默认审查工作区。')
      if (!['relationships', 'tasks'].includes(settings.defaultView)) throw new Error('请选择有效的默认视角。')
      const booleans = {}
      for (const key of ['showStats', 'moveCompletedToHistory', 'moveCancelledToHistory', 'autoArchiveEnabled', 'hideArchivedCollabSessions']) {
        if (typeof settings[key] !== 'boolean') throw new Error('显示和归档开关须为布尔值。')
        booleans[key] = settings[key]
      }
      const numbers = {}
      for (const key of ['temporaryArchiveMinutes', 'reusedArchiveHours', 'historyRetentionDays']) {
        const raw = settings[key], value = Number(raw)
        if (raw === null || raw === '' || (typeof raw === 'string' && !raw.trim()) || !Number.isSafeInteger(value) || value < 0) throw new Error('归档时间与历史默认展示天数须为非负安全整数。')
        numbers[key] = value
      }
      if (!Array.isArray(settings.pinnedCollaborations) || settings.pinnedCollaborations.some(key => typeof key !== 'string' || !key.trim())) throw new Error('固定协作列表无效，请重新读取设置。')
      if (typeof settings.reviewPreset !== 'string' || !settings.reviewPreset.trim()) throw new Error('请选择审查预设。')
      const collabProactivity = String(settings.collabProactivity || 'normal')
      if (!['manual', 'low', 'normal', 'high'].includes(collabProactivity)) throw new Error('请选择同砚协作热情度。')
      const maxAutoCollabRaw = settings.maxAutoCollabPerTask
      const maxAutoCollabPerTask = Number(maxAutoCollabRaw)
      if (maxAutoCollabRaw === null || maxAutoCollabRaw === undefined || (typeof maxAutoCollabRaw === 'string' && !maxAutoCollabRaw.trim()) || !Number.isSafeInteger(maxAutoCollabPerTask) || maxAutoCollabPerTask < 0) throw new Error('每任务自动协作上限须为非负安全整数，0 表示不限制。')
      const rawSessionDefaults = settings.sessionDefaults
      if (!['danger-full-access', 'workspace-write'].includes(rawSessionDefaults.permissionPreset)) throw new Error('请选择会话默认权限预设。')
      if (typeof rawSessionDefaults.subagents !== 'boolean') throw new Error('会话默认子代理开关须为布尔值。')
      const sessionDefaults = { permissionPreset: rawSessionDefaults.permissionPreset, subagents: rawSessionDefaults.subagents }
      const roleOverrides = {}
      for (const [roleId, raw] of Object.entries(settings.roleOverrides)) {
        if (!COLLAB_ROLE_OPTIONS.some(row => row.id === roleId)) throw new Error(`未知内置角色：${roleId}`)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`角色 ${roleId} 的覆盖配置无效。`)
        for (const key of Object.keys(raw)) if (!['permissionPreset', 'subagents'].includes(key)) throw new Error(`角色 ${roleId} 的覆盖包含未知字段：${key}`)
        const override = {}
        if (raw.permissionPreset !== undefined) {
          if (!['danger-full-access', 'workspace-write'].includes(raw.permissionPreset)) throw new Error(`角色 ${roleId} 的权限预设无效。`)
          override.permissionPreset = raw.permissionPreset
        }
        if (raw.subagents !== undefined) {
          if (typeof raw.subagents !== 'boolean') throw new Error(`角色 ${roleId} 的子代理开关须为布尔值。`)
          override.subagents = raw.subagents
        }
        if (Object.keys(override).length) roleOverrides[roleId] = override
      }
      const rawDefaults = settings.roleDefaultAccessModes ?? {}
      if (!rawDefaults || typeof rawDefaults !== 'object' || Array.isArray(rawDefaults)) throw new Error('角色默认访问配置无效。')
      const roleDefaultAccessModes = {}
      for (const [roleId, mode] of Object.entries(rawDefaults)) {
        if (!COLLAB_ROLE_OPTIONS.some(row => row.id === roleId)) throw new Error(`未知角色的默认访问配置：${roleId}`)
        if (mode !== 'read' && mode !== 'write') throw new Error(`角色 ${roleId} 的默认访问须为 read 或 write。`)
        roleDefaultAccessModes[roleId] = mode
      }
      const rawRoutes = settings.roleModelRoutes ?? {}
      if (!rawRoutes || typeof rawRoutes !== 'object' || Array.isArray(rawRoutes)) throw new Error('内置角色模型路由配置无效。')
      const roleModelRoutes = {}
      for (const [roleId, route] of Object.entries(rawRoutes)) {
        if (!COLLAB_ROLE_OPTIONS.some(row => row.id === roleId)) throw new Error(`未知内置角色的模型路由：${roleId}`)
        if (!route || typeof route !== 'object' || Array.isArray(route)) throw new Error(`角色 ${roleId} 的模型路由配置无效。`)
        roleModelRoutes[roleId] = { ...route }
      }
      const routePool = routePoolPatch(settings.routePool)
      const readOnlyReferenceRoots = readOnlyReferenceRootsPatch(settings.readOnlyReferenceRoots)
      const workspacePolicies = workspacePoliciesPatch(settings.workspacePolicies)
      const modules = {}
      for (const key of ['peerChat', 'archiveCleanup', 'roleManager']) {
        if (typeof settings.modules?.[key] !== 'boolean') throw new Error('模块开关须为布尔值。')
        modules[key] = settings.modules[key]
      }
      const patch = { reviewProvider: String(settings.reviewProvider || ''), reviewModel: String(settings.reviewModel || ''), routePool, readOnlyReferenceRoots, collabProactivity, maxAutoCollabPerTask, workspacePolicies, defaultWorkspace, smartWorkspace: Boolean(settings.smartWorkspace), archiveConcurrency, pollIntervalMs, reviewPreset: settings.reviewPreset.trim(), sessionDefaults, roleOverrides, roleDefaultAccessModes, roleModelRoutes, defaultView: settings.defaultView, modules, ...booleans, ...numbers }
      return Object.fromEntries(Object.entries(patch).filter(([key]) => WRITABLE_SETTING_KEYS.has(key)))
    }
    function relationshipKey(task) {
      return task.relationshipKey || JSON.stringify([task.requesterId, task.targetSessionId || task.id])
    }
    function staleUnresolved(task, now = Date.now()) {
      if (!task || !['failed', 'delivery-unknown'].includes(task.status)) return false
      if (['pending', 'sending', 'unknown', 'failed'].includes(task.notificationStatus)) return false
      const at = new Date(task.updatedAt || task.completedAt || task.cancelledAt || task.createdAt).getTime()
      return Number.isFinite(at) && now - at >= STALE_UNRESOLVED_MS
    }
    function needsAttention(task, now = Date.now()) {
      // 1.8.4 已标记处理的失败/交接待核实任务归历史档案，不再需要关注；状态本身不变。
      if (task?.acknowledgedAt && ['failed', 'delivery-unknown'].includes(task.status)) return false
      if (staleUnresolved(task, now)) return false
      return task.needsAttention === true || ['failed', 'delivery-unknown'].includes(task.status) || !Object.hasOwn(STATES, task.status) || ['pending', 'sending', 'unknown', 'failed'].includes(task.notificationStatus)
    }
    function inHistory(task, settings, now = Date.now()) {
      if (task?.acknowledgedAt && ['failed', 'delivery-unknown'].includes(task.status)) return true
      if (staleUnresolved(task, now)) return true
      if (needsAttention(task, now)) return false
      if (typeof task.isHistory === 'boolean') return task.isHistory
      return (task.status === 'completed' && settings.moveCompletedToHistory) || (['cancelled', 'stopped'].includes(task.status) && settings.moveCancelledToHistory)
    }
    function relationshipsOf(tasks, allTasks = tasks) {
      const groups = new Map()
      for (const task of tasks) {
        const key = relationshipKey(task)
        if (!groups.has(key)) groups.set(key, { key, task, tasks: [], completed: 0 })
        groups.get(key).tasks.push(task)
      }
      const time = task => new Date(task.updatedAt || task.createdAt).getTime() || 0
      const priority = task => ['reviewing', 'modifying', 'dispatching', 'dispatched'].includes(task.status) ? 0 : task.status === 'queued' ? 1 : needsAttention(task) ? 2 : 3
      for (const task of allTasks) {
        const group = groups.get(relationshipKey(task))
        if (!group) continue
        if (task.status === 'completed') group.completed++
        if (!group.latest || time(task) > time(group.latest)) group.latest = task
      }
      for (const group of groups.values()) {
        group.tasks.sort((a, b) => priority(a) - priority(b) || time(b) - time(a))
        group.task = group.tasks[0]
        group.latest ||= group.task
      }
      return [...groups.values()]
    }
    function statisticsOf(tasks, now = new Date(), globalStats) {
      const date = new Date(now)
      const timestamp = value => typeof value === 'string' ? Date.parse(value) : Number.NaN
      const completionTime = task => {
        const explicit = timestamp(task.completedAt)
        if (Number.isFinite(explicit)) return explicit
        const events = Array.isArray(task.events) ? task.events : []
        for (let index = events.length - 1; index >= 0; index--) {
          const event = events[index]
          if (!['result', 'completed'].includes(event?.type)) continue
          const at = timestamp(event.at)
          if (Number.isFinite(at)) return at
          const created = timestamp(event.createdAt)
          if (Number.isFinite(created)) return created
        }
      }
      const today = value => {
        const at = new Date(value)
        return Number.isFinite(at.getTime()) && at.getFullYear() === date.getFullYear() && at.getMonth() === date.getMonth() && at.getDate() === date.getDate()
      }
      const completed = tasks.filter(task => task.status === 'completed')
      const completeGlobalStats = globalStats && globalStats.total === tasks.length && globalStats.completed === completed.length && Number.isSafeInteger(globalStats.completedToday) && globalStats.completedToday >= 0 && globalStats.completedToday <= completed.length
      return {
        running: tasks.filter(task => ['dispatching', 'dispatched', 'reviewing', 'modifying'].includes(task.status)).length,
        queued: tasks.filter(task => task.status === 'queued').length,
        attention: tasks.filter(task => needsAttention(task, now.getTime())).length,
        completedToday: completeGlobalStats ? globalStats.completedToday : completed.filter(task => today(completionTime(task))).length,
      }
    }
    function createApi(call) {
      async function request(endpoint, payload) {
        const result = await call('/api', `session-collab/${endpoint}`, payload)
        const value = result?.value
        if (result?.ok !== true || value?.ok === false || value?.error) {
          const error = result?.error || value?.error
          const failure = new Error(typeof error === 'string' ? error : error?.message || '同砚请求失败，请刷新核对。')
          if (error && typeof error === 'object' && typeof error.code === 'string' && error.code) failure.code = error.code
          throw failure
        }
        if (endpoint === 'styles') {
          if (typeof value !== 'string' || !value.trim()) throw new Error('未能读取同砚样式。')
        } else if (endpoint === 'session/catalog') {
          if (!Array.isArray(value?.workspaces) || !Array.isArray(value?.sessions) || value.truncated !== false ||
            !value.workspaces.every(row => row && typeof row.id === 'string' && row.id && typeof row.path === 'string' && typeof row.title === 'string') ||
            !value.sessions.every(row => row && typeof row.id === 'string' && row.id && typeof row.title === 'string' && typeof row.workspaceId === 'string' && typeof row.cwd === 'string' && typeof row.status === 'string' && typeof row.selectable === 'boolean' && value.workspaces.some(workspace => workspace.id === row.workspaceId))) throw new Error('工作区与对话目录不完整，请重试。')
        } else if (endpoint === 'relationship/action') {
          if (value?.taskId !== payload.taskId || typeof value.relationshipKey !== 'string' || !value.relationshipKey || typeof value.pinned !== 'boolean' || value.pinned !== (payload.action === 'pin') || !Array.isArray(value.pinnedCollaborations) || value.pinnedCollaborations.some(key => typeof key !== 'string') || value.pinnedCollaborations.includes(value.relationshipKey) !== value.pinned) throw new Error('固定协作回执不完整，请刷新核对。')
        } else if (endpoint.startsWith('settings/')) {
          if (!value?.settings?.defaultWorkspace || !Array.isArray(value.providers)) throw new Error('设置回执不完整，请重新读取。')
        } else if (endpoint.startsWith('collab/roles/')) {
          if (!Array.isArray(value?.roles) || !value.roles.every(role => role && typeof role.id === 'string' && role.id && typeof role.label === 'string')) throw new Error('角色管理回执不完整，请重新读取。')
          if (endpoint === 'collab/roles/save' && (typeof value.role?.id !== 'string' || !value.role.id)) throw new Error('角色保存回执不完整，请重新读取。')
          if (endpoint === 'collab/roles/delete' && typeof value.id !== 'string') throw new Error('角色删除回执不完整，请重新读取。')
        } else if (endpoint === 'task/cleanup-stale') {
          const preview = value?.dryRun === true
          if (preview) {
            if (!Number.isSafeInteger(value.candidateCount) || value.candidateCount < 0 || !Array.isArray(value.candidates)
              || value.candidates.some(row => !row || typeof row.id !== 'string' || typeof row.status !== 'string' || !Number.isFinite(row.ageMs))
              || !value.skipped || typeof value.skipped !== 'object' || Array.isArray(value.skipped)) throw new Error('清理预览回执不完整，请重新读取。')
          } else if (!value || !Number.isSafeInteger(value.removed) || value.removed < 0 || !Array.isArray(value.ids) || !value.ids.every(id => typeof id === 'string')
            || (value.retained !== undefined && (!Number.isSafeInteger(value.retained) || value.retained < 0))) throw new Error('清理回执不完整，请重新读取。')
        } else if (endpoint === 'task/archive-cleanup') {
          if (payload?.action === 'trash-list') {
            if (!value || !Array.isArray(value.batches) || !Number.isSafeInteger(value.total) || value.total < 0 || !Number.isSafeInteger(value.expiredCount) || value.expiredCount < 0
              || value.batches.some(batch => !batch || typeof batch.batchId !== 'string' || !Array.isArray(batch.items) || batch.items.some(item => !item || typeof item.taskId !== 'string' || typeof item.status !== 'string'))) throw new Error('回收站回执不完整，请重新读取。')
          } else if (payload?.action === 'purge-expired') {
            if (payload.dryRun === true) {
              if (!value || !Number.isSafeInteger(value.expiredCount) || value.expiredCount < 0 || !Array.isArray(value.expiredTaskIds)) throw new Error('过期条目预览回执不完整，请重新读取。')
            } else if (!value || !Number.isSafeInteger(value.purged) || value.purged < 0 || !Array.isArray(value.purgedTaskIds) || value.purgedTaskIds.length !== value.purged || !Number.isSafeInteger(value.retained) || value.retained < 0) throw new Error('清空回收站回执不完整，请重新读取。')
          } else if (payload?.dryRun === true) {
            if (!value || value.dryRun !== true || !Number.isSafeInteger(value.candidateCount) || value.candidateCount < 0 || value.expectedCount !== value.candidateCount
              || !Array.isArray(value.candidateIds) || !Array.isArray(value.previewIds) || !value.statusDistribution || typeof value.statusDistribution !== 'object'
              || !value.dateDistribution || typeof value.dateDistribution !== 'object' || !Number.isSafeInteger(value.retainedActiveCount) || !Number.isSafeInteger(value.protectedCount)
              || !value.skipped || typeof value.skipped !== 'object' || Array.isArray(value.skipped)
              || typeof value.previewToken !== 'string' || !value.previewToken) throw new Error('历史档案清理预览回执不完整，请重新读取。')
          } else if (!value || typeof value.batchId !== 'string' || !value.batchId || !Number.isSafeInteger(value.removed) || value.removed < 0 || !Number.isSafeInteger(value.retained) || value.retained < 0
            || typeof value.backupPath !== 'string' || typeof value.retainedUntil !== 'string' || payload?.expectedCount !== value.removed) throw new Error('历史档案清理回执不完整，请刷新核对。')
        } else if (endpoint === 'task/archive-restore') {
          if (!value || !Number.isSafeInteger(value.restored) || value.restored < 0 || !Array.isArray(value.restoredTaskIds) || value.restoredTaskIds.length !== value.restored
            || !Array.isArray(value.skipped) || !Array.isArray(value.conflicts)) throw new Error('历史档案恢复回执不完整，请刷新核对。')
        } else if (endpoint === 'task/action' && payload?.action === 'acknowledge') {
          if (value?.taskId !== payload.taskId || !['failed', 'delivery-unknown'].includes(value.status)
            || typeof value.acknowledgedAt !== 'string' || !value.acknowledgedAt || !Number.isFinite(Date.parse(value.acknowledgedAt))
            || value.acknowledgedBy !== payload.sourceSessionId) throw new Error('归档回执不完整，请刷新核对。')
        } else if (endpoint.startsWith('peer_chat_')) {
          if (endpoint === 'peer_chat_send' && (value?.ok !== true || !value.message || !value.thread)) throw new Error('对等对话发送回执不完整，请刷新核对。')
          if (endpoint === 'peer_chat_read' && (value?.ok !== true || !value.thread || !Array.isArray(value.messages))) throw new Error('对等对话读取回执不完整，请重试。')
          if (endpoint === 'peer_chat_thread_delete' && (value?.ok !== true || value.deleted !== true)) throw new Error('对等对话线程删除回执不完整，请刷新核对。')
        } else if (endpoint === 'task/public-events' || endpoint === 'task/events/replay') {
          if (!value || !Array.isArray(value.events) || value.taskId !== payload.taskId || !Number.isSafeInteger(value.nextCursor) || !Number.isSafeInteger(value.latestSeq)
            || typeof value.hasMore !== 'boolean' || !value.generation || typeof value.generation !== 'object') throw new Error('事件回放回执不完整，请重试。')
        } else if (endpoint !== 'snapshot') {
          if (typeof value?.taskId !== 'string' || !value.taskId.trim() || typeof value.status !== 'string' || !Object.hasOwn(STATES, value.status) || (payload.taskId && payload.taskId !== value.taskId)) throw new Error('任务回执不完整，请刷新并核对委托。')
        }
        return value
      }
      let snapshotLegacy = false
      return {
        // 1.12.0：游标元数据 opt-in（cursor:true）。旧服务端 fields() 拒绝未知字段时自动回退旧形状并记住 legacy。
        snapshot: async (sessionId, offset, options) => {
          const payload = { ...(sessionId ? { sessionId } : {}), ...(offset ? { offset } : {}), ...(options || {}) }
          if (snapshotLegacy) return request('snapshot', payload)
          try {
            return await request('snapshot', { ...payload, cursor: true })
          } catch (error) {
            if (error?.code !== 'invalid-input') throw error
            const fallback = await request('snapshot', payload)
            snapshotLegacy = true
            return fallback
          }
        },
        getSessionCatalog: () => request('session/catalog', null),
        getSettings: () => request('settings/get', null),
        updateSettings: patch => request('settings/update', { patch }),
        createReview: input => request('review/create', input),
        spawn: input => request('collab/spawn', input),
        listCollabRoles: () => request('collab/roles/list', {}),
        saveCollabRole: input => request('collab/roles/save', input),
        deleteCollabRole: input => request('collab/roles/delete', input),
        taskAction: input => request('task/action', input),
        cleanupStaleFailures: input => request('task/cleanup-stale', input),
        archiveCleanup: input => request('task/archive-cleanup', input),
        archiveRestore: input => request('task/archive-restore', input),
        replayTaskEvents: input => request('task/public-events', input),
        relationshipAction: input => request('relationship/action', input),
        peerChatSend: input => request('peer_chat_send', input),
        peerChatRead: input => request('peer_chat_read', input),
        peerChatDeleteThread: input => request('peer_chat_thread_delete', input),
        styles: () => request('styles', null),
      }
    }
    const WORKFLOW_PHASE = { review: '正在审查', modification: '正在修改', check: '检查中', blocked: '遇到阻碍' }
    const WORKFLOW_NOTICE = { pending: '结果待回传', sending: '正在回传结果', sent: '结果已送达', consumed: '来源已收到结果', unknown: '回传待核实', failed: '回传失败' }
    function workflowPhaseChip(task) {
      if (!task || task.stopRequestedAt) return null
      if (!['dispatched', 'dispatching'].includes(task.status)) return null
      return WORKFLOW_PHASE[task.phase] || null
    }
    function workflowNotificationChip(task) {
      if (!task) return null
      if (task.stopRequestedAt) return '已请求停止'
      return WORKFLOW_NOTICE[task.notificationStatus] || null
    }
    function latestWorkflowEvent(task) {
      const events = Array.isArray(task?.events) ? task.events : []
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index]
        if (!event || typeof event !== 'object' || /thinking|reasoning/i.test(String(event.type || ''))) continue
        const title = typeof event.title === 'string' && event.title ? event.title : ({ review: '审查记录', modification: '修改记录', check: '验证记录', blocked: '受阻记录', status: '状态记录', result: '结果回传' }[event.type] || '过程记录')
        return { title, at: event.at || event.createdAt || '', type: event.type || '' }
      }
      return null
    }
    function workflowLayout(nodes, options = {}) {
      // 1.8.3：按协作关系分泳道，同一关系内按时间正序排成一条流（旧任务 → 当前/最新任务），最多 4 列后换行。
      const maxColumns = Math.max(1, Math.min(4, options.columns || 4))
      const width = options.width || 224
      const height = options.height || 88
      const gap = options.gap || 30
      const gapY = options.gapY || 14
      const labelWidth = options.labelWidth ?? 132
      const lanes = []
      const laneByKey = new Map()
      for (const node of nodes) {
        const key = node.groupKey || node.id
        if (!laneByKey.has(key)) {
          const lane = { key, nodes: [], startRow: 0, rows: 1 }
          laneByKey.set(key, lane)
          lanes.push(lane)
        }
        laneByKey.get(key).nodes.push(node)
      }
      const placed = []
      let rowOffset = 0
      for (const lane of lanes) {
        lane.nodes.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')))
        lane.rows = Math.max(1, Math.ceil(lane.nodes.length / maxColumns))
        lane.startRow = rowOffset
        lane.nodes.forEach((node, index) => {
          placed.push({
            ...node,
            x: labelWidth + (index % maxColumns) * (width + gap),
            y: (rowOffset + Math.floor(index / maxColumns)) * (height + gapY),
            lane: lane.key, laneRow: rowOffset + Math.floor(index / maxColumns), col: index % maxColumns,
          })
        })
        rowOffset += lane.rows
      }
      const columns = Math.max(1, ...lanes.map(lane => Math.min(maxColumns, lane.nodes.length)))
      return {
        columns, width, height, gap, gapY, labelWidth,
        lanes: lanes.map(lane => ({ key: lane.key, startRow: lane.startRow, rows: lane.rows, count: lane.nodes.length })),
        nodes: placed,
        totalWidth: labelWidth + columns * width + (columns - 1) * gap,
        totalHeight: rowOffset * height + Math.max(0, rowOffset - 1) * gapY,
      }
    }
    function buildWorkflowGraph(snapshot = {}) {
      const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : []
      const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : []
      const budget = snapshot.autonomyBudget && typeof snapshot.autonomyBudget === 'object' ? snapshot.autonomyBudget : null
      const activeStatus = task => ['dispatching', 'dispatched', 'reviewing', 'modifying'].includes(task.status)
      const focusTaskId = typeof snapshot.focusTaskId === 'string' ? snapshot.focusTaskId : undefined
      const focusTask = focusTaskId ? tasks.find(task => task.id === focusTaskId) : undefined
      const focusKey = focusTask ? relationshipKey(focusTask) : undefined
      const allGroups = relationshipsOf(tasks).sort((a, b) => {
        const rank = group => (group.tasks.some(task => activeStatus(task) || needsAttention(task)) ? 0 : 1)
        return rank(a) - rank(b) || String(b.latest?.updatedAt || b.latest?.createdAt || '').localeCompare(String(a.latest?.updatedAt || a.latest?.createdAt || ''))
      })
      let groups = allGroups.slice(0, 8)
      if (focusKey && !groups.some(group => group.key === focusKey)) {
        const focusGroup = allGroups.find(group => group.key === focusKey)
        if (focusGroup) groups = [...groups.slice(0, 7), focusGroup]
      }
      const keys = new Set(groups.map(group => group.key))
      const ranked = tasks.filter(task => keys.has(relationshipKey(task))).sort((a, b) => {
        const rank = task => (activeStatus(task) ? 0 : needsAttention(task) ? 1 : 2)
        return rank(a) - rank(b) || String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
      })
      let ordered = ranked.slice(0, 11)
      if (focusTask && !ordered.some(task => task.id === focusTask.id)) ordered = [...ranked.slice(0, 10), focusTask]
      const nodes = ordered.map(task => ({
        id: task.id, groupKey: relationshipKey(task), title: taskTitle(task),
        focus: task.id === focusTask?.id,
        status: task.status, statusLabel: statusOf(task.status)[0], statusTone: statusOf(task.status)[1],
        phase: workflowPhaseChip(task), notification: workflowNotificationChip(task),
        latestEvent: latestWorkflowEvent(task),
        stopRequested: Boolean(task.stopRequestedAt),
        requesterId: task.requesterId, targetSessionId: task.targetSessionId,
        requesterName: sessionName(sessions, task.requesterId), targetName: sessionName(sessions, task.targetSessionId),
        updatedAt: task.updatedAt || task.createdAt || '',
        active: activeStatus(task), attention: needsAttention(task),
      }))
      const edges = []
      for (const group of groups) {
        const rows = nodes.filter(node => node.groupKey === group.key).sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')))
        for (let index = 1; index < rows.length; index++) edges.push({ from: rows[index - 1].id, to: rows[index].id, groupKey: group.key })
      }
      const budgetChip = budget
        ? { raw: budget, text: `自主协作预算 ${budget.used ?? 0}/${budget.limit ?? 0}${budget.blocked ? ' · 已受限' : ''}` }
        : null
      const current = focusTask || ordered[0] || null
      const currentNode = current ? nodes.find(node => node.id === current.id) : null
      const main = currentNode ? [
        { id: 'source', label: '来源会话', value: currentNode.requesterName, kind: 'source' },
        { id: 'task', label: '当前委托', value: currentNode.title, kind: 'task', taskId: currentNode.id, status: currentNode.status, statusLabel: currentNode.statusLabel, tone: currentNode.statusTone, phase: currentNode.phase },
        { id: 'target', label: '目标会话', value: currentNode.targetName, kind: 'target' },
        { id: 'delivery', label: '回传状态', value: currentNode.notification || currentNode.statusLabel, kind: 'delivery', tone: currentNode.notification ? 'active' : currentNode.statusTone },
      ] : []
      const lanes = main.map((stage, index) => ({
        key: stage.id, label: stage.label, value: stage.value, kind: stage.kind, tone: stage.tone || '',
        taskId: stage.taskId || '', phase: stage.phase || '', from: index > 0 ? main[index - 1].id : '', to: index < main.length - 1 ? main[index + 1].id : '',
      }))
      const lanesEdges = main.slice(1).map((stage, index) => ({ from: main[index].id, to: stage.id, groupKey: 'main' }))
      return {
        nodes, edges, groupCount: groups.length, truncated: ordered.length < tasks.length,
        focusTaskId: focusTask?.id ?? null, focusGroupKey: focusKey ?? null,
        autonomyBudget: budget, budgetChip, layout: workflowLayout(nodes),
        main, lanes, lanesEdges, currentNode,
      }
    }
    function WorkflowGraph({ graph, taskId, compact = false, onSelect }) {
      if (!graph || !Array.isArray(graph.nodes) || !graph.nodes.length) return null
      const focusId = graph.focusTaskId || taskId
      const focus = focusId ? graph.nodes.find(node => node.id === focusId) : null
      const layout = graph.layout
      const placed = layout.nodes
      const byId = new Map(placed.map(node => [node.id, node]))
      const markerId = 'ty-wf-arrow-' + String(taskId || focusId || 'g').replace(/[^A-Za-z0-9_-]/g, '-') + (compact ? '-c' : '-d')
      const edgePaths = (graph.edges || []).flatMap((edge, index) => {
        const from = byId.get(edge.from)
        const to = byId.get(edge.to)
        if (!from || !to) return []
        const x1 = from.x + layout.width
        const y1 = from.y + layout.height / 2
        const x2 = to.x
        const y2 = to.y + layout.height / 2
        const bend = from.y === to.y ? 18 : 36
        return [h('path', {
          key: `${edge.from}->${edge.to}-${index}`, className: 'ty-workflow-edge',
          d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
          'data-from': edge.from, 'data-to': edge.to, 'data-same-row': from.y === to.y ? 'true' : 'false',
          markerEnd: `url(#${markerId})`,
        })]
      })
      const laneLabels = (layout.lanes || []).map(lane => {
        const first = placed.find(node => node.lane === lane.key)
        return h('div', {
          key: lane.key, className: 'ty-workflow-lane-label', 'data-lane': lane.key,
          style: { top: (lane.startRow * (layout.height + layout.gapY)) + 'px', height: (lane.rows * layout.height + (lane.rows - 1) * layout.gapY) + 'px', width: (layout.labelWidth - 12) + 'px' },
        },
        h('span', { className: 'ty-workflow-lane-source' }, first?.requesterName || '来源'),
        h('span', { className: 'ty-workflow-lane-arrow', 'aria-hidden': 'true' }, '→'),
        h('span', { className: 'ty-workflow-lane-target' }, first?.targetName || '目标'))
      })
      const mainStages = (graph.main || []).map(stage => {
        const content = [
          h('span', { className: 'ty-workflow-stage-label' }, stage.label),
          h('strong', { className: 'ty-workflow-stage-value' }, stage.value),
          stage.phase && h('span', { className: 'ty-workflow-chip', 'data-phase-chip': 'true' }, stage.phase),
        ]
        return stage.taskId && onSelect
          ? h('button', {
            key: stage.id, type: 'button', className: 'ty-workflow-stage', 'data-stage': stage.id,
            'data-tone': stage.tone || '', 'aria-pressed': stage.taskId === focusId,
            onClick: () => onSelect(stage.taskId),
          }, ...content)
          : h('div', {
            key: stage.id, className: 'ty-workflow-stage', 'data-stage': stage.id,
            'data-tone': stage.tone || '',
          }, ...content)
      })
      const mainFlow = (graph.main || []).length ? h('div', { className: 'ty-workflow-mainflow', role: 'group', 'aria-label': '主流程' },
        mainStages.flatMap((stage, index) => index === 0 ? [stage] : [
          h('span', { key: 'arrow-' + index, className: 'ty-workflow-main-arrow', 'aria-hidden': 'true' }, '→'), stage])) : null
      return h('section', { className: 'ty-workflow', 'data-compact': compact ? 'true' : 'false', 'aria-label': '实时工作流示意图' },
        h('div', { className: 'ty-workflow-head' },
          h('h4', null, '实时工作流'),
          graph.budgetChip && h('span', { className: 'ty-workflow-chip ty-workflow-budget', 'data-budget-chip': 'true' }, graph.budgetChip.text),
          graph.truncated && h('span', { className: 'ty-workflow-chip', 'data-truncated': 'true' }, `仅显示 ${graph.nodes.length} 个节点`)),
        mainFlow,
        focus && h('p', { className: 'ty-workflow-focus' }, `当前：${focus.title} · ${focus.statusLabel}`, focus.phase ? ` · ${focus.phase}` : '', focus.notification ? ` · ${focus.notification}` : ''),
        compact ? null : h('div', { className: 'ty-workflow-scroll' },
          h('div', { className: 'ty-workflow-canvas', 'data-nodes': String(graph.nodes.length), 'data-edges': String(edgePaths.length), style: { width: layout.totalWidth + 'px', height: layout.totalHeight + 'px' } },
            h('svg', { className: 'ty-workflow-edges', width: layout.totalWidth, height: layout.totalHeight, viewBox: `0 0 ${layout.totalWidth} ${layout.totalHeight}`, 'aria-hidden': 'true', focusable: 'false' },
              h('defs', null, h('marker', { id: markerId, markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto', markerUnits: 'userSpaceOnUse' }, h('path', { className: 'ty-workflow-arrow', d: 'M0,0 L8,4 L0,8 Z' }))),
              edgePaths),
            laneLabels,
            placed.map(node => h('button', {
              key: node.id, type: 'button', className: 'ty-workflow-node',
              'data-workflow-task-id': node.id, 'data-status': node.status,
              'data-active': node.active ? 'true' : 'false', 'data-attention': node.attention ? 'true' : 'false',
              'data-phase': node.phase || '', 'data-focus': node.focus ? 'true' : 'false', 'aria-pressed': node.id === focusId,
              style: { left: node.x + 'px', top: node.y + 'px', width: layout.width + 'px', height: layout.height + 'px' },
              onClick: () => onSelect && onSelect(node.id),
            },
            h('span', { className: 'ty-workflow-title' }, node.title),
            h('span', { className: 'ty-workflow-meta' },
              h('span', { className: 'ty-workflow-chip', 'data-tone': node.statusTone }, node.statusLabel),
              node.phase && h('span', { className: 'ty-workflow-chip', 'data-phase-chip': 'true' }, node.phase),
              node.notification && h('span', { className: 'ty-workflow-chip', 'data-notice-chip': 'true' }, node.notification)),
            node.latestEvent && h('span', { className: 'ty-workflow-event', 'data-event-chip': 'true' }, node.latestEvent.title))))))
    }
    function PeerChatView({ api, sessionId, sessions = [], chats, onRefresh }) {
      const summary = chats && Array.isArray(chats.threads) ? chats : { threads: [], unreadTotal: 0 }
      const [threadId, setThreadId] = useState(null)
      const [thread, setThread] = useState(null)
      const [draft, setDraft] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [confirmDelete, setConfirmDelete] = useState(false)
      const active = summary.threads.find(row => row.id === threadId) || null
      async function readFullThread(id) {
        let after = 0
        let last = null
        const messages = []
        for (;;) {
          const page = await api.peerChatRead({ sessionId, threadId: id, after, limit: 200 })
          last = page
          const batch = Array.isArray(page.messages) ? page.messages : []
          messages.push(...batch)
          const cursor = Number.isSafeInteger(page.readThrough) ? page.readThrough
            : batch.length ? Number(batch.at(-1).seq) : Number.NaN
          if (!page.hasMore) break
          if (!Number.isSafeInteger(cursor) || cursor <= after) break
          after = cursor
        }
        return { ...last, messages, hasMore: false }
      }
      async function openThread(id) {
        setThreadId(id); setError(''); setNotice(''); setConfirmDelete(false)
        try {
          setThread(await readFullThread(id))
        } catch (err) {
          setThread(null); setError(err?.message || '无法读取对等对话。')
        }
      }
      async function send() {
        const text = draft.trim()
        if (!text || busy || !active?.peer) return
        setBusy(true); setError(''); setNotice('')
        try {
          await api.peerChatSend({ sessionId, to: active.peer, text, ...(threadId ? { threadId } : {}) })
          setDraft('')
          setThread(await readFullThread(threadId))
          onRefresh?.()
        } catch (err) {
          setError(err?.message || '消息未确认送达，请刷新核对。')
        } finally {
          setBusy(false)
        }
      }
      async function removeThread() {
        if (!threadId || busy) return
        setBusy(true); setError('')
        try {
          await api.peerChatDeleteThread({ sessionId, threadId, confirm: true })
          setThreadId(null); setThread(null); setConfirmDelete(false); setNotice('线程已删除。'); onRefresh?.()
        } catch (err) {
          setError(err?.message || '线程未删除。')
        } finally {
          setBusy(false)
        }
      }
      return h('section', { className: 'ty-chat', 'data-chat': 'true', 'aria-label': '同砚对等对话' },
        h('header', { className: 'ty-chat-head' },
          h('h3', null, '同砚对等对话'),
          h('p', { className: 'ty-chat-sub' }, `未读 ${summary.unreadTotal || 0} 条 · 对等对话不是协作任务，不改变任务状态`)),
        h('div', { className: 'ty-chat-body' },
          h('div', { className: 'ty-chat-threads', role: 'list', 'aria-label': '对话线程' },
            summary.threads.length
              ? summary.threads.map(row => h('div', { key: row.id, role: 'listitem', className: 'ty-chat-thread-item' },
                h('button', {
                  type: 'button', className: 'ty-chat-thread', 'aria-pressed': row.id === threadId, 'data-thread-id': row.id,
                  onClick: () => openThread(row.id),
                },
                h('span', { className: 'ty-chat-peer' }, sessionName(sessions, row.peer)),
                h('span', { className: 'ty-chat-count' }, row.unread > 0 ? `${row.unread} 条未读` : '已读'),
                h('span', { className: 'ty-chat-when' }, stamp(row.updatedAt)))))
              : h('p', { className: 'ty-chat-empty' }, '还没有对等对话。')),
          h('div', { className: 'ty-chat-main' },
            error && h('p', { className: 'ty-chat-error', role: 'alert' }, error),
            notice && h('p', { className: 'ty-chat-notice', role: 'status' }, notice),
            !threadId
              ? h('p', { className: 'ty-chat-empty' }, '选择一个线程查看消息。')
              : h(React.Fragment, null,
                h('div', { className: 'ty-chat-log', role: 'log', 'aria-live': 'polite', 'data-thread-id': threadId },
                  thread?.messages?.length
                    ? thread.messages.map(message => h('article', { key: message.id, className: 'ty-chat-message', 'data-message-id': message.id, 'data-from': message.from, 'data-delivery': message.delivery?.state || '' },
                      h('header', { className: 'ty-chat-meta' }, h('strong', null, message.from === sessionId ? '我' : sessionName(sessions, message.from)), h('time', null, stamp(message.createdAt))),
                      h('p', { className: 'ty-chat-text' }, message.text)))
                    : h('p', { className: 'ty-chat-empty' }, '线程里还没有消息。')),
                h('div', { className: 'ty-chat-compose' },
                  h('textarea', {
                    className: 'ty-chat-input', 'aria-label': '对等对话消息', value: draft, rows: 3,
                    placeholder: '写一条对等对话消息（Ctrl/Meta+Enter 发送，Enter 换行）',
                    onChange: event => setDraft(event.target.value),
                    onKeyDown: event => {
                      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send() }
                    },
                  }),
                  h('div', { className: 'ty-chat-actions' },
                    h(Button, { className: 'ty-button-primary', disabled: busy || !draft.trim(), onClick: () => void send() }, busy ? '正在发送…' : '发送'),
                    confirmDelete
                      ? h(React.Fragment, null,
                        h('span', { className: 'ty-chat-confirm' }, '确认删除这个线程及全部消息？'),
                        h(Button, { className: 'ty-button-danger', disabled: busy, onClick: () => void removeThread() }, '确认删除'),
                        h(Button, { disabled: busy, onClick: () => setConfirmDelete(false) }, '取消'))
                      : h(Button, { className: 'ty-button-danger', disabled: busy || !threadId, onClick: () => setConfirmDelete(true) }, '删除线程')))))))
    }
    // 1.8.3 快照游标：只有服务端明确给出完整游标元数据时才启用增量；旧服务端/离线夹具没有这些字段 → 保持纯全量分页。
    function snapshotCursorOf(page) {
      if (!page || typeof page !== 'object') return null
      const generation = page.generation
      if (!generation || typeof generation !== 'object' || !Number.isSafeInteger(generation.store) || !Number.isSafeInteger(generation.settings)) return null
      if (!Number.isSafeInteger(page.baseSeq) || !Number.isSafeInteger(page.latestSeq) || !Number.isSafeInteger(page.mutationRevision) || !Number.isSafeInteger(page.afterSeq)) return null
      if (typeof page.resetCursor !== 'boolean') return null
      return { generation: { store: generation.store, settings: generation.settings }, baseSeq: page.baseSeq, afterSeq: page.afterSeq, mutationRevision: page.mutationRevision }
    }
    // 增量合并：按 id 合并变更任务的完整公开投影，会话摘要按 id 覆盖；settings/stats/autonomyBudget/chats 以服务端权威值为准。
    // 删除/清理/恢复只会通过 generation.store 变化触发 resetCursor 全量重建，增量路径不建墓碑、不补事件。
    function mergeSnapshot(previous, delta, sessionId) {
      if (!delta || !Array.isArray(delta.tasks)) throw new Error('同砚返回的数据格式不完整，请刷新重试。')
      const tasks = new Map((previous.tasks || []).filter(task => task && typeof task.id === 'string').map(task => [task.id, task]))
      for (const task of delta.tasks) if (task && typeof task.id === 'string') tasks.set(task.id, task)
      const sessions = new Map((previous.sessions || []).filter(session => session?.id).map(session => [session.id, session]))
      for (const session of Array.isArray(delta.sessions) ? delta.sessions : []) if (session?.id) sessions.set(session.id, { ...sessions.get(session.id), ...session })
      const merged = { ...previous, ...delta, tasks: [...tasks.values()], sessions: [...sessions.values()] }
      merged.cursor = snapshotCursorOf(delta)
      return normalizeSnapshot(merged, sessionId)
    }
    async function loadSnapshot(api, sessionId, onPartial, options = {}) {
      const previous = options?.previous
      const cursor = previous?.cursor
      let offset = 0
      let firstPage
      let pendingPage
      if (cursor) {
        const delta = await api.snapshot(sessionId, undefined, {
          afterSeq: cursor.afterSeq, generation: cursor.generation, baseSeq: cursor.baseSeq, mutationRevision: cursor.mutationRevision,
        })
        if (delta && delta.resetCursor === false) return mergeSnapshot(previous, delta, sessionId)
        // resetCursor:true 的全量响应就是 offset 0 的第一页，客户端据此重建基线。
        pendingPage = delta
      }
      let notified = false
      const tasks = []
      const sessions = new Map()
      while (true) {
        const page = pendingPage || await api.snapshot(sessionId, offset || undefined)
        pendingPage = undefined
        if (!page || !Array.isArray(page.tasks)) throw new Error('同砚返回的数据格式不完整，请刷新重试。')
        firstPage ||= page
        tasks.push(...page.tasks)
        for (const session of Array.isArray(page.sessions) ? page.sessions : []) {
          if (session?.id) sessions.set(session.id, { ...sessions.get(session.id), ...session })
        }
        if (!notified && onPartial) {
          notified = true
          onPartial(normalizeSnapshot({ ...firstPage, tasks: [...tasks], sessions: [...sessions.values()] }, sessionId))
        }
        const nextOffset = page.nextOffset
        if (nextOffset === undefined || nextOffset === null) break
        if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) throw new Error('协作任务分页游标无效，请刷新重试。')
        offset = nextOffset
      }
      const snapshot = normalizeSnapshot({ ...firstPage, tasks, sessions: [...sessions.values()] }, sessionId)
      snapshot.cursor = snapshotCursorOf(firstPage)
      return snapshot
    }
    function snapshotIsActive(data) {
      const tasks = Array.isArray(data?.tasks) ? data.tasks : []
      return tasks.some(task => task && !(task.acknowledgedAt && ['failed', 'delivery-unknown'].includes(task.status)) && (ACTIVE.has(task.status) || task.needsAttention === true || ['failed', 'delivery-unknown'].includes(task.status)
        || ['pending', 'sending', 'unknown', 'failed'].includes(task.notificationStatus)))
    }
    // 自适应轮询：有活跃/待关注任务时 2–5 秒（不慢于用户配置）；无活跃时放慢到 30 秒（用户设得更慢则尊重）。
    function effectivePollInterval(settings, active) {
      const configured = Number(settings?.pollIntervalMs)
      const valid = Number.isFinite(configured) && configured >= 2000 && configured <= 60000
      if (active) return valid ? Math.max(2000, Math.min(5000, configured)) : 3000
      return valid ? Math.max(configured, 30000) : 30000
    }
    function useSnapshot(api, sessionId) {
      const [state, setState] = useState({ data: null, error: '', loading: true, partial: false })
      const [revision, setRevision] = useState(0)
      const dataRef = useRef(null)
      const interval = effectivePollInterval(state.data?.settings, snapshotIsActive(state.data))
      useEffect(() => {
        let alive = true
        let timer
        let failures = 0
        let hasData = Boolean(dataRef.current?.sessionId === sessionId ? dataRef.current.data : null)
        setState(old => ({ ...old, loading: !old.data }))
        function schedule(delay) {
          clearTimeout(timer)
          timer = setTimeout(tick, delay)
        }
        function backoff() {
          return failures > 0 ? Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5)) : interval
        }
        async function refresh() {
          clearTimeout(timer)
          try {
            const previous = dataRef.current?.sessionId === sessionId ? dataRef.current.data : null
            const data = await loadSnapshot(api, sessionId, !hasData ? partial => {
              hasData = true
              if (alive) setState({ data: partial, error: '', loading: false, partial: true })
            } : undefined, previous ? { previous } : undefined)
            hasData = true
            failures = 0
            if (alive) {
              dataRef.current = { sessionId, data }
              setState({ data, error: '', loading: false, partial: false })
            }
          } catch (error) {
            // 连续错误指数退避 1s→30s；保留上次成功数据，只标记错误供重试。
            failures += 1
            if (alive) setState(old => ({ ...old, error: error?.message || '暂时无法读取协作关系。', loading: false }))
          }
          if (alive) schedule(backoff())
        }
        function tick() {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { clearTimeout(timer); return }
          void refresh()
        }
        function onVisibility() {
          if (typeof document === 'undefined' || document.visibilityState === 'hidden') { clearTimeout(timer); return }
          // 可见时清掉旧 timer 并立即刷新（不等待下一个轮询周期）。
          clearTimeout(timer)
          void refresh()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void refresh()
        return () => {
          alive = false
          clearTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [api, revision, interval, sessionId])
      return { ...state, refresh: useCallback(() => setRevision(value => value + 1), []) }
    }
    function useDialogFocus(ref, close) {
      const closeRef = useRef(close)
      closeRef.current = close
      useEffect(() => {
        const previous = document.activeElement
        const root = ref.current
        if (!root) return
        const addedTabIndex = !root.hasAttribute('tabindex')
        if (addedTabIndex) root.setAttribute('tabindex', '-1')
        const controls = () => [...root.querySelectorAll('button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),a[href]')]
        controls()[0]?.focus()
        function onKey(event) {
          if (event.key === 'Escape') { event.preventDefault(); closeRef.current() }
          if (event.key !== 'Tab') return
          const items = controls()
          const first = items[0]
          const last = items.at(-1)
          if (!items.length) { event.preventDefault(); return }
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
        }
        function onFocus(event) {
          if (event.target && !root.contains(event.target)) {
            event.stopPropagation()
            root.focus()
          }
        }
        root.addEventListener('keydown', onKey)
        document.addEventListener('focusin', onFocus, true)
        return () => {
          root.removeEventListener('keydown', onKey)
          document.removeEventListener('focusin', onFocus, true)
          if (addedTabIndex) root.removeAttribute('tabindex')
          if (previous?.isConnected) previous.focus()
        }
      }, [ref])
    }
    function useBusyDialogFocus(ref, busy) {
      useEffect(() => {
        if (busy) ref.current?.focus?.()
      }, [ref, busy])
    }
    function Status({ value }) {
      const [label, tone] = statusOf(value)
      return h('span', { className: 'ty-status', 'data-tone': tone }, label)
    }
    function Button({ icon, children, className = '', ...props }) {
      return h('button', { type: 'button', className: `ty-button ${className}`, ...props }, icon && h(Icon, { name: icon }), children)
    }
    function Empty({ title, text, loading, children }) {
      return h('div', { className: `ty-empty${loading ? ' ty-loading' : ''}`, role: loading ? 'status' : undefined }, h(Icon), h('h3', null, title), h('p', null, text), children)
    }
    function Shell({ children, className = '' }) {
      const [theme] = useTheme()
      return h('div', { className: `ty-root ${className}`, 'data-theme': theme }, children)
    }
    function ThemeSwitch() {
      const [theme, cycle] = useTheme()
      return h(Button, { onClick: cycle, 'aria-label': '切换同砚主题', title: '点击切换背景风格，自动记住选择' }, '主题 · ', THEMES.find(item => item.id === theme).label)
    }
    function Header({ subtitle, children }) {
      return h('header', { className: 'ty-top' }, h('div', { className: 'ty-brand' }, h(Icon), h('div', null, h('h2', null, '同砚'), h('p', { className: 'ty-subtitle' }, subtitle))), h('div', { className: 'ty-toolbar' }, h(ThemeSwitch), children))
    }
    function filterTasks(tasks, sessions, sessionId, { current, query, filter }) {
      const needle = query.trim().toLowerCase()
      return tasks.filter(task => {
        if (filter === 'active' && !ACTIVE.has(task.status)) return false
        if (filter === 'finished' && !['completed', 'cancelled', 'stopped', 'failed'].includes(task.status)) return false
        if (filter === 'attention' && !needsAttention(task)) return false
        const participants = participantsOf(task)
        if (current && !participants.some(row => row.sessionId === sessionId)) return false
        if (!needle) return true
        const list = value => Array.isArray(value) ? value : []
        const result = task.result || {}
        const events = timelineOf(task)
        const checks = [...list(result.checks), ...events.flatMap(event => list(event.checks))]
        const values = [task.title, task.task, task.acceptance, task.repoPath, task.review?.workspace, result.summary, ...list(result.openIssues), ...list(result.changedFiles),
          ...participants.map(row => sessionName(sessions, row.sessionId)),
          ...events.flatMap(event => [event.title, event.text, ...list(event.changedFiles)]),
          ...checks.flatMap(check => typeof check === 'string' ? [check] : [check?.command, check?.status, check?.output, check?.exitCode === undefined ? undefined : String(check.exitCode)])]
        return values.some(value => typeof value === 'string' && value.toLowerCase().includes(needle))
      })
    }
    function TaskRail({ tasks, allTasks = tasks, sessions, sessionId, selected, onSelect, filters, onFilter, viewMode = 'tasks', area = 'current', pinned = [] }) {
      const groups = relationshipsOf(tasks, allTasks)
      const selectedTask = allTasks.find(task => task.id === selected)
      const rows = viewMode === 'relationships' ? groups : tasks.map(task => ({ key: task.id, task }))
      // 1.8.3：DOM 窗口化采用 50 条分页（非虚拟滚动）；列表总数仍由 data-list-count 给出，选中项由上层保存不随窗口清空。
      const RAIL_PAGE_SIZE = 50
      const [page, setPage] = useState(0)
      const pageCount = Math.max(1, Math.ceil(rows.length / RAIL_PAGE_SIZE))
      const safePage = Math.min(Math.max(0, page), pageCount - 1)
      const windowRows = rows.slice(safePage * RAIL_PAGE_SIZE, safePage * RAIL_PAGE_SIZE + RAIL_PAGE_SIZE)
      useEffect(() => {
        if (!selected) return
        const index = rows.findIndex(row => row.key === selected || row.task?.id === selected)
        if (index >= 0) setPage(Math.floor(index / RAIL_PAGE_SIZE))
      }, [selected, viewMode, area, tasks.length])
      return h('aside', { className: 'ty-rail', 'aria-label': '协作任务列表' },
        h('div', { className: 'ty-rail-heading' }, area === 'history' ? '历史档案' : area === 'pinned' ? '固定协作' : '当前协作', h('span', { className: 'ty-count', 'data-list-count': true }, rows.length)),
        h('div', { className: 'ty-filters ty-scope', role: 'group', 'aria-label': '协作范围' },
          h('button', { type: 'button', className: 'ty-filter', 'aria-pressed': !filters.current, onClick: () => onFilter({ current: false }) }, '所有会话'),
          h('button', { type: 'button', className: 'ty-filter', 'aria-pressed': filters.current, disabled: !sessionId, onClick: () => onFilter({ current: true }) }, '当前会话')),
        h('input', { className: 'ty-search', type: 'search', 'aria-label': '搜索协作任务', placeholder: area === 'history' ? '搜索全部历史与报告' : '任务、会话或工作区', value: filters.query, onChange: event => onFilter({ query: event.target.value }) }),
        h('div', { className: 'ty-filters', role: 'group', 'aria-label': '筛选任务' }, [['all', '全部'], ['active', '进行中'], ['attention', '待处理']].map(([id, label]) => h('button', { key: id, type: 'button', className: 'ty-filter', 'aria-pressed': filters.filter === id, onClick: () => onFilter({ filter: id }) }, label))),
        h('nav', { className: 'ty-task-list', 'aria-label': '选择协作任务', 'data-rail-page': String(safePage), 'data-rail-pages': String(pageCount) }, windowRows.map(row => {
          const task = row.task
          const grouped = viewMode === 'relationships'
          const latest = grouped ? row.latest : task
          const attention = grouped ? row.tasks.filter(needsAttention) : needsAttention(task) ? [task] : []
          const current = grouped ? selectedTask && relationshipKey(selectedTask) === row.key : selected === task.id
          return h('button', { key: row.key, type: 'button', className: 'ty-task' + (grouped ? ' ty-relationship' : ''), 'data-task-id': task.id, 'data-relationship-key': relationshipKey(task), 'aria-current': current ? 'true' : undefined, onClick: () => onSelect(task.id) },
            h('span', { className: 'ty-task-title' }, grouped ? sessionName(sessions, task.requesterId) + ' → ' + sessionName(sessions, task.targetSessionId) : taskTitle(task)),
            h('span', { className: 'ty-task-relation', title: grouped ? taskTitle(task) : undefined }, grouped ? (area === 'history' ? '最近任务：' : '当前任务：') + taskTitle(task) : sessionName(sessions, task.requesterId) + ' → ' + sessionName(sessions, task.targetSessionId)),
            h('span', { className: 'ty-task-meta' }, h('span', { className: 'ty-task-meta-state' }, grouped && '最近 · ', h(Status, { value: latest.status })), h('time', { dateTime: latest.updatedAt || latest.createdAt }, stamp(latest.updatedAt || latest.createdAt))),
            grouped && h('span', { className: 'ty-task-counts' }, h('span', null, '完成 ', h('strong', { 'data-completed-count': true }, row.completed), ' 次'), h('span', null, row.tasks.length, ' 项', pinned.includes(row.key) ? ' · 已固定' : '')),
            attention.length > 0 && h('span', { className: 'ty-attention' }, grouped ? attention.length + ' 项待处理' : ['pending', 'sending', 'unknown', 'failed'].includes(task.notificationStatus) ? '结果回传待处理' : '需要核实'))
        })),
        pageCount > 1 && h('div', { className: 'ty-rail-pager', role: 'group', 'aria-label': '任务列表翻页' },
          h('button', { type: 'button', className: 'ty-button ty-rail-page', 'data-rail-page-prev': true, disabled: safePage <= 0, onClick: () => setPage(safePage - 1) }, '上一页'),
          h('span', { className: 'ty-rail-pageinfo', 'data-rail-page-info': true, 'aria-live': 'polite' }, `第 ${safePage + 1} / ${pageCount} 页`),
          h('button', { type: 'button', className: 'ty-button ty-rail-page', 'data-rail-page-next': true, disabled: safePage >= pageCount - 1, onClick: () => setPage(safePage + 1) }, '下一页')),
        !tasks.length && h('p', { className: 'ty-note' }, '没有匹配的任务。', h(Button, { onClick: () => onFilter(emptyFilters) }, '清除筛选')))
    }
    function Evidence({ changedFiles, checks }) {
      const files = Array.isArray(changedFiles) ? changedFiles.filter(file => typeof file === 'string' && file) : []
      const commands = Array.isArray(checks) ? checks.filter(check => typeof check === 'string' || (check && typeof check === 'object')) : []
      if (!files.length && !commands.length) return null
      return h('div', { className: 'ty-evidence', 'aria-label': '记录证据' },
        files.length > 0 && h('div', null, h('h4', null, '变动文件'), h('ul', { className: 'ty-evidence-list' }, files.map((file, index) => h('li', { key: index }, h('code', null, file))))),
        commands.length > 0 && h('div', null, h('h4', null, '验证命令与记录'), h('ul', { className: 'ty-evidence-list' }, commands.map((check, index) => h('li', { key: index },
          typeof check === 'string' ? h('code', null, check) : h(React.Fragment, null,
            typeof check.command === 'string' && h('code', null, check.command),
            check.exitCode !== undefined && check.exitCode !== null && h('span', { className: 'ty-check-meta' }, '退出码：', String(check.exitCode)),
            typeof check.status === 'string' && h('span', { className: 'ty-check-meta' }, '状态：', check.status),
            typeof check.output === 'string' && h('pre', { className: 'ty-prose' }, check.output)))))))
    }
    function ResultDetails({ result }) {
      if (!result) return null
      return h('div', { className: 'ty-acceptance' },
        result.changedFiles?.length > 0 && h('details', null, h('summary', null, `变动文件 · ${result.changedFiles.length}`), h('ul', { className: 'ty-prose' }, result.changedFiles.map((file, index) => h('li', { key: index }, file)))),
        result.openIssues?.length > 0 && h('details', { open: true }, h('summary', null, '待处理事项'), h('ul', { className: 'ty-prose' }, result.openIssues.map((issue, index) => h('li', { key: index }, issue)))))
    }
    function TaskDetail({ task, sessions, onBack, relationTasks = [], onSelect, workflow, onSelectTask, api }) {
      const [olderEvents, setOlderEvents] = useState([])
      const [olderCursor, setOlderCursor] = useState(0)
      const [olderHasMore, setOlderHasMore] = useState(null)
      const [olderBusy, setOlderBusy] = useState(false)
      const [olderError, setOlderError] = useState('')
      useEffect(() => {
        setOlderEvents([]); setOlderCursor(0); setOlderHasMore(null); setOlderBusy(false); setOlderError('')
      }, [task?.id])
      const trimmedEvents = task && task.status === 'completed' && (task.events?.length || 0) >= 50
      async function loadOlderEvents() {
        if (olderBusy || !api?.replayTaskEvents || !task) return
        setOlderBusy(true); setOlderError('')
        try {
          const page = await api.replayTaskEvents({ taskId: task.id, after: olderCursor, limit: 100 })
          const incoming = Array.isArray(page?.events) ? page.events : []
          setOlderEvents(prev => {
            const seen = new Set([...(task.events || []).map(event => event?.id).filter(Boolean), ...prev.map(event => event?.id).filter(Boolean)])
            return [...prev, ...incoming.filter(event => event?.id && !seen.has(event.id))]
          })
          setOlderCursor(Number.isSafeInteger(page?.nextCursor) ? page.nextCursor : olderCursor + incoming.length)
          setOlderHasMore(Boolean(page?.hasMore))
        } catch (error) {
          setOlderError(error?.message || '读取完整事件失败，请重试。')
        }
        setOlderBusy(false)
      }
      if (!task) return h('main', { className: 'ty-main' }, h(Empty, { title: '把委托与回声放在一处', text: '从左侧选一项协作，查看交接、审查与修改的记录。' }))
      const events = timelineOf(olderEvents.length ? { ...task, events: [...olderEvents, ...(task.events || [])] } : task)
      return h('main', { className: 'ty-main', 'aria-label': '协作详细过程' },
        h(Button, { className: 'ty-back', icon: 'back', onClick: onBack }, '返回任务列表'),
        h(WorkflowGraph, { graph: workflow, taskId: task.id, onSelect: onSelectTask }),
        h('header', { className: 'ty-detail-header' }, h('div', { className: 'ty-detail-title' }, h('h3', null, taskTitle(task)), h('p', { className: 'ty-detail-sub' }, `建立于 ${stamp(task.createdAt, true)}`)), h(Status, { value: task.status })),
        relationTasks.length > 1 && h('section', { className: 'ty-relation-history', 'aria-label': '本协作的任务' }, h('h4', null, '本协作的任务'), h('div', { className: 'ty-relation-task-list' }, relationTasks.map(row => h('button', { key: row.id, type: 'button', className: 'ty-button', 'aria-pressed': row.id === task.id, onClick: () => onSelect(row.id) }, h('span', null, taskTitle(row)), h(Status, { value: row.status }))))),
        h('p', { className: 'ty-phase' }, '当前阶段', h('code', null, typeof task.phase === 'string' && task.phase ? task.phase : '尚未记录')),
        h('div', { className: 'ty-relation', 'aria-label': '委托关系' }, h('span', { className: 'ty-relation-label' }, '委托'), h('strong', null, sessionName(sessions, task.requesterId)), h('span', { className: 'ty-relation-arrow', 'aria-hidden': true }, '→'), h('strong', null, sessionName(sessions, task.targetSessionId))),
        h('div', { className: 'ty-section-header' }, h('h3', null, '协作过程'), h('span', null, `${events.length} 条记录`)),
        events.length ? h('ol', { className: 'ty-timeline' }, events.map(event => h('li', { key: event.id, className: 'ty-event' },
          h('div', { className: 'ty-event-meta' }, h('h4', null, event.title), h('time', { dateTime: event.at }, stamp(event.at))),
          event.sessionId && h('p', { className: 'ty-event-author' }, sessionName(sessions, event.sessionId)),
          event.text && h('div', { className: 'ty-event-detail ty-prose' }, String(event.text)),
          h(Evidence, { changedFiles: event.changedFiles, checks: event.checks })))) : h('p', { className: 'ty-note' }, '这项任务尚未记录详细过程。'),
        trimmedEvents && h('div', { className: 'ty-event-more' },
          h(Button, { type: 'button', disabled: olderBusy || olderHasMore === false, 'data-load-older-events': 'true', onClick: loadOlderEvents }, olderBusy ? '正在读取…' : olderHasMore === false ? '已加载全部公开事件' : '加载更早公开事件'),
          olderError && h('p', { className: 'ty-form-error', role: 'alert' }, olderError)),
        !task.events?.length && h('p', { className: 'ty-note' }, '以上为任务里程碑；有过程记录时会显示在这里。'),
        task.acceptance && h('details', { className: 'ty-acceptance' }, h('summary', null, '验收标准'), h('p', { className: 'ty-prose' }, task.acceptance)),
        task.result && h('section', { className: 'ty-report', 'aria-label': task.origin === 'spawn' ? '协作报告' : '审查报告' }, h('h3', null, task.origin === 'spawn' ? '协作报告' : '审查报告'), h('div', { className: 'ty-prose' }, task.result.summary || '尚未记录报告正文。'), h(Evidence, { checks: task.result.checks })),
        h(ResultDetails, { result: task.result }))
    }
    function Inspector({ task, sessions, sessionId, canAct, onAction, navigate, onPin, pinned, pinBusy, onRedelegate, workflow, onSelectTask }) {
      if (!task) return null
      const participants = participantsOf(task)
      const mine = task.requesterId === sessionId
      const recoverable = ['delivery-unknown', 'failed'].includes(task.status)
      const currentDeliveryError = ['delivery-unknown', 'failed'].includes(task.status) ? (typeof task.deliveryError === 'string' ? task.deliveryError : task.deliveryError?.message || '') : ''
      const notificationError = ['pending', 'unknown', 'failed'].includes(task.notificationStatus) ? task.notificationError : ''
      const hasNotificationTurn = (typeof task.notificationTurn === 'number' && Number.isFinite(task.notificationTurn)) || (typeof task.notificationTurn === 'string' && task.notificationTurn.trim())
      const notification = task.notificationStatus === 'sent' && task.notificationTarget === 'next-step' ? '已送入来源下一步队列（待来源处理）' : task.notificationStatus === 'sent' && task.notificationTarget === 'next-turn' ? '已送入来源下一轮队列（待来源处理）' : ({
        pending: '结果已保存/待自动回传', sending: '正在自动回传', failed: '结果回传失败',
        sent: '已送入来源（待来源处理）', consumed: '来源已取出通知（待处理）', unknown: '回传待核实',
      })[task.notificationStatus] || '尚未记录'
      return h('aside', { className: 'ty-inspector', 'aria-label': '参与会话与操作' },
        h(WorkflowGraph, { graph: workflow, taskId: task.id, compact: true, onSelect: onSelectTask }),
        h('section', null, h('h3', null, '参与会话'), participants.map(row => h('div', { key: row.sessionId, className: 'ty-person' },
          h('span', { className: 'ty-avatar', 'aria-hidden': true }, row.role === 'requester' ? '委' : row.role === 'collaborator' ? '协' : '审'),
          h('div', { className: 'ty-person-info' }, h('span', { className: 'ty-person-name' }, sessionName(sessions, row.sessionId)), h('span', { className: 'ty-person-role' }, ({ requester: '发起会话', reviewer: '审查会话', collaborator: '协作会话', editor: '修改会话' }[row.role] || '参与会话'), row.sessionId === sessionId ? ' · 当前' : '', row.status ? ` · ${statusOf(row.status)[0]}` : '')),
          navigate && h(Button, { 'aria-label': `打开${sessionName(sessions, row.sessionId)}`, onClick: () => navigate(row.sessionId) }, '打开')))),
        h('section', null, h('h3', null, '工作区与状态'), h('dl', { className: 'ty-facts' },
          h('dt', null, '任务工作区'), h('dd', null, task.repoPath || '尚未指定'),
          task.origin === 'spawn' && h(React.Fragment, null,
            h('dt', null, '协作角色'), h('dd', null, task.collabRoleId ? `${task.roleLabel || task.collabRoleId}（${task.collabRoleId}）` : '未标角色'),
            h('dt', null, '来源'), h('dd', null, '同砚新协作'),
            h('dt', null, '访问模式'), h('dd', null, task.accessMode === 'write' ? '范围内可写' : '只读'),
            h('dt', null, '写入范围'), h('dd', null, task.accessMode === 'write' ? (Array.isArray(task.writeScopes) && task.writeScopes.length ? task.writeScopes.join('、') : '未记录') : '无'),
            h('dt', null, '生效预设'), h('dd', null, h('code', null, task.agentPresetId || '尚未记录'))),
          task.origin !== 'spawn' && h(React.Fragment, null,
            h('dt', null, '审查工作区'), h('dd', null, task.review?.workspace || task.reviewWorkspace || '尚未记录'),
            h('dt', null, '选择原因'), h('dd', null, task.review?.workspaceReason || '尚未记录'),
            h('dt', null, '审查供应商'), h('dd', null, task.review?.provider || '尚未记录'),
            h('dt', null, '审查模型'), h('dd', null, task.review?.model || '尚未记录'),
            h('dt', null, '思考深度'), h('dd', null, task.review?.reasoningEffort || '尚未记录'),
            h('dt', null, '回退原因'), h('dd', null, task.review?.fallbackReason || '尚未记录'),
            h('dt', null, '审查预设'), h('dd', null, h('code', null, task.review?.preset || '尚未记录'))),
          h('dt', null, '当前阶段'), h('dd', null, typeof task.phase === 'string' && task.phase ? task.phase : '尚未记录'),
          h('dt', null, '当前状态'), h('dd', null, h(Status, { value: task.status })),
          task.roleTag && h('dt', null, '角色标签'), task.roleTag && h('dd', null, h('code', null, task.roleTag)),
          task.modelRoute && h('dt', null, '模型路由'), task.modelRoute && h('dd', null, h('code', null, `${task.modelRoute.provider || '?'}/${task.modelRoute.model || '?'}${task.modelRoute.reasoningEffort ? ` (${task.modelRoute.reasoningEffort})` : ''}`)),
          h('dt', null, '来源回传'), h('dd', { 'data-notification-status': task.notificationStatus || 'none', ...(notificationError ? { role: 'alert', className: 'ty-form-error' } : {}) }, notification, notificationError && h('span', null, notificationError), hasNotificationTurn && h('span', null, `来源轮次：${task.notificationTurn}`), task.notificationConsumedAt && h('span', null, `取出时间：${stamp(task.notificationConsumedAt, true)}`)),
           currentDeliveryError && h(React.Fragment, null, h('dt', null, '当前交接错误'), h('dd', { role: 'alert', className: 'ty-form-error', 'data-current-delivery-error': true }, currentDeliveryError)),
           task.acknowledgedAt && h(React.Fragment, null, h('dt', null, '异常处理'), h('dd', { 'data-acknowledged-at': task.acknowledgedAt }, `已标记为已处理 · ${stamp(task.acknowledgedAt, true)}（移入历史档案，任务与事件未删除）`)),
           task.queuePosition > 0 && h(React.Fragment, null, h('dt', null, '审查对话队列'), h('dd', null, `第 ${task.queuePosition} 位`)),
          h('dt', null, '最近更新'), h('dd', null, stamp(task.updatedAt, true)),
          h('dt', null, '任务编号'), h('dd', null, task.id))),
        h('section', null, h('h3', null, '协作与任务'),
          onPin && sessionId && (mine || pinned) && h('div', { className: 'ty-actions' }, h(Button, { icon: 'pin', disabled: pinBusy, 'aria-pressed': Boolean(pinned), onClick: onPin }, pinBusy ? '正在保存固定…' : pinned ? '取消固定' : '固定协作')),
          pinned && h('p', { className: 'ty-note' }, '长期固定；此协作不会自动归档。'),
          onRedelegate && h('div', { className: 'ty-actions' }, h(Button, { icon: 'plus', onClick: onRedelegate }, '再委派')),
          canAct && mine && task.status === 'queued' && h('div', { className: 'ty-actions' }, h(Button, { className: 'ty-button-danger', onClick: () => onAction('cancel') }, '取消排队')),
          canAct && mine && recoverable && h('div', { className: 'ty-actions' }, h(Button, { onClick: () => onAction('retry') }, '核实后重新交接'), h(Button, { className: 'ty-button-danger', onClick: () => onAction('abandon') }, '核实后结束委托')),
          canAct && mine && recoverable && !task.acknowledgedAt && h('div', { className: 'ty-actions' }, h(Button, { 'data-acknowledge': 'true', 'aria-label': '标记已处理：移入历史档案，不删除任务与事件', title: '移入历史档案，不删除任务与事件', onClick: () => onAction('acknowledge') }, '标记已处理')),
          h('p', { className: 'ty-note' }, !canAct ? '此连接尚未开放任务操作。' : !mine ? '任务操作由发起会话管理。' : recoverable ? (task.acknowledgedAt ? '已标记为已处理并移入历史档案；任务、结果与事件均未删除。' : '先检查协作会话和仓库，确认没有仍在执行的任务。') : task.status === 'queued' ? '取消将移出该审查对话的队列。' : ACTIVE.has(task.status) ? '当前任务状态见上方；完成后可查看回传记录。' : ['completed', 'cancelled', 'stopped', 'failed'].includes(task.status) ? '本次协作已结束。' : '任务状态未知，请刷新核对。')))
    }
    function workspaceLabel(workspace) {
      if (!workspace) return '工作区元数据未记录'
      if (workspace.kind === 'unassigned') return `${workspace.title || '未分配工作区'}（未登记）`
      return `${workspace.title || '未命名工作区'} · ${workspace.path || '路径未记录'}`
    }
    function sessionState(session) {
      if (session?.archived) return session.selectable ? '已归档（委派时恢复）' : '已归档'
      return ({ running: '忙碌', idle: '空闲', inactive: '未运行' })[session?.status] || '状态未知'
    }
    function sessionReason(session, sourceId, target = false) {
      if (!session) return '请选择对话'
      if (target && session.id === sourceId) return '不能选择被审对话本身'
      if (!target && session.archived) return '已归档会话不能作为被审来源'
      if (!session.selectable) return session.unavailableReason || '此对话当前不可选'
      if (target && session.status === 'running') return '目标正在忙碌，请稍后刷新'
      if (target && !['idle', 'inactive'].includes(session.status)) return '目标状态未知，请刷新核对'
      return ''
    }
    function CreateCollaboration({ api, sessionId, onClose, onCreated, initialTask }) {
      const pendingState = readPendingCollab()
      const restored = pendingState.state === 'pending' ? pendingState.payload : null
      const pendingError = pendingState.state === 'error' ? pendingState.error : ''
      const seed = initialTask?.origin === 'spawn' ? initialTask : null
      const source = restored || seed
      const [pendingRequest, setPendingRequest] = useState(restored)
      const pendingRequestRef = useRef(restored)
      const [form, setForm] = useState(() => source ? {
        collabRoleId: source.collabRoleId || 'review',
        task: source.task || source.title || '',
        acceptance: source.acceptance || '',
        repoPath: source.repoPath || '',
        accessMode: source.accessMode || collabRoleOption(source.collabRoleId).defaultAccessMode,
        writeScopes: (source.writeScopes || []).join('\n'),
        roleTag: source.roleTag || source.delegateRoleTag || '',
        modelRoute: source.modelRoute,
      } : { collabRoleId: 'review', task: '', acceptance: '', repoPath: '', accessMode: 'read', writeScopes: '', roleTag: '', modelRoute: undefined })
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [confirming, setConfirming] = useState(Boolean(restored))
      const [roleOptions, setRoleOptions] = useState(COLLAB_ROLE_OPTIONS)
      const [roleListError, setRoleListError] = useState('')
      const ref = useRef(null)
      const requestId = useRef(restored?.requestId || globalThis.crypto?.randomUUID?.() || `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      const locked = Boolean(pendingRequest || restored || pendingError)
      const close = useCallback(() => { if (!busy) onClose() }, [busy, onClose])
      useDialogFocus(ref, close)
      useBusyDialogFocus(ref, busy)
      function applyRoleList(value) {
        setRoleOptions(mergeRoleOptions(value?.roles))
        setRoleListError('')
      }
      function loadRoleOptions() {
        if (typeof api.listCollabRoles !== 'function') return
        setRoleListError('')
        api.listCollabRoles().then(value => applyRoleList(value)).catch(err => {
          setRoleListError(err?.message || '自定义角色列表读取失败。')
        })
      }
      useEffect(() => {
        if (typeof api.listCollabRoles !== 'function') return
        let alive = true
        setRoleListError('')
        api.listCollabRoles().then(value => { if (alive) applyRoleList(value) }).catch(err => {
          if (alive) setRoleListError(err?.message || '自定义角色列表读取失败。')
        })
        return () => { alive = false }
      }, [api])
      const roleOption = collabRoleOption(form.collabRoleId, roleOptions)
      const scopes = form.writeScopes.split(/[\n,，]/).map(value => value.trim()).filter(Boolean)
      const write = form.accessMode === 'write'
      const explicitOverride = form.accessMode !== roleOption.defaultAccessMode
      function rereadPending() {
        const pending = readPendingCollab()
        if (pending.state === 'pending') {
          const payload = pending.payload
          pendingRequestRef.current = payload
          requestId.current = payload.requestId
          setPendingRequest(payload)
          const role = collabRoleOption(payload.collabRoleId, roleOptions)
          setForm({
            collabRoleId: payload.collabRoleId, task: payload.task, acceptance: payload.acceptance,
            repoPath: payload.repoPath || '', accessMode: payload.accessMode || role.defaultAccessMode,
            writeScopes: (payload.writeScopes || []).join('\n'),
            roleTag: payload.roleTag || payload.delegateRoleTag || '', modelRoute: payload.modelRoute,
          })
          setConfirming(true)
          setError('')
        } else if (pending.state === 'error') setError(pending.error)
      }
      function update(key, value) { setForm(old => ({ ...old, [key]: value })); setError('') }
      function chooseRole(value) {
        const role = collabRoleOption(value, roleOptions)
        setError('')
        setForm(old => ({
          ...old,
          collabRoleId: role.id,
          accessMode: role.defaultAccessMode,
          repoPath: role.repoPath || '',
          writeScopes: Array.isArray(role.suggestedWriteScopes) ? role.suggestedWriteScopes.join('\n') : '',
        }))
      }
      function validForm() {
        if (!form.task.trim() || !form.acceptance.trim()) return '请填写协作任务和验收标准。'
        if (write && !form.repoPath.trim()) return 'write 必须填写仓库绝对路径 repoPath。'
        if (write && !/^(?:[a-z]:[\\/]|[\\/])/i.test(form.repoPath.trim())) return 'write 的 repoPath 必须是绝对路径。'
        if (write && !scopes.length) return 'write 必须填写至少一个合法的相对 writeScopes。'
        if (write && scopes.length > 50) return 'writeScopes 最多 50 项。'
        if (write && scopes.some(scope => scope.length > 1024)) return '单个 writeScope 最长 1024 字符。'
        if (write && scopes.some(invalidWriteScope)) return 'writeScopes 必须是 repoPath 下的规范化相对路径，不能是绝对路径、包含 ..、冒号或受保护的共享配置/仓库元数据。'
        return ''
      }
      async function submit(event) {
        event.preventDefault()
        if (busy) return
        if (pendingError) { setError(pendingError); return }
        if (!locked && !confirming) {
          const problem = validForm()
          if (problem) { setError(problem); return }
          setConfirming(true)
          return
        }
        if (!locked) {
          const problem = validForm()
          if (problem) { setError(problem); return }
        }
        setBusy(true); setError('')
        let payload = pendingRequestRef.current
        try {
          if (!payload) {
            const repoPath = form.repoPath.trim()
            payload = {
              origin: 'spawn',
              sourceSessionId: sessionId,
              collabRoleId: form.collabRoleId,
              task: form.task.trim(),
              acceptance: form.acceptance.trim(),
              ...(repoPath ? { repoPath } : {}),
              accessMode: form.accessMode,
              ...(write ? { writeScopes: scopes } : {}),
              ...(form.roleTag ? { roleTag: form.roleTag } : {}),
              ...(form.modelRoute ? { modelRoute: form.modelRoute } : {}),
              requestId: requestId.current,
            }
            if (!savePendingCollab(payload)) throw new Error('浏览器无法保存本次请求核查信息，因此未发送协作请求。')
            pendingRequestRef.current = payload
            setPendingRequest(payload)
          }
          const requestPayload = { ...payload }
          delete requestPayload.origin
          const result = await api.spawn(requestPayload)
          if (typeof result.taskId !== 'string' || !result.taskId.trim()) throw new Error('尚未收到有效 taskId；原请求已保留，请使用同一请求核查。')
          clearPendingCollab(payload.requestId)
          pendingRequestRef.current = null
          setPendingRequest(null)
          const role = collabRoleOption(payload.collabRoleId, roleOptions)
          const title = `${role.titlePrefix || `同砚·${role.label}：`}${payload.task.trim().split(/\r?\n/)[0].slice(0, 80)}`
          onCreated({
            ...result,
            requesterId: payload.sourceSessionId,
            task: result.task || {
              id: result.taskId, title, task: payload.task, acceptance: payload.acceptance,
              requesterId: payload.sourceSessionId, targetSessionId: result.targetSessionId || result.sessionId || '',
              repoPath: payload.repoPath, status: result.status, origin: 'spawn', collabRoleId: payload.collabRoleId,
              roleLabel: role.label, accessMode: payload.accessMode, writeScopes: payload.writeScopes || [],
              ...(payload.roleTag ? { roleTag: payload.roleTag } : {}),
              ...(payload.modelRoute ? { modelRoute: payload.modelRoute } : {}),
              createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
            },
          })
        } catch (err) {
          if (['invalid-input', 'source-unavailable', 'conflict'].includes(err?.code)) {
            if (payload) clearPendingCollab(payload.requestId)
            pendingRequestRef.current = null
            setPendingRequest(null)
            setConfirming(false)
            requestId.current = globalThis.crypto?.randomUUID?.() || `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`
            setError(`${err?.message || '请求未通过校验。'} 未创建协作会话，可修改后重新发起。`)
          } else {
            setError(`${err?.message || '没有收到回执，请核查原协作请求。'} 原请求和请求键已保留；重试将使用相同内容。`)
          }
          setBusy(false)
        }
      }
      return h('div', { className: 'ty-dialog-backdrop' }, h('section', { ref, tabIndex: -1, className: 'ty-dialog ty-create-dialog', role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'ty-collab-create-title' },
        h('h3', { id: 'ty-collab-create-title' }, pendingError ? '待核查协作请求不可读取' : locked ? '协作状态待核实' : confirming ? '确认发起协作' : '发起协作'),
        h('p', null, pendingError ? '为避免重复发送，本次已停止协作请求。' : locked ? '上次没有收到明确 taskId。原请求已保存在当前标签页，字段已锁定。' : '选择协作角色并创建新的独立协作会话；旧“发起审查”入口仍然保留。'),
        h('form', { className: 'ty-form', onSubmit: submit },
          pendingError && h('div', { role: 'alert', className: 'ty-form-error' }, pendingError, h(Button, { disabled: busy, onClick: rereadPending }, '重读待核查请求')),
          confirming ? h('section', { className: 'ty-review-summary' }, h('h4', null, '协作任务'), h('p', { className: 'ty-prose' }, form.task.trim()), h('h4', null, '验收标准'), h('p', { className: 'ty-prose' }, form.acceptance.trim()), h('p', { className: 'ty-prose' }, `角色：${roleOption.label}（${form.collabRoleId}）；访问模式：${write ? '可写' : '只读'}${write ? `；写入范围：${scopes.join('、')}` : ''}${form.repoPath.trim() ? `；仓库：${form.repoPath.trim()}` : ''}${form.roleTag ? `；角色标签：${form.roleTag}` : ''}${form.modelRoute ? `；模型：${form.modelRoute.provider || '?'}/${form.modelRoute.model || '?'}${form.modelRoute.reasoningEffort ? `（${form.modelRoute.reasoningEffort}）` : ''}` : ''}`)) : h(React.Fragment, null,
            h('label', null, '协作角色', h('select', { id: 'ty-collab-role', value: form.collabRoleId, disabled: busy || locked, onChange: event => chooseRole(event.target.value) }, roleOptions.map(row => h('option', { key: row.id, value: row.id }, `${row.label}（${row.id}）`)))),
            roleListError && h('p', { className: 'ty-form-error', role: 'alert' }, `${roleListError} 当前仅显示内置角色，自定义角色可能未加载。`, h(Button, { disabled: busy || locked, onClick: loadRoleOptions }, '重试加载角色')),
            h('p', { className: 'ty-note' }, roleOption.hint),
            h('label', null, '协作任务', h('textarea', { id: 'ty-collab-task', required: true, maxLength: 24000, value: form.task, disabled: busy || locked, onChange: event => update('task', event.target.value), placeholder: '说明需要审查、实现或调研的范围与关注点' })),
            h('label', null, '验收标准', h('textarea', { id: 'ty-collab-acceptance', required: true, maxLength: 24000, value: form.acceptance, disabled: busy || locked, onChange: event => update('acceptance', event.target.value), placeholder: '例如：指出可复现问题并附文件位置、验证命令，或说明完成的改动与实测结果' })),
            h('label', null, '访问模式', h('select', { id: 'ty-collab-access', value: form.accessMode, disabled: busy || locked, onChange: event => update('accessMode', event.target.value) }, h('option', { value: 'read' }, '只读（read）'), h('option', { value: 'write' }, '可写（write，需显式仓库与写入范围）'))),
            h('p', { className: 'ty-note' }, explicitOverride ? `已偏离角色默认权限（默认 ${roleOption.defaultAccessMode}）；显式任务权限优先，但 write 仍须合法 repoPath/writeScopes，不继承会话运行时权限预设。` : `角色只提供默认值，任务显式权限决定最终授权。`),
            write && h('p', { className: 'ty-form-error' }, form.collabRoleId === 'review' ? '显式 write 的 review 会偏离独立审查性；仍按 writeScopes 授权且不继承会话运行时权限预设。' : form.collabRoleId === 'research' ? '显式 write 的 research 会偏离只读调研；仍按 writeScopes 授权。' : form.collabRoleId === 'verify' ? '显式 write 的 verify 可修改授权范围内的必要测试/文件；仍按 writeScopes 授权且不自动 commit/push。' : ''),
            !write && form.collabRoleId === 'docs' && h('p', { className: 'ty-form-error' }, '显式 read 的 docs 会偏离默认写文档；仍按只读执行。'),
            h('label', null, write ? '任务仓库（write 必填，绝对路径）' : '任务仓库（可选，绝对路径）', h('input', { id: 'ty-collab-repo', value: form.repoPath, disabled: busy || locked, onChange: event => update('repoPath', event.target.value), placeholder: write ? '例如 D:\\repo' : '留空时按被协作会话的工作目录解析' })),
            write && h('label', null, '写入范围（每行或逗号一个，相对于 repoPath）', h('textarea', { id: 'ty-collab-scopes', value: form.writeScopes, disabled: busy || locked, onChange: event => update('writeScopes', event.target.value), placeholder: '例如：src\n docs' })),
            h('p', { className: 'ty-note' }, '新会话标题使用“同砚·<角色>：”。develop 默认 write，review/research 默认 read；任何角色显式 write+合法范围都可用。')),
          error && h('p', { className: 'ty-form-error', role: 'alert' }, error),
          h('div', { className: 'ty-savebar' }, h(Button, { disabled: busy, onClick: close }, '关闭'), confirming && !locked && h(Button, { disabled: busy, onClick: () => { setConfirming(false); setError('') } }, '返回修改'), h(Button, { type: 'submit', className: 'ty-button-primary', disabled: busy || Boolean(pendingError) }, busy ? '正在核查…' : locked ? '使用原请求键重试核查' : confirming ? '确认创建协作会话' : '核对发起协作')))))
    }
    function CreateReview({ api, sessionId, onClose, onCreated, initialTask }) {
      const pendingState = readPendingReview()
      const restoredReview = pendingState.state === 'pending' ? pendingState.payload : null
      const pendingError = pendingState.state === 'error' ? pendingState.error : ''
      const [pendingRequest, setPendingRequest] = useState(restoredReview)
      const pendingRequestRef = useRef(restoredReview)
      const [form, setForm] = useState(() => restoredReview ? { task: restoredReview.task, acceptance: restoredReview.acceptance, repoPath: restoredReview.repoPath || '' } : { task: initialTask?.task || initialTask?.title || '', acceptance: initialTask?.acceptance || '', repoPath: initialTask?.repoPath || '' })
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [catalog, setCatalog] = useState({ data: null, loading: true, error: '' })
      const [selection, setSelection] = useState(() => ({ sourceWorkspaceId: '', sourceSessionId: restoredReview?.sourceSessionId || initialTask?.requesterId || sessionId || '', targetMode: (restoredReview?.targetSessionId || initialTask?.targetSessionId) ? 'existing' : 'new', targetWorkspaceId: '', targetSessionId: restoredReview?.targetSessionId || initialTask?.targetSessionId || '' }))
      const [revision, reload] = useState(0)
      const [confirming, setConfirming] = useState(Boolean(restoredReview))
      const ref = useRef(null)
      const requestId = useRef(restoredReview?.requestId || globalThis.crypto?.randomUUID?.() || `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      const close = useCallback(() => { if (!busy) onClose() }, [busy, onClose])
      useDialogFocus(ref, close)
      useBusyDialogFocus(ref, busy)
      useEffect(() => {
        let alive = true
        setCatalog(old => ({ ...old, loading: true, error: '' }))
        api.getSessionCatalog().then(data => {
          if (!alive) return
          setCatalog({ data, loading: false, error: '' })
          setSelection(old => {
            const source = data.sessions.find(row => row.id === old.sourceSessionId)
            const target = data.sessions.find(row => row.id === old.targetSessionId)
            const sourceWorkspaceId = source?.workspaceId || (data.workspaces.some(row => row.id === old.sourceWorkspaceId) ? old.sourceWorkspaceId : '')
            const targetWorkspaceId = target?.workspaceId || (data.workspaces.some(row => row.id === old.targetWorkspaceId) ? old.targetWorkspaceId : sourceWorkspaceId)
            return {
              ...old, sourceWorkspaceId,
              sourceSessionId: source?.id || restoredReview?.sourceSessionId || '',
              targetWorkspaceId,
              targetSessionId: restoredReview?.targetSessionId || (target && !sessionReason(target, source?.id, true) ? target.id : ''),
            }
          })
        }).catch(err => { if (alive) setCatalog(old => ({ ...old, loading: false, error: err?.message || '无法读取工作区与对话目录。' })) })
        return () => { alive = false }
      }, [api, revision])
      const workspaces = catalog.data?.workspaces || []
      const sessions = catalog.data?.sessions || []
      const sourceWorkspace = workspaces.find(row => row.id === selection.sourceWorkspaceId)
      const targetWorkspace = workspaces.find(row => row.id === selection.targetWorkspaceId)
      const source = sessions.find(row => row.id === selection.sourceSessionId && row.workspaceId === selection.sourceWorkspaceId)
      const target = sessions.find(row => row.id === selection.targetSessionId && row.workspaceId === selection.targetWorkspaceId)
      const sourceSessions = sessions.filter(row => row.workspaceId === selection.sourceWorkspaceId)
      const targetSessions = sessions.filter(row => row.workspaceId === selection.targetWorkspaceId)
      const existing = selection.targetMode === 'existing'
      const locked = Boolean(pendingRequest || restoredReview || pendingError)
      const ready = locked || (!catalog.loading && !catalog.error && sourceWorkspace && !sessionReason(source) && (!existing || (targetWorkspace && !sessionReason(target, source?.id, true))))
      const codeDirectory = form.repoPath.trim() || source?.cwd || restoredReview?.repoPath || '按被审对话 source.cwd'
      function rereadPendingReview() {
        const pending = readPendingReview()
        if (pending.state === 'pending') {
          const payload = pending.payload
          pendingRequestRef.current = payload
          requestId.current = payload.requestId
          setPendingRequest(payload)
          setForm({ task: payload.task, acceptance: payload.acceptance, repoPath: payload.repoPath || '' })
          const source = sessions.find(row => row.id === payload.sourceSessionId)
          const target = sessions.find(row => row.id === payload.targetSessionId)
          setSelection({ sourceSessionId: payload.sourceSessionId, sourceWorkspaceId: source?.workspaceId || '', targetMode: payload.targetSessionId ? 'existing' : 'new', targetSessionId: payload.targetSessionId || '', targetWorkspaceId: target?.workspaceId || source?.workspaceId || '' })
          setConfirming(true)
          setError('')
        } else if (pending.state === 'error') setError(pending.error)
        reload(value => value + 1)
      }
      function update(key, value) { setForm(old => ({ ...old, [key]: value })); setError('') }
      function choose(key, value) {
        setError('')
        setSelection(old => {
          const next = { ...old, [key]: value }
          if (key === 'sourceWorkspaceId') { next.sourceSessionId = sessions.find(row => row.workspaceId === value && !sessionReason(row))?.id || ''; next.targetWorkspaceId = value }
          if (key === 'targetWorkspaceId') next.targetSessionId = ''
          if (next.sourceSessionId === next.targetSessionId) next.targetSessionId = ''
          return next
        })
      }
      function sessionOptions(rows, isTarget) {
        return rows.map(row => {
          const reason = sessionReason(row, source?.id, isTarget)
          return h('option', { key: row.id, value: row.id, disabled: Boolean(reason) }, `${row.title || '未命名对话'}${row.id === sessionId ? '（当前会话）' : ''} · ${sessionState(row)} · ${row.cwd || '路径未记录'}${reason ? ` · 不可选：${reason}` : ''}`)
        })
      }
      const summary = h('section', { className: 'ty-review-summary', 'aria-label': '审查双方与交接方式' }, h('h4', null, confirming ? '请核对交接双方' : '本次交接'),
        h('dl', { className: 'ty-facts' }, h('dt', null, '被审对话'), h('dd', { 'data-review-source': true }, source ? h(React.Fragment, null, h('strong', null, source.title || '未命名对话'), ` · ${sessionState(source)}`, h('span', { 'data-review-source-workspace': true }, `对话所属工作区：${workspaceLabel(sourceWorkspace)}`), h('span', null, `源对话cwd（实际工作目录）：${source.cwd || '未记录'}`), h('span', { 'data-review-source-code-directory': true }, `被审代码目录：${codeDirectory}`), sessionReason(source) && h('span', { className: 'ty-form-error' }, sessionReason(source))) : restoredReview ? h(React.Fragment, null, h('strong', null, restoredReview.sourceSessionId), h('span', { 'data-review-source-code-directory': true }, `被审代码目录：${codeDirectory}`)) : '尚未选择被审对话'),
          h('dt', null, '审查方式'), h('dd', null, existing ? '选择已有审查对话' : '自动新建审查对话'),
          h('dt', null, '审查对话'), h('dd', { 'data-review-target': true }, existing ? target ? h(React.Fragment, null, h('strong', null, target.title || '未命名对话'), ` · ${sessionState(target)}`, h('span', { 'data-review-target-workspace': true }, `对话所属工作区：${workspaceLabel(targetWorkspace)}`), h('span', { 'data-review-target-cwd': true }, `目标对话cwd（该会话工作目录）：${target.cwd || '未记录'}`)) : restoredReview?.targetSessionId ? h(React.Fragment, null, h('strong', null, restoredReview.targetSessionId), h('span', null, '已有审查会话；工作区元数据暂不可用')) : '尚未选择审查对话' : h(React.Fragment, null, '新建独立审查对话', h('span', { 'data-review-target-workspace': true }, `对话所属工作区：${workspaceLabel(sourceWorkspace)}`), h('span', null, '审查预设：跟随同砚设置（默认 dsh-stack）')))),
        h('p', { className: 'ty-note' }, existing ? '被审代码目录默认使用source.cwd；留空会省略repoPath。目标对话沿用该会话自身的工作区归属和cwd，不会更改其配置。' : '被审代码目录默认使用source.cwd；仓库字段留空会省略repoPath。新建审查对话跟随来源会话所属工作区，审查预设跟随同砚设置（默认 dsh-stack，宿主没有时退化 standard）。'))
      async function submit(event) {
        event.preventDefault()
        if (busy) return
        if (pendingError) { setError(pendingError); return }
        if (!locked && !ready) { setError('请从已加载的目录选择有效的被审对话和审查对话。'); return }
        if (!locked && (!form.task.trim() || !form.acceptance.trim())) { setError('请填写审查任务和验收标准。'); return }
        if (!locked && !confirming) { setConfirming(true); return }
        setBusy(true); setError('')
        let payload = pendingRequestRef.current
        try {
          if (!payload) {
            const repoPath = form.repoPath.trim()
            payload = {
              sourceSessionId: source.id,
              task: form.task.trim(),
              acceptance: form.acceptance.trim(),
              ...(repoPath ? { repoPath } : {}),
              ...(existing ? { targetSessionId: target.id } : {}),
              requestId: requestId.current,
            }
            if (!savePendingReview(payload)) throw new Error('浏览器无法保存本次请求核查信息，因此未发送委托。')
            pendingRequestRef.current = payload
            setPendingRequest(payload)
          }
          const result = await api.createReview(payload)
          if (typeof result.taskId !== 'string' || !result.taskId.trim()) throw new Error('尚未收到有效taskId；原请求已保留，请使用同一请求核查。')
          clearPendingReview(payload.requestId)
          pendingRequestRef.current = null
          setPendingRequest(null)
          onCreated({ ...result, requesterId: payload.sourceSessionId, task: result.task || { id: result.taskId, title: payload.task.trim().slice(0, 80), task: payload.task, acceptance: payload.acceptance, requesterId: payload.sourceSessionId, targetSessionId: payload.targetSessionId, repoPath: payload.repoPath, status: result.status, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } })
        } catch (err) {
          setError(`${err?.message || '没有收到回执，请核查原委托。'} 原请求和请求键已保留；重试将使用相同内容。`)
          setBusy(false)
        }
      }
      return h('div', { className: 'ty-dialog-backdrop' }, h('section', { ref, tabIndex: -1, className: 'ty-dialog ty-create-dialog', role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'ty-create-title' },
        h('h3', { id: 'ty-create-title' }, pendingError ? '待核查请求不可读取' : locked ? '委托状态待核实' : confirming ? '确认审查委托' : '发起审查'), h('p', null, pendingError ? '为避免重复发送，本次已停止委托操作。' : locked ? '上次没有收到明确taskId。原请求已保存在当前标签页，字段已锁定。' : '选择被审对话与接手审查的对话，过程和结果会回到同砚。'),
        h('form', { className: 'ty-form', onSubmit: submit },
          confirming ? h('section', { className: 'ty-review-summary' }, h('h4', null, '审查任务'), h('p', { className: 'ty-prose' }, form.task.trim()), h('h4', null, '验收标准'), h('p', { className: 'ty-prose' }, form.acceptance.trim()), form.repoPath.trim() && h('p', { className: 'ty-prose' }, `任务仓库：${form.repoPath.trim()}`)) : h(React.Fragment, null,
            h('label', null, '审查任务', h('textarea', { required: true, maxLength: 24000, value: form.task, disabled: busy || locked, onChange: event => update('task', event.target.value), placeholder: '说明需要审查的范围与关注点' })),
            h('label', null, '验收标准', h('textarea', { required: true, maxLength: 24000, value: form.acceptance, disabled: busy || locked, onChange: event => update('acceptance', event.target.value), placeholder: '例如：指出可复现问题，附文件位置和验证命令' })),
            h('div', { className: 'ty-catalog-heading' }, h('h4', null, '从全部工作区选择对话'), h(Button, { disabled: busy || catalog.loading, onClick: () => reload(value => value + 1) }, '刷新对话目录')),
            catalog.loading && h('p', { role: 'status', className: 'ty-note' }, '正在读取全部工作区与对话…'),
            pendingError && h('div', { role: 'alert', className: 'ty-form-error' }, pendingError, h(Button, { disabled: busy, onClick: rereadPendingReview }, '重读待核查请求')),
            catalog.error && h('div', { role: 'alert', className: 'ty-form-error' }, catalog.error, h(Button, { disabled: busy || catalog.loading, onClick: () => reload(value => value + 1) }, '重试加载目录')),
            !catalog.loading && !catalog.error && !workspaces.length && h('p', { className: 'ty-note' }, '还没有可用工作区，请在宿主添加工作区后刷新目录。'),
            h('div', { className: 'ty-review-selectors' },
              h('fieldset', null, h('legend', null, '被审对话 · 来源'),
                h('label', { htmlFor: 'ty-source-workspace' }, '来源工作区'), h('select', { id: 'ty-source-workspace', value: selection.sourceWorkspaceId, disabled: busy || locked || catalog.loading || Boolean(catalog.error), onChange: event => choose('sourceWorkspaceId', event.target.value) }, h('option', { value: '' }, '选择来源工作区'), workspaces.map(row => h('option', { key: row.id, value: row.id }, workspaceLabel(row)))),
                h('label', { htmlFor: 'ty-source-session' }, '被审对话'), h('select', { id: 'ty-source-session', value: selection.sourceSessionId, disabled: busy || locked || catalog.loading || Boolean(catalog.error) || !sourceSessions.length, onChange: event => choose('sourceSessionId', event.target.value) }, h('option', { value: '' }, '选择被审对话'), sessionOptions(sourceSessions, false)),
                sourceWorkspace && h('p', { className: 'ty-note' }, workspaceLabel(sourceWorkspace)),
                sourceWorkspace && !sourceSessions.length && h('p', { className: 'ty-note' }, '此工作区没有对话，请选择其他工作区。')),
              h('fieldset', null, h('legend', null, '审查对话 · 目标'),
                h('label', { htmlFor: 'ty-target-mode' }, '审查对话方式'), h('select', { id: 'ty-target-mode', value: selection.targetMode, disabled: busy || locked, onChange: event => choose('targetMode', event.target.value) }, h('option', { value: 'new' }, '自动新建审查对话'), h('option', { value: 'existing' }, '选择已有审查对话')),
                existing ? h(React.Fragment, null,
                  h('label', { htmlFor: 'ty-target-workspace' }, '目标工作区'), h('select', { id: 'ty-target-workspace', value: selection.targetWorkspaceId, disabled: busy || locked || catalog.loading || Boolean(catalog.error), onChange: event => choose('targetWorkspaceId', event.target.value) }, h('option', { value: '' }, '选择目标工作区'), workspaces.map(row => h('option', { key: row.id, value: row.id }, workspaceLabel(row)))),
                  h('label', { htmlFor: 'ty-target-session' }, '已有审查对话'), h('select', { id: 'ty-target-session', value: selection.targetSessionId, disabled: busy || locked || catalog.loading || Boolean(catalog.error) || !targetSessions.length, onChange: event => choose('targetSessionId', event.target.value) }, h('option', { value: '' }, '选择已有审查对话'), sessionOptions(targetSessions, true)),
                  targetWorkspace && h('p', { className: 'ty-note' }, workspaceLabel(targetWorkspace)),
                  targetWorkspace && !targetSessions.length && h('p', { className: 'ty-note' }, '此工作区没有对话，请选择其他工作区。'),
                  h('p', { className: 'ty-note' }, '忙碌、不可恢复或与来源相同的对话不可选；可刷新目录核对。')) : h('p', { className: 'ty-note' }, `跟随来源工作目录；固定使用 ${PRESET}。`))),
            h('label', null, '任务仓库（可选）', h('input', { value: form.repoPath, disabled: busy || locked, onChange: event => update('repoPath', event.target.value), placeholder: '留空时省略repoPath，后端按被审对话source.cwd' }))),
          summary,
          error && h('p', { className: 'ty-form-error', role: 'alert' }, error),
          h('div', { className: 'ty-savebar' }, h(Button, { disabled: busy, onClick: close }, '关闭'), confirming && !locked && h(Button, { disabled: busy, onClick: () => { setConfirming(false); setError('') } }, '返回修改'), h(Button, { type: 'submit', className: 'ty-button-primary', disabled: busy || Boolean(pendingError) || (!locked && !ready) }, busy ? '正在核查…' : locked ? '使用原请求键重试核查' : confirming ? existing ? '确认委派已有对话' : '确认创建审查委托' : '核对审查委托')))))
    }
    function ActionDialog({ api, task, sessionId, action, onClose, onDone }) {
      const [checked, setChecked] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const ref = useRef(null)
      const close = useCallback(() => { if (!busy) onClose() }, [busy, onClose])
      useDialogFocus(ref, close)
      useBusyDialogFocus(ref, busy)
      const label = { cancel: '取消排队', retry: '重新交接', abandon: '结束委托', acknowledge: '标记已处理' }[action]
      const needCheck = action === 'retry' || action === 'abandon'
      async function submit(event) {
        event.preventDefault()
        if (busy || (needCheck && !checked) || !sessionId || sessionId !== task.requesterId) return
        setBusy(true); setError('')
        try {
          onDone(await api.taskAction({ taskId: task.id, sourceSessionId: sessionId, action, ...(needCheck ? { confirmedSafe: true } : {}), ...(action === 'acknowledge' && typeof task.updatedAt === 'string' ? { expectedUpdatedAt: task.updatedAt } : {}) }))
        }
        catch (err) { setError(err?.message || '没有收到任务回执，请刷新核对。'); setBusy(false) }
      }
      return h('div', { className: 'ty-dialog-backdrop' }, h('section', { ref, tabIndex: -1, className: 'ty-dialog', role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'ty-action-title' },
        h('h3', { id: 'ty-action-title' }, label), h('p', { className: 'ty-prose' }, taskTitle(task)),
        h('p', null, action === 'acknowledge' ? '移入历史档案，不删除任务与事件；任务状态、结果和回传记录保持不变，也不会触发通知或自动续跑。' : needCheck ? '请先查看协作会话与仓库。交接状态不明时，重复交接可能让两个会话同时修改代码。' : '这项委托将从该审查对话的队列中移出。'),
        h('form', { className: 'ty-form', onSubmit: submit }, needCheck && h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', checked, disabled: busy, onChange: event => setChecked(event.target.checked) }), '我已核实，协作会话没有继续执行这项任务'),
          error && h('p', { role: 'alert', className: 'ty-form-error' }, error),
          h('div', { className: 'ty-savebar' }, h(Button, { disabled: busy, onClick: close }, '返回'), h(Button, { type: 'submit', className: action === 'retry' || action === 'acknowledge' ? 'ty-button-primary' : 'ty-button-danger', disabled: busy || (needCheck && !checked) }, busy ? '处理中…' : label)))))
    }
    const emptyFilters = { current: false, query: '', filter: 'all' }
    function CollaborationView({ api, sessionId, navigate }) {
      const [observedSessionId, setObservedSessionId] = useState(sessionId)
      const [createdTask, setCreatedTask] = useState(null)
      const { data, error, loading, partial, refresh } = useSnapshot(api, observedSessionId)
      const [selected, setSelected] = useState(null)
      const [mobileSelected, setMobileSelected] = useState(false)
      const [creating, setCreating] = useState(false)
      const [action, setAction] = useState(null)
      const [notice, setNotice] = useState(null)
      const [filters, setFilters] = useState(emptyFilters)
      const [area, setArea] = useState('current')
      const [viewOverride, setViewOverride] = useState(null)
      const [savedSettings, setSavedSettings] = useState(null)
      const [pinBusy, setPinBusy] = useState(false)
      const [includeOlder, setIncludeOlder] = useState(false)
      const [createSeed, setCreateSeed] = useState(null)
      const [editingSettings, setEditingSettings] = useState(false)
      const [creatingCollab, setCreatingCollab] = useState(false)
      const [cleanupBusy, setCleanupBusy] = useState(false)
      const [cleanupPreview, setCleanupPreview] = useState(null)
      const [pane, setPane] = useState('collab')
      const [archive, setArchive] = useState({ open: false, scope: 'all', days: '30', statuses: [], preview: null, busy: false, result: null, trash: null, trashBusy: false, purgeConfirm: false })
      const settings = normalizeSettings(savedSettings || data?.settings)
      const viewMode = viewOverride || settings.defaultView
      const sessions = data?.sessions || []
      const snapshotTasks = data?.tasks || []
      const allTasks = createdTask?.requesterId === observedSessionId && !snapshotTasks.some(row => row.id === createdTask.id) ? [createdTask, ...snapshotTasks] : snapshotTasks
      const history = allTasks.filter(task => inHistory(task, settings))
      const current = allTasks.filter(task => !inHistory(task, settings))
      const pinned = settings.pinnedCollaborations || []
      const pinnedTasks = allTasks.filter(task => pinned.includes(relationshipKey(task)))
      const pool = area === 'history' ? history : area === 'pinned' ? pinnedTasks : current
      const cutoff = new Date().getTime() - settings.historyRetentionDays * 86400000
      const older = task => {
        const at = new Date(task.completedAt || task.cancelledAt || task.updatedAt || task.createdAt).getTime()
        return Number.isFinite(at) && at < cutoff
      }
      const hiddenOlder = area === 'history' && settings.historyRetentionDays > 0 && !includeOlder && !filters.query.trim()
      const tasks = filterTasks(hiddenOlder ? pool.filter(task => !older(task)) : pool, sessions, observedSessionId, filters)
      const groups = relationshipsOf(tasks, allTasks)
      const selectedTask = allTasks.find(task => task.id === selected)
      const group = groups.find(row => selectedTask && row.key === relationshipKey(selectedTask)) || groups[0]
      const task = viewMode === 'relationships' ? (selectedTask && group?.key === relationshipKey(selectedTask) ? selectedTask : group?.task) : tasks.find(row => row.id === selected) || tasks[0]
      const relationTasks = viewMode === 'relationships' && task ? allTasks.filter(row => relationshipKey(row) === relationshipKey(task)) : []
      const stats = statisticsOf(allTasks, new Date(), data?.stats)
      const workflow = buildWorkflowGraph({ tasks: allTasks, sessions, autonomyBudget: data?.autonomyBudget, focusTaskId: task?.id })
      const select = id => { setSelected(id); setMobileSelected(true); setNotice(null) }
      const closeCreate = useCallback(() => { setCreating(false); setCreateSeed(null) }, [])
      const closeCollab = useCallback(() => setCreatingCollab(false), [])
      const closeAction = useCallback(() => setAction(null), [])
      useEffect(() => { setSavedSettings(null) }, [data?.settings])
      function reset(patch = {}) { setFilters({ ...emptyFilters, ...patch }); setSelected(null); setMobileSelected(false); setNotice(null) }
      function received({ taskId, status, requesterId, task, acknowledgedAt }) {
        if (typeof acknowledgedAt === 'string' && acknowledgedAt) {
          // 1.8.4 标记已处理：任务仍保留在历史档案；停留在当前区域，刷新后它从当前协作消失。
          closeCreate(); closeCollab(); closeAction()
          setSelected(null); setMobileSelected(false)
          setNotice({ error: false, text: '任务 ' + taskId + ' 已标记为已处理并移入历史档案；任务、结果与事件均未删除。' })
          refresh()
          return
        }
        const sourceId = requesterId || task?.requesterId || observedSessionId
        setObservedSessionId(sourceId)
        if (task?.id) setCreatedTask(task)
        closeCreate(); closeCollab(); closeAction(); setArea('current'); setFilters(emptyFilters); setSelected(taskId); setMobileSelected(true)
        const uncertain = !Object.hasOwn(STATES, status) || ['delivery-unknown', 'failed'].includes(status)
        setNotice({ error: uncertain, text: '任务 ' + taskId + ' 的回执：' + statusOf(status)[0] + '。' + (uncertain ? '请核对协作会话和仓库，勿重复派发。' : '') })
        refresh()
      }
      function open(id) {
        try { navigate(id) } catch (err) { setNotice({ error: true, text: err?.message || '无法打开这个会话。' }) }
      }
      async function togglePin() {
        if (!task || pinBusy) return
        if (!observedSessionId) return
        const key = relationshipKey(task)
        const wasPinned = pinned.includes(key)
        if (!wasPinned && task.requesterId !== observedSessionId) { setNotice({ error: true, text: '仅任务发起会话可固定协作关系。' }); return }
        setPinBusy(true); setNotice(null)
        try {
          const receipt = await api.relationshipAction({ taskId: task.id, sourceSessionId: observedSessionId, action: wasPinned ? 'unpin' : 'pin' })
          setSavedSettings({ ...settings, pinnedCollaborations: receipt.pinnedCollaborations })
          setNotice({ error: false, text: receipt.pinned ? '协作已固定；不会自动归档。' : '已取消固定。' })
          refresh()
        } catch (err) { setNotice({ error: true, text: err?.message || '固定设置未保存，请重试。' }) }
        finally { setPinBusy(false) }
      }
      async function cleanupStaleFailures() {
        if (cleanupBusy) return
        if (cleanupPreview?.candidateCount === 0) return
        setCleanupBusy(true); setNotice(null)
        try {
          if (!cleanupPreview) {
            const preview = await api.cleanupStaleFailures({ confirm: false, dryRun: true })
            setCleanupPreview(preview)
            const ids = preview.candidates.slice(0, 5).map(row => row.id.slice(0, 12)).join('、')
            setNotice({ error: false, text: preview.candidateCount ? `发现 ${preview.candidateCount} 条可清理记录：${ids}${preview.candidateCount > 5 ? '…' : ''}。再次点击确认清理。` : '没有可清理的旧异常记录；清理按钮已禁用。' })
          } else {
            const receipt = await api.cleanupStaleFailures({ confirm: true, candidateIds: cleanupPreview.candidates.map(row => row.id) })
            setCleanupPreview(null)
            setNotice({ error: false, text: `已清理 ${receipt.removed} 条、保留 ${receipt.retained ?? Math.max(0, cleanupPreview.candidateCount - receipt.removed)} 条。` })
            refresh()
          }
        } catch (err) { setNotice({ error: true, text: err?.message || '清理旧异常记录失败，请重试。' }) }
        finally { setCleanupBusy(false) }
      }
      function archiveScopePayload() {
        if (archive.scope === 'older-than') return { kind: 'older-than', days: Number(archive.days) }
        if (archive.scope === 'statuses') return { kind: 'statuses', statuses: archive.statuses }
        return { kind: 'all' }
      }
      async function loadArchiveTrash() {
        setArchive(current => ({ ...current, trashBusy: true }))
        try {
          const list = await api.archiveCleanup({ action: 'trash-list' })
          setArchive(current => ({ ...current, trash: list, trashBusy: false }))
        } catch (err) {
          setArchive(current => ({ ...current, trashBusy: false }))
          setNotice({ error: true, text: err?.message || '回收站读取失败，请重试。' })
        }
      }
      function toggleArchiveCleanup() {
        const next = !archive.open
        setArchive(current => ({ ...current, open: next, preview: next ? current.preview : null, purgeConfirm: false }))
        if (next) loadArchiveTrash()
      }
      async function previewArchiveCleanup() {
        if (archive.busy) return
        const scope = archiveScopePayload()
        if (scope.kind === 'statuses' && !scope.statuses.length) { setNotice({ error: true, text: '请至少选择一种状态再预览。' }); return }
        if (scope.kind === 'older-than' && !(Number.isSafeInteger(scope.days) && scope.days >= 1 && scope.days <= 3650)) { setNotice({ error: true, text: '早于天数需为 1 到 3650 的整数。' }); return }
        setArchive(current => ({ ...current, busy: true, result: null }))
        setNotice(null)
        try {
          const preview = await api.archiveCleanup({ dryRun: true, scope })
          setArchive(current => ({ ...current, busy: false, preview }))
          setNotice({ error: false, text: preview.candidateCount ? `发现 ${preview.candidateCount} 条可清理的历史档案；确认后才会删除。` : '没有可清理的历史档案；确认按钮已禁用。' })
        } catch (err) {
          setArchive(current => ({ ...current, busy: false }))
          setNotice({ error: true, text: err?.message || '历史档案预览失败，请重试。' })
        }
      }
      async function confirmArchiveCleanup() {
        if (archive.busy || !archive.preview || archive.preview.candidateCount === 0) return
        setArchive(current => ({ ...current, busy: true }))
        setNotice(null)
        try {
          const receipt = await api.archiveCleanup({ confirm: true, previewToken: archive.preview.previewToken, expectedCount: archive.preview.candidateCount, scope: archive.preview.scope || archiveScopePayload() })
          setArchive(current => ({ ...current, busy: false, preview: null, result: receipt }))
          setNotice({ error: false, text: `已清理 ${receipt.removed} 条、保留 ${receipt.retained} 条。备份：${receipt.backupPath}` })
          refresh()
          loadArchiveTrash()
        } catch (err) {
          setArchive(current => ({ ...current, busy: false, ...(err?.code === 'conflict' ? { preview: null } : {}) }))
          setNotice({ error: true, text: err?.message || '清理历史档案失败，请重新预览。' })
        }
      }
      async function restoreArchive(selector) {
        if (archive.trashBusy) return
        setArchive(current => ({ ...current, trashBusy: true }))
        setNotice(null)
        try {
          const receipt = await api.archiveRestore(selector)
          setArchive(current => ({ ...current, trashBusy: false, result: selector.batchId ? null : current.result }))
          const conflictText = receipt.conflicts?.length ? `冲突 ${receipt.conflicts.length} 条（已保留回收站条目）：${receipt.conflicts.map(row => `${archiveShortId(row.taskId)}（${row.reason}）`).join('、')}。` : ''
          setNotice({ error: receipt.conflicts?.length > 0, text: receipt.restored ? `已恢复 ${receipt.restored} 条：${receipt.restoredTaskIds.map(archiveShortId).join('、')}。${conflictText}` : `没有可恢复的记录。${conflictText}` })
          refresh()
          loadArchiveTrash()
        } catch (err) {
          setArchive(current => ({ ...current, trashBusy: false }))
          setNotice({ error: true, text: err?.message || '恢复历史档案失败，请重试。' })
        }
      }
      async function purgeExpiredArchiveTrash() {
        if (archive.trashBusy || !(archive.trash?.expiredCount > 0)) return
        if (!archive.purgeConfirm) {
          setArchive(current => ({ ...current, purgeConfirm: true }))
          setNotice({ error: false, text: `将清空回收站中已过期的 ${archive.trash.expiredCount} 条记录（未过期条目保留）；再次点击确认清空。` })
          return
        }
        setArchive(current => ({ ...current, trashBusy: true, purgeConfirm: false }))
        setNotice(null)
        try {
          const receipt = await api.archiveCleanup({ action: 'purge-expired', confirm: true, expectedCount: archive.trash.expiredCount })
          setArchive(current => ({ ...current, trashBusy: false, purgeConfirm: false }))
          setNotice({ error: false, text: `已清空过期条目 ${receipt.purged} 条；其余保留 ${receipt.retained} 条。` })
          loadArchiveTrash()
        } catch (err) {
          setArchive(current => ({ ...current, trashBusy: false, purgeConfirm: false }))
          setNotice({ error: true, text: err?.message || '清理过期条目失败，请重新读取回收站。' })
        }
      }
      const canCreate = observedSessionId && !error && data?.capabilities?.createReview === true
      const effectiveModules = data?.effectiveModules || { peerChat: true, archiveCleanup: true, roleManager: true }
      if (editingSettings) return h(SettingsView, { api, sessionId: observedSessionId, effectiveModules, onBack: () => { setEditingSettings(false); refresh() }, onSaved: value => setSavedSettings(normalizeSettings(value)) })
      return h(Shell, null,
        h(Header, { subtitle: observedSessionId ? '当前观察 · ' + sessionName(sessions, observedSessionId) : '跨会话协作' },
          h('div', { className: 'ty-statusbar', 'aria-label': '当前会话运行时摘要' },
            h('span', { className: 'ty-status-chip' }, '权限 ' + (settings.sessionDefaults.permissionPreset === 'workspace-write' ? '工作区写入' : '完全权限')),
            h('span', { className: 'ty-status-chip' }, '子代理 ' + (settings.sessionDefaults.subagents ? '启用' : '关闭')),
            h('span', { className: 'ty-status-chip' }, '角色覆盖 ' + Object.keys(settings.roleOverrides || {}).length),
            h('span', { className: 'ty-status-chip' }, '热情度 ' + settings.collabProactivity),
            data?.chats?.unreadTotal > 0 && h('span', { className: 'ty-status-chip ty-unread-chip', 'data-unread-chip': 'true' }, '未读 ' + data.chats.unreadTotal)),
          h(Button, { icon: 'settings', className: 'ty-button-primary ty-settings-entry', 'data-open-settings': 'true', onClick: () => setEditingSettings(true) }, '设置'),
          h(Button, { icon: 'refresh', onClick: () => { setNotice(null); refresh() }, disabled: loading, 'aria-label': '刷新协作关系' }, '刷新'),
          h(Button, { icon: 'plus', className: 'ty-button-primary', disabled: !canCreate, onClick: () => { setNotice(null); setCreating(false); setCreateSeed(null); setCreatingCollab(true) } }, '发起协作'),
          h(Button, { icon: 'plus', disabled: !canCreate, onClick: () => { setNotice(null); setCreateSeed(null); setCreatingCollab(false); setCreating(true) } }, '发起审查')),
        settings.showStats && data && h('dl', { className: 'ty-stats', 'aria-label': '全局协作统计' }, [['running', '进行中'], ['queued', '排队'], ['attention', '异常待处理'], ['completedToday', '今日完成']].map(([key, label]) => h('div', { key, 'data-stat': key }, h('dt', null, label), h('dd', null, stats[key])))),
        h('div', { className: 'ty-viewbar' },
          h('div', { className: 'ty-panes', role: 'tablist', 'aria-label': '同砚视图' }, [['collab', '协作'], ...(effectiveModules.peerChat ? [['chat', '对话']] : [])].map(([id, label]) => h('button', { key: id, type: 'button', role: 'tab', className: 'ty-button', 'aria-selected': pane === id, 'data-pane': id, onClick: () => setPane(id) }, label))),
          pane === 'collab' && h('nav', { className: 'ty-areas', 'aria-label': '协作档案' }, [['current', '当前协作', relationshipsOf(current).length], ['history', '历史档案', history.length], ['pinned', '固定协作', pinned.length]].map(([id, label, count]) => h('button', { key: id, type: 'button', className: 'ty-button', 'aria-pressed': area === id, onClick: () => { setArea(id); reset() } }, label, h('span', { className: 'ty-count' }, count)))),
          pane === 'collab' && h('div', { className: 'ty-perspectives', role: 'group', 'aria-label': '协作视角' }, [['relationships', '按协作关系'], ['tasks', '逐任务']].map(([id, label]) => h('button', { key: id, type: 'button', className: 'ty-button', 'aria-pressed': viewMode === id, onClick: () => { setViewOverride(id); setMobileSelected(false) } }, label)))),
        area === 'history' && h('div', { className: 'ty-history-note' },
          h('p', null, settings.historyRetentionDays ? '默认展示最近 ' + settings.historyRetentionDays + ' 天；搜索会查找全部历史和报告。' : '全部历史永久保留；可搜索任务与报告。', ' 历史展示范围不会删除会话上下文或报告。'),
          cleanupPreview && h('p', { className: 'ty-note', 'data-cleanup-preview': true }, cleanupPreview.candidateCount ? `待清理 ${cleanupPreview.candidateCount} 条：${cleanupPreview.candidates.slice(0, 5).map(row => `${row.id.slice(0, 12)}（${row.status}）`).join('、')}${cleanupPreview.candidateCount > 5 ? '…' : ''}` : '预览结果：没有可清理记录。'),
          h('div', { className: 'ty-history-actions' },
            settings.historyRetentionDays > 0 && h(Button, { 'aria-pressed': includeOlder, onClick: () => setIncludeOlder(value => !value) }, includeOlder ? '恢复默认范围' : '查看更早'),
            h(Button, { 'data-cleanup-stale': 'true', disabled: cleanupBusy || !data?.capabilities?.taskActions || cleanupPreview?.candidateCount === 0, onClick: cleanupStaleFailures }, cleanupBusy ? '正在清理…' : cleanupPreview ? '确认清理预览记录' : '清理旧异常记录'),
            effectiveModules.archiveCleanup && h(Button, { 'data-archive-cleanup': 'true', 'aria-expanded': archive.open ? 'true' : 'false', disabled: !data?.capabilities?.taskActions, onClick: toggleArchiveCleanup }, archive.open ? '收起历史档案清理' : '清理历史档案')),
          effectiveModules.archiveCleanup && archive.open && h('section', { className: 'ty-archive-cleanup', 'data-archive-cleanup-panel': 'true', 'aria-label': '清理历史档案' },
            h('h3', null, '清理历史档案'),
            h('p', { className: 'ty-note' }, '只删除任务记录（tasks 行）；历史事件日志与全局序号保持连续，不删除会话上下文或报告文件。删除前先写脱敏审计备份，删除后可在下方回收站恢复。'),
            h('fieldset', { className: 'ty-archive-scope' }, h('legend', null, '清理范围（由服务端校验）'),
              h('label', { className: 'ty-checkbox' }, h('input', { type: 'radio', name: 'ty-archive-scope', 'data-archive-scope': 'all', checked: archive.scope === 'all', disabled: archive.busy, onChange: () => setArchive({ ...archive, scope: 'all', preview: null }) }), '全部历史'),
              h('label', { className: 'ty-checkbox' }, h('input', { type: 'radio', name: 'ty-archive-scope', 'data-archive-scope': 'older-than', checked: archive.scope === 'older-than', disabled: archive.busy, onChange: () => setArchive({ ...archive, scope: 'older-than', preview: null }) }), '早于 N 天（服务端时钟）'),
              archive.scope === 'older-than' && h('input', { type: 'number', min: 1, max: 3650, step: 1, value: archive.days, disabled: archive.busy, 'aria-label': '早于多少天', 'data-archive-days': 'true', onChange: event => setArchive({ ...archive, days: event.target.value, preview: null }) }),
              h('label', { className: 'ty-checkbox' }, h('input', { type: 'radio', name: 'ty-archive-scope', 'data-archive-scope': 'statuses', checked: archive.scope === 'statuses', disabled: archive.busy, onChange: () => setArchive({ ...archive, scope: 'statuses', preview: null }) }), '按状态列表'),
              archive.scope === 'statuses' && h('div', { className: 'ty-archive-statuses' }, ARCHIVE_STATUSES.map(status => h('label', { key: status, className: 'ty-checkbox' }, h('input', { type: 'checkbox', 'data-archive-status': status, checked: archive.statuses.includes(status), disabled: archive.busy, onChange: event => setArchive({ ...archive, statuses: event.target.checked ? [...archive.statuses, status] : archive.statuses.filter(item => item !== status), preview: null }) }), statusOf(status)[0])))),
            h('p', { className: 'ty-note', 'data-archive-protected': 'true' }, '以下内容始终受保护、不进入清理，也不能通过勾选放开：固定协作、经纬链接任务（roleTag 以 jingwei: 开头）、由角色会话服务创建的全部角色会话目标（含已退役会话），以及进行中/排队/交接待核实与通知未消费的任务。'),
            h('div', { className: 'ty-archive-actions' },
              h(Button, { 'data-archive-preview': 'true', disabled: archive.busy || !data?.capabilities?.taskActions || (archive.scope === 'statuses' && archive.statuses.length === 0) || (archive.scope === 'older-than' && !(Number(archive.days) >= 1)), onClick: previewArchiveCleanup }, archive.busy ? '正在预览…' : '预览清理范围'),
              archive.preview && h(Button, { className: 'ty-button-danger', 'data-archive-confirm': 'true', disabled: archive.busy || archive.preview.candidateCount === 0, onClick: confirmArchiveCleanup }, archive.busy ? '正在清理…' : `确认清理 ${archive.preview.candidateCount} 条`)),
            archive.preview && h('div', { className: 'ty-archive-preview', 'data-archive-preview-result': 'true' },
              h('p', null, archive.preview.candidateCount === 0 ? '预览结果：没有可清理的历史档案。' : `预览结果：将清理 ${archive.preview.candidateCount} 条历史档案（${Object.entries(archive.preview.statusDistribution || {}).map(([key, value]) => `${statusOf(key)[0]} ${value}`).join('、')}）。`),
              h('p', { className: 'ty-note', 'data-archive-date-distribution': 'true' }, `日期分布：${Object.entries(archive.preview.dateDistribution || {}).sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => `${date} ${count} 条`).join('、') || '无'}`),
              archive.preview.previewIds?.length ? h('p', { className: 'ty-note' }, `前 ${archive.preview.previewIds.length} 个短 ID：${archive.preview.previewIds.join('、')}`) : null,
              h('p', { className: 'ty-note' }, `保留进行中/排队 ${archive.preview.retainedActiveCount ?? 0} 条；受保护 ${archive.preview.protectedCount ?? 0} 条；跳过：${Object.entries(archive.preview.skipped || {}).map(([key, value]) => `${archiveSkipLabel(key)} ${value}`).join('、') || '无'}。`),
              h('p', { className: 'ty-note' }, '确认清理将按以上确切数量执行；若期间候选发生变化，服务端会拒绝并要求重新预览。')),
            archive.result && h('div', { className: 'ty-archive-result', 'data-archive-result': 'true', role: 'status' },
              h('p', null, `已清理 ${archive.result.removed} 条、保留 ${archive.result.retained} 条。备份路径：${archive.result.backupPath}（仅审计，不是恢复源）。`),
              h('p', null, `回收站保留至 ${archive.result.retainedUntil}；可在下方回收站清单恢复。`),
              h(Button, { 'data-archive-undo': 'true', disabled: archive.busy || archive.trashBusy, onClick: () => restoreArchive({ batchId: archive.result.batchId }) }, '撤销本次清理（恢复本批）')),
            h('div', { className: 'ty-trash', 'data-archive-trash': 'true' },
              h('div', { className: 'ty-trash-head' }, h('h4', null, `回收站（${archive.trash?.total ?? 0} 条，已过期 ${archive.trash?.expiredCount ?? 0} 条）`),
                h(Button, { 'data-trash-refresh': 'true', disabled: archive.trashBusy, onClick: loadArchiveTrash }, '刷新回收站'),
                h(Button, { 'data-trash-purge': 'true', disabled: archive.trashBusy || !(archive.trash?.expiredCount > 0), onClick: purgeExpiredArchiveTrash }, archive.trashBusy ? '处理中…' : archive.purgeConfirm ? `确认清空已过期 ${archive.trash?.expiredCount ?? 0} 条` : `仅清空已过期 ${archive.trash?.expiredCount ?? 0} 条`)),
              archive.purgeConfirm && h('p', { className: 'ty-note ty-trash-purge-confirm', 'data-trash-purge-confirm': 'true', role: 'status' }, `确认清空回收站中已过期的 ${archive.trash?.expiredCount ?? 0} 条记录？未过期条目保留；再次点击“确认清空已过期 ${archive.trash?.expiredCount ?? 0} 条”才会执行。`),
              !archive.trash?.batches?.length ? h('p', { className: 'ty-note' }, '回收站为空。') : archive.trash.batches.map(batch => h('div', { key: batch.batchId, className: 'ty-trash-batch', 'data-trash-batch': batch.batchId },
                h('p', { className: 'ty-note' }, `批次 ${batch.batchId} · 删除于 ${batch.deletedAt} · 保留至 ${batch.retainedUntil}${batch.expired ? '（已过期，下次清理或重启时回收）' : ''}`),
                batch.items.map(item => h('div', { key: item.taskId, className: 'ty-trash-item', 'data-trash-task': item.taskId },
                  h('span', null, `${archiveShortId(item.taskId)} · ${statusOf(item.status)[0]} · 发起 ${archiveShortId(item.requesterId)} → ${archiveShortId(item.targetSessionId)} · 更新于 ${item.updatedAt || '未知'}`),
                  h(Button, { 'data-trash-restore': item.taskId, disabled: archive.trashBusy || batch.expired, onClick: () => restoreArchive({ taskId: item.taskId }) }, '恢复')))))))),
        area === 'pinned' && h('p', { className: 'ty-pinned-note' }, '长期固定的协作不会自动归档。选择一组协作可查看报告或再委派。'),
        error && h('div', { className: 'ty-notice', 'data-tone': 'error', role: 'alert' }, error, data && (partial ? ' 当前仅加载了部分记录，可重试加载完整列表。' : ' 当前显示上次成功读取的记录。'), h(Button, { onClick: refresh }, '重试')),
        notice && h('div', { className: 'ty-notice', role: notice.error ? 'alert' : 'status', 'data-tone': notice.error ? 'error' : undefined }, notice.text),
        pane === 'chat' && effectiveModules.peerChat ? h(PeerChatView, { api, sessionId: observedSessionId, sessions, chats: data?.chats, onRefresh: refresh }) :
        loading ? h(Empty, { title: '正在读取协作关系', text: '正在查询任务和参与会话。', loading: true }) :
          !data && error ? h(Empty, { title: '暂时没有读到协作记录', text: '连接恢复后可在这里重新读取。' }) :
          h('div', { className: 'ty-layout', 'data-selected': mobileSelected && task ? 'true' : 'false', 'data-empty-filter': !tasks.length && allTasks.length ? 'true' : 'false', 'data-view': viewMode, 'data-area': area },
            h(TaskRail, { tasks, allTasks, sessions, sessionId: observedSessionId, selected: task?.id, onSelect: select, filters, onFilter: patch => reset({ ...filters, ...patch }), viewMode, area, pinned }),
            tasks.length ? h(TaskDetail, { key: task?.id, task, sessions, relationTasks, onSelect: select, onBack: () => setMobileSelected(false), workflow, onSelectTask: select, api }) : h('main', { className: 'ty-main' }, h(Empty, { title: area === 'history' ? '没有匹配的历史档案' : area === 'pinned' ? '这里还没有固定协作' : allTasks.length ? '没有匹配的协作委托' : '还没有协作委托', text: area === 'pinned' ? '在协作详情中点“固定协作”，便可长期保留入口。' : '调整筛选，或返回所有会话查看当前全局协作。' }), h(Button, { onClick: () => { setArea('current'); reset() } }, '返回所有会话')),
            h(Inspector, { task, sessions, sessionId: observedSessionId, canAct: !error && data?.capabilities?.taskActions === true, navigate: navigate && open, onAction: kind => { setNotice(null); setAction({ task, kind }) }, onPin: !error && observedSessionId ? togglePin : undefined, pinned: task && pinned.includes(relationshipKey(task)), pinBusy, workflow, onSelectTask: select, onRedelegate: canCreate && task ? () => {
              setCreateSeed(task); setNotice(null)
              if (task.origin === 'spawn') { setCreating(false); setCreatingCollab(true) } else { setCreatingCollab(false); setCreating(true) }
            } : undefined })),
        creating && h(CreateReview, { api, sessionId: observedSessionId, initialTask: createSeed, onClose: closeCreate, onCreated: received }),
        creatingCollab && h(CreateCollaboration, { api, sessionId: observedSessionId, initialTask: createSeed, onClose: closeCollab, onCreated: received }),
        action && h(ActionDialog, { api, task: action.task, sessionId: observedSessionId, action: action.kind, onClose: closeAction, onDone: received }))
    }
    function SettingsView({ api, sessionId, onBack, onSaved, effectiveModules }) {
      const [draft, setDraft] = useState(null)
      const [providers, setProviders] = useState([])
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [saved, setSaved] = useState(false)
      const [revision, setRevision] = useState(0)
      const [presets, setPresets] = useState([])
      const [catalog, setCatalog] = useState({ workspaces: [], sessions: [] })
      const [workspacePolicyEditor, setWorkspacePolicyEditor] = useState(null)
      const [routePoolSelection, setRoutePoolSelection] = useState({ provider: '', model: '' })
      const [expandedGroups, setExpandedGroups] = useState(() => Object.fromEntries(SETTINGS_GROUPS.map(group => [group.id, Boolean(group.defaultOpen)])))
      const [managingRoles, setManagingRoles] = useState(false)
      const [dirty, setDirty] = useState(false)
      const formRef = useRef(null)
      useEffect(() => {
        let alive = true
        setError('')
        api.getSettings().then(value => {
          if (alive) {
            const next = normalizeSettings(value)
            next.version = value.version || value.settings?.version || ''
            setDraft(next)
            syncArchiveCollabVisibility(next.hideArchivedCollabSessions !== false)
            setProviders(value.providers || value.settings?.providers || [])
            setPresets(Array.isArray(value.presets) ? value.presets : [])
          }
        }).catch(err => { if (alive) setError(err?.message || '无法读取同砚设置。') })
        if (typeof api.getSessionCatalog === 'function') api.getSessionCatalog().then(value => {
          if (alive && value && Array.isArray(value.workspaces) && Array.isArray(value.sessions)) setCatalog(value)
        }).catch(() => {})
        return () => { alive = false }
      }, [api, revision])
      function update(key, value) { setDraft(old => ({ ...old, [key]: value, ...(key === 'reviewProvider' ? { reviewModel: '' } : {}) })); setSaved(false); setDirty(true); setError('') }
      function toggleGroup(id) { setExpandedGroups(old => ({ ...old, [id]: !old?.[id] })) }
      function jumpToGroup(id) {
        setExpandedGroups(old => ({ ...old, [id]: true }))
        const focusToggle = () => {
          if (typeof document === 'undefined') return
          const toggle = document.querySelector(`[data-group-toggle="${id}"]`)
          toggle?.scrollIntoView?.({ block: 'start' })
          toggle?.focus?.()
        }
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusToggle)
        else setTimeout(focusToggle, 0)
      }
      function setSessionDefault(key, value) {
        update('sessionDefaults', { ...(draft.sessionDefaults || DEFAULTS.sessionDefaults), [key]: value })
      }
      function setRoleOverride(roleId, key, rawValue) {
        const current = { ...(draft.roleOverrides?.[roleId] || {}) }
        if (rawValue === '' || rawValue === undefined) delete current[key]
        else if (key === 'subagents') current.subagents = rawValue === 'true'
        else current.permissionPreset = rawValue
        const next = { ...(draft.roleOverrides || {}) }
        if (Object.keys(current).length) next[roleId] = current
        else delete next[roleId]
        update('roleOverrides', next)
      }
      function beginWorkspacePolicyEdit(workspaceId = '') {
        const policy = draft?.workspacePolicies?.[workspaceId] || {}
        setWorkspacePolicyEditor({
          workspaceId,
          enabled: policy.enabled === undefined ? 'inherit' : String(policy.enabled),
          proactivity: policy.proactivity || 'inherit',
          maxAutoCollabPerTask: policy.maxAutoCollabPerTask === undefined ? '' : String(policy.maxAutoCollabPerTask),
        })
        setError('')
      }
      function commitWorkspacePolicy() {
        if (!workspacePolicyEditor) return
        const workspaceId = String(workspacePolicyEditor.workspaceId || '').trim()
        if (!workspaceId) { setError('请选择工作区。'); return }
        const policy = {}
        if (workspacePolicyEditor.enabled !== 'inherit') policy.enabled = workspacePolicyEditor.enabled === 'true'
        if (workspacePolicyEditor.proactivity !== 'inherit') policy.proactivity = workspacePolicyEditor.proactivity
        if (workspacePolicyEditor.maxAutoCollabPerTask !== '') {
          const limit = Number(workspacePolicyEditor.maxAutoCollabPerTask)
          if (!Number.isSafeInteger(limit) || limit < 0) { setError('工作区策略自动协作上限须为非负安全整数。'); return }
          policy.maxAutoCollabPerTask = limit
        }
        update('workspacePolicies', { ...(draft.workspacePolicies || {}), [workspaceId]: policy })
        setWorkspacePolicyEditor(null)
      }
      function removeWorkspacePolicy(workspaceId) {
        const next = { ...(draft.workspacePolicies || {}) }
        delete next[workspaceId]
        update('workspacePolicies', next)
        if (workspacePolicyEditor?.workspaceId === workspaceId) setWorkspacePolicyEditor(null)
      }
      async function save(event) {
        event.preventDefault()
        if (busy) return
        // noValidate lets submit reach us even while a collapsed group holds an invalid control, so we can reveal it first.
        const form = event?.currentTarget || formRef.current
        const invalid = form && typeof form.querySelector === 'function' ? form.querySelector(':invalid') : null
        if (invalid) {
          const groupId = invalid.closest?.('[data-group]')?.getAttribute('data-group')
          if (groupId) setExpandedGroups(old => ({ ...old, [groupId]: true }))
          setSaved(false); setDirty(true)
          setError('有必填或无效的设置项，已展开并定位到第一个需要修改的控件。')
          try { invalid.focus?.(); invalid.reportValidity?.() } catch {}
          return
        }
        try {
          const patch = settingsPatch(draft)
          setBusy(true); setError(''); setSaved(false)
          const value = await api.updateSettings(patch)
          const next = normalizeSettings(value)
          next.version = value.version || draft?.version || ''
          setDraft(next); syncArchiveCollabVisibility(next.hideArchivedCollabSessions !== false); setProviders(value.providers); setPresets(Array.isArray(value.presets) ? value.presets : []); setSaved(true); setDirty(false); onSaved?.(value)
        } catch (err) { setError(err?.message || '设置未保存，请重试。') }
        finally { setBusy(false) }
      }
      const provider = providers.find(row => row.id === draft?.reviewProvider)
      const models = Array.isArray(provider?.models) ? provider.models : []
      const routePoolProvider = providers.find(row => row.id === routePoolSelection.provider) || providers[0]
      const routePoolModels = Array.isArray(routePoolProvider?.models) ? routePoolProvider.models : []
      const routePoolModelId = row => typeof row === 'string' ? row : row?.id
      const routePoolModelLabel = row => typeof row === 'string' ? row : row?.name || row?.id
      const routePoolSelectedModel = routePoolModels.find(row => routePoolModelId(row) === routePoolSelection.model) || routePoolModels[0]
      const routePoolSelectedProviderId = routePoolProvider?.id || ''
      const routePoolSelectedModelId = routePoolModelId(routePoolSelectedModel) || ''
      const routePoolItems = Array.isArray(draft?.routePool) ? draft.routePool : []
      function addRoutePoolRoute() {
        const route = `${routePoolSelectedProviderId}/${routePoolSelectedModelId}`
        if (!routePoolSelectedProviderId || !routePoolSelectedModelId || routePoolItems.includes(route)) return
        update('routePool', [...routePoolItems, route])
      }
      function moveRoutePoolRoute(index, direction) {
        const target = index + direction
        if (target < 0 || target >= routePoolItems.length) return
        const next = [...routePoolItems]
        ;[next[index], next[target]] = [next[target], next[index]]
        update('routePool', next)
      }
      function removeRoutePoolRoute(index) {
        const next = [...routePoolItems]
        next.splice(index, 1)
        update('routePool', next)
      }
      function routePoolDisplay(route) {
        const value = String(route ?? '')
        const [providerId, modelId] = value.split('/')
        const catalogProvider = providers.find(row => row.id === providerId)
        const catalogModel = Array.isArray(catalogProvider?.models) ? catalogProvider.models.find(row => routePoolModelId(row) === modelId) : undefined
        if (!catalogProvider || !catalogModel) return { label: value, available: false }
        return { label: `${catalogProvider.name || providerId} / ${routePoolModelLabel(catalogModel)}`, available: true }
      }
      const workspaces = Array.isArray(catalog.workspaces) ? catalog.workspaces : []
      const currentSession = Array.isArray(catalog.sessions) ? catalog.sessions.find(row => row.id === sessionId) : undefined
      const currentWorkspacePolicy = draft ? resolveWorkspacePolicy(draft, currentSession, workspaces) : undefined
      const currentWorkspace = workspaces.find(row => row.id === currentWorkspacePolicy?.workspaceId)
      const workspacePolicyRows = draft ? Object.entries(draft.workspacePolicies || {}) : []
      const sessionDefaultsValue = draft?.sessionDefaults || DEFAULTS.sessionDefaults
      const roleOverrideCount = draft ? Object.keys(draft.roleOverrides || {}).length : 0
      const summaryCards = draft ? [
        { id: 'session-runtime', title: '会话运行时', lines: [`默认权限：${sessionDefaultsValue.permissionPreset}`, `默认子代理：${sessionDefaultsValue.subagents ? '启用' : '关闭'}`, `角色覆盖：${roleOverrideCount} 个`] },
        { id: 'collaboration-policy', title: '协作策略', lines: [`工作区策略：${Object.keys(draft.workspacePolicies || {}).length} 条`, `当前工作区来源：${currentWorkspacePolicy?.policySource === 'workspace' ? '本工作区覆盖' : '全局设置'}`, `热情度：${draft.collabProactivity || 'normal'}`] },
        { id: 'review-model', title: '审查与模型', lines: [`审查预设：${draft.reviewPreset}`, `主模型：${draft.reviewProvider ? `${draft.reviewProvider}/${draft.reviewModel || '未指定'}` : '未指定（使用路由池）'}`] },
        { id: 'history-runtime', title: '历史与运行', lines: [`刷新间隔：${Number(draft.pollIntervalMs) / 1000} 秒`, `历史保留：${Number(draft.historyRetentionDays) > 0 ? `${draft.historyRetentionDays} 天` : '永久展示'}`] },
      ] : []
      function renderGroup(id, children) {
        const group = SETTINGS_GROUPS.find(row => row.id === id)
        const expanded = Boolean(expandedGroups?.[id])
        return h('section', { className: 'ty-settings-group', 'data-group': id, id: `ty-group-${id}`, 'data-expanded': expanded ? 'true' : 'false' },
          h('div', { className: 'ty-settings-group-head' },
            h('button', { type: 'button', className: 'ty-settings-group-toggle', 'data-group-toggle': id, 'aria-expanded': expanded ? 'true' : 'false', 'aria-controls': `ty-group-${id}`, onClick: () => toggleGroup(id) },
              h('span', { className: 'ty-settings-group-title' }, group.title),
              h('span', { className: 'ty-settings-group-hint' }, group.hint),
              h('span', { className: 'ty-settings-group-chevron', 'aria-hidden': true }, expanded ? '收起' : '展开'))),
          h('div', { className: 'ty-settings-group-body', 'data-group-body': id }, children))
      }
      const legacyRuntime = h('div', { className: 'ty-legacy-runtime', 'data-legacy-permissions': true },
        h('h4', null, '旧权限字段（只读兼容）'),
        h('p', { className: 'ty-note' }, '1.8.0 及更早版本的权限字段已迁移到新会话默认运行时；这里只读展示，不再作为新会话的生效来源，保存时不会写回。'),
        h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', name: 'reviewFullAccess', checked: draft?.reviewFullAccess === true, disabled: true, readOnly: true }), '审查会话使用完全权限（旧字段，只读）'),
        h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', name: 'reviewSubagents', checked: draft?.reviewSubagents !== false, disabled: true, readOnly: true }), '审查会话启用子代理（旧字段，只读）'),
        h('label', null, '同砚发起会话默认权限（旧字段，只读）', h('select', { name: 'spawnPermissionPreset', value: draft?.spawnPermissionPreset || 'danger-full-access', disabled: true, 'aria-label': '旧同砚发起会话默认权限（只读）' },
          h('option', { value: 'danger-full-access' }, '完全权限（danger-full-access）'),
          h('option', { value: 'workspace-write' }, '工作区写入（workspace-write）'))))
      const roleOverrideRows = COLLAB_ROLE_OPTIONS.map(role => {
        const override = draft?.roleOverrides?.[role.id] || {}
        const effectivePreset = override.permissionPreset || sessionDefaultsValue.permissionPreset
        const effectiveSubagents = override.subagents === undefined ? sessionDefaultsValue.subagents : override.subagents
        return h('div', { key: role.id, className: 'ty-role-override-row', 'data-role-override': role.id },
          h('div', { className: 'ty-role-override-head' },
            h('strong', null, `${role.label}（${role.id}）`),
            h('span', { className: 'ty-role-override-effective' }, `生效：${effectivePreset} · 子代理${effectiveSubagents ? '启用' : '关闭'}`)),
          h('div', { className: 'ty-form-row' },
            h('label', null, '权限预设', h('select', { name: `roleOverridePermission:${role.id}`, value: override.permissionPreset ?? '', disabled: busy, onChange: event => setRoleOverride(role.id, 'permissionPreset', event.target.value) },
              h('option', { value: '' }, `继承全局（${sessionDefaultsValue.permissionPreset}）`),
              h('option', { value: 'danger-full-access' }, '覆盖：完全权限'),
              h('option', { value: 'workspace-write' }, '覆盖：工作区写入'))),
            h('label', null, '子代理', h('select', { name: `roleOverrideSubagents:${role.id}`, value: override.subagents === undefined ? '' : String(override.subagents), disabled: busy, onChange: event => setRoleOverride(role.id, 'subagents', event.target.value) },
              h('option', { value: '' }, `继承全局（${sessionDefaultsValue.subagents ? '启用' : '关闭'}）`),
              h('option', { value: 'true' }, '覆盖：启用'),
              h('option', { value: 'false' }, '覆盖：关闭')))))
      })
      const sessionRuntimeSections = [
        h('div', { className: 'ty-session-defaults', 'data-session-defaults': true },
          h('h4', null, '新会话默认运行时'),
          h('p', { className: 'ty-note' }, '只影响未来新建的独立会话：权限预设与子代理开关。修改设置不会改变已创建会话（按创建时固化的运行时运行），也不会改动任务授权 accessMode/writeScopes。'),
          h('div', { className: 'ty-form-row' },
            h('label', null, '默认权限预设', h('select', { name: 'sessionDefaultPermissionPreset', value: sessionDefaultsValue.permissionPreset, disabled: busy, onChange: event => setSessionDefault('permissionPreset', event.target.value) },
              h('option', { value: 'danger-full-access' }, '完全权限（danger-full-access，无需审批）'),
              h('option', { value: 'workspace-write' }, '工作区写入（workspace-write）'))),
            h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', name: 'sessionDefaultSubagents', checked: sessionDefaultsValue.subagents !== false, disabled: busy, onChange: event => setSessionDefault('subagents', event.target.checked) }), '新会话默认启用子代理'))),
        h('div', { className: 'ty-role-overrides', 'data-role-overrides': true },
          h('h4', null, '角色覆盖（只写差异）'),
          h('p', { className: 'ty-note' }, '仅内置角色（审查/开发/调研/验证/文档）；每行只覆盖权限预设与子代理，留空即继承新会话默认值。任务默认读写授权仍由角色管理里的 roleDefaultAccessModes 单独管理；模型路由仍由 roleModelRoutes 管理。'),
          roleOverrideRows,
          (effectiveModules?.roleManager !== false) && h('div', { className: 'ty-role-override-actions' }, h(Button, { disabled: busy, onClick: () => setManagingRoles(true) }, '打开角色管理（任务默认授权与模型路由）'))),
        legacyRuntime,
      ]
      return h(Shell, { className: 'ty-settings' }, h(Header, { subtitle: '协作设置 · 同砚 v' + (draft?.version || '…') + ' · 为下一次审查备好案头' }, onBack && h(Button, { icon: 'back', onClick: onBack }, '返回协作')),
        error && h('div', { className: 'ty-notice', 'data-tone': 'error', role: 'alert' }, error, !draft && h(Button, { onClick: () => setRevision(value => value + 1) }, '重试')),
        !draft ? !error && h(Empty, { title: '正在读取设置', text: '连接同砚服务。', loading: true }) : h('div', { className: 'ty-settings-body' },
          h('nav', { className: 'ty-settings-summary', 'aria-label': '设置分组摘要' },
            summaryCards.map(card => h('button', { key: card.id, type: 'button', className: 'ty-summary-card', 'data-jump': card.id, disabled: busy, onClick: () => jumpToGroup(card.id) },
              h('strong', null, card.title),
              card.lines.map(line => h('span', { key: line, className: 'ty-summary-line' }, line))))),
          h('p', { className: 'ty-note ty-settings-tip' }, '顶部摘要卡可直达对应分组；4 个分组依次是会话与角色、协作策略、审查与模型、历史与运行。旧权限字段只读保留、不再生效。'),
          h('form', { className: 'ty-form', ref: formRef, noValidate: true, onSubmit: save },
            renderGroup('session-runtime', sessionRuntimeSections),
            renderGroup('collaboration-policy', [
          h('section', { className: 'ty-settings-section' }, h('h3', null, '协作热情度'),
            h('label', null, '主动使用同砚的程度',
              h('select', { name: 'collabProactivity', value: draft.collabProactivity || 'normal', disabled: busy, onChange: event => update('collabProactivity', event.target.value) },
                h('option', { value: 'manual' }, '最低：只在主人明确要求时使用'),
                h('option', { value: 'low' }, '低：按需（明确要求或高风险阻塞才建议复核）'),
                h('option', { value: 'normal' }, '中：平衡（默认，非平凡改动自测后主动复核）'),
                h('option', { value: 'high' }, '高：积极（复杂任务先调研/验证，改动默认复核，次数按上限设置）'))),
            h('label', null, '每任务自动协作上限（0 = 不限制）',
              h('input', { type: 'number', min: 0, step: 1, name: 'maxAutoCollabPerTask', value: draft.maxAutoCollabPerTask ?? 0, disabled: busy, onChange: event => update('maxAutoCollabPerTask', event.target.value) })),
             h('p', { className: 'ty-note' }, '四档只改变对话主动调用同砚的倾向：最低档仅主人明确点名才使用；上限 0 表示不限制，大于 0 时自动发起协作会受该次数约束；高热情也不绕过权限、写入范围或审查者不得再委派的底线。')),
          h('section', { className: 'ty-settings-section', 'data-workspace-policies': true }, h('h3', null, '按工作区覆盖策略'),
            sessionId && currentWorkspacePolicy && h('div', { className: 'ty-current-workspace-policy', 'data-current-workspace-policy': true },
              h('div', { className: 'ty-current-policy-head' },
                h('span', { className: 'ty-current-policy-label' }, '当前生效策略'),
                h('strong', null, currentWorkspacePolicy.policySource === 'workspace' ? '本工作区覆盖' : '全局设置')),
              h('span', { className: 'ty-current-policy-workspace' }, currentWorkspace ? workspaceLabel(currentWorkspace) : '未识别到当前对话的工作区'),
              h('div', { className: 'ty-policy-tags' },
                h('span', { className: 'ty-policy-chip' }, currentWorkspacePolicy.enabled === false ? '静默' : '启用'),
                h('span', { className: 'ty-policy-chip' }, `热情度：${currentWorkspacePolicy.proactivity}`),
                h('span', { className: 'ty-policy-chip' }, `自动协作上限：${currentWorkspacePolicy.maxAutoCollabPerTask === 0 ? '不限制' : currentWorkspacePolicy.maxAutoCollabPerTask}`))),
            !sessionId && h('p', { className: 'ty-note' }, '当前从全局设置打开，没有绑定对话；请在下方按工作区名称选择要覆盖的工作区。'),
            h('p', { className: 'ty-note' }, '字段留空或选择继承时沿用全局设置；未知工作区不会匹配其他工作区的覆盖策略。'),
            workspacePolicyRows.length > 0 && h('div', { className: 'ty-workspace-policy-list' }, workspacePolicyRows.map(([workspaceId, policy]) => {
              const workspace = workspaces.find(item => item.id === workspaceId)
              return h('article', { key: workspaceId, className: 'ty-workspace-policy-card', 'data-workspace-policy': workspaceId },
                h('div', { className: 'ty-workspace-policy-main' },
                  h('strong', { className: 'ty-workspace-policy-title' }, workspace ? (workspace.title || (workspace.kind === 'unassigned' ? '未分配工作区' : '未命名工作区')) : '当前目录不可用'),
                  h('span', { className: 'ty-workspace-policy-path' }, workspace ? (workspace.path || (workspace.kind === 'unassigned' ? '未登记' : '路径未记录')) : '已保存策略仍可编辑或删除')),
                h('div', { className: 'ty-policy-tags' },
                  h('span', { className: 'ty-policy-chip' }, policy.enabled === undefined ? '继承启用' : policy.enabled ? '启用' : '静默'),
                  h('span', { className: 'ty-policy-chip' }, policy.proactivity ? `热情度：${policy.proactivity}` : '继承热情度'),
                  h('span', { className: 'ty-policy-chip' }, policy.maxAutoCollabPerTask === undefined ? '继承上限' : policy.maxAutoCollabPerTask === 0 ? '不限制' : `上限 ${policy.maxAutoCollabPerTask}`)),
                h('div', { className: 'ty-workspace-policy-actions' },
                  h('button', { type: 'button', className: 'ty-button ty-button-quiet', disabled: busy, onClick: () => beginWorkspacePolicyEdit(workspaceId) }, '编辑'),
                  h('button', { type: 'button', className: 'ty-button ty-button-quiet ty-button-danger', disabled: busy, onClick: () => removeWorkspacePolicy(workspaceId) }, '删除')))
            })),
            !workspacePolicyEditor && h('button', { type: 'button', className: 'ty-button ty-button-quiet ty-policy-add', disabled: busy, onClick: () => beginWorkspacePolicyEdit(currentWorkspacePolicy?.workspaceId || '') }, '新增工作区策略'),
            workspacePolicyEditor && h('fieldset', { className: 'ty-policy-editor', 'data-workspace-policy-editor': true },
              h('legend', null, workspacePolicyEditor.workspaceId ? '编辑工作区策略' : '新增工作区策略'),
              h('label', null, '工作区', h('select', { name: 'workspacePolicyWorkspaceId', value: workspacePolicyEditor.workspaceId, disabled: busy || Boolean(draft.workspacePolicies?.[workspacePolicyEditor.workspaceId]), onChange: event => setWorkspacePolicyEditor(old => ({ ...old, workspaceId: event.target.value })) },
                h('option', { value: '' }, '选择工作区…'),
                workspaces.map(row => h('option', { key: row.id, value: row.id }, workspaceLabel(row))),
                workspacePolicyEditor.workspaceId && !workspaces.some(row => row.id === workspacePolicyEditor.workspaceId) && h('option', { value: workspacePolicyEditor.workspaceId }, '未在当前工作区目录中的工作区'))),
              h('label', null, '启用覆盖', h('select', { name: 'workspacePolicyEnabled', value: workspacePolicyEditor.enabled, disabled: busy, onChange: event => setWorkspacePolicyEditor(old => ({ ...old, enabled: event.target.value })) }, h('option', { value: 'inherit' }, '继承全局'), h('option', { value: 'true' }, '启用'), h('option', { value: 'false' }, '静默'))),
              h('label', null, '热情度覆盖', h('select', { name: 'workspacePolicyProactivity', value: workspacePolicyEditor.proactivity, disabled: busy, onChange: event => setWorkspacePolicyEditor(old => ({ ...old, proactivity: event.target.value })) }, h('option', { value: 'inherit' }, '继承全局'), h('option', { value: 'manual' }, 'manual'), h('option', { value: 'low' }, 'low'), h('option', { value: 'normal' }, 'normal'), h('option', { value: 'high' }, 'high'))),
              h('label', null, '自动协作上限覆盖（留空继承）', h('input', { type: 'number', min: 0, step: 1, name: 'workspacePolicyMaxAutoCollabPerTask', value: workspacePolicyEditor.maxAutoCollabPerTask, disabled: busy, onChange: event => setWorkspacePolicyEditor(old => ({ ...old, maxAutoCollabPerTask: event.target.value })) })),
              h('div', { className: 'ty-policy-editor-actions' },
                h('button', { type: 'button', disabled: busy, onClick: commitWorkspacePolicy }, '保存工作区策略'),
                h('button', { type: 'button', disabled: busy, onClick: () => setWorkspacePolicyEditor(null) }, '取消')))),
            ]),
            renderGroup('review-model', [
          h('section', { className: 'ty-settings-section' }, h('h3', null, '审查会话'),
            h('label', null, '审查预设', h('select', { name: 'reviewPreset', value: draft.reviewPreset, disabled: busy, onChange: event => update('reviewPreset', event.target.value) },
              presets.length === 0 && h('option', { value: draft.reviewPreset }, draft.reviewPreset),
              presets.length > 0 && !presets.some(row => row.id === draft.reviewPreset) && h('option', { value: draft.reviewPreset }, `${draft.reviewPreset}（宿主不可用，将退化 ${'standard'}）`),
              presets.map(row => h('option', { key: row.id, value: row.id }, row.name && row.name !== row.id ? `${row.name}（${row.id}）` : row.id)))),
            h('p', { className: 'ty-note', role: 'note' }, '没有内置模型或兜底名单：先在下方选择审查供应商与模型，或填写自定义路由池；未指定首选模型且路由池非空时取路由池第一条可用路由。思考深度使用目录支持的最高等级（max / xhigh / high / medium / low / off 中最高可用者），实际参数以任务记录为准。'),
            h('div', { className: 'ty-form-row' },
              h('label', null, '审查供应商', h('select', { name: 'reviewProvider', value: draft.reviewProvider, disabled: busy, onChange: event => update('reviewProvider', event.target.value) }, h('option', { value: '' }, '请选择审查供应商'), draft.reviewProvider && !provider && h('option', { value: draft.reviewProvider }, `${draft.reviewProvider}（当前不可用）`), providers.map(row => h('option', { key: row.id, value: row.id }, row.name || row.id)))),
              h('label', null, '审查模型', h('select', { name: 'reviewModel', value: draft.reviewModel, disabled: busy || !draft.reviewProvider, onChange: event => update('reviewModel', event.target.value) }, h('option', { value: '' }, '请选择审查模型'), draft.reviewModel && !models.some(row => (typeof row === 'string' ? row : row.id) === draft.reviewModel) && h('option', { value: draft.reviewModel }, `${draft.reviewModel}（当前不可用）`), models.map(row => h('option', { key: typeof row === 'string' ? row : row.id, value: typeof row === 'string' ? row : row.id }, typeof row === 'string' ? row : row.name || row.id))))),
            h('p', { className: 'ty-note' }, '预设列表来自宿主；默认 dsh-stack，宿主没有该预设时自动退化到 standard。模型目录来自宿主已配置的供应商。')),
          h('section', { className: 'ty-settings-section ty-route-pool-section', 'data-route-pool': true }, h('h3', null, '自动重跑兜底路由池'),
            h('div', { className: 'ty-route-pool-picker' },
              h('label', null, '供应商', h('select', { name: 'routePoolProvider', value: routePoolSelectedProviderId, disabled: busy || !providers.length, onChange: event => {
                const selectedProvider = providers.find(row => row.id === event.target.value)
                const firstModel = Array.isArray(selectedProvider?.models) ? selectedProvider.models[0] : undefined
                setRoutePoolSelection({ provider: event.target.value, model: routePoolModelId(firstModel) || '' })
              } },
                !providers.length && h('option', { value: '' }, '目录暂无供应商'),
                providers.map(row => h('option', { key: row.id, value: row.id }, row.name && row.name !== row.id ? `${row.name}（${row.id}）` : row.id)))),
              h('label', null, '模型', h('select', { name: 'routePoolModel', value: routePoolSelectedModelId, disabled: busy || !routePoolModels.length, onChange: event => setRoutePoolSelection(old => ({ ...old, model: event.target.value })) },
                !routePoolModels.length && h('option', { value: '' }, '该供应商暂无模型'),
                routePoolModels.map(row => h('option', { key: routePoolModelId(row), value: routePoolModelId(row) }, routePoolModelLabel(row))))),
              h(Button, { className: 'ty-button-primary ty-route-pool-add', disabled: busy || !routePoolSelectedProviderId || !routePoolSelectedModelId || routePoolItems.includes(`${routePoolSelectedProviderId}/${routePoolSelectedModelId}`), onClick: addRoutePoolRoute }, '加入路由池')),
            routePoolItems.length ? h('ol', { className: 'ty-route-pool-list', 'aria-label': '自动重跑路由池顺序' }, routePoolItems.map((route, index) => {
              const display = routePoolDisplay(route)
              return h('li', { key: `${index}:${route}`, className: 'ty-route-pool-item', 'data-route': String(route), 'data-route-pool-item': index },
                h('div', { className: 'ty-route-pool-copy' }, h('strong', null, display.label), !display.available && h('span', { className: 'ty-route-unavailable' }, '当前目录不可用')),
                h('div', { className: 'ty-route-pool-actions' },
                  h('button', { type: 'button', className: 'ty-button ty-button-quiet', 'data-route-move': 'up', 'aria-label': `上移 ${route}`, disabled: busy || index === 0, onClick: () => moveRoutePoolRoute(index, -1) }, '上移'),
                  h('button', { type: 'button', className: 'ty-button ty-button-quiet', 'data-route-move': 'down', 'aria-label': `下移 ${route}`, disabled: busy || index === routePoolItems.length - 1, onClick: () => moveRoutePoolRoute(index, 1) }, '下移'),
                  h('button', { type: 'button', className: 'ty-button ty-button-quiet ty-button-danger', 'data-route-remove': true, 'aria-label': `删除 ${route}`, disabled: busy, onClick: () => removeRoutePoolRoute(index) }, '删除')))
            })) : h('p', { className: 'ty-route-pool-empty' }, '路由池为空；当前不配置自动兜底候选。'),
            h('details', { className: 'ty-route-pool-advanced' },
              h('summary', null, '高级：手工编辑 provider/model 文本'),
              h('label', null, 'provider/model（每行一条）', h('textarea', {
                name: 'routePool',
                rows: 4,
                value: Array.isArray(draft.routePool) ? draft.routePool.join('\n') : '',
                disabled: busy,
                placeholder: '例如：provider/model',
                onChange: event => update('routePool', event.target.value.split(/\r?\n/)),
              })),
              h('small', null, '手工改动会立即同步到上方顺序列表；保存仍按 provider/model 格式校验。')),
            h('p', { className: 'ty-note' }, '从目录选择或手工输入；按从上到下顺序尝试；留空不启用默认池。')),
          h('section', { className: 'ty-settings-section' }, h('h3', null, '只读参考根（外部参考资料）'),
            h('label', null, '只读参考根（每行一个绝对目录路径；留空仅允许仓库内读取）',
              h('textarea', {
                name: 'readOnlyReferenceRoots',
                rows: 4,
                value: Array.isArray(draft.readOnlyReferenceRoots) ? draft.readOnlyReferenceRoots.join('\n') : '',
                disabled: busy,
                placeholder: '每行一个绝对目录路径，例如：D:\\refs\\upstream',
                onChange: event => update('readOnlyReferenceRoots', event.target.value.split(/\r?\n/)),
              }),
              h('small', null, '读取/搜索工具可访问仓库与此处目录（排除 .git 和盘符根）；写入仍仅允许仓库内且受 writeScopes 约束，参考根永远不获得写权限。'))),
          h('section', { className: 'ty-settings-section' }, h('h3', null, '审查工作区'),
            h('label', null, '默认工作区', h('input', { required: true, name: 'defaultWorkspace', value: draft.defaultWorkspace, disabled: busy, onChange: event => update('defaultWorkspace', event.target.value), placeholder: 'D:\\code_review' }), h('small', null, '独立审查会话默认使用的工作目录。')),
            h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', checked: draft.smartWorkspace, disabled: busy, onChange: event => update('smartWorkspace', event.target.checked) }), '智能选择工作区'), h('p', { className: 'ty-note' }, '开启时优先复用宿主识别到的合适工作区；无法匹配时使用默认工作区。')),
            ]),
            renderGroup('history-runtime', [
          h('section', { className: 'ty-settings-section' }, h('h3', null, '运行与刷新'), h('div', { className: 'ty-form-row' },
            h('label', null, '旧并发参数（只读）', h('input', { type: 'number', min: 0, step: 1, required: true, value: draft.maxConcurrent, disabled: busy, readOnly: true, name: 'legacyMaxConcurrent', 'aria-label': '旧并发参数（只读）' }), h('small', null, '历史任务门禁已停用；旧值仅供查看。审查仅同一审查对话串行。')),
            h('label', null, '后台归档并发', h('input', { type: 'number', min: 0, step: 1, required: true, name: 'archiveConcurrency', value: draft.archiveConcurrency, disabled: busy, onChange: event => update('archiveConcurrency', event.target.value) }), h('small', null, '0 为不限制；仅控制后台归档候选数，不影响审查任务交接。')),
             h('label', null, '页面刷新间隔（秒）', h('input', { type: 'number', min: 2, max: 60, step: 1, required: true, name: 'pollIntervalMs', value: Number(draft.pollIntervalMs) / 1000, disabled: busy, onChange: event => update('pollIntervalMs', Number(event.target.value) * 1000) }), h('small', null, '2–60 秒；页面不可见时暂停自动读取。')))),
          h('section', { className: 'ty-settings-section' }, h('h3', null, '默认展示'),
            h('label', null, '默认视角', h('select', { name: 'defaultView', value: draft.defaultView, disabled: busy, onChange: event => update('defaultView', event.target.value) }, h('option', { value: 'relationships' }, '按来源 → 审查者合并'), h('option', { value: 'tasks' }, '逐任务'))),
            h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', checked: draft.showStats, disabled: busy, onChange: event => update('showStats', event.target.checked) }), '显示全局统计'),
            h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', checked: draft.moveCompletedToHistory, disabled: busy, onChange: event => update('moveCompletedToHistory', event.target.checked) }), '完成后立即移入历史'),
            h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', checked: draft.moveCancelledToHistory, disabled: busy, onChange: event => update('moveCancelledToHistory', event.target.checked) }), '取消后立即移入历史'),
            h('p', { className: 'ty-note' }, '近期异常、交接待核实和回传待处理会保留在当前列表；失败或交接待核实超过 24 小时且没有待处理回执的旧任务会自动转入历史档案（记录仍保留可查）。')),
          h('section', { className: 'ty-settings-section' }, h('h3', null, '会话归档与历史'),
            h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', checked: draft.autoArchiveEnabled, disabled: busy, onChange: event => update('autoArchiveEnabled', event.target.checked) }), '自动归档空闲审查会话'),
            h('label', { className: 'ty-checkbox' }, h('input', { type: 'checkbox', name: 'hideArchivedCollabSessions', checked: draft.hideArchivedCollabSessions !== false, disabled: busy, onChange: event => { update('hideArchivedCollabSessions', event.target.checked); syncArchiveCollabVisibility(event.target.checked) } }), '归档会话中默认隐藏同砚对话'),
            h('p', { className: 'ty-note' }, '默认隐藏归档列表里由同砚创建的审查/开发/调研/验证/文档会话，只影响显示，不删除也不取消归档；取消勾选后这些同砚对话会重新显示。'),
            h('div', { className: 'ty-form-row' },
              h('label', null, '临时审查会话等待（分钟）', h('input', { type: 'number', min: 0, step: 1, required: true, name: 'temporaryArchiveMinutes', value: draft.temporaryArchiveMinutes, disabled: busy, onChange: event => update('temporaryArchiveMinutes', event.target.value) })),
              h('label', null, '旧复用等待（小时，只读）', h('input', { type: 'number', min: 0, step: 1, required: true, name: 'reusedArchiveHours', value: draft.reusedArchiveHours, disabled: true, readOnly: true })), h('small', null, '已并入上方统一等待；此旧字段只读保留。')),
            h('p', { className: 'ty-note' }, '自动归档统一按“临时审查会话等待（分钟）”判断：最后任务完成、结果已消费且目标空闲后等待该分钟数；复用过的会话不再额外等小时数。0 表示零等待；长期固定或有待处理任务时仍保留。归档后的审查会话可在再委派时恢复。'),
            h('label', null, '历史默认展示天数', h('input', { type: 'number', min: 0, step: 1, required: true, name: 'historyRetentionDays', value: draft.historyRetentionDays, disabled: busy, onChange: event => update('historyRetentionDays', event.target.value) }), h('small', null, '0 永久展示；仅影响默认范围，不删除会话上下文与报告。历史入口可搜索或查看更早。'))),
              h('div', { className: 'ty-legacy-runtime', 'data-legacy-runtime-note': true },
                h('h4', null, '旧兼容只读区'),
                h('p', { className: 'ty-note' }, 'maxConcurrent 与 reusedArchiveHours 只读保留（见上方只读输入框）；旧权限字段 reviewFullAccess / reviewSubagents / spawnPermissionPreset 只读保留在「会话与角色」分组，不再作为新会话的生效来源。')),
            ]),
          h('section', { className: 'ty-settings-section', 'data-module-switches': 'true' }, h('h3', null, '可禁用模块（重载后生效）'),
            [['peerChat', 'Peer Chat 对等对话'], ['archiveCleanup', '历史档案清理与回收站'], ['roleManager', '角色管理与自定义角色']].map(([key, label]) =>
              h('label', { key, className: 'ty-checkbox' }, h('input', {
                type: 'checkbox', name: `modules.${key}`, checked: draft.modules?.[key] !== false, disabled: busy,
                onChange: event => update('modules', { ...draft.modules, [key]: event.target.checked }),
              }), label)),
            h('p', { className: 'ty-note' }, '保存后需重载插件或重启 DSH 才生效；当前生效值见服务端 effectiveModules，保存未重载期间界面保持旧态。')),
            h('div', { className: 'ty-savebar' },
              h(Button, { type: 'submit', className: 'ty-button-primary', disabled: busy }, busy ? '正在保存…' : '保存设置'),
              saved && !dirty && h('span', { role: 'status', 'data-saved': true }, '设置已保存。'),
              dirty && !busy && h('span', { role: 'status', className: 'ty-unsaved', 'data-unsaved': true }, '有未保存的修改。'),
              h('span', { className: 'ty-savebar-hint' }, '修改设置只影响未来新会话；已创建会话按固化运行时运行。')))),
        managingRoles && effectiveModules?.roleManager !== false && h(RoleManager, { api, onClose: () => setManagingRoles(false), draft, onPatch: patch => { setDraft(old => ({ ...old, ...patch })); setSaved(false); setDirty(true); setError('') } }))
    }
    return {
      name: 'session-collab', inject: ['slots', 'connection', 'uiWorkspace'],
      apply(ctx) {
        const connection = ctx.get('connection')
        const workspace = ctx.get('uiWorkspace')
        const api = createApi((...args) => connection.rpc.call(...args))
        const navigate = id => workspace.openSession(id)
        function installArchiveCollabFilter() {
          if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
          const styleId = 'session-collab-archive-filter-style'
          let style = document.getElementById(styleId)
          if (!style) {
            style = document.createElement('style')
            style.id = styleId
            ;(document.head || document.documentElement).appendChild(style)
          }
          style.textContent = '[data-session-collab-hidden="true"], [data-session-collab-group-hidden="true"] { display: none !important; }'
          let scheduled = false
          const schedule = () => {
            if (scheduled) return
            scheduled = true
            const run = () => { scheduled = false; applyArchiveCollabFilter() }
            if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run)
            else setTimeout(run, 16)
          }
          const observer = new MutationObserver(schedule)
          observer.observe(document.body || document.documentElement, { childList: true, subtree: true })
          if (typeof window !== 'undefined') window.addEventListener('session-collab:archive-filter', schedule)
          schedule()
          return () => {
            observer.disconnect()
            if (typeof window !== 'undefined') window.removeEventListener('session-collab:archive-filter', schedule)
            if (style.parentNode) style.parentNode.removeChild(style)
            for (const element of document.querySelectorAll('[data-session-collab-hidden], [data-session-collab-group-hidden]')) {
              element.removeAttribute('data-session-collab-hidden')
              element.removeAttribute('data-session-collab-group-hidden')
            }
          }
        }
        const disposeArchiveFilter = installArchiveCollabFilter()
        if (typeof ctx.effect === 'function') ctx.effect(() => disposeArchiveFilter)
        api.getSettings().then(value => syncArchiveCollabVisibility(normalizeSettings(value).hideArchivedCollabSessions !== false)).catch(() => {})
        function Styled({ children }) {
          const [css, setCss] = useState('')
          const [error, setError] = useState('')
          const [revision, retry] = useState(0)
          useEffect(() => {
            let alive = true
            api.styles().then(value => { if (alive) setCss(value) }).catch(err => { if (alive) setError(err.message) })
            return () => { alive = false }
          }, [revision])
          if (!css) return error ? h('p', { role: 'alert' }, error, h('button', { type: 'button', onClick: () => { setError(''); retry(n => n + 1) } }, '重试')) : h('p', { role: 'status' }, '正在加载同砚…')
          return h(React.Fragment, null, h('style', null, css), children)
        }
        ctx.slots.inject('conversation.view', () => ctx.slots.register({ name: 'conversation.view', id: 'session-collab', order: 39, label: () => '同砚' }, ({ sessionId }) => h(Styled, null, h(CollaborationView, { key: sessionId, sessionId, navigate, api }))))
        ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'session-collab', order: 48, label: () => '同砚' }, ({ sessionId } = {}) => h(Styled, null, h(SettingsView, { api, sessionId }))))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({ name: 'settings.section.icon', id: 'session-collab' }, ({ size = 20 }) => h('svg', { width: size, height: size, viewBox: '0 0 64 64', fill: 'none', 'aria-hidden': true },
          h('path', { d: 'M8 10c8-2 15 0 24 5 9-5 16-7 24-5v36c-8-2-15 0-24 5-9-5-16-7-24-5V10Z M32 15v27 M16 21l9 3m14 0 9-3 M16 30l9 3m14 0 9-3', stroke: 'currentColor', strokeWidth: 2.8, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('rect', { x: 23, y: 43, width: 18, height: 13, rx: 4, fill: 'currentColor' }))))
      },
      __test: { DEFAULTS, PRESET, COLLAB_ROLE_OPTIONS, mergeRoleOptions, loadSnapshot, snapshotCursorOf, mergeSnapshot, snapshotIsActive, effectivePollInterval, relationshipKey, needsAttention, inHistory, relationshipsOf, statisticsOf, statusOf, stamp, taskTitle, sessionName, participantsOf, filterTasks, normalizeSnapshot, isCollabArchivedTitle, readArchiveCollabHidden, syncArchiveCollabVisibility, applyArchiveCollabFilter, timelineOf, normalizeSettings, settingsPatch, routePoolPatch, workspacePoliciesPatch, resolveWorkspacePolicy, createApi, CollaborationView, SettingsView, TaskRail, TaskDetail, Inspector, CreateReview, CreateCollaboration, RoleManager, parseRoleRouteLines, formToRole, ActionDialog, Icon, Evidence, Button, buildWorkflowGraph, workflowPhaseChip, workflowNotificationChip, workflowLayout, PeerChatView, WorkflowGraph },
    }
  },
})
