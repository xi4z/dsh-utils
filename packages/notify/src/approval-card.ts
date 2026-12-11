/**
 * QQ approval cards for `dsh-notify`.
 *
 * A pending approval is mirrored to QQ as a markdown card with two inline
 * keyboard buttons; a click answers the host's approval waterfall. This module
 * owns the APPROVAL semantics: which request is mirrored, how the card reads,
 * the race against the Web GUI, and what gets settled back into the waterfall.
 * It holds no bot credential.
 *
 * The relay (gotify-qq-relay with its approval listener) owns the QQ edge:
 * sending the card, receiving INTERACTION_CREATE, acking inside 3s, storing the
 * click, and sending the passive receipt. It never decides an approval.
 *
 * There is deliberately no TTL here. The only deadline is the unattended
 * gate's own window (approval-policy windowSeconds), which this module reads
 * through the approvalPolicyInfo service and echoes on the card: "N seconds
 * left, then auto-reject". When that window expires the gate withdraws the
 * request (its prompt abort), so this module closes the card silently and later
 * clicks do nothing. The reverse direction uses the same service: a click calls
 * `withdraw`, which ends the prompts still open on the other surfaces (the Web
 * GUI card and its "awaiting approval" badge).
 *
 * The card is sent only after a short debounce: an auto-review decision inside
 * that window means no human is needed, so no card is sent at all.
 *
 * @module dsh-utils/notify/approval-card
 */
import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import { needsTranslation, translateToChinese, type LlmRuntime, type ModelRoute } from './translate.js'

/**
 * What an approval settles to. Mirrors the host's `ApprovalOutcome` instead of
 * importing it: this package stays free of the host approval package, and the
 * literals are the contract either way.
 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** The approval-card slice of a row config, already unwrapped from volatile refs. */
export interface ApprovalRawConfig {
  readonly approvalCard?: boolean
  readonly relayUrl?: string
  readonly sharedKey?: string
  readonly deviceLabel?: string
  readonly sendDelayMs?: number
  readonly cardPollWaitSeconds?: number
  readonly cardTimeoutMs?: number
  readonly approvalIncludeSubagents?: boolean
  readonly dryRun?: boolean
  readonly allowReceipt?: string
  readonly denyReceipt?: string
  readonly translateEnglish?: boolean
  readonly translateTimeoutMs?: number
  readonly translateProvider?: string
  readonly translateModel?: string
}

/** Normalized approval-card options with every default applied. */
export interface ApprovalOptions {
  approvalCard: boolean
  relayUrl: string
  sharedKey: string
  deviceLabel: string
  sendDelayMs: number
  cardPollWaitSeconds: number
  cardTimeoutMs: number
  approvalIncludeSubagents: boolean
  dryRun: boolean
  allowReceipt: string
  denyReceipt: string
  translateEnglish: boolean
  translateTimeoutMs: number
  translateProvider: string
  translateModel: string
}

/** Structural logger slice (matches the host logger without importing it). */
export interface Logger {
  info(format: unknown, ...param: unknown[]): void
  warn(format: unknown, ...param: unknown[]): void
  debug?(format: unknown, ...param: unknown[]): void
}

/** The read-only view approval-policy publishes on the cordis context. */
export interface ApprovalPolicyInfo {
  describe(agent: unknown, sessionId: string): {
    gated: boolean
    windowMs: number
    defaultOutcome: 'rejected' | 'unavailable'
  }
  /**
   * Settle the pending prompt of one gate-held request because this channel
   * already decided it: the still-open prompts on the other surfaces go away,
   * and the gate reports `outcome` instead of waiting out its window.
   */
  withdraw?(request: unknown, outcome: ApprovalOutcome): boolean
}

/** Structural session/agent/request slices, mirroring dsh types without importing them. */
interface SessionEventLike {
  readonly type?: string
  readonly data?: { readonly callId?: unknown; readonly arguments?: unknown }
}
interface SessionLike {
  readonly header?: { readonly cwd?: string; readonly origin?: string }
  /** Deprecated event array: older Host lines only. */
  readonly events?: readonly SessionEventLike[]
  /** Current Host API: an immutable snapshot of the committed log. */
  readonly snapshotEvents?: () => readonly SessionEventLike[]
}
interface AgentLike {
  readonly id?: unknown
  readonly session?: SessionLike
}
export interface ApprovalRequestLike {
  readonly agent: AgentLike
  readonly toolName: string
  readonly callId?: unknown
  readonly reason?: string
  readonly signal?: AbortSignal
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback: number, minimum = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum ? value : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** Expand name / name-with-fallback environment references in a setting. */
export function expandEnv(value: unknown): string {
  const pattern = new RegExp('\\$\\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?}', 'g')
  return String(value ?? '').replace(pattern, (_whole, key: string, fallback?: string) => {
    const found = process.env[key]
    return typeof found === 'string' && found.trim() !== '' ? found.trim() : (fallback ?? '')
  })
}

function safeHostname(): string {
  try {
    return hostname() || 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Resolve the approval-card fields into one concrete option set. */
export function resolveApprovalOptions(config: ApprovalRawConfig | undefined): ApprovalOptions {
  const relayUrl = expandEnv(config?.relayUrl).replace(/\/+$/, '')
  return {
    approvalCard: bool(config?.approvalCard, false),
    relayUrl: relayUrl === '' || /\/approval$/.test(relayUrl) ? relayUrl : relayUrl + '/approval',
    // Deliberately not expandEnv: the shared key is an explicit write-only secret.
    sharedKey: text(config?.sharedKey, ''),
    deviceLabel: text(config?.deviceLabel, '') || safeHostname(),
    sendDelayMs: num(config?.sendDelayMs, 1200),
    cardPollWaitSeconds: Math.min(30, Math.max(1, num(config?.cardPollWaitSeconds, 25, 1))),
    cardTimeoutMs: num(config?.cardTimeoutMs, 10000, 500),
    approvalIncludeSubagents: bool(config?.approvalIncludeSubagents, true),
    dryRun: bool(config?.dryRun, false),
    allowReceipt: text(config?.allowReceipt, ''),
    denyReceipt: text(config?.denyReceipt, ''),
    translateEnglish: bool(config?.translateEnglish, false),
    translateTimeoutMs: Math.max(200, num(config?.translateTimeoutMs, 4000, 200)),
    translateProvider: text(config?.translateProvider, ''),
    translateModel: text(config?.translateModel, ''),
  }
}

/** Human-readable remaining time for the countdown line. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 90) return seconds + ' 秒'
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return minutes + ' 分钟'
  return Math.round(minutes / 60) + ' 小时'
}

/** One deadline line: countdown plus the wall-clock deadline. */
export function deadlineLine(input: {
  remainingMs: number
  defaultOutcome: 'rejected' | 'unavailable'
  now?: number
}): string {
  const at = new Date((input.now ?? Date.now()) + input.remainingMs)
  const clock = [at.getHours(), at.getMinutes(), at.getSeconds()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
  const penalty = input.defaultOutcome === 'unavailable'
    ? '将自动判定为不可用（fail-closed）'
    : '将自动拒绝'
  return '⏳ **' + formatDuration(input.remainingMs) + '内未处理' + penalty + '**（约 ' + clock + '）\n'
    + '自动拒绝后，再点按钮不会生效'
}

/** Inputs for an approval card. */
export interface ApprovalCardInput {
  readonly sessionId: string
  readonly cwd?: string
  readonly device?: string
  readonly toolName: string
  readonly command?: string
  readonly reason?: string
  readonly gated: boolean
  readonly remainingMs?: number
  readonly defaultOutcome?: 'rejected' | 'unavailable'
  readonly now?: number
}

function clip(value: string | undefined, limit: number): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return trimmed.length <= limit ? trimmed : trimmed.slice(0, limit - 1) + '…'
}

/** Backtick character, built from its code point so this module stays quote-safe. */
const TICK = String.fromCharCode(96)

/**
 * A fence longer than any backtick run in the text, so a command containing
 * ``` cannot close the card's code block early and inject markdown.
 * @param text - the block content.
 * @returns a fence of at least three backticks.
 */
function fenceFor(text: string): string {
  let longest = 0
  for (const match of text.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length)
  return TICK.repeat(Math.max(3, longest + 1))
}

/** Render the markdown body of an approval card (the relay adds the keyboard). */
export function renderApprovalCard(input: ApprovalCardInput): string {
  const shortId = String(input.sessionId).replace(/^session-/, '').slice(0, 8)
  const lines: string[] = ['🔐 **执行审批**', '']
  if (input.device) lines.push('设备: ' + input.device)
  lines.push('会话: ' + shortId)
  if (input.cwd) lines.push('目录: ' + input.cwd)
  lines.push('')
  lines.push('工具: ' + input.toolName)
  const command = clip(input.command, 500)
  if (command) {
    const fence = fenceFor(command)
    lines.push('')
    lines.push(fence)
    lines.push(command)
    lines.push(fence)
  }
  const reason = clip(input.reason, 200)
  if (reason) {
    lines.push('')
    lines.push('原因: ' + reason)
  }
  if (input.gated && input.remainingMs !== undefined) {
    lines.push('')
    lines.push(deadlineLine({
      remainingMs: input.remainingMs,
      defaultOutcome: input.defaultOutcome ?? 'rejected',
      now: input.now,
    }))
  }
  return lines.join('\n')
}

/** Find the gated command from the session log by tool-call id. */
export function commandOf(request: ApprovalRequestLike): string | undefined {
  if (request.callId === undefined) return undefined
  const session = request.agent?.session
  // The live Host Session exposes `snapshotEvents()`; `events` only existed on
  // older lines, so reading it alone silently dropped the command preview.
  let events: readonly SessionEventLike[] | undefined
  try {
    const snapshot = session?.snapshotEvents?.()
    if (Array.isArray(snapshot)) events = snapshot
  } catch {
    events = undefined
  }
  events ??= session?.events
  if (!events) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event || event.type !== 'tool/call') continue
    if (String(event.data?.callId) !== String(request.callId)) continue
    const raw = event.data?.arguments
    if (typeof raw !== 'string') return undefined
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && 'command' in parsed) {
        const command = (parsed as { command?: unknown }).command
        if (typeof command === 'string') return command
      }
    } catch {
      // non-JSON arguments: fall back to the raw string below
    }
    return raw
  }
  return undefined
}

/** One relay long-poll result. */
export type RelayState =
  | { state: 'pending' }
  | { state: 'clicked'; choice: 'allow' | 'deny' }
  | { state: 'closed'; reason?: string; outcome?: string }

/** The relay client slice the answerer needs (injectable for tests). */
export interface RelayClient {
  create(input: { askId: string; markdown: string; device?: string }): Promise<{ messageId?: string }>
  wait(askId: string, waitSeconds: number, signal?: AbortSignal): Promise<RelayState>
  settle(askId: string, body: {
    outcome: 'allowed-once' | 'rejected' | 'ignored'
    reason?: string
    receipt?: string
  }): Promise<void>
}

/**
 * Build the HTTP client for the relay approval endpoints.
 *
 * baseUrl ends in /approval; endpoints are base, base/askId and
 * base/askId/settle.
 */
export function createRelayClient(options: {
  baseUrl: string
  key: string
  timeoutMs: number
  fetchImpl?: typeof fetch
}): RelayClient {
  const fetchImpl = options.fetchImpl ?? fetch
  const base = options.baseUrl.replace(/\/+$/, '')

  async function call(path: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const signals = [AbortSignal.timeout(options.timeoutMs)]
    if (signal) signals.push(signal)
    const response = await fetchImpl(base + path, {
      ...init,
      headers: {
        'content-type': 'application/json',
        'x-approval-key': options.key,
        ...(init.headers ?? {}),
      },
      signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error('relay HTTP ' + response.status + ': ' + body.slice(0, 200))
    }
    return response
  }

  return {
    async create(input) {
      const response = await call('', { method: 'POST', body: JSON.stringify(input) })
      const body = await response.json().catch(() => ({})) as { messageId?: unknown }
      return { messageId: typeof body.messageId === 'string' ? body.messageId : undefined }
    },
    async wait(askId, waitSeconds, signal) {
      const response = await call('/' + encodeURIComponent(askId) + '?wait=' + waitSeconds, { method: 'GET' }, signal)
      const body = await response.json().catch(() => ({})) as { state?: unknown, choice?: unknown, reason?: unknown, outcome?: unknown }
      if (body.state === 'clicked' && (body.choice === 'allow' || body.choice === 'deny')) {
        return { state: 'clicked', choice: body.choice }
      }
      if (body.state === 'closed') {
        return {
          state: 'closed',
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          outcome: typeof body.outcome === 'string' ? body.outcome : undefined,
        }
      }
      return { state: 'pending' }
    },
    async settle(askId, body) {
      await call('/' + encodeURIComponent(askId) + '/settle', { method: 'POST', body: JSON.stringify(body) })
    },
  }
}

/** Generate a 128-bit ask id (hex). */
export function randomAskId(): string {
  return randomBytes(16).toString('hex')
}

/** What an answerer needs; everything injectable so the race is unit-testable. */
export interface AnswererDeps {
  config: () => ApprovalOptions
  policyInfo?: () => ApprovalPolicyInfo | undefined
  relay: (cfg: ApprovalOptions) => RelayClient | undefined
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  randomId?: () => string
  log?: Logger
  /** Translate an English reason; undefined keeps the source text. */
  translate?: (text: string, budgetMs: number, signal?: AbortSignal) => Promise<string | undefined>
}

type PollOutcome =
  | { kind: 'clicked'; choice: 'allow' | 'deny' }
  | { kind: 'closed' }
  | { kind: 'aborted' }

/**
 * Long-poll the relay until a click, a close, or an abort. Network failures
 * back off instead of ending the wait: the approval is still pending.
 */
async function waitForClick(relay: RelayClient, askId: string, cfg: ApprovalOptions, signal?: AbortSignal, sleepFn?: (ms: number) => Promise<void>): Promise<PollOutcome> {
  const nap = sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let failures = 0
  for (;;) {
    if (signal?.aborted) return { kind: 'aborted' }
    try {
      const before = Date.now()
      const state = await relay.wait(askId, cfg.cardPollWaitSeconds, signal)
      failures = 0
      if (state.state === 'clicked') return { kind: 'clicked', choice: state.choice }
      if (state.state === 'closed') return { kind: 'closed' }
      // A relay that answers `pending` instantly must not turn this into a hot
      // loop; a real long-poll holds the connection for pollWaitSeconds.
      if (Date.now() - before < 250) await new Promise<void>((resolve) => setTimeout(resolve, 250))
    } catch {
      failures += 1
      await nap(Math.min(5000, 500 * failures))
    }
  }
}

/**
 * Abort-reason names the unattended gate (`dsh-approval-policy`) carries when
 * it withdraws a prompt. The policy component is an independent package, so
 * these literals are the contract; keep the two in sync.
 */
const WINDOW_EXPIRED_ABORT = 'UnattendedApprovalWindowExpired'
const SETTLED_ABORT = 'UnattendedApprovalSettledElsewhere'

/** Why the gate withdrew the prompt this answerer was racing. */
export type GateWithdrawal = 'window' | 'settled'

/**
 * Which gate withdrawal the request signal reports, if any: `'window'` when the
 * fail-closed deadline settled it, `'settled'` when another surface answered it.
 * A cancelled turn reports neither (the caller's own signal is not renamed).
 */
export function gateWithdrawal(signal: AbortSignal | undefined): GateWithdrawal | undefined {
  const reason: unknown = signal?.reason
  if (typeof reason !== 'object' || reason === null) return undefined
  const name = (reason as { readonly name?: unknown }).name
  if (name === WINDOW_EXPIRED_ABORT) return 'window'
  if (name === SETTLED_ABORT) return 'settled'
  return undefined
}

/**
 * Build the approval/request answerer.
 *
 * Flow: read the gate window -> call next() immediately (the GUI/downstream
 * chain starts and the window clock ticks) -> debounce -> send the card ->
 * race downstream / click / abort -> settle the relay accordingly.
 */
export function createAnswerer(deps: AnswererDeps) {
  return async function answerer(request: ApprovalRequestLike, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> {
    const cfg = deps.config()
    if (!cfg.approvalCard || cfg.relayUrl === '' || cfg.sharedKey === '') return next()
    if (!cfg.approvalIncludeSubagents && request.agent?.session?.header?.origin === 'subagent') return next()

    const relay = deps.relay(cfg)
    if (!relay) return next()

    const sessionId = String(request.agent?.id ?? '')
    const info = deps.policyInfo?.()?.describe(request.agent, sessionId)
    const gated = info?.gated === true
    const windowMs = Math.max(0, info?.windowMs ?? 0)
    // A zero window denies without letting anyone answer: don't send a dead card.
    if (gated && windowMs <= 0) return next()

    const now = deps.now ?? Date.now
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const startedAt = now()

    let downstreamSettled = false
    const downstream = next().then((outcome) => {
      downstreamSettled = true
      return outcome
    })
    // The request was withdrawn (gate deadline or another surface answered) or
    // the turn was cancelled before the debounce elapsed: no card is useful.
    const withoutCard = (): Promise<ApprovalOutcome> => {
      if (gateWithdrawal(request.signal) !== undefined) {
        return downstream.catch((): ApprovalOutcome => 'cancelled')
      }
      void downstream.catch(() => {})
      return Promise.resolve('cancelled')
    }

    await sleep(cfg.sendDelayMs)
    if (request.signal?.aborted) return withoutCard()
    if (downstreamSettled) return downstream

    const remainingBefore = gated ? windowMs - (now() - startedAt) : undefined
    if (remainingBefore !== undefined && remainingBefore <= 0) return downstream

    // English reasons (typically auto-review escalations) are translated before
    // the card is rendered; a failed translation keeps the original text.
    let reason = request.reason
    if (cfg.translateEnglish && needsTranslation(reason) && deps.translate) {
      const budget = remainingBefore !== undefined
        ? Math.max(800, Math.min(cfg.translateTimeoutMs, remainingBefore - 500))
        : cfg.translateTimeoutMs
      const translated = await deps.translate(reason as string, budget, request.signal).catch(() => undefined)
      if (translated !== undefined) reason = translated
    }

    if (request.signal?.aborted) return withoutCard()
    const remainingMs = gated ? windowMs - (now() - startedAt) : undefined
    if (remainingMs !== undefined && remainingMs <= 0) return downstream

    const askId = (deps.randomId ?? randomAskId)()
    const markdown = renderApprovalCard({
      sessionId,
      cwd: request.agent?.session?.header?.cwd,
      device: cfg.deviceLabel,
      toolName: request.toolName,
      command: commandOf(request),
      reason,
      gated,
      remainingMs,
      defaultOutcome: info?.defaultOutcome,
      now: now(),
    })

    if (cfg.dryRun) {
      deps.log?.info('dsh-notify: dryRun, would send askId=' + askId + ':\n' + markdown)
      return downstream
    }

    try {
      await relay.create({ askId, markdown, device: cfg.deviceLabel })
    } catch (error) {
      deps.log?.warn('dsh-notify: card send failed, keeping the GUI chain: ' + String((error as Error)?.message ?? error))
      return downstream
    }

    const pollAbort = new AbortController()
    const signals: AbortSignal[] = [pollAbort.signal]
    if (request.signal) signals.push(request.signal)
    const pollSignal = AbortSignal.any(signals)

    const aborted = new Promise<PollOutcome>((resolve) => {
      if (request.signal?.aborted) {
        resolve({ kind: 'aborted' })
        return
      }
      request.signal?.addEventListener('abort', () => resolve({ kind: 'aborted' }), { once: true })
    })

    try {
      const winner = await Promise.race([
        downstream.then((outcome) => ({ kind: 'downstream' as const, outcome })),
        waitForClick(relay, askId, cfg, pollSignal, sleep),
        aborted,
      ])

      if (winner.kind === 'downstream') {
        const elapsed = now() - startedAt
        const reason = gated && elapsed >= windowMs - 100 ? 'auto-rejected' : 'answered-elsewhere'
        await relay.settle(askId, { outcome: 'ignored', reason }).catch(() => {})
        return winner.outcome
      }

      if (winner.kind === 'aborted') {
        const withdrawal = gateWithdrawal(request.signal)
        if (withdrawal !== undefined) {
          // The gate withdrew the prompt: either its deadline settled the
          // request fail-closed ('window') or another surface answered it
          // ('settled'). Neither is a cancelled turn, so report the
          // downstream outcome and settle the card accordingly. (This
          // listener sits ahead of the gate, so returning 'cancelled' here
          // would audit a decision as a cancellation.)
          const outcome = await downstream.catch((): ApprovalOutcome => 'cancelled')
          await relay.settle(askId, {
            outcome: 'ignored',
            reason: withdrawal === 'window' ? 'auto-rejected' : 'answered-elsewhere',
          }).catch(() => {})
          return outcome
        }
        await relay.settle(askId, { outcome: 'ignored', reason: 'aborted' }).catch(() => {})
        return 'cancelled'
      }

      if (winner.kind === 'closed') {
        // The relay closed the card without an honored click (restart/expiry race).
        // Nothing to settle; treat the request as withdrawn, and end the prompts
        // the other surfaces still show for it.
        deps.policyInfo?.()?.withdraw?.(request, 'cancelled')
        return 'cancelled'
      }

      const outcome: ApprovalOutcome = winner.choice === 'allow' ? 'allowed-once' : 'rejected'
      await relay.settle(askId, {
        outcome,
        receipt: winner.choice === 'allow' ? cfg.allowReceipt : cfg.denyReceipt,
      }).catch((error) => {
        deps.log?.warn('dsh-notify: settle failed: ' + String((error as Error)?.message ?? error))
      })
      // The click decided the request: close the prompts still open elsewhere
      // (the Web GUI card, its "awaiting approval" badge). After the relay
      // settle, so a failed settle leaves the other prompt alive to answer.
      deps.policyInfo?.()?.withdraw?.(request, outcome)
      return outcome
    } finally {
      pollAbort.abort()
    }
  }
}
