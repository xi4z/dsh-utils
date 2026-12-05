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
import type { FinishReason, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

/** Minimal `ctx.llm` slice used here. */
export interface LlmRuntime {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

/** Resolved provider/model route for the summary call. */
export interface ModelRoute {
  provider: string
  model: string
}

/** Instructions: one Chinese sentence, facts kept, no decoration. */
const SYSTEM_PROMPT = [
  "You condense a coding agent's final answer for a chat notification.",
  'Write exactly one sentence in Simplified Chinese, whatever language the source uses.',
  'Keep the concrete outcome: what changed, how many, which file or service, pass or fail.',
  'Drop background, steps, greetings, headings, lists and markdown syntax.',
  'Do not start with a label such as 总结, and do not wrap the sentence in quotes.',
].join(' ')

let hostModule: Promise<typeof import('@deepseek-ai/dsh-llm') | undefined> | undefined

async function loadHostModule(): Promise<typeof import('@deepseek-ai/dsh-llm') | undefined> {
  hostModule ??= import('@deepseek-ai/dsh-llm').catch(() => undefined)
  return hostModule
}

/**
 * Whether a reply is long enough to be worth a model call: a reply that already
 * fits the notification budget loses nothing to a character cut.
 */
export function needsSummary(text: string | undefined, budget: number): boolean {
  if (typeof text !== 'string') return false
  return text.trim().length > Math.max(0, budget)
}

/** Strip the decoration a model may still add, so the body stays one line. */
function cleanSummary(value: string): string {
  return value
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|>)\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s"'“”「」『』]+|[\s"'“”「」『』]+$/g, '')
}

/**
 * Summarize one reply in a single completion. Returns undefined whenever the
 * caller should keep its own truncated text: no host module, a failed stream,
 * or an empty answer.
 */
export async function summarizeReply(
  llm: LlmRuntime,
  route: ModelRoute,
  text: string,
  options: { timeoutMs: number; maxChars: number; inputChars?: number; signal?: AbortSignal },
): Promise<string | undefined> {
  const source = text.trim().slice(0, options.inputChars ?? 4000)
  if (source === '') return undefined
  const host = await loadHostModule()
  if (host === undefined) return undefined

  const message = host.createUserMessage({
    content: [{ type: 'text', text: source }],
    source: { kind: 'user' },
  })
  const signals: AbortSignal[] = [AbortSignal.timeout(Math.max(200, options.timeoutMs))]
  if (options.signal) signals.push(options.signal)

  const assembler = new host.BlockAssembler()
  for await (const chunk of llm.stream({
    provider: route.provider,
    model: route.model,
    messages: [message],
    system: SYSTEM_PROMPT,
    temperature: 0,
    maxTokens: 200,
    signal: AbortSignal.any(signals),
  })) {
    assembler.push(chunk)
  }

  const finish: FinishReason = assembler.finish
  if (finish.kind === 'error' || finish.kind === 'aborted') return undefined

  const raw = assembler.blocks()
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join(' ')
  const summary = cleanSummary(raw)
  if (summary === '') return undefined
  return summary.length <= options.maxChars
    ? summary
    : summary.slice(0, Math.max(0, options.maxChars - 1)) + '…'
}
