/**
 * Embedded (chrome-less) view and full-UI Session deep link for the
 * `dsh-remote` row.
 *
 * `?embed=1` hides the Host's own sidebar so the conversation fills the frame;
 * `?embed=1&session=<id>` also selects that one Session by clicking its row.
 * `?session=<id>` selects the same Session in the normal UI without hiding
 * anything, which is what the notification link uses. Nothing here
 * authenticates or proxies: the document is the Host's own.
 *
 * @module dsh-utils/remote/embed
 */
/**
 * Normalize an untrusted Session id.
 * @param raw - query-string value or a caller-supplied id.
 * @returns the trimmed id when it matches the accepted shape, else undefined.
 */
export declare function normalizeSessionId(raw: string | null | undefined): string | undefined;
/** Hides every Host chrome surface an embedded view must not offer. */
export declare const EMBED_CSS: string;
/**
 * Build the injected bootstrap for the embedded view.
 * @param sessionId - the Session to force-select, or undefined to only hide chrome.
 * @returns the script body without a script wrapper.
 */
export declare function embedBootstrap(sessionId?: string): string;
/**
 * Build the injected bootstrap for a full-UI Session deep link.
 * @param sessionId - the Session to force-select.
 * @returns the script body without a script wrapper.
 */
export declare function sessionBootstrap(sessionId: string): string;
/**
 * Inject the embed style and bootstrap into one HTML document.
 * @param html - the Host index document.
 * @param sessionId - optional Session to force-select.
 * @returns the document with the embed payload before the closing body tag.
 */
export declare function injectEmbed(html: string, sessionId?: string): string;
/**
 * Inject only the Session-selection bootstrap, leaving the full UI intact.
 * @param html - the Host index document.
 * @param sessionId - the Session to force-select.
 * @returns the document with the selection script before the closing body tag.
 */
export declare function injectSession(html: string, sessionId: string): string;
/**
 * A view request: an embed (with optional Session) or a full-UI Session link.
 * `embed` is always present so callers can pick the right injection.
 */
export interface SessionView {
    readonly embed: boolean;
    readonly session?: string;
}
/**
 * Parse the embed / Session-deep-link request out of a query string.
 * @param search - the request URL search string.
 * @returns the request when `embed=1` or a non-empty `session` is present.
 */
export declare function parseSessionView(search: string): SessionView | undefined;
/**
 * Parse the embed request out of a query string (legacy helper).
 * @param search - the request URL search string.
 * @returns the request when embed=1 is present, else undefined.
 */
export declare function parseEmbed(search: string): {
    readonly session?: string;
} | undefined;
