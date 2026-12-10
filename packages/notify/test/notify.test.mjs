/**
 * End-to-end check of the plugin's wire logic against a local OneBot mock:
 * real listeners, real fetch, no DeepSeek Harness process needed.
 *
 *   node --test test/
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { apply, renderMessage, renderApprovalMessage, callAction, Config, normalizeToken, tokenProblem } from '../lib/index.js'

/** Start a minimal OneBot 11 HTTP endpoint and record what it receives. */
async function startMock() {
  const requests = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        headers: request.headers,
        body: raw ? JSON.parse(raw) : undefined,
      })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 42 } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { requests, port, close: () => new Promise((resolve) => server.close(resolve)) }
}

/** Fake Cordis context that records listeners so a test can emit events. */
function fakeContext(roots, services = {}) {
  const listeners = new Map()
  const logs = []
  return {
    get(name) {
      return services[name]
    },
    listeners,
    logs,
    on(event, optionsOrHandler, maybeHandler) {
      const handler = typeof optionsOrHandler === 'function' ? optionsOrHandler : maybeHandler
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
    },
    emit(event, ...args) {
      for (const handler of listeners.get(event) ?? []) handler(...args)
    },
    // Host 0.2.2 exposes list() only (no roots()); the fake mirrors that.
    agents: { list: () => roots },
    effect(factory) {
      const disposer = factory()
      return () => {
        try { disposer?.() } catch { /* ignore */ }
      }
    },
    logger: {
      info: (line) => logs.push(['info', line]),
      warn: (line) => logs.push(['warn', line]),
    },
  }
}

// Delivery now runs behind an async hop (the optional model summary), so a
// loaded machine can exceed one tick; 150ms keeps the assertions honest without
// making the suite slow.
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))

test('renders a compact Chinese notification body', () => {
  const body = renderMessage({
    sessionId: 'abcdef1234567890',
    cwd: '/root/core',
    reason: 'completed',
    reply: '  已完成\n 迁移  ',
    summaryChars: 100,
  })
  // Metadata lives in the title line; the body only carries the content.
  assert.match(body, /^\[DSH\] core · abcdef12 · 完成$/m)
  assert.match(body, /回复: 已完成 迁移/)
  assert.ok(!body.includes('目录'), body)
})

test('every notification type ends with the fixed 跳转至会话 link', async () => {
  const { renderQuestionMessage, SESSION_LINK_LABEL } = await import('../lib/index.js')
  const sessionUrl = 'https://dsh.example.com/?session=session-abc123'
  const turn = renderMessage({ sessionId: 'session-abc123', reason: 'completed', sessionUrl })
  const question = renderQuestionMessage({ sessionId: 'session-abc123', question: '选哪个？', sessionUrl })
  const approval = renderApprovalMessage({ sessionId: 'session-abc123', toolName: 'Bash', sessionUrl })
  for (const body of [turn, question, approval]) {
    assert.ok(body.endsWith(`\n${SESSION_LINK_LABEL}: ${sessionUrl}`), body)
  }
  // No public URL -> no dead link line.
  assert.ok(!renderMessage({ sessionId: 'session-abc123', reason: 'completed' }).includes(SESSION_LINK_LABEL))
})

test('the 跳转至会话 line is a text hyperlink when the outlet renders markdown', async () => {
  const { renderQuestionMessage, withSessionLink } = await import('../lib/index.js')
  const sessionUrl = 'https://dsh.example.com/?session=session-abc123'
  const turn = renderMessage({ sessionId: 'session-abc123', reason: 'completed', sessionUrl, markdown: true })
  const question = renderQuestionMessage({ sessionId: 'session-abc123', question: '选哪个？', sessionUrl, markdown: true })
  const approval = renderApprovalMessage({ sessionId: 'session-abc123', toolName: 'Bash', sessionUrl, markdown: true })
  for (const body of [turn, question, approval]) {
    // The URL is the link target, never the visible text: no long raw URL in the body.
    assert.ok(body.endsWith(`\n[跳转至会话](${sessionUrl})`), body)
    assert.ok(!body.includes(`跳转至会话: ${sessionUrl}`), body)
  }
  assert.equal(withSessionLink('正文', sessionUrl, true), `正文\n\n[跳转至会话](${sessionUrl})`)
  assert.equal(withSessionLink('正文', sessionUrl), `正文\n跳转至会话: ${sessionUrl}`)
  // No URL -> untouched, in either form.
  assert.equal(withSessionLink('正文', '', true), '正文')
})

test('the turn-end push links to the originating session through dsh-remote', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'session-linked', session: { header: { cwd: '/root/core' } } }
  const asked = []
  const ctx = fakeContext([agent], {
    utilsRemote: {
      publicUrl: 'https://dsh.example.com/',
      sessionUrl(id) {
        asked.push(id)
        return `https://dsh.example.com/?session=${id}`
      },
    },
  })
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'private',
    targetId: '10001',
    notifyOnReasons: ['completed'],
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'session-linked' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'session-linked' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 1)
  assert.deepEqual(asked, ['session-linked'], 'the full originating session id reaches the link service')
  assert.match(mock.requests[0].body.message[0].data.text, /跳转至会话: https:\/\/dsh\.example\.com\/\?session=session-linked/)
})

test('the legacy dshRemote name still links when utilsRemote is absent', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'session-legacy', session: { header: { cwd: '/root/core' } } }
  const asked = []
  const ctx = fakeContext([agent], {
    dshRemote: {
      publicUrl: 'https://legacy.example.com/',
      sessionUrl(id) {
        asked.push(id)
        return `https://legacy.example.com/?session=${id}`
      },
    },
  })
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'private',
    targetId: '10001',
    notifyOnReasons: ['completed'],
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'session-legacy' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'session-legacy' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 1)
  assert.deepEqual(asked, ['session-legacy'])
  assert.match(mock.requests[0].body.message[0].data.text, /https:\/\/legacy\.example\.com\/\?session=session-legacy/)
})

test('idle edge after a completed turn posts exactly one QQ message', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-1', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])

  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    token: 'secret-token',
    targetType: 'private',
    targetId: '10001',
    notifyOnReasons: ['completed'],
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-1' }, { type: 'turn/start', data: { turn: 3 } })
  ctx.emit('session/event', { id: 'sess-1' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '部署完成，3 个服务均已健康' }] } },
  })
  ctx.emit('session/event', { id: 'sess-1' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'running' })
  ctx.emit('agent/status', { agent, status: 'idle' })
  // A second idle edge with no new turn must not notify again.
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 1, 'expected exactly one delivery')
  const [request] = mock.requests
  assert.equal(request.url, '/send_private_msg')
  assert.equal(request.authorization, 'Bearer secret-token')
  assert.equal(request.body.user_id, '10001')
  assert.equal(request.body.message[0].type, 'text')
  assert.match(request.body.message[0].data.text, /部署完成，3 个服务均已健康/)
})

test('group targets use send_group_msg', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-2', session: { header: { cwd: '/tmp' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'group',
    targetId: '20002',
    notifyOnReasons: ['completed'],
    dryRun: false,
    timeoutMs: 3000,
  })
  ctx.emit('session/event', { id: 'sess-2' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-2' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'running' })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 1)
  assert.equal(mock.requests[0].url, '/send_group_msg')
  assert.equal(mock.requests[0].body.group_id, '20002')
})

test('subagent sessions stay silent unless includeSubagents is on', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const root = { id: 'root', session: { header: {} } }
  const child = { id: 'child', session: { header: { origin: 'subagent' } } }
  const ctx = fakeContext([root])
  let includeSubagents = false
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'private',
    targetId: '1',
    notifyOnReasons: ['completed'],
    includeSubagents: { get: () => includeSubagents },
    dryRun: false,
    timeoutMs: 3000,
  })

  // Child agent: header.origin === 'subagent', must be skipped.
  ctx.emit('session/event', { id: 'child' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'child' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent: child, status: 'running' })
  ctx.emit('agent/status', { agent: child, status: 'idle' })

  // Root agent whose turn was aborted, with that reason filtered out.
  ctx.emit('session/event', { id: 'root' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'root' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  ctx.emit('agent/status', { agent: root, status: 'running' })
  ctx.emit('agent/status', { agent: root, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 0)

  // Turning the live switch on lets the same subagent notify.
  includeSubagents = true
  ctx.emit('agent/status', { agent: child, status: 'idle' })
  await settle()
  assert.equal(mock.requests.length, 1)
})

test('dryRun logs instead of calling OneBot', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-3', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'private',
    targetId: '10001',
    notifyOnReasons: ['completed'],
    dryRun: true,
  })
  ctx.emit('session/event', { id: 'sess-3' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-3' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'running' })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 0)
  assert.ok(ctx.logs.some(([level, line]) => level === 'info' && line.includes('dryRun')))
})

test('callAction surfaces a non-ok OneBot retcode', async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ status: 'failed', retcode: 1200, message: 'bad token' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await assert.rejects(
    () => callAction({ endpoint: `http://127.0.0.1:${port}`, token: '', timeoutMs: 3000 }, 'send_private_msg', {}),
    /retcode 1200/,
  )
  await new Promise((resolve) => server.close(resolve))
})

test('error and aborted notify under the default reasons', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-6', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'private',
    targetId: '10001',
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-6' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-6' }, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { message: '429 rate limited', code: 'RATE_LIMIT' } } },
  })
  ctx.emit('agent/status', { agent, status: 'running' })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 1)
  const text = mock.requests[0].body.message[0].data.text
  const [titleLine] = text.split('\n')
  assert.ok(titleLine.endsWith('core · sess-6 · 出错'), titleLine)
  assert.match(text, /错误: 429 rate limited/)
})

test('the fixed templates keep their placeholder rules', async () => {
  const { fill, DEFAULT_TEMPLATE } = await import('../lib/index.js')
  // The fixed template still carries every documented line.
  assert.ok(DEFAULT_TEMPLATE.includes('{reply}'))

  // Empty values drop the whole label line instead of leaving a dangling colon.
  assert.equal(
    fill('会话: {sessionId}\n目录: {cwd}\n回复: {reply}', { sessionId: '01234567', cwd: '', reply: '' }),
    '会话: 01234567',
  )

  // Unknown placeholders stay visible so a typo is obvious.
  assert.equal(fill('{sessionId}/{nope}', { sessionId: 'x' }), 'x/{nope}')

  // The fixed approval body has no configurable template input.
  const approval = renderApprovalMessage({
    sessionId: '0123456789abcdef',
    cwd: '/root/core',
    toolName: 'Bash',
    reason: '执行 ls',
  })
  assert.match(approval, /操作: Bash/)
  assert.match(approval, /原因: 执行 ls/)
})

test('a plugin activated mid-turn still captures the reply and the turn reason', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-7', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'private',
    targetId: '10001',
    dryRun: false,
    timeoutMs: 3000,
  })

  // No turn/start: the plugin activated after the turn had already begun.
  ctx.emit('session/event', { id: 'sess-7' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'mid-turn 回复' }] } },
  })
  ctx.emit('session/event', { id: 'sess-7' }, { type: 'turn/end', data: { turn: 9, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 1)
  assert.match(mock.requests[0].body.message[0].data.text, /回复: mid-turn 回复/)
})

test('the session- prefix does not eat the id', () => {
  const body = renderMessage({
    sessionId: 'session-0123456789abcdef',
    cwd: '/root/core',
    reason: 'completed',
    reply: '',
    summaryChars: 50,
  })
  assert.ok(body.split('\n')[0].includes('01234567'), body)
})

test('reply is flattened to plain text without markdown', () => {
  const body = renderMessage({
    sessionId: 'session-abcdef123456',
    cwd: '/root/core',
    reason: 'completed',
    reply: '## 结论\n\n**已完成** 迁移，见 [文档](https://x)。\n\n```js\nconst a = 1\n```\n\n- 细节一\n- 细节二',
    summaryChars: 200,
  })
  const line = body.split('\n').find((l) => l.startsWith('回复: '))
  assert.ok(line, 'reply line must exist')
  const text = line.slice('回复: '.length)
  for (const marker of ['**', '##', '```', '[', ']', '|', '- ']) {
    assert.ok(!text.includes(marker), `markdown "${marker}" leaked: ${text}`)
  }
  assert.match(text, /已完成 迁移/)
  assert.match(text, /文档/)
  assert.match(text, /细节一/)
})

test('markdown stripping keeps snake_case identifiers', async () => {
  const { plain } = await import('../lib/index.js')
  assert.equal(plain('字段 session_id 和 summary_chars 保留', 80), '字段 session_id 和 summary_chars 保留')
  assert.equal(plain('这是 _斜体_ 文本', 80), '这是 斜体 文本')
})

test('long replies are cut to the configured budget', () => {
  const body = renderMessage({
    sessionId: 'session-abcdef123456',
    cwd: '/root/core',
    reason: 'completed',
    reply: '细节描述'.repeat(200),
    summaryChars: 60,
  })
  const line = body.split('\n').find((l) => l.startsWith('回复: '))
  assert.ok(line.length <= '回复: '.length + 60, `too long: ${line.length}`)
  assert.ok(line.endsWith('…'))
})

test('markdown tables are dropped instead of flattened into word salad', () => {
  const body = renderMessage({
    sessionId: 'session-abcdef123456',
    cwd: '/root/core',
    reason: 'completed',
    reply: '结论如下：\n\n| 项 | 值 |\n|---|---|\n| 结果 | 已修复 |\n\n以上。',
    summaryChars: 200,
  })
  const text = body.split('\n').find((l) => l.startsWith('回复: ')).slice('回复: '.length)
  assert.ok(!text.includes('|'))
  assert.equal(text, '结论如下： 以上。')
})

test('gotify transport posts title/message split from the rendered body', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-10', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: `http://127.0.0.1:${mock.port}`,
    gotifyToken: 'gtfya.test',
    gotifyPriority: 3,
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-10' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-10' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '全部完成' }] } },
  })
  ctx.emit('session/event', { id: 'sess-10' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 1)
  const [request] = mock.requests
  assert.equal(request.url, '/message')
  assert.equal(request.authorization, undefined, 'gotify uses X-Gotify-Key, not Bearer')
  assert.equal(request.headers['x-gotify-key'], 'gtfya.test')
  assert.match(request.body.title, /^\[DSH\] .+ · core · sess-10 · 完成$/)
  assert.ok(!request.body.message.includes('目录'), request.body.message)
  assert.ok(request.body.message.includes('> 全部完成'), request.body.message)
  assert.equal(request.body.priority, 3)
})

test('the gotify outlet renders 跳转至会话 as a text hyperlink, not a raw URL', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-link', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent], {
    utilsRemote: {
      publicUrl: 'https://dsh.example.com/',
      sessionUrl: (id) => `https://dsh.example.com/?session=${id}`,
    },
  })
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: `http://127.0.0.1:${mock.port}`,
    gotifyToken: 'gtfya.test',
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-link' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-link' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  const body = mock.requests[0].body.message
  assert.match(body, /\[跳转至会话\]\(https:\/\/dsh\.example\.com\/\?session=sess-link\)/)
  assert.ok(!body.includes('跳转至会话: https://'), 'the long URL must not be the visible text')
})

test('gotify transport sends the X-Gotify-Key header', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-11', session: { header: {} } }
  const ctx = fakeContext([agent])
  // Re-mock to capture headers that the shared mock does not record.
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: `http://127.0.0.1:${mock.port}`,
    gotifyToken: 'gtfya.secret',
    dryRun: false,
    timeoutMs: 3000,
  })
  ctx.emit('session/event', { id: 'sess-11' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()
  assert.equal(mock.requests.length, 1)
})

test('a pasted token is repaired: IME punctuation, prefix case, missing dot', () => {
  const repaired = normalizeToken('GTFYA。NpNrEmp_EAZqdwV0PAlAn5HUk5NMOOAxUxbF1GU-WCk')
  assert.equal(repaired.value, 'gtfya.NpNrEmp_EAZqdwV0PAlAn5HUk5NMOOAxUxbF1GU-WCk')
  assert.equal(repaired.changed, true)
  assert.equal(tokenProblem(repaired.value), undefined)

  assert.equal(normalizeToken('ｇｔｆｙａ．ａｂｃ１２３').value, 'gtfya.abc123')
  assert.equal(normalizeToken('  "gtfya.abc\u200b"  ').value, 'gtfya.abc')
  assert.equal(normalizeToken('gtfyaabc123').value, 'gtfya.abc123')
  assert.deepEqual(normalizeToken('gtfya.abc123'), { value: 'gtfya.abc123', notes: [], changed: false })
  // An unrelated scheme is left alone.
  assert.equal(normalizeToken('A.abcdef').value, 'A.abcdef')
})

test('gotify delivery repairs a full-width token before sending', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-token-repair', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: `http://127.0.0.1:${mock.port}`,
    gotifyToken: 'GTFYA。NpNrEmp_EAZqdwV0PAlAn5HUk5NMOOAxUxbF1GU-WCk',
    dryRun: false,
    timeoutMs: 3000,
  })
  ctx.emit('session/event', { id: 'sess-token-repair' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-token-repair' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 1)
  assert.equal(
    mock.requests[0].headers['x-gotify-key'],
    'gtfya.NpNrEmp_EAZqdwV0PAlAn5HUk5NMOOAxUxbF1GU-WCk',
  )
  assert.ok(ctx.logs.some(([level, line]) => level === 'warn' && line.includes('repaired token for target "default"')))
})

test('a token that is still not printable ASCII is skipped with a warning', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-token-bad', session: { header: {} } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: `http://127.0.0.1:${mock.port}`,
    gotifyToken: 'gtfya．α',
    dryRun: false,
    timeoutMs: 3000,
  })
  ctx.emit('session/event', { id: 'sess-token-bad' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-token-bad' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 0)
  assert.ok(ctx.logs.some(([level, line]) => level === 'warn' && line.includes('不是可打印 ASCII')))
})

test('ask_user_question tool call notifies after the debounce window', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const ctx = fakeContext([])
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'private',
    targetId: '10001',
    questionDelayMs: 30,
    dryRun: false,
    timeoutMs: 3000,
  })
  ctx.emit('session/event', { id: 's1', header: { cwd: '/root/core' } }, {
    type: 'tool/call',
    data: {
      turn: 1,
      step: 1,
      callId: 'call-1',
      name: 'ask_user_question',
      arguments: JSON.stringify({
        questions: [{ id: 'q', header: '决策', question: '选哪个方案？', detail: '影响回滚', options: [{ label: 'A' }, { label: 'B' }] }],
      }),
    },
  })
  await settle(200)
  assert.equal(mock.requests.length, 1)
  const text = mock.requests[0].body.message[0].data.text
  assert.match(text, /需要你回答/)
  assert.match(text, /选哪个方案/)
  assert.match(text, /A \/ B/)
})

test('an answer that lands inside the debounce window suppresses the question push', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const ctx = fakeContext([])
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'private',
    targetId: '10001',
    questionDelayMs: 200,
    dryRun: false,
    timeoutMs: 3000,
  })
  const session = { id: 's2', header: {} }
  ctx.emit('session/event', session, {
    type: 'tool/call',
    data: { callId: 'call-2', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ question: 'x' }] }) },
  })
  ctx.emit('session/event', session, {
    type: 'tool/result',
    data: { message: { toolCallId: 'call-2', content: [] } },
  })
  await settle(300)
  assert.equal(mock.requests.length, 0)
})

test('a human approval ask notifies; an auto-decided one stays silent', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const ctx = fakeContext([])
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${mock.port}`,
    targetType: 'private',
    targetId: '10001',
    approvalDelayMs: 40,
    dryRun: false,
    timeoutMs: 3000,
  })
  const session = { id: 's3', header: { cwd: '/root/core' } }

  // Auto-decided: ask + decide in the same tick -> no push.
  ctx.emit('session/event', session, { type: 'approval/asked', data: { id: 'a1', toolName: 'Bash' } })
  ctx.emit('session/event', session, { type: 'approval/decided', data: { id: 'a1', outcome: 'rejected' } })

  // Genuinely waiting: no decision arrives -> push.
  ctx.emit('session/event', session, {
    type: 'approval/asked',
    data: { id: 'a2', toolName: 'Write', reason: '需要写入 /etc/hosts' },
  })
  await settle(250)

  assert.equal(mock.requests.length, 1)
  const text = mock.requests[0].body.message[0].data.text
  assert.match(text, /需要授权/)
  assert.match(text, /操作: Write/)
  assert.match(text, /需要写入/)
})

// ---- 设备标识 / 多目标 / 外网网关 ----

test('the fixed message shows the device label', async () => {
  const { renderMessage, DEFAULT_TEMPLATE } = await import('../lib/index.js')
  // The device moved into the title line; the body must not repeat it.
  assert.ok(!DEFAULT_TEMPLATE.includes('设备'), 'the body must not repeat the device')
  const body = renderMessage({
    sessionId: 'session-0123456789abcdef',
    cwd: '/root/core',
    reason: 'completed',
    reply: 'done',
    summaryChars: 50,
    device: '办公本',
    host: 'host-a',
  })
  assert.match(body.split('\n')[0], /^\[DSH\] 办公本 · core · /)
})

test('one event fans out to every matching target with its own token and priority', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-20', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    targets: [
      { name: 'qq-main', url: `http://127.0.0.1:${mock.port}`, token: 'gtfya.main', priority: 3 },
      { name: 'qq-alt', url: `http://127.0.0.1:${mock.port}`, token: 'gtfya.alt', priority: 7 },
    ],
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-20' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-20' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle(150)

  assert.equal(mock.requests.length, 2, 'both targets must receive the message')
  const keys = mock.requests.map((request) => request.headers['x-gotify-key']).sort()
  assert.deepEqual(keys, ['gtfya.alt', 'gtfya.main'])
  const priorities = mock.requests.map((request) => request.body.priority).sort()
  assert.deepEqual(priorities, [3, 7])
  for (const request of mock.requests) {
    assert.ok(request.body.title.includes('sess-20'), request.body.title)
  }
})

test('targets pinned to other devices are skipped', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-21', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    deviceName: 'host-a',
    deviceLabel: '办公本',
    targets: [
      { name: 'for-a', url: `http://127.0.0.1:${mock.port}`, token: 'gtfya.a', devices: ['办公本'] },
      { name: 'for-b', url: `http://127.0.0.1:${mock.port}`, token: 'gtfya.b', devices: ['host-b'] },
    ],
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-21' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-21' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle(120)

  assert.equal(mock.requests.length, 1)
  assert.equal(mock.requests[0].headers['x-gotify-key'], 'gtfya.a')
})

test('deviceInTitle prefixes the Gotify title; custom headers are sent', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-22', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: `http://127.0.0.1:${mock.port}`,
    gotifyToken: 'gtfya.hdr',
    gotifyHeaders: { 'X-Relay-Auth': 'relay-secret', 'X-Gotify-Key': 'should-be-overridden' },
    deviceLabel: '办公本',
    deviceInTitle: true,
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-22' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-22' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle(120)

  assert.equal(mock.requests.length, 1)
  const [request] = mock.requests
  assert.match(request.body.title, /^\[办公本\] \[DSH\] 办公本 · core · sess-22 · 完成$/)
  assert.equal(request.headers['x-relay-auth'], 'relay-secret')
  assert.equal(request.headers['x-gotify-key'], 'gtfya.hdr', 'token must win over custom headers')
})

test('targets can come from the environment as JSON (for per-device secrets)', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-23', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  process.env.DSH_QQ_NOTIFY_TARGETS = JSON.stringify([
    { name: 'env-target', url: `http://127.0.0.1:${mock.port}`, token: 'gtfya.env', priority: 5 },
  ])
  process.env.DSH_QQ_NOTIFY_DEVICE = 'env-device'
  t.after(() => {
    delete process.env.DSH_QQ_NOTIFY_TARGETS
    delete process.env.DSH_QQ_NOTIFY_DEVICE
  })
  apply(ctx, { enabled: true, transport: 'gotify', dryRun: false, timeoutMs: 3000 })

  ctx.emit('session/event', { id: 'sess-23' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-23' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle(120)

  assert.equal(mock.requests.length, 1)
  assert.equal(mock.requests[0].headers['x-gotify-key'], 'gtfya.env')
  assert.ok(mock.requests[0].body.title.includes('env-device'), mock.requests[0].body.title)
})

test('a target missing url/token is skipped without failing the others', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-24', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    targets: [
      // Kept by normalizeTargets (has a url) but skipped at send time (no token).
      { name: 'broken', url: 'https://unused.example', token: '' },
      { name: 'ok', url: `http://127.0.0.1:${mock.port}`, token: 'gtfya.ok' },
    ],
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-24' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-24' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle(120)

  assert.equal(mock.requests.length, 1)
  assert.equal(mock.requests[0].headers['x-gotify-key'], 'gtfya.ok')
  assert.ok(
    ctx.logs.some(([level, line]) => level === 'warn' && line.includes('broken')),
    'the skipped target should be reported',
  )
})

test('normalizeTargets drops malformed entries and fills defaults', async () => {
  const { normalizeTargets } = await import('../lib/index.js')
  const list = normalizeTargets([
    null,
    'nope',
    { url: 'https://a.example', token: 't1' },
    { name: 'b', url: 'https://b.example', token: 't2', priority: 9, devices: ['host-b', '', 42] },
    { name: 'empty' },
  ], 4)
  assert.equal(list.length, 2)
  assert.deepEqual(list[0], {
    name: 'target-1', url: 'https://a.example', token: 't1', priority: 4, devices: [],
  })
  assert.deepEqual(list[1], {
    name: 'b', url: 'https://b.example', token: 't2', priority: 9, devices: ['host-b'],
  })
})

// ---- dsh-utils bundle wiring ----

test('the component declares its mount identity, service, and settings schema', async () => {
  const mod = await import('../lib/index.js')
  assert.equal(mod.name, 'dsh-notify')
  assert.equal(mod.inject, undefined, 'the component reads no Host service (subagent detection is session-header based)')
  assert.ok(mod.Config, 'the bundle needs a Config export for the settings page')
})

test('Config refs carry the documented defaults without a settings document', async () => {
  const { Config, normalizeOptions } = await import('../lib/index.js')
  const config = Config({})
  assert.equal(config.dryRun.get(), true, 'dryRun stays on until the user turns it off')
  assert.equal(config.transport.get(), 'gotify')
  assert.deepEqual(config.notifyOnReasons.get(), ['completed', 'error', 'aborted'])
  assert.deepEqual(config.targets.get(), [])
  assert.equal(config.timeoutMs.get(), 8000)
  // The Loader hands these same live refs to apply; normalizeOptions folds them.
  const options = normalizeOptions(config)
  assert.equal(options.dryRun, true)
  assert.equal(options.deviceName.length > 0, true)
  assert.equal(options.targets.length, 1, 'the single-url fields become the default target')
})

test('live settings refs are re-read on every event', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-live', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  const dryRun = { value: true }
  apply(ctx, {
    enabled: { get: () => true },
    transport: { get: () => 'onebot' },
    endpoint: { get: () => `http://127.0.0.1:${mock.port}` },
    targetType: { get: () => 'private' },
    targetId: { get: () => '10001' },
    notifyOnReasons: { get: () => ['completed'] },
    timeoutMs: { get: () => 3000 },
    dryRun: { get: () => dryRun.value },
  })

  ctx.emit('session/event', { id: 'sess-live' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-live' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()
  assert.equal(mock.requests.length, 0, 'dryRun was still on')
  assert.ok(ctx.logs.some(([level, line]) => level === 'info' && line.includes('dryRun')))

  dryRun.value = false
  ctx.emit('session/event', { id: 'sess-live' }, { type: 'turn/start', data: { turn: 2 } })
  ctx.emit('session/event', { id: 'sess-live' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()
  assert.equal(mock.requests.length, 1, 'the same instance picked up the new value')
})


// ---- secrets from the environment ----

test('gotify url still expands ENV; the token is explicit and ignores the environment', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-env1', session: { header: { cwd: '/root/core' } } }
  const ctx = fakeContext([agent])
  process.env.DSU_TEST_GOTIFY_URL = 'http://127.0.0.1:' + mock.port
  process.env.DSH_QQ_NOTIFY_GOTIFY_TOKEN = 'gtfya.from-env'
  t.after(() => {
    delete process.env.DSU_TEST_GOTIFY_URL
    delete process.env.DSH_QQ_NOTIFY_GOTIFY_TOKEN
  })
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: '${DSU_TEST_GOTIFY_URL}',
    gotifyToken: 'gtfya.explicit',
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-env1' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-env1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle(150)

  assert.equal(mock.requests.length, 1)
  assert.equal(mock.requests[0].headers['x-gotify-key'], 'gtfya.explicit')
  assert.ok(mock.requests[0].body.title.includes('core'), mock.requests[0].body.title)
})

test('gotifyToken is a write-only secret in the settings schema', () => {
  const json = Config.toJSON()
  const refs = Object.values(json.refs ?? {})
  const field = refs.find((ref) => typeof ref?.meta?.description === 'string' && ref.meta.description.startsWith('Gotify application token'))
  assert.ok(field, 'gotifyToken schema ref not found')
  assert.equal(field.meta.role, 'secret')
})

test('an empty gotifyToken resolves as unset so the browser can report presence truthfully', () => {
  assert.equal(Config({}).gotifyToken?.get?.(), undefined)
  assert.equal(Config({ gotifyToken: '' }).gotifyToken?.get?.(), undefined)
  assert.equal(Config({ gotifyToken: '   ' }).gotifyToken?.get?.(), undefined)
  assert.equal(Config({ gotifyToken: 'gtfya.test' }).gotifyToken?.get?.(), 'gtfya.test')
})

test('per-target urlEnv/tokenEnv name the variables and ${ENV:-fallback} keeps a default', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  process.env.DSU_TARGET_URL = 'http://127.0.0.1:' + mock.port
  process.env.DSU_TARGET_TOKEN = 'gtfya.target-env'
  t.after(() => {
    delete process.env.DSU_TARGET_URL
    delete process.env.DSU_TARGET_TOKEN
  })
  const agent = { id: 'sess-env2', session: { header: {} } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    targets: [
      { name: 'env', urlEnv: 'DSU_TARGET_URL', tokenEnv: 'DSU_TARGET_TOKEN' },
      { name: 'fallback', url: '${DSU_TARGET_URL}', token: '${DSU_MISSING_TOKEN:-gtfya.fallback}' },
    ],
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-env2' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle(150)

  const keys = mock.requests.map((request) => request.headers['x-gotify-key']).sort()
  assert.deepEqual(keys, ['gtfya.fallback', 'gtfya.target-env'])
})

test('an unset ${ENV} reference leaves the target without a token instead of sending the literal text', async () => {
  const { normalizeTargets } = await import('../lib/index.js')
  process.env.DSU_SET_VAR = 'x'
  const list = normalizeTargets([
    { name: 'a', url: 'https://${DSU_SET_VAR}.example', token: '${DSU_UNSET_VAR:-from-default}' },
    { name: 'b', url: 'https://b.example', token: '${DSU_UNSET_VAR}' },
  ])
  delete process.env.DSU_SET_VAR
  assert.equal(list.length, 2)
  assert.equal(list[0].url, 'https://x.example')
  assert.equal(list[0].token, 'from-default')
  assert.equal(list[1].token, '')
})

test('a markdown outlet keeps the reply as a quote and the rest as bullets', async () => {
  const { renderQuestionMessage } = await import('../lib/index.js')
  const body = renderMessage({
    sessionId: 'session-878e75f4-aaaa',
    cwd: '/root/core',
    sessionName: '通知改 markdown',
    reason: 'completed',
    reply: '部署完成，3 个服务均已健康',
    device: '办公本',
    markdown: true,
  })
  assert.equal(body, [
    '[DSH] 办公本 · core · 通知改 markdown · 完成',
    '> 部署完成，3 个服务均已健康',
  ].join('\n'))

  // An absent reply leaves no dangling quote; the error keeps its bullet.
  const failed = renderMessage({
    sessionId: 'session-878e75f4-aaaa', cwd: '/root/core', reason: 'error', error: 'upstream 500', markdown: true,
  })
  assert.equal(failed, [
    '[DSH] core · 878e75f4 · 出错',
    '- **错误**: upstream 500',
  ].join('\n'))
  assert.ok(!failed.includes('>'))

  // Free text is still plain-cleaned, so a reply cannot inject markdown.
  const injected = renderMessage({
    sessionId: 's', reason: 'completed', reply: '**粗体** `code` [x](http://evil)', markdown: true,
  })
  assert.ok(!injected.includes('**粗体**'))
  assert.ok(!injected.includes('](http://evil)'))

  // Approval puts the tool name in code; a missing tool drops its bullet.
  const approval = renderApprovalMessage({ sessionId: 's', toolName: 'Bash', reason: 'rm -rf /tmp/x', markdown: true })
  assert.ok(approval.includes('- **操作**: `Bash`'), approval)
  const noTool = renderApprovalMessage({ sessionId: 's', reason: 'rm -rf /tmp/x', markdown: true })
  assert.ok(!noTool.includes('操作'), noTool)
  assert.ok(!noTool.includes('``'), noTool)

  const question = renderQuestionMessage({ sessionId: 's', question: '选哪个？', options: '允许一次 / 拒绝', markdown: true })
  assert.ok(question.includes('- **问题**: 选哪个？'), question)
  assert.ok(question.includes('- **选项**: 允许一次 / 拒绝'), question)
})
test('the title is [DSH] 设备 · 目录 · 会话名 · 状态', async () => {
  const { noticeTitle, dirNameOf } = await import('../lib/index.js')
  const line = (input) => renderMessage({ reason: 'completed', ...input }).split('\n')[0]

  assert.equal(line({ sessionId: 's1', cwd: '/root/core/projects/dsh-utils', sessionName: '部署隧道', device: '办公本' }),
    '[DSH] 办公本 · dsh-utils · 部署隧道 · 完成')
  // No generated title yet -> the short id stands in; a missing device leaves no gap.
  assert.equal(line({ sessionId: 'session-abcdef123456', cwd: '/root/core' }), '[DSH] core · abcdef12 · 完成')
  // The home directory reads as ~ instead of its bare basename, whatever it is.
  assert.equal(dirNameOf(homedir()), '~')
  assert.equal(dirNameOf(''), '')
  assert.equal(noticeTitle([]), '[DSH]')
})

test('the generated session title lands in the notification title', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-titled', session: { header: { cwd: '/root/core/projects/dsh-utils' } } }
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: `http://127.0.0.1:${mock.port}`,
    gotifyToken: 'gtfya.test',
    deviceLabel: '办公本',
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-titled' }, { type: 'session/title', data: { title: '改通知排版', messageSeqs: [], source: { kind: 'fallback' } } })
  ctx.emit('session/event', { id: 'sess-titled' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-titled' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle()

  assert.equal(mock.requests.length, 1)
  assert.equal(mock.requests[0].body.title, '[DSH] 办公本 · dsh-utils · 改通知排版 · 完成')
})

test('summarizeReply: one-shot completion with the markdown stripped', async () => {
  const { summarizeReply, needsSummary } = await import('../lib/summarize.js')
  const captured = []
  const llm = {
    async *stream(options) {
      captured.push(options)
      yield { type: 'text-delta', index: 0, text: '**整合** 3 个服务' }
      yield { type: 'text-delta', index: 0, text: '，`health` 全绿。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const out = await summarizeReply(llm, { provider: 'p', model: 'm' }, '很长的回复', { timeoutMs: 1000, maxChars: 60 })
  assert.equal(out, '整合 3 个服务，health 全绿。')
  assert.equal(captured.length, 1)
  assert.equal(captured[0].provider, 'p')
  assert.equal(captured[0].temperature, 0)
  assert.match(captured[0].system, /Simplified Chinese/)
  assert.equal(needsSummary('x'.repeat(10), 20), false)
  assert.equal(needsSummary('x'.repeat(30), 20), true)

  const errored = { async *stream() { yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } } } }
  assert.equal(await summarizeReply(errored, { provider: 'p', model: 'm' }, 'x', { timeoutMs: 1000, maxChars: 60 }), undefined)
})

test('an over-budget reply is summarized by the host model before sending', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-sum', session: { header: { cwd: '/root/core' } } }
  const longReply = '第一步先看日志，第二步改配置，第三步重启服务，第四步复查健康检查与端口。'.repeat(3)
  const seen = []
  const ctx = fakeContext([agent], {
    llm: {
      async *stream(options) {
        seen.push(options)
        yield { type: 'text-delta', index: 0, text: '三个服务都已部署，健康检查全绿' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  })
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: `http://127.0.0.1:${mock.port}`,
    gotifyToken: 'gtfya.test',
    summaryProvider: 'p',
    summaryModel: 'm',
    summaryChars: 40,
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-sum' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-sum' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: longReply }] } } })
  ctx.emit('session/event', { id: 'sess-sum' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle(150)

  assert.equal(seen.length, 1, 'the summary model is called exactly once')
  assert.equal(mock.requests.length, 1)
  assert.match(mock.requests[0].body.message, /> 三个服务都已部署，健康检查全绿/)
  assert.ok(!mock.requests[0].body.message.includes('第一步'), mock.requests[0].body.message)
})

test('without an llm service the reply falls back to the plain cut', async (t) => {
  const mock = await startMock()
  t.after(() => mock.close())
  const agent = { id: 'sess-cut', session: { header: { cwd: '/root/core' } } }
  const longReply = '第一步先看日志，第二步改配置，第三步重启服务，第四步复查健康检查与端口。'.repeat(3)
  const ctx = fakeContext([agent])
  apply(ctx, {
    enabled: true,
    transport: 'gotify',
    gotifyUrl: `http://127.0.0.1:${mock.port}`,
    gotifyToken: 'gtfya.test',
    summaryChars: 40,
    dryRun: false,
    timeoutMs: 3000,
  })

  ctx.emit('session/event', { id: 'sess-cut' }, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', { id: 'sess-cut' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: longReply }] } } })
  ctx.emit('session/event', { id: 'sess-cut' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('agent/status', { agent, status: 'idle' })
  await settle(150)

  assert.equal(mock.requests.length, 1)
  assert.ok(mock.requests[0].body.message.includes('…'), mock.requests[0].body.message)
})

// ---- 提问卡片：单题单选的选项按钮 ----

/** Minimal relay stub: records every card call and reports a click. */
async function startRelayMock(choice = '1') {
  const requests = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: raw ? JSON.parse(raw) : undefined })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(request.method === 'GET' ? JSON.stringify({ state: 'clicked', choice }) : '{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { requests, port, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('a single-select question is answered from the card with no text push', async (t) => {
  const text = await startMock()
  const relay = await startRelayMock('1')
  t.after(() => text.close())
  t.after(() => relay.close())
  const ctx = fakeContext([], {
    utilsApprovalRelay: { relayInfo: () => ({ relayUrl: `http://127.0.0.1:${relay.port}`, sharedKey: 'shared' }) },
  })
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${text.port}`,
    targetType: 'private',
    targetId: '10001',
    questionDelayMs: 30,
    dryRun: false,
    timeoutMs: 3000,
  })
  const session = { id: 's-q1', header: { cwd: '/root/core' } }
  const questions = [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }]
  ctx.emit('session/event', session, {
    type: 'tool/call',
    data: { callId: 'call-1', name: 'ask_user_question', arguments: JSON.stringify({ questions }) },
  })

  const answerer = ctx.listeners.get('user-questions/request')[0]
  assert.equal(typeof answerer, 'function')
  const answer = await answerer(
    { questions, agent: { id: 's-q1', session: { header: { cwd: '/root/core' } } }, wait: { callId: 'call-1' } },
    () => new Promise(() => {}),
  )
  await settle(200)

  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['B'] }] })
  assert.equal(text.requests.length, 0, 'the card replaces the text push')
  const created = relay.requests.find((request) => request.method === 'POST' && request.body?.choices)
  assert.ok(created, 'a card with choices was created')
  assert.deepEqual(created.body.choices, ['A', 'B'])
  assert.match(created.body.markdown, /选哪个？/)
  const settled = relay.requests.find((request) => request.url.endsWith('/settle'))
  assert.equal(settled.body.outcome, 'answered')
  assert.equal(settled.headers['x-approval-key'], 'shared')
})

test('a multi-question request is not carded and keeps the text push', async (t) => {
  const text = await startMock()
  const relay = await startRelayMock()
  t.after(() => text.close())
  t.after(() => relay.close())
  const ctx = fakeContext([], {
    utilsApprovalRelay: { relayInfo: () => ({ relayUrl: `http://127.0.0.1:${relay.port}`, sharedKey: 'shared' }) },
  })
  apply(ctx, {
    enabled: true,
    transport: 'onebot',
    endpoint: `http://127.0.0.1:${text.port}`,
    targetType: 'private',
    targetId: '10001',
    questionDelayMs: 30,
    dryRun: false,
    timeoutMs: 3000,
  })
  const session = { id: 's-q2', header: { cwd: '/root/core' } }
  const questions = [
    { id: 'q1', question: '第一个', options: [{ label: 'A' }] },
    { id: 'q2', question: '第二个', options: [{ label: 'B' }] },
  ]
  ctx.emit('session/event', session, {
    type: 'tool/call',
    data: { callId: 'call-2', name: 'ask_user_question', arguments: JSON.stringify({ questions }) },
  })

  const answerer = ctx.listeners.get('user-questions/request')[0]
  const answer = await answerer(
    { questions, agent: { id: 's-q2', session: { header: { cwd: '/root/core' } } }, wait: { callId: 'call-2' } },
    async () => ({ answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: ['B'] }] }),
  )
  await settle(200)

  assert.equal(answer.answers.length, 2)
  assert.equal(relay.requests.length, 0, 'no card for a batch')
  assert.equal(text.requests.length, 1, 'the text push still happens')
  assert.match(text.requests[0].body.message[0].data.text, /需要你回答/)
})
