import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import test from 'node:test'
import path from 'node:path'
import { buildActiveIndex } from '../authorization.js'
import { pathToFileURL } from 'node:url'

const hostRoot = process.env.DSH_RUNTIME_ROOT || String.raw`D:\DeepSeek Harness\resources\app\dsh`
const hostModule = relative => {
  const fromHost = path.resolve(hostRoot, relative)
  return import(pathToFileURL(existsSync(fromHost) ? fromHost : path.resolve(hostRoot, '..', relative)).href)
}
const hostPaths = [
  'node_modules/@deepseek-ai/cordis/lib/index.js',
  'node_modules/@deepseek-ai/dsh-tools/lib/index.js',
  'node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js',
  'node_modules/@deepseek-ai/dsh-scope/lib/index.js',
]
const missingHostModules = []
const hostLoaded = await Promise.all(hostPaths.map(async relative => {
  try {
    return await hostModule(relative)
  } catch (error) {
    missingHostModules.push(`${relative} (${error?.code || error?.message || error})`)
    return undefined
  }
}))
const [{ Context } = {}, { ToolsService, defineTool } = {}, { ToolExecutionPipeline } = {}, { createScope } = {}] = hostLoaded
const hostSkipReason = missingHostModules.length
  ? `host modules unavailable under DSH_RUNTIME_ROOT=${hostRoot}: ${missingHostModules.join('; ')}; set DSH_RUNTIME_ROOT (and DSH_HOST_ROOT) to a DSH runtime that ships @deepseek-ai/cordis`
  : undefined
const testHost = hostSkipReason
  ? (name, fn) => test(name, { skip: hostSkipReason }, fn)
  : test
const writeSafety = await import('../write-safety.js').catch(() => undefined)

function activeTask(repoPath, overrides = {}) {
  return {
    id: 'collab-active',
    requesterId: 'session-requester',
    targetSessionId: 'session-worker',
    status: 'dispatched',
    repoPath,
    task: 'edit scoped source',
    acceptance: 'write only src files',
    accessMode: 'write',
    writeScopes: ['src'],
    ...overrides,
  }
}

function hostTool(name, execute) {
  return defineTool({
    name,
    description: name,
    parameters: {
      file_path: { type: 'string' },
      content: { type: 'string' },
      command: { type: 'string' },
      path: { type: 'string' },
      pattern: { type: 'string' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
      render: () => [{ type: 'text', text: 'ok' }],
    },
    execute,
  })
}

async function setup(t, initialTasks, { onCall, onListTasks } = {}) {
  const repoPath = path.resolve(path.join(process.cwd(), '.write-safety-fixture'))
  const root = new Context()
  const agent = { id: 'session-worker', session: { header: { cwd: repoPath } } }
  let tasks = initialTasks
  let listFailure = false
  const calls = []
  root.provide('systemPrompt', { tools() {} })
  root.provide('agents', { list: () => [agent] })
  root.provide('workingDirectory', { ensure: async () => repoPath })
  root.provide('fs', {
    async resolve(requested, options = {}) {
      const resolved = path.resolve(options.cwd || repoPath, requested)
      return { targetKey: resolved, displayPath: resolved }
    },
    processPath(target) { return target.actualPath || target.targetKey },
  })
  const toolsFiber = root.plugin(ToolsService)
  await toolsFiber.await()
  const scopedFiber = root.inject(['tools'], () => {})
  await scopedFiber.await()
  const scope = createScope(scopedFiber.ctx, agent)
  agent.ctx = scope.ctx
  const registeredTools = new Map()
  for (const name of ['read', 'read_image', 'write', 'edit', 'apply_patch', 'bash', 'pwsh', 'shell', 'grep', 'glob', 'ops_bash', 'ops_shell', 'ops_discover_tools', 'ops_inspect_local_file', 'ops_grep', 'ops_glob', 'skill', 'load_skill', 'use_skill', 'vision_toolkit_activate', 'collab_status', 'collab_progress', 'collab_finish', 'working_directory', 'todo_write']) {
    const tool = hostTool(name, async args => {
      calls.push({ name, args })
      return onCall ? onCall({ name, args }) : { ok: true }
    })
    registeredTools.set(name, tool)
    root.tools.register(tool)
  }
  const dispose = typeof writeSafety?.installWriteSafetyGuard === 'function'
    ? await writeSafety.installWriteSafetyGuard(root, { getActiveGrant: id => { if (listFailure) throw new Error("EIO"); return buildActiveIndex(tasks).get(id) ?? null } })
    : undefined
  const pipeline = new ToolExecutionPipeline(root, {
    get: name => registeredTools.get(name),
    reject: () => undefined,
  })
  t.after(async () => {
    await dispose?.()
    await scope.dispose()
    await scopedFiber.dispose()
    await toolsFiber.dispose()
  })
  return {
    root,
    agent,
    calls,
    pipeline,
    repoPath,
    dispose,
    setTasks(value) { tasks = value },
    setListFailure(value) { listFailure = value },
    async prepare(name, args) {
      return pipeline.prepare({
        agent,
        callId: `${name}-${calls.length}-${Date.now()}`,
        name,
        arguments: args,
        signal: new AbortController().signal,
      })
    },
  }
}

testHost('write-safety exports the installer and policy contracts', () => {
  assert.equal(typeof writeSafety?.installWriteSafetyGuard, 'function')
  assert.equal(typeof writeSafety?.normalizeWriteAccess, 'function')
  assert.equal(writeSafety?.findWriteScopeConflict, undefined)
})

testHost('access modes require explicit repo-relative scopes only for writes', () => {
  assert.deepEqual(writeSafety.normalizeWriteAccess({ repoPath: 'D:\\repo', writeScopes: [] }), {
    accessMode: 'read', writeScopes: [],
  })
  assert.deepEqual(writeSafety.normalizeWriteAccess({ repoPath: 'D:\\repo', accessMode: 'write', writeScopes: ['src/lib'] }), {
    accessMode: 'write', writeScopes: ['src/lib'],
  })
  for (const writeScopes of [['src']]) {
    assert.throws(() => writeSafety.normalizeWriteAccess({ repoPath: 'D:\\repo', writeScopes }))
  }
  for (const writeScopes of [[], undefined]) {
    assert.throws(() => writeSafety.normalizeWriteAccess({ repoPath: 'D:\\repo', accessMode: 'write', writeScopes }))
  }
  for (const writeScopes of [['../outside'], ['.git/objects'], ['package.json'], ['D:\\repo\\src']]) {
    assert.throws(() => writeSafety.normalizeWriteAccess({ repoPath: 'D:\\repo', accessMode: 'write', writeScopes }))
  }
})

testHost('collab progress and finish denials include the exact active task id for missing or mismatched taskIds', async t => {
  const worker = await setup(t, [activeTask(path.resolve('.write-safety-fixture'), { accessMode: 'read', writeScopes: [] })])
  for (const name of ['collab_progress', 'collab_finish']) {
    for (const args of [
      { summary: 'missing id' },
      { taskId: 'collab-active-without-prefix', summary: 'wrong id' },
      { taskId: '70b72f4b-3a98-4b25-a1de-b976eae415ea', summary: 'id without collab- prefix' },
      { taskId: '', summary: 'empty id' },
    ]) {
      const prepared = await worker.prepare(name, args)
      assert.equal(prepared.kind, 'post-result', `${name} ${JSON.stringify(args)} must be denied`)
      assert.equal(prepared.result.isError, true)
      assert.match(prepared.result.error.message, /collaboration task ID does not match the active task/)
      assert.match(prepared.result.error.message, /pass taskId "collab-active" \(include the full collab- prefix\)/)
    }
    const allowed = await worker.prepare(name, { taskId: 'collab-active', summary: 'correct id' })
    assert.equal(allowed.kind, 'dispatch', `${name} with the full active task id is allowed`)
  }
  assert.equal(worker.calls.length, 0, 'guard must decide before any tool body is dispatched')
})

testHost('official ToolsService pipeline allows only scoped reads and scoped writes', async t => {
  const worker = await setup(t, [activeTask(path.resolve('.write-safety-fixture'), { accessMode: 'read', writeScopes: [] })])
  const read = await worker.prepare('read', { file_path: 'src/input.js' })
  assert.equal(read.kind, 'dispatch')
  const readWrite = await worker.prepare('write', { file_path: 'src/output.js', content: 'x' })
  assert.equal(readWrite.kind, 'post-result')
  assert.equal(readWrite.result.isError, true)
  assert.match(readWrite.result.error.message, /read-only|read only|只读/i)

  worker.setTasks([activeTask(worker.repoPath)])
  const allowedWrite = await worker.prepare('write', { file_path: 'src/output.js', content: 'x' })
  assert.equal(allowedWrite.kind, 'dispatch')
  const outsideWrite = await worker.prepare('edit', { file_path: '../outside.js', old_string: 'a', new_string: 'b' })
  assert.equal(outsideWrite.kind, 'post-result')
  assert.equal(outsideWrite.result.isError, true)
  assert.equal(worker.calls.length, 0, 'prepare denial must happen before any tool body is dispatched')
})

testHost('official ToolsService pipeline keeps only write constraints and repo path checks while allowing every other tool', async t => {
  const readOnly = activeTask(path.resolve('.write-safety-fixture'), { accessMode: 'read', writeScopes: [] })
  const worker = await setup(t, [readOnly])
  for (const name of ['bash', 'pwsh', 'shell', 'grep', 'glob', 'ops_bash', 'ops_shell', 'ops_discover_tools', 'ops_inspect_local_file', 'ops_grep', 'ops_glob', 'skill', 'load_skill', 'use_skill', 'vision_toolkit_activate', 'node', 'exec', 'unknown_tool', 'read_mcp_resource', 'mcp__godot__get_project_info']) {
    const prepared = await worker.prepare(name, { command: 'echo safe', pattern: 'x', path: '.', file_path: 'src/input.js' })
    assert.equal(prepared.kind, 'dispatch', `${name} should be allowed`)
  }
  for (const name of ['grep', 'glob', 'ops_grep', 'ops_glob']) {
    const outside = await worker.prepare(name, { pattern: 'x', path: '../outside' })
    assert.equal(outside.kind, 'post-result', `${name} must enforce the repo boundary`)
    assert.match(outside.result.error.message, /outside repoPath|search path/)
    const hidden = await worker.prepare(name, { pattern: 'x', path: '.git' })
    assert.equal(hidden.kind, 'post-result', `${name} must not read .git`)
  }
  const readOutside = await worker.prepare('read', { file_path: '../outside.js' })
  assert.equal(readOutside.kind, 'post-result')
  assert.match(readOutside.result.error.message, /outside repoPath/)
  const ptc = await worker.prepare('run_code', { command: 'echo safe' })
  assert.doesNotMatch(ptc.result?.error?.message || '', /session-collab write safety/i, 'PTC must not be denied by the write guard')
  const deniedWrite = await worker.prepare('write', { file_path: 'src/output.js', content: 'x' })
  assert.equal(deniedWrite.kind, 'post-result')
  assert.equal(deniedWrite.result.isError, true)
  assert.match(deniedWrite.result.error.message, /read-only/)

  worker.setTasks([activeTask(path.resolve('.write-safety-fixture'))])
  const allowedWriteShell = await worker.prepare('bash', { command: 'echo allowed' })
  assert.equal(allowedWriteShell.kind, 'dispatch', 'write tasks allow shell now')
  const allowedWrite = await worker.prepare('write', { file_path: 'src/output.js', content: 'x' })
  assert.equal(allowedWrite.kind, 'dispatch')
  const outsideWrite = await worker.prepare('edit', { file_path: '../outside.js', old_string: 'a', new_string: 'b' })
  assert.equal(outsideWrite.kind, 'post-result')
  assert.equal(outsideWrite.result.isError, true)
})

testHost('fallback metadata on a generic task does not downgrade write access to read-only', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, {
    taskKind: 'delegate', review: { fallbackStatus: 'stopped', fallbackReason: 'old generic fallback metadata' },
  })])
  const newGeneric = await worker.prepare('write', { file_path: 'src/output.js', content: 'x' })
  assert.equal(newGeneric.kind, 'dispatch')

  worker.setTasks([activeTask(repoPath, { review: { fallbackStatus: 'stopped' } })])
  const legacyGeneric = await worker.prepare('write', { file_path: 'src/output.js', content: 'x' })
  assert.equal(legacyGeneric.kind, 'dispatch')
})

testHost('spawn review honors explicit write scopes while legacy review stays read-only', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, {
    origin: 'spawn', collabRoleId: 'review', taskKind: 'delegate', accessMode: 'write', writeScopes: ['src'],
  })])
  const spawnWrite = await worker.prepare('write', { file_path: 'src/output.js', content: 'x' })
  assert.equal(spawnWrite.kind, 'dispatch')

  worker.setTasks([activeTask(repoPath, {
    origin: 'legacy-review', taskKind: 'review', accessMode: 'write', writeScopes: ['src'],
  })])
  const legacyWrite = await worker.prepare('write', { file_path: 'src/output.js', content: 'x' })
  assert.equal(legacyWrite.kind, 'post-result')
  assert.equal(legacyWrite.result.isError, true)
})

testHost('delivery-unknown keeps write authorization while completed restores Host permissions', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, { status: 'delivery-unknown' })])
  assert.equal((await worker.prepare('write', { file_path: 'src/file.js', content: 'x' })).kind, 'dispatch')

  const staleWrite = await worker.prepare('write', { file_path: 'src/file.js', content: 'stale' })
  assert.equal(staleWrite.kind, 'dispatch')
  worker.setTasks([activeTask(repoPath, { status: 'completed' })])
  const staleOutcome = await worker.pipeline.dispatch(staleWrite.exec)
  assert.equal(staleOutcome.result.isError, true)
  assert.match(staleOutcome.result.error.message, /authorization ended/)
  assert.equal(worker.calls.length, 0)

  assert.equal((await worker.prepare('read', { file_path: 'src/file.js' })).kind, 'dispatch')
  assert.equal(worker.calls.length, 0)
  await assert.rejects(
    () => worker.root.waterfall('fs/write-intent', {
      targetKey: 'opaque', displayPath: 'src/file.js', actualPath: path.join(worker.repoPath, 'src', 'file.js'),
    }, staleWrite.exec, () => Promise.resolve(undefined)),
    /task authorization ended/,
  )
})

testHost('queued same-path write revalidates task authorization after the path lease is released', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  let entered = 0
  const releases = []
  const worker = await setup(t, [activeTask(repoPath)], {
    onCall: async () => {
      const index = releases.length
      let release
      releases.push({ promise: new Promise(resolve => { release = resolve }), resolve: () => release() })
      entered += 1
      await releases[index].promise
      return { ok: true }
    },
  })
  const first = await worker.prepare('write', { file_path: 'src/shared.js', content: '1' })
  const second = await worker.prepare('write', { file_path: 'src/shared.js', content: '2' })
  assert.equal(first.kind, 'dispatch')
  assert.equal(second.kind, 'dispatch')
  const firstDispatch = worker.pipeline.dispatch(first.exec)
  for (let i = 0; i < 20 && releases.length < 1; i += 1) await new Promise(setImmediate)
  const secondDispatch = worker.pipeline.dispatch(second.exec)
  for (let i = 0; i < 5; i += 1) await new Promise(setImmediate)
  assert.equal(entered, 1)
  worker.setTasks([activeTask(repoPath, { status: 'completed' })])
  releases[0].resolve()
  const firstOutcome = await firstDispatch
  assert.equal(firstOutcome.result.isError, false)
  const secondOutcome = await secondDispatch
  assert.equal(secondOutcome.result.isError, true)
  assert.match(secondOutcome.result.error.message, /authorization ended|path lease|ended/)
  assert.equal(entered, 1, 'the queued write must not enter its body after task completion')
})

testHost('unknown task state fails closed instead of restoring unrestricted tools', async t => {
  const worker = await setup(t, [activeTask(path.resolve('.write-safety-fixture'))])
  worker.setListFailure(true)
  const failedRead = await worker.prepare('read', { file_path: 'src/file.js' })
  assert.equal(failedRead.kind, 'post-result')
})

testHost('removing the last task releases the session instead of leaving it permanently unknown', async t => {
  const worker = await setup(t, [activeTask(path.resolve('.write-safety-fixture'))])
  const before = await worker.prepare('read', { file_path: 'src/file.js' })
  assert.equal(before.kind, 'dispatch')
  worker.setTasks([])
  const after = await worker.prepare('read', { file_path: 'src/file.js' })
  assert.equal(after.kind, 'dispatch')
  const bash = await worker.prepare('bash', { command: 'echo ok' })
  assert.equal(bash.kind, 'dispatch')
})

testHost('stopped tasks do not lock the target session', async t => {
  const worker = await setup(t, [activeTask(path.resolve('.write-safety-fixture'), { status: 'stopped' })])
  const read = await worker.prepare('read', { file_path: 'src/file.js' })
  assert.equal(read.kind, 'dispatch')
})

testHost('1.10.0 failing authorization projection fails closed for an installed guard', async t => {
  const worker = await setup(t, [activeTask(path.resolve('.write-safety-fixture'), { accessMode: 'read', writeScopes: [] })])
  await worker.prepare('read', { file_path: 'src/file.js' })
  worker.setListFailure(true)
  const write = await worker.prepare('write', { file_path: 'src/file.js', content: 'x' })
  assert.equal(write.kind, 'post-result')
  assert.match(write.result.error.message, /task state is unknown/)
  const read = await worker.prepare('read', { file_path: 'src/file.js' })
  assert.equal(read.kind, 'post-result')
})

testHost('1.10.0 a fresh guard uses its own projection and has no historical target memory', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const first = await setup(t, [activeTask(repoPath)])
  const before = await first.prepare('read', { file_path: 'src/file.js' })
  assert.equal(before.kind, 'dispatch')
  await first.dispose()
  const second = await setup(t, [])
  const after = await second.prepare('read', { file_path: 'src/file.js' })
  assert.equal(after.kind, 'dispatch')
  const write = await second.prepare('write', { file_path: 'src/file.js', content: 'x' })
  assert.equal(write.kind, 'dispatch')
})

testHost('1.10.0 authorizationRevision survives status and progress updates for in-flight writes', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const releases = []
  const worker = await setup(t, [activeTask(repoPath, { status: 'dispatching' })], {
    onCall: async () => {
      const index = releases.length
      let release
      releases.push({ promise: new Promise(resolve => { release = resolve }), resolve: () => release() })
      await releases[index].promise
      return { ok: true }
    },
  })
  const first = await worker.prepare('write', { file_path: 'src/shared.js', content: '1' })
  const second = await worker.prepare('write', { file_path: 'src/shared.js', content: '2' })
  assert.equal(first.kind, 'dispatch')
  assert.equal(second.kind, 'dispatch')
  const firstDispatch = worker.pipeline.dispatch(first.exec)
  for (let i = 0; i < 20 && releases.length < 1; i += 1) await new Promise(setImmediate)
  const secondDispatch = worker.pipeline.dispatch(second.exec)
  for (let i = 0; i < 5; i += 1) await new Promise(setImmediate)
  worker.setTasks([activeTask(repoPath, { status: 'dispatched', lastMutationRevision: 9 })])
  releases[0].resolve()
  await firstDispatch
  for (let i = 0; i < 20 && releases.length < 2; i += 1) await new Promise(setImmediate)
  assert.equal(releases.length, 2, 'second write proceeds after progress-only changes')
  releases[1].resolve()
  const secondOutcome = await secondDispatch
  assert.equal(secondOutcome.result.isError, false)
})

testHost('1.10.0 narrowing writeScopes rejects an in-flight write', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const releases = []
  const worker = await setup(t, [activeTask(repoPath)], {
    onCall: async () => {
      const index = releases.length
      let release
      releases.push({ promise: new Promise(resolve => { release = resolve }), resolve: () => release() })
      await releases[index].promise
      return { ok: true }
    },
  })
  const first = await worker.prepare('write', { file_path: 'src/shared.js', content: '1' })
  const second = await worker.prepare('write', { file_path: 'src/shared.js', content: '2' })
  const firstDispatch = worker.pipeline.dispatch(first.exec)
  for (let i = 0; i < 20 && releases.length < 1; i += 1) await new Promise(setImmediate)
  worker.setTasks([activeTask(repoPath, { writeScopes: ['docs'] })])
  releases[0].resolve()
  await firstDispatch
  const secondOutcome = await worker.pipeline.dispatch(second.exec)
  assert.equal(secondOutcome.result.isError, true)
  assert.match(secondOutcome.result.error.message, /authorization ended|path lease|ended/)
  assert.equal(releases.length, 1)
})

testHost('tools/execute serializes writes to the same resolved path and releases after completion', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  let active = 0
  let maxActive = 0
  const releases = []
  const worker = await setup(t, [activeTask(repoPath)], {
    onCall: async () => {
      const index = releases.length
      let release
      releases.push({ promise: new Promise(resolve => { release = resolve }), resolve: () => release() })
      active += 1
      maxActive = Math.max(maxActive, active)
      await releases[index].promise
      active -= 1
      return { ok: true }
    },
  })
  const first = await worker.prepare('write', { file_path: 'src/shared.js', content: '1' })
  const second = await worker.prepare('write', { file_path: 'src/shared.js', content: '2' })
  assert.equal(first.kind, 'dispatch')
  assert.equal(second.kind, 'dispatch')
  const firstDispatch = worker.pipeline.dispatch(first.exec)
  for (let i = 0; i < 20 && releases.length < 1; i += 1) await new Promise(setImmediate)
  const secondDispatch = worker.pipeline.dispatch(second.exec)
  for (let i = 0; i < 5; i += 1) await new Promise(setImmediate)
  assert.equal(releases.length, 1, 'second write must wait while first holds the same path lease')
  assert.equal(maxActive, 1)
  releases[0].resolve()
  await firstDispatch
  for (let i = 0; i < 20 && releases.length < 2; i += 1) await new Promise(setImmediate)
  assert.equal(releases.length, 2)
  releases[1].resolve()
  const secondOutcome = await secondDispatch
  assert.equal(secondOutcome.result.isError, false)
  assert.equal(maxActive, 1)

  const third = await worker.prepare('write', { file_path: 'src/other.js', content: '3' })
  const fourth = await worker.prepare('write', { file_path: 'src/shared.js', content: '4' })
  const thirdDispatch = worker.pipeline.dispatch(third.exec)
  const fourthDispatch = worker.pipeline.dispatch(fourth.exec)
  for (let i = 0; i < 20 && releases.length < 4; i += 1) await new Promise(setImmediate)
  assert.equal(releases.length, 4, 'different paths can execute in parallel')
  assert.equal(maxActive, 2)
  releases[2].resolve()
  releases[3].resolve()
  await Promise.all([thirdDispatch, fourthDispatch])
})

testHost('filesystem intent hook checks the Host-resolved target and protected paths', async t => {
  const worker = await setup(t, [activeTask(path.resolve('.write-safety-fixture'))])
  const prepared = await worker.prepare('write', { file_path: 'src/file.js', content: 'x' })
  assert.equal(prepared.kind, 'dispatch')
  const intent = (target, exec) => worker.root.waterfall('fs/write-intent', target, exec, () => Promise.resolve(undefined))
  await assert.rejects(intent({ targetKey: 'opaque', displayPath: 'src/file.js', actualPath: path.join(worker.repoPath, 'outside', 'escape.js') }, prepared.exec))
  await assert.rejects(intent({ targetKey: 'opaque', displayPath: 'src/file.js', actualPath: path.join(worker.repoPath, '.git', 'config') }, prepared.exec))
  await assert.rejects(intent({ targetKey: 'opaque', displayPath: 'src/file.js', actualPath: path.join(worker.repoPath, 'package.json') }, prepared.exec))
})

testHost('dispose waits for an active target turn before removing its scoped write guard', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, { accessMode: 'read', writeScopes: [] })])
  let releaseIdle
  const idle = new Promise(resolve => { releaseIdle = resolve })
  worker.agent.status = 'running'
  worker.agent.whenIdle = () => idle
  let finished = false
  const disposing = worker.dispose().then(() => { finished = true })
  for (let i = 0; i < 10; i += 1) await new Promise(setImmediate)
  assert.equal(finished, false, 'dispose must wait while the target turn is still active')
  const guarded = await worker.prepare('write', { file_path: 'src/still-guarded.js', content: 'x' })
  assert.equal(guarded.kind, 'post-result')
  assert.equal(guarded.result.isError, true)
  worker.agent.status = 'idle'
  releaseIdle()
  await disposing
  assert.equal(finished, true)
  const unguarded = await worker.prepare('write', { file_path: 'src/after-dispose.js', content: 'x' })
  assert.equal(unguarded.kind, 'dispatch')
})

testHost('dispose keeps the guard for a target that never became idle within the timeout, then cleans up when it stops', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, { accessMode: 'read', writeScopes: [] })])
  let releaseIdle
  const idle = new Promise(resolve => { releaseIdle = resolve })
  worker.agent.status = 'running'
  worker.agent.whenIdle = () => idle
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const disposing = worker.dispose()
  for (let i = 0; i < 10; i += 1) await new Promise(setImmediate)
  t.mock.timers.tick(30_000)
  await disposing
  const guarded = await worker.prepare('write', { file_path: 'src/still-guarded.js', content: 'x' })
  assert.equal(guarded.kind, 'post-result')
  assert.equal(guarded.result.isError, true)
  worker.agent.status = 'idle'
  releaseIdle()
  for (let i = 0; i < 20; i += 1) await new Promise(setImmediate)
  const unguarded = await worker.prepare('write', { file_path: 'src/after-timeout.js', content: 'x' })
  assert.equal(unguarded.kind, 'dispatch')
})

testHost('dispose keeps the guard when the idle wait rejects', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, { accessMode: 'read', writeScopes: [] })])
  worker.agent.status = 'running'
  worker.agent.whenIdle = () => Promise.reject(new Error('idle check failed'))
  await worker.dispose()
  const guarded = await worker.prepare('write', { file_path: 'src/still-guarded.js', content: 'x' })
  assert.equal(guarded.kind, 'post-result')
  assert.equal(guarded.result.isError, true)
})

testHost('a failed successor install keeps the previous registration so a later retry can take over', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, { accessMode: 'read', writeScopes: [] })])
  await assert.rejects(() => writeSafety.installWriteSafetyGuard(worker.root, { getActiveGrant: () => { throw new Error('temporary list failure') } }), /temporary list failure/)
  const successor = await writeSafety.installWriteSafetyGuard(worker.root, { getActiveGrant: buildActiveIndex([activeTask(repoPath, { accessMode: 'read', writeScopes: [] })]).get.bind(buildActiveIndex([activeTask(repoPath, { accessMode: 'read', writeScopes: [] })])) })
  t.after(() => successor())
  await worker.dispose()
  const write = await worker.prepare('write', { file_path: 'src/after-takeover.js', content: 'x' })
  assert.equal(write.kind, 'post-result')
})

testHost('an agent disposed before dispose starts does not touch the draining flag', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, { accessMode: 'read', writeScopes: [] })])
  worker.agent.whenIdle = () => new Promise(() => {})
  let error
  try {
    worker.root.emit('agent/disposed', { agent: worker.agent })
    for (let i = 0; i < 20; i += 1) await new Promise(setImmediate)
  } catch (caught) { error = caught }
  assert.equal(error, undefined)
})

testHost('removing the last stalled target during dispose finishes cleanup', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, { accessMode: 'read', writeScopes: [] })])
  let releaseIdle
  const idle = new Promise(resolve => { releaseIdle = resolve })
  worker.agent.status = 'running'
  worker.agent.whenIdle = () => idle
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const disposing = worker.dispose()
  for (let i = 0; i < 10; i += 1) await new Promise(setImmediate)
  t.mock.timers.tick(30_000)
  await disposing
  worker.root.emit('agent/disposed', { agent: worker.agent })
  for (let i = 0; i < 20; i += 1) await new Promise(setImmediate)
  const unguarded = await worker.prepare('write', { file_path: 'src/after-exit.js', content: 'x' })
  assert.equal(unguarded.kind, 'dispatch')
})

testHost('a successor module instance force-cleans a stalled guard left by the previous plugin load', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const tasks = [activeTask(repoPath, { accessMode: 'read', writeScopes: [] })]
  let guardDisposed = false
  let guardCount = 0
  const agent = {
    id: 'session-worker',
    session: { header: { cwd: repoPath } },
    ctx: { tools: { guard() { guardCount += 1; return () => { guardDisposed = true } } } },
    status: 'running',
    whenIdle: () => new Promise(() => {}),
  }
  const listeners = new Map()
  const ctx = {
    tools: {},
    on(name, listener) {
      const set = listeners.get(name) || new Set()
      listeners.set(name, set)
      set.add(listener)
      return () => set.delete(listener)
    },
    get(name) { return name === 'agents' ? { list: () => [agent] } : undefined },
    logger: { warn() {} },
  }
  const first = await import('../write-safety.js?stalled-loader=1')
  const disposeFirst = await first.installWriteSafetyGuard(ctx, { getActiveGrant: id => buildActiveIndex(tasks).get(id) ?? null })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const disposing = disposeFirst()
  for (let i = 0; i < 10; i += 1) await new Promise(setImmediate)
  t.mock.timers.tick(30_000)
  await disposing
  assert.equal(guardDisposed, false, 'stalled target keeps its guard while the turn is active')

  const second = await import('../write-safety.js?stalled-loader=2')
  const disposeSecond = await second.installWriteSafetyGuard(ctx, { getActiveGrant: id => buildActiveIndex(tasks).get(id) ?? null })
  assert.equal(guardDisposed, true, 'the successor must dispose the stale guard from the previous module instance')
  assert.equal(guardCount, 2)
  agent.status = 'idle'
  agent.whenIdle = () => Promise.resolve()
  await disposeSecond()
})

testHost('successor with a new plugin context sharing the host root takes over the previous guard', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  let guardDisposed = false
  const agent = {
    id: 'session-worker',
    ctx: { tools: { guard() { return () => { guardDisposed = true } } } },
  }
  const eventRoot = {
    on() { return () => {} },
  }
  const makeCtx = () => ({
    tools: {},
    root: eventRoot,
    on() { return () => {} },
    get(name) { return name === 'agents' ? { list: () => [agent] } : undefined },
  })
  const tasks = [activeTask(repoPath, { accessMode: 'read', writeScopes: [] })]
  const disposeA = await writeSafety.installWriteSafetyGuard(makeCtx(), { getActiveGrant: id => buildActiveIndex(tasks).get(id) ?? null })
  const disposeB = await writeSafety.installWriteSafetyGuard(makeCtx(), { getActiveGrant: id => buildActiveIndex(tasks).get(id) ?? null })
  assert.equal(guardDisposed, true)
  await disposeB()
  await disposeA()
})

testHost('write-safety listeners bind to the host root context so plugin unload keeps guard policy working', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const agent = {
    id: 'session-worker',
    session: { header: { cwd: repoPath } },
    ctx: { tools: { guard() { return () => {} } } },
  }
  const rootEvents = new Map()
  const eventRoot = {
    on(name) {
      const set = rootEvents.get(name) || new Set()
      rootEvents.set(name, set)
      const listener = () => {}
      set.add(listener)
      return () => set.delete(listener)
    },
  }
  const ctx = {
    tools: {},
    root: eventRoot,
    on() { throw new Error('write safety must not bind listeners to the unloadable plugin context') },
    get(name) { return name === 'agents' ? { list: () => [agent] } : undefined },
  }
  const tasks = [activeTask(repoPath, { accessMode: 'read', writeScopes: [] })]
  const dispose = await writeSafety.installWriteSafetyGuard(ctx, { getActiveGrant: id => buildActiveIndex(tasks).get(id) ?? null })
  t.after(() => dispose())
  assert.ok(rootEvents.has('tools/pre-execute'))
  assert.ok(rootEvents.has('tools/execute'))
  assert.ok(rootEvents.has('agent/created'))
})

testHost('a late agent/created callback cannot reinstall its guard after dispose', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  let block = false
  let release
  const gate = new Promise(resolve => { release = resolve })
  const worker = await setup(t, [], {
    onListTasks: async () => {
      if (block) {
        block = false
        await gate
      }
    },
  })
  worker.setTasks([activeTask(repoPath, { accessMode: 'read', writeScopes: [] })])
  block = true
  worker.root.emit('agent/created', { agent: worker.agent })
  for (let i = 0; i < 10; i += 1) await new Promise(setImmediate)
  await worker.dispose()
  release()
  for (let i = 0; i < 20; i += 1) await new Promise(setImmediate)
  const write = await worker.prepare('write', { file_path: 'src/late-callback.js', content: 'x' })
  assert.equal(write.kind, 'dispatch', 'the old guard must not be installed after cleanup')
})

testHost('write safety resolves the event root without touching ctx.root', async () => {
  const listeners = new Map()
  const root = {
    on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name) },
  }
  const tools = { guard() { return () => {} } }
  const ctx = new Proxy({ on: root.on, tools }, {
    get(target, prop, receiver) {
      if (prop === 'root') throw new Error('cannot get property "root" without inject')
      if (prop === Symbol.for('cordis.root')) return root
      return Reflect.get(target, prop, receiver)
    },
  })
  const dispose = await writeSafety.installWriteSafetyGuard(ctx, { getActiveGrant: () => null })
  assert.equal(listeners.has('tools/pre-execute'), true)
  await dispose()
  assert.equal(listeners.size, 0)
})

testHost('configured read-only reference roots extend reads and searches without granting writes', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const referenceRoot = path.resolve('.write-safety-reference-fixture')
  const readOnly = activeTask(repoPath, { accessMode: 'read', writeScopes: [], readOnlyReferenceRoots: [referenceRoot] })
  const worker = await setup(t, [readOnly])
  const insideRead = await worker.prepare('read', { file_path: '../.write-safety-reference-fixture/docs/api.md' })
  assert.equal(insideRead.kind, 'dispatch')
  const insideSearch = await worker.prepare('ops_grep', { pattern: 'api', path: '../.write-safety-reference-fixture/docs' })
  assert.equal(insideSearch.kind, 'dispatch')
  const insideRootSearch = await worker.prepare('glob', { pattern: '**/*.md', path: '../.write-safety-reference-fixture' })
  assert.equal(insideRootSearch.kind, 'dispatch')
  const outsideRead = await worker.prepare('read', { file_path: '../outside-reference.md' })
  assert.equal(outsideRead.kind, 'post-result')
  assert.match(outsideRead.result.error.message, /outside repoPath/)
  const gitRead = await worker.prepare('read', { file_path: '../.write-safety-reference-fixture/.git/config' })
  assert.equal(gitRead.kind, 'post-result')
  assert.match(gitRead.result.error.message, /outside repoPath/)
  const gitSearch = await worker.prepare('grep', { pattern: 'x', path: '../.write-safety-reference-fixture/.git' })
  assert.equal(gitSearch.kind, 'post-result')

  worker.setTasks([activeTask(repoPath, { readOnlyReferenceRoots: [referenceRoot] })])
  const referenceWrite = await worker.prepare('write', { file_path: '../.write-safety-reference-fixture/docs/new.md', content: 'x' })
  assert.equal(referenceWrite.kind, 'post-result')
  assert.equal(referenceWrite.result.isError, true)
  assert.match(referenceWrite.result.error.message, /outside explicit writeScopes|outside repoPath|protected/i)
})

testHost('read-only roots allow listed read/search tools but reject sensitive paths and root-as-file', async t => {
  const repoPath = path.resolve('.write-safety-fixture')
  const referenceRoot = path.resolve('.write-safety-reference-fixture')
  const worker = await setup(t, [activeTask(repoPath, { accessMode: 'read', writeScopes: [], readOnlyReferenceRoots: [referenceRoot] })])
  for (const name of ['read', 'read_image']) {
    const allowed = await worker.prepare(name, { file_path: '../.write-safety-reference-fixture/docs/api.md' })
    assert.equal(allowed.kind, 'dispatch', `${name} should read allowlisted file`)
    const rootAsFile = await worker.prepare(name, { file_path: '../.write-safety-reference-fixture' })
    assert.equal(rootAsFile.kind, 'post-result', `${name} must not read reference root as file`)
    for (const secret of ['.env', '.env.local', 'credentials.json', 'secrets.json', 'auth.json', 'cookies.txt', 'docs/id_rsa', 'certs/server.pem', 'private.key', '.dsh/token', '.ssh/id_ed25519', 'profiles/a.txt', 'sessions/s.txt', 'credentials/a.txt']) {
      const blocked = await worker.prepare(name, { file_path: `../.write-safety-reference-fixture/${secret}` })
      assert.equal(blocked.kind, 'post-result', `${name} must reject ${secret}`)
    }
  }
  for (const name of ['grep', 'glob', 'ops_grep', 'ops_glob']) {
    const allowed = await worker.prepare(name, { pattern: 'x', path: '../.write-safety-reference-fixture/docs' })
    assert.equal(allowed.kind, 'dispatch', `${name} should search allowlisted root`)
    const rootSearch = await worker.prepare(name, { pattern: 'x', path: '../.write-safety-reference-fixture' })
    assert.equal(rootSearch.kind, 'dispatch', `${name} should search reference root directory`)
    for (const secretDir of ['.git', '.dsh', '.ssh', 'profiles', 'sessions', 'credentials']) {
      const blocked = await worker.prepare(name, { pattern: 'x', path: `../.write-safety-reference-fixture/${secretDir}` })
      assert.equal(blocked.kind, 'post-result', `${name} must reject ${secretDir}`)
    }
  }
})

testHost('reference root junction escaping outside is rejected by realpath containment', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'session-collab-ref-junction-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const referenceRoot = path.join(base, 'ref')
  const outside = path.join(base, 'outside')
  await mkdir(path.join(referenceRoot, 'docs'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(referenceRoot, 'docs', 'api.md'), 'safe reference\n')
  await writeFile(path.join(outside, 'secret.txt'), 'outside secret\n')
  await symlink(outside, path.join(referenceRoot, 'link'), 'junction')
  const repoPath = path.resolve('.write-safety-fixture')
  const worker = await setup(t, [activeTask(repoPath, { accessMode: 'read', writeScopes: [], readOnlyReferenceRoots: [referenceRoot] })])
  const inside = await worker.prepare('read', { file_path: path.join(referenceRoot, 'docs', 'api.md') })
  assert.equal(inside.kind, 'dispatch')
  const escapedRead = await worker.prepare('read', { file_path: path.join(referenceRoot, 'link', 'secret.txt') })
  assert.equal(escapedRead.kind, 'post-result')
  assert.match(escapedRead.result.error.message, /outside repoPath/)
  const escapedSearch = await worker.prepare('ops_grep', { pattern: 'secret', path: path.join(referenceRoot, 'link') })
  assert.equal(escapedSearch.kind, 'post-result')
})

testHost('1.9.0 unknown task status still fails closed', async t => {
  const worker = await setup(t, [activeTask(path.resolve('.write-safety-fixture'), { status: 'future-status' })])
  const read = await worker.prepare('read', { file_path: 'src/file.js' })
  assert.equal(read.kind, 'post-result')
  assert.match(read.result.error.message, /task state is unknown/)
})
