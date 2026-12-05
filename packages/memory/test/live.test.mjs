/**
 * Live smoke test against a running basic-memory MCP server.
 *
 * It is skipped unless `DSH_UTILS_MEMORY_SMOKE=1`, so the regular `pnpm test`
 * stays offline. When enabled it creates one scratch note under `global/`,
 * reads it back, searches for it, deletes it, and verifies the delete — the
 * same write/read/change path the curated tools use.
 *
 *   DSH_UTILS_MEMORY_SMOKE=1 DSH_UTILS_MEMORY_URL=http://127.0.0.1:8010/mcp \
 *     pnpm --filter @xi4z/dsh-utils-memory test
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { BmClient, resultJson, resultText } from '../lib/index.js'

const enabled = process.env.DSH_UTILS_MEMORY_SMOKE === '1'
const url = process.env.DSH_UTILS_MEMORY_URL ?? 'http://127.0.0.1:8010/mcp'
const project = process.env.DSH_UTILS_MEMORY_PROJECT ?? 'main'
const headers = process.env.DSH_UTILS_MEMORY_HEADERS === undefined
  ? {}
  : JSON.parse(process.env.DSH_UTILS_MEMORY_HEADERS)

test('live basic-memory write, read, search and delete roundtrip', { skip: !enabled }, async () => {
  const title = 'dsh-utils-memory-smoke-' + process.pid + '-' + Date.now()
  const client = new BmClient({
    url: () => url,
    headers: () => headers,
    clientName: 'dsh-memory-smoke',
    clientVersion: '0.0.1',
    connectTimeoutMs: () => 10_000,
    logger: { info() {}, warn() {} },
  })
  try {
    const written = resultJson(await client.call('bm_write', {
      title,
      directory: 'global',
      content: '- [test] smoke note created by dsh-utils memory live test',
      project,
      tags: ['smoke', 'dsh-utils'],
      output_format: 'json',
    }, { timeoutMs: 30_000 }), 'bm_write')
    assert.equal(written.title, title)
    const identifier = String(written.permalink)

    const read = resultJson(await client.call('bm_read', {
      identifier,
      project,
      output_format: 'json',
    }, { timeoutMs: 30_000 }), 'bm_read')
    assert.match(String(read.content), /smoke note created/)

    const updated = resultJson(await client.call('bm_edit', {
      identifier,
      command: 'append',
      content: '- [test] second observation',
      project,
      output_format: 'json',
    }, { timeoutMs: 30_000 }), 'bm_edit')
    assert.equal(updated.title, title)

    const found = resultJson(await client.call('bm_search', {
      query: title,
      project,
      output_format: 'json',
    }, { timeoutMs: 30_000 }), 'bm_search')
    assert.ok(Array.isArray(found.results))

    const deleted = resultJson(await client.call('bm_delete', {
      identifier,
      expected_checksum: String(updated.checksum),
      project,
      output_format: 'json',
    }, { timeoutMs: 30_000 }), 'bm_delete')
    assert.equal(deleted.title, title)

    const missing = await client.call('bm_read', { identifier, project, output_format: 'json' }, { timeoutMs: 30_000 })
    assert.equal(missing.isError, true)
    assert.match(resultText(missing), /NOT_FOUND|No note matches|not found|does not exist/i)
  } finally {
    // Best-effort cleanup if an assertion failed before the delete.
    await client.call('bm_delete', { identifier: title, project, output_format: 'json' }, { timeoutMs: 20_000 })
      .catch(() => undefined)
    await client.close()
  }
})
