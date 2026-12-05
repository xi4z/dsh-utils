/**
 * Unit tests for the pure parts of the memory component: settings folding,
 * upstream argument builders, result parsing and formatting. No basic-memory
 * server is required; the live MCP roundtrip is covered by the manual smoke
 * script documented in the README.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SETTINGS,
  buildContextArgs,
  buildForgetArgs,
  buildReadArgs,
  buildRememberArgs,
  buildSearchArgs,
  buildUpdateArgs,
  connectionKey,
  formatContext,
  formatForget,
  formatRead,
  formatRecall,
  formatWrite,
  normalizeHeaders,
  normalizeRelativePath,
  normalizeSearchMode,
  normalizeSettings,
  normalizeUrl,
  resultJson,
} from '../lib/index.js'

const SETTINGS = normalizeSettings({
  project: 'main',
  directory: 'repos/dsh-utils',
  defaultSearchMode: 'text',
  maxResults: 4,
})

test('normalizeSettings clamps numbers, modes and empty text', () => {
  const settings = normalizeSettings({
    url: '  ',
    project: '   ',
    directory: '/repos/dsh-utils/',
    defaultSearchMode: 'bogus',
    maxResults: 99,
    toolCallTimeoutMs: 5,
    connectTimeoutMs: 10_000_000,
    tools: { forget: true },
  })
  assert.equal(settings.url, DEFAULT_SETTINGS.url)
  assert.equal(settings.project, 'main')
  assert.equal(settings.directory, 'repos/dsh-utils')
  assert.equal(settings.defaultSearchMode, 'text')
  assert.equal(settings.maxResults, 20)
  assert.equal(settings.toolCallTimeoutMs, 1_000)
  assert.equal(settings.connectTimeoutMs, 120_000)
  assert.equal(settings.tools.forget, true)
  assert.equal(settings.tools.recall, true)
})

test('headers are trimmed, string-only and part of the connection identity', () => {
  const headers = normalizeHeaders({ authorization: ' Bearer x ', ' x-empty ': ' ', count: 3, '': 'x' })
  assert.deepEqual({ ...headers }, { authorization: 'Bearer x' })
  assert.deepEqual({ ...normalizeSettings({ headers: { authorization: 'Bearer x' } }).headers }, { authorization: 'Bearer x' })
  assert.notEqual(
    connectionKey('http://127.0.0.1:8010/mcp', { authorization: 'Bearer x' }),
    connectionKey('http://127.0.0.1:8010/mcp', {}),
  )
  assert.equal(
    connectionKey('http://127.0.0.1:8010/mcp', { authorization: 'Bearer x' }),
    connectionKey('http://127.0.0.1:8010/mcp', { authorization: 'Bearer x' }),
  )
})

test('url and mode helpers reject unusable values', () => {
  assert.equal(normalizeUrl('http://127.0.0.1:8010/mcp'), 'http://127.0.0.1:8010/mcp')
  assert.equal(normalizeUrl('file:///tmp/x'), DEFAULT_SETTINGS.url)
  assert.equal(normalizeSearchMode('semantic', 'text'), 'semantic')
  assert.equal(normalizeSearchMode('nope', 'text'), 'text')
  assert.equal(normalizeRelativePath(' /repos/x/ '), 'repos/x')
})

test('buildSearchArgs applies the configured project, mode, path and bound', () => {
  const args = buildSearchArgs({ query: '部署', path: '/repos/dsh-utils/', limit: 99 }, SETTINGS)
  assert.deepEqual(args, {
    query: '部署',
    project: 'main',
    mode: 'text',
    page_size: 20,
    output_format: 'json',
    path: 'repos/dsh-utils',
  })
})

test('buildSearchArgs keeps an explicit project and since', () => {
  const args = buildSearchArgs({ query: 'q', project: 'other', since: '30d' }, SETTINGS)
  assert.equal(args.project, 'other')
  assert.equal(args.since, '30d')
  assert.equal(args.path, undefined)
})

test('buildReadArgs defaults the token budget and bounds line input', () => {
  const args = buildReadArgs({ identifier: 'note', startLine: 3, endLine: 9, maxTokens: 999_999 }, SETTINGS)
  assert.equal(args.identifier, 'note')
  assert.equal(args.project, 'main')
  assert.equal(args.start_line, 3)
  assert.equal(args.end_line, 9)
  assert.equal(args.max_tokens, 32_000)
  assert.equal(args.output_format, 'json')
})

test('buildRememberArgs create uses title and directory', () => {
  const plan = buildRememberArgs({
    content: '- [decision] keep it small',
    title: 'Scope decision',
    tags: ['dsh-utils', ' '],
  }, SETTINGS)
  assert.equal(plan.tool, 'bm_write')
  assert.equal(plan.args.title, 'Scope decision')
  assert.equal(plan.args.directory, 'repos/dsh-utils')
  assert.deepEqual(plan.args.tags, ['dsh-utils'])
  assert.equal(plan.args.overwrite, false)
  assert.equal(plan.args.expected_checksum, undefined)
})

test('buildRememberArgs append requires an identifier and maps to bm_edit', () => {
  const plan = buildRememberArgs({
    content: '- [test] appended',
    mode: 'append',
    identifier: 'main/global/note',
  }, SETTINGS)
  assert.equal(plan.tool, 'bm_edit')
  assert.equal(plan.args.command, 'append')
  assert.equal(plan.args.identifier, 'main/global/note')
  assert.throws(() => buildRememberArgs({ content: 'x', mode: 'append' }, SETTINGS), /requires identifier/)
})

test('buildRememberArgs replace requires an identifier and passes the checksum', () => {
  const plan = buildRememberArgs({
    content: 'replacement',
    mode: 'replace',
    identifier: 'main/global/note',
    expectedChecksum: 'abc',
  }, SETTINGS)
  assert.equal(plan.tool, 'bm_write')
  assert.equal(plan.args.overwrite, true)
  assert.equal(plan.args.expected_checksum, 'abc')
  assert.throws(
    () => buildRememberArgs({ content: 'x', mode: 'replace', title: 'only a title' }, SETTINGS),
    /exact note to overwrite/,
  )
})

test('buildRememberArgs create needs a title or identifier', () => {
  assert.throws(() => buildRememberArgs({ content: 'x' }, SETTINGS), /requires title or identifier/)
})

test('buildUpdateArgs validates command-specific fields', () => {
  const args = buildUpdateArgs({
    identifier: 'note',
    command: 'find_replace',
    content: 'new',
    findText: 'old',
    expectedReplacements: 2,
    expectedChecksum: 'sum',
  }, SETTINGS)
  assert.equal(args.command, 'find_replace')
  assert.equal(args.find_text, 'old')
  assert.equal(args.expected_replacements, 2)
  assert.equal(args.expected_checksum, 'sum')
  assert.throws(
    () => buildUpdateArgs({ identifier: 'note', command: 'find_replace', content: 'new' }, SETTINGS),
    /findText/,
  )
  assert.throws(
    () => buildUpdateArgs({ identifier: 'note', command: 'replace_section', content: 'new' }, SETTINGS),
    /section/,
  )
})

test('buildContextArgs and buildForgetArgs use bounded defaults', () => {
  const context = buildContextArgs({ identifier: 'note', depth: 9 }, SETTINGS)
  assert.equal(context.depth, 5)
  assert.equal(context.project, 'main')
  assert.equal(context.output_format, 'json')
  const forget = buildForgetArgs({ identifier: 'note', expectedChecksum: 'sum' }, SETTINGS)
  assert.equal(forget.expected_checksum, 'sum')
  assert.equal(forget.project, 'main')
})

test('resultJson surfaces a tool-level error and parses JSON text', () => {
  assert.throws(() => resultJson({
    isError: true,
    content: [{ type: 'text', text: 'no such note' }],
  }, 'bm_read'), /no such note/)
  assert.deepEqual(resultJson({
    isError: false,
    content: [{ type: 'text', text: '{"results":[]}' }],
  }, 'bm_search'), { results: [] })
  assert.deepEqual(resultJson({ isError: false, content: [{ type: 'text', text: 'not json' }] }, 'bm_read'), { raw: 'not json' })
})

test('formatRecall explains an empty result instead of inventing one', () => {
  const text = formatRecall({ results: [] }, { query: '部署', project: 'main', mode: 'semantic' })
  assert.match(text, /No memory matched/)
  assert.match(text, /do not fabricate/)
})

test('formatRecall renders hits with permalink, path and excerpt', () => {
  const text = formatRecall({
    results: [{
      title: 'Docker deploy',
      permalink: 'main/global/docker-deploy',
      file_path: 'global/docker-deploy.md',
      matched_chunk: '  container runs on 8010  ',
      score: 0.75,
    }],
    total: 1,
  }, { query: 'docker', project: 'main', mode: 'text' })
  assert.match(text, /Memory hits for "docker"/)
  assert.match(text, /Docker deploy — main\/global\/docker-deploy \[global\/docker-deploy.md\] \(score 0.75\)/)
  assert.match(text, /container runs on 8010/)
})

test('formatRead carries the checksum that a later edit needs', () => {
  const text = formatRead({
    title: 'Note',
    permalink: 'main/global/note',
    file_path: 'global/note.md',
    checksum: 'abc123',
    content: '# Note\n\n- body',
  })
  assert.match(text, /checksum: abc123/)
  assert.match(text, /# Note/)
})

test('formatContext renders observations and related notes', () => {
  const text = formatContext({
    results: [{
      primary_result: { title: 'Note', permalink: 'main/global/note', content: 'seed body' },
      observations: [{ category: 'decision', content: 'keep it small' }],
      related_results: [{ primary_result: { title: 'Other', permalink: 'main/global/other' } }],
    }],
  })
  assert.match(text, /Note — main\/global\/note/)
  assert.match(text, /\[decision\] keep it small/)
  assert.match(text, /Other — main\/global\/other/)
})

test('formatWrite and formatForget name the outcome and the checksum', () => {
  const created = formatWrite({
    title: 'Note',
    permalink: 'main/global/note',
    file_path: 'global/note.md',
    checksum: 'sum',
    similar_notes: [{ title: 'Near', permalink: 'main/global/near' }],
  }, 'create')
  assert.match(created, /^Created "Note"/)
  assert.match(created, /checksum: sum/)
  assert.match(created, /prefer appending/)
  const deleted = formatForget({ title: 'Note', file_path: 'global/note.md' })
  assert.match(deleted, /^Deleted "Note"/)
})
