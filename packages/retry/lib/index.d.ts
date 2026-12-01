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
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { LlmFailure } from '@deepseek-ai/dsh-llm';
export declare const name = "dsh-retry";
/** Default failure-message phrase; matches the opencode2api gateway wording. */
export declare const DEFAULT_PATTERN = "upstream SSE stream";
/** Settings-page schema; every key is volatile so a save applies without a restart. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    /** Master switch; off delegates every failure untouched. */
    enabled: z<boolean, boolean, "volatile-defined">;
    /** Case-insensitive message substrings; a failure must contain one of them. */
    patterns: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
    /** Extra retries per agent + turn + step (0 disables the extra tail). */
    maxRetries: z<number, number, "volatile-defined">;
    /** First backoff delay in milliseconds. */
    initialDelayMs: z<number, number, "volatile-defined">;
    /** Upper bound of every backoff delay in milliseconds. */
    maxDelayMs: z<number, number, "volatile-defined">;
    /** Symmetric random multiplier range around one (0 = no jitter). */
    jitterRatio: z<number, number, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    /** Master switch; off delegates every failure untouched. */
    enabled: z<boolean, boolean, "volatile-defined">;
    /** Case-insensitive message substrings; a failure must contain one of them. */
    patterns: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
    /** Extra retries per agent + turn + step (0 disables the extra tail). */
    maxRetries: z<number, number, "volatile-defined">;
    /** First backoff delay in milliseconds. */
    initialDelayMs: z<number, number, "volatile-defined">;
    /** Upper bound of every backoff delay in milliseconds. */
    maxDelayMs: z<number, number, "volatile-defined">;
    /** Symmetric random multiplier range around one (0 = no jitter). */
    jitterRatio: z<number, number, "volatile-defined">;
}>>, "plain">;
/** Volatile Config fields arrive as live references; .get() snapshots. */
interface VolatileRef<T> {
    get(): T;
}
/** The runtime shape apply() receives (every field volatile). */
export interface RetryRuntimeConfig {
    enabled: VolatileRef<boolean>;
    patterns: VolatileRef<string[]>;
    maxRetries: VolatileRef<number>;
    initialDelayMs: VolatileRef<number>;
    maxDelayMs: VolatileRef<number>;
    jitterRatio: VolatileRef<number>;
}
/** Effective, validated retry settings for one failure. */
export interface RetrySettings {
    readonly enabled: boolean;
    readonly patterns: readonly string[];
    readonly maxRetries: number;
    readonly initialDelayMs: number;
    readonly maxDelayMs: number;
    readonly jitterRatio: number;
}
/** Built-in defaults, mirrored by Config. */
export declare const DEFAULTS: RetrySettings;
/** One agent's current failing step and how many extra attempts it consumed. */
export interface AttemptState {
    /** agent + turn + step identity of the step being retried. */
    readonly key: string;
    /** Extra attempts already scheduled for that step. */
    readonly count: number;
}
/**
 * Trim, lower-case and deduplicate configured phrases. Empty entries are
 * dropped; an explicitly empty list matches nothing (retry stays off).
 * @param patterns - raw configured phrases.
 * @returns the comparable phrase list.
 */
export declare function normalizePatterns(patterns: readonly string[]): string[];
/**
 * Whether a failure message contains one of the configured phrases.
 * @param message - the provider-neutral failure message.
 * @param patterns - configured phrases, normalized internally.
 * @returns true on the first case-insensitive substring hit.
 */
export declare function matchesFailure(message: string, patterns: readonly string[]): boolean;
/**
 * Fold a partial or untrusted settings snapshot into the bounded runtime shape.
 * Values outside their legal range are clamped instead of throwing: a bad saved
 * value must never break the agent loop's failure path.
 * @param input - partial settings, usually read from live Config references.
 * @returns an immutable effective settings object.
 */
export declare function normalizeSettings(input: Partial<RetrySettings>): RetrySettings;
/**
 * Compute one bounded exponential-backoff delay with symmetric jitter.
 * @param attempt - one-based attempt number about to start.
 * @param settings - effective retry settings.
 * @param random - uniform sample in [0, 1); injectable for deterministic tests.
 * @returns a positive whole number of milliseconds no greater than maxDelayMs.
 */
export declare function retryDelayMs(attempt: number, settings: Pick<RetrySettings, 'initialDelayMs' | 'maxDelayMs' | 'jitterRatio'>, random?: () => number): number;
/** Identity of one retry budget: one step of one agent in one turn. */
export declare function attemptKey(agentId: string, turn: number, step: number): string;
/**
 * How many extra attempts the current step already consumed. A different turn
 * or step means a new budget.
 * @param state - the agent's last recorded attempt state.
 * @param key - the step identity of this failure.
 * @returns 0 for a fresh step, otherwise the recorded count.
 */
export declare function attemptsUsed(state: AttemptState | undefined, key: string): number;
/**
 * The one eligibility rule shared by the listener and the tests.
 * @param input - effective settings plus the failure facts.
 * @returns true only when this failure should consume another extra attempt.
 */
export declare function shouldRetryFailure(input: {
    readonly settings: RetrySettings;
    readonly failure: Pick<LlmFailure, 'message' | 'code'>;
    readonly aborted: boolean;
    readonly attempt: number;
}): boolean;
/**
 * Wait for ms, resolving false when the signal aborts first. The timer is
 * intentionally ref'd: an open backoff owes the turn another attempt, so the
 * process must not drain before it fires.
 * @param ms - delay in milliseconds.
 * @param signal - turn or plugin-lifetime abort signal.
 * @returns true when the delay completed, false when aborted.
 */
export declare function cancellableDelay(ms: number, signal: AbortSignal): Promise<boolean>;
/**
 * Install the retry listener.
 * @param ctx - plugin context that owns the listener and active waits.
 * @param config - live Config references owned by this component.
 */
export declare function apply(ctx: Context, config: RetryRuntimeConfig): void;
export {};
