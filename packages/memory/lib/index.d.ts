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
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
export { BmClient, connectionKey, describeError } from './client.js';
export type { BmCallOptions, BmClientOptions, MemoryLogger } from './client.js';
export { DEFAULT_GUIDANCE, guidanceText } from './prompt.js';
export { DEFAULT_SETTINGS, EDIT_COMMANDS, SEARCH_MODES, normalizeHeaders, normalizeRelativePath, normalizeSearchMode, normalizeSettings, normalizeUrl, projectOf, } from './settings.js';
export type { EditCommand, MemorySettings, MemorySettingsInput, MemoryToolSwitches, SearchMode, } from './settings.js';
export { applyMemoryTools, buildContextArgs, buildForgetArgs, buildReadArgs, buildRememberArgs, buildSearchArgs, buildUpdateArgs, formatContext, formatForget, formatRead, formatRecall, formatWrite, resultJson, resultText, } from './tools.js';
export type { ContextInput, ForgetInput, MemoryToolValue, ReadInput, RecallInput, RememberInput, UpdateInput, } from './tools.js';
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "dsh-memory";
/** Services the component needs: the tool registry and the prompt registry. */
export declare const inject: string[];
/** Resolved settings shape of the plugin's Config schema. */
export interface MemoryConfig {
    enabled: boolean;
    url: string;
    headers: Record<string, string>;
    project: string;
    directory: string;
    defaultSearchMode: string;
    maxResults: number;
    toolCallTimeoutMs: number;
    connectTimeoutMs: number;
    injectGuidance: boolean;
    guidance: string;
    enableRecall: boolean;
    enableRead: boolean;
    enableContext: boolean;
    enableRemember: boolean;
    enableUpdate: boolean;
    enableForget: boolean;
}
/** Settings schema; every key is volatile so a save applies without a restart. */
export declare const Config: z<MemoryConfig>;
/** Volatile Config fields arrive as live references; .get() snapshots them. */
interface VolatileRef<T> {
    get(): T;
}
/** The runtime shape apply() receives (every field volatile). */
export interface MemoryRuntimeConfig {
    enabled: VolatileRef<boolean>;
    url: VolatileRef<string>;
    headers: VolatileRef<Record<string, string>>;
    project: VolatileRef<string>;
    directory: VolatileRef<string>;
    defaultSearchMode: VolatileRef<string>;
    maxResults: VolatileRef<number>;
    toolCallTimeoutMs: VolatileRef<number>;
    connectTimeoutMs: VolatileRef<number>;
    injectGuidance: VolatileRef<boolean>;
    guidance: VolatileRef<string>;
    enableRecall: VolatileRef<boolean>;
    enableRead: VolatileRef<boolean>;
    enableContext: VolatileRef<boolean>;
    enableRemember: VolatileRef<boolean>;
    enableUpdate: VolatileRef<boolean>;
    enableForget: VolatileRef<boolean>;
}
/**
 * Install the memory link, the curated tools and the policy section.
 * @param ctx - plugin context owning the tool and prompt registries.
 * @param config - live Config references owned by this component.
 */
export declare function apply(ctx: Context, config: MemoryRuntimeConfig): void;
