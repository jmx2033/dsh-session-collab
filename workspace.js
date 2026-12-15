import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

function hostService(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]
  } catch {
    return undefined
  }
}

async function isGitDirectory(directory) {
  const entry = path.join(directory, '.git')
  try {
    const info = await stat(entry)
    let gitDir
    if (info.isDirectory()) {
      gitDir = await realpath(entry)
    } else if (info.isFile()) {
      const pointer = /^gitdir:\s*(.+)$/im.exec(await readFile(entry, 'utf8'))
      if (!pointer) return false
      gitDir = await realpath(path.resolve(directory, pointer[1].trim()))
      if (!(await stat(gitDir)).isDirectory()) return false
    } else {
      return false
    }
    const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
    return /^(?:ref:\s+\S+|[0-9a-f]{40,64})$/i.test(head)
  } catch {
    return false
  }
}

export async function findGitRoot(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return undefined
  let directory
  try {
    directory = await realpath(path.resolve(candidate.trim()))
    if (!(await stat(directory)).isDirectory()) return undefined
  } catch {
    return undefined
  }
  while (true) {
    if (await isGitDirectory(directory)) return directory
    const parent = path.dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

async function sourceLocation(ctx, sourceSessionId, exec) {
  const agents = hostService(ctx, 'agents')
  const live = agents?.get?.(sourceSessionId)
  const headerCwd = live?.session?.header?.cwd || (exec?.agent?.id === sourceSessionId ? exec.agent.session?.header?.cwd : undefined)
  const workingDirectory = hostService(ctx, 'workingDirectory')
  if (live?.session && typeof workingDirectory?.get === 'function') {
    return { headerCwd, cwd: workingDirectory.get(live.session) }
  }
  const query = hostService(ctx, 'sessionQuery')
  if (typeof query?.observeSession === 'function') {
    const observation = await query.observeSession(sourceSessionId)
    try {
      return { headerCwd: observation.header?.cwd, cwd: observation.projections?.values?.workingDirectory ?? observation.header?.cwd ?? workingDirectory?.defaultDirectory }
    } finally { observation[Symbol.dispose]?.() }
  }
  return { headerCwd, cwd: headerCwd }
}

async function existingDirectory(candidate, label) {
  if (typeof candidate !== 'string' || !candidate.trim()) throw new TypeError(`${label} must be a non-empty path`)
  const resolved = await realpath(path.resolve(candidate.trim()))
  if (!(await stat(resolved)).isDirectory()) throw new TypeError(`${label} must point to a directory`)
  return resolved
}

export async function resolveReviewWorkspace(ctx, args, settings, exec) {
  const registry = hostService(ctx, 'workspaceRegistry')
  if (typeof registry?.list !== 'function') throw new Error('DSH workspaceRegistry does not support membership lookup')
  const sourceSessionId = args?.sourceSessionId || exec?.agent?.id || ''
  const memberships = registry.list().filter(workspace => workspace.sessionIds?.includes(sourceSessionId))
  if (memberships.length > 1) throw new Error('source session has ambiguous workspace membership')
  const source = await sourceLocation(ctx, sourceSessionId, exec)
  const explicit = typeof args?.repoPath === 'string' ? args.repoPath.trim() : ''
  let repoPath
  if (explicit) repoPath = await existingDirectory(explicit, 'repoPath')
  else if (settings.smartWorkspace && source.cwd) {
    try { repoPath = await existingDirectory(source.cwd, 'source working directory') } catch {}
  }
  if (!repoPath) {
    const configured = typeof settings.defaultWorkspace === 'string' ? settings.defaultWorkspace.trim() : ''
    if (!configured) throw new TypeError('defaultWorkspace must be a non-empty path')
    await mkdir(path.resolve(configured), { recursive: true })
    repoPath = await existingDirectory(configured, 'defaultWorkspace')
  }
  const owner = memberships[0]
  if (owner) {
    if (typeof owner.id !== 'string' || !owner.id) throw new Error('source workspace has no verifiable identity')
    const workspace = await existingDirectory(owner.path, 'source workspace')
    if (workspace !== owner.path) throw new Error('source workspace path is not canonical')
    return { workspace, workspaceId: owner.id, repoPath, workspaceReason: `跟随来源会话 ${sourceSessionId} 所属工作区 ${owner.id}；代码目录：${repoPath}` }
  }
  let workspace
  try { workspace = await existingDirectory(source.headerCwd || source.cwd, 'unassigned source directory') } catch {}
  workspace ||= repoPath
  return { workspace, workspaceId: null, repoPath, workspaceReason: `来源会话 ${sourceSessionId} 未分配工作区；保留未分配归属，代码目录：${repoPath}` }
}
