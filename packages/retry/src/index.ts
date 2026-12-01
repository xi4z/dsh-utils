/**
 * dsh-utils retry component: bounded recovery for upstream stream failures
 * at the agent loop's failed-request boundary.
 *
 * Why this exists
 * ---------------
 * A gateway in front of the model provider (for example an OpenAI-compatible
 * bridge such as opencode2api) reports a broken upstream connection as an
 * in-band stream error whose text begins with "upstream SSE stream failed".
 * The host's pi-ai adapter classifies such a terminal error as a provider-
 * neutral PI_AI_ERROR unless the tail happens to name a transport failure,
 * and @deepseek-ai/dsh-llm-retry's default normal policy only retries
 * EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT and TRANSPORT. So a transient
 * gateway hiccup ends the whole turn even though re-sending the same durable
 * step would almost certainly succeed.
 *
 * What this component does
 * ------------------------
 * It is one listener on the host's agent/request-error waterfall. The
 * official retry executor owns the provider policy and runs first (it is
 * mounted by @deepseek-ai/dsh-base); it calls next() whenever it will not
 * retry a failure itself. This component then:
 *
 *   - ignores aborted turns and ABORTED failures;
 *   - matches the failure message against configured, case-insensitive
 *     substrings (default: "upstream SSE stream");
 *   - counts attempts per agent + turn + step, so one failing step gets at
 *     most maxRetries extra attempts and a later step starts fresh;
 *   - waits a cancellable bounded exponential backoff, then answers
 *     { kind: 'retry' }, which makes the loop re-run the same step over the
 *     same durable history.
 *
 * The handler is deliberately downstream of the official executor: a policy
 * that already retries a code keeps doing so, and this component only adds a
 * bounded tail of retries for the configured text (including after the
 * official budget is exhausted). No retry event is written to the session log;
 * a failed attempt of the same step is already recorded as assistant/attempt,
 * and the retried request is reconstructed from the durable surface history
 * exactly like the first attempt.
 *
 * The bundle mounts this component under the entry id dsh-retry; that entry
 * id is also its settings namespace.
 *
 * @module dsh-utils/retry
 */

import type { Context, Events } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent'

export const name = 'dsh-retry'

/** Default failure-message phrase; matches the opencode2api gateway wording. */
export const DEFAULT_PATTERN = 'upstream SSE stream'

/** Settings-page schema; every key is volatile so a save applies without a restart. */
export const Config = z.object({
  /** Master switch; off delegates every failure untouched. */
  enabled: z.boolean().default(true).volatile(),
  /** Case-insensitive message substrings; a failure must contain one of them. */
  patterns: z.array(z.string()).default([DEFAULT_PATTERN]).volatile(),
  /** Extra retries per agent + turn + step (0 disables the extra tail). */
  maxRetries: z.number().min(0).max(100).default(3).volatile(),
  /** First backoff delay in milliseconds. */
  initialDelayMs: z.number().min(1).max(600_000).default(1_000).volatile(),
  /** Upper bound of every backoff delay in milliseconds. */
  maxDelayMs: z.number().min(1).max(600_000).default(15_000).volatile(),
  /** Symmetric random multiplier range around one (0 = no jitter). */
  jitterRatio: z.number().min(0).max(1).default(0.2).volatile(),
})

/** Volatile Config fields arrive as live references; .get() snapshots. */
interface VolatileRef<T> {
  get(): T
}

/** The runtime shape apply() receives (every field volatile). */
export interface RetryRuntimeConfig {
  enabled: VolatileRef<boolean>
  patterns: VolatileRef<string[]>
  maxRetries: VolatileRef<number>
  initialDelayMs: VolatileRef<number>
  maxDelayMs: VolatileRef<number>
  jitterRatio: VolatileRef<number>
}

/** Effective, validated retry settings for one failure. */
export interface RetrySettings {
  readonly enabled: boolean
  readonly patterns: readonly string[]
  readonly maxRetries: number
  readonly initialDelayMs: number
  readonly maxDelayMs: number
  readonly jitterRatio: number
}

/** Built-in defaults, mirrored by Config. */
export const DEFAULTS: RetrySettings = Object.freeze({
  enabled: true,
  patterns: Object.freeze([DEFAULT_PATTERN]),
  maxRetries: 3,
  initialDelayMs: 1_000,
  maxDelayMs: 15_000,
  jitterRatio: 0.2,
})

/** One agent's current failing step and how many extra attempts it consumed. */
export interface AttemptState {
  /** agent + turn + step identity of the step being retried. */
  readonly key: string
  /** Extra attempts already scheduled for that step. */
  readonly count: number
}

/**
 * Trim, lower-case and deduplicate configured phrases. Empty entries are
 * dropped; an explicitly empty list matches nothing (retry stays off).
 * @param patterns - raw configured phrases.
 * @returns the comparable phrase list.
 */
export function normalizePatterns(patterns: readonly string[]): string[] {
  const found = new Set<string>()
  for (const pattern of patterns) {
    const normalized = String(pattern).trim().toLowerCase()
    if (normalized !== '') found.add(normalized)
  }
  return [...found]
}

/**
 * Whether a failure message contains one of the configured phrases.
 * @param message - the provider-neutral failure message.
 * @param patterns - configured phrases, normalized internally.
 * @returns true on the first case-insensitive substring hit.
 */
export function matchesFailure(message: string, patterns: readonly string[]): boolean {
  const text = String(message).toLowerCase()
  if (text === '') return false
  for (const pattern of normalizePatterns(patterns)) {
    if (text.includes(pattern)) return true
  }
  return false
}

/**
 * Fold a partial or untrusted settings snapshot into the bounded runtime shape.
 * Values outside their legal range are clamped instead of throwing: a bad saved
 * value must never break the agent loop's failure path.
 * @param input - partial settings, usually read from live Config references.
 * @returns an immutable effective settings object.
 */
export function normalizeSettings(input: Partial<RetrySettings>): RetrySettings {
  const initialDelayMs = clamp(Math.floor(numberOr(input.initialDelayMs, DEFAULTS.initialDelayMs)), 1, 600_000)
  const configuredMax = clamp(Math.floor(numberOr(input.maxDelayMs, DEFAULTS.maxDelayMs)), 1, 600_000)
  return Object.freeze({
    enabled: input.enabled ?? DEFAULTS.enabled,
    patterns: Object.freeze(normalizePatterns(input.patterns ?? DEFAULTS.patterns)),
    maxRetries: clamp(Math.floor(numberOr(input.maxRetries, DEFAULTS.maxRetries)), 0, 100),
    initialDelayMs,
    maxDelayMs: Math.max(initialDelayMs, configuredMax),
    jitterRatio: clamp(numberOr(input.jitterRatio, DEFAULTS.jitterRatio), 0, 1),
  })
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Compute one bounded exponential-backoff delay with symmetric jitter.
 * @param attempt - one-based attempt number about to start.
 * @param settings - effective retry settings.
 * @param random - uniform sample in [0, 1); injectable for deterministic tests.
 * @returns a positive whole number of milliseconds no greater than maxDelayMs.
 */
export function retryDelayMs(
  attempt: number,
  settings: Pick<RetrySettings, 'initialDelayMs' | 'maxDelayMs' | 'jitterRatio'>,
  random: () => number = Math.random,
): number {
  const exponent = Math.min(Math.max(0, Math.floor(attempt) - 1), 16)
  const base = Math.min(settings.initialDelayMs * 2 ** exponent, settings.maxDelayMs)
  const jitter = 1 - settings.jitterRatio + 2 * settings.jitterRatio * random()
  return Math.max(1, Math.min(Math.round(base * jitter), settings.maxDelayMs))
}

/** Identity of one retry budget: one step of one agent in one turn. */
export function attemptKey(agentId: string, turn: number, step: number): string {
  return JSON.stringify([agentId, turn, step])
}

/**
 * How many extra attempts the current step already consumed. A different turn
 * or step means a new budget.
 * @param state - the agent's last recorded attempt state.
 * @param key - the step identity of this failure.
 * @returns 0 for a fresh step, otherwise the recorded count.
 */
export function attemptsUsed(state: AttemptState | undefined, key: string): number {
  return state !== undefined && state.key === key ? state.count : 0
}

/**
 * The one eligibility rule shared by the listener and the tests.
 * @param input - effective settings plus the failure facts.
 * @returns true only when this failure should consume another extra attempt.
 */
export function shouldRetryFailure(input: {
  readonly settings: RetrySettings
  readonly failure: Pick<LlmFailure, 'message' | 'code'>
  readonly aborted: boolean
  readonly attempt: number
}): boolean {
  if (!input.settings.enabled) return false
  if (input.aborted) return false
  if (input.failure.code === 'ABORTED') return false
  if (input.attempt >= input.settings.maxRetries) return false
  return matchesFailure(input.failure.message, input.settings.patterns)
}

/**
 * Wait for ms, resolving false when the signal aborts first. The timer is
 * intentionally ref'd: an open backoff owes the turn another attempt, so the
 * process must not drain before it fires.
 * @param ms - delay in milliseconds.
 * @param signal - turn or plugin-lifetime abort signal.
 * @returns true when the delay completed, false when aborted.
 */
export function cancellableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    function onAbort(): void {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Render a failure message on one bounded log line. */
function summarize(message: string): string {
  const text = message.replace(/\s+/g, ' ').trim()
  return text.length <= 240 ? text : text.slice(0, 237) + '...'
}

/** Waterfall payload shape, taken from the host's own declaration. */
type RequestErrorPayload = Parameters<Events['agent/request-error']>[0]

/**
 * Install the retry listener.
 * @param ctx - plugin context that owns the listener and active waits.
 * @param config - live Config references owned by this component.
 */
export function apply(ctx: Context, config: RetryRuntimeConfig): void {
  const lifetime = new AbortController()
  /** At most one entry per live agent: a new turn or step replaces it. */
  const attempts = new Map<string, AttemptState>()

  const settingsNow = (): RetrySettings => normalizeSettings({
    enabled: config.enabled.get(),
    patterns: config.patterns.get(),
    maxRetries: config.maxRetries.get(),
    initialDelayMs: config.initialDelayMs.get(),
    maxDelayMs: config.maxDelayMs.get(),
    jitterRatio: config.jitterRatio.get(),
  })

  const listener = async (
    payload: RequestErrorPayload,
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> => {
    // A waterfall may have captured this callback before disposal; a stale
    // listener must not schedule work after the plugin is gone.
    if (lifetime.signal.aborted) return
    const settings = settingsNow()
    const agentId = String(payload.agent?.id ?? '')
    const key = attemptKey(agentId, payload.turn, payload.step)
    const previous = attempts.get(agentId)
    const attempt = attemptsUsed(previous, key)
    if (!shouldRetryFailure({
      settings,
      failure: payload.failure,
      aborted: payload.signal.aborted,
      attempt,
    })) {
      // A new step supersedes the old budget; keep the map bounded.
      if (previous !== undefined && previous.key !== key) attempts.delete(agentId)
      return next()
    }

    const number = attempt + 1
    attempts.set(agentId, { key, count: number })
    const delayMs = retryDelayMs(number, settings)
    ctx.logger.info(
      'dsh-retry: ' + payload.provider + ' request failed with a configured upstream error; retry '
      + number + '/' + settings.maxRetries + ' in ' + delayMs + 'ms: ' + summarize(payload.failure.message),
    )
    const signal = AbortSignal.any([payload.signal, lifetime.signal])
    if (!await cancellableDelay(delayMs, signal)) return
    return { kind: 'retry' }
  }

  const disposeRequestError = ctx.on('agent/request-error', listener)
  const disposeAgent = ctx.on('agent/disposed', (payload: { agent: { id?: unknown } }) => {
    attempts.delete(String(payload.agent?.id ?? ''))
  })
  ctx.effect(() => () => {
    disposeRequestError()
    disposeAgent()
    lifetime.abort(new Error('dsh-retry plugin disposed'))
    attempts.clear()
  }, 'dsh-retry: abort active backoff and drain')
}
