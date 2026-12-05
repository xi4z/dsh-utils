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
export declare const SEARCH_MODES: readonly ["text", "hybrid", "semantic", "title", "permalink"];
/** One accepted `bm_search` mode. */
export type SearchMode = (typeof SEARCH_MODES)[number];
/** Edit commands `memory_update` exposes from `bm_edit`. */
export declare const EDIT_COMMANDS: readonly ["append", "prepend", "find_replace", "replace_section", "insert_before_section", "insert_after_section"];
/** One accepted `bm_edit` command. */
export type EditCommand = (typeof EDIT_COMMANDS)[number];
/** Per-tool registration switches; a disabled tool is not admitted to a step. */
export interface MemoryToolSwitches {
    /** Register `memory_recall`. */
    recall: boolean;
    /** Register `memory_read`. */
    read: boolean;
    /** Register `memory_context`. */
    context: boolean;
    /** Register `memory_remember`. */
    remember: boolean;
    /** Register `memory_update`. */
    update: boolean;
    /** Register the destructive `memory_forget` (off by default). */
    forget: boolean;
}
/** Effective settings for one tool call or prompt assembly. */
export interface MemorySettings {
    /** Master switch; when off, no tool is admitted and no guidance is emitted. */
    readonly enabled: boolean;
    /** Streamable-HTTP MCP endpoint of the basic-memory server. */
    readonly url: string;
    /** Extra HTTP headers sent with every MCP request (reverse-proxy auth, etc.). */
    readonly headers: Readonly<Record<string, string>>;
    /** Default basic-memory project. */
    readonly project: string;
    /** Default note directory for new memory notes ('' = project root). */
    readonly directory: string;
    /** Search mode used when `memory_recall` does not pick one. */
    readonly defaultSearchMode: SearchMode;
    /** Upper bound on recall hits returned by one call (1-20). */
    readonly maxResults: number;
    /** Budget for one MCP tool call, in milliseconds. */
    readonly toolCallTimeoutMs: number;
    /** Budget for one MCP connect attempt, in milliseconds. */
    readonly connectTimeoutMs: number;
    /** Whether to contribute the memory policy section to the system prompt. */
    readonly injectGuidance: boolean;
    /** Custom policy text; empty uses the built-in policy. */
    readonly guidance: string;
    /** Which curated tools are registered. */
    readonly tools: MemoryToolSwitches;
}
/** Built-in defaults, mirrored by the plugin's Config schema. */
export declare const DEFAULT_SETTINGS: MemorySettings;
/** Partial, untrusted settings snapshot folded into {@link MemorySettings}. */
export interface MemorySettingsInput {
    enabled?: boolean;
    url?: string;
    headers?: Record<string, unknown>;
    project?: string;
    directory?: string;
    defaultSearchMode?: string;
    maxResults?: number;
    toolCallTimeoutMs?: number;
    connectTimeoutMs?: number;
    injectGuidance?: boolean;
    guidance?: string;
    tools?: Partial<MemoryToolSwitches>;
}
/**
 * Drop leading and trailing slashes from a project-relative path so the same
 * folder is addressed the same way whether the model or the config wrote it.
 * @param value - raw path.
 * @returns the normalized relative path ('' for the project root).
 */
export declare function normalizeRelativePath(value: string): string;
/**
 * A usable http(s) endpoint, or the default when the configured value is not
 * one. The check is deliberately cheap: the SDK parses the final URL and a
 * malformed endpoint then fails at connect time with a readable error.
 * @param value - raw configured URL.
 * @returns the trimmed endpoint.
 */
export declare function normalizeUrl(value: unknown): string;
/**
 * Fold one header map into the wire shape: trimmed names, string values only,
 * empty names/values dropped. Values are never logged or echoed by the client.
 * @param value - raw header map from settings.
 * @returns a frozen plain header object.
 */
export declare function normalizeHeaders(value: unknown): Readonly<Record<string, string>>;
/**
 * One accepted search mode, falling back to the configured default.
 * @param value - raw mode.
 * @param fallback - the configured default.
 * @returns a member of {@link SEARCH_MODES}.
 */
export declare function normalizeSearchMode(value: unknown, fallback: SearchMode): SearchMode;
/**
 * Fold a partial snapshot into bounded effective settings.
 * @param input - partial settings, usually read from live Config references.
 * @returns immutable effective settings.
 */
export declare function normalizeSettings(input?: MemorySettingsInput): MemorySettings;
/**
 * Resolve the project a tool call should use: the model argument when given,
 * otherwise the configured default.
 * @param value - model-supplied project.
 * @param fallback - configured default project.
 * @returns the project name.
 */
export declare function projectOf(value: unknown, fallback: string): string;
