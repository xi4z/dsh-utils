/**
 * Curated `memory_*` tools over the basic-memory MCP server.
 *
 * The upstream server exposes twelve `bm_*` tools. This component publishes a
 * smaller surface whose descriptions carry the recall/save policy, and whose
 * defaults make the common cases safe: `output_format=json`, the configured
 * project, a bounded result count, a read budget, and checksums on writes.
 *
 * Argument builders and formatters are exported as pure functions so the
 * package tests can pin them without a live server.
 *
 * @module @xi4z/dsh-utils-memory/tools
 */
import type { Context } from '@deepseek-ai/cordis';
import type { CallToolResult } from '@modelcontextprotocol/client';
import type { BmClient } from './client.js';
import type { EditCommand, MemorySettings, SearchMode } from './settings.js';
/** Model-facing shape every memory tool returns. */
export interface MemoryToolValue {
    /** Complete model-facing text; the canonical value carries no hidden state. */
    text: string;
}
/** Join every text block of one MCP result. */
export declare function resultText(result: CallToolResult): string;
/**
 * Turn one MCP result into the JSON value its `output_format=json` mode returns.
 * A tool-level error becomes a thrown Error with the server's own message, so
 * the model reads the failure instead of a fabricated empty success.
 * @param result - raw MCP result.
 * @param tool - upstream tool name used in fallback diagnostics.
 * @returns parsed JSON object.
 */
export declare function resultJson(result: CallToolResult, tool: string): Record<string, unknown>;
/**
 * Format one `bm_search` response for the model.
 * @param value - parsed JSON result.
 * @param meta - query facts echoed in the header.
 * @returns the model-facing text.
 */
export declare function formatRecall(value: Record<string, unknown>, meta: {
    query: string;
    project: string;
    mode: SearchMode;
}): string;
/**
 * Format one `bm_read` response: body plus the checksum an edit needs.
 * @param value - parsed JSON result.
 * @returns the model-facing text.
 */
export declare function formatRead(value: Record<string, unknown>): string;
/**
 * Format one `bm_context` response: the seed note, its observations, and the
 * related notes the graph reached.
 * @param value - parsed JSON result.
 * @returns the model-facing text.
 */
export declare function formatContext(value: Record<string, unknown>): string;
/**
 * Format one `bm_write` or `bm_edit` response.
 * @param value - parsed JSON result.
 * @param action - what the caller asked for.
 * @returns the model-facing text.
 */
export declare function formatWrite(value: Record<string, unknown>, action: 'create' | 'append' | 'replace' | 'update'): string;
/**
 * Format one `bm_delete` response.
 * @param value - parsed JSON result.
 * @returns the model-facing text.
 */
export declare function formatForget(value: Record<string, unknown>): string;
/** Model arguments of `memory_recall`. */
export interface RecallInput {
    query: string;
    project?: string;
    path?: string;
    mode?: SearchMode;
    limit?: number;
    since?: string;
}
/**
 * Build the upstream `bm_search` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export declare function buildSearchArgs(input: RecallInput, settings: MemorySettings): Record<string, unknown>;
/** Model arguments of `memory_read`. */
export interface ReadInput {
    identifier: string;
    project?: string;
    section?: string;
    startLine?: number;
    endLine?: number;
    maxTokens?: number;
}
/**
 * Build the upstream `bm_read` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export declare function buildReadArgs(input: ReadInput, settings: MemorySettings): Record<string, unknown>;
/** Model arguments of `memory_context`. */
export interface ContextInput {
    identifier: string;
    project?: string;
    depth?: number;
    maxRelated?: number;
}
/**
 * Build the upstream `bm_context` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export declare function buildContextArgs(input: ContextInput, settings: MemorySettings): Record<string, unknown>;
/** Model arguments of `memory_remember`. */
export interface RememberInput {
    content: string;
    mode?: 'create' | 'append' | 'replace';
    identifier?: string;
    title?: string;
    directory?: string;
    tags?: string[];
    noteType?: string;
    expectedChecksum?: string;
    project?: string;
}
/**
 * Build the upstream arguments for one remember call, choosing `bm_write` or
 * `bm_edit` from the requested mode.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns the upstream tool name and arguments.
 */
export declare function buildRememberArgs(input: RememberInput, settings: MemorySettings): {
    tool: 'bm_write' | 'bm_edit';
    args: Record<string, unknown>;
};
/** Model arguments of `memory_update`. */
export interface UpdateInput {
    identifier: string;
    command: EditCommand;
    content: string;
    section?: string;
    findText?: string;
    expectedReplacements?: number;
    expectedChecksum?: string;
    project?: string;
}
/**
 * Build the upstream `bm_edit` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export declare function buildUpdateArgs(input: UpdateInput, settings: MemorySettings): Record<string, unknown>;
/** Model arguments of `memory_forget`. */
export interface ForgetInput {
    identifier: string;
    expectedChecksum?: string;
    project?: string;
}
/**
 * Build the upstream `bm_delete` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export declare function buildForgetArgs(input: ForgetInput, settings: MemorySettings): Record<string, unknown>;
/**
 * Register the curated memory tools.
 *
 * Every tool is registered once with a live `when` gate, so changing a switch
 * takes effect on the next step without reloading the plugin. The MCP
 * connection stays lazy: nothing connects until a memory tool actually runs.
 *
 * @param ctx - plugin context owning the tool registry.
 * @param client - lazy basic-memory MCP client.
 * @param settingsNow - live effective settings.
 */
export declare function applyMemoryTools(ctx: Context, client: BmClient, settingsNow: () => MemorySettings): void;
