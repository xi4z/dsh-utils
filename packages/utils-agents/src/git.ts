/**
 * Git skill repository support for the utils-agents panel.
 *
 * The repository settings live inside the preset directory at
 * .dsh-utils/repo.json, so moving a preset moves its repository config with it.
 * Pasted deploy keys are the only secrets stored outside: the per-preset keys
 * and the panel-wide key live under $DSH_HOME/storages/dsh-utils-agents and are
 * never returned to the browser. The panel-wide key is the fallback for any
 * repository (including the shared skill repository) whose own key path and
 * stored key are absent, so one private Deploy Key can pull every private
 * repository the panel tracks.
 *
 * The sync is intentionally pull-only: a missing target is cloned, an existing
 * target must be a checkout of the same repository on the configured branch,
 * and the update is a fast-forward merge. Nothing is reset or pushed.
 *
 * @module dsh-utils/utils-agents/git
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  AgentsError,
  agentsStorageDir,
  directoryOf,
  errorMessage,
  exists,
  expandAbsolute,
  presetStorageName,
  type Options,
  type PresetInfo,
  type RepoState,
  type SyncRecord,
  type TargetStatus,
} from './util.js'
import { scanSkills } from './presets.js'

/** Every git command is bounded. */
const GIT_TIMEOUT_MS = 120000
/** stdout/stderr cap for one git command. */
const GIT_MAX_BUFFER = 8 * 1024 * 1024
/** Default folder under the preset skills/ directory. */
const DEFAULT_TARGET_SUBDIR = 'skills-repo'
/** Branch names git accepts here. */
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/
/** HTTPS hosts commonly authenticated with an SSH deploy key. */
const SSH_HOSTS = new Set(['github.com', 'gitlab.com', 'gitee.com', 'bitbucket.org', 'codeberg.org'])

/** One execFile result. */
export interface GitOutcome {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly spawnError: string | undefined
}

/** How the SSH identity is resolved. */
export interface KeyStatus {
  readonly source: 'path' | 'stored' | 'global' | 'none'
  readonly file: string | undefined
  readonly hasStoredKey: boolean
}

/** A parsed repository URL. */
interface ParsedRepo {
  readonly kind: 'https' | 'http' | 'ssh' | 'scp' | 'file' | 'path'
  readonly raw: string
  readonly isSsh: boolean
  readonly host: string | undefined
  readonly path: string
  readonly canonical: string
}

/** The full repository view returned to the browser. */
export interface RepoView {
  readonly state: RepoState
  readonly target: string
  readonly status: TargetStatus
  readonly key: KeyStatus
}

/** Read the per-preset repository state, filling defaults. */
export async function readRepoState(preset: PresetInfo, options: Options): Promise<RepoState> {
  let raw: unknown = null
  try {
    raw = JSON.parse(await readFile(repoStatePath(preset), 'utf8')) as unknown
  } catch {
    raw = null
  }
  const record = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  return {
    repoUrl: textValue(record.repoUrl, options.defaultRepoUrl),
    branch: textValue(record.branch, options.defaultBranch),
    targetSubdir: textValue(record.targetSubdir, DEFAULT_TARGET_SUBDIR),
    keyPath: typeof record.keyPath === 'string' ? record.keyPath : '',
    recurseSubmodules: record.recurseSubmodules !== false,
    lastSync: normalizeSync(record.lastSync),
  }
}

/** Persist the per-preset repository state. */
export async function saveRepoState(preset: PresetInfo, state: RepoState): Promise<void> {
  const directory = join(preset.path, '.dsh-utils')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, 'repo.json')
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  try {
    await writeFile(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  await chmod(file, 0o600)
}

/** Build the repository view: settings, target status and key source. */
export async function repoView(ctx: Context, preset: PresetInfo, options: Options): Promise<RepoView> {
  const state = await readRepoState(preset, options)
  const target = targetPath(preset, state)
  return {
    state,
    target,
    status: await targetStatus(ctx, preset, state),
    key: await keyStatus(preset, state),
  }
}

/** Save a new repository configuration after validation. */
export async function saveRepoConfig(ctx: Context, preset: PresetInfo, options: Options, body: Record<string, unknown>): Promise<RepoView> {
  const current = await readRepoState(preset, options)
  const repoUrl = textValue(body.repoUrl, current.repoUrl)
  const branch = textValue(body.branch, current.branch)
  const targetSubdir = textValue(body.targetSubdir, current.targetSubdir)
  const keyPath = typeof body.keyPath === 'string' ? body.keyPath.trim() : current.keyPath
  const recurseSubmodules = typeof body.recurseSubmodules === 'boolean' ? body.recurseSubmodules : current.recurseSubmodules
  validateRepoUrl(repoUrl)
  validateBranch(branch)
  validateSubdir(targetSubdir)
  if (keyPath !== '') {
    const expanded = expandAbsolute(keyPath)
    if (/[\u0000-\u001f\u007f]/u.test(expanded)) throw new AgentsError('密钥路径包含控制字符', 400)
    if (!(await exists(expanded))) throw new AgentsError('密钥路径不存在：' + expanded, 400)
  }
  await saveRepoState(preset, { repoUrl, branch, targetSubdir, keyPath, recurseSubmodules, lastSync: current.lastSync })
  return repoView(ctx, preset, options)
}

/** Store a pasted deploy key; an empty string clears it. */
export async function saveRepoKey(preset: PresetInfo, key: string): Promise<KeyStatus> {
  const file = storedKeyPath(preset)
  if (key.trim() === '') {
    await rm(file, { force: true })
    return { source: 'none', file: undefined, hasStoredKey: false }
  }
  if (key.includes('\u0000')) throw new AgentsError('Deploy Key 不能包含 NUL 字符', 400)
  await mkdir(agentsStorageDir(), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  try {
    await writeFile(temp, key.trimEnd() + '\n', { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  await chmod(file, 0o600)
  return { source: 'stored', file, hasStoredKey: true }
}

/** Synchronize the configured repository into the preset skills directory. */
export async function syncRepo(ctx: Context, preset: PresetInfo, options: Options): Promise<RepoView> {
  const state = await readRepoState(preset, options)
  const key = await keyStatus(preset, state)
  if (state.keyPath !== '' && key.file === undefined) throw new AgentsError('配置的密钥路径不存在', 409)
  const parsed = validateRepoUrl(state.repoUrl)
  validateBranch(state.branch)
  validateSubdir(state.targetSubdir)
  const target = targetPath(preset, state)
  const cloneUrl = cloneUrlFor(parsed, key.file)
  const parent = join(preset.path, 'skills')
  await mkdir(parent, { recursive: true })

  const targetExists = await exists(target)
  let message = ''
  if (!targetExists) {
    const result = await runGit(['clone', '--depth', '1', '--branch', state.branch, '--single-branch', cloneUrl, target], parent, key.file)
    if (result.code !== 0) throw gitError('clone 失败', result)
    message = '已 clone 分支 ' + state.branch
  } else {
    if (!(await directoryOf(target))) throw new AgentsError('目标已存在但不是目录：' + target, 409)
    const root = await runGit(['-C', target, 'rev-parse', '--show-toplevel'], undefined, key.file)
    if (root.code !== 0 || resolve(root.stdout.trim()) !== resolve(target)) {
      throw new AgentsError('目标目录不是该仓库的 Git checkout', 409)
    }
    const origin = await runGit(['-C', target, 'remote', 'get-url', 'origin'], undefined, key.file)
    if (origin.code !== 0) throw gitError('读取 origin 失败', origin)
    if (canonicalRepoUrl(origin.stdout.trim()) !== parsed.canonical) {
      throw new AgentsError('目标目录的 origin 与配置的仓库不一致', 409)
    }
    const current = await runGit(['-C', target, 'rev-parse', '--abbrev-ref', 'HEAD'], undefined, key.file)
    if (current.code !== 0) throw gitError('读取当前分支失败', current)
    if (current.stdout.trim() !== state.branch) {
      throw new AgentsError('目标目录当前分支是 ' + current.stdout.trim() + '，配置分支是 ' + state.branch, 409)
    }
    // A depth-1 clone has no parent commits, so a later shallow fetch looks
    // like an unrelated history. Unshallow once, then use a normal fetch.
    const shallow = await runGit(['-C', target, 'rev-parse', '--is-shallow-repository'], undefined, key.file)
    const fetchArgs = shallow.code === 0 && shallow.stdout.trim() === 'true'
      ? ['-C', target, 'fetch', '--unshallow', 'origin', state.branch]
      : ['-C', target, 'fetch', 'origin', state.branch]
    const fetched = await runGit(fetchArgs, undefined, key.file)
    if (fetched.code !== 0) throw gitError('fetch 失败', fetched)
    const merged = await runGit(['-C', target, 'merge', '--ff-only', 'FETCH_HEAD'], undefined, key.file)
    if (merged.code !== 0) throw gitError('快进合并失败', merged)
    message = '已快进到最新提交'
  }

  let ok = true
  if (state.recurseSubmodules) {
    const refreshed = await refreshSubmodules(ctx, target, key.file)
    ok = refreshed.ok
    message += refreshed.message
  }

  const status = await targetStatus(ctx, preset, state)
  const record: SyncRecord = {
    at: new Date().toISOString(),
    ok,
    commit: status.commit ?? '',
    skills: status.skills,
    message,
  }
  const next = { ...state, lastSync: record }
  await saveRepoState(preset, next)
  return { state: next, target, status, key: await keyStatus(preset, next) }
}

/** One submodule refresh outcome. */
export interface SubmoduleRefresh {
  /** False when a git submodule command failed. */
  readonly ok: boolean
  /** True when a submodule was cloned, moved or checked out. */
  readonly changed: boolean
  /** Suffix to append to the sync record message; empty when nothing failed. */
  readonly message: string
}

/**
 * Refresh submodules after a clone or a fast-forward.
 *
 * The batch pass is `sync --recursive` + `update --init --recursive`: it
 * registers URLs, clones missing submodules (including ones the upstream commit
 * just added) and moves nested checkouts to the pinned commits. A submodule the
 * batch pass left uninitialized (a failed fetch, a partial checkout) is retried
 * one path at a time, so one broken entry does not hide the rest. When a Deploy
 * Key is configured, that retry also rewrites HTTPS submodule URLs to SSH for
 * hosts that accept deploy keys; the normal pass keeps HTTPS so a public
 * submodule is not forced through a key scoped to the superproject.
 * @param ctx - plugin context for warnings.
 * @param target - the superproject checkout.
 * @param keyFile - deploy key used for the retry, or undefined.
 * @returns whether the pass succeeded, whether it changed anything, and a message suffix.
 */
export async function refreshSubmodules(ctx: Context, target: string, keyFile: string | undefined): Promise<SubmoduleRefresh> {
  let changed = false
  let message = ''
  const sync = await runGit(['-C', target, 'submodule', 'sync', '--recursive'], undefined, keyFile)
  if (sync.code !== 0) {
    message += '；子模块 sync 失败'
    ctx.logger.warn('utils-agents: submodule sync failed: ' + sync.stderr.trim())
  }
  const update = await runGit(['-C', target, 'submodule', 'update', '--init', '--recursive'], undefined, keyFile)
  const batchFailed = update.code !== 0
  if (batchFailed) {
    message += '；子模块 update 失败'
    ctx.logger.warn('utils-agents: submodule update failed: ' + update.stderr.trim())
  } else if (update.stdout.trim() !== '') {
    changed = true
  }

  // A new submodule upstream, a failed clone or a partial checkout can leave
  // entries uninitialized even when the batch command exited zero. Retry those
  // paths one by one so one broken entry does not hide the rest.
  const status = await runGit(['-C', target, 'submodule', 'status', '--recursive'], undefined, keyFile)
  const pending = status.code === 0 ? uninitializedSubmodules(status.stdout) : []
  const overrides = keyFile === undefined
    ? []
    : submoduleSshOverrides(await submoduleUrls(target))
      .flatMap((pair) => ['-c', 'url.' + pair.to + '.insteadOf=' + pair.from])
  let resolved = 0
  for (const path of pending) {
    const single = await runGit([...overrides, '-C', target, 'submodule', 'update', '--init', '--recursive', '--', path], undefined, keyFile)
    if (single.code !== 0) {
      message += '；子模块 ' + path + ' 初始化失败'
      ctx.logger.warn('utils-agents: submodule ' + path + ' initialization failed: ' + single.stderr.trim())
    } else {
      resolved += 1
      changed = true
      if (overrides.length > 0) message += '；已用 Deploy Key 初始化子模块 ' + path
    }
  }

  const after = pending.length === 0
    ? status
    : await runGit(['-C', target, 'submodule', 'status', '--recursive'], undefined, keyFile)
  const remaining = after.code === 0 ? uninitializedSubmodules(after.stdout) : []
  // A batch failure is excused only when the retry finished the entries it missed.
  const ok = sync.code === 0 && remaining.length === 0 && (!batchFailed || (pending.length > 0 && resolved === pending.length))
  return { ok, changed, message }
}

/**
 * Rewrite HTTPS submodule URLs to SSH for hosts that accept a Deploy Key.
 * Only the fallback retry uses these pairs, so a public submodule keeps its
 * HTTPS URL on the normal pass.
 * @param urls - `submodule.<name>.url` values from `.gitmodules`.
 * @returns deduped `https://…` → `git@host:path` pairs.
 */
export function submoduleSshOverrides(urls: readonly string[]): { from: string; to: string }[] {
  const pairs: { from: string; to: string }[] = []
  const seen = new Set<string>()
  for (const raw of urls) {
    const match = /^https:\/\/([^/\s]+)\/(.+?)(?:\.git)?$/i.exec(raw.trim())
    if (match === null) continue
    const host = match[1].toLowerCase()
    if (!SSH_HOSTS.has(host)) continue
    const path = match[2].replace(/\/+$/, '')
    if (path === '') continue
    const from = 'https://' + match[1] + '/' + path
    if (seen.has(from)) continue
    seen.add(from)
    pairs.push({ from, to: 'git@' + host + ':' + path })
  }
  return pairs
}

/** Read the submodule URLs declared by the current checkout. */
async function submoduleUrls(target: string): Promise<string[]> {
  let text: string
  try {
    text = await readFile(join(target, '.gitmodules'), 'utf8')
  } catch {
    return []
  }
  const urls: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*url\s*=\s*(.+?)\s*$/.exec(line)
    if (match !== null && match[1] !== '') urls.push(match[1])
  }
  return urls
}

/** Parse `git submodule status --recursive` for paths that are not initialized. */
function uninitializedSubmodules(stdout: string): string[] {
  const paths: string[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('-')) continue
    const match = /^-[0-9a-f]+\s+(.+?)(?:\s+\(.+\))?$/i.exec(trimmed)
    if (match !== null && match[1] !== '') paths.push(match[1])
  }
  return paths
}

/** Inspect the target checkout. */
export async function targetStatus(ctx: Context, preset: PresetInfo, state: RepoState): Promise<TargetStatus> {
  const target = targetPath(preset, state)
  if (!(await exists(target))) return { exists: false, isRepo: false, branch: null, commit: null, dirty: false, skills: 0 }
  const root = await runGit(['-C', target, 'rev-parse', '--show-toplevel'], undefined, undefined)
  if (root.code !== 0 || resolve(root.stdout.trim()) !== resolve(target)) {
    return { exists: true, isRepo: false, branch: null, commit: null, dirty: false, skills: 0 }
  }
  const branch = await runGit(['-C', target, 'rev-parse', '--abbrev-ref', 'HEAD'], undefined, undefined)
  const commit = await runGit(['-C', target, 'rev-parse', 'HEAD'], undefined, undefined)
  const dirty = await runGit(['-C', target, 'status', '--porcelain'], undefined, undefined)
  const skills = (await scanSkills(ctx, preset.path)).filter((skill) => skill.enabled).length
  return {
    exists: true,
    isRepo: true,
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    commit: commit.code === 0 ? commit.stdout.trim() : null,
    dirty: dirty.code === 0 && dirty.stdout.trim() !== '',
    skills,
  }
}

/** The SSH identity for one preset. */
export async function keyStatus(preset: PresetInfo, state: RepoState): Promise<KeyStatus> {
  if (state.keyPath !== '') {
    let file: string
    try {
      file = expandAbsolute(state.keyPath)
    } catch {
      return { source: 'none', file: undefined, hasStoredKey: await exists(storedKeyPath(preset)) }
    }
    if (await exists(file)) return { source: 'path', file, hasStoredKey: await exists(storedKeyPath(preset)) }
  }
  const stored = storedKeyPath(preset)
  if (await exists(stored)) return { source: 'stored', file: stored, hasStoredKey: true }
  const fallback = globalKeyPath()
  if (await exists(fallback)) return { source: 'global', file: fallback, hasStoredKey: false }
  return { source: 'none', file: undefined, hasStoredKey: false }
}

/** The target checkout path; always inside preset/skills. */
export function targetPath(preset: PresetInfo, state: RepoState): string {
  validateSubdir(state.targetSubdir)
  return join(preset.path, 'skills', state.targetSubdir)
}

/** .dsh-utils/repo.json for one preset. */
function repoStatePath(preset: PresetInfo): string {
  return join(preset.path, '.dsh-utils', 'repo.json')
}

/** Stored deploy key path for one preset. */
function storedKeyPath(preset: PresetInfo): string {
  return join(agentsStorageDir(), presetStorageName(preset.id) + '.key')
}

/** The panel-wide Deploy Key used when a repository has no key of its own. */
export function globalKeyPath(): string {
  return join(agentsStorageDir(), 'deploy-key')
}

/** The panel-wide Deploy Key status; the key's content never leaves the host. */
export async function globalKeyStatus(): Promise<KeyStatus> {
  const file = globalKeyPath()
  if (await exists(file)) return { source: 'global', file, hasStoredKey: true }
  return { source: 'none', file: undefined, hasStoredKey: false }
}

/** Store the panel-wide Deploy Key; an empty string clears it. */
export async function saveGlobalKey(key: string): Promise<KeyStatus> {
  const file = globalKeyPath()
  if (key.trim() === '') {
    await rm(file, { force: true })
    return globalKeyStatus()
  }
  if (key.includes('\u0000')) throw new AgentsError('Deploy Key 不能包含 NUL 字符', 400)
  await mkdir(agentsStorageDir(), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  try {
    await writeFile(temp, key.trimEnd() + '\n', { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  await chmod(file, 0o600)
  return globalKeyStatus()
}

/** Validate and normalize a repository URL. */
export function validateRepoUrl(raw: string): ParsedRepo {
  const url = raw.trim()
  if (url === '') throw new AgentsError('仓库地址不能为空', 400)
  if (/[\u0000-\u001f]/.test(url)) throw new AgentsError('仓库地址不能包含控制字符', 400)
  if (/\s/.test(url)) throw new AgentsError('仓库地址不能包含空白字符', 400)
  if (url.startsWith('-')) throw new AgentsError('仓库地址不能以 - 开头', 400)
  return parseRepoUrl(url)
}

/** Parse one repository URL. */
function parseRepoUrl(raw: string): ParsedRepo {
  // git's `ext::` (and similar `proto::` transports) run a helper command; a
  // repository URL saved through the panel must not reach them.
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(raw)) throw new AgentsError('不支持 ext:: 等命令型仓库地址', 400)
  const https = /^(https?):\/\/([^/]+)\/(.+)$/i.exec(raw)
  if (https !== null) {
    const kind = https[1].toLowerCase() === 'https' ? 'https' : 'http'
    return makeRepo(kind, raw, https[2], https[3])
  }
  const ssh = /^ssh:\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/i.exec(raw)
  if (ssh !== null) return makeRepo('ssh', raw, ssh[1], ssh[2])
  const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(raw)
  if (scp !== null && !isAbsolute(raw) && !/^[A-Za-z]:[\\/]/.test(raw)) return makeRepo('scp', raw, scp[1], scp[2])
  if (raw.startsWith('file://')) return makeRepo('file', raw, undefined, raw.slice('file://'.length))
  if (isAbsolute(raw)) return makeRepo('path', raw, undefined, raw)
  throw new AgentsError('无法识别的仓库地址：' + raw, 400)
}

/** Build a parsed repo record. */
function makeRepo(kind: ParsedRepo['kind'], raw: string, host: string | undefined, path: string): ParsedRepo {
  const cleanPath = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
  const canonical = (host === undefined ? '' : host.toLowerCase() + '/') + cleanPath
  return { kind, raw, isSsh: kind === 'ssh' || kind === 'scp', host: host?.toLowerCase(), path: cleanPath, canonical }
}

/** Compare key for one repository URL. */
export function canonicalRepoUrl(raw: string): string {
  try {
    return parseRepoUrl(raw.trim()).canonical
  } catch {
    return raw.trim().replace(/\/+$/, '').replace(/\.git$/i, '')
  }
}

/** Clone URL, rewritten to SSH when a key is present and the host supports it. */
export function cloneUrlFor(parsed: ParsedRepo, keyFile: string | undefined): string {
  if (keyFile !== undefined && parsed.kind === 'https' && parsed.host !== undefined && SSH_HOSTS.has(parsed.host)) {
    return 'git@' + parsed.host + ':' + parsed.path + '.git'
  }
  return parsed.raw
}

/** Validate a branch name. */
export function validateBranch(raw: string): string {
  const value = raw.trim()
  if (value === '') throw new AgentsError('分支不能为空', 400)
  if (!BRANCH_PATTERN.test(value)) throw new AgentsError('分支名不合法：' + value, 400)
  if (value.startsWith('-') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.')
    || value.includes('..') || value.includes('//')) {
    throw new AgentsError('分支名不合法：' + value, 400)
  }
  return value
}

/** Validate the target folder under skills/. */
export function validateSubdir(raw: string): string {
  const value = raw.trim()
  if (value === '' || value === '.' || value === '..') throw new AgentsError('目标子目录不合法', 400)
  if (value.includes('/') || value.includes('\\') || /[\u0000-\u001f]/.test(value)) {
    throw new AgentsError('目标子目录只能是单层目录名', 400)
  }
  return value
}

/**
 * Quote one value for a POSIX shell command line.
 *
 * `GIT_SSH_COMMAND` is interpreted by the shell, and its value comes from a
 * user-configured path: double quotes would still expand `$(...)`/backticks.
 * @param value - raw value.
 * @returns a single-quoted shell word.
 */
function shellQuote(value: string): string {
  return "'" + value.replace(/'/gu, "'\\''") + "'"
}

/** Environment variables that would redirect git at another repository. */
const GIT_ENV_BLOCKLIST = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_PREFIX',
]

/** Run one git command without a shell, with prompts disabled. */
export async function runGit(
  args: string[],
  cwd: string | undefined,
  keyFile: string | undefined,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<GitOutcome> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  // A DSH process started from a hook or IDE can inherit GIT_DIR/GIT_WORK_TREE;
  // `git -C <target>` would silently operate on a different repository.
  for (const key of GIT_ENV_BLOCKLIST) delete env[key]
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_')) delete env[key]
  }
  if (keyFile !== undefined) {
    env.GIT_SSH_COMMAND = 'ssh -i ' + shellQuote(keyFile) + ' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new'
  }
  Object.assign(env, extraEnv)
  return await new Promise<GitOutcome>((resolvePromise) => {
    execFile('git', args, { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER }, (error, stdout, stderr) => {
      const candidate = error as (Error & { code?: string | number; killed?: boolean; signal?: string }) | null
      resolvePromise({
        code: error === null ? 0 : typeof candidate?.code === 'number' ? candidate.code : null,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        timedOut: candidate?.killed === true || candidate?.signal === 'SIGTERM',
        spawnError: error !== null && typeof candidate?.code === 'string' ? String(candidate.code) : undefined,
      })
    })
  })
}

/**
 * Environment that lets `git commit` succeed without a configured identity.
 *
 * GitHub-hosted runners (and some minimal containers) refuse to guess an
 * author. An explicit identity from `user.name`/`user.email` wins; otherwise a
 * clearly synthetic `dsh-utils@localhost` is used so publishing is not blocked.
 * @param cwd - repository to inspect.
 * @param keyFile - deploy key for the read-only config probes.
 * @returns environment overrides for the commit, empty when git is configured.
 */
export async function gitIdentityEnv(cwd: string, keyFile: string | undefined): Promise<NodeJS.ProcessEnv> {
  const name = await runGit(['-C', cwd, 'config', 'user.name'], undefined, keyFile)
  const email = await runGit(['-C', cwd, 'config', 'user.email'], undefined, keyFile)
  const authorName = name.code === 0 ? name.stdout.trim() : ''
  const authorEmail = email.code === 0 ? email.stdout.trim() : ''
  if (authorName !== '' && authorEmail !== '') return {}
  const fallbackName = authorName !== '' ? authorName : 'dsh-utils'
  const fallbackEmail = authorEmail !== '' ? authorEmail : 'dsh-utils@localhost'
  return {
    GIT_AUTHOR_NAME: fallbackName,
    GIT_AUTHOR_EMAIL: fallbackEmail,
    GIT_COMMITTER_NAME: fallbackName,
    GIT_COMMITTER_EMAIL: fallbackEmail,
  }
}

/** Build a sanitized git failure. */
function gitError(prefix: string, outcome: GitOutcome): AgentsError {
  const detail = outcome.stderr.trim() || outcome.spawnError || (outcome.timedOut ? 'timeout' : 'exit ' + String(outcome.code))
  return new AgentsError(prefix + '：' + detail.split(/\r?\n/).slice(0, 3).join(' / '), 500)
}

/** Read one string field or its fallback. */
function textValue(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/** Normalize a persisted sync record. */
function normalizeSync(raw: unknown): SyncRecord | null {
  if (raw === null || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  return {
    at: typeof record.at === 'string' ? record.at : '',
    ok: record.ok === true,
    commit: typeof record.commit === 'string' ? record.commit : '',
    skills: typeof record.skills === 'number' ? record.skills : 0,
    message: typeof record.message === 'string' ? record.message : '',
  }
}
