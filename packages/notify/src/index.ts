/**
 * `dsh-utils` notify component: push a message through a Gotify gateway when a
 * session finishes a turn, or when the agent is blocked on an approval or a
 * question.
 *
 * The gateway is addressed by URL, so the component works from any machine that
 * can reach it over the internet: one device token, one app token, no local
 * NapCat/OneBot service required. Every message carries the sending device's
 * name so multiple machines sharing one gateway stay distinguishable.
 *
 * Wiring (all read from the session log, never from a waterfall the root
 * context cannot receive):
 *
 *   session/event    -> accumulate the finished turn's reason + final assistant text
 *   agent/status     -> the idle edge is the moment the whole task is done
 *   tool/call        -> ask_user_question / exit_plan_mode is the "parked waiting
 *                       for a human" signal, debounced; tool/result cancels it
 *   approval/asked   -> the agent is blocked on a yes/no decision, debounced;
 *                       approval/decided (auto-decided) cancels it
 *
 * Delivery is plain `fetch` to `POST {gotifyUrl}/message`; no WebSocket, no
 * heartbeat, no extra dependency. The legacy OneBot path is kept for
 * compatibility but Gotify is the default outlet.
 *
 * The bundle mounts this component under the entry id `dsh-notify`
 * (`dsh-utils/notify`); that entry id is also its settings namespace, so the
 * browser half renders a live configuration page for it. Every Config field is
 * volatile: the component re-reads the values on each event, so a save in the
 * settings page takes effect without a restart.
 *
 * Ported from `@local/dsh-plugin-qq-notify` 0.2.0 — same
 * `DSH_QQ_NOTIFY_*` overrides for non-secret fields and the same delivery
 * semantics — with the settings schema, live config reads, and the
 * `dsh-utils` bundle wiring added. The message body is deliberately **not**
 * configurable: every notification uses the fixed templates below. Every
 * message ends with a `跳转至会话` link when the `dsh-remote` row exposes a
 * usable `publicUrl` (the reverse-proxy entry publishes the UI).
 *
 * The first line is the title — `[DSH] 设备 · 目录 · 会话名 · 状态` — and the
 * body only carries content: on the Gotify outlet it is markdown (bold bullet
 * labels, the assistant reply as a blockquote, the link as `[跳转至会话](url)`,
 * since the gateway relays QQ `msg_type=2`); the legacy OneBot outlet keeps the
 * undecorated plain templates. An over-budget reply is condensed into one
 * sentence by the host model (`ctx.llm`) before rendering, and every failure
 * falls back to the plain cut. `gotifyToken`
 * is the one deliberate exception: an explicit write-only secret
 * (`role('secret')`), never expanded from the environment.
 *
 * @module dsh-utils/notify
 */

import { appendFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import z from '@deepseek-ai/schemastery'
import { needsSummary, summarizeReply, type LlmRuntime, type ModelRoute } from './summarize.js'
import { needsTranslation, translateToChinese } from './translate.js'
import {
  createAnswerer as createApprovalAnswerer,
  createRelayClient as createApprovalRelayClient,
  resolveApprovalOptions,
  type ApprovalOptions,
  type ApprovalPolicyInfo,
  type Logger as ApprovalLogger,
} from './approval-card.js'
import {
  createQuestionCardAnswerer,
  createQuestionRelayClient,
  type QuestionCardConfig,
  type QuestionCardPlan,
  type QuestionRelayClient,
} from './question-card.js'

export const name = 'dsh-notify'

/** Turn-end reasons a deployment may subscribe to. */
export const NOTIFY_REASONS = ['completed', 'error', 'aborted', 'blocked'] as const
export type NotifyReason = (typeof NOTIFY_REASONS)[number]

/** One delivery target: an independent gateway credential / series. */
export interface NotifyTarget {
  readonly name: string
  readonly url: string
  readonly token: string
  readonly priority: number
  readonly devices: readonly string[]
}

/** Defaults applied when a Config field or an environment override is absent. */
const DEFAULTS = {
  enabled: true,
  /** 'gotify' = 统一网关（每个系列一把 token，公网可达）；'onebot' = 历史直连，保留兼容。 */
  transport: 'gotify',
  endpoint: 'http://127.0.0.1:3000',
  token: '',
  targetType: 'private',
  targetId: '',
  /** transport=gotify 时使用；targets 非空时作为默认目标的兜底。 */
  gotifyUrl: '',
  gotifyToken: '',
  gotifyPriority: 3,
  /** 追加到每个 Gotify 请求上的头（反代 Basic Auth、自定义路由等）。 */
  gotifyHeaders: {} as Record<string, string>,
  /** 多目标：每个目标是一把独立的网关凭据/系列；devices 非空时只有命中的设备才投递。 */
  targets: [] as readonly NotifyTarget[],
  /** 设备标识：默认取主机名；deviceLabel 是给人看的名字（默认同 deviceName）。 */
  deviceName: '',
  deviceLabel: '',
  /** 是否把设备名加到 Gotify 标题前缀（正文本就能带 {device}）。 */
  deviceInTitle: false,
  notifyOnReasons: ['completed', 'error', 'aborted'] as readonly NotifyReason[],
  notifyOnApproval: true,
  notifyOnQuestion: true,
  /** 提问/审批先等这么久；期间若拿到结果（人已在 UI 回答/策略已自动裁决）就取消推送。 */
  questionDelayMs: 2500,
  approvalDelayMs: 3000,
  /** 单题单选的提问默认推成可点按钮的 QQ 卡片（需要 relay；不可用时回退文本）。 */
  questionCard: true,
  questionCardMaxOptions: 6,
  questionCardReceipt: '',
  /** session id（glob，只支持 *）排除表：命中的会话不推提问卡（例如 QQ 渠道自带内联卡片）。 */
  questionCardSkipSessions: [] as readonly string[],
  /** QQ relay, shared by the approval card and the question card. */
  relayUrl: '',
  sharedKey: '',
  approvalCard: false,
  sendDelayMs: 1200,
  cardPollWaitSeconds: 25,
  cardTimeoutMs: 10000,
  approvalIncludeSubagents: true,
  allowReceipt: '',
  denyReceipt: '',
  translateEnglish: true,
  translateTimeoutMs: 4000,
  translateProvider: '',
  translateModel: '',
  includeSubagents: false,
  summaryChars: 120,
  /** 回复超预算时让宿主模型压成一句；失败回退纯截断。 */
  summarize: true,
  summaryProvider: '',
  summaryModel: '',
  summaryTimeoutMs: 4000,
  timeoutMs: 8000,
  /** 默认只记日志不发消息：确认配置无误后再关。 */
  dryRun: true,
  traceFile: '',
} as const

/** Environment overrides, so a deployment can inject secrets without editing the patch. */
const ENV = {
  endpoint: 'DSH_QQ_NOTIFY_URL',
  token: 'DSH_QQ_NOTIFY_TOKEN',
  targetType: 'DSH_QQ_NOTIFY_TARGET_TYPE',
  targetId: 'DSH_QQ_NOTIFY_TARGET_ID',
  gotifyUrl: 'DSH_QQ_NOTIFY_GOTIFY_URL',
  deviceName: 'DSH_QQ_NOTIFY_DEVICE',
  deviceLabel: 'DSH_QQ_NOTIFY_DEVICE_LABEL',
  targets: 'DSH_QQ_NOTIFY_TARGETS',
  gotifyHeaders: 'DSH_QQ_NOTIFY_GOTIFY_HEADERS',
} as const

/** Values that must be parsed as JSON when they come from the environment. */
const ENV_JSON: ReadonlySet<string> = new Set(['targets', 'gotifyHeaders'])

/**
 * Settings-page schema. Every key is volatile: the Loader hands `apply` live
 * references and the component re-reads them on use, so the configuration page
 * writes take effect immediately.
 */
export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled).description('Master switch for this device.').volatile(),
  transport: z.union(['gotify', 'onebot']).default(DEFAULTS.transport).description('Delivery outlet; onebot is legacy.').volatile(),
  endpoint: z.string().default(DEFAULTS.endpoint).description('Legacy OneBot HTTP endpoint.').volatile(),
  token: z.string().default(DEFAULTS.token).description('Legacy OneBot access token.').volatile(),
  targetType: z.union(['private', 'group']).default(DEFAULTS.targetType).description('Legacy OneBot recipient kind.').volatile(),
  targetId: z.string().default(DEFAULTS.targetId).description('Legacy OneBot recipient id.').volatile(),
  gotifyUrl: z.string().default(DEFAULTS.gotifyUrl).description('Gotify gateway base URL.').volatile(),
  // Empty means unset: the transform keeps a blank token out of the resolved
  // config, so the settings redaction sidecar reports "not configured" instead
  // of treating the schema's empty-string default as a filled-in secret.
  gotifyToken: z.transform(z.string(), (value: string) => value.trim() === '' ? undefined : value).role('secret').description('Gotify application token. Write-only secret: editable in settings, never returned to the browser; configure it explicitly (no env interpolation).').volatile(),
  gotifyPriority: z.natural().default(DEFAULTS.gotifyPriority).description('Default message priority.').volatile(),
  gotifyHeaders: z.any().default({}).description('Extra request headers for the gateway.').volatile(),
  targets: z.any().default([]).description('Multiple gateway targets; supports ${ENV} in url/token and urlEnv/tokenEnv.').volatile(),
  deviceName: z.string().default(DEFAULTS.deviceName).description('Device identity; empty = hostname.').volatile(),
  deviceLabel: z.string().default(DEFAULTS.deviceLabel).description('Human-readable device name for {device}.').volatile(),
  deviceInTitle: z.boolean().default(DEFAULTS.deviceInTitle).description('Prefix the Gotify title with the device label.').volatile(),
  notifyOnReasons: z.array(z.union(NOTIFY_REASONS)).default([...DEFAULTS.notifyOnReasons]).description('Turn-end reasons that notify.').volatile(),
  notifyOnApproval: z.boolean().default(DEFAULTS.notifyOnApproval).description('Notify when an approval decision is pending.').volatile(),
  notifyOnQuestion: z.boolean().default(DEFAULTS.notifyOnQuestion).description('Notify when a question is waiting for you.').volatile(),
  questionDelayMs: z.natural().default(DEFAULTS.questionDelayMs).description('Question debounce; an answer inside it suppresses the push.').volatile(),
  // -- QQ relay: one set of coordinates for both card types --
  relayUrl: z.string().default(DEFAULTS.relayUrl).description('Relay approval base URL, ending in /approval; supports ${ENV}.').volatile(),
  sharedKey: z.transform(z.string(), (value: string) => value.trim() === '' ? undefined : value).role('secret').description('Shared key for the relay card endpoints (approval and question). Write-only secret: editable in settings, never returned to the browser; no env interpolation.').volatile(),
  // -- approval cards --
  approvalCard: z.boolean().default(DEFAULTS.approvalCard).description('Mirror a pending approval to QQ as a card with allow/deny buttons; a click answers the waterfall.').volatile(),
  sendDelayMs: z.natural().default(DEFAULTS.sendDelayMs).description('Approval-card debounce: an automatic decision inside it sends no card.').volatile(),
  approvalIncludeSubagents: z.boolean().default(DEFAULTS.approvalIncludeSubagents).description('Also mirror approvals raised by subagent sessions.').volatile(),
  allowReceipt: z.string().default(DEFAULTS.allowReceipt).description('Passive reply after an allow click; empty = silent.').volatile(),
  denyReceipt: z.string().default(DEFAULTS.denyReceipt).description('Passive reply after a deny click; empty = silent.').volatile(),
  translateEnglish: z.boolean().default(DEFAULTS.translateEnglish).description('Translate English approval reasons to Chinese via the host model before rendering the card.').volatile(),
  translateTimeoutMs: z.natural().min(200).default(DEFAULTS.translateTimeoutMs).description('Translation budget; on timeout the original English is kept.').volatile(),
  translateProvider: z.string().default(DEFAULTS.translateProvider).description('Provider override for translation; empty = the host agentDefaultModel route.').volatile(),
  translateModel: z.string().default(DEFAULTS.translateModel).description('Model override for translation; empty = the host agentDefaultModel route.').volatile(),
  // -- question cards --
  questionCard: z.boolean().default(DEFAULTS.questionCard).description('Mirror a single-select question as a QQ card with one button per option; needs relayUrl and sharedKey.').volatile(),
  questionCardMaxOptions: z.natural().min(1).max(9).default(DEFAULTS.questionCardMaxOptions).description('Largest option list still carded; 9 fits three QQ keyboard rows.').volatile(),
  questionCardReceipt: z.string().default(DEFAULTS.questionCardReceipt).description('Passive reply after a click; {label} expands to the chosen option. Empty = silent.').volatile(),
  questionCardSkipSessions: z.array(z.string()).default([...DEFAULTS.questionCardSkipSessions]).description('Session ids (glob, only * is a wildcard) whose questions must NOT be sent as cards — e.g. ["qq-*"] for channel sessions that render their own inline card.').volatile(),
  cardPollWaitSeconds: z.natural().min(1).max(30).default(DEFAULTS.cardPollWaitSeconds).description('Long-poll window while waiting for a card click.').volatile(),
  cardTimeoutMs: z.natural().min(500).default(DEFAULTS.cardTimeoutMs).description('Single relay HTTP timeout for both card types.').volatile(),
  approvalDelayMs: z.natural().default(DEFAULTS.approvalDelayMs).description('Approval debounce; an automatic decision inside it suppresses the push.').volatile(),
  includeSubagents: z.boolean().default(DEFAULTS.includeSubagents).description('Also notify sessions whose header.origin is subagent.').volatile(),
  summaryChars: z.natural().default(DEFAULTS.summaryChars).description('Plain-text budget for {reply}.').volatile(),
  summarize: z.boolean().default(DEFAULTS.summarize).description('Condense an over-budget {reply} with the host model; a failure keeps the plain cut.').volatile(),
  summaryProvider: z.string().default(DEFAULTS.summaryProvider).description('Provider override for the summary call; empty = the host agentDefaultModel route.').volatile(),
  summaryModel: z.string().default(DEFAULTS.summaryModel).description('Model override for the summary call; empty = the host agentDefaultModel route.').volatile(),
  summaryTimeoutMs: z.natural().min(200).default(DEFAULTS.summaryTimeoutMs).description('Budget for one summary completion.').volatile(),
  timeoutMs: z.natural().min(100).default(DEFAULTS.timeoutMs).description('Single HTTP timeout; one retry follows.').volatile(),
  dryRun: z.boolean().default(DEFAULTS.dryRun).description('Log the payload instead of sending it.').volatile(),
  traceFile: z.string().default(DEFAULTS.traceFile).description('Optional JSONL diagnostics file.').volatile(),
})

/** Volatile Config fields arrive as live references; `.get()` snapshots. */
interface VolatileRef<T> {
  get(): T
}

/** One setting as the Loader supplies it: a live reference, or a plain value in tests. */
type MaybeRef<T> = T | VolatileRef<T>

/** The runtime shape `apply` receives (every field volatile, every field optional). */
export interface NotifyConfig {
  readonly enabled?: MaybeRef<boolean>
  readonly transport?: MaybeRef<string>
  readonly endpoint?: MaybeRef<string>
  readonly token?: MaybeRef<string>
  readonly targetType?: MaybeRef<string>
  readonly targetId?: MaybeRef<string>
  readonly gotifyUrl?: MaybeRef<string>
  readonly gotifyToken?: MaybeRef<string>
  readonly gotifyPriority?: MaybeRef<number>
  readonly gotifyHeaders?: MaybeRef<unknown>
  readonly targets?: MaybeRef<unknown>
  readonly deviceName?: MaybeRef<string>
  readonly deviceLabel?: MaybeRef<string>
  readonly deviceInTitle?: MaybeRef<boolean>
  readonly notifyOnReasons?: MaybeRef<readonly string[]>
  readonly notifyOnApproval?: MaybeRef<boolean>
  readonly notifyOnQuestion?: MaybeRef<boolean>
  readonly questionDelayMs?: MaybeRef<number>
  readonly relayUrl?: MaybeRef<string>
  readonly sharedKey?: MaybeRef<string>
  readonly approvalCard?: MaybeRef<boolean>
  readonly sendDelayMs?: MaybeRef<number>
  readonly approvalIncludeSubagents?: MaybeRef<boolean>
  readonly allowReceipt?: MaybeRef<string>
  readonly denyReceipt?: MaybeRef<string>
  readonly translateEnglish?: MaybeRef<boolean>
  readonly translateTimeoutMs?: MaybeRef<number>
  readonly translateProvider?: MaybeRef<string>
  readonly translateModel?: MaybeRef<string>
  readonly cardPollWaitSeconds?: MaybeRef<number>
  readonly cardTimeoutMs?: MaybeRef<number>
  readonly questionCard?: MaybeRef<boolean>
  readonly questionCardMaxOptions?: MaybeRef<number>
  readonly questionCardReceipt?: MaybeRef<string>
  readonly questionCardSkipSessions?: MaybeRef<readonly string[]>
  readonly approvalDelayMs?: MaybeRef<number>
  readonly includeSubagents?: MaybeRef<boolean>
  readonly summaryChars?: MaybeRef<number>
  readonly summarize?: MaybeRef<boolean>
  readonly summaryProvider?: MaybeRef<string>
  readonly summaryModel?: MaybeRef<string>
  readonly summaryTimeoutMs?: MaybeRef<number>
  readonly timeoutMs?: MaybeRef<number>
  readonly dryRun?: MaybeRef<boolean>
  readonly traceFile?: MaybeRef<string>
}

/** Normalized options with every default applied. */
interface Options extends ApprovalOptions {
  enabled: boolean
  transport: 'gotify' | 'onebot'
  endpoint: string
  token: string
  targetType: 'private' | 'group'
  targetId: string
  gotifyUrl: string
  gotifyToken: string
  gotifyPriority: number
  gotifyHeaders: Readonly<Record<string, string>>
  targets: readonly NotifyTarget[]
  deviceName: string
  deviceInTitle: boolean
  notifyOnReasons: readonly NotifyReason[]
  notifyOnApproval: boolean
  notifyOnQuestion: boolean
  questionDelayMs: number
  questionCard: boolean
  questionCardMaxOptions: number
  questionCardReceipt: string
  questionCardSkipSessions: readonly string[]
  approvalDelayMs: number
  includeSubagents: boolean
  summaryChars: number
  summarize: boolean
  summaryProvider: string
  summaryModel: string
  summaryTimeoutMs: number
  timeoutMs: number
  traceFile: string
}

/** Reading a Loader volatile reference, or a plain value, as one concrete value. */
function unwrap<T>(value: MaybeRef<T> | undefined): T | undefined {
  if (value !== null && typeof value === 'object' && typeof (value as VolatileRef<T>).get === 'function') {
    return (value as VolatileRef<T>).get()
  }
  return value as T | undefined
}

/** A trimmed non-empty string, or the fallback. */
function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/** Read one environment variable, trimmed; unset or blank yields ''. */
function envValue(name: string): string {
  const found = process.env[name]
  return typeof found === 'string' ? found.trim() : ''
}

/**
 * Expand `${NAME}` and `${NAME:-fallback}` references against the process
 * environment, so a deployment can keep gateway secrets outside the patch file.
 * An unset or blank variable expands to the fallback (or to ''), leaving the
 * target without a token instead of sending the literal reference.
 */
export function expandEnv(value: unknown): string {
  return String(value ?? '').replace(/\${([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?}/g, (_whole, name: string, fallback?: string) => {
    const found = envValue(name)
    return found !== '' ? found : (fallback ?? '')
  })
}

/** CJK punctuation an IME substitutes for the ASCII punctuation a token needs. */
const CJK_PUNCTUATION: Readonly<Record<string, string>> = {
  '。': '.',
  '、': ',',
  '，': ',',
  '：': ':',
  '；': ';',
  '！': '!',
  '？': '?',
  '（': '(',
  '）': ')',
  '【': '[',
  '】': ']',
  '《': '<',
  '》': '>',
  '～': '~',
  '－': '-',
  '＿': '_',
  '　': ' ',
}

/** Zero-width characters and BOMs that survive a copy-paste into the settings page. */
const INVISIBLE_CHARS = /[\u200B-\u200D\u2060\uFEFF]/g

/** The gateway issues lower-case `gtfya.` (application) and `gtfyc.` (client) tokens. */
const TOKEN_SCHEME = /^(gtfya|gtfyc)(\.?)([\s\S]+)$/i

/** One repaired token plus a human-readable list of what was changed. */
export interface TokenRepair {
  readonly value: string
  readonly notes: readonly string[]
  readonly changed: boolean
}

/**
 * Repair a pasted token before it reaches an HTTP header.
 *
 * A full-width character (`。` left by a Chinese IME, `（`, `：`, …) cannot be
 * encoded into a header at all: `fetch` throws `Cannot convert argument to a
 * ByteString` before a single byte leaves the process, so every notification
 * fails and only the server log explains why. Gateway tokens are ASCII, so this
 * trims, drops invisible characters and wrapping quotes, converts full-width
 * ASCII and CJK punctuation to their ASCII form, removes inner whitespace, and
 * restores the scheme prefix (`gtfya` / `gtfyc`) to its canonical lower-case
 * form with its separator dot. Whatever is still outside printable ASCII is
 * reported by {@link tokenProblem} so delivery can skip that target with a
 * clear warning instead of failing inside `fetch`.
 */
export function normalizeToken(raw: unknown): TokenRepair {
  const original = String(raw ?? '')
  const notes: string[] = []
  let value = original.trim()
  if (value !== original) notes.push('去掉首尾空白')

  const unquoted = value.replace(/^(['"`])([\s\S]*)\1$/, '$2')
  if (unquoted !== value) {
    notes.push('去掉包裹的引号')
    value = unquoted
  }

  const invisible = value.replace(INVISIBLE_CHARS, '')
  if (invisible !== value) {
    notes.push('去掉零宽字符')
    value = invisible
  }

  const halfwidth = invisible
    .replace(/[\uFF01-\uFF5E]/g, (char) => String.fromCharCode((char.codePointAt(0) ?? 0) - 0xFEE0))
    .replace(/[。、，：；！？（）【】《》～－＿　]/g, (char) => CJK_PUNCTUATION[char] ?? char)
  if (halfwidth !== invisible) notes.push('全角字符转半角')

  const compact = halfwidth.replace(/\s+/g, '')
  if (compact !== halfwidth) notes.push('去掉内部空白')

  let normalized = compact
  const scheme = TOKEN_SCHEME.exec(compact)
  if (scheme) {
    const prefix = scheme[1].toLowerCase()
    if (prefix !== scheme[1]) notes.push('前缀转小写')
    if (scheme[2] !== '.') notes.push('补上缺失的前缀点')
    normalized = `${prefix}.${scheme[3]}`
  }

  return { value: normalized, notes, changed: normalized !== original }
}

/**
 * The first reason this token cannot go into an HTTP header, or `undefined`
 * when it is printable ASCII. The position and code point are enough to fix the
 * paste without writing the secret itself into a log.
 */
export function tokenProblem(token: string): string | undefined {
  if (token === '') return '为空'
  for (const [index, char] of [...token].entries()) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x21 || code > 0x7e) {
      return `第 ${index + 1} 个字符是 U+${code.toString(16).toUpperCase().padStart(4, '0')}，不是可打印 ASCII`
    }
  }
  return undefined
}

/** A finite number at or above `minimum`, or the fallback. */
function num(value: unknown, fallback: number, minimum = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback
}

/** A boolean, accepting the YAML/env spellings `'true'` / `'false'`. */
function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

/** The OS hostname, or 'unknown' when the platform refuses. */
function safeHostname(): string {
  try {
    return hostname() || 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Keep only string/number request headers; ignore everything else. */
export function normalizeHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== 'string' || key.trim() === '') continue
    if (typeof value !== 'string' && typeof value !== 'number') continue
    out[key.trim()] = expandEnv(value)
  }
  return out
}

/**
 * Normalize `targets` into a predictable list; bad entries are dropped.
 * A target with only one of url/token is kept so delivery can warn about the
 * exact target name instead of silently disappearing.
 */
export function normalizeTargets(raw: unknown, fallbackPriority = 3): NotifyTarget[] {
  if (!Array.isArray(raw)) return []
  const out: NotifyTarget[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    let url = typeof record.url === 'string' ? expandEnv(record.url).trim() : ''
    let token = typeof record.token === 'string' ? expandEnv(record.token).trim() : ''
    // `urlEnv` / `tokenEnv` name the variable outright; they win over the
    // literal reference form and keep per-target secrets out of the patch file.
    if (typeof record.urlEnv === 'string' && record.urlEnv.trim() !== '') url = envValue(record.urlEnv.trim())
    if (typeof record.tokenEnv === 'string' && record.tokenEnv.trim() !== '') token = envValue(record.tokenEnv.trim())
    if (!url && !token) continue
    out.push({
      name: typeof record.name === 'string' && record.name.trim() !== ''
        ? record.name.trim()
        : `target-${out.length + 1}`,
      url,
      token,
      priority: Number.isFinite(record.priority) ? Number(record.priority) : fallbackPriority,
      devices: Array.isArray(record.devices)
        ? record.devices.filter((device): device is string => typeof device === 'string' && device.trim() !== '').map((device) => device.trim())
        : [],
    })
  }
  return out
}

/** A target with no `devices` list applies everywhere; otherwise match name or label. */
export function targetMatchesDevice(target: NotifyTarget, cfg: Pick<Options, 'deviceName' | 'deviceLabel'>): boolean {
  if (!target || !Array.isArray(target.devices) || target.devices.length === 0) return true
  return target.devices.includes(cfg.deviceName) || target.devices.includes(cfg.deviceLabel)
}

/**
 * Resolve the live Config into one concrete option set: defaults, then the
 * settings values, then the environment overrides (so a deployment can keep
 * secrets out of the patch file).
 */
export function normalizeOptions(config: NotifyConfig | undefined): Options {
  const value = <T>(key: keyof NotifyConfig): T | undefined => unwrap<T>(config?.[key] as MaybeRef<T> | undefined)
  const options: Options = {
    // QQ card fields (approval + question) normalize through the card module so
    // the row config has exactly one set of relay coordinates.
    ...resolveApprovalOptions({
      approvalCard: value<boolean>('approvalCard'),
      relayUrl: value<string>('relayUrl'),
      sharedKey: value<string>('sharedKey'),
      sendDelayMs: value<number>('sendDelayMs'),
      cardPollWaitSeconds: value<number>('cardPollWaitSeconds'),
      cardTimeoutMs: value<number>('cardTimeoutMs'),
      approvalIncludeSubagents: value<boolean>('approvalIncludeSubagents'),
      allowReceipt: value<string>('allowReceipt'),
      denyReceipt: value<string>('denyReceipt'),
      translateEnglish: value<boolean>('translateEnglish'),
      translateTimeoutMs: value<number>('translateTimeoutMs'),
      translateProvider: value<string>('translateProvider'),
      translateModel: value<string>('translateModel'),
    }),
    enabled: bool(value<boolean>('enabled'), DEFAULTS.enabled),
    transport: value<string>('transport') === 'onebot' ? 'onebot' : 'gotify',
    endpoint: str(expandEnv(value<string>('endpoint')), DEFAULTS.endpoint),
    token: str(expandEnv(value<string>('token')), DEFAULTS.token),
    targetType: value<string>('targetType') === 'group' ? 'group' : 'private',
    targetId: str(expandEnv(value<string>('targetId')), DEFAULTS.targetId),
    gotifyUrl: str(expandEnv(value<string>('gotifyUrl')), DEFAULTS.gotifyUrl),
    // Deliberately not expandEnv: the token is an explicit write-only secret.
    gotifyToken: str(value<string>('gotifyToken'), DEFAULTS.gotifyToken),
    gotifyPriority: num(value<number>('gotifyPriority'), DEFAULTS.gotifyPriority),
    gotifyHeaders: normalizeHeaders(value<unknown>('gotifyHeaders')),
    targets: normalizeTargets(value<unknown>('targets'), num(value<number>('gotifyPriority'), DEFAULTS.gotifyPriority)),
    deviceName: str(value<string>('deviceName')),
    deviceLabel: str(value<string>('deviceLabel')),
    deviceInTitle: bool(value<boolean>('deviceInTitle'), DEFAULTS.deviceInTitle),
    notifyOnReasons: reasonsOf(value<readonly string[]>('notifyOnReasons')),
    notifyOnApproval: bool(value<boolean>('notifyOnApproval'), DEFAULTS.notifyOnApproval),
    notifyOnQuestion: bool(value<boolean>('notifyOnQuestion'), DEFAULTS.notifyOnQuestion),
    questionDelayMs: num(value<number>('questionDelayMs'), DEFAULTS.questionDelayMs),
    questionCard: bool(value<boolean>('questionCard'), DEFAULTS.questionCard),
    questionCardMaxOptions: Math.min(9, Math.max(1, num(value<number>('questionCardMaxOptions'), DEFAULTS.questionCardMaxOptions, 1))),
    questionCardReceipt: str(value<string>('questionCardReceipt'), DEFAULTS.questionCardReceipt),
    questionCardSkipSessions: Array.isArray(value<unknown>('questionCardSkipSessions'))
      ? (value<unknown>('questionCardSkipSessions') as unknown[]).filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').map(entry => entry.trim())
      : [...DEFAULTS.questionCardSkipSessions],
    approvalDelayMs: num(value<number>('approvalDelayMs'), DEFAULTS.approvalDelayMs),
    includeSubagents: bool(value<boolean>('includeSubagents'), DEFAULTS.includeSubagents),
    summaryChars: num(value<number>('summaryChars'), DEFAULTS.summaryChars, 1),
    summarize: bool(value<boolean>('summarize'), DEFAULTS.summarize),
    summaryProvider: str(value<string>('summaryProvider'), DEFAULTS.summaryProvider),
    summaryModel: str(value<string>('summaryModel'), DEFAULTS.summaryModel),
    summaryTimeoutMs: num(value<number>('summaryTimeoutMs'), DEFAULTS.summaryTimeoutMs, 200),
    timeoutMs: num(value<number>('timeoutMs'), DEFAULTS.timeoutMs, 1),
    dryRun: bool(value<boolean>('dryRun'), DEFAULTS.dryRun),
    traceFile: str(value<string>('traceFile'), DEFAULTS.traceFile),
  }
  for (const [key, envKey] of Object.entries(ENV)) {
    const raw = process.env[envKey]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    if (ENV_JSON.has(key)) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (key === 'targets') options.targets = normalizeTargets(parsed, options.gotifyPriority)
        else options.gotifyHeaders = normalizeHeaders(parsed)
      } catch {
        // A malformed JSON env var must not stop the component; keep the YAML value.
      }
    } else if (key === 'targetType') {
      options.targetType = raw.trim() === 'group' ? 'group' : 'private'
    } else if (key === 'deviceName' || key === 'deviceLabel') {
      options[key] = raw.trim()
    } else {
      const target = key as keyof Options
      if (target === 'targets' || target === 'gotifyHeaders') continue
      ;(options as unknown as Record<string, string>)[target] = raw.trim()
    }
  }
  // Device identity: an empty value falls back to the OS hostname, which is
  // what makes notifications from several machines distinguishable.
  options.deviceName = options.deviceName || safeHostname()
  options.deviceLabel = options.deviceLabel || options.deviceName
  options.targets = options.targets.length > 0
    ? options.targets
    : [{
        name: 'default',
        url: options.gotifyUrl,
        token: options.gotifyToken,
        priority: options.gotifyPriority,
        devices: [],
      }]
  return options
}

/** Keep only known reasons; an empty list falls back to the defaults. */
function reasonsOf(raw: readonly string[] | undefined): readonly NotifyReason[] {
  const kept = Array.isArray(raw) ? raw.filter((reason): reason is NotifyReason => (NOTIFY_REASONS as readonly string[]).includes(reason)) : []
  return kept.length > 0 ? kept : DEFAULTS.notifyOnReasons
}

/** Join the text blocks of one assistant message. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: string; text?: unknown }).type === 'text') {
      const value = (block as { text?: unknown }).text
      if (typeof value === 'string' && value.trim() !== '') parts.push(value.trim())
    }
  }
  return parts.join('\n')
}

/** Flatten to one line and cut at `limit` characters (ellipsis included). */
function truncate(value: unknown, limit: number): string {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, Math.max(0, limit - 1))}…`
}

/**
 * Turn assistant Markdown into a short plain-text snippet for the gateway.
 *
 * Fenced code blocks are dropped entirely (they are long and unreadable once
 * flattened); inline code keeps its text; emphasis markers, headings, list
 * bullets, table pipes and HTML tags are removed. Single underscores are left
 * alone so `session_id` survives. The result is then cut at `limit`, preferring
 * a sentence boundary when one is reasonably close to the end.
 */
export function plain(text: unknown, limit = 120): string {
  let value = String(text ?? '').replace(/\r\n?/g, '\n')
  value = value.replace(/```[\s\S]*?```/g, ' ')
  value = value.replace(/```[\s\S]*$/g, ' ')
  value = value.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  value = value.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  value = value.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  value = value.replace(/^\s{0,3}>\s?/gm, '')
  value = value.replace(/^\s{0,3}[-*+]\s+/gm, '')
  value = value.replace(/^\s{0,3}\d+[.)]\s+/gm, '')
  // Markdown table rows: drop the whole row (two or more pipes) rather than
  // flattening cells into an unreadable "a b 1 2".
  value = value.replace(/^[^\n]*\|[^\n]*\|[^\n]*$/gm, ' ')
  value = value.replace(/\|/g, ' ')
  value = value.replace(/^\s*([-*_])\1{2,}\s*$/gm, ' ')
  value = value.replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
  value = value.replace(/(\*\*|__)(.*?)\1/g, '$2')
  value = value.replace(/~~(.*?)~~/g, '$1')
  value = value.replace(/(?<![\w*])\*(?=\S)([^*]*?)(?<=\S)\*(?![\w*])/g, '$1')
  // Underscore emphasis only when it is not inside an identifier (session_id).
  value = value.replace(/(?<![\w])_(?=\S)([^_]*?)(?<=\S)_(?![\w])/g, '$1')
  value = value.replace(/<[^>\n]{1,80}>/g, ' ')
  value = value.replace(/\s+/g, ' ').trim()
  if (value.length <= limit) return value
  const head = value.slice(0, limit)
  const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'),
    head.lastIndexOf('.'), head.lastIndexOf('!'), head.lastIndexOf('?'))
  const kept = cut >= Math.floor(limit * 0.6) ? head.slice(0, cut + 1) : head.slice(0, Math.max(0, limit - 1))
  return `${kept.trimEnd()}…`
}

/** Chinese labels for the four turn-end reasons. */
const REASON_LABEL: Readonly<Record<string, string>> = {
  completed: '完成',
  error: '出错',
  aborted: '被中止',
  blocked: '被阻塞',
}

/** The model-facing tool whose call means the task is parked waiting for a human. */
const ASK_USER_TOOL = 'ask_user_question'
/** Plan-mode exit also raises a review question through the unlogged channel. */
const EXIT_PLAN_TOOL = 'exit_plan_mode'

/** One question parsed out of an `ask_user_question` tool call. */
export interface ParsedQuestion {
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options: readonly string[]
}

/** Parse `ask_user_question` tool arguments defensively (older logs, odd providers). */
export function parseQuestions(raw: unknown): ParsedQuestion[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(String(raw ?? ''))
  } catch {
    return []
  }
  const list = (parsed as { questions?: unknown } | null)?.questions
  if (!Array.isArray(list)) return []
  const out: ParsedQuestion[] = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (typeof record.question !== 'string') continue
    out.push({
      question: record.question,
      ...(typeof record.detail === 'string' ? { detail: record.detail } : {}),
      ...(typeof record.header === 'string' ? { header: record.header } : {}),
      options: Array.isArray(record.options)
        ? record.options
            .filter((option): option is { label: string } => !!option && typeof option === 'object' && typeof (option as { label?: unknown }).label === 'string')
            .map((option) => option.label)
        : [],
    })
  }
  return out
}

/** Parse `exit_plan_mode` tool arguments into the reviewed plan text. */
export function parsePlan(raw: unknown): string | undefined {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? ''))
    const plan = (parsed as { plan?: unknown } | null)?.plan
    return typeof plan === 'string' ? plan : undefined
  } catch {
    return undefined
  }
}

/** Placeholder syntax: `{name}`. Unknown placeholders are left untouched. */
const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g

/**
 * Fill a template. A line left with nothing but its label (`目录: ` / `回复: `)
 * or an empty blockquote marker (`>`) is dropped, so one template serves every
 * outcome without hand-written conditionals.
 */
export function fill(template: string, values: Readonly<Record<string, unknown>>): string {
  return String(template)
    .replace(PLACEHOLDER, (whole, key: string) => (Object.hasOwn(values, key) ? String(values[key] ?? '') : whole))
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .filter((line) => !/^[^:：]*[:：]$/.test(line) && !/^>\s*$/.test(line))
    .join('\n')
    .trim()
}

/** Local date/time placeholders. */
function stamp(): { date: string; time: string } {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
  }
}

/**
 * Last folder name of the working directory, `~` when the session sits in the
 * home directory. The title shows this instead of the full path: the title is a
 * bold one-liner, and `/root/core/projects/dsh-utils` would wrap it.
 */
export function dirNameOf(cwd?: string): string {
  const value = typeof cwd === 'string' ? cwd.trim() : ''
  if (value === '') return ''
  if (value === homedir()) return '~'
  return basename(value) || value
}

/** Fixed prefix of every notification title. */
export const TITLE_PREFIX = '[DSH]'

/**
 * The one-line title: `[DSH] · 设备 · 目录 · 会话名 · 状态`. Empty parts are
 * dropped, so a session without a generated title still reads cleanly and no
 * separator dangles.
 */
export function noticeTitle(parts: ReadonlyArray<string | undefined>): string {
  const rest = parts
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter((part) => part !== '')
  return rest.length === 0 ? TITLE_PREFIX : `${TITLE_PREFIX} ${rest.join(' · ')}`
}

/** Headline the question notification puts in the title. */
export const TITLE_QUESTION = '需要你回答'

/** Headline the approval notification puts in the title. */
export const TITLE_APPROVAL = '需要授权'

/**
 * Body templates. The title line is not part of them any more: the renderers
 * compose `noticeTitle(...)` plus the body, and the gateway takes the first
 * line of the payload as the message title. Each field appears once — in the
 * title for metadata, in the body for content.
 */

/** Turn-end body for plain outlets (legacy OneBot). */
export const DEFAULT_TEMPLATE = [
  '错误: {error}',
  '回复: {reply}',
].join('\n')

/** Question body for plain outlets. */
export const DEFAULT_QUESTION_TEMPLATE = [
  '问题: {question}',
  '补充: {detail}',
  '选项: {options}',
].join('\n')

/** Approval body for plain outlets. */
export const DEFAULT_APPROVAL_TEMPLATE = [
  '操作: {tool}',
  '原因: {reason}',
].join('\n')

/** Turn-end body for markdown outlets. */
export const DEFAULT_MARKDOWN_TEMPLATE = [
  '- **错误**: {error}',
  '',
  '> {reply}',
].join('\n')

/** Question body for markdown outlets. */
export const DEFAULT_MARKDOWN_QUESTION_TEMPLATE = [
  '- **问题**: {question}',
  '- **补充**: {detail}',
  '- **选项**: {options}',
].join('\n')

/** Approval body for markdown outlets. */
export const DEFAULT_MARKDOWN_APPROVAL_TEMPLATE = [
  '- **操作**: {tool}',
  '- **原因**: {reason}',
].join('\n')
/** Fixed label of the deep-link line appended to every notification. */
export const SESSION_LINK_LABEL = '跳转至会话'

/**
 * Append the fixed `跳转至会话` line when the reverse-proxy component resolved
 * a public session URL. Without a usable public URL the line is omitted rather
 * than emitting a dead link.
 *
 * `markdown` renders the label as the hyperlink text (`[跳转至会话](url)`) so a
 * markdown outlet shows a short clickable link instead of a wrapped raw URL.
 * The plain form keeps `跳转至会话: url` for text-only outlets (legacy OneBot).
 */
export function withSessionLink(body: string, sessionUrl?: string, markdown = false): string {
  const url = typeof sessionUrl === 'string' ? sessionUrl.trim() : ''
  if (url === '') return body
  // Markdown gets its own paragraph so QQ does not glue the link onto the
  // blockquote / list above it; plain text stays tight at one line per field.
  return markdown
    ? `${body}\n\n[${SESSION_LINK_LABEL}](${url})`
    : `${body}\n${SESSION_LINK_LABEL}: ${url}`
}

/**
 * Whether this outlet renders markdown. The Gotify gateway relays to QQ as
 * `msg_type=2` markdown, so bullets, bold labels, inline code and `[文字](url)`
 * all render; the legacy OneBot outlet sends a plain `text` segment, where the
 * syntax would show up literally.
 */
export function isMarkdownOutlet(transport: string): boolean {
  return transport === 'gotify'
}

/**
 * Inline code span for an id / path / tool name. Backticks are stripped so the
 * value cannot close the span, and an empty value stays empty so its label line
 * is dropped by {@link fill} instead of leaving a bare `` pair.
 */
export function inlineCode(value: unknown): string {
  const text = String(value ?? '').replace(/`/g, '').trim()
  return text === '' ? '' : `\`${text}\``
}

/** Inputs for a turn-end message. */
export interface TurnMessageInput {
  readonly sessionId: unknown
  readonly cwd?: string
  /** Generated session title (session/title); falls back to the short id. */
  readonly sessionName?: string
  readonly reason?: string
  readonly error?: string
  readonly reply?: string
  readonly summaryChars?: number
  /** Public deep link to this Session; omitted when dsh-remote has no publicUrl. */
  readonly sessionUrl?: string
  /** Render the body as markdown; the Gotify outlet relays QQ markdown. */
  readonly markdown?: boolean
  readonly device?: string
  readonly host?: string
}

/** One finished turn as a gateway message: `title` line plus body. */
export function renderMessage(input: TurnMessageInput): string {
  const markdown = input.markdown === true
  const shortId = String(input.sessionId).replace(/^session-/, '').slice(0, 8)
  const cwd = input.cwd ?? ''
  const status = REASON_LABEL[input.reason ?? ''] ?? String(input.reason ?? '')
  const values: Record<string, unknown> = {
    sessionId: markdown ? inlineCode(shortId) : shortId,
    cwd: markdown ? inlineCode(cwd) : cwd,
    status,
    kind: input.reason ?? '',
    reply: plain(input.reply, input.summaryChars ?? 120),
    error: plain(input.error, 120),
    device: input.device ?? '',
    host: input.host ?? input.device ?? '',
    ...stamp(),
  }
  const title = noticeTitle([input.device, dirNameOf(cwd), input.sessionName || shortId, status])
  const body = fill(markdown ? DEFAULT_MARKDOWN_TEMPLATE : DEFAULT_TEMPLATE, values)
  return withSessionLink([title, body].filter((part) => part !== '').join('\n'), input.sessionUrl, markdown)
}

/** Inputs for a question-request message. */
export interface QuestionMessageInput {
  readonly sessionId: unknown
  readonly cwd?: string
  /** Generated session title (session/title); falls back to the short id. */
  readonly sessionName?: string
  readonly question?: string
  readonly detail?: string
  readonly options?: string
  /** Public deep link to this Session; omitted when dsh-remote has no publicUrl. */
  readonly sessionUrl?: string
  /** Render the body as markdown; the Gotify outlet relays QQ markdown. */
  readonly markdown?: boolean
  readonly device?: string
  readonly host?: string
}

/** One pending question as a gateway message. */
export function renderQuestionMessage(input: QuestionMessageInput): string {
  const markdown = input.markdown === true
  const shortId = String(input.sessionId).replace(/^session-/, '').slice(0, 8)
  const cwd = input.cwd ?? ''
  const values: Record<string, unknown> = {
    sessionId: markdown ? inlineCode(shortId) : shortId,
    cwd: markdown ? inlineCode(cwd) : cwd,
    question: plain(input.question, 200),
    detail: plain(input.detail, 160),
    options: plain(input.options, 160),
    device: input.device ?? '',
    host: input.host ?? input.device ?? '',
    ...stamp(),
  }
  const title = noticeTitle([input.device, dirNameOf(cwd), input.sessionName || shortId, TITLE_QUESTION])
  const body = fill(markdown ? DEFAULT_MARKDOWN_QUESTION_TEMPLATE : DEFAULT_QUESTION_TEMPLATE, values)
  return withSessionLink([title, body].filter((part) => part !== '').join('\n'), input.sessionUrl, markdown)
}

/** Inputs for an approval-request message. */
export interface ApprovalMessageInput {
  readonly sessionId: unknown
  readonly cwd?: string
  /** Generated session title (session/title); falls back to the short id. */
  readonly sessionName?: string
  readonly toolName?: string
  readonly reason?: string
  /** Public deep link to this Session; omitted when dsh-remote has no publicUrl. */
  readonly sessionUrl?: string
  /** Render the body as markdown; the Gotify outlet relays QQ markdown. */
  readonly markdown?: boolean
  readonly device?: string
  readonly host?: string
}

/** One pending approval as a gateway message. */
export function renderApprovalMessage(input: ApprovalMessageInput): string {
  const markdown = input.markdown === true
  const shortId = String(input.sessionId).replace(/^session-/, '').slice(0, 8)
  const cwd = input.cwd ?? ''
  const tool = input.toolName ?? ''
  const values: Record<string, unknown> = {
    sessionId: markdown ? inlineCode(shortId) : shortId,
    cwd: markdown ? inlineCode(cwd) : cwd,
    tool: markdown ? inlineCode(tool) : tool,
    reason: plain(input.reason, 200),
    device: input.device ?? '',
    host: input.host ?? input.device ?? '',
    ...stamp(),
  }
  const title = noticeTitle([input.device, dirNameOf(cwd), input.sessionName || shortId, TITLE_APPROVAL])
  const body = fill(markdown ? DEFAULT_MARKDOWN_APPROVAL_TEMPLATE : DEFAULT_APPROVAL_TEMPLATE, values)
  return withSessionLink([title, body].filter((part) => part !== '').join('\n'), input.sessionUrl, markdown)
}
/** One diagnostic trace sink; empty path disables tracing. */
type Trace = (stage: string, data?: Record<string, unknown>) => void

/** Build a trace sink that appends JSONL to `file` (read live, so the setting is hot). */
function makeTrace(file: () => string): Trace {
  return (stage, data = {}) => {
    const path = file()
    if (!path) return
    try {
      appendFileSync(path, `${JSON.stringify({ t: new Date().toISOString(), stage, ...data })}\n`)
    } catch {
      // Diagnostics must never break notification delivery.
    }
  }
}

/** The OneBot endpoint slice `callAction` needs. */
export interface OneBotEndpoint {
  readonly endpoint: string
  readonly token: string
  readonly timeoutMs: number
}

/** POST one OneBot 11 action; throws on transport failure or a non-ok retcode. */
export async function callAction(cfg: OneBotEndpoint, action: string, body: unknown): Promise<unknown> {
  const base = cfg.endpoint.endsWith('/') ? cfg.endpoint : `${cfg.endpoint}/`
  const url = new URL(action, base)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  })
  const raw = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${truncate(raw, 200)}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw
  }
  if (parsed && typeof parsed === 'object' && (parsed as { status?: unknown }).status === 'failed') {
    const record = parsed as { retcode?: unknown; message?: unknown; wording?: unknown }
    throw new Error(`OneBot retcode ${String(record.retcode)}: ${truncate(String(record.message ?? record.wording ?? ''), 200)}`)
  }
  return parsed
}

/** Context slice the delivery helpers log through. */
interface DeliveryContext {
  readonly logger: {
    info(format: unknown, ...param: unknown[]): void
    warn(format: unknown, ...param: unknown[]): void
  }
}

/**
 * 经 Gotify 网关投递。把渲染好的正文拆成「首行作标题、其余作正文」，
 * relay 端再拼回 `标题\n正文`，与直连模式输出一致。
 *
 * One message can fan out to several targets (several gateways, or several
 * app tokens / recipients). Targets may be pinned to devices, so the same
 * config can be shared by every machine and each one only sends to its own
 * recipients. Failures are isolated per target.
 */
async function deliverViaGotify(ctx: DeliveryContext, cfg: Options, payload: string, trace: Trace): Promise<void> {
  const targets = cfg.targets.filter((target) => targetMatchesDevice(target, cfg))
  if (targets.length === 0) {
    ctx.logger.warn(`dsh-notify: no gotify target matches device "${cfg.deviceLabel}", skipping send`)
    trace('deliver', { mode: 'skip', why: 'no target for device', device: cfg.deviceLabel })
    return
  }

  const [title, ...rest] = String(payload).split('\n')
  const finalTitle = cfg.deviceInTitle ? `[${cfg.deviceLabel}] ${title}` : title
  const message = rest.join('\n')

  const results = await Promise.allSettled(
    targets.map((target) => sendGotifyTarget(ctx, cfg, target, finalTitle, message, trace)),
  )
  logGotifyFailures(ctx, cfg, results)
}

/** Fire one Gotify POST at one target, retrying once on transient failure. */
async function sendGotifyTarget(
  ctx: DeliveryContext,
  cfg: Options,
  target: NotifyTarget,
  title: string,
  message: string,
  trace: Trace,
): Promise<void> {
  // Repair IME punctuation before anything reaches `fetch`; a full-width
  // character would throw inside header construction and surface as a generic
  // delivery failure with no hint about the token.
  const repair = normalizeToken(target.token)
  if (repair.changed) {
    ctx.logger.info(`dsh-notify: repaired token for target "${target.name}" (${repair.notes.join('；')})`)
    trace('deliver', { mode: 'repair-token', target: target.name, notes: repair.notes })
  }
  const token = repair.value
  if (!target.url || !token) {
    ctx.logger.warn(`dsh-notify: target "${target.name}" is missing url or token, skipping`)
    trace('deliver', { mode: 'skip', why: 'target config missing', target: target.name })
    return
  }
  const problem = tokenProblem(token)
  if (problem) {
    ctx.logger.warn(
      `dsh-notify: target "${target.name}" token is unusable (${problem}); `
      + 're-copy the series token from Gotify — delivery skipped',
    )
    trace('deliver', { mode: 'skip', why: 'token is not printable ASCII', target: target.name })
    return
  }
  if (cfg.dryRun) {
    ctx.logger.info(
      `dsh-notify: dryRun, would POST gotify target=${target.name} url=${target.url} `
      + `device=${cfg.deviceLabel} ${JSON.stringify({ title, message, priority: target.priority })}`,
    )
    trace('deliver', { mode: 'dryRun', transport: 'gotify', target: target.name, device: cfg.deviceLabel })
    return
  }

  const url = `${target.url.replace(/\/+$/, '')}/message`
  const body = { title, message, priority: target.priority }
  // Custom headers come first so the auth/content headers cannot be clobbered.
  const headers = { ...cfg.gotifyHeaders, 'content-type': 'application/json', 'X-Gotify-Key': token }
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      })
      const raw = await response.text()
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${raw.slice(0, 160)}`)
      ctx.logger.info(`dsh-notify: delivered via gotify target=${target.name} device=${cfg.deviceLabel} (${title})`)
      trace('deliver', { mode: 'ok', transport: 'gotify', target: target.name, attempt })
      return
    } catch (error) {
      trace('deliver', {
        mode: 'fail', transport: 'gotify', target: target.name, attempt, error: errorMessage(error),
      })
      if (attempt === 2) throw error
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
  }
}

/** Log a per-target summary without leaking tokens. */
function logGotifyFailures(ctx: DeliveryContext, cfg: Options, results: readonly PromiseSettledResult<void>[]): void {
  const failed = results.filter((result) => result.status === 'rejected')
  if (failed.length === 0) return
  const detail = failed
    .map((result) => String((result as PromiseRejectedResult).reason?.message ?? (result as PromiseRejectedResult).reason))
    .join('; ')
  ctx.logger.warn(`dsh-notify: ${failed.length}/${results.length} gotify target(s) failed on ${cfg.deviceLabel}: ${detail}`)
}

/** One delivery attempt with a single retry for transient failures. */
async function deliver(ctx: DeliveryContext, cfg: Options, payload: string, trace: Trace): Promise<void> {
  if (cfg.transport === 'gotify') return deliverViaGotify(ctx, cfg, payload, trace)
  const action = cfg.targetType === 'group' ? 'send_group_msg' : 'send_private_msg'
  // Segment form: the text is never parsed as CQ codes, so a reply containing
  // `[CQ:at,qq=all]` cannot inject an action into the group.
  const message = [{ type: 'text', data: { text: payload } }]
  const body = cfg.targetType === 'group'
    ? { group_id: cfg.targetId, message }
    : { user_id: cfg.targetId, message }

  if (cfg.dryRun) {
    ctx.logger.info(`dsh-notify: dryRun, would POST ${action} ${JSON.stringify(body)}`)
    trace('deliver', { mode: 'dryRun', action, targetId: cfg.targetId })
    return
  }
  if (!cfg.targetId) {
    ctx.logger.warn('dsh-notify: targetId is empty, skipping send')
    trace('deliver', { mode: 'skip', why: 'targetId empty' })
    return
  }

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await callAction(cfg, action, body)
      ctx.logger.info(`dsh-notify: delivered ${action} to ${cfg.targetType} ${cfg.targetId}`)
      trace('deliver', { mode: 'ok', action, targetId: cfg.targetId, attempt })
      return
    } catch (error) {
      trace('deliver', { mode: 'fail', action, attempt, error: errorMessage(error) })
      if (attempt === 2) {
        ctx.logger.warn(`dsh-notify: delivery failed after ${attempt} attempts: ${errorMessage(error)}`)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
}

/** Read `error.message` off an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Structural slice of the session a listener reads. */
interface SessionLike {
  readonly id: string
  readonly header?: { readonly cwd?: string }
}

/** Structural slice of the session log event envelope. */
interface EventEnvelopeLike {
  readonly type?: string
  readonly data?: unknown
}

/** Structural slice of one session log event's payload. */
interface EventDataLike {
  readonly turn?: unknown
  readonly title?: unknown
  readonly callId?: unknown
  readonly name?: unknown
  readonly arguments?: unknown
  readonly id?: unknown
  readonly toolName?: unknown
  readonly reason?: { readonly kind?: string; readonly error?: { readonly message?: string } }
  readonly message?: {
    readonly content?: unknown
    readonly toolCallId?: unknown
  }
}

/** Structural slice of one agent. */
interface AgentLike {
  readonly id: string
  readonly session?: {
    readonly header?: {
      readonly cwd?: string
      /** 'subagent' for a session created as a subagent child. */
      readonly origin?: string
    }
  }
}

/** How many sessions keep a turn record before the oldest is dropped. */
const MAX_TRACKED_SESSIONS = 500

/** Per-session record of the most recent finished turn. */
interface TurnState {
  turn: unknown
  reason?: string
  error?: string
  reply: string
  notified: boolean
  /** Latest generated session title (session/title); empty before the first one. */
  sessionName: string
}

/** How much of a reply the summary model gets to see. */
const SUMMARY_INPUT_CHARS = 4000

/**
 * Service names that may carry the public-link row, in priority order.
 *
 * `utilsRemote` is the name dsh-utils 1.1.4 and later use. `dshRemote` is kept
 * as a fallback for a 1.1.3 remote row installed beside this one, and for any
 * consumer that still publishes the legacy name; the shape check below rejects
 * the Host's own bridge, which exposes the same name with another surface.
 */
const REMOTE_LINK_SERVICES = ['utilsRemote', 'dshRemote'] as const

/** Structural slice of the reverse-proxy link service; absent when that row is not installed. */
interface RemoteLinkServiceLike {
  sessionUrl?(sessionId: string): string | undefined
  readonly publicUrl?: string
}

/**
 * Resolve the public deep link for one Session through the `dsh-remote` service.
 * Read on every notification (not at activation) because the Loader may mount
 * that row after this one; a missing service or an empty `publicUrl` simply
 * means no link line.
 */
function remoteSessionUrl(ctx: Context, sessionId: string): string | undefined {
  const get = (ctx as unknown as { get?: (name: string) => unknown }).get
  for (const name of REMOTE_LINK_SERVICES) {
    try {
      const service = get?.call(ctx, name) as RemoteLinkServiceLike | undefined
      if (typeof service?.sessionUrl !== 'function') continue
      const url = service.sessionUrl(sessionId)
      if (typeof url === 'string' && url.trim() !== '') return url.trim()
    } catch {
      // An unknown service name throws; try the next name.
    }
  }
  return undefined
}

/**
 * Activate the component.
 * @param ctx - host Cordis context.
 * @param config - row config from cordis.patch.yml or the settings document;
 *   volatile fields arrive as live references.
 */
export function apply(ctx: Context, config: NotifyConfig = {}): void {
  const read = (): Options => normalizeOptions(config)
  const trace = makeTrace(() => normalizeOptions(config).traceFile)
  const logger = ctx.logger

  const initial = read()
  const targetSummary = initial.targets
    .filter((target) => targetMatchesDevice(target, initial))
    .map((target) => target.name)
    .join(',') || '<none>'
  logger.info(
    `dsh-notify: active (device=${initial.deviceLabel}, transport=${initial.transport}, targets=${targetSummary}, `
    + `reasons=${initial.notifyOnReasons.join(',')}, approval=${initial.notifyOnApproval}, summarize=${initial.summarize}, dryRun=${initial.dryRun})`,
  )
  // Surface a repairable or unusable token at activation instead of waiting for
  // the first notification to fail with an opaque error.
  if (initial.transport === 'gotify') {
    for (const target of initial.targets.filter((entry) => targetMatchesDevice(entry, initial))) {
      const repair = normalizeToken(target.token)
      if (repair.changed && repair.value !== '') {
        logger.warn(`dsh-notify: repaired token for target "${target.name}" (${repair.notes.join('；')})`)
      }
      if (target.url === '') continue
      const problem = tokenProblem(repair.value)
      if (problem) {
        logger.warn(`dsh-notify: target "${target.name}" token is unusable (${problem}); notifications will be skipped`)
      }
    }
  }
  trace('activate', {
    deviceName: initial.deviceName,
    deviceLabel: initial.deviceLabel,
    transport: initial.transport,
    targets: initial.targets.map((target) => target.name),
    reasons: initial.notifyOnReasons,
    notifyOnApproval: initial.notifyOnApproval,
    dryRun: initial.dryRun,
  })

  /** Per-session record of the most recent finished turn. */
  const turns = new Map<string, TurnState>()

  /**
   * Get (or seed) the record for one session. State must not depend on having
   * seen `turn/start`: a component activated mid-turn never sees it.
   */
  const stateOf = (id: string): TurnState => {
    let current = turns.get(id)
    if (!current) {
      // Bound a long-lived Host that has seen thousands of sessions; the oldest
      // record belongs to a session that is long gone.
      if (turns.size >= MAX_TRACKED_SESSIONS) {
        const oldest = turns.keys().next().value
        if (oldest !== undefined) turns.delete(oldest)
      }
      current = { turn: undefined, reason: undefined, error: undefined, reply: '', notified: false, sessionName: '' }
      turns.set(id, current)
    }
    return current
  }

  /** Debounce timers keyed by call/approval id; a matching result cancels them. */
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  const schedule = (key: string, delayMs: number, produce: () => string): void => {
    if (pending.has(key)) return
    const timer = setTimeout(() => {
      pending.delete(key)
      try {
        void deliver(ctx as unknown as DeliveryContext, read(), produce(), trace)
      } catch (error) {
        trace('schedule-error', { key, error: errorMessage(error) })
      }
    }, Number(delayMs) > 0 ? Number(delayMs) : 2500)
    pending.set(key, timer)
  }
  const cancel = (key: string): void => {
    const timer = pending.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      pending.delete(key)
    }
  }

  /**
   * Calls the question-card answerer claimed. The card itself is the
   * notification, so the `tool/call` text push for these calls is skipped; the
   * claim is released when the call settles.
   */
  const carding = new Set<string>()
  const claimCard = (callId: string): void => {
    if (carding.size >= MAX_TRACKED_SESSIONS * 4) carding.clear()
    carding.add(callId)
    // The answerer can start after the tool/call listener already armed the
    // debounce timer; cancel it so the same question is not pushed twice.
    cancel(`q:${callId}`)
  }

  /**
   * Relay credentials for the question card. The row owns one relay: the same
   * coordinates the approval card uses, so the write-only key is entered once.
   */
  const questionRelayInfo = (cfg: QuestionCardConfig): { relayUrl: string; key: string } | undefined => {
    if (cfg.relayUrl === '' || cfg.sharedKey === '') return undefined
    return { relayUrl: cfg.relayUrl, key: cfg.sharedKey }
  }

  const questionRelay = (cfg: QuestionCardConfig): QuestionRelayClient | undefined => {
    const info = questionRelayInfo(cfg)
    if (!info) return undefined
    return createQuestionRelayClient({ baseUrl: info.relayUrl, key: info.key, timeoutMs: cfg.cardTimeoutMs })
  }

  /** Text notification used when the card cannot be delivered. */
  const notifyQuestionText = (plan: QuestionCardPlan, cfg: Options): void => {
    const payload = renderQuestionMessage({
      sessionId: plan.sessionId,
      cwd: plan.cwd,
      question: plan.question,
      detail: plan.detail,
      options: plan.options.map((option) => option.label).join(' / '),
      sessionUrl: remoteSessionUrl(ctx, plan.sessionId),
      sessionName: turns.get(plan.sessionId)?.sessionName ?? '',
      markdown: isMarkdownOutlet(cfg.transport),
      device: cfg.deviceLabel,
      host: cfg.deviceName,
    })
    trace('wait/question-fallback', { sessionId: plan.sessionId, callId: plan.callId })
    void deliver(ctx as unknown as DeliveryContext, cfg, payload, trace).catch((error) => {
      trace('question/notify-error', { sessionId: plan.sessionId, error: errorMessage(error) })
    })
  }

  const questionAnswerer = createQuestionCardAnswerer({
    config: () => read(),
    relay: questionRelay,
    sessionUrl: (sessionId) => remoteSessionUrl(ctx, sessionId),
    onClaim: claimCard,
    onFallback: (plan) => notifyQuestionText(plan, read()),
    log: logger,
  })
  // The question event is typed by the host's user-questions package, which this
  // component does not depend on for types; the structural request/answer shapes
  // live in question-card.ts instead.
  const eventOn = (ctx as unknown as {
    on(
      event: string,
      handler: (request: unknown, next: () => Promise<unknown>) => Promise<unknown>,
      options?: { prepend?: boolean },
    ): () => void
  }).on
  const disposeQuestions = eventOn.call(ctx, 'user-questions/request', questionAnswerer as never, { prepend: true })

  /** Host model runtime used to condense an over-budget reply. */
  const llmService = (): LlmRuntime | undefined => {
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get
    const llm = get?.call(ctx, 'llm') as LlmRuntime | undefined
    return llm && typeof llm.stream === 'function' ? llm : undefined
  }

  /** Provider/model for the summary call: the explicit override, else the host route. */
  const summaryRoute = (cfg: Options): ModelRoute | undefined => {
    if (cfg.summaryProvider !== '' && cfg.summaryModel !== '') {
      return { provider: cfg.summaryProvider, model: cfg.summaryModel }
    }
    try {
      const get = (ctx as unknown as { get?: (name: string) => unknown }).get
      const selection = (get?.call(ctx, 'agentDefaultModel') as {
        currentSelection?: () => { provider?: unknown, model?: unknown }
      } | undefined)?.currentSelection?.()
      if (typeof selection?.provider === 'string' && typeof selection.model === 'string'
        && selection.provider !== '' && selection.model !== '') {
        return { provider: selection.provider, model: selection.model }
      }
    } catch {
      // A missing or projecting service is not fatal: keep the truncated reply.
    }
    return undefined
  }

  /** One summary attempt; every failure keeps the caller's truncated reply. */
  const summarize = async (cfg: Options, text: string): Promise<string | undefined> => {
    const llm = llmService()
    if (!llm) {
      trace('summary', { mode: 'skip', why: 'no llm service' })
      return undefined
    }
    const route = summaryRoute(cfg)
    if (!route) {
      trace('summary', { mode: 'skip', why: 'no model route' })
      return undefined
    }
    try {
      const summary = await summarizeReply(llm, route, text, {
        timeoutMs: cfg.summaryTimeoutMs,
        maxChars: cfg.summaryChars,
        inputChars: SUMMARY_INPUT_CHARS,
      })
      trace('summary', { mode: summary ? 'ok' : 'empty', provider: route.provider, model: route.model })
      return summary
    } catch (error) {
      trace('summary', { mode: 'fail', error: errorMessage(error) })
      return undefined
    }
  }

  /** The `{reply}` value: a one-sentence summary when the text is over budget. */
  const replyFor = async (cfg: Options, reply: string): Promise<string> => {
    const full = plain(reply, SUMMARY_INPUT_CHARS)
    if (!cfg.summarize || !needsSummary(full, cfg.summaryChars)) return plain(reply, cfg.summaryChars)
    return (await summarize(cfg, full)) ?? plain(reply, cfg.summaryChars)
  }

  // ---- approval cards (merged from the former dsh-approval-qq row) ----

  /** Read-only view the unattended gate publishes; absent means no countdown. */
  const policyInfo = (): ApprovalPolicyInfo | undefined => {
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get
    try {
      return get?.call(ctx, 'approvalPolicyInfo') as ApprovalPolicyInfo | undefined
    } catch {
      return undefined
    }
  }

  /** English approval reasons are translated once per distinct text. */
  const translations = new Map<string, string>()
  const translateReason = async (source: string, budgetMs: number, signal?: AbortSignal): Promise<string | undefined> => {
    const cached = translations.get(source)
    if (cached !== undefined) return cached
    const llm = llmService()
    if (!llm) return undefined
    const cfg = read()
    const route = cfg.translateProvider !== '' && cfg.translateModel !== ''
      ? { provider: cfg.translateProvider, model: cfg.translateModel }
      : summaryRoute(cfg)
    if (route === undefined) {
      logger.warn('dsh-notify: no model route for approval translation; keeping the English reason')
      return undefined
    }
    try {
      const translated = await translateToChinese(llm, route, source, { timeoutMs: budgetMs, signal })
      if (translated === undefined) return undefined
      if (translations.size >= 100) {
        const oldest = translations.keys().next().value
        if (oldest !== undefined) translations.delete(oldest)
      }
      translations.set(source, translated)
      return translated
    } catch (error) {
      logger.warn('dsh-notify: approval translation failed: ' + errorMessage(error))
      return undefined
    }
  }

  /**
   * One waterfall listener for both surfaces: it answers an approval from the
   * QQ card when the row is configured for it, and otherwise hands the request
   * straight down the chain (`next()`).
   */
  const approvalAnswerer = createApprovalAnswerer({
    config: read,
    policyInfo,
    relay: (cfg) => createApprovalRelayClient({ baseUrl: cfg.relayUrl, key: cfg.sharedKey, timeoutMs: cfg.cardTimeoutMs }),
    translate: translateReason,
    log: logger as unknown as ApprovalLogger,
  })
  ctx.effect(() => eventOn.call(ctx, 'approval/request', approvalAnswerer as never, { prepend: true }))

  /** Render and deliver one finished turn; the summary call happens here. */
  const notifyTurn = async (agent: AgentLike, state: TurnState, cfg: Options): Promise<void> => {
    const reply = await replyFor(cfg, state.reply)
    const payloadText = renderMessage({
      sessionId: agent.id,
      cwd: agent.session?.header?.cwd,
      sessionName: state.sessionName,
      reason: state.reason,
      error: state.error,
      reply,
      summaryChars: cfg.summaryChars,
      sessionUrl: remoteSessionUrl(ctx, agent.id),
      markdown: isMarkdownOutlet(cfg.transport),
      device: cfg.deviceLabel,
      host: cfg.deviceName,
    })
    await deliver(ctx as unknown as DeliveryContext, cfg, payloadText, trace)
  }
  const onSessionEvent = (session: SessionLike, event: EventEnvelopeLike): void => {
    const cfg = read()
    if (!cfg.enabled) return
    const id = session.id
    // SessionEvent is an envelope: { type, seq, time, data }. Tolerate a bare
    // payload too, so a shape change degrades instead of silently no-op'ing.
    const data = (event.data ?? event) as EventDataLike
    switch (event.type) {
      case 'turn/start':
        // The generated title outlives one turn: only a brand-new session starts
        // without one.
        turns.set(id, {
          turn: data.turn,
          reason: undefined,
          error: undefined,
          reply: '',
          notified: false,
          sessionName: turns.get(id)?.sessionName ?? '',
        })
        break
      case 'session/title':
        stateOf(id).sessionName = String(data.title ?? '').trim()
        break
      case 'assistant/message':
        stateOf(id).reply = textOf(data.message?.content)
        break
      case 'turn/end': {
        const current = stateOf(id)
        current.turn = data.turn
        current.reason = data.reason?.kind ?? 'unknown'
        current.error = data.reason?.error?.message
        trace('turn/end', { sessionId: id, turn: data.turn, reason: data.reason?.kind })
        break
      }
      // 用户提问：会话日志里没有 user-questions 事件，工具调用本身就是"挂起等人"的信号。
      case 'tool/call': {
        if (!cfg.notifyOnQuestion) break
        const callId = String(data.callId ?? '')
        if (!callId) break
        if (data.name === ASK_USER_TOOL) {
          // The card answerer already claimed this call: it carries the
          // notification and the buttons, so no separate text push.
          if (carding.has(callId)) break
          trace('wait/question', { sessionId: id, callId })
          schedule(`q:${callId}`, cfg.questionDelayMs, () => {
            const questions = parseQuestions(data.arguments)
            return renderQuestionMessage({
              sessionId: id,
              cwd: session.header?.cwd,
              question: questions[0]?.question,
              detail: questions[0]?.detail,
              options: (questions[0]?.options ?? []).join(' / '),
              sessionUrl: remoteSessionUrl(ctx, id),
              sessionName: stateOf(id).sessionName,
              markdown: isMarkdownOutlet(cfg.transport),
              device: cfg.deviceLabel,
              host: cfg.deviceName,
            })
          })
        } else if (data.name === EXIT_PLAN_TOOL) {
          trace('wait/plan', { sessionId: id, callId })
          schedule(`p:${callId}`, cfg.questionDelayMs, () => renderQuestionMessage({
            sessionId: id,
            cwd: session.header?.cwd,
            question: '计划已提交，等待你确认',
            detail: parsePlan(data.arguments),
            sessionUrl: remoteSessionUrl(ctx, id),
            sessionName: stateOf(id).sessionName,
            markdown: isMarkdownOutlet(cfg.transport),
            device: cfg.deviceLabel,
            host: cfg.deviceName,
          }))
        }
        break
      }
      case 'tool/result': {
        const callId = String(data.message?.toolCallId ?? data.callId ?? '')
        if (callId) {
          cancel(`q:${callId}`)
          cancel(`p:${callId}`)
          carding.delete(callId)
        }
        break
      }
      // 审批：日志里有 approval/asked；短时间内拿到 decided 说明是自动裁决，不必打扰。
      case 'approval/asked': {
        if (!cfg.notifyOnApproval) break
        const askId = String(data.id ?? '')
        if (!askId) break
        trace('wait/approval', { sessionId: id, toolName: data.toolName })
        schedule(`a:${askId}`, cfg.approvalDelayMs, () => renderApprovalMessage({
          sessionId: id,
          cwd: session.header?.cwd,
          toolName: typeof data.toolName === 'string' ? data.toolName : undefined,
          reason: typeof (data as { reason?: unknown }).reason === 'string' ? (data as { reason: string }).reason : undefined,
          sessionUrl: remoteSessionUrl(ctx, id),
          sessionName: stateOf(id).sessionName,
          markdown: isMarkdownOutlet(cfg.transport),
          device: cfg.deviceLabel,
          host: cfg.deviceName,
        }))
        break
      }
      case 'approval/decided': {
        cancel(`a:${String(data.id ?? '')}`)
        break
      }
      default:
        break
    }
  }

  const onAgentStatus = (payload: { agent: AgentLike; status: string }): void => {
    const cfg = read()
    if (!cfg.enabled) return
    // Only the idle edge matters. It is not paired with a `running` edge on
    // purpose: a component activated mid-turn never saw that edge, and
    // `turn/end` already marks exactly one notify-worthy turn.
    if (payload.status !== 'idle') return
    const agent = payload.agent

    // A subagent session carries `header.origin === 'subagent'` (the same
    // marker dsh-approval-policy reads). The agent registry
    // only exposes `list()`; deriving "root" from it would treat every live
    // agent as its own root and defeat `includeSubagents: false`.
    const isSubagent = agent.session?.header?.origin === 'subagent'

    const state = turns.get(agent.id)
    trace('agent/idle', {
      sessionId: agent.id,
      isSubagent,
      turn: state?.turn,
      reason: state?.reason,
      notified: state?.notified,
      matched: state ? cfg.notifyOnReasons.includes(state.reason as NotifyReason) : false,
    })

    if (!cfg.includeSubagents && isSubagent) return
    if (!state || state.notified) return
    if (!cfg.notifyOnReasons.includes(state.reason as NotifyReason)) return
    state.notified = true

    // The summary call is async; a slow or missing model must only delay the
    // message, never the idle edge itself.
    void notifyTurn(agent, state, cfg).catch((error) => {
      trace('turn/notify-error', { sessionId: agent.id, error: errorMessage(error) })
    })
  }

  const disposeSession = ctx.on('session/event', onSessionEvent as never)
  const disposeStatus = ctx.on('agent/status', onAgentStatus as never)
  const disposeAgent = ctx.on('agent/disposed', (payload: { agent?: { id?: unknown } }) => {
    const id = String(payload?.agent?.id ?? '')
    if (id !== '') turns.delete(id)
  })
  ctx.effect(() => () => {
    if (typeof disposeSession === 'function') disposeSession()
    if (typeof disposeStatus === 'function') disposeStatus()
    if (typeof disposeAgent === 'function') disposeAgent()
    if (typeof disposeQuestions === 'function') disposeQuestions()
    for (const timer of pending.values()) clearTimeout(timer)
    pending.clear()
    turns.clear()
    carding.clear()
  })
}
