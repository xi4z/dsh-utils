/**
 * QQ question cards for `dsh-notify`.
 *
 * A pending `ask_user_question` request normally reaches the user as a text
 * notification. When the row has the QQ relay configured (`relayUrl` plus the
 * write-only `sharedKey`, the same pair the approval card uses), the same
 * request can instead be mirrored as a QQ markdown card whose inline keyboard
 * has one button per option. A click
 * arrives through the relay's long-poll and is returned as the structured
 * answer batch, so the model continues without the user opening the GUI.
 *
 * Only the shape a button can express is carded: exactly one question, no
 * presentation intent (plan review / approval already own their surfaces), no
 * multi-select, and a bounded option list. Everything else keeps the existing
 * text notification and the browser card.
 *
 * @module dsh-utils/notify/question-card
 */
/** One option label plus its optional one-line explanation. */
export interface QuestionOptionLike {
    readonly label: string;
    readonly description?: string;
}
/** One question as `ask_user_question` declares it. */
export interface QuestionLike {
    readonly id: string;
    readonly question: string;
    readonly detail?: string;
    readonly header?: string;
    readonly options?: readonly QuestionOptionLike[];
    readonly multiSelect?: boolean;
    /** Presentation intents (plan review, approval card) are not ours to answer. */
    readonly intent?: unknown;
}
/** Structural slice of the calling agent. */
export interface QuestionAgentLike {
    readonly id?: unknown;
    readonly session?: {
        readonly header?: {
            readonly cwd?: string;
            readonly origin?: string;
        };
    };
}
/** The waterfall request (`user-questions/request`). */
export interface QuestionRequestLike {
    readonly questions: readonly QuestionLike[];
    readonly agent?: QuestionAgentLike;
    readonly signal?: AbortSignal;
    readonly wait?: {
        readonly callId?: string;
        readonly timed?: boolean;
    };
}
/** One answered question, as the tool result spells it. */
export interface AnswerItemLike {
    readonly id: string;
    readonly selected: string[];
    readonly custom?: string;
}
/** The complete answer batch for one call. */
export interface AnswerBatchLike {
    readonly answers: AnswerItemLike[];
}
/** Everything the card renderer and long-poll need, resolved once. */
export interface QuestionCardPlan {
    readonly callId: string;
    readonly sessionId: string;
    readonly cwd: string;
    readonly questionId: string;
    readonly question: string;
    readonly detail?: string;
    readonly header?: string;
    readonly options: readonly QuestionOptionLike[];
}
/** The subset of the notify options the card path reads (kept narrow for tests). */
export interface QuestionCardConfig {
    readonly enabled: boolean;
    readonly notifyOnQuestion: boolean;
    readonly questionCard: boolean;
    readonly relayUrl: string;
    readonly sharedKey: string;
    readonly questionDelayMs: number;
    readonly questionCardMaxOptions: number;
    readonly cardPollWaitSeconds: number;
    readonly cardTimeoutMs: number;
    readonly questionCardReceipt: string;
    /** session id glob 排除表（只支持 *）；命中则不推卡，交回下游（渠道自带卡片）。 */
    readonly questionCardSkipSessions?: readonly string[];
    readonly deviceLabel: string;
    readonly dryRun: boolean;
}
/**
 * Match one session id against a glob list. Only `*` is a wildcard, the whole
 * string is anchored, and comparison is case-sensitive — same shape as the
 * approval policy's `sessions` filter.
 */
export declare function matchesSessionGlob(sessionId: string, patterns: readonly string[] | undefined): boolean;
/**
 * Decide whether one request can be answered by buttons.
 *
 * The answer batch must name every question of the call, and one button can
 * only express one selected label, so a card is only offered for a
 * single-question, single-select request with a live call id.
 */
export declare function planQuestionCard(request: QuestionRequestLike, maxOptions: number): QuestionCardPlan | undefined;
/** Inputs for the markdown body the relay forwards to QQ. */
export interface QuestionCardInput {
    readonly sessionId: string;
    readonly cwd?: string;
    readonly device?: string;
    readonly question: string;
    readonly detail?: string;
    readonly header?: string;
    readonly options: readonly QuestionOptionLike[];
    readonly sessionUrl?: string;
}
/**
 * Render the card body.
 *
 * Blank lines separate paragraphs because QQ markdown does not turn a single
 * newline into a line break. The options are numbered so the full label and
 * its explanation stay readable even when a button label is clipped; the
 * buttons themselves are added by the relay.
 */
export declare function renderQuestionCard(input: QuestionCardInput): string;
/** One relay long-poll result. */
export type QuestionRelayState = {
    readonly state: 'pending';
} | {
    readonly state: 'clicked';
    readonly choice: string;
} | {
    readonly state: 'closed';
    readonly reason?: string;
    readonly outcome?: string;
};
/** The relay client slice the answerer needs (injectable for tests). */
export interface QuestionRelayClient {
    create(input: {
        askId: string;
        markdown: string;
        choices: readonly string[];
        device?: string;
    }): Promise<void>;
    wait(askId: string, waitSeconds: number, signal?: AbortSignal): Promise<QuestionRelayState>;
    settle(askId: string, body: {
        outcome: 'answered' | 'ignored';
        reason?: string;
        receipt?: string;
    }): Promise<void>;
}
/**
 * Build the HTTP client for the relay's card endpoints.
 *
 * The question card reuses the approval relay: `baseUrl` ends in `/approval`,
 * and the same shared key (or the relay's Gotify client token) authenticates.
 */
export declare function createQuestionRelayClient(options: {
    baseUrl: string;
    key: string;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
}): QuestionRelayClient;
/** Logger shape the answerer writes through. */
export interface QuestionCardLogger {
    info(format: unknown, ...param: unknown[]): void;
    warn(format: unknown, ...param: unknown[]): void;
}
/** Everything the answerer needs; injectable so the race is unit-testable. */
export interface QuestionCardAnswererDeps {
    config: () => QuestionCardConfig;
    relay: (cfg: QuestionCardConfig) => QuestionRelayClient | undefined;
    sessionUrl?: (sessionId: string) => string | undefined;
    /** Called when the request is claimed for a card (suppresses the text push). */
    onClaim?: (callId: string) => void;
    /** Text notification used when the card cannot be delivered. */
    onFallback?: (plan: QuestionCardPlan) => void;
    log?: QuestionCardLogger;
    sleep?: (ms: number) => Promise<void>;
    randomId?: () => string;
}
/** Generate a 128-bit ask id (hex) — matches the relay's validation. */
export declare function randomAskId(): string;
/** Fill the optional receipt template, which may reference `{label}`. */
export declare function renderReceipt(template: string, label: string): string | undefined;
/**
 * Build the `user-questions/request` answerer.
 *
 * Flow: start the downstream (browser) answerer immediately so the GUI card
 * appears without delay -> wait out the notification debounce -> send the card
 * -> race the browser answer against a button click. A browser answer inside
 * the debounce means no card is sent at all. A click settles the relay as
 * answered and returns the option label as the answer; every other outcome
 * delegates to the browser and closes the card.
 */
export declare function createQuestionCardAnswerer(deps: QuestionCardAnswererDeps): (request: QuestionRequestLike, next: () => Promise<AnswerBatchLike>) => Promise<AnswerBatchLike>;
