/**
 * The component-owned checkout for model self-editing ("the buffer").
 *
 * `utils-agents` keeps one editable clone of the configured Skill repository
 * under `$DSH_HOME/storages/dsh-utils-agents/buffer`. The model edits only this
 * clone, through the tools in `self-tools.ts`; the preset directories DSH loads
 * (`$DSH_HOME/.agent-presets`) are refreshed from the buffer only after a
 * successful `git push`, so an unpushed draft never becomes effective.
 *
 * The buffer is deliberately separate from the checkout configured for the
 * panel (`utils.json` `skillRepositories[].targetDir`): that directory is the
 * user's working copy and may carry unrelated changes. The buffer only ever
 * contains what was pulled from the remote plus the model's own edits.
 *
 * Nothing here touches `utils.json`, the loaded preset copies while drafts are
 * pending, or the panel's runtime configuration.
 *
 * @module dsh-utils/utils-agents/buffer
 */

import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  canonicalRepoUrl,
  cloneUrlFor,
  gitIdentityEnv,
  runGit,
  validateBranch,
  validateRepoUrl,
} from './git.js'
import { readSharedRepoState, sharedKeyStatus, type SharedRepoState } from './global-repo.js'
import {
  AgentsError,
  agentsStorageDir,
  directoryOf,
  dshHome,
  errorMessage,
  exists,
  type Options,
} from './util.js'

/** Repository-relative root of the presets the buffer edits. */
const PRESET_ROOT = '.dsh/preset'

/** Directories copied neither into nor out of the buffer. */
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.temp', '.tmp', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.dsh-utils'])

/** Largest single file the serving copy will materialize. */
const MAX_SERVED_BYTES = 8 * 1024 * 1024

/** One `git` invocation result. */
interface GitResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** The buffer root: `$DSH_HOME/storages/dsh-utils-agents/buffer`. */
export function bufferDir(): string {
  return join(agentsStorageDir(), 'buffer')
}

/** One preset directory inside the buffer. */
export function bufferPresetDir(id: string): string {
  return join(bufferDir(), ...PRESET_ROOT.split('/'), id)
}

/** The loaded preset directory the buffer publishes into. */
export function servedPresetDir(id: string): string {
  return join(dshHome(), '.agent-presets', id)
}

/** Where the materializer remembers which files it wrote. */
function servedManifestPath(id: string): string {
  return join(agentsStorageDir(), 'served', id + '.json')
}

/** Current buffer checkout status. */
export interface BufferStatus {
  readonly path: string
  readonly repoUrl: string
  readonly branch: string
  readonly exists: boolean
  readonly isRepo: boolean
  readonly commit: string | null
  readonly dirty: boolean
  readonly ahead: number
  readonly behind: number
  /** True when the checkout is clean and exactly at `origin/<branch>`. */
  readonly ready: boolean
}

/** Outcome of one pull. */
export interface BufferPullResult {
  readonly ok: boolean
  readonly skipped?: boolean
  readonly message: string
  readonly commit?: string
}

/** Outcome of one publish. */
export interface PublishResult {
  readonly changed: boolean
  readonly pushed: boolean
  readonly commit: string | null
  readonly message: string
}

/** One preset's pending edits plus remote position. */
export interface PresetChanges {
  readonly dirty: string[]
  readonly ahead: number
  readonly behind: number
  readonly commit: string | null
  readonly ready: boolean
}

/** Run one git command in a checkout and normalize the result. */
async function git(dir: string | undefined, args: string[], keyFile?: string, extraEnv?: NodeJS.ProcessEnv): Promise<GitResult> {
  const result = await runGit(dir === undefined ? args : ['-C', dir, ...args], undefined, keyFile, extraEnv)
  const stderr = result.spawnError !== undefined && result.stderr.trim() === '' ? result.spawnError : result.stderr
  return { code: result.code ?? 1, stdout: result.stdout, stderr }
}

/** Run one git command, turning a non-zero exit into an AgentsError. */
async function gitOrThrow(dir: string | undefined, args: string[], keyFile: string | undefined, label: string, extraEnv?: NodeJS.ProcessEnv): Promise<GitResult> {
  const result = await git(dir, args, keyFile, extraEnv)
  if (result.code !== 0) {
    const detail = result.stderr.trim() !== '' ? result.stderr.trim() : result.stdout.trim()
    throw new AgentsError(label + '：' + detail, 409)
  }
  return result
}

/** Whether a Skill repository is configured, so the buffer can exist. */
export async function bufferConfigured(options: Options): Promise<boolean> {
  return (await bufferRepo(options)).repoUrl.trim() !== ''
}

/** Preset ids the buffer currently carries. */
export async function bufferPresetIds(): Promise<Set<string>> {
  const root = join(bufferDir(), ...PRESET_ROOT.split('/'))
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return new Set(entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name))
  } catch {
    return new Set()
  }
}

/** Validate a preset id before it is joined into the buffer path. */
export function assertBufferPresetId(id: string): string {
  const value = String(id)
  if (value === '' || value === '.' || value === '..') throw new AgentsError('预设 id 不合法', 400)
  if (value.startsWith('.') || value.includes('/') || value.includes('\\') || value.includes('\u0000')) {
    throw new AgentsError('预设 id 不合法：' + value, 400)
  }
  return value
}

/** Repo settings the buffer mirrors. */
async function bufferRepo(options: Options): Promise<SharedRepoState> {
  return readSharedRepoState(options)
}

/** Resolve the deploy key used for buffer operations. */
async function bufferKey(state: SharedRepoState): Promise<string | undefined> {
  return (await sharedKeyStatus(state)).file
}

/** Verify that `path` is a checkout of `state`'s repository and branch. */
async function assertCheckout(path: string, state: SharedRepoState, keyFile: string | undefined): Promise<void> {
  const root = await git(path, ['rev-parse', '--show-toplevel'], keyFile)
  if (root.code !== 0 || resolve(root.stdout.trim()) !== resolve(path)) {
    throw new AgentsError('缓冲区不是该仓库的 checkout：' + path, 409)
  }
  const origin = await git(path, ['remote', 'get-url', 'origin'], keyFile)
  if (origin.code !== 0) throw new AgentsError('读取缓冲区 origin 失败', 502)
  const parsed = validateRepoUrl(state.repoUrl)
  if (canonicalRepoUrl(origin.stdout.trim()) !== parsed.canonical) {
    throw new AgentsError('缓冲区的 origin 与配置的仓库不一致', 409)
  }
  const current = await git(path, ['rev-parse', '--abbrev-ref', 'HEAD'], keyFile)
  if (current.code !== 0) throw new AgentsError('读取缓冲区分支失败', 502)
  if (current.stdout.trim() !== state.branch) {
    throw new AgentsError('缓冲区当前分支是 ' + current.stdout.trim() + '，配置分支是 ' + state.branch, 409)
  }
}

/** Fast-forward or initialize submodules; failures stay warnings. */
async function updateSubmodules(ctx: Context, path: string, state: SharedRepoState, keyFile: string | undefined): Promise<void> {
  if (!state.recurseSubmodules) return
  await git(path, ['submodule', 'sync', '--recursive'], keyFile)
  const update = await git(path, ['submodule', 'update', '--init', '--recursive'], keyFile)
  if (update.code !== 0) {
    ctx.logger.warn('utils-agents: buffer submodule update failed: ' + (update.stderr.trim() || update.stdout.trim()))
  }
}

/** Read the buffer's current status without touching the network. */
export async function bufferStatus(options: Options): Promise<BufferStatus> {
  const state = await bufferRepo(options)
  const path = bufferDir()
  const empty: BufferStatus = {
    path,
    repoUrl: state.repoUrl,
    branch: state.branch,
    exists: false,
    isRepo: false,
    commit: null,
    dirty: false,
    ahead: 0,
    behind: 0,
    ready: false,
  }
  if (!(await exists(path))) return empty
  const keyFile = await bufferKey(state)
  const root = await git(path, ['rev-parse', '--show-toplevel'], keyFile)
  if (root.code !== 0 || resolve(root.stdout.trim()) !== resolve(path)) {
    return { ...empty, exists: true }
  }
  const commit = await git(path, ['rev-parse', 'HEAD'], keyFile)
  const branch = await git(path, ['rev-parse', '--abbrev-ref', 'HEAD'], keyFile)
  const dirty = await git(path, ['status', '--porcelain'], keyFile)
  const dirtyNow = dirty.code === 0 && dirty.stdout.trim() !== ''
  let ahead = 0
  let behind = 0
  const counts = await git(path, ['rev-list', '--left-right', '--count', 'origin/' + state.branch + '...HEAD'], keyFile)
  if (counts.code === 0) {
    const [remoteOnly, localOnly] = counts.stdout.trim().split(/\s+/).map(Number)
    behind = remoteOnly ?? 0
    ahead = localOnly ?? 0
  }
  return {
    path,
    repoUrl: state.repoUrl,
    branch: state.branch,
    exists: true,
    isRepo: true,
    commit: commit.code === 0 ? commit.stdout.trim() : null,
    dirty: dirtyNow,
    ahead,
    behind,
    ready: !dirtyNow && ahead === 0 && behind === 0,
  }
}

/**
 * Clone the buffer on first use, then fetch and fast-forward it.
 *
 * A dirty buffer is never merged over: the model's drafts must be published (or
 * discarded) first, otherwise a pull would silently rewrite them.
 */
export async function pullBuffer(ctx: Context, options: Options): Promise<BufferPullResult> {
  const state = await bufferRepo(options)
  if (state.repoUrl.trim() === '') return { ok: false, message: '未配置 Skill 仓库，缓冲区不可用' }
  const parsed = validateRepoUrl(state.repoUrl)
  validateBranch(state.branch)
  const keyFile = await bufferKey(state)
  const path = bufferDir()
  const cloneUrl = cloneUrlFor(parsed, keyFile)

  if (!(await exists(path))) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    try {
      const cloned = await git(undefined, ['clone', '--branch', state.branch, '--single-branch', cloneUrl, path], keyFile)
      if (cloned.code !== 0) {
        await rm(path, { recursive: true, force: true })
        return { ok: false, message: 'clone 缓冲区失败：' + (cloned.stderr.trim() || cloned.stdout.trim()) }
      }
    } catch (error) {
      await rm(path, { recursive: true, force: true })
      return { ok: false, message: 'clone 缓冲区失败：' + errorMessage(error) }
    }
    await updateSubmodules(ctx, path, state, keyFile)
    const commit = await git(path, ['rev-parse', 'HEAD'], keyFile)
    return { ok: true, message: '已 clone 缓冲区', commit: commit.stdout.trim() }
  }

  await assertCheckout(path, state, keyFile)
  const dirty = await git(path, ['status', '--porcelain'], keyFile)
  if (dirty.code !== 0) throw new AgentsError('读取缓冲区状态失败', 502)
  if (dirty.stdout.trim() !== '') {
    return { ok: false, skipped: true, message: '缓冲区有未提交改动，先发布（或丢弃）再拉取' }
  }
  const shallow = await git(path, ['rev-parse', '--is-shallow-repository'], keyFile)
  const fetchArgs = shallow.code === 0 && shallow.stdout.trim() === 'true'
    ? ['fetch', '--unshallow', 'origin', state.branch]
    : ['fetch', 'origin', state.branch]
  const fetched = await git(path, fetchArgs, keyFile)
  if (fetched.code !== 0) return { ok: false, message: 'fetch 缓冲区失败：' + (fetched.stderr.trim() || fetched.stdout.trim()) }
  const counts = await git(path, ['rev-list', '--left-right', '--count', 'origin/' + state.branch + '...HEAD'], keyFile)
  if (counts.code === 0) {
    const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number)
    if ((behind ?? 0) > 0 && (ahead ?? 0) > 0) {
      return { ok: false, message: '缓冲区与远端分叉（领先 ' + ahead + ' / 落后 ' + behind + '），需要人工合并' }
    }
    if ((behind ?? 0) > 0) {
      const merged = await git(path, ['merge', '--ff-only', 'origin/' + state.branch], keyFile)
      if (merged.code !== 0) return { ok: false, message: '快进缓冲区失败：' + (merged.stderr.trim() || merged.stdout.trim()) }
    }
  }
  await updateSubmodules(ctx, path, state, keyFile)
  const commit = await git(path, ['rev-parse', 'HEAD'], keyFile)
  return { ok: true, message: '缓冲区已是最新', commit: commit.stdout.trim() }
}

/** Pending files and remote position for one preset. */
export async function presetChanges(options: Options, id: string): Promise<PresetChanges> {
  assertBufferPresetId(id)
  const status = await bufferStatus(options)
  if (!status.exists) return { dirty: [], ahead: 0, behind: 0, commit: null, ready: false }
  const state = await bufferRepo(options)
  const keyFile = await bufferKey(state)
  const path = bufferDir()
  const presetPath = PRESET_ROOT + '/' + id
  const dirty = await git(path, ['status', '--porcelain', '-z', '--', presetPath], keyFile)
  const files: string[] = []
  if (dirty.code === 0) {
    for (const entry of dirty.stdout.split('\u0000')) {
      if (entry.length < 4) continue
      files.push(entry.slice(3))
    }
  }
  return { dirty: files, ahead: status.ahead, behind: status.behind, commit: status.commit, ready: status.ready && files.length === 0 }
}

/**
 * Commit the current preset's buffer changes and push them.
 *
 * The loaded preset copies are refreshed only after the push succeeded, so an
 * unpushed draft never becomes effective. A failed push keeps the local commit
 * and reports it; a later publish retries the push.
 */
export async function publishPreset(ctx: Context, options: Options, id: string, message: string): Promise<PublishResult> {
  assertBufferPresetId(id)
  const state = await bufferRepo(options)
  if (state.repoUrl.trim() === '') throw new AgentsError('未配置 Skill 仓库，缓冲区不可用', 409)
  const keyFile = await bufferKey(state)
  const path = bufferDir()
  if (!(await exists(path))) {
    const pulled = await pullBuffer(ctx, options)
    if (!pulled.ok) throw new AgentsError('缓冲区不可用：' + pulled.message, 409)
  }
  await assertCheckout(path, state, keyFile)
  const presetDir = bufferPresetDir(id)
  if (!(await directoryOf(presetDir))) throw new AgentsError('缓冲区里没有这个预设：' + id, 404)

  const fetched = await git(path, ['fetch', 'origin', state.branch], keyFile)
  if (fetched.code === 0) {
    const counts = await git(path, ['rev-list', '--left-right', '--count', 'origin/' + state.branch + '...HEAD'], keyFile)
    if (counts.code === 0) {
      const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number)
      if ((behind ?? 0) > 0 && (ahead ?? 0) > 0) {
        throw new AgentsError('缓冲区与远端分叉（领先 ' + ahead + ' / 落后 ' + behind + '），先人工合并再发布', 409)
      }
      if ((behind ?? 0) > 0) throw new AgentsError('缓冲区落后 origin/' + state.branch + ' ' + behind + ' 个提交，先拉取', 409)
    }
  }

  const presetPath = PRESET_ROOT + '/' + id
  await gitOrThrow(path, ['add', '-A', '--', presetPath], keyFile, '暂存预设改动失败')
  const staged = await git(path, ['diff', '--cached', '--quiet', '--', presetPath], keyFile)
  if (staged.code === 0) {
    return { changed: false, pushed: false, commit: null, message: '没有要发布的改动' }
  }
  const identity = await gitIdentityEnv(path, keyFile)
  await gitOrThrow(path, ['commit', '-m', message, '--', presetPath], keyFile, '提交预设改动失败', identity)
  const commit = (await gitOrThrow(path, ['rev-parse', 'HEAD'], keyFile, '读取提交失败')).stdout.trim()
  const pushed = await git(path, ['push', 'origin', 'HEAD:' + state.branch], keyFile)
  if (pushed.code !== 0) {
    return { changed: true, pushed: false, commit, message: '已提交但推送失败：' + (pushed.stderr.trim() || pushed.stdout.trim()) }
  }
  await materializePreset(ctx, options, id)
  return { changed: true, pushed: true, commit, message: '已推送并刷新本机副本' }
}

/** One materialization summary. */
export interface MaterializeResult {
  readonly path: string
  readonly written: number
  readonly removed: number
}

/** Files recorded by the previous materialization. */
interface ServedManifest {
  readonly files: string[]
  readonly commit: string | null
  readonly syncedAt: string
}

async function readServedManifest(id: string): Promise<ServedManifest> {
  try {
    const doc = JSON.parse(await readFile(servedManifestPath(id), 'utf8')) as Partial<ServedManifest>
    const files = Array.isArray(doc.files) ? doc.files.filter((item): item is string => typeof item === 'string') : []
    return { files, commit: typeof doc.commit === 'string' ? doc.commit : null, syncedAt: typeof doc.syncedAt === 'string' ? doc.syncedAt : '' }
  } catch {
    return { files: [], commit: null, syncedAt: '' }
  }
}

async function writeServedManifest(id: string, manifest: ServedManifest): Promise<void> {
  const file = servedManifestPath(id)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + process.pid + '.tmp'
  await writeFile(temp, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  await rename(temp, file)
  await chmod(file, 0o600)
}

/**
 * Copy one published preset from the buffer into `~/.dsh/.agent-presets`.
 *
 * Only called after a successful publish (or a clean pull), so the buffer is at
 * a pushed commit. Files the previous pass wrote but the new tree no longer
 * carries are removed; files the plugin created on its own are left alone.
 */
export async function materializePreset(ctx: Context, options: Options, id: string): Promise<MaterializeResult> {
  assertBufferPresetId(id)
  const source = bufferPresetDir(id)
  if (!(await directoryOf(source))) throw new AgentsError('缓冲区里没有这个预设：' + id, 404)
  const target = servedPresetDir(id)
  const previous = new Set((await readServedManifest(id)).files)
  const written: string[] = []
  let count = 0
  await mkdir(target, { recursive: true, mode: 0o755 })

  async function visit(dir: string, rel: string, depth: number): Promise<void> {
    if (depth < 0) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ctx.logger.debug('utils-agents: cannot scan buffer preset ' + dir + ': ' + errorMessage(error))
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue
      const relPath = rel === '' ? entry.name : rel + '/' + entry.name
      const sourcePath = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await visit(sourcePath, relPath, depth - 1)
        continue
      }
      if (!entry.isFile()) continue
      const info = await stat(sourcePath)
      if (info.size > MAX_SERVED_BYTES) continue
      const content = await readFile(sourcePath)
      const destination = join(target, ...relPath.split('/'))
      if (await sameContent(destination, content)) {
        written.push(relPath)
        continue
      }
      await writeAtomic(destination, content, (info.mode & 0o111) !== 0 ? 0o755 : 0o644)
      written.push(relPath)
      count += 1
    }
  }

  await visit(source, '', 16)
  const head = await git(bufferDir(), ['rev-parse', 'HEAD'])
  const commit = head.code === 0 ? head.stdout.trim() : null
  const keep = new Set(written)
  let removed = 0
  for (const rel of previous) {
    if (keep.has(rel)) continue
    await rm(join(target, ...rel.split('/')), { force: true })
    removed += 1
  }
  await removeEmptyDirs(target, target)
  await writeServedManifest(id, { files: written, commit, syncedAt: new Date().toISOString() })
  return { path: target, written: count, removed }
}

/** Copy every preset the buffer carries into the loaded preset home. */
export async function materializePresets(ctx: Context, options: Options): Promise<number> {
  const root = join(bufferDir(), ...PRESET_ROOT.split('/'))
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return 0
  }
  let count = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    try {
      await materializePreset(ctx, options, entry.name)
      count += 1
    } catch (error) {
      ctx.logger.warn('utils-agents: cannot materialize buffer preset ' + entry.name + ': ' + errorMessage(error))
    }
  }
  return count
}

/** Whether a file already carries exactly these bytes. */
async function sameContent(path: string, content: Buffer): Promise<boolean> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) return false
    if (info.size !== content.length) return false
    const existing = await readFile(path)
    return createHash('sha256').update(existing).digest('hex') === createHash('sha256').update(content).digest('hex')
  } catch {
    return false
  }
}

/** Atomic write that keeps the executable bit. */
async function writeAtomic(path: string, content: Buffer, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = path + '.serve-' + process.pid + '-' + Math.random().toString(16).slice(2)
  await writeFile(temp, content, { mode })
  await rename(temp, path)
  await chmod(path, mode)
}

/** Remove directories left empty by a prune, stopping at the preset root. */
async function removeEmptyDirs(root: string, dir: string): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isDirectory()) await removeEmptyDirs(root, join(dir, entry.name))
  }
  if (resolve(dir) === resolve(root)) return
  try {
    const remaining = await readdir(dir)
    if (remaining.length === 0) await rm(dir, { recursive: true, force: true })
  } catch {
    // A directory that disappeared or is not empty needs no action.
  }
}
