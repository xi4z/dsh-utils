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

import { randomBytes } from 'node:crypto'

/** One option label plus its optional one-line explanation. */
export interface QuestionOptionLike {
  readonly label: string
  readonly description?: string
}

/** One question as `ask_user_question` declares it. */
export interface QuestionLike {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly QuestionOptionLike[]
  readonly multiSelect?: boolean
  /** Presentation intents (plan review, approval card) are not ours to answer. */
  readonly intent?: unknown
}

/** Structural slice of the calling agent. */
export interface QuestionAgentLike {
  readonly id?: unknown
  readonly session?: {
    readonly header?: {
      readonly cwd?: string
      readonly origin?: string
    }
  }
}

/** The waterfall request (`user-questions/request`). */
export interface QuestionRequestLike {
  readonly questions: readonly QuestionLike[]
  readonly agent?: QuestionAgentLike
  readonly signal?: AbortSignal
  readonly wait?: { readonly callId?: string; readonly timed?: boolean }
}

/** One answered question, as the tool result spells it. */
export interface AnswerItemLike {
  readonly id: string
  readonly selected: string[]
  readonly custom?: string
}

/** The complete answer batch for one call. */
export interface AnswerBatchLike {
  readonly answers: AnswerItemLike[]
}

/** Everything the card renderer and long-poll need, resolved once. */
export interface QuestionCardPlan {
  readonly callId: string
  readonly sessionId: string
  readonly cwd: string
  readonly questionId: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options: readonly QuestionOptionLike[]
}

/** The subset of the notify options the card path reads (kept narrow for tests). */
export interface QuestionCardConfig {
  readonly enabled: boolean
  readonly notifyOnQuestion: boolean
  readonly questionCard: boolean
  readonly relayUrl: string
  readonly sharedKey: string
  readonly questionDelayMs: number
  readonly questionCardMaxOptions: number
  readonly cardPollWaitSeconds: number
  readonly cardTimeoutMs: number
  readonly questionCardReceipt: string
  /** session id glob 排除表（只支持 *）；命中则不推卡，交回下游（渠道自带卡片）。 */
  readonly questionCardSkipSessions?: readonly string[]
  readonly deviceLabel: string
  readonly dryRun: boolean
}

/**
 * Match one session id against a glob list. Only `*` is a wildcard, the whole
 * string is anchored, and comparison is case-sensitive — same shape as the
 * approval policy's `sessions` filter.
 */
export function matchesSessionGlob(sessionId: string, patterns: readonly string[] | undefined): boolean {
  if (!Array.isArray(patterns) || patterns.length === 0 || sessionId === '') return false
  return patterns.some(pattern => {
    if (typeof pattern !== 'string' || pattern === '') return false
    const escaped = pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*')
    try {
      return new RegExp(`^(?:${escaped})$`).test(sessionId)
    } catch {
      return false
    }
  })
}

/**
 * Decide whether one request can be answered by buttons.
 *
 * The answer batch must name every question of the call, and one button can
 * only express one selected label, so a card is only offered for a
 * single-question, single-select request with a live call id.
 */
export function planQuestionCard(request: QuestionRequestLike, maxOptions: number): QuestionCardPlan | undefined {
  const questions = request?.questions
  if (!Array.isArray(questions) || questions.length !== 1) return undefined
  const question = questions[0]
  if (!question || typeof question.question !== 'string' || question.question.trim() === '') return undefined
  if (question.intent !== undefined) return undefined
  if (question.multiSelect === true) return undefined
  const options = Array.isArray(question.options)
    ? question.options.filter((option: unknown): option is QuestionOptionLike => !!option && typeof (option as QuestionOptionLike).label === 'string' && (option as QuestionOptionLike).label.trim() !== '')
    : []
  if (options.length === 0 || options.length > Math.max(1, maxOptions)) return undefined
  if (request.wait?.timed === true) return undefined
  const callId = typeof request.wait?.callId === 'string' ? request.wait.callId.trim() : ''
  if (callId === '') return undefined
  const sessionId = String(request.agent?.id ?? '').trim()
  if (sessionId === '') return undefined
  return {
    callId,
    sessionId,
    cwd: request.agent?.session?.header?.cwd ?? '',
    questionId: question.id,
    question: question.question,
    ...(typeof question.detail === 'string' && question.detail.trim() !== '' ? { detail: question.detail } : {}),
    ...(typeof question.header === 'string' && question.header.trim() !== '' ? { header: question.header } : {}),
    options,
  }
}

/** Collapse to one line and cut at `limit` characters. */
function oneLine(value: unknown, limit: number): string {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${[...flat].slice(0, Math.max(0, limit - 1)).join('')}…`
}

/** Inputs for the markdown body the relay forwards to QQ. */
export interface QuestionCardInput {
  readonly sessionId: string
  readonly cwd?: string
  readonly device?: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options: readonly QuestionOptionLike[]
  readonly sessionUrl?: string
}

/**
 * Render the card body.
 *
 * Blank lines separate paragraphs because QQ markdown does not turn a single
 * newline into a line break. The options are numbered so the full label and
 * its explanation stay readable even when a button label is clipped; the
 * buttons themselves are added by the relay.
 */
export function renderQuestionCard(input: QuestionCardInput): string {
  const lines: string[] = ['❓ **需要你回答**', '']
  const shortId = String(input.sessionId).replace(/^session-/, '').slice(0, 8)
  if (input.device) lines.push('设备: ' + oneLine(input.device, 40))
  lines.push('会话: ' + shortId)
  if (input.cwd) lines.push('目录: ' + oneLine(input.cwd, 80))
  lines.push('')
  const header = oneLine(input.header, 40)
  if (header) lines.push('**' + header + '**', '')
  lines.push('**' + oneLine(input.question, 300) + '**')
  const detail = oneLine(input.detail, 240)
  if (detail) lines.push('', '补充: ' + detail)
  lines.push('')
  const numbered = input.options.map((option, index) => {
    const description = oneLine(option.description, 80)
    return `${String(index + 1)}. ${oneLine(option.label, 40)}${description ? ' — ' + description : ''}`
  })
  lines.push(numbered.join('\n'))
  lines.push('')
  lines.push('点下方按钮直接回答；其它选项或自定义答案请到网页处理。')
  const url = typeof input.sessionUrl === 'string' ? input.sessionUrl.trim() : ''
  if (url !== '') lines.push('', '[跳转至会话](' + url + ')')
  return lines.join('\n')
}

/** One relay long-poll result. */
export type QuestionRelayState =
  | { readonly state: 'pending' }
  | { readonly state: 'clicked'; readonly choice: string }
  | { readonly state: 'closed'; readonly reason?: string; readonly outcome?: string }

/** The relay client slice the answerer needs (injectable for tests). */
export interface QuestionRelayClient {
  create(input: { askId: string; markdown: string; choices: readonly string[]; device?: string }): Promise<void>
  wait(askId: string, waitSeconds: number, signal?: AbortSignal): Promise<QuestionRelayState>
  settle(askId: string, body: { outcome: 'answered' | 'ignored'; reason?: string; receipt?: string }): Promise<void>
}

/**
 * Build the HTTP client for the relay's card endpoints.
 *
 * The question card reuses the approval relay: `baseUrl` ends in `/approval`,
 * and the same shared key (or the relay's Gotify client token) authenticates.
 */
export function createQuestionRelayClient(options: {
  baseUrl: string
  key: string
  timeoutMs: number
  fetchImpl?: typeof fetch
}): QuestionRelayClient {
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
      await call('', { method: 'POST', body: JSON.stringify(input) })
    },
    async wait(askId, waitSeconds, signal) {
      const response = await call('/' + encodeURIComponent(askId) + '?wait=' + waitSeconds, { method: 'GET' }, signal)
      const body = await response.json().catch(() => ({})) as { state?: unknown; choice?: unknown; reason?: unknown; outcome?: unknown }
      if (body.state === 'clicked') {
        return { state: 'clicked', choice: String(body.choice ?? '') }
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
      await call('/' + encodeURIComponent(askId) + '/settle', {
        method: 'POST',
        body: JSON.stringify({
          outcome: body.outcome,
          ...(body.reason === undefined ? {} : { reason: body.reason }),
          ...(body.receipt === undefined ? {} : { receipt: body.receipt }),
        }),
      })
    },
  }
}

/** Logger shape the answerer writes through. */
export interface QuestionCardLogger {
  info(format: unknown, ...param: unknown[]): void
  warn(format: unknown, ...param: unknown[]): void
}

/** Everything the answerer needs; injectable so the race is unit-testable. */
export interface QuestionCardAnswererDeps {
  config: () => QuestionCardConfig
  relay: (cfg: QuestionCardConfig) => QuestionRelayClient | undefined
  sessionUrl?: (sessionId: string) => string | undefined
  /** Called when the request is claimed for a card (suppresses the text push). */
  onClaim?: (callId: string) => void
  /** Text notification used when the card cannot be delivered. */
  onFallback?: (plan: QuestionCardPlan) => void
  log?: QuestionCardLogger
  sleep?: (ms: number) => Promise<void>
  randomId?: () => string
}

/** Generate a 128-bit ask id (hex) — matches the relay's validation. */
export function randomAskId(): string {
  return randomBytes(16).toString('hex')
}

/** Fill the optional receipt template, which may reference `{label}`. */
export function renderReceipt(template: string, label: string): string | undefined {
  const text = typeof template === 'string' ? template.trim() : ''
  if (text === '') return undefined
  return text.replace(/\{label\}/g, label)
}

/** What the card task races against the browser answerer. */
type CardOutcome =
  | { readonly kind: 'clicked'; readonly index: number }
  | { readonly kind: 'none' }
  | { readonly kind: 'fallback' }

/** How long a transient long-poll failure backs off before retrying. */
const POLL_RETRY_MS = 500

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
export function createQuestionCardAnswerer(deps: QuestionCardAnswererDeps) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  return async function answerer(
    request: QuestionRequestLike,
    next: () => Promise<AnswerBatchLike>,
  ): Promise<AnswerBatchLike> {
    const cfg = deps.config()
    if (!cfg.enabled || !cfg.notifyOnQuestion || !cfg.questionCard) return next()
    const plan = planQuestionCard(request, cfg.questionCardMaxOptions)
    if (!plan) return next()
    // 渠道自带问答卡的会话（例如 QQ 渠道的 qq-* 会话）排除在 relay 卡片之外。
    if (matchesSessionGlob(plan.sessionId, cfg.questionCardSkipSessions)) return next()
    const relay = deps.relay(cfg)
    if (!relay) return next()

    deps.onClaim?.(plan.callId)
    const downstream = next()
    const controller = new AbortController()
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal
    const askId = (deps.randomId ?? randomAskId)()

    const card = (async (): Promise<CardOutcome> => {
      await sleep(Math.max(0, Number(cfg.questionDelayMs) || 0))
      if (signal.aborted) return { kind: 'none' }
      const markdown = renderQuestionCard({
        sessionId: plan.sessionId,
        cwd: plan.cwd,
        device: cfg.deviceLabel,
        question: plan.question,
        detail: plan.detail,
        header: plan.header,
        options: plan.options,
        sessionUrl: deps.sessionUrl?.(plan.sessionId),
      })
      if (cfg.dryRun) {
        deps.log?.info(
          `dsh-notify: dryRun, would send question card ${JSON.stringify({ askId, choices: plan.options.map((option) => option.label) })}`,
        )
        return { kind: 'fallback' }
      }

      let created = false
      let clicked = false
      try {
        await relay.create({
          askId,
          markdown,
          choices: plan.options.map((option) => option.label),
          device: cfg.deviceLabel,
        })
        created = true
        for (;;) {
          if (signal.aborted) return { kind: 'none' }
          try {
            const state = await relay.wait(askId, cfg.cardPollWaitSeconds, signal)
            if (state.state === 'clicked') {
              const index = Number(state.choice)
              if (!Number.isInteger(index) || index < 0 || index >= plan.options.length) return { kind: 'none' }
              clicked = true
              const receipt = renderReceipt(cfg.questionCardReceipt, plan.options[index]?.label ?? '')
              await relay.settle(askId, { outcome: 'answered', ...(receipt === undefined ? {} : { receipt }) }).catch(() => {})
              return { kind: 'clicked', index }
            }
            if (state.state === 'closed') return { kind: 'none' }
          } catch {
            // A transient poll failure does not end the wait: the card is still
            // up and the click still matters. Back off and poll again.
            await sleep(POLL_RETRY_MS)
          }
        }
      } catch (error) {
        deps.log?.warn(`dsh-notify: question card send failed: ${String((error as Error)?.message ?? error)}`)
        return { kind: 'fallback' }
      } finally {
        if (created && !clicked) {
          await relay.settle(askId, { outcome: 'ignored', reason: 'answered-elsewhere' }).catch(() => {})
        }
      }
    })().catch((error) => {
      // The card task can lose the race before its own try/catch; never leave an
      // unhandled rejection behind when the browser answers first.
      deps.log?.warn(`dsh-notify: question card task failed: ${String((error as Error)?.message ?? error)}`)
      return { kind: 'none' } as CardOutcome
    })

    const browser = downstream.then(
      (answer) => ({ kind: 'answer' as const, answer }),
      (error) => ({ kind: 'error' as const, error }),
    )
    const winner = await Promise.race([browser, card])
    controller.abort()

    if (winner.kind === 'answer') return winner.answer
    if (winner.kind === 'error') throw winner.error
    if (winner.kind === 'clicked') {
      return { answers: [{ id: plan.questionId, selected: [plan.options[winner.index]?.label ?? ''] }] }
    }
    if (winner.kind === 'fallback') deps.onFallback?.(plan)
    return downstream
  }
}
