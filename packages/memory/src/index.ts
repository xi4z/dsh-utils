/**
 * dsh-utils memory component: basic-memory integration.
 *
 * Two jobs, one plugin:
 *
 * 1. **MCP link.** The component is a Streamable-HTTP MCP client for a local
 *    basic-memory server (the Docker deployment listens on
 *    `http://127.0.0.1:8010/mcp`). The connection is lazy and self-healing:
 *    nothing connects until a memory tool runs, a transport failure drops the
 *    generation, and a changed endpoint reconnects on the next call.
 * 2. **Curated tools with a policy.** Instead of forwarding all twelve
 *    `bm_*` tools, it exposes `memory_recall`, `memory_read`,
 *    `memory_context`, `memory_remember`, `memory_update` and (off by
 *    default) `memory_forget`, plus one system-prompt section that teaches
 *    when recalling or saving is worth doing. The plugin never reads or writes
 *    memory on its own: the agent decides and calls a tool.
 *
 * Everything is volatile: saving settings rewrites the live references, so a
 * changed endpoint, project, folder, mode or tool switch applies on the next
 * call or step without a host restart. The mount row id is `dsh-memory`, which
 * is also the settings namespace the browser page addresses.
 *
 * @module @xi4z/dsh-utils-memory
 */

import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { BmClient } from './client.js'
import { guidanceText } from './prompt.js'
import { SEARCH_MODES } from './settings.js'
import type { MemorySettings } from './settings.js'
import { normalizeSettings } from './settings.js'
import { applyMemoryTools } from './tools.js'

export { BmClient, connectionKey, describeError } from './client.js'
export type { BmCallOptions, BmClientOptions, MemoryLogger } from './client.js'
export { DEFAULT_GUIDANCE, guidanceText } from './prompt.js'
export {
  DEFAULT_SETTINGS,
  EDIT_COMMANDS,
  SEARCH_MODES,
  normalizeHeaders,
  normalizeRelativePath,
  normalizeSearchMode,
  normalizeSettings,
  normalizeUrl,
  projectOf,
} from './settings.js'
export type {
  EditCommand,
  MemorySettings,
  MemorySettingsInput,
  MemoryToolSwitches,
  SearchMode,
} from './settings.js'
export {
  applyMemoryTools,
  buildContextArgs,
  buildForgetArgs,
  buildReadArgs,
  buildRememberArgs,
  buildSearchArgs,
  buildUpdateArgs,
  formatContext,
  formatForget,
  formatRead,
  formatRecall,
  formatWrite,
  resultJson,
  resultText,
} from './tools.js'
export type {
  ContextInput,
  ForgetInput,
  MemoryToolValue,
  ReadInput,
  RecallInput,
  RememberInput,
  UpdateInput,
} from './tools.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-memory'

/** Component version reported during the MCP handshake; read from this package. */
const CLIENT_VERSION = ((): string => {
  try {
    const manifest = createRequire(import.meta.url)('../package.json') as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

/** Services the component needs: the tool registry and the prompt registry. */
export const inject = ['tools', 'systemPrompt']

/** Resolved settings shape of the plugin's Config schema. */
export interface MemoryConfig {
  enabled: boolean
  url: string
  headers: Record<string, string>
  project: string
  directory: string
  defaultSearchMode: string
  maxResults: number
  toolCallTimeoutMs: number
  connectTimeoutMs: number
  injectGuidance: boolean
  guidance: string
  enableRecall: boolean
  enableRead: boolean
  enableContext: boolean
  enableRemember: boolean
  enableUpdate: boolean
  enableForget: boolean
}

/** Settings schema; every key is volatile so a save applies without a restart. */
export const Config = z.object({
  /** Master switch; off hides every memory tool and the guidance section. */
  enabled: z.boolean().default(true).volatile(),
  /** Streamable-HTTP MCP endpoint of the basic-memory server. */
  url: z.string().default('http://127.0.0.1:8010/mcp').volatile(),
  /** Extra headers sent with every MCP request (reverse-proxy auth, etc.). */
  headers: z.dict(String).default({}).volatile(),
  /** Default basic-memory project for tools that omit one. */
  project: z.string().default('main').volatile(),
  /** Default note folder for memory_remember ('' = project root). */
  directory: z.string().default('').volatile(),
  /** Search mode memory_recall uses when the model does not pick one. */
  defaultSearchMode: z.union([...SEARCH_MODES]).default('text').volatile(),
  /** Upper bound on recall hits (1-20). */
  maxResults: z.number().step(1).min(1).max(20).default(5).volatile(),
  /** Budget for one MCP tool call, in milliseconds. */
  toolCallTimeoutMs: z.number().step(1).min(1_000).max(600_000).default(60_000).volatile(),
  /** Budget for one MCP connect attempt, in milliseconds. */
  connectTimeoutMs: z.number().step(1).min(500).max(120_000).default(10_000).volatile(),
  /** Contribute the memory policy section to the system prompt. */
  injectGuidance: z.boolean().default(true).volatile(),
  /** Custom policy text; empty uses the built-in policy. */
  guidance: z.string().default('').volatile(),
  /** Register memory_recall. */
  enableRecall: z.boolean().default(true).volatile(),
  /** Register memory_read. */
  enableRead: z.boolean().default(true).volatile(),
  /** Register memory_context. */
  enableContext: z.boolean().default(true).volatile(),
  /** Register memory_remember. */
  enableRemember: z.boolean().default(true).volatile(),
  /** Register memory_update. */
  enableUpdate: z.boolean().default(true).volatile(),
  /** Register the destructive memory_forget (off by default). */
  enableForget: z.boolean().default(false).volatile(),
}) as unknown as z<MemoryConfig>

/** Volatile Config fields arrive as live references; .get() snapshots them. */
interface VolatileRef<T> {
  get(): T
}

/** The runtime shape apply() receives (every field volatile). */
export interface MemoryRuntimeConfig {
  enabled: VolatileRef<boolean>
  url: VolatileRef<string>
  headers: VolatileRef<Record<string, string>>
  project: VolatileRef<string>
  directory: VolatileRef<string>
  defaultSearchMode: VolatileRef<string>
  maxResults: VolatileRef<number>
  toolCallTimeoutMs: VolatileRef<number>
  connectTimeoutMs: VolatileRef<number>
  injectGuidance: VolatileRef<boolean>
  guidance: VolatileRef<string>
  enableRecall: VolatileRef<boolean>
  enableRead: VolatileRef<boolean>
  enableContext: VolatileRef<boolean>
  enableRemember: VolatileRef<boolean>
  enableUpdate: VolatileRef<boolean>
  enableForget: VolatileRef<boolean>
}

/**
 * Install the memory link, the curated tools and the policy section.
 * @param ctx - plugin context owning the tool and prompt registries.
 * @param config - live Config references owned by this component.
 */
export function apply(ctx: Context, config: MemoryRuntimeConfig): void {
  const settingsNow = (): MemorySettings => normalizeSettings({
    enabled: config.enabled.get(),
    url: config.url.get(),
    headers: config.headers.get(),
    project: config.project.get(),
    directory: config.directory.get(),
    defaultSearchMode: config.defaultSearchMode.get(),
    maxResults: config.maxResults.get(),
    toolCallTimeoutMs: config.toolCallTimeoutMs.get(),
    connectTimeoutMs: config.connectTimeoutMs.get(),
    injectGuidance: config.injectGuidance.get(),
    guidance: config.guidance.get(),
    tools: {
      recall: config.enableRecall.get(),
      read: config.enableRead.get(),
      context: config.enableContext.get(),
      remember: config.enableRemember.get(),
      update: config.enableUpdate.get(),
      forget: config.enableForget.get(),
    },
  })

  const client = new BmClient({
    url: () => settingsNow().url,
    headers: () => settingsNow().headers,
    clientName: 'dsh-memory',
    clientVersion: CLIENT_VERSION,
    connectTimeoutMs: () => settingsNow().connectTimeoutMs,
    logger: ctx.logger,
  })

  const initial = settingsNow()
  ctx.logger.info(
    'dsh-memory: ' + (initial.enabled ? 'enabled' : 'disabled')
    + ' url=' + initial.url
    + ' project=' + initial.project
    + ' tools=' + (Object.entries(initial.tools).filter(([, on]) => on).map(([name]) => name).join(',') || 'none'),
  )

  applyMemoryTools(ctx, client, settingsNow)

  ctx.systemPrompt.section({
    name: 'tool:memory',
    order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS'),
    text: ({ scope, toolSet }) => {
      const settings = settingsNow()
      if (!settings.enabled || !settings.injectGuidance) return ''
      // Only describe memory when the recall tool is actually visible to this step.
      if (ctx.tools.get('memory_recall', scope, toolSet) === undefined) return ''
      return guidanceText(settings)
    },
  })

  ctx.effect(() => () => client.close(), 'dsh-memory: close the MCP connection')
}
