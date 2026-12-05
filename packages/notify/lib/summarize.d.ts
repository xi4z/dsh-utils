/**
 * One-shot summary of a finished turn's final answer, for the notification body.
 *
 * The last assistant message is often a multi-paragraph report while the gateway
 * message is one line. The reply is therefore condensed by the host's own model
 * routing (`ctx.llm`) instead of a blind character cut, which tends to keep the
 * setup and lose the conclusion.
 *
 * This is deliberately a plain one-shot completion: no tools, no session, no
 * approval of its own, so it can never recurse into the agent loop it summarizes.
 * Failure is always soft: no model, no route, a timeout or an empty answer falls
 * back to the truncated reply the caller already has.
 *
 * dsh-llm is imported dynamically: the host provides it, but summarization is an
 * enhancement and must never stop the component from loading.
 *
 * @module dsh-utils/notify/summarize
 */
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
/** Minimal `ctx.llm` slice used here. */
export interface LlmRuntime {
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}
/** Resolved provider/model route for the summary call. */
export interface ModelRoute {
    provider: string;
    model: string;
}
/**
 * Whether a reply is long enough to be worth a model call: a reply that already
 * fits the notification budget loses nothing to a character cut.
 */
export declare function needsSummary(text: string | undefined, budget: number): boolean;
/**
 * Summarize one reply in a single completion. Returns undefined whenever the
 * caller should keep its own truncated text: no host module, a failed stream,
 * or an empty answer.
 */
export declare function summarizeReply(llm: LlmRuntime, route: ModelRoute, text: string, options: {
    timeoutMs: number;
    maxChars: number;
    inputChars?: number;
    signal?: AbortSignal;
}): Promise<string | undefined>;
