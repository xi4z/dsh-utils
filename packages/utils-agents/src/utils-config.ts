/**
 * Consolidated `dsh-utils` configuration at `$DSH_HOME/utils/utils.json`.
 *
 * The document is the one place the bundle keeps operator-editable settings:
 *
 * - `skillRepositories`: the Skill checkouts whose `Skills` directory is
 *   scanned and that are refreshed on a timer;
 * - `autoUpdate` / `updateIntervalMinutes`: whether (and how often) the timer
 *   pulls those checkouts together with their submodules;
 * - `autoSyncPresets`: whether each refresh mirrors the presets a checkout
 *   carries under `.dsh/preset` into the local preset home. The repository is
 *   the only source of truth: a preset it no longer carries is removed locally
 *   as well, and `builtinPresets` are always exempt.
 *
 * A configured checkout may also carry `utils.config` at its root. That JSON
 * document uses the same top-level shape plus an optional `skillDiscovery`
 * section; it fills every field the local document still leaves at its shipped
 * default, while local non-default values always win.
 *
 * The former single-repository state file
 * (`$DSH_HOME/storages/dsh-utils-ui.json`) is migrated on first read and left
 * untouched afterwards, so downgrading still works. Deploy Keys stay under
 * `$DSH_HOME/storages`: they are secrets, not configuration.
 *
 * A missing document with no legacy state, or a document that carries neither
 * repositories nor settings (an empty `{}` left by an older install), is
 * converted to the shipped default configuration — one shared Skill repository
 * at the default URL/branch — and written back, so an upgraded profile starts
 * from the same defaults as a fresh install. A document that already configures
 * anything is never rewritten by a read; a malformed document is reported as
 * defaults without touching the file (a hand edit stays repairable).
 *
 * @module dsh-utils/utils-agents/utils-config
 */

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  dshHome,
  errorMessage,
  expandAbsolute,
  type Options,
  type SyncRecord,
} from './util.js'
import {
  REPO_CONFIG_FILE,
  readRepoUtilsConfig,
  type RepoDiscoveryDefaults,
  type RepoUtilsConfig,
} from './repo-config.js'

/** Version of the on-disk document. */
export const UTILS_CONFIG_VERSION = 1

/** Minutes between two automatic Skill repository refreshes. */
export const DEFAULT_SKILL_REPOSITORY_UPDATE_INTERVAL_MINUTES = 60

/** Smallest accepted automatic refresh interval. */
export const MIN_SKILL_REPOSITORY_UPDATE_INTERVAL_MINUTES = 5

/** Largest accepted automatic refresh interval. */
export const MAX_SKILL_REPOSITORY_UPDATE_INTERVAL_MINUTES = 1440

/** Branch used for a migrated repository that never recorded one. */
const FALLBACK_BRANCH = 'main'

/**
 * Shipped default URL of the shared Skill repository. Deliberately empty: the
 * published package must not embed one person's repository address, so a fresh
 * install starts with no repository until the user configures one.
 */
export const DEFAULT_SHARED_REPO_URL = ''

/** Shipped default branch of the shared Skill repository. */
export const DEFAULT_SHARED_REPO_BRANCH = 'main'

/**
 * Document keys that carry settings of their own. A document with none of
 * these and no repository is treated as empty (see {@link isEmptyDocument}).
 */
const SETTING_KEYS = ['autoUpdate', 'autoSyncPresets', 'updateIntervalMinutes'] as const

/** One configured Skill repository checkout. */
export interface SkillRepositoryConfig {
  repoUrl: string
  branch: string
  targetDir: string
  keyPath: string
  recurseSubmodules: boolean
  lastSync: SyncRecord | null
}

/** The whole `utils.json` document. */
export interface UtilsConfig {
  version: number
  skillRepositories: SkillRepositoryConfig[]
  autoUpdate: boolean
  /** Also copy presets carried by `.dsh/preset` into the local preset home. */
  autoSyncPresets: boolean
  updateIntervalMinutes: number
}

/** One read result: the effective document plus the local layer it came from. */
export interface UtilsConfigSnapshot {
  /** Effective configuration: local values with repository defaults filled in. */
  readonly config: UtilsConfig
  /** The local `$DSH_HOME/utils/utils.json` layer, before repository defaults. */
  readonly local: UtilsConfig
  /** Discovery defaults carried by a configured checkout's `utils.config`. */
  readonly repoDiscovery?: RepoDiscoveryDefaults
  /** Diagnostics for unreadable repository configuration files. */
  readonly repoErrors: readonly string[]
  readonly existed: boolean
  readonly path: string
}

/** One merged repository-config layer. */
interface RepoLayer {
  readonly skillRepositories: readonly SkillRepositoryConfig[]
  readonly autoUpdate?: boolean
  readonly autoSyncPresets?: boolean
  readonly updateIntervalMinutes?: number
  readonly discovery: RepoDiscoveryDefaults
  readonly errors: readonly string[]
}

/** `$DSH_HOME/utils`. */
export function utilsConfigDir(): string {
  return join(dshHome(), 'utils')
}

/** `$DSH_HOME/utils/utils.json`. */
export function utilsConfigPath(): string {
  return join(utilsConfigDir(), 'utils.json')
}

/** The legacy single-repository document `global-repo` used to write. */
export function legacyUtilsStatePath(): string {
  return join(dshHome(), 'storages', 'dsh-utils-ui.json')
}

/** The shipped settings with no repository; normalize starts from this baseline. */
export function emptyUtilsConfig(): UtilsConfig {
  return {
    version: UTILS_CONFIG_VERSION,
    skillRepositories: [],
    autoUpdate: true,
    autoSyncPresets: true,
    updateIntervalMinutes: DEFAULT_SKILL_REPOSITORY_UPDATE_INTERVAL_MINUTES,
  }
}

/**
 * The fallback repository the panel shows before anything is saved, and the
 * repository an empty document is bootstrapped with.
 * @param options - row settings supplying the default URL/branch; omitted uses the shipped constants.
 * @returns the default shared repository entry.
 */
export function defaultSkillRepository(options?: Pick<Options, 'defaultRepoUrl' | 'defaultBranch'>): SkillRepositoryConfig {
  return {
    repoUrl: options === undefined ? DEFAULT_SHARED_REPO_URL : options.defaultRepoUrl,
    branch: options === undefined ? DEFAULT_SHARED_REPO_BRANCH : options.defaultBranch,
    targetDir: join(dshHome(), 'skills', 'utils-skill'),
    keyPath: '',
    recurseSubmodules: true,
    lastSync: null,
  }
}

/**
 * The shipped default configuration: the same settings as an empty document
 * plus the default shared Skill repository. This is what a missing or empty
 * `utils.json` turns into, so a fresh install and an upgraded one start equal.
 * @returns a document to persist as-is.
 */
export function defaultUtilsConfig(): UtilsConfig {
  const repo = defaultSkillRepository()
  // No address is shipped, so a fresh install starts with an empty list rather
  // than a half-configured row the user has to repair.
  return { ...emptyUtilsConfig(), skillRepositories: repo.repoUrl === '' ? [] : [repo] }
}

/**
 * Read the consolidated configuration.
 *
 * The local `$DSH_HOME/utils/utils.json` document is the operator layer; an
 * optional `<checkout>/utils.config` carried by a configured Skill repository
 * fills every field the local document still leaves at its shipped default.
 * Local non-default values always win, so a machine-specific edit is never
 * overwritten by a pull.
 *
 * A missing file is migrated from the legacy state document when that document
 * carries a repository, and otherwise becomes the shipped default
 * configuration; an empty document is converted to the default and written
 * back, so an upgraded profile ends up with the same document a fresh install
 * gets. A malformed document yields the defaults without destroying the file,
 * so a hand edit can be repaired.
 * @returns the effective document, the local layer, and its path.
 */
export async function readUtilsConfig(): Promise<UtilsConfigSnapshot> {
  const path = utilsConfigPath()
  const local = await readLocalUtilsConfig()
  const layer = await readRepositoryLayer(local.config)
  const repoDiscovery = layer !== undefined && Object.keys(layer.discovery).length > 0 ? layer.discovery : undefined
  return {
    config: mergeUtilsConfig(local.config, layer),
    local: local.config,
    ...(repoDiscovery !== undefined ? { repoDiscovery } : {}),
    repoErrors: layer?.errors ?? [],
    existed: local.existed,
    path,
  }
}

/** The local document before repository defaults. */
interface LocalUtilsConfig {
  readonly config: UtilsConfig
  readonly existed: boolean
}

/**
 * Read the local document, bootstrapping or migrating it exactly as before.
 * @returns the local configuration and whether the file existed.
 */
async function readLocalUtilsConfig(): Promise<LocalUtilsConfig> {
  const path = utilsConfigPath()
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch (error) {
    if (isAbsent(error)) return migrateLegacyConfig()
    // Unparsable: report defaults but never overwrite what may be a hand edit.
    return { config: emptyUtilsConfig(), existed: true }
  }
  if (!isEmptyDocument(raw)) return { config: normalizeUtilsConfig(raw), existed: true }
  const config = defaultUtilsConfig()
  await persistQuietly(config)
  return { config, existed: true }
}

/**
 * Read every configured checkout's `utils.config` and merge them into one base
 * layer. The first document that names a field wins; later ones only fill
 * fields still missing.
 * @param local - the local document naming the checkouts.
 * @returns the merged layer, or undefined when no checkout carries a document.
 */
async function readRepositoryLayer(local: UtilsConfig): Promise<RepoLayer | undefined> {
  const errors: string[] = []
  let merged: RepoLayer | undefined
  for (const repository of local.skillRepositories) {
    if (repository.repoUrl === '' || !isAbsolute(repository.targetDir)) continue
    let result
    try {
      result = await readRepoUtilsConfig(repository.targetDir)
    } catch (error) {
      errors.push('无法读取 ' + repository.targetDir + '/' + REPO_CONFIG_FILE + '：' + errorMessage(error))
      continue
    }
    if (result.error !== undefined) errors.push(result.error + '（' + repository.targetDir + '）')
    if (result.config !== undefined) merged = mergeRepoLayer(merged, result.config)
  }
  if (merged === undefined) return errors.length > 0 ? { skillRepositories: [], discovery: {}, errors } : undefined
  return { ...merged, errors }
}

/**
 * Fold one parsed document into the layer; already-populated fields stay.
 * @param current - layer accumulated so far.
 * @param config - one parsed document.
 * @returns the merged layer.
 */
function mergeRepoLayer(current: RepoLayer | undefined, config: RepoUtilsConfig): RepoLayer {
  const base: RepoLayer = current ?? { skillRepositories: [], discovery: {}, errors: [] }
  return {
    skillRepositories: base.skillRepositories.length > 0 ? base.skillRepositories : config.skillRepositories,
    ...(base.autoUpdate !== undefined
      ? { autoUpdate: base.autoUpdate }
      : config.autoUpdate !== undefined ? { autoUpdate: config.autoUpdate } : {}),
    ...(base.autoSyncPresets !== undefined
      ? { autoSyncPresets: base.autoSyncPresets }
      : config.autoSyncPresets !== undefined ? { autoSyncPresets: config.autoSyncPresets } : {}),
    ...(base.updateIntervalMinutes !== undefined
      ? { updateIntervalMinutes: base.updateIntervalMinutes }
      : config.updateIntervalMinutes !== undefined ? { updateIntervalMinutes: config.updateIntervalMinutes } : {}),
    discovery: { ...config.discovery, ...base.discovery },
    errors: base.errors,
  }
}

/**
 * Overlay the repository layer under the local values.
 *
 * A local field still equal to its shipped default is treated as unset, so the
 * repository can supply it; any other local value wins. Local repositories
 * always come first, with repository-provided entries appended when they name
 * a new checkout.
 * @param local - the local document.
 * @param layer - merged repository defaults, when any checkout carries them.
 * @returns the effective document.
 */
function mergeUtilsConfig(local: UtilsConfig, layer: RepoLayer | undefined): UtilsConfig {
  if (layer === undefined) return local
  const defaults = emptyUtilsConfig()
  return {
    version: local.version,
    skillRepositories: mergeRepositories(local.skillRepositories, layer.skillRepositories),
    autoUpdate: local.autoUpdate !== defaults.autoUpdate
      ? local.autoUpdate
      : (layer.autoUpdate ?? local.autoUpdate),
    autoSyncPresets: local.autoSyncPresets !== defaults.autoSyncPresets
      ? local.autoSyncPresets
      : (layer.autoSyncPresets ?? local.autoSyncPresets),
    updateIntervalMinutes: local.updateIntervalMinutes !== defaults.updateIntervalMinutes
      ? local.updateIntervalMinutes
      : (layer.updateIntervalMinutes ?? local.updateIntervalMinutes),
  }
}

/**
 * Put local repositories first and append repository-provided ones that are
 * not already named. Local entries keep their settings on an identity clash.
 * @param local - repositories from the local document.
 * @param fromRepo - repositories named by `utils.config`.
 * @returns the merged list.
 */
function mergeRepositories(
  local: readonly SkillRepositoryConfig[],
  fromRepo: readonly SkillRepositoryConfig[],
): SkillRepositoryConfig[] {
  const merged = [...local]
  for (const candidate of fromRepo) {
    if (merged.some((entry) => sameRepositoryIdentity(entry, candidate))) continue
    merged.push(candidate)
  }
  return merged
}

/** Whether two entries point at the same checkout. */
function sameRepositoryIdentity(left: SkillRepositoryConfig, right: SkillRepositoryConfig): boolean {
  return left.repoUrl === right.repoUrl && left.branch === right.branch && left.targetDir === right.targetDir
}

/**
 * Whether a parsed document carries nothing worth keeping: no repository and
 * no setting. The empty `{}` an older install left behind, and a
 * `{"version": 1}` skeleton, both qualify; an explicit setting such as
 * `autoUpdate: false` or `skillRepositories: []` does not.
 * @param raw - parsed JSON value.
 * @returns true when the default configuration should replace it.
 */
function isEmptyDocument(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return true
  const record = raw as Record<string, unknown>
  const repositories = record.skillRepositories
  const hasRepository = Array.isArray(repositories)
    ? repositories.length > 0
    : record.repoUrl !== undefined || record.targetDir !== undefined
  if (hasRepository) return false
  return !SETTING_KEYS.some((key) => record[key] !== undefined)
}

/** Write the document, ignoring a read-only home so a read never fails on it. */
async function persistQuietly(config: UtilsConfig): Promise<void> {
  try {
    await writeUtilsConfig(config)
  } catch {
    // A read-only home must not turn configuration reads into a failure.
  }
}

/** Replace the document atomically with mode 0600. */
export async function writeUtilsConfig(config: UtilsConfig): Promise<void> {
  const file = utilsConfigPath()
  await mkdir(utilsConfigDir(), { recursive: true, mode: 0o700 })
  const document: UtilsConfig = {
    version: UTILS_CONFIG_VERSION,
    skillRepositories: config.skillRepositories,
    autoUpdate: config.autoUpdate,
    autoSyncPresets: config.autoSyncPresets,
    updateIntervalMinutes: normalizeInterval(config.updateIntervalMinutes),
  }
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  try {
    await writeFile(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  await chmod(file, 0o600)
}

/**
 * Normalize a parsed document. A legacy single-repository object (fields at the
 * top level) is accepted so an already-written utils.json keeps working.
 * @param raw - parsed JSON value.
 * @returns a document with every field defaulted.
 */
function normalizeUtilsConfig(raw: unknown): UtilsConfig {
  const config = emptyUtilsConfig()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return config
  const record = raw as Record<string, unknown>
  const list = Array.isArray(record.skillRepositories)
    ? record.skillRepositories
    : record.repoUrl !== undefined || record.targetDir !== undefined
      ? [record]
      : []
  config.skillRepositories = list
    .map((entry) => normalizeSkillRepository(entry))
    .filter((entry): entry is SkillRepositoryConfig => entry !== undefined)
  config.autoUpdate = record.autoUpdate !== false
  config.autoSyncPresets = record.autoSyncPresets !== false
  config.updateIntervalMinutes = normalizeInterval(record.updateIntervalMinutes)
  return config
}

/**
 * Normalize one persisted repository.
 * @param raw - one array entry.
 * @returns the entry, or undefined when it names no repository or checkout.
 */
function normalizeSkillRepository(raw: unknown): SkillRepositoryConfig | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const repoUrl = typeof record.repoUrl === 'string' ? record.repoUrl.trim() : ''
  const targetRaw = typeof record.targetDir === 'string' ? record.targetDir.trim() : ''
  if (repoUrl === '' || targetRaw === '') return undefined
  let targetDir: string
  try {
    targetDir = expandAbsolute(targetRaw)
  } catch {
    return undefined
  }
  const branch = typeof record.branch === 'string' && record.branch.trim() !== '' ? record.branch.trim() : FALLBACK_BRANCH
  return {
    repoUrl,
    branch,
    targetDir,
    keyPath: typeof record.keyPath === 'string' ? record.keyPath.trim() : '',
    recurseSubmodules: record.recurseSubmodules !== false,
    lastSync: normalizeSync(record.lastSync),
  }
}

/**
 * Materialize the document a profile without one starts from.
 *
 * A legacy single-repository document wins when it names a repository;
 * otherwise the shipped default configuration is used, so an upgraded profile
 * ends up with defaults instead of an empty document. The result is always
 * written back (best effort), and the legacy file is never modified.
 * @returns the migrated local layer.
 */
async function migrateLegacyConfig(): Promise<LocalUtilsConfig> {
  const config = defaultUtilsConfig()
  try {
    const raw = JSON.parse(await readFile(legacyUtilsStatePath(), 'utf8')) as unknown
    const repository = normalizeSkillRepository(raw)
    if (repository !== undefined) config.skillRepositories = [repository]
  } catch {
    // No legacy document, or it is unreadable: keep the shipped default.
  }
  await persistQuietly(config)
  return { config, existed: false }
}

/** Clamp one refresh interval to the accepted range. */
function normalizeInterval(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_SKILL_REPOSITORY_UPDATE_INTERVAL_MINUTES
  }
  return Math.min(
    MAX_SKILL_REPOSITORY_UPDATE_INTERVAL_MINUTES,
    Math.max(MIN_SKILL_REPOSITORY_UPDATE_INTERVAL_MINUTES, Math.trunc(raw)),
  )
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

/** Whether an fs error means the path is simply absent. */
function isAbsent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && ((error as { code?: unknown }).code === 'ENOENT' || (error as { code?: unknown }).code === 'ENOTDIR')
}
