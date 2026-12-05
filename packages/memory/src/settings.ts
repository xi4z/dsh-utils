/**
 * Bounded runtime settings for the basic-memory component.
 *
 * Every field is volatile: a settings save rewrites the live references the
 * plugin already holds, so a changed endpoint, project or tool switch applies
 * on the next tool call without restarting the host. Values are clamped here
 * instead of throwing, because a bad saved value must never break a tool call
 * or the plugin activation.
 *
 * @module @xi4z/dsh-utils-memory/settings
 */

/** Search modes the basic-memory server accepts. */
export const SEARCH_MODES = ['text', 'hybrid', 'semantic', 'title', 'permalink'] as const

/** One accepted `bm_search` mode. */
export type SearchMode = (typeof SEARCH_MODES)[number]

/** Edit commands `memory_update` exposes from `bm_edit`. */
export const EDIT_COMMANDS = [
  'append',
  'prepend',
  'find_replace',
  'replace_section',
  'insert_before_section',
  'insert_after_section',
] as const

/** One accepted `bm_edit` command. */
export type EditCommand = (typeof EDIT_COMMANDS)[number]

/** Per-tool registration switches; a disabled tool is not admitted to a step. */
export interface MemoryToolSwitches {
  /** Register `memory_recall`. */
  recall: boolean
  /** Register `memory_read`. */
  read: boolean
  /** Register `memory_context`. */
  context: boolean
  /** Register `memory_remember`. */
  remember: boolean
  /** Register `memory_update`. */
  update: boolean
  /** Register the destructive `memory_forget` (off by default). */
  forget: boolean
}

/** Effective settings for one tool call or prompt assembly. */
export interface MemorySettings {
  /** Master switch; when off, no tool is admitted and no guidance is emitted. */
  readonly enabled: boolean
  /** Streamable-HTTP MCP endpoint of the basic-memory server. */
  readonly url: string
  /** Extra HTTP headers sent with every MCP request (reverse-proxy auth, etc.). */
  readonly headers: Readonly<Record<string, string>>
  /** Default basic-memory project. */
  readonly project: string
  /** Default note directory for new memory notes ('' = project root). */
  readonly directory: string
  /** Search mode used when `memory_recall` does not pick one. */
  readonly defaultSearchMode: SearchMode
  /** Upper bound on recall hits returned by one call (1-20). */
  readonly maxResults: number
  /** Budget for one MCP tool call, in milliseconds. */
  readonly toolCallTimeoutMs: number
  /** Budget for one MCP connect attempt, in milliseconds. */
  readonly connectTimeoutMs: number
  /** Whether to contribute the memory policy section to the system prompt. */
  readonly injectGuidance: boolean
  /** Custom policy text; empty uses the built-in policy. */
  readonly guidance: string
  /** Which curated tools are registered. */
  readonly tools: MemoryToolSwitches
}

/** Built-in defaults, mirrored by the plugin's Config schema. */
export const DEFAULT_SETTINGS: MemorySettings = Object.freeze({
  enabled: true,
  url: 'http://127.0.0.1:8010/mcp',
  headers: Object.freeze({}),
  project: 'main',
  directory: '',
  defaultSearchMode: 'text',
  maxResults: 5,
  toolCallTimeoutMs: 60_000,
  connectTimeoutMs: 10_000,
  injectGuidance: true,
  guidance: '',
  tools: Object.freeze({
    recall: true,
    read: true,
    context: true,
    remember: true,
    update: true,
    forget: false,
  }),
})

/** Partial, untrusted settings snapshot folded into {@link MemorySettings}. */
export interface MemorySettingsInput {
  enabled?: boolean
  url?: string
  headers?: Record<string, unknown>
  project?: string
  directory?: string
  defaultSearchMode?: string
  maxResults?: number
  toolCallTimeoutMs?: number
  connectTimeoutMs?: number
  injectGuidance?: boolean
  guidance?: string
  tools?: Partial<MemoryToolSwitches>
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function numberIn(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value.trim() : fallback
}

/**
 * Drop leading and trailing slashes from a project-relative path so the same
 * folder is addressed the same way whether the model or the config wrote it.
 * @param value - raw path.
 * @returns the normalized relative path ('' for the project root).
 */
export function normalizeRelativePath(value: string): string {
  return value.trim().replace(/^\/+/, '').replace(/\/+$/, '')
}

/**
 * A usable http(s) endpoint, or the default when the configured value is not
 * one. The check is deliberately cheap: the SDK parses the final URL and a
 * malformed endpoint then fails at connect time with a readable error.
 * @param value - raw configured URL.
 * @returns the trimmed endpoint.
 */
export function normalizeUrl(value: unknown): string {
  const url = typeof value === 'string' ? value.trim() : ''
  return /^https?:\/\//i.test(url) ? url : DEFAULT_SETTINGS.url
}

/**
 * Fold one header map into the wire shape: trimmed names, string values only,
 * empty names/values dropped. Values are never logged or echoed by the client.
 * @param value - raw header map from settings.
 * @returns a frozen plain header object.
 */
export function normalizeHeaders(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return Object.freeze({})
  const headers: Record<string, string> = {}
  for (const [rawName, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const name = rawName.trim()
    if (name === '' || typeof rawValue !== 'string') continue
    const headerValue = rawValue.trim()
    if (headerValue === '') continue
    headers[name] = headerValue
  }
  return Object.freeze(headers)
}

/**
 * One accepted search mode, falling back to the configured default.
 * @param value - raw mode.
 * @param fallback - the configured default.
 * @returns a member of {@link SEARCH_MODES}.
 */
export function normalizeSearchMode(value: unknown, fallback: SearchMode): SearchMode {
  return typeof value === 'string' && (SEARCH_MODES as readonly string[]).includes(value)
    ? value as SearchMode
    : fallback
}

/**
 * Fold a partial snapshot into bounded effective settings.
 * @param input - partial settings, usually read from live Config references.
 * @returns immutable effective settings.
 */
export function normalizeSettings(input: MemorySettingsInput = {}): MemorySettings {
  const configuredTimeout = numberIn(input.toolCallTimeoutMs, DEFAULT_SETTINGS.toolCallTimeoutMs, 1_000, 600_000)
  return Object.freeze({
    enabled: booleanOr(input.enabled, DEFAULT_SETTINGS.enabled),
    url: normalizeUrl(input.url),
    headers: normalizeHeaders(input.headers),
    project: textOr(input.project, DEFAULT_SETTINGS.project) || DEFAULT_SETTINGS.project,
    directory: normalizeRelativePath(textOr(input.directory, DEFAULT_SETTINGS.directory)),
    defaultSearchMode: normalizeSearchMode(input.defaultSearchMode, DEFAULT_SETTINGS.defaultSearchMode),
    maxResults: numberIn(input.maxResults, DEFAULT_SETTINGS.maxResults, 1, 20),
    toolCallTimeoutMs: configuredTimeout,
    connectTimeoutMs: numberIn(input.connectTimeoutMs, DEFAULT_SETTINGS.connectTimeoutMs, 500, 120_000),
    injectGuidance: booleanOr(input.injectGuidance, DEFAULT_SETTINGS.injectGuidance),
    guidance: typeof input.guidance === 'string' ? input.guidance : DEFAULT_SETTINGS.guidance,
    tools: Object.freeze({
      recall: booleanOr(input.tools?.recall, DEFAULT_SETTINGS.tools.recall),
      read: booleanOr(input.tools?.read, DEFAULT_SETTINGS.tools.read),
      context: booleanOr(input.tools?.context, DEFAULT_SETTINGS.tools.context),
      remember: booleanOr(input.tools?.remember, DEFAULT_SETTINGS.tools.remember),
      update: booleanOr(input.tools?.update, DEFAULT_SETTINGS.tools.update),
      forget: booleanOr(input.tools?.forget, DEFAULT_SETTINGS.tools.forget),
    }),
  })
}

/**
 * Resolve the project a tool call should use: the model argument when given,
 * otherwise the configured default.
 * @param value - model-supplied project.
 * @param fallback - configured default project.
 * @returns the project name.
 */
export function projectOf(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}
