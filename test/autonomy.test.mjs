import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { access, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as plugin from '../index.js'

const hostRoot = process.env.DSH_HOST_ROOT || 'D:/DeepSeek Harness/resources/app/dsh'
const hostEntry = name => [hostRoot, path.resolve(hostRoot, '..')]
  .map(root => path.join(root, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js'))
  .find(file => existsSync(file)) ?? path.join(hostRoot, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')
let host
try {
  await access(hostEntry('dsh-system-prompt'))
  const [{ Context }, { SystemPrompt, renderContextSections }, { ToolsService }, { createScope }] = await Promise.all(
    ['cordis', 'dsh-system-prompt', 'dsh-tools', 'dsh-scope'].map(name => import(pathToFileURL(hostEntry(name)).href)),
  )
  host = { Context, SystemPrompt, renderContextSections, ToolsService, createScope }
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}

const contract = (name, fn) => test(name, { skip: !host && 'installed DSH prompt contract unavailable; set DSH_HOST_ROOT' }, fn)
const policyName = 'session-collab:review-policy'
const toolNames = ['collab_delegate', 'collab_status', 'collab_finish', 'collab_cancel', 'collab_recover', 'collab_progress', 'collab_spawn', 'collab_review']

async function fixture(t, proactivity = 'normal', maxAutoCollabPerTask = 0, workspacePolicies = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'session-collab-autonomy-'))
  const root = new host.Context()
  root.provide('sessionProjections', { async register() { return () => {} } })
  root.provide('workspaceRegistry', { list() { return [{ id: 'workspace-off', path: temp, sessionIds: ['session-workspace-off'] }] }, archivedSessionIds: [] })
  await root.plugin(host.SystemPrompt, {})
  await root.plugin(host.ToolsService, {})
  let disposeRoot
  if (typeof root.tools.setRoot === 'function') {
    let included
    disposeRoot = root.tools.setRoot({
      register() { throw new Error('test root registry only includes ToolsService registrations') },
      include(source) {
        included = source
        return () => { if (included === source) included = undefined }
      },
      get(name, scope) { return included?.get(name, scope) },
      getAll(scope) { return included?.getAll(scope) ?? [] },
    })
  } else {
    root.tools.setExecutor({ describe: schemas => ({ schemas }) })
  }
  root.provide('connection', { fetch: { register() { return () => {} } } })
  const fiber = root.plugin(plugin, { stateFile: path.join(temp, 'tasks.json'), reviewSettings: { defaultWorkspace: temp, collabProactivity: proactivity, maxAutoCollabPerTask, workspacePolicies } })
  await fiber.await()
  await new Promise(resolve => setImmediate(resolve))
  await fiber.await()
  t.after(async () => {
    disposeRoot?.()
    await root.fiber.dispose()
    while (root.fiber.inertia) await root.fiber.inertia
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try { await rm(temp, { recursive: true, force: true }); break }
      catch (error) {
        if (error?.code !== 'ENOTEMPTY' || attempt === 5) throw error
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
  })
  async function source(id = 'session-source', options = {}) {
    const agent = { id, session: { id, header: { id, cwd: options.cwd || temp, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}) } } }
    const scope = host.createScope(root, agent)
    t.after(() => scope.dispose())
    let scoped
    const fiber = scope.ctx.inject(['systemPrompt', 'tools'], context => { scoped = context })
    await fiber.await()
    let toolSet
    if (typeof scoped.tools.resolve === 'function') {
      toolSet = await scoped.tools.resolve({ agent, signal: new AbortController().signal })
      t.after(() => toolSet.dispose())
    }
    return { agent, scope, scoped, context: { agent, scope: agent, ...(toolSet ? { toolSet } : {}) } }
  }
  return { root, fiber, source }
}

function policy(assembly) {
  return host.renderContextSections(assembly).find(section => section.name === policyName)?.text || ''
}

contract('official prompt collector supplies autonomous review rules to independent engineering scopes', async t => {
  const { root, source } = await fixture(t)
  for (const id of ['session-default', 'session-stack', 'session-engineering']) {
    const { context } = await source(id)
    const assembly = await root.systemPrompt.assemble(context)
    const text = policy(assembly)
    assert.match(text, /非平凡代码变更.*复杂逻辑.*风险较大的修复/)
    assert.match(text, /自测.*主动.*collab_review/)
    assert.match(text, /无需用户.*按钮.*点名.*提醒/)
    assert.match(text, /低风险.*不必审查/)
    assert.match(text, /dsh-stack/)
    assert.match(text, /target-session.*同一目标会话.*串行.*不同目标会话.*并行.*不按同仓库或全局并发数排队/)
    assert.match(text, /maxConcurrent.*兼容.*archiveConcurrency.*自动归档worker/)
    assert.match(text, /被审来源会话.*同一实际工作区/)
    assert.match(text, /用户明确指定审查目标时优先遵从/)
    assert.match(text, /验收标准/)
    assert.equal(assembly.contexts.filter(section => section.name === policyName).length, 1)
  }
})

contract('collabProactivity selects manual, low, normal and high prompt policies', async t => {
  const expected = [
    ['manual', /仅在主人（用户）明确要求.*不要主动发起.*不要主动建议/, /可主动安排独立复核/],
    ['low', /默认按需.*用户明确要求.*权限、安全、数据风险.*不要主动调用同砚/, /可主动安排独立复核/],
    ['normal', /非平凡代码变更.*复杂逻辑.*风险较大的修复.*自测.*主动.*collab_review/, /只在主人（用户）明确要求/],
    ['high', /保持积极.*默认先评估.*collab_spawn.*research\/verify.*避免重复派发/, /只在主人（用户）明确要求/],
  ]
  for (const [level, pattern, forbidden] of expected) {
    const { root, source } = await fixture(t, level)
    const { context } = await source(`session-proactivity-${level}`)
    const text = policy(await root.systemPrompt.assemble(context))
    assert.match(text, pattern, level)
    if (forbidden) assert.doesNotMatch(text, forbidden, level)
    assert.match(text, /不得再创建或委派审查者/, level)
  }
})

contract('maxAutoCollabPerTask defaults unlimited and applies only when configured', async t => {
  const unlimited = await fixture(t, 'high', 0)
  const unlimitedSource = await unlimited.source('session-unlimited')
  const unlimitedText = policy(await unlimited.root.systemPrompt.assemble(unlimitedSource.context))
  assert.doesNotMatch(unlimitedText, /每任务自动发起的协作不超过 \d+ 个/)
  const limited = await fixture(t, 'high', 3)
  const limitedSource = await limited.source('session-limited')
  const limitedText = policy(await limited.root.systemPrompt.assemble(limitedSource.context))
  assert.match(limitedText, /每任务自动发起的协作不超过 3 个/)
  const service = limited.root.get('sessionCollab')
  await service.reviews.updateSettings({ maxAutoCollabPerTask: 0 })
  const refreshed = policy(await limited.root.systemPrompt.assemble(limitedSource.context))
  assert.doesNotMatch(refreshed, /每任务自动发起的协作不超过 \d+ 个/)
})

contract('workspace policy overrides prompt and autonomy budget while explicit requests still bypass it', async t => {
  const configured = await fixture(t, 'normal', 4, {
    'workspace-off': { enabled: false, proactivity: 'high', maxAutoCollabPerTask: 2 },
  })
  const source = await configured.source('session-workspace-off', { workspaceId: 'workspace-off' })
  const text = policy(await configured.root.systemPrompt.assemble(source.context))
  assert.match(text, /本工作区覆盖策略/)
  assert.match(text, /已静默同砚自动协作/)
  assert.doesNotMatch(text, /保持积极.*避免重复派发/)

  const service = configured.root.get('sessionCollab')
  const budget = service.getAutonomyBudget({ sourceSessionId: 'session-workspace-off' })
  assert.equal(budget.policySource, 'workspace')
  assert.equal(budget.workspaceId, 'workspace-off')
  assert.equal(budget.enabled, false)
  assert.equal(budget.proactivity, 'high')
  assert.equal(budget.limit, 2)
  assert.equal(budget.blocked, true)
  await assert.rejects(service.assertAutonomyBudget({}, { agent: source.agent }), error => error?.code === 'autonomy-limit')
  const explicit = await service.assertAutonomyBudget({}, { agent: source.agent, explicit: true })
  assert.equal(explicit.blocked, false)
  assert.equal(explicit.explicit, true)

  const cwdSource = await configured.source('session-cwd-off', { cwd: path.join(source.agent.session.header.cwd, 'repo') })
  const cwdText = policy(await configured.root.systemPrompt.assemble(cwdSource.context))
  assert.match(cwdText, /本工作区覆盖策略/)
  assert.equal(configured.root.get('sessionCollab').getAutonomyBudget({ sourceSessionId: 'session-cwd-off' }).policySource, 'workspace')
})

contract('saving collabProactivity updates the live prompt policy', async t => {
  const { root, source } = await fixture(t)
  const service = root.get('sessionCollab')
  assert.equal(typeof service?.reviews?.updateSettings, 'function')
  const { context } = await source('session-proactivity-live')
  await service.reviews.updateSettings({ collabProactivity: 'manual' })
  assert.match(policy(await root.systemPrompt.assemble(context)), /仅在主人（用户）明确要求/)
  await service.reviews.updateSettings({ collabProactivity: 'high' })
  assert.match(policy(await root.systemPrompt.assemble(context)), /保持积极.*避免重复派发/)
})

contract('official complete prompt and runtime-context suppression retain the required review policy', async t => {
  const { root, source } = await fixture(t)
  const { scope, scoped, context } = await source()
  scoped.systemPrompt.section({ name: 'test:complete-persona', order: 0, complete: true, text: 'Engineering persona.' })
  scoped.systemPrompt.suppressRuntimeContext()
  const assembly = await root.systemPrompt.assemble(context)
  assert.deepEqual(assembly.sections.map(section => section.name), ['test:complete-persona'])
  assert.match(policy(assembly), /collab_review/)
  const { toolSet: _toolSet, ...refreshContext } = context
  assert.equal(policy(root.systemPrompt.refreshContext(assembly, refreshContext)), policy(assembly))
})

contract('official scoped tool restrictions remove rules when collaboration tools are unavailable', async t => {
  const { root, source } = await fixture(t)
  const { scoped, context } = await source()
  scoped.tools.restrict({ deny: ['collab_review', 'collab_spawn'] })
  const assembly = await root.systemPrompt.assemble(context)
  assert.equal(policy(assembly), '')
  assert.equal(assembly.tools.some(tool => tool.name === 'collab_review'), false)
  assert.equal(assembly.tools.some(tool => tool.name === 'collab_spawn'), false)
  assert.equal(assembly.tools.some(tool => tool.name === 'collab_delegate'), true)
  const { toolSet: _toolSet, ...refreshContext } = context
  assert.equal(policy(root.systemPrompt.refreshContext(assembly, refreshContext)), '')
})

contract('reviewer rules require progress and finish, forbid recursive reviewers, and bound the source follow-up', async t => {
  const { root, source } = await fixture(t)
  const { context } = await source('session-reviewer')
  const text = policy(await root.systemPrompt.assemble(context))
  assert.match(text, /作为被分配的审查者.*不得再创建或委派审查者/)
  assert.match(text, /collab_progress.*实际.*collab_finish/)
  assert.match(text, /自动回传.*唤醒/)
  assert.match(text, /来源自行核对结果.*必要时修复.*按上述原则选择复审/)
  assert.match(text, /无问题即结束.*无休止审查链/)
})

contract('official tool directory advertises autonomous review, same-reviewer delegation and automatic return', async t => {
  const { root, source } = await fixture(t)
  const { context } = await source()
  const tools = new Map((await root.systemPrompt.assemble(context)).tools.map(tool => [tool.name, tool]))
  assert.deepEqual([...tools.keys()].sort(), [...toolNames].sort())
  assert.match(tools.get('collab_review').description, /是否主动使用由同砚热情度档位决定/)
  assert.match(tools.get('collab_review').description, /dsh-stack.*同一实际工作区/)
  assert.match(tools.get('collab_review').description, /collab_progress.*collab_finish.*自动回传/)
  assert.match(tools.get('collab_delegate').description, /修复后的复审可继续委派同一审查者/)
  assert.match(tools.get('collab_delegate').description, /target-session.*同一目标会话.*串行.*不同目标会话.*并行/)
  assert.match(tools.get('collab_delegate').description, /exec\.explicit=true.*userRequested 自报绕过/)
  assert.match(tools.get('collab_spawn').description, /自动派发预算.*来源会话\+当前 turn\/root request/)
  assert.match(tools.get('collab_status').description, /used\/limit\/blocked/)
  assert.match(tools.get('collab_review').description, /maxConcurrent.*兼容.*archiveConcurrency.*自动归档worker/)
  assert.doesNotMatch(tools.get('collab_recover').description, /解除仓库锁/)
  assert.match(tools.get('collab_finish').description, /自动回传.*唤醒.*自行核对/)
})


contract('policy lets the source choose an old reviewer or a new review without asking again', async t => {
  const { root, source } = await fixture(t)
  const { context } = await source('session-source-with-review-history')
  const text = policy(await root.systemPrompt.assemble(context))
  assert.match(text, /collab_status.*已有协作关系/)
  assert.match(text, /自主选择 collab_delegate 复用旧审查者或 collab_review 新建/)
  assert.match(text, /同一改动复审或旧上下文适合时优先复用/)
  assert.match(text, /独立任务、旧上下文过长或不适合、旧审查者忙或持续失败时可新建/)
  assert.match(text, /历史审查存在不强制复用，也不必每次询问用户/)
  assert.match(text, /task 文本中写清复用或新建理由/)
})

contract('explicit user-selected review target is honored before choosing reuse or new review', async t => {
  const { root, source } = await fixture(t)
  const { context } = await source()
  const tools = new Map((await root.systemPrompt.assemble(context)).tools.map(tool => [tool.name, tool]))
  assert.match(policy(await root.systemPrompt.assemble(context)), /用户明确指定审查目标时优先遵从/)
  assert.match(tools.get('collab_delegate').description, /用户明确指定目标时优先/)
  assert.match(tools.get('collab_review').description, /用户明确指定已有目标时优先用 collab_delegate/)
})

contract('official tool descriptions explain optional reuse and status-guided review selection', async t => {
  const { root, source } = await fixture(t)
  const { context } = await source()
  const tools = new Map((await root.systemPrompt.assemble(context)).tools.map(tool => [tool.name, tool]))
  assert.match(tools.get('collab_status').description, /审查者状态.*复用既有审查者或新建审查/)
  assert.match(tools.get('collab_delegate').description, /自主复用.*历史上存在审查者不代表必须复用/)
  assert.match(tools.get('collab_review').description, /用户明确指定已有目标时优先用 collab_delegate/)
})

contract('assigned review is preauthorized and executes without TODO-board planning questions', async t => {
  const { root, source } = await fixture(t)
  const { context } = await source('session-assigned-reviewer')
  const assembly = await root.systemPrompt.assemble(context)
  const text = policy(assembly)
  const tools = new Map(assembly.tools.map(tool => [tool.name, tool]))
  assert.match(text, /作为被分配的审查者，任务已由来源规划并获授权，不是新的直接人类项目规划请求/)
  assert.match(text, /按 scope 与验收标准自行判断并直接执行/)
  assert.match(text, /不得询问用户是否使用 TODO 板、是否开始或再次请求规划授权/)
  assert.match(text, /可用 todo_write 记内部步骤，不得创建、派发或修改跨会话 TODO 板/)
  assert.match(text, /阻碍写入 collab_progress，最终在 collab_finish 的 openIssues 中交回来源，不弹规划问句/)
  assert.match(text, /仅限被分配的审查任务，来源会话的人类新任务规划流程照常/)
  assert.match(text, /不得再创建或委派审查者/)
  assert.match(tools.get('collab_review').description, /被分配的审查者.*直接执行.*不询问 TODO 板规划或开始许可/)
  assert.match(tools.get('collab_finish').description, /阻碍.*collab_progress.*openIssues.*不得询问 TODO 板规划或开始许可/)
})

contract('plugin unload removes its contribution from the real prompt collector', async t => {
  const { root, fiber, source } = await fixture(t)
  const { context } = await source()
  assert.ok(policy(await root.systemPrompt.assemble(context)))
  await fiber.dispose()
  while (fiber.inertia) await fiber.inertia
  assert.equal(policy(await root.systemPrompt.assemble(context)), '')
})
