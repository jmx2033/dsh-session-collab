// 1.8.3 性能基准：隔离临时目录里构造 1200 个任务（1000 completed + 200 active/attention，60–80 条任务内事件/任务），
// 走真实 rpc.js 的 snapshot 路由（真实 TaskStore / projectTask / 增量与 stats 缓存），会话投影用可复现夹具替代宿主 projections。
// 运行：node test/snapshot-benchmark.mjs        （DSH_BENCH_JSON=1 只打印 JSON 摘要）
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { registerRpc } from '../rpc.js'
import { loadSettings, saveSettings } from '../settings.js'

const TASKS = 1200
const COMPLETED = 1000
const EVENT_MIN = 60
const EVENT_MAX = 80
const SESSIONS = 24
const POLL_MS = 5000
const WINDOW_MS = 5 * 60 * 1000
const IDLE_INTERVAL_MS = 30000
const ACTIVE_POLLS = 30

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
}

function cpuMs() {
  const usage = process.cpuUsage()
  return (usage.user + usage.system) / 1000
}

function makeTask(index) {
  const at = new Date(Date.UTC(2026, 11, 1, 0, 0, index % 3600)).toISOString()
  const requesterId = `session-bench-r${index % SESSIONS}`
  const targetSessionId = `session-bench-t${index % SESSIONS}`
  const completed = index < COMPLETED
  const activeKind = index % 5
  const status = completed ? 'completed' : activeKind === 0 ? 'queued' : activeKind === 1 ? 'dispatching' : activeKind === 2 ? 'dispatched' : activeKind === 3 ? 'failed' : 'delivery-unknown'
  const notificationStatus = completed ? 'consumed' : activeKind === 4 ? 'none' : index % 7 === 0 ? 'pending' : 'none'
  const eventCount = EVENT_MIN + (index % (EVENT_MAX - EVENT_MIN + 1))
  const events = Array.from({ length: eventCount }, (_, eventIndex) => {
    const kind = eventIndex % 17 === 16 ? 'thinking' : eventIndex % 3 === 0 ? 'review' : eventIndex % 3 === 1 ? 'modification' : 'check'
    return {
      id: `ev-${index}-${eventIndex}`, at, type: kind,
      title: kind === 'thinking' ? '内部思考' : `${kind} 记录 ${eventIndex}`,
      text: kind === 'thinking' ? '不应出现在公开投影中的内部推理' : `公开过程记录 ${index}/${eventIndex}：字段展示、验证与交接说明`,
      sessionId: requesterId,
      ...(kind === 'check' ? { checks: [{ command: `npm test -- case-${eventIndex}`, exitCode: 0, status: 'passed', output: 'ok' }] } : {}),
    }
  })
  const task = {
    id: `collab-bench-${String(index).padStart(4, '0')}`,
    sequence: index + 1,
    requesterId, targetSessionId,
    repoPath: 'D:\\bench\\repo',
    task: `基准任务 ${index}：核对快照分页、增量游标与事件精简`,
    acceptance: '统计与列表保持一致；增量只返回变更任务',
    accessMode: 'read', writeScopes: [],
    status, notificationStatus,
    createdAt: at, updatedAt: at,
    events,
    lastMutationRevision: index + 1,
  }
  if (completed) {
    task.completedAt = at
    task.result = {
      summary: `基准结果 ${index}：完成并验证`,
      changedFiles: ['store.js', 'rpc.js'],
      openIssues: [],
      checks: [{ name: 'bench', status: 'passed', command: 'npm test', output: 'ok', exitCode: 0 }],
    }
  }
  return task
}

function buildState() {
  const tasks = Array.from({ length: TASKS }, (_, index) => makeTask(index))
  const taskEvents = []
  let seq = 0
  for (const task of tasks) {
    seq += 1
    taskEvents.push({ seq, taskId: task.id, type: 'task.created', at: task.createdAt, data: { status: 'queued' } })
    seq += 1
    taskEvents.push({ seq, taskId: task.id, type: 'task.queued', at: task.createdAt, data: { status: 'queued' } })
  }
  return { version: 1, sequence: TASKS, eventSequence: seq, tasks, taskEvents, mutationRevision: TASKS, snapshotGeneration: 1, baseSeq: 0 }
}

const root = await mkdtemp(path.join(os.tmpdir(), 'session-collab-bench-'))
const stateFile = path.join(root, 'tasks.json')
const reviewStateFile = path.join(root, 'reviews.json')
try {
  await writeFile(stateFile, JSON.stringify(buildState()), 'utf8')
  const settings = await saveSettings({ reviewStateFile }, { pollIntervalMs: POLL_MS })
  await loadSettings({ reviewStateFile })

  const { TaskStore } = await import('../store.js')
  const store = new TaskStore(stateFile)
  await store.init()
  const service = {
    store,
    tools: { cancel() {}, recover() {}, stop() {} },
    getAutonomyBudget: () => ({ used: 1, limit: 4, blocked: false }),
  }
  const reviews = { getSnapshotSettings: async () => ({ settings }), create() {} }
  const projectionCalls = { count: 0, maxConcurrent: 0, active: 0 }
  const sessionController = {
    async projections({ sessionId }) {
      projectionCalls.count += 1
      projectionCalls.active += 1
      projectionCalls.maxConcurrent = Math.max(projectionCalls.maxConcurrent, projectionCalls.active)
      await new Promise(resolve => setImmediate(resolve))
      projectionCalls.active -= 1
      return { values: { title: `基准会话 ${sessionId}`, workingDirectory: 'D:\\bench\\repo' } }
    },
    async list() { throw new Error('snapshot must never enumerate sessionController.list') },
  }
  let listCalls = 0
  const legacyList = sessionController.list
  sessionController.list = async (...args) => { listCalls += 1; return legacyList(...args) }
  const routes = new Map()
  const ctx = {
    logger: { warn() {} },
    get(name) { return name === 'sessionController' ? sessionController : undefined },
    connection: { fetch: { register(route) { routes.set(route.path, route); return async () => {} } } },
  }
  registerRpc(ctx, service, reviews)
  const route = routes.get('/api/session-collab/snapshot')
  let rpcCount = 0
  async function callSnapshot(payload) {
    rpcCount += 1
    const response = await route.fetch(new Request('http://127.0.0.1/api/session-collab/snapshot', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: `bench-${rpcCount}`, method: 'session-collab/snapshot', payload: { ...payload, cursor: true } }),
    }))
    const text = await response.text()
    const parsed = JSON.parse(text)
    if (!parsed?.result?.ok) throw new Error(`snapshot failed: ${text.slice(0, 200)}`)
    return { value: parsed.result.value, bytes: Buffer.byteLength(text, 'utf8') }
  }

  // 1) 全量首屏（客户端连续 offset 分页直到 nextOffset=null）。
  const fullStart = performance.now()
  const fullCpuStart = cpuMs()
  const pages = []
  let offset = 0
  let firstPage
  while (true) {
    const page = await callSnapshot(offset ? { offset } : {})
    if (!firstPage) firstPage = page.value
    pages.push(page)
    if (page.value.nextOffset === null || page.value.nextOffset === undefined) break
    offset = page.value.nextOffset
  }
  const fullMs = performance.now() - fullStart
  const fullCpu = cpuMs() - fullCpuStart
  const fullBytes = pages.reduce((sum, page) => sum + page.bytes, 0)
  const fullTasks = pages.reduce((sum, page) => sum + page.value.tasks.length, 0)
  const fullProjections = projectionCalls.count
  if (fullTasks !== TASKS) throw new Error(`full load returned ${fullTasks} tasks, expected ${TASKS}`)
  if (firstPage.resetCursor !== true || firstPage.afterSeq !== firstPage.latestSeq) throw new Error('full snapshot must resetCursor and advance afterSeq to latestSeq')
  if (!firstPage.generation || typeof firstPage.generation.store !== 'number' || typeof firstPage.generation.settings !== 'number') throw new Error('missing generation tuple')

  // 2) 无活跃/隐藏场景：5 分钟窗口内按 30s 轮询 = 10 次增量调用（无变更）。
  let baseline = { afterSeq: firstPage.afterSeq, generation: firstPage.generation, baseSeq: firstPage.baseSeq, mutationRevision: firstPage.mutationRevision }
  let cursor = { ...baseline }
  const idleStart = performance.now()
  const idleCpuStart = cpuMs()
  const idleBytes = []
  const idleLatency = []
  const idleRpcBefore = rpcCount
  const idlePolls = Math.ceil(WINDOW_MS / IDLE_INTERVAL_MS)
  let idleResetCursor = 0
  for (let poll = 0; poll < idlePolls; poll++) {
    const start = performance.now()
    const { value, bytes } = await callSnapshot({ ...cursor })
    idleLatency.push(performance.now() - start)
    idleBytes.push(bytes)
    if (value.resetCursor !== false) idleResetCursor += 1
    cursor = { afterSeq: value.afterSeq, generation: value.generation, baseSeq: value.baseSeq, mutationRevision: value.mutationRevision }
  }
  const idleMs = performance.now() - idleStart
  const idleCpu = cpuMs() - idleCpuStart
  const idleRpc = rpcCount - idleRpcBefore
  // 基线模型：1.8.2 每个 5s 轮询都全量分页（60 次/5min × 每轮 pages.length 个 RPC）。
  const baselinePollsPerWindow = WINDOW_MS / POLL_MS
  const baselineRpcPerWindow = baselinePollsPerWindow * pages.length
  const baselineBytesPerWindow = baselinePollsPerWindow * fullBytes
  const idleBytesPerWindow = idleBytes.reduce((sum, bytes) => sum + bytes, 0)

  // 3) 有活跃场景：每轮改一个任务（纯字段或状态流转），随后用客户端基线发增量请求。
  const latencies = []
  const activeBytes = []
  let activeResetCursor = 0
  let activeProjections = 0
  let activeListCallsBefore = listCalls
  const activeTasks = (await store.snapshotRead()).tasks.filter(task => task.status !== 'completed').map(task => task.id)
  // 增量响应只有变更任务，客户端会按 id 合并；服务端集合以完整任务为准，这里只追踪游标。
  cursor = { ...baseline }
  projectionCalls.count = 0
  projectionCalls.maxConcurrent = 0
  const activeCpuStart = cpuMs()
  let activeRpcCpu = 0
  const activeStart = performance.now()
  for (let poll = 0; poll < ACTIVE_POLLS; poll++) {
    const taskId = activeTasks[poll % activeTasks.length]
    await store.update(taskId, poll % 2 === 0 ? { phase: poll % 3 === 0 ? 'review' : 'check' } : { notificationStatus: poll % 4 === 0 ? 'pending' : 'sent' })
    const start = performance.now()
    const rpcCpuStart = cpuMs()
    const { value, bytes } = await callSnapshot({ ...cursor })
    activeRpcCpu += cpuMs() - rpcCpuStart
    latencies.push(performance.now() - start)
    activeBytes.push(bytes)
    if (value.resetCursor !== false) activeResetCursor += 1
    if (value.tasks.length !== 1 || value.tasks[0].id !== taskId) throw new Error(`incremental poll ${poll} returned ${value.tasks.length} tasks`)
    cursor = { afterSeq: value.afterSeq, generation: value.generation, baseSeq: value.baseSeq, mutationRevision: value.mutationRevision }
  }
  const activeMs = performance.now() - activeStart
  const activeCpu = cpuMs() - activeCpuStart
  const activeUpdateCpu = activeCpu - activeRpcCpu
  activeProjections = projectionCalls.count
  const activeListCalls = listCalls - activeListCallsBefore

  // 4) TASK_EVENT_GAP 回归：eventSequence 严格单调、replay 连续、remove 不产生空洞。
  const snapshotAfter = await store.snapshotRead()
  const replay = await store.replayTaskEvents({ after: 0, limit: 500 })
  let gap = 0
  let previousSeq = 0
  let after = 0
  let replayPages = 0
  let totalEvents = 0
  for (;;) {
    const page = await store.replayTaskEvents({ after, limit: 500 })
    replayPages += 1
    for (const event of page.events) {
      if (event.seq !== previousSeq + 1) gap += 1
      previousSeq = event.seq
      totalEvents += 1
    }
    if (!page.hasMore) break
    after = page.nextCursor
  }
  if (previousSeq !== snapshotAfter.latestSeq) gap += 1
  if (snapshotAfter.mutationRevision !== cursor.mutationRevision) gap += 1

  // 5) 基线 CPU 模型：每 5s 全量分页一次；新模型：30 次活跃轮询的实测 CPU 均值。
  // CPU 门槛只比较快照 RPC 本身：基线 = 每轮全量分页的实测 CPU；新模型 = 每轮增量 RPC 的实测 CPU。
  // store.update 的落盘开销两种模型相同，单独报告，不计入门槛。
  const activeCpuPerPoll = activeRpcCpu / ACTIVE_POLLS
  const idleCpuPerPoll = idleCpu / idlePolls
  const cpuReductionPct = (1 - activeCpuPerPoll / fullCpu) * 100
  const p95 = percentile(latencies, 0.95)
  const p99 = percentile(latencies, 0.99)
  const maxBytes = Math.max(...activeBytes)
  const medianBytes = percentile(activeBytes, 0.5)
  const idleReductionPct = (1 - idleRpc / baselineRpcPerWindow) * 100
  const projectionsPerPoll = activeProjections / ACTIVE_POLLS

  const gates = {
    idleRpcPer5min: { value: idleRpc, limit: 10, pass: idleRpc <= 10 },
    idleReductionPct: { value: +idleReductionPct.toFixed(1), limit: 80, pass: idleReductionPct >= 80 },
    activeP95Ms: { value: +p95.toFixed(2), limit: 300, pass: p95 <= 300 },
    activeP99Ms: { value: +p99.toFixed(2), limit: 800, pass: p99 <= 800 },
    incrementalMaxBytes: { value: maxBytes, limit: 65536, pass: maxBytes <= 65536 },
    cpuReductionPct: { value: +cpuReductionPct.toFixed(1), limit: 70, pass: cpuReductionPct >= 70 },
    projectionsPerPoll: { value: projectionsPerPoll, limit: 16, pass: projectionsPerPoll <= 16 && activeProjections === ACTIVE_POLLS * 2 },
    projectionsMaxConcurrent: { value: projectionCalls.maxConcurrent, limit: 16, pass: projectionCalls.maxConcurrent <= 16 },
    listCalls: { value: listCalls, limit: 0, pass: listCalls === 0 },
    steadyResetCursor: { value: activeResetCursor + idleResetCursor, limit: 0, pass: activeResetCursor + idleResetCursor === 0 },
    taskEventGap: { value: gap, limit: 0, pass: gap === 0 },
  }
  const report = {
    fixture: 'synthetic-1200-tasks-1000-completed-200-active-60-80-events; real TaskStore+rpc snapshot; fake sessionController.projections (setImmediate)',
    tasks: TASKS, eventsPerTask: `${EVENT_MIN}-${EVENT_MAX}`, totalTaskEvents: snapshotAfter.eventSequence,
    fullLoad: { pages: pages.length, tasks: fullTasks, ms: +fullMs.toFixed(1), cpuMs: +fullCpu.toFixed(1), bytes: fullBytes, projections: fullProjections },
    baselineModel: { pollMs: POLL_MS, pollsPer5min: baselinePollsPerWindow, rpcPer5min: baselineRpcPerWindow, bytesPer5min: baselineBytesPerWindow, cpuMsPerPoll: +fullCpu.toFixed(1) },
    idle: { pollsPer5min: idlePolls, rpc: idleRpc, bytesPer5min: idleBytesPerWindow, cpuMsPerPoll: +idleCpuPerPoll.toFixed(3), avgLatencyMs: +(idleMs / idlePolls).toFixed(3), reductionPct: +idleReductionPct.toFixed(1) },
    active: { polls: ACTIVE_POLLS, totalMs: +activeMs.toFixed(1), avgLatencyMs: +(activeMs / ACTIVE_POLLS).toFixed(2), p95Ms: +p95.toFixed(2), p99Ms: +p99.toFixed(2), maxBytes, medianBytes, cpuMsPerPoll: +activeCpuPerPoll.toFixed(3), cpuReductionPct: +cpuReductionPct.toFixed(1), updateWriteCpuMsPerPoll: +(activeUpdateCpu / ACTIVE_POLLS).toFixed(1), projectionsPerPoll, projectionsMaxConcurrent: projectionCalls.maxConcurrent, listCalls: activeListCalls, resetCursor: activeResetCursor },
    replay: { pages: replayPages, events: totalEvents, firstPageEvents: replay.events.length },
    gates,
    pass: Object.values(gates).every(gate => gate.pass),
  }
  if (process.env.DSH_BENCH_JSON === '1') {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log('snapshot benchmark (1200 tasks, 1000 completed + 200 active/attention, 60-80 events/task)')
    console.log(`full load: ${report.fullLoad.pages} pages, ${report.fullLoad.tasks} tasks, ${report.fullLoad.ms}ms cpu ${report.fullLoad.cpuMs}ms, ${report.fullLoad.bytes} bytes, ${report.fullLoad.projections} projections`)
    console.log(`baseline model: ${report.baselineModel.pollsPer5min} polls x ${report.fullLoad.pages} pages = ${report.baselineModel.rpcPer5min} RPC/5min, ${report.baselineModel.bytesPer5min} bytes/5min`)
    console.log(`idle (30s): ${report.idle.rpc} RPC/5min (reduction ${report.idle.reductionPct}%), ${report.idle.bytesPer5min} bytes/5min, cpu/poll ${report.idle.cpuMsPerPoll}ms`)
    console.log(`active (2-5s): P95 ${report.active.p95Ms}ms, P99 ${report.active.p99Ms}ms, max ${report.active.maxBytes} bytes, median ${report.active.medianBytes} bytes, cpu/poll ${report.active.cpuMsPerPoll}ms (reduction ${report.active.cpuReductionPct}%), projections/poll ${report.active.projectionsPerPoll}, max concurrent ${report.active.projectionsMaxConcurrent}, list ${report.active.listCalls}, resetCursor ${report.active.resetCursor}`)
    console.log(`replay: ${report.replay.events} events over ${report.replay.pages} pages, TASK_EVENT_GAP ${gates.taskEventGap.value}`)
    for (const [name, gate] of Object.entries(gates)) console.log(`${gate.pass ? 'PASS' : 'FAIL'} ${name}: ${gate.value} (limit ${gate.limit})`)
  }
  if (!report.pass) process.exitCode = 1
} finally {
  await rm(root, { recursive: true, force: true })
}
