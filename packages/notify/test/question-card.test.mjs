/**
 * Question-card unit tests: rendering, eligibility, the browser/click race, and
 * the relay wire format. No host process needed.
 *
 *   node --test test/
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  createQuestionCardAnswerer,
  createQuestionRelayClient,
  planQuestionCard,
  matchesSessionGlob,
  renderQuestionCard,
  renderReceipt,
} from '../lib/question-card.js'

const CONFIG = {
  enabled: true,
  notifyOnQuestion: true,
  questionCard: true,
  relayUrl: 'http://relay.invalid/approval',
  sharedKey: 'key',
  cardTimeoutMs: 2000,
  questionDelayMs: 0,
  questionCardMaxOptions: 6,
  cardPollWaitSeconds: 1,
  questionCardReceipt: '✅ 已回答：{label}',
  deviceLabel: '办公本',
  dryRun: false,
}

const REQUEST = {
  questions: [{ id: 'q1', question: '选哪个方案？', detail: '影响回滚', options: [{ label: 'A' }, { label: 'B', description: '更稳' }] }],
  agent: { id: 'session-abcdef123456', session: { header: { cwd: '/root/core/projects/dsh-utils' } } },
  wait: { callId: 'call-1' },
}

function fakeRelay(overrides = {}) {
  const calls = { create: [], wait: [], settle: [] }
  return {
    calls,
    async create(input) { calls.create.push(input) },
    async wait(askId, seconds) {
      calls.wait.push({ askId, seconds })
      return { state: 'clicked', choice: '1' }
    },
    async settle(askId, body) { calls.settle.push({ askId, ...body }) },
    ...overrides,
  }
}

function pending() {
  return new Promise(() => {})
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('renders a numbered card with session, options, advice and link', () => {
  const body = renderQuestionCard({
    sessionId: 'session-abcdef123456',
    cwd: '/root/core/projects/dsh-utils',
    device: '办公本',
    question: '选哪个方案？',
    detail: '影响回滚',
    options: [{ label: 'A' }, { label: 'B', description: '更稳' }],
    sessionUrl: 'https://dsh.example.com/?session=session-abcdef123456',
  })
  assert.match(body, /需要你回答/)
  assert.match(body, /会话: abcdef12/)
  assert.match(body, /设备: 办公本/)
  assert.match(body, /1\. A/)
  assert.match(body, /2\. B — 更稳/)
  assert.match(body, /点下方按钮直接回答/)
  assert.match(body, /\[跳转至会话\]\(https:\/\/dsh\.example\.com\/\?session=session-abcdef123456\)/)
})

test('plans only a single-question, single-select, non-intent request', () => {
  assert.deepEqual(planQuestionCard(REQUEST, 6)?.options.map((option) => option.label), ['A', 'B'])

  const rejected = (mutate) => {
    const request = structuredClone(REQUEST)
    mutate(request)
    assert.equal(planQuestionCard(request, 6), undefined)
  }
  rejected((request) => { request.questions.push({ id: 'q2', question: '第二个' }) })
  rejected((request) => { request.questions[0].multiSelect = true })
  rejected((request) => { request.questions[0].intent = { kind: 'plan-review' } })
  rejected((request) => { request.questions[0].options = [] })
  rejected((request) => { request.wait = { callId: 'call-1', timed: true } })
  rejected((request) => { delete request.wait })
  rejected((request) => { request.agent = {} })
  rejected((request) => { request.questions[0].options = Array.from({ length: 9 }, (_, index) => ({ label: String(index) })) })
})

test('a click returns the option label and settles the relay as answered', async () => {
  const relay = fakeRelay()
  const claimed = []
  const answerer = createQuestionCardAnswerer({
    config: () => CONFIG,
    relay: () => relay,
    sleep: async () => {},
    randomId: () => 'a'.repeat(32),
    onClaim: (callId) => claimed.push(callId),
  })
  const answer = await answerer(REQUEST, pending)
  assert.deepEqual(claimed, ['call-1'])
  assert.equal(relay.calls.create.length, 1)
  assert.deepEqual(relay.calls.create[0].choices, ['A', 'B'])
  assert.match(relay.calls.create[0].markdown, /选哪个方案/)
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['B'] }] })
  assert.deepEqual(relay.calls.settle, [{ askId: 'a'.repeat(32), outcome: 'answered', receipt: '✅ 已回答：B' }])
})

test('a browser answer inside the debounce sends no card', async () => {
  const relay = fakeRelay()
  const answerer = createQuestionCardAnswerer({
    config: () => ({ ...CONFIG, questionDelayMs: 10 }),
    relay: () => relay,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    randomId: () => 'b'.repeat(32),
  })
  const answer = await answerer(REQUEST, async () => ({ answers: [{ id: 'q1', selected: ['A'] }] }))
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['A'] }] })
  assert.equal(relay.calls.create.length, 0)
})

test('a card send failure falls back to the text notification', async () => {
  const fallback = []
  const relay = fakeRelay({ async create() { throw new Error('relay down') } })
  const browser = deferred()
  const answerer = createQuestionCardAnswerer({
    config: () => CONFIG,
    relay: () => relay,
    sleep: async () => {},
    randomId: () => 'c'.repeat(32),
    onFallback: (plan) => {
      fallback.push(plan.question)
      browser.resolve({ answers: [{ id: 'q1', selected: [] }] })
    },
  })
  const answer = await answerer(REQUEST, () => browser.promise)
  assert.deepEqual(fallback, ['选哪个方案？'])
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: [] }] })
  assert.equal(relay.calls.settle.length, 0)
})

test('disabled cards and missing relays keep the browser answerer path', async () => {
  for (const [config, relay] of [
    [{ ...CONFIG, questionCard: false }, fakeRelay()],
    [CONFIG, undefined],
    [{ ...CONFIG, notifyOnQuestion: false }, fakeRelay()],
  ]) {
    const answerer = createQuestionCardAnswerer({
      config: () => config,
      relay: () => relay,
      sleep: async () => {},
    })
    const answer = await answerer(REQUEST, async () => ({ answers: [{ id: 'q1', selected: ['A'] }] }))
    assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['A'] }] })
    assert.equal(relay?.calls.create.length ?? 0, 0)
  }
})

test('dryRun logs the card and falls back without touching the relay', async () => {
  const logs = []
  const fallback = []
  const relay = fakeRelay()
  const browser = deferred()
  const answerer = createQuestionCardAnswerer({
    config: () => ({ ...CONFIG, dryRun: true }),
    relay: () => relay,
    sleep: async () => {},
    log: { info: (line) => logs.push(line), warn: () => {} },
    onFallback: () => {
      fallback.push(true)
      browser.resolve({ answers: [{ id: 'q1', selected: [] }] })
    },
  })
  await answerer(REQUEST, () => browser.promise)
  assert.equal(relay.calls.create.length, 0)
  assert.equal(fallback.length, 1)
  assert.match(logs[0], /dryRun, would send question card/)
})

test('receipt templates expand {label} and blank stays silent', () => {
  assert.equal(renderReceipt('✅ 已回答：{label}', 'B'), '✅ 已回答：B')
  assert.equal(renderReceipt('  ', 'B'), undefined)
  assert.equal(renderReceipt('已记录', 'B'), '已记录')
})

test('relay client posts choices and reads a click', async () => {
  const requests = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: raw ? JSON.parse(raw) : undefined })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(request.url.includes('?wait=') ? JSON.stringify({ state: 'clicked', choice: '1' }) : '{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const relay = createQuestionRelayClient({ baseUrl: `http://127.0.0.1:${port}`, key: 'shared', timeoutMs: 2000 })
    await relay.create({ askId: 'a'.repeat(32), markdown: 'card', choices: ['A', 'B'], device: '本机' })
    const state = await relay.wait('a'.repeat(32), 5)
    await relay.settle('a'.repeat(32), { outcome: 'answered', receipt: '✅' })

    assert.equal(requests[0].method, 'POST')
    assert.equal(requests[0].headers['x-approval-key'], 'shared')
    assert.deepEqual(requests[0].body.choices, ['A', 'B'])
    assert.deepEqual(state, { state: 'clicked', choice: '1' })
    assert.equal(requests[2].body.outcome, 'answered')
    assert.equal(requests[2].body.receipt, '✅')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('a session in the skip list is never carded', async () => {
  const relay = fakeRelay()
  const answerer = createQuestionCardAnswerer({
    config: () => ({ ...CONFIG, questionCardSkipSessions: ['qq-*'] }),
    relay: () => relay,
    sleep: async () => {},
  })
  const request = {
    ...REQUEST,
    agent: { id: 'qq-1234abcd', session: { header: { cwd: '/root/core' } } },
  }
  const answer = await answerer(request, async () => ({ answers: [{ id: 'q1', selected: ['A'] }] }))
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['A'] }] })
  assert.equal(relay.calls.create.length, 0)
})

test('the skip list is anchored and only * is a wildcard', () => {
  assert.equal(matchesSessionGlob('qq-abc', ['qq-*']), true)
  assert.equal(matchesSessionGlob('session-qq-abc', ['qq-*']), false)
  assert.equal(matchesSessionGlob('qq-abc', []), false)
  assert.equal(matchesSessionGlob('qq-abc', undefined), false)
  assert.equal(matchesSessionGlob('a.b', ['a.b']), true)
  assert.equal(matchesSessionGlob('axb', ['a.b']), false)
})
