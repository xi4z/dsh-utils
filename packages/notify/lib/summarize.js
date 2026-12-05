/** Instructions: one Chinese sentence, facts kept, no decoration. */
const SYSTEM_PROMPT = [
    "You condense a coding agent's final answer for a chat notification.",
    'Write exactly one sentence in Simplified Chinese, whatever language the source uses.',
    'Keep the concrete outcome: what changed, how many, which file or service, pass or fail.',
    'Drop background, steps, greetings, headings, lists and markdown syntax.',
    'Do not start with a label such as 总结, and do not wrap the sentence in quotes.',
].join(' ');
let hostModule;
async function loadHostModule() {
    hostModule ??= import('@deepseek-ai/dsh-llm').catch(() => undefined);
    return hostModule;
}
/**
 * Whether a reply is long enough to be worth a model call: a reply that already
 * fits the notification budget loses nothing to a character cut.
 */
export function needsSummary(text, budget) {
    if (typeof text !== 'string')
        return false;
    return text.trim().length > Math.max(0, budget);
}
/** Strip the decoration a model may still add, so the body stays one line. */
function cleanSummary(value) {
    return value
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/^\s{0,3}(#{1,6}|[-*+]|>)\s+/gm, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^[\s"'“”「」『』]+|[\s"'“”「」『』]+$/g, '');
}
/**
 * Summarize one reply in a single completion. Returns undefined whenever the
 * caller should keep its own truncated text: no host module, a failed stream,
 * or an empty answer.
 */
export async function summarizeReply(llm, route, text, options) {
    const source = text.trim().slice(0, options.inputChars ?? 4000);
    if (source === '')
        return undefined;
    const host = await loadHostModule();
    if (host === undefined)
        return undefined;
    const message = host.createUserMessage({
        content: [{ type: 'text', text: source }],
        source: { kind: 'user' },
    });
    const signals = [AbortSignal.timeout(Math.max(200, options.timeoutMs))];
    if (options.signal)
        signals.push(options.signal);
    const assembler = new host.BlockAssembler();
    for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        messages: [message],
        system: SYSTEM_PROMPT,
        temperature: 0,
        maxTokens: 200,
        signal: AbortSignal.any(signals),
    })) {
        assembler.push(chunk);
    }
    const finish = assembler.finish;
    if (finish.kind === 'error' || finish.kind === 'aborted')
        return undefined;
    const raw = assembler.blocks()
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join(' ');
    const summary = cleanSummary(raw);
    if (summary === '')
        return undefined;
    return summary.length <= options.maxChars
        ? summary
        : summary.slice(0, Math.max(0, options.maxChars - 1)) + '…';
}
//# sourceMappingURL=summarize.js.map