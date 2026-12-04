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

/** Marker id so a reload never stacks two copies. */
const STYLE_ID = 'dsh-utils-embed'

/**
 * Session ids accepted from a URL. DSH ids are UUIDs (sometimes prefixed with
 * `session-`); anything else is ignored instead of being interpolated into the
 * injected script, where a quote or `</script>` would escape the string.
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u

/**
 * Normalize an untrusted Session id.
 * @param raw - query-string value or a caller-supplied id.
 * @returns the trimmed id when it matches the accepted shape, else undefined.
 */
export function normalizeSessionId(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  return SESSION_ID_PATTERN.test(value) ? value : undefined
}

/**
 * Render one string as a JS literal that is also safe inside an inline
 * `<script>`: `JSON.stringify` escapes quotes and backslashes but leaves
 * `</script>` intact, which the HTML parser would read as the end of the
 * element.
 * @param value - the string to embed.
 * @returns the escaped `"..."` literal.
 */
function scriptString(value: string): string {
  return JSON.stringify(value)
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/&/gu, '\\u0026')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029')
}

/** Hides every Host chrome surface an embedded view must not offer. */
export const EMBED_CSS = [
  '[class*="_frame"]{grid-template-columns:0px minmax(0px,1fr) 0px !important}',
  '[class*="_frame"]>div:first-child{display:none !important}',
  '[data-sidebar-toggle],[data-sidebar-list-area],[data-sidebar-workspace-header],',
  'nav[aria-label="Global panels"],[aria-label="New session"],[aria-label="Choose workspace"],',
  '[aria-label="Search sessions"],[aria-label="Add workspace"],[aria-label="More"],',
  '[aria-label="Account menu"]{display:none !important}',
].join('')

/**
 * Build the selection bootstrap shared by the embed and the full-UI deep link.
 * @param sessionId - the Session to force-select, or undefined for embed-only.
 * @param embed - hide the Host chrome once the row is selected.
 * @returns the script body without a script wrapper.
 */
function selectionBootstrap(sessionId: string | undefined, embed: boolean): string {
  const want = scriptString(sessionId ?? '')
  const lines = ['(function(){']
  if (embed) {
    lines.push(
      'var STYLE_ID=' + JSON.stringify(STYLE_ID) + ';',
      'var CSS=' + JSON.stringify(EMBED_CSS) + ';',
      'var hidden=false;',
      'function hide(){if(hidden)return;hidden=true;var old=document.getElementById(STYLE_ID);if(old)return;var s=document.createElement("style");s.id=STYLE_ID;s.textContent=CSS;(document.head||document.documentElement).appendChild(s)}',
    )
  }
  lines.push(
    'var want=' + want + ';',
    ...(embed ? ['if(!want){hide();return}'] : []),
    'var candidates=["session:"+want,"session:session-"+want];',
    'function row(){for(var i=0;i<candidates.length;i++){var el=document.querySelector("[data-row-key="+JSON.stringify(candidates[i])+"]");if(el)return el}return null}', // finds workspace row after expand/more
    'function expand(){var els=document.querySelectorAll(\'[data-sidebar-list-area] [aria-expanded="false"],[class*=groupSection] [aria-expanded="false"],[data-row-key^="workspace:"] [aria-expanded="false"],[aria-expanded="false"][data-row-key^="workspace:"]\');for(var i=0;i<els.length;i++){try{els[i].click()}catch(e){}}}', // expands collapsed workspaces
    'function more(){var all=document.querySelectorAll("button,[role=button],a");for(var i=0;i<all.length;i++){var t=all[i].textContent||"";if(/Show\\s+\\d+\\s+more\\s+sessions/i.test(t)){try{all[i].click()}catch(e){}return}}}', // reveals hidden sessions
    'var tick=0,clicks=0;',
    'var timer=setInterval(function(){',
    "  var hit=row();",
    "  var tree=document.querySelector('[data-row-key^=\"workspace:\"]');",
    '  if(!hit){',
    '    if(!tree){return}', // wait for the workspace tree before counting
    '    tick+=1;if(tick%2===0){expand();more()}if(tick>150){clearInterval(timer)}return',
    '  }',
    '  if(hit.getAttribute("aria-selected")==="true"){clearInterval(timer);' + (embed ? 'hide();' : '') + 'return}',
    '  var target=hit.querySelector("[class*=title]")||hit;try{target.click()}catch(e){}',
    '  clicks+=1;',
    '  if(clicks>8){clearInterval(timer)}',
    '},700)',
    '})()',
  )
  return lines.join('')
}

/**
 * Build the injected bootstrap for the embedded view.
 * @param sessionId - the Session to force-select, or undefined to only hide chrome.
 * @returns the script body without a script wrapper.
 */
export function embedBootstrap(sessionId?: string): string {
  return selectionBootstrap(normalizeSessionId(sessionId), true)
}

/**
 * Build the injected bootstrap for a full-UI Session deep link.
 * @param sessionId - the Session to force-select.
 * @returns the script body without a script wrapper.
 */
export function sessionBootstrap(sessionId: string): string {
  const wanted = normalizeSessionId(sessionId)
  return wanted === undefined ? '' : selectionBootstrap(wanted, false)
}

/** Insert a payload immediately before the closing body tag. */
function injectPayload(html: string, payload: string): string {
  const at = html.toLowerCase().lastIndexOf('</body>')
  if (at >= 0) return html.slice(0, at) + payload + html.slice(at)
  return html + payload
}

/**
 * Inject the embed style and bootstrap into one HTML document.
 * @param html - the Host index document.
 * @param sessionId - optional Session to force-select.
 * @returns the document with the embed payload before the closing body tag.
 */
export function injectEmbed(html: string, sessionId?: string): string {
  const payload = '<style id="' + STYLE_ID + '">' + EMBED_CSS + '</style><script>' + embedBootstrap(sessionId) + '</script>'
  return injectPayload(html, payload)
}

/**
 * Inject only the Session-selection bootstrap, leaving the full UI intact.
 * @param html - the Host index document.
 * @param sessionId - the Session to force-select.
 * @returns the document with the selection script before the closing body tag.
 */
export function injectSession(html: string, sessionId: string): string {
  const bootstrap = sessionBootstrap(sessionId)
  return bootstrap === '' ? html : injectPayload(html, '<script>' + bootstrap + '</script>')
}

/**
 * A view request: an embed (with optional Session) or a full-UI Session link.
 * `embed` is always present so callers can pick the right injection.
 */
export interface SessionView {
  readonly embed: boolean
  readonly session?: string
}

/**
 * Parse the embed / Session-deep-link request out of a query string.
 * @param search - the request URL search string.
 * @returns the request when `embed=1` or a non-empty `session` is present.
 */
export function parseSessionView(search: string): SessionView | undefined {
  const params = new URLSearchParams(search)
  const embed = params.get('embed') === '1'
  // An invalid id is ignored (embed still works) instead of reaching the
  // injected script; a bare invalid `session` query is not a view request.
  const selected = normalizeSessionId(params.get('session'))
  if (!embed && selected === undefined) return undefined
  return selected === undefined ? { embed } : { embed, session: selected }
}

/**
 * Parse the embed request out of a query string (legacy helper).
 * @param search - the request URL search string.
 * @returns the request when embed=1 is present, else undefined.
 */
export function parseEmbed(search: string): { readonly session?: string } | undefined {
  const view = parseSessionView(search)
  if (view === undefined || !view.embed) return undefined
  return view.session === undefined ? {} : { session: view.session }
}
