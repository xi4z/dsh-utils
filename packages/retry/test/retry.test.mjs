import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_PATTERN,
  DEFAULTS,
  apply,
  attemptsUsed,
  attemptKey,
  cancellableDelay,
  matchesFailure,
  normalizePatterns,
  normalizeSettings,
  retryDelayMs,
  shouldRetryFailure,
} from '../lib/index.js'

// ---------------------------------------------------------------- helpers --

function refs(overrides = {}) {
  const values = {
    enabled: true,
    patterns: [DEFAULT_PATTERN],
    maxRetries: 3,
    initialDelayMs: 1,
    maxDelayMs: 10,
    jitterRatio: 0,
    ...overrides,
  }
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]))
}

function fakeCtx() {
  const listeners = []
  const disposers = []
  const logs = []
  return {
    listeners,
    disposers,
    logs,
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
    effect(execute) {
      const disposer = execute()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    logger: {
      info(...args) { logs.push(args) },
      warn() {},
      debug() {},
    },
  }
}

function listenerOf(ctx, event) {
  const found = ctx.listeners.find((entry) => entry.event === event)
  assert.ok(found, 'no listener registered for ' + event)
  return found.listener
}

const ok = { kind: 'downstream' }

function failure(message, code = 'PI_AI_ERROR') {
  return { code, message }
}

function payload(overrides = {}) {
  return {
    agent: { id: 'agent-1' },
    turn: 1,
    step: 1,
    provider: 'oc2api',
    failure: failure('upstream SSE stream failed: read tcp 127.0.0.1:8080: connection reset by peer'),
    signal: new AbortController().signal,
    ...overrides,
  }
}

// ---------------------------------------------------------------- matching --

test('patterns are trimmed, lower-cased and deduplicated; empty entries are dropped', () => {
  assert.deepEqual(normalizePatterns([' Upstream SSE ', 'upstream sse', '', '  ', 'stream']), [
    'upstream sse',
    'stream',
  ])
})

test('matching is a case-insensitive substring test, empty input never matches', () => {
  const message = 'Upstream SSE stream failed: EOF'
  assert.equal(matchesFailure(message, [DEFAULT_PATTERN]), true)
  assert.equal(matchesFailure(message, ['UPSTREAM SSE STREAM FAILED']), true)
  assert.equal(matchesFailure(message, ['upstream SSE stream ended before a terminal event']), false)
  assert.equal(matchesFailure(message, []), false)
  assert.equal(matchesFailure('', [DEFAULT_PATTERN]), false)
})

// ---------------------------------------------------------------- settings --

test('settings are clamped into the legal runtime range', () => {
  const settings = normalizeSettings({
    maxRetries: 1000,
    initialDelayMs: 0,
    maxDelayMs: 5,
    jitterRatio: 9,
    patterns: [' A ', 'a', ''],
  })
  assert.equal(settings.maxRetries, 100)
  assert.equal(settings.initialDelayMs, 1)
  assert.equal(settings.maxDelayMs, 5)
  assert.equal(settings.jitterRatio, 1)
  assert.deepEqual(settings.patterns, ['a'])
  assert.equal(normalizeSettings({ initialDelayMs: 50, maxDelayMs: 10 }).maxDelayMs, 50, 'maxDelay never drops below the first delay')
  assert.deepEqual(normalizeSettings({}), { ...DEFAULTS, patterns: normalizePatterns(DEFAULTS.patterns) })
})

test('backoff doubles, respects the cap, and keeps jitter inside the configured band', () => {
  const settings = { initialDelayMs: 1000, maxDelayMs: 10_000, jitterRatio: 0 }
  assert.equal(retryDelayMs(1, settings), 1000)
  assert.equal(retryDelayMs(2, settings), 2000)
  assert.equal(retryDelayMs(4, settings), 8000)
  assert.equal(retryDelayMs(9, settings), 10_000)

  const jittered = { initialDelayMs: 1000, maxDelayMs: 10_000, jitterRatio: 0.5 }
  assert.equal(retryDelayMs(1, jittered, () => 0), 500)
  assert.equal(retryDelayMs(1, jittered, () => 0.5), 1000)
  assert.equal(retryDelayMs(1, jittered, () => 1), 1500)
  assert.equal(retryDelayMs(30, jittered, () => 1), 10_000, 'cap wins even above the jittered value')
})

// ------------------------------------------------------------- eligibility --

test('a matching, non-aborted failure is eligible until the extra budget is spent', () => {
  const settings = { ...DEFAULTS, patterns: [DEFAULT_PATTERN], maxRetries: 2 }
  const base = { settings, failure: failure('upstream SSE stream failed'), aborted: false, attempt: 0 }
  assert.equal(shouldRetryFailure(base), true)
  assert.equal(shouldRetryFailure({ ...base, attempt: 1 }), true)
  assert.equal(shouldRetryFailure({ ...base, attempt: 2 }), false)
})

test('switches, aborts, ABORTED failures and non-matching messages all delegate', () => {
  const settings = { ...DEFAULTS, patterns: [DEFAULT_PATTERN] }
  const base = { settings, failure: failure('upstream SSE stream failed'), aborted: false, attempt: 0 }
  assert.equal(shouldRetryFailure({ ...base, settings: { ...settings, enabled: false } }), false)
  assert.equal(shouldRetryFailure({ ...base, aborted: true }), false)
  assert.equal(shouldRetryFailure({ ...base, failure: failure('upstream SSE stream failed', 'ABORTED') }), false)
  assert.equal(shouldRetryFailure({ ...base, failure: failure('some other provider error') }), false)
  assert.equal(shouldRetryFailure({ ...base, settings: { ...settings, maxRetries: 0 } }), false)
})

test('attempt state is scoped to one agent + turn + step', () => {
  const key = attemptKey('agent-1', 2, 3)
  assert.equal(attemptsUsed(undefined, key), 0)
  assert.equal(attemptsUsed({ key, count: 2 }, key), 2)
  assert.equal(attemptsUsed({ key, count: 2 }, attemptKey('agent-1', 2, 4)), 0)
  assert.notEqual(attemptKey('agent-1', 2, 3), attemptKey('agent-2', 2, 3))
})

// ------------------------------------------------------------------- apply --

test('a matching failure waits out the backoff and retries the same step', async () => {
  const ctx = fakeCtx()
  apply(ctx, refs())
  const listener = listenerOf(ctx, 'agent/request-error')

  let downstream = 0
  const action = await listener(payload(), async () => { downstream += 1; return ok })
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(downstream, 0, 'the retry owner must not delegate')
  assert.equal(ctx.logs.length, 1)
  assert.match(String(ctx.logs[0][0]), /retry 1\/3/)
})

test('the extra budget is per step; a new turn or step starts over', async () => {
  const ctx = fakeCtx()
  apply(ctx, refs({ maxRetries: 1 }))
  const listener = listenerOf(ctx, 'agent/request-error')
  const next = async () => ok

  assert.deepEqual(await listener(payload(), next), { kind: 'retry' })
  assert.equal(await listener(payload(), next), ok, 'budget exhausted delegates downstream')
  assert.deepEqual(await listener(payload({ turn: 2 }), next), { kind: 'retry' }, 'new turn, new budget')
  assert.deepEqual(await listener(payload({ turn: 2, step: 2 }), next), { kind: 'retry' }, 'new step, new budget')
})

test('non-matching, aborted and ABORTED failures delegate unchanged', async () => {
  const ctx = fakeCtx()
  apply(ctx, refs())
  const listener = listenerOf(ctx, 'agent/request-error')
  const next = async () => ok

  assert.equal(await listener(payload({ failure: failure('provider returned 500') }), next), ok)
  assert.equal(await listener(payload({ signal: AbortSignal.abort() }), next), ok)
  assert.equal(await listener(payload({ failure: failure('upstream SSE stream failed', 'ABORTED') }), next), ok)
})

test('an aborted turn cancels the backoff and leaves the failure terminal', async () => {
  const ctx = fakeCtx()
  apply(ctx, refs({ initialDelayMs: 200, maxDelayMs: 200 }))
  const listener = listenerOf(ctx, 'agent/request-error')

  const controller = new AbortController()
  let downstream = 0
  const startedAt = Date.now()
  const pending = listener(payload({ signal: controller.signal }), async () => { downstream += 1; return ok })
  setTimeout(() => controller.abort(), 10)
  const action = await pending
  assert.equal(action, undefined)
  assert.equal(downstream, 0)
  assert.ok(Date.now() - startedAt < 150, 'the wait was cancelled instead of running to completion')
})

test('disposal cancels an active backoff and silences the stale listener', async () => {
  const ctx = fakeCtx()
  apply(ctx, refs({ initialDelayMs: 200, maxDelayMs: 200 }))
  const listener = listenerOf(ctx, 'agent/request-error')

  let downstream = 0
  const pending = listener(payload(), async () => { downstream += 1; return ok })
  for (const dispose of ctx.disposers) dispose()
  assert.equal(await pending, undefined)
  assert.equal(downstream, 0)

  assert.equal(await listener(payload(), async () => { downstream += 1; return ok }), undefined)
  assert.equal(downstream, 0, 'a disposed listener never retries or delegates')
})

test('an agent disposal releases that agent retry budget', async () => {
  const ctx = fakeCtx()
  apply(ctx, refs({ maxRetries: 1 }))
  const listener = listenerOf(ctx, 'agent/request-error')
  const next = async () => ok

  assert.deepEqual(await listener(payload(), next), { kind: 'retry' })
  assert.equal(await listener(payload(), next), ok)
  listenerOf(ctx, 'agent/disposed')({ agent: { id: 'agent-1' } })
  assert.deepEqual(await listener(payload(), next), { kind: 'retry' }, 'a fresh agent id budget applies')
})

test('cancellableDelay resolves false immediately on an already-aborted signal', async () => {
  assert.equal(await cancellableDelay(1000, AbortSignal.abort()), false)
})
