/**
 * What an approval settles to. Mirrors the host's `ApprovalOutcome` instead of
 * importing it: this package stays free of the host approval package, and the
 * literals are the contract either way.
 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
/** The approval-card slice of a row config, already unwrapped from volatile refs. */
export interface ApprovalRawConfig {
    readonly approvalCard?: boolean;
    readonly relayUrl?: string;
    readonly sharedKey?: string;
    readonly deviceLabel?: string;
    readonly sendDelayMs?: number;
    readonly cardPollWaitSeconds?: number;
    readonly cardTimeoutMs?: number;
    readonly approvalIncludeSubagents?: boolean;
    readonly dryRun?: boolean;
    readonly allowReceipt?: string;
    readonly denyReceipt?: string;
    readonly translateEnglish?: boolean;
    readonly translateTimeoutMs?: number;
    readonly translateProvider?: string;
    readonly translateModel?: string;
}
/** Normalized approval-card options with every default applied. */
export interface ApprovalOptions {
    approvalCard: boolean;
    relayUrl: string;
    sharedKey: string;
    deviceLabel: string;
    sendDelayMs: number;
    cardPollWaitSeconds: number;
    cardTimeoutMs: number;
    approvalIncludeSubagents: boolean;
    dryRun: boolean;
    allowReceipt: string;
    denyReceipt: string;
    translateEnglish: boolean;
    translateTimeoutMs: number;
    translateProvider: string;
    translateModel: string;
}
/** Structural logger slice (matches the host logger without importing it). */
export interface Logger {
    info(format: unknown, ...param: unknown[]): void;
    warn(format: unknown, ...param: unknown[]): void;
    debug?(format: unknown, ...param: unknown[]): void;
}
/** The read-only view approval-policy publishes on the cordis context. */
export interface ApprovalPolicyInfo {
    describe(agent: unknown, sessionId: string): {
        gated: boolean;
        windowMs: number;
        defaultOutcome: 'rejected' | 'unavailable';
    };
    /**
     * Settle the pending prompt of one gate-held request because this channel
     * already decided it: the still-open prompts on the other surfaces go away,
     * and the gate reports `outcome` instead of waiting out its window.
     */
    withdraw?(request: unknown, outcome: ApprovalOutcome): boolean;
}
/** Structural session/agent/request slices, mirroring dsh types without importing them. */
interface SessionEventLike {
    readonly type?: string;
    readonly data?: {
        readonly callId?: unknown;
        readonly arguments?: unknown;
    };
}
interface SessionLike {
    readonly header?: {
        readonly cwd?: string;
        readonly origin?: string;
    };
    /** Deprecated event array: older Host lines only. */
    readonly events?: readonly SessionEventLike[];
    /** Current Host API: an immutable snapshot of the committed log. */
    readonly snapshotEvents?: () => readonly SessionEventLike[];
}
interface AgentLike {
    readonly id?: unknown;
    readonly session?: SessionLike;
}
export interface ApprovalRequestLike {
    readonly agent: AgentLike;
    readonly toolName: string;
    readonly callId?: unknown;
    readonly reason?: string;
    readonly signal?: AbortSignal;
}
/** Expand name / name-with-fallback environment references in a setting. */
export declare function expandEnv(value: unknown): string;
/** Resolve the approval-card fields into one concrete option set. */
export declare function resolveApprovalOptions(config: ApprovalRawConfig | undefined): ApprovalOptions;
/** Human-readable remaining time for the countdown line. */
export declare function formatDuration(ms: number): string;
/** One deadline line: countdown plus the wall-clock deadline. */
export declare function deadlineLine(input: {
    remainingMs: number;
    defaultOutcome: 'rejected' | 'unavailable';
    now?: number;
}): string;
/** Inputs for an approval card. */
export interface ApprovalCardInput {
    readonly sessionId: string;
    readonly cwd?: string;
    readonly device?: string;
    readonly toolName: string;
    readonly command?: string;
    readonly reason?: string;
    readonly gated: boolean;
    readonly remainingMs?: number;
    readonly defaultOutcome?: 'rejected' | 'unavailable';
    readonly now?: number;
}
/** Render the markdown body of an approval card (the relay adds the keyboard). */
export declare function renderApprovalCard(input: ApprovalCardInput): string;
/** Find the gated command from the session log by tool-call id. */
export declare function commandOf(request: ApprovalRequestLike): string | undefined;
/** One relay long-poll result. */
export type RelayState = {
    state: 'pending';
} | {
    state: 'clicked';
    choice: 'allow' | 'deny';
} | {
    state: 'closed';
    reason?: string;
    outcome?: string;
};
/** The relay client slice the answerer needs (injectable for tests). */
export interface RelayClient {
    create(input: {
        askId: string;
        markdown: string;
        device?: string;
    }): Promise<{
        messageId?: string;
    }>;
    wait(askId: string, waitSeconds: number, signal?: AbortSignal): Promise<RelayState>;
    settle(askId: string, body: {
        outcome: 'allowed-once' | 'rejected' | 'ignored';
        reason?: string;
        receipt?: string;
    }): Promise<void>;
}
/**
 * Build the HTTP client for the relay approval endpoints.
 *
 * baseUrl ends in /approval; endpoints are base, base/askId and
 * base/askId/settle.
 */
export declare function createRelayClient(options: {
    baseUrl: string;
    key: string;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
}): RelayClient;
/** Generate a 128-bit ask id (hex). */
export declare function randomAskId(): string;
/** What an answerer needs; everything injectable so the race is unit-testable. */
export interface AnswererDeps {
    config: () => ApprovalOptions;
    policyInfo?: () => ApprovalPolicyInfo | undefined;
    relay: (cfg: ApprovalOptions) => RelayClient | undefined;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    randomId?: () => string;
    log?: Logger;
    /** Translate an English reason; undefined keeps the source text. */
    translate?: (text: string, budgetMs: number, signal?: AbortSignal) => Promise<string | undefined>;
}
/** Why the gate withdrew the prompt this answerer was racing. */
export type GateWithdrawal = 'window' | 'settled';
/**
 * Which gate withdrawal the request signal reports, if any: `'window'` when the
 * fail-closed deadline settled it, `'settled'` when another surface answered it.
 * A cancelled turn reports neither (the caller's own signal is not renamed).
 */
export declare function gateWithdrawal(signal: AbortSignal | undefined): GateWithdrawal | undefined;
/**
 * Build the approval/request answerer.
 *
 * Flow: read the gate window -> call next() immediately (the GUI/downstream
 * chain starts and the window clock ticks) -> debounce -> send the card ->
 * race downstream / click / abort -> settle the relay accordingly.
 */
export declare function createAnswerer(deps: AnswererDeps): (request: ApprovalRequestLike, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>;
export {};
