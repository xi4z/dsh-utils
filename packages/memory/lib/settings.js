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
export const SEARCH_MODES = ['text', 'hybrid', 'semantic', 'title', 'permalink'];
/** Edit commands `memory_update` exposes from `bm_edit`. */
export const EDIT_COMMANDS = [
    'append',
    'prepend',
    'find_replace',
    'replace_section',
    'insert_before_section',
    'insert_after_section',
];
/** Built-in defaults, mirrored by the plugin's Config schema. */
export const DEFAULT_SETTINGS = Object.freeze({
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
});
function booleanOr(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}
function numberIn(value, fallback, min, max) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return fallback;
    return Math.min(max, Math.max(min, Math.round(value)));
}
function textOr(value, fallback) {
    return typeof value === 'string' ? value.trim() : fallback;
}
/**
 * Drop leading and trailing slashes from a project-relative path so the same
 * folder is addressed the same way whether the model or the config wrote it.
 * @param value - raw path.
 * @returns the normalized relative path ('' for the project root).
 */
export function normalizeRelativePath(value) {
    return value.trim().replace(/^\/+/, '').replace(/\/+$/, '');
}
/**
 * A usable http(s) endpoint, or the default when the configured value is not
 * one. The check is deliberately cheap: the SDK parses the final URL and a
 * malformed endpoint then fails at connect time with a readable error.
 * @param value - raw configured URL.
 * @returns the trimmed endpoint.
 */
export function normalizeUrl(value) {
    const url = typeof value === 'string' ? value.trim() : '';
    return /^https?:\/\//i.test(url) ? url : DEFAULT_SETTINGS.url;
}
/**
 * Fold one header map into the wire shape: trimmed names, string values only,
 * empty names/values dropped. Values are never logged or echoed by the client.
 * @param value - raw header map from settings.
 * @returns a frozen plain header object.
 */
export function normalizeHeaders(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return Object.freeze({});
    const headers = {};
    for (const [rawName, rawValue] of Object.entries(value)) {
        const name = rawName.trim();
        if (name === '' || typeof rawValue !== 'string')
            continue;
        const headerValue = rawValue.trim();
        if (headerValue === '')
            continue;
        headers[name] = headerValue;
    }
    return Object.freeze(headers);
}
/**
 * One accepted search mode, falling back to the configured default.
 * @param value - raw mode.
 * @param fallback - the configured default.
 * @returns a member of {@link SEARCH_MODES}.
 */
export function normalizeSearchMode(value, fallback) {
    return typeof value === 'string' && SEARCH_MODES.includes(value)
        ? value
        : fallback;
}
/**
 * Fold a partial snapshot into bounded effective settings.
 * @param input - partial settings, usually read from live Config references.
 * @returns immutable effective settings.
 */
export function normalizeSettings(input = {}) {
    const configuredTimeout = numberIn(input.toolCallTimeoutMs, DEFAULT_SETTINGS.toolCallTimeoutMs, 1_000, 600_000);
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
    });
}
/**
 * Resolve the project a tool call should use: the model argument when given,
 * otherwise the configured default.
 * @param value - model-supplied project.
 * @param fallback - configured default project.
 * @returns the project name.
 */
export function projectOf(value, fallback) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}
//# sourceMappingURL=settings.js.map