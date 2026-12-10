/**
 * `utils-agents` skill-discovery half: recursive `SKILL.md` discovery in nested
 * skill folders.
 *
 * The provider adds nested skill bundles (depth >= `minDepth`) to the skill
 * catalog, leaving depth-1 discovery to the built-in filesystem provider. A
 * configured Skill repository contributes its `<checkout>/Skills` directory
 * as a root (depth 0 there), and discovery defaults may come from the
 * checkout's own `utils.config`. It used to be the separate
 * `@xi4z/dsh-utils-main` component; the bundle now mounts it as part of
 * `@xi4z/dsh-utils-utils-agents`.
 *
 * The same scan also serves a second mount: {@link applyPresetSkillDiscovery}
 * registers a fixed-root provider inside one preset's standing composition,
 * so that preset's own `skills/` tree (a cloned skill repository and its
 * submodules) is discovered recursively without entering the global catalog.
 *
 * @module @xi4z/dsh-utils-utils-agents/skill-discovery
 */

import { watch, type FSWatcher } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SkillCandidate,
  SkillDefinition,
  SkillLookupOptions,
  SkillProvider,
  SkillProviderControl,
  SkillProviderObservation,
  SkillSource,
} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-settings'
import { repoSkillsDir, type RepoDiscoveryDefaults } from './repo-config.js'
import { readUtilsConfig } from './utils-config.js'

/** Provider name reported in the skill catalog. */
export const PROVIDER_NAME = 'utils-agents'

/** Provider name of the preset-scoped mount; lives in that preset's own layer. */
export const PRESET_PROVIDER_NAME = 'utils-preset-skills'

/** Largest `SKILL.md` this provider reads; a bigger file is not a usable skill. */
export const SKILL_FILE_MAX_BYTES = 1024 * 1024

/** Ranks sit one step below the shipped filesystem provider, so flat skills win collisions. */
const RANKS = {
  // An explicitly configured Skill repository outranks every inferred root, so
  // the checkout the operator named wins a name collision.
  'skill-repo': 90,
  'project-dsh': 110,
  'project-agents': 210,
  custom: 310,
  'user-dsh': 410,
  'user-agents': 510,
} as const

const SKILL_FILE = 'SKILL.md'
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * Directory names the recursive walk never enters, whatever `ignoreDirs` says.
 * `.dsh` is a DSH configuration tree, not a skill source: a preset's skills
 * live under `.dsh/preset/<id>/skills` and belong to that preset's own layer,
 * so a repository-root scan must not publish them into the global catalog.
 */
const ALWAYS_IGNORED_DIRS = new Set(['.dsh'])

export const SKILL_DISCOVERY_DEFAULTS = {
  minDepth: 2,
  maxDepth: 8,
  watch: true,
  debounceMs: 200,
  pollIntervalMs: 2000,
  includeProjectRoots: true,
  includeUserRoots: true,
  includeSkillRepositories: true,
  followSymlinks: false,
  extraRoots: [] as string[],
  ignoreDirs: ['.system', '.dsh', 'node_modules', '.git'],
}

/** Volatile Config fields arrive as live references; `.get()` snapshots. */
interface VolatileRef<T> {
  get(): T
}

/** One setting as the Loader supplies it: a live reference, or a plain value in tests. */
type MaybeRef<T> = T | VolatileRef<T>

/** The runtime shape `apply` receives (every field volatile, every field optional). */
export interface SkillDiscoveryConfig {
  readonly minDepth?: MaybeRef<number>
  readonly maxDepth?: MaybeRef<number>
  readonly watch?: MaybeRef<boolean>
  readonly debounceMs?: MaybeRef<number>
  readonly pollIntervalMs?: MaybeRef<number>
  readonly includeProjectRoots?: MaybeRef<boolean>
  readonly includeUserRoots?: MaybeRef<boolean>
  readonly includeSkillRepositories?: MaybeRef<boolean>
  readonly followSymlinks?: MaybeRef<boolean>
  readonly extraRoots?: MaybeRef<readonly string[]>
  readonly ignoreDirs?: MaybeRef<readonly string[]>
}

/**
 * Runtime shape of the preset-scoped mount. Every inferred root (project,
 * user, repository) is off: the row scans exactly the preset's own roots, so
 * nothing leaks into the global catalog.
 */
export interface PresetSkillConfig {
  readonly roots?: MaybeRef<readonly string[]>
  readonly minDepth?: MaybeRef<number>
  readonly maxDepth?: MaybeRef<number>
  readonly watch?: MaybeRef<boolean>
  readonly debounceMs?: MaybeRef<number>
  readonly pollIntervalMs?: MaybeRef<number>
  readonly followSymlinks?: MaybeRef<boolean>
  readonly ignoreDirs?: MaybeRef<readonly string[]>
}

/** One resolved skill root in precedence order. */
interface Root {
  readonly path: string
  readonly source: SkillSource
  readonly rank: number
  /** Depth at which the walk may first contribute a SKILL.md (0 = the root itself). */
  readonly startDepth: number
}

/** Normalized options with every default applied. */
interface Options {
  minDepth: number
  maxDepth: number
  watch: boolean
  debounceMs: number
  pollIntervalMs: number
  includeProjectRoots: boolean
  includeUserRoots: boolean
  includeSkillRepositories: boolean
  followSymlinks: boolean
  extraRoots: string[]
  ignoreDirs: string[]
}

/** Per-root change observation state. */
interface WatcherState {
  readonly root: Root
  handle: FSWatcher | undefined
  polling: NodeJS.Timeout | undefined
  lastSignature: string | undefined
  closed: boolean
  /** Last listing that referenced this root; idle watchers are reaped. */
  lastUsed: number
}

/** How long a watcher may stay unreferenced before it is closed. */
const WATCHER_IDLE_MS = 30 * 60_000

/** One parsed skill file: summary fields plus the Markdown body. */
interface ParsedSkill {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly invocation: { modelInvocable: boolean; userInvocable: boolean }
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly path: string
  readonly content: string
}

/** Handle returned by {@link applySkillDiscovery} for out-of-band refreshes. */
export interface SkillDiscoveryHandle {
  /** Invalidate the catalog, for example after a Skill repository was pulled. */
  refresh(): void
}

/**
 * Register the recursive skill provider on the host `skills` registry.
 * @param ctx - plugin context carrying the `skills` service.
 * @param config - optional row config; see {@link normalizeConfig}.
 * @returns a handle that refreshes the catalog from outside the provider.
 */
export function applySkillDiscovery(ctx: Context, config?: SkillDiscoveryConfig): SkillDiscoveryHandle {
  return mountProvider(ctx, config, false)
}

/**
 * Register a preset-scoped recursive provider on the `skills` registry.
 *
 * The row is mounted inside one preset's standing composition, so the
 * registry files its candidates under that preset's layer alone. Roots are
 * fixed at mount time (normally the preset's `skills/` directory), which is
 * what lets a cloned skill repository and its submodules reach only the
 * agents running on that preset.
 * @param ctx - preset-scoped plugin context carrying `skills`.
 * @param config - optional row config; see {@link normalizePresetConfig}.
 * @returns a handle that refreshes the preset's catalog from outside.
 */
export function applyPresetSkillDiscovery(ctx: Context, config?: PresetSkillConfig): SkillDiscoveryHandle {
  return mountProvider(ctx, config, true)
}

/**
 * Shared registration path for both mounts.
 * @param ctx - plugin context carrying `skills`.
 * @param config - raw row config for the chosen mode.
 * @param fixed - true for the preset-scoped, fixed-root provider.
 * @returns a handle that refreshes the catalog from outside the provider.
 */
function mountProvider(
  ctx: Context,
  config: SkillDiscoveryConfig | PresetSkillConfig | undefined,
  fixed: boolean,
): SkillDiscoveryHandle {
  const label = fixed ? 'utils-preset-skills' : 'utils-agents skills'
  const registry = (ctx as { skills?: Context['skills'] }).skills
  if (registry === undefined || typeof registry.registerProvider !== 'function') {
    ctx.logger.warn(label + ': the host provides no skill registry; discovery is off')
    return { refresh() {} }
  }
  let provider: RecursiveSkillProvider | undefined
  registry.registerProvider((control) => {
    provider = new RecursiveSkillProvider(ctx, control, config, fixed)
    return provider
  })
  ctx.on('settings/document-updated', () => provider?.syncOptions())
  ctx.effect(function* () {
    yield async () => {
      await provider?.dispose()
    }
  }, label + ': watcher')
  return { refresh: () => provider?.refresh() }
}

/** Provider that adds nested `SKILL.md` bundles to the skill catalog. */
class RecursiveSkillProvider implements SkillProvider {
  readonly name: string
  private readonly ctx: Context
  private readonly control: SkillProviderControl
  private readonly config: SkillDiscoveryConfig | PresetSkillConfig | undefined
  private readonly fixed: boolean
  private localOptions: Options
  private options: Options
  private readonly watchers = new Map<string, WatcherState>()
  private pendingInvalidation: NodeJS.Timeout | undefined
  private disposed = false

  /**
   * @param ctx - plugin context.
   * @param control - registry registration control.
   * @param config - raw row config, including Loader volatile references.
   * @param fixed - true for the preset-scoped, fixed-root mount.
   */
  constructor(
    ctx: Context,
    control: SkillProviderControl,
    config: SkillDiscoveryConfig | PresetSkillConfig | undefined,
    fixed: boolean,
  ) {
    this.name = fixed ? PRESET_PROVIDER_NAME : PROVIDER_NAME
    this.ctx = ctx
    this.control = control
    this.config = config
    this.fixed = fixed
    this.localOptions = fixed
      ? normalizePresetConfigOr(ctx, config as PresetSkillConfig | undefined)
      : normalizeConfigOr(ctx, config as SkillDiscoveryConfig | undefined)
    this.options = this.localOptions
    control.signal.addEventListener('abort', () => {
      void this.dispose()
    }, { once: true })
  }

  /**
   * Discover nested skill candidates for one workspace.
   * @param options - lookup options; `cwd` selects the project roots.
   * @returns candidates, or an incomplete observation when a scan failed.
   */
  async list(options: SkillLookupOptions = {}): Promise<readonly SkillCandidate[] | SkillProviderObservation> {
    options.signal?.throwIfAborted()
    this.syncOptions()
    const roots = await this.roots(options.cwd)
    options.signal?.throwIfAborted()
    this.observeRoots(roots)
    const candidates: SkillCandidate[] = []
    let complete = true
    for (const root of roots) {
      options.signal?.throwIfAborted()
      const scan = await scanRoot(root, this.options, this.ctx, this.name)
      if (!scan.complete) complete = false
      for (const candidate of scan.candidates) candidates.push(candidate)
    }
    const unique = await dedupeCandidates(candidates)
    return complete ? unique : { candidates: unique, complete }
  }

  /** Invalidate the visible catalog immediately (used after a repository pull). */
  refresh(): void {
    if (this.disposed) return
    this.control.invalidate()
  }

  /** Pick up Settings changes; the Loader updates volatile refs in place. */
  syncOptions(): void {
    if (this.disposed) return
    const label = this.fixed ? 'utils-preset-skills' : 'utils-agents skills'
    let next: Options
    try {
      next = this.fixed
        ? normalizePresetConfig(this.ctx, this.config as PresetSkillConfig | undefined)
        : normalizeConfig(this.ctx, this.config as SkillDiscoveryConfig | undefined)
    } catch (error) {
      this.ctx.logger.warn(label + ': ignoring invalid settings: ' + errorMessage(error))
      return
    }
    if (sameOptions(next, this.localOptions)) return
    this.localOptions = next
    this.options = next
    if (this.pendingInvalidation !== undefined) {
      clearTimeout(this.pendingInvalidation)
      this.pendingInvalidation = undefined
    }
    this.closeWatchers()
    this.control.invalidate()
  }

  /**
   * Layer the repository-carried discovery defaults under the local row
   * settings. Local values that differ from their shipped default win; the
   * rest are filled from `<checkout>/utils.config`.
   */
  private async refreshOptions(): Promise<void> {
    // The preset mount scans exactly its own roots; repository-carried
    // defaults describe the shared checkout and must not reshape them.
    if (this.disposed || this.fixed) return
    let repoDefaults: RepoDiscoveryDefaults | undefined
    try {
      repoDefaults = (await readUtilsConfig()).repoDiscovery
    } catch {
      // A missing or unreadable local document keeps the current options.
      return
    }
    const next = mergeDiscoveryOptions(this.localOptions, repoDefaults)
    if (sameOptions(next, this.options)) return
    if (this.options.watch && !next.watch) this.closeWatchers()
    this.options = next
  }

  /**
   * Load one nested skill body from its candidate.
   * @param candidate - winning candidate returned by {@link list}.
   * @param options - lookup options whose signal cancels reads.
   * @returns the full definition, or undefined when the file vanished.
   */
  async get(candidate: SkillCandidate, options: SkillLookupOptions = {}): Promise<SkillDefinition | undefined> {
    const path = candidate.path
    if (path === undefined) throw new TypeError(`utils-agents skills: candidate "${candidate.name}" carries no path`)
    const parsed = await readSkill(path, options.signal)
    if (parsed === undefined) return undefined
    if (parsed.name !== candidate.name) {
      throw new Error(`skill file ${candidate.path} now declares "${parsed.name}" but was discovered as "${candidate.name}"`)
    }
    return {
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
      invocation: parsed.invocation,
      source: candidate.source,
      provider: this.name,
      resourceBase: { kind: 'directory', path: dirname(path) },
      path: parsed.path,
      content: parsed.content,
      ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
    }
  }

  /**
   * Resolve the standard skill roots for a workspace.
   * @param cwd - session working directory.
   * @returns de-duplicated roots in precedence order.
   */
  async roots(cwd: string | undefined): Promise<Root[]> {
    await this.refreshOptions()
    const roots: Root[] = []
    const startDepth = this.options.minDepth
    if (this.fixed) {
      // The preset mount owns exactly the roots its row declares, starting at
      // `minDepth` so the flat skill level is covered even when the preset's
      // composition does not mount that directory itself.
      for (const path of this.options.extraRoots) {
        roots.push({ path, source: 'custom', rank: RANKS.custom, startDepth })
      }
      return dedupeRoots(roots)
    }
    if (this.options.includeProjectRoots && typeof cwd === 'string' && cwd.length > 0) {
      const projectRoot = await findProjectRoot(resolve(cwd), this.ctx)
      roots.push({ path: join(projectRoot, '.dsh', 'skills'), source: 'project-dsh', rank: RANKS['project-dsh'], startDepth })
      roots.push({ path: join(projectRoot, '.agents', 'skills'), source: 'project-agents', rank: RANKS['project-agents'], startDepth })
    }
    for (const path of this.options.extraRoots) {
      roots.push({ path, source: 'custom', rank: RANKS.custom, startDepth })
    }
    if (this.options.includeUserRoots) {
      roots.push({ path: join(agentHome('DSH_HOME', '.dsh'), 'skills'), source: 'user-dsh', rank: RANKS['user-dsh'], startDepth })
      roots.push({ path: join(agentHome('DSH_AGENTS_HOME', '.agents'), 'skills'), source: 'user-agents', rank: RANKS['user-agents'], startDepth })
    }
    if (this.options.includeSkillRepositories) {
      // Shared skills live under `<checkout>/Skills`; the walk starts there at
      // depth 0 so a SKILL.md directly inside the directory and every nested
      // bundle are discovered, while the rest of the checkout (including
      // `.dsh/preset`) never enters the global catalog.
      for (const repository of await configuredSkillRepositories()) {
        roots.push({ path: repoSkillsDir(repository.targetDir), source: 'custom', rank: RANKS['skill-repo'], startDepth: 0 })
      }
    }
    return dedupeRoots(roots)
  }

  /**
   * Start a watcher per known root so a new nested skill invalidates the cache.
   * @param roots - resolved roots from {@link roots}.
   */
  observeRoots(roots: readonly Root[]): void {
    if (!this.options.watch || this.disposed) return
    const now = Date.now()
    for (const root of roots) {
      const existing = this.watchers.get(root.path)
      if (existing !== undefined) {
        existing.lastUsed = now
        continue
      }
      const watcher: WatcherState = {
        root,
        handle: undefined,
        polling: undefined,
        lastSignature: undefined,
        closed: false,
        lastUsed: now,
      }
      this.watchers.set(root.path, watcher)
      void this.openWatcher(watcher)
    }
    // Sessions for other projects may never be opened again; drop watchers no
    // listing has referenced for a while so the map cannot grow forever.
    for (const [path, watcher] of this.watchers) {
      if (now - watcher.lastUsed < WATCHER_IDLE_MS) continue
      watcher.closed = true
      watcher.handle?.close()
      watcher.handle = undefined
      if (watcher.polling !== undefined) {
        clearInterval(watcher.polling)
        watcher.polling = undefined
      }
      this.watchers.delete(path)
    }
  }

  /**
   * Open a recursive filesystem watcher, falling back to polling where the
   * platform does not support recursive watches.
   * @param watcher - per-root watcher state.
   */
  async openWatcher(watcher: WatcherState): Promise<void> {
    try {
      const info = await stat(watcher.root.path)
      if (!info.isDirectory()) {
        this.watchers.delete(watcher.root.path)
        return
      }
    } catch {
      // Retry on a later listing; the root may be created after first discovery.
      this.watchers.delete(watcher.root.path)
      return
    }
    if (this.disposed || watcher.closed) return
    try {
      const handle = watch(watcher.root.path, { recursive: true, persistent: false }, () => this.scheduleInvalidation())
      handle.on('error', () => {
        handle.close()
        watcher.handle = undefined
        this.startPolling(watcher)
      })
      watcher.handle = handle
    } catch {
      this.startPolling(watcher)
    }
  }

  /**
   * Poll a root's nested skill signature when recursive watching is unavailable.
   * @param watcher - per-root watcher state.
   */
  startPolling(watcher: WatcherState): void {
    if (this.disposed || watcher.closed || watcher.polling !== undefined) return
    const tick = async (): Promise<void> => {
      const signature = await scanRootSignature(watcher.root, this.options, this.ctx)
      if (watcher.lastSignature === undefined) {
        watcher.lastSignature = signature
        return
      }
      if (signature !== watcher.lastSignature) {
        watcher.lastSignature = signature
        this.scheduleInvalidation()
      }
    }
    void tick()
    watcher.polling = setInterval(() => void tick(), this.options.pollIntervalMs)
    watcher.polling.unref()
  }

  /** Debounce a catalog invalidation burst into one refresh. */
  scheduleInvalidation(): void {
    if (this.disposed || this.pendingInvalidation !== undefined) return
    this.pendingInvalidation = setTimeout(() => {
      this.pendingInvalidation = undefined
      this.control.invalidate()
    }, this.options.debounceMs)
    this.pendingInvalidation.unref()
  }

  /** Stop every watcher and timer owned by this registration. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.pendingInvalidation !== undefined) {
      clearTimeout(this.pendingInvalidation)
      this.pendingInvalidation = undefined
    }
    this.closeWatchers()
  }

  /** Close watcher handles and polling timers; the next listing opens fresh ones. */
  closeWatchers(): void {
    for (const watcher of this.watchers.values()) {
      watcher.closed = true
      watcher.handle?.close()
      watcher.handle = undefined
      if (watcher.polling !== undefined) {
        clearInterval(watcher.polling)
        watcher.polling = undefined
      }
    }
    this.watchers.clear()
  }
}

/**
 * The configured Skill repository checkouts, read from
 * `$DSH_HOME/utils/utils.json`. A repository without a URL or an absolute
 * checkout is ignored instead of failing discovery.
 * @returns absolute checkout paths in configuration order.
 */
async function configuredSkillRepositories(): Promise<{ targetDir: string }[]> {
  const { config } = await readUtilsConfig()
  return config.skillRepositories.filter(
    (repository) => repository.repoUrl !== '' && isAbsolute(repository.targetDir),
  )
}

/**
 * De-duplicate roots by path, keeping the highest-precedence descriptor.
 * @param roots - roots in construction order.
 * @returns unique roots in first-seen order.
 */
function dedupeRoots(roots: readonly Root[]): Root[] {
  const byPath = new Map<string, Root>()
  for (const root of roots) {
    const existing = byPath.get(root.path)
    if (existing === undefined || root.rank < existing.rank) byPath.set(root.path, root)
  }
  return [...byPath.values()]
}

/**
 * Collapse candidates that resolve to the same file. A configured repository is
 * often also reachable through a symlinked standard root (for example
 * `$DSH_HOME/skills -> <checkout>`), and scanning both must not duplicate skills.
 * @param candidates - candidates from every root, in precedence order.
 * @returns one candidate per real file, keeping the lowest rank.
 */
async function dedupeCandidates(candidates: readonly SkillCandidate[]): Promise<SkillCandidate[]> {
  const byPath = new Map<string, number>()
  const unique: SkillCandidate[] = []
  for (const candidate of candidates) {
    const path = candidate.path
    if (path === undefined) {
      unique.push(candidate)
      continue
    }
    let key: string
    try {
      key = await realpath(path)
    } catch {
      key = resolve(path)
    }
    const at = byPath.get(key)
    if (at === undefined) {
      byPath.set(key, unique.length)
      unique.push(candidate)
      continue
    }
    if (candidate.rank < unique[at].rank) unique[at] = candidate
  }
  return unique
}

/**
 * Depth-limited recursive scan of one skill root for nested `SKILL.md` files.
 * @param root - resolved root descriptor.
 * @param options - normalized plugin options.
 * @param ctx - plugin context for warnings.
 * @returns candidates plus whether the scan was complete.
 */
async function scanRoot(
  root: Root,
  options: Options,
  ctx: Context,
  providerName: string,
): Promise<{ candidates: SkillCandidate[]; complete: boolean }> {
  const candidates: SkillCandidate[] = []
  let complete = true
  const stack: { dir: string; depth: number }[] = [{ dir: root.path, depth: 0 }]
  const visited = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop() as { dir: string; depth: number }
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch (error) {
      if (!isAbsent(error)) {
        complete = false
        ctx.logger.warn(`utils-agents skills: cannot read ${current.dir}: ${errorMessage(error)}`)
      }
      continue
    }
    if (current.depth >= root.startDepth && entries.some((entry) => entry.name === SKILL_FILE)) {
      const file = join(current.dir, SKILL_FILE)
      const parsed = await readSkillCandidate(file, root, ctx, providerName)
      if (parsed !== undefined) candidates.push(parsed)
    }
    if (current.depth >= options.maxDepth) continue
    for (const entry of entries) {
      const child = join(current.dir, entry.name)
      if (entry.isDirectory()) {
        if (isIgnored(entry.name, options)) continue
        stack.push({ dir: child, depth: current.depth + 1 })
        continue
      }
      if (!entry.isSymbolicLink() || !options.followSymlinks) continue
      try {
        const info = await stat(child)
        if (!info.isDirectory()) continue
        const real = await realpath(child)
        if (visited.has(real)) continue
        visited.add(real)
        stack.push({ dir: child, depth: current.depth + 1 })
      } catch (error) {
        ctx.logger.warn(`utils-agents skills: cannot follow ${child}: ${errorMessage(error)}`)
      }
    }
  }
  return { candidates, complete }
}

/**
 * Read and validate one nested skill file into a provider candidate.
 * @param path - absolute `SKILL.md` path.
 * @param root - root descriptor supplying source and rank.
 * @param ctx - plugin context for warnings.
 * @returns candidate, or undefined when the file is not a valid skill.
 */
async function readSkillCandidate(
  path: string,
  root: Root,
  ctx: Context,
  providerName: string,
): Promise<SkillCandidate | undefined> {
  let info
  try {
    info = await stat(path)
  } catch (error) {
    if (isAbsent(error)) return undefined
    ctx.logger.warn(`utils-agents skills: cannot stat ${path}: ${errorMessage(error)}`)
    return undefined
  }
  if (!info.isFile()) return undefined
  let parsed: ParsedSkill | undefined
  try {
    parsed = await readSkill(path)
  } catch (error) {
    ctx.logger.warn(`skill file ${path} ignored: ${errorMessage(error)}`)
    return undefined
  }
  if (parsed === undefined) return undefined
  return {
    name: parsed.name,
    description: parsed.description,
    ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
    invocation: parsed.invocation,
    provider: providerName,
    source: root.source,
    rank: root.rank,
    locator: { path, directory: dirname(path) },
    resourceBase: { kind: 'directory', path: dirname(path) },
    path,
    ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
  }
}

/**
 * Read and parse one skill file.
 * @param path - absolute `SKILL.md` path.
 * @param signal - optional abort signal.
 * @returns parsed summary, or undefined when the file is missing or invalid.
 */
async function readSkill(path: string, signal?: AbortSignal): Promise<ParsedSkill | undefined> {
  signal?.throwIfAborted()
  let resolvedPath: string
  let raw: string
  try {
    resolvedPath = await realpath(path)
    const info = await stat(resolvedPath)
    // Refuse an oversized file instead of materializing it in the main process
    // (the catalog is rebuilt often, so one huge file would hurt repeatedly).
    if (!info.isFile() || info.size > SKILL_FILE_MAX_BYTES) return undefined
    raw = await readFile(resolvedPath, { encoding: 'utf8', signal })
  } catch (error) {
    signal?.throwIfAborted()
    if (isAbsent(error)) return undefined
    throw error
  }
  signal?.throwIfAborted()
  const frontmatter = parseFrontmatter(raw)
  if (frontmatter === undefined) return undefined
  const data = frontmatter.data
  const skillName = stringField(data, 'name')
  const description = stringField(data, 'description')
  if (skillName === undefined || description === undefined) return undefined
  if (!SKILL_NAME.test(skillName)) {
    throw new Error(`invalid skill name "${skillName}"`)
  }
  const whenToUse = stringField(data, 'whenToUse')
  const metadata = data.metadata
  return {
    name: skillName,
    description,
    ...(whenToUse !== undefined ? { whenToUse } : {}),
    invocation: parseInvocationPolicy(data),
    ...(typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata) ? { metadata: metadata as Record<string, unknown> } : {}),
    path: resolvedPath,
    content: frontmatter.body.trim(),
  }
}

/** One frontmatter parse result: the parsed field map and the Markdown body. */
interface Frontmatter {
  readonly data: Record<string, unknown>
  readonly body: string
}

/**
 * Extract the YAML frontmatter block and Markdown body.
 * @param raw - whole file text.
 * @returns parsed data and body, or undefined when no frontmatter exists.
 */
function parseFrontmatter(raw: string): Frontmatter | undefined {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0) return undefined
  if (raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return undefined
  const start = firstLineEnd + 1
  const closing = findClosingFrontmatter(raw, start)
  if (closing === undefined) return undefined
  const data = parseFrontmatterData(raw.slice(start, closing.start))
  return { data, body: raw.slice(closing.bodyStart) }
}

/**
 * Locate the closing `---` line.
 * @param raw - whole file text.
 * @param start - offset just after the opening delimiter.
 * @returns closing offsets, or undefined when unterminated.
 */
function findClosingFrontmatter(raw: string, start: number): { start: number; bodyStart: number } | undefined {
  let lineStart = start
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    if (raw.slice(lineStart, lineEnd).replace(/\r$/, '') === '---') {
      return { start: lineStart, bodyStart: nextNewline < 0 ? raw.length : nextNewline + 1 }
    }
    if (nextNewline < 0) return undefined
    lineStart = nextNewline + 1
  }
  return undefined
}

/**
 * Parse the small YAML subset skill frontmatter uses: plain and quoted scalars,
 * block scalars, and booleans. Nested mappings and sequences are ignored.
 * @param block - frontmatter text without delimiters.
 * @returns parsed top-level fields.
 */
function parseFrontmatterData(block: string): Record<string, unknown> {
  const data: Record<string, unknown> = Object.create(null)
  const lines = block.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (/^\s/.test(line)) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) continue
    const rest = line.slice(colon + 1).trim()
    if (/^[|>][+-]?$/.test(rest)) {
      const style = rest[0]
      const collected: string[] = []
      let cursor = index + 1
      for (; cursor < lines.length; cursor += 1) {
        const next = lines[cursor]
        if (next.trim() === '') {
          collected.push('')
          continue
        }
        if (!/^\s/.test(next)) break
        collected.push(next)
      }
      index = cursor - 1
      const dedented = dedent(collected)
      data[key] = style === '|' ? dedented.trim() : fold(dedented).trim()
      continue
    }
    if (rest === '') continue
    data[key] = parseScalar(rest)
  }
  return data
}

/**
 * Remove the common indentation from block-scalar lines.
 * @param lines - raw block lines.
 * @returns de-indented text lines joined with newlines.
 */
function dedent(lines: readonly string[]): string {
  const indents = lines.filter((line) => line.length > 0).map((line) => (line.match(/^\s*/) as RegExpMatchArray)[0].length)
  const minimum = indents.length > 0 ? Math.min(...indents) : 0
  return lines.map((line) => line.slice(Math.min(minimum, line.length))).join('\n')
}

/**
 * Fold block-scalar lines into prose.
 * @param text - de-indented block text.
 * @returns folded text.
 */
function fold(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ')
}

/**
 * Parse one inline scalar value.
 * @param raw - raw scalar text.
 * @returns string, boolean, or null.
 */
function parseScalar(raw: string): string | boolean | null {
  const value = raw.trim()
  if (value === '' || value === '~' || value === 'null') return null
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  const lower = value.toLowerCase()
  if (lower === 'true' || lower === 'yes' || lower === 'on') return true
  if (lower === 'false' || lower === 'no' || lower === 'off') return false
  return value
}

/**
 * Resolve model/user invocation controls from frontmatter.
 * @param data - parsed frontmatter fields.
 * @returns invocation policy.
 */
function parseInvocationPolicy(data: Record<string, unknown>): { modelInvocable: boolean; userInvocable: boolean } {
  for (const [legacy, canonical] of [
    ['disableModelInvocation', 'disable-model-invocation'],
    ['modelInvocable', 'disable-model-invocation'],
    ['userInvocable', 'user-invocable'],
  ] as const) {
    if (Object.hasOwn(data, legacy)) throw new Error(`frontmatter field "${legacy}" is unsupported; use "${canonical}"`)
  }
  const disableModelInvocation = booleanField(data, 'disable-model-invocation')
  const userInvocable = booleanField(data, 'user-invocable')
  return {
    modelInvocable: disableModelInvocation !== true,
    userInvocable: userInvocable !== false,
  }
}

/**
 * Read an optional boolean field with YAML-compatible coercions.
 * @param data - parsed frontmatter fields.
 * @param key - field name.
 * @returns boolean when present and understood.
 */
function booleanField(data: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.hasOwn(data, key)) return undefined
  const value = data[key]
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'true':
      case 'yes':
      case 'on':
        return true
      case 'false':
      case 'no':
      case 'off':
        return false
    }
  }
  throw new TypeError(`frontmatter field "${key}" must be a boolean`)
}

/**
 * Read a non-empty string field.
 * @param data - parsed frontmatter fields.
 * @param key - field name.
 * @returns the string, or undefined when absent or empty.
 */
function stringField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Walk up from `cwd` to the nearest directory containing `.git`.
 * @param cwd - absolute session directory.
 * @param ctx - plugin context for warnings.
 * @returns project root, or `cwd` when no repository marker exists.
 */
async function findProjectRoot(cwd: string, ctx: Context): Promise<string> {
  let current = cwd
  while (true) {
    try {
      await stat(join(current, '.git'))
      return current
    } catch (error) {
      if (!isAbsent(error)) ctx.logger.warn(`utils-agents skills: cannot inspect ${join(current, '.git')}: ${errorMessage(error)}`)
    }
    const parent = dirname(current)
    if (parent === current) return cwd
    current = parent
  }
}

/**
 * Resolve a home-based directory from an environment override.
 * @param variable - environment variable name.
 * @param fallback - directory name under the home directory.
 * @returns absolute directory path.
 */
function agentHome(variable: string, fallback: string): string {
  const override = process.env[variable]
  if (typeof override === 'string' && override.length > 0) return resolve(override)
  return join(homedir(), fallback)
}

/**
 * Build a change signature for polling fallback.
 * @param root - root descriptor.
 * @param options - normalized plugin options.
 * @param ctx - plugin context for warnings.
 * @returns stable signature string.
 */
async function scanRootSignature(root: Root, options: Options, ctx: Context): Promise<string> {
  const parts: string[] = []
  const stack: { dir: string; depth: number }[] = [{ dir: root.path, depth: 0 }]
  const visited = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop() as { dir: string; depth: number }
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    if (current.depth >= root.startDepth && entries.some((entry) => entry.name === SKILL_FILE)) {
      const file = join(current.dir, SKILL_FILE)
      try {
        const info = await stat(file)
        parts.push(`${file}:${info.size}:${info.mtimeMs}`)
      } catch {
        // The file vanished between listing and stat; the next scan settles it.
      }
    }
    if (current.depth >= options.maxDepth) continue
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (isIgnored(entry.name, options)) continue
        stack.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 })
        continue
      }
      if (!entry.isSymbolicLink() || !options.followSymlinks) continue
      try {
        const info = await stat(join(current.dir, entry.name))
        if (!info.isDirectory()) continue
        const real = await realpath(join(current.dir, entry.name))
        if (visited.has(real)) continue
        visited.add(real)
        stack.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 })
      } catch (error) {
        ctx.logger.warn(`utils-agents skills: cannot follow ${join(current.dir, entry.name)}: ${errorMessage(error)}`)
      }
    }
  }
  return parts.sort().join('\n')
}

/**
 * Whether a directory name is excluded from recursion.
 * @param dirName - directory base name.
 * @param options - normalized plugin options.
 * @returns whether to skip it.
 */
function isIgnored(dirName: string, options: Options): boolean {
  return ALWAYS_IGNORED_DIRS.has(dirName) || options.ignoreDirs.includes(dirName)
}

/**
 * Validate and normalize row config.
 * @param ctx - plugin context for warnings about unknown keys.
 * @param raw - raw row config.
 * @returns normalized options.
 */
function normalizeConfigOr(ctx: Context, raw: SkillDiscoveryConfig | undefined): Options {
  try {
    return normalizeConfig(ctx, raw)
  } catch (error) {
    // A malformed saved value must not abort activation of the whole
    // utils-agents row (the provider factory is called synchronously by the
    // Host registry): fall back to defaults and keep serving.
    ctx.logger.warn(`utils-agents skills: invalid discovery config, using defaults: ${errorMessage(error)}`)
    return { ...SKILL_DISCOVERY_DEFAULTS }
  }
}

function normalizeConfig(ctx: Context, raw: SkillDiscoveryConfig | undefined): Options {
  const root = (unwrap(raw) ?? {}) as Record<string, unknown>
  if (typeof root !== 'object' || Array.isArray(root)) throw new TypeError('utils-agents skills: config must be an object')
  const known = new Set(Object.keys(SKILL_DISCOVERY_DEFAULTS))
  for (const key of Object.keys(root)) {
    if (!known.has(key)) ctx.logger.warn(`utils-agents skills: unknown config key "${key}" ignored`)
  }
  const value = <T>(key: keyof SkillDiscoveryConfig): T | undefined => unwrap<T>(root[key] as MaybeRef<T> | undefined)
  const options: Options = { ...SKILL_DISCOVERY_DEFAULTS }
  options.minDepth = positiveInteger('minDepth', value<number>('minDepth') ?? SKILL_DISCOVERY_DEFAULTS.minDepth, 1)
  // Clamp instead of throwing when maxDepth < minDepth: the pair is validated
  // independently by the schema, and a cross-field slip must not kill the row.
  options.maxDepth = Math.max(
    positiveInteger('maxDepth', value<number>('maxDepth') ?? SKILL_DISCOVERY_DEFAULTS.maxDepth, 1),
    options.minDepth,
  )
  options.debounceMs = nonNegativeInteger('debounceMs', value<number>('debounceMs') ?? SKILL_DISCOVERY_DEFAULTS.debounceMs)
  options.pollIntervalMs = positiveInteger('pollIntervalMs', value<number>('pollIntervalMs') ?? SKILL_DISCOVERY_DEFAULTS.pollIntervalMs, 250)
  options.watch = booleanOption('watch', value<boolean>('watch') ?? SKILL_DISCOVERY_DEFAULTS.watch)
  options.includeProjectRoots = booleanOption('includeProjectRoots', value<boolean>('includeProjectRoots') ?? SKILL_DISCOVERY_DEFAULTS.includeProjectRoots)
  options.includeUserRoots = booleanOption('includeUserRoots', value<boolean>('includeUserRoots') ?? SKILL_DISCOVERY_DEFAULTS.includeUserRoots)
  options.includeSkillRepositories = booleanOption('includeSkillRepositories', value<boolean>('includeSkillRepositories') ?? SKILL_DISCOVERY_DEFAULTS.includeSkillRepositories)
  options.followSymlinks = booleanOption('followSymlinks', value<boolean>('followSymlinks') ?? SKILL_DISCOVERY_DEFAULTS.followSymlinks)
  options.extraRoots = stringArray('extraRoots', value<readonly string[]>('extraRoots') ?? SKILL_DISCOVERY_DEFAULTS.extraRoots).map((path) => resolve(path))
  options.ignoreDirs = stringArray('ignoreDirs', value<readonly string[]>('ignoreDirs') ?? SKILL_DISCOVERY_DEFAULTS.ignoreDirs)
  return options
}

/**
 * Validate and normalize preset-row config, falling back to safe defaults.
 * @param ctx - preset-scoped plugin context.
 * @param raw - raw row config.
 * @returns normalized options.
 */
function normalizePresetConfigOr(ctx: Context, raw: PresetSkillConfig | undefined): Options {
  try {
    return normalizePresetConfig(ctx, raw)
  } catch (error) {
    // Same rule as the host mount: a malformed row must not abort activation.
    ctx.logger.warn(`utils-preset-skills: invalid discovery config, using defaults: ${errorMessage(error)}`)
    return presetDefaults()
  }
}

/** Defaults for the preset mount: no inferred roots, flat level included. */
function presetDefaults(): Options {
  return {
    ...SKILL_DISCOVERY_DEFAULTS,
    minDepth: 1,
    includeProjectRoots: false,
    includeUserRoots: false,
    includeSkillRepositories: false,
  }
}

/**
 * Normalize one preset-scoped row: explicit roots only, depth >= 1.
 * @param ctx - preset-scoped plugin context for warnings about unknown keys.
 * @param raw - raw row config.
 * @returns normalized options.
 */
function normalizePresetConfig(ctx: Context, raw: PresetSkillConfig | undefined): Options {
  const root = (unwrap(raw) ?? {}) as Record<string, unknown>
  if (typeof root !== 'object' || Array.isArray(root)) throw new TypeError('utils-preset-skills: config must be an object')
  const known = new Set(['roots', 'minDepth', 'maxDepth', 'watch', 'debounceMs', 'pollIntervalMs', 'followSymlinks', 'ignoreDirs'])
  for (const key of Object.keys(root)) {
    if (!known.has(key)) ctx.logger.warn(`utils-preset-skills: unknown config key "${key}" ignored`)
  }
  const value = <T>(key: keyof PresetSkillConfig): T | undefined => unwrap<T>(root[key] as MaybeRef<T> | undefined)
  const options = presetDefaults()
  options.minDepth = positiveInteger('minDepth', value<number>('minDepth') ?? 1, 1)
  options.maxDepth = Math.max(
    positiveInteger('maxDepth', value<number>('maxDepth') ?? SKILL_DISCOVERY_DEFAULTS.maxDepth, 1),
    options.minDepth,
  )
  options.debounceMs = nonNegativeInteger('debounceMs', value<number>('debounceMs') ?? SKILL_DISCOVERY_DEFAULTS.debounceMs)
  options.pollIntervalMs = positiveInteger('pollIntervalMs', value<number>('pollIntervalMs') ?? SKILL_DISCOVERY_DEFAULTS.pollIntervalMs, 250)
  options.watch = booleanOption('watch', value<boolean>('watch') ?? SKILL_DISCOVERY_DEFAULTS.watch)
  options.followSymlinks = booleanOption('followSymlinks', value<boolean>('followSymlinks') ?? SKILL_DISCOVERY_DEFAULTS.followSymlinks)
  options.extraRoots = stringArray('roots', value<readonly string[]>('roots') ?? []).map((path) => resolve(path))
  options.ignoreDirs = stringArray('ignoreDirs', value<readonly string[]>('ignoreDirs') ?? SKILL_DISCOVERY_DEFAULTS.ignoreDirs)
  return options
}

/** Read a Loader volatile reference, or return a plain value. */
function unwrap<T>(value: MaybeRef<T> | undefined): T | undefined {
  if (value !== null && typeof value === 'object' && typeof (value as VolatileRef<T>).get === 'function') {
    return (value as VolatileRef<T>).get()
  }
  return value as T | undefined
}

/**
 * Layer repository-carried discovery defaults under the local row settings.
 *
 * A local value that differs from the shipped default is an explicit operator
 * choice and wins; a value still at its default is treated as unset so the
 * repository can supply it. List fields use the same rule (an empty local list
 * means unset).
 * @param local - settings normalized from the plugin row.
 * @param repo - discovery defaults from `<checkout>/utils.config`.
 * @returns the effective options.
 */
function mergeDiscoveryOptions(local: Options, repo: RepoDiscoveryDefaults | undefined): Options {
  if (repo === undefined) return local
  const defaults = SKILL_DISCOVERY_DEFAULTS
  const minDepth = local.minDepth !== defaults.minDepth ? local.minDepth : (repo.minDepth ?? local.minDepth)
  return {
    minDepth,
    maxDepth: Math.max(
      local.maxDepth !== defaults.maxDepth ? local.maxDepth : (repo.maxDepth ?? local.maxDepth),
      minDepth,
    ),
    watch: local.watch !== defaults.watch ? local.watch : (repo.watch ?? local.watch),
    debounceMs: local.debounceMs !== defaults.debounceMs ? local.debounceMs : (repo.debounceMs ?? local.debounceMs),
    pollIntervalMs: local.pollIntervalMs !== defaults.pollIntervalMs ? local.pollIntervalMs : (repo.pollIntervalMs ?? local.pollIntervalMs),
    includeProjectRoots: local.includeProjectRoots !== defaults.includeProjectRoots
      ? local.includeProjectRoots
      : (repo.includeProjectRoots ?? local.includeProjectRoots),
    includeUserRoots: local.includeUserRoots !== defaults.includeUserRoots
      ? local.includeUserRoots
      : (repo.includeUserRoots ?? local.includeUserRoots),
    includeSkillRepositories: local.includeSkillRepositories !== defaults.includeSkillRepositories
      ? local.includeSkillRepositories
      : (repo.includeSkillRepositories ?? local.includeSkillRepositories),
    followSymlinks: local.followSymlinks !== defaults.followSymlinks
      ? local.followSymlinks
      : (repo.followSymlinks ?? local.followSymlinks),
    extraRoots: local.extraRoots.length > 0 ? local.extraRoots : [...(repo.extraRoots ?? local.extraRoots)],
    ignoreDirs: sameList(local.ignoreDirs, defaults.ignoreDirs)
      ? [...(repo.ignoreDirs ?? local.ignoreDirs)]
      : local.ignoreDirs,
  }
}

/** Whether two normalized option sets describe the same behavior. */
function sameOptions(a: Options, b: Options): boolean {
  return a.minDepth === b.minDepth
    && a.maxDepth === b.maxDepth
    && a.watch === b.watch
    && a.debounceMs === b.debounceMs
    && a.pollIntervalMs === b.pollIntervalMs
    && a.includeProjectRoots === b.includeProjectRoots
    && a.includeUserRoots === b.includeUserRoots
    && a.includeSkillRepositories === b.includeSkillRepositories
    && a.followSymlinks === b.followSymlinks
    && sameList(a.extraRoots, b.extraRoots)
    && sameList(a.ignoreDirs, b.ignoreDirs)
}

/** Whether two string arrays are equal. */
function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/**
 * Validate a positive integer option.
 * @param field - option name.
 * @param value - raw value.
 * @param minimum - inclusive minimum.
 * @returns validated value.
 */
function positiveInteger(field: string, value: number, minimum: number): number {
  if (!Number.isInteger(value) || value < minimum) {
    throw new TypeError(`utils-agents skills: ${field} must be an integer >= ${minimum}`)
  }
  return value
}

/**
 * Validate a non-negative integer option.
 * @param field - option name.
 * @param value - raw value.
 * @returns validated value.
 */
function nonNegativeInteger(field: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`utils-agents skills: ${field} must be a non-negative integer`)
  }
  return value
}

/**
 * Validate a boolean option.
 * @param field - option name.
 * @param value - raw value.
 * @returns validated value.
 */
function booleanOption(field: string, value: boolean): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`utils-agents skills: ${field} must be a boolean`)
  return value
}

/**
 * Validate a string-array option.
 * @param field - option name.
 * @param value - raw value.
 * @returns validated array.
 */
function stringArray(field: string, value: readonly string[]): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new TypeError(`utils-agents skills: ${field} must be an array of non-empty strings`)
  }
  return [...value]
}

/**
 * Whether an fs error means the path is simply absent.
 * @param error - thrown value.
 * @returns whether it is ENOENT or ENOTDIR.
 */
function isAbsent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && ((error as { code?: unknown }).code === 'ENOENT' || (error as { code?: unknown }).code === 'ENOTDIR')
}

/**
 * Render an error for logs.
 * @param error - thrown value.
 * @returns message text.
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
