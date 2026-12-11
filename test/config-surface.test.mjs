/**
 * Config-surface guard.
 *
 * Two copies of one default always drift. `cordis.patch.yml` used to carry 45
 * config values, and all 45 were copies of a Config-schema default (44 exact,
 * plus an `ignoreDirs` list that differed only in the `.dsh` entry the walker
 * always ignores anyway). The README config tables had already drifted the
 * other way: they promised `https://github.com/xi4z/Agents` as `defaultRepoUrl`
 * four releases after 2.0.1 stopped shipping a default repository address.
 *
 * The schema is the single source of truth, so this test enforces both
 * directions:
 *
 * - the bundle patch mounts rows and ships no config (defaults are the schema's);
 * - every default a README table documents still equals the schema default.
 *
 * Values are read from the built `lib/`, which is what a host loads; run
 * `pnpm build` first (`pnpm test` does).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Mounted row id → component directory, in patch order. */
const ROWS = [
  { id: 'dsh-approval-policy', dir: 'approval-policy' },
  { id: 'dsh-notify', dir: 'notify' },
  { id: 'utils-agents', dir: 'utils-agents' },
  { id: 'dsh-remote', dir: 'remote' },
  { id: 'dsh-retry', dir: 'retry' },
  { id: 'utils-ui', dir: 'ui' },
]

/** Components whose `### 配置` table documents schema defaults. */
const DOCUMENTED = [
  { heading: /utils-agents/, dir: 'utils-agents' },
  { heading: /审批门控/, dir: 'approval-policy' },
  { heading: /会话通知/, dir: 'notify' },
  { heading: /反向代理/, dir: 'remote' },
  { heading: /重试/, dir: 'retry' },
  { heading: /基础记忆/, dir: 'memory' },
]

/**
 * Split a patch file into one block per inserted row.
 * @param source the `cordis.patch.yml` text.
 * @returns row id plus every config line the row carries.
 */
function patchRows(source) {
  const rows = []
  let current = null
  for (const line of source.split('\n')) {
    const start = /^\s*- id:\s*(\S+)\s*$/.exec(line)
    if (start) {
      current = { id: start[1], configLines: [], configIndent: null }
      rows.push(current)
      continue
    }
    if (!current) continue
    const config = /^(\s*)config:\s*(.*)$/.exec(line)
    if (config) {
      current.configIndent = config[1].length
      const inline = config[2].trim()
      if (inline !== '' && inline !== '{}') current.configLines.push(inline)
      continue
    }
    if (current.configIndent === null) continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (indent > current.configIndent) {
      current.configLines.push(trimmed)
      continue
    }
    current.configIndent = null
  }
  return rows
}

/**
 * Parse a README default cell: either absent/not machine-checkable, or a literal.
 * @param cell one table cell, e.g. `` `1200` `` or `主机名`.
 */
function literal(cell) {
  if (!cell.startsWith('`') || !cell.endsWith('`')) return null
  const text = cell.slice(1, -1).trim()
  if (text === '') return null
  // `DSH_QQ_NOTIFY_GOTIFY_URL` documents the variable, not the default.
  if (/^[A-Z][A-Z0-9_]+$/.test(text)) return null
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === '{}') return {}
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text)
  if (/^'[^']*'$/.test(text) || /^"[^"]*"$/.test(text)) return text.slice(1, -1)
  if (text.startsWith('[') && text.endsWith(']')) {
    const body = text.slice(1, -1).trim()
    if (body === '') return []
    return body.split(',').map((part) => part.trim().replace(/^['"]|['"]$/g, ''))
  }
  // A bare word is still a default (`main`, `auto`, `https://registry.npmjs.org`).
  if (/^[A-Za-z0-9_./:@*-]+$/.test(text)) return text
  return null
}

/**
 * Collect `### 配置` table rows, one entry per documented default.
 * @param source the README text.
 * @returns component directory, field names and the documented default.
 */
function readmeDefaults(source) {
  const rows = []
  let owner = null
  let collecting = false
  for (const line of source.split('\n')) {
    const h2 = /^## (.+)$/.exec(line)
    if (h2) {
      owner = DOCUMENTED.find(({ heading }) => heading.test(h2[1]))?.dir ?? null
      collecting = false
      continue
    }
    const h3 = /^### (.+)$/.exec(line)
    if (h3) {
      assert.ok(
        !h3[1].trim().startsWith('配置') || owner !== null,
        `README has a 配置 table under an unmapped heading "${h2?.[1] ?? '?'}"; add it to DOCUMENTED`,
      )
      collecting = owner !== null && h3[1].trim().startsWith('配置')
      continue
    }
    if (!collecting || !line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    if (cells.length < 3 || cells.every((cell) => /^:?-+:?$/.test(cell))) continue
    const fields = [...cells[0].matchAll(/`([^`]+)`/g)].map((match) => match[1].trim())
    if (fields.length === 0) continue
    const documented = cells
      .slice(1, -1)
      .map(literal)
      .find((value) => value !== null && value !== undefined)
    if (documented === undefined) continue
    rows.push({ owner, fields, value: documented })
  }
  return rows
}

test('the bundle patch mounts rows and ships no config values', async () => {
  const rows = patchRows(await readFile(join(ROOT, 'cordis.patch.yml'), 'utf8'))
  assert.deepEqual(
    rows.map(({ id }) => id),
    ROWS.map(({ id }) => id),
    'cordis.patch.yml must mount the seven rows in order',
  )
  for (const row of rows) {
    assert.deepEqual(
      row.configLines,
      [],
      `${row.id} restates config in cordis.patch.yml: ${row.configLines.join(', ')}; ` +
        'each default already lives in the component Config schema. Delete it here — ' +
        'a deviation belongs in the profile patch layer, not in the bundle.',
    )
  }
})

test('every README config table still documents the schema default', async () => {
  const schemas = new Map()
  const dirs = [...new Set([...ROWS.map(({ dir }) => dir), ...DOCUMENTED.map(({ dir }) => dir)])]
  for (const dir of dirs) {
    if (dir === 'ui') continue // browser half, no Config
    const module = await import(new URL(`../packages/${dir}/lib/index.js`, import.meta.url))
    assert.ok(module.Config, `${dir} must export Config (build first: pnpm build)`)
    schemas.set(dir, module.Config.dict)
  }

  const documented = readmeDefaults(await readFile(join(ROOT, 'README.md'), 'utf8'))
  assert.ok(documented.length >= 40, `README parsing found only ${documented.length} defaults`)

  for (const { owner, fields, value } of documented) {
    const schema = schemas.get(owner)
    assert.ok(schema, `README documents ${owner} but the component ships no Config`)
    for (const field of fields) {
      assert.ok(
        Object.hasOwn(schema, field),
        `README documents \`${field}\` for ${owner}, but Config has no such field`,
      )
      const declared = schema[field].meta.default
      // Secret fields declare no default at all; the README writes the unset value.
      if (declared === undefined) continue
      assert.deepEqual(
        value,
        declared,
        `README ${owner} table says \`${field}\` defaults to ${JSON.stringify(value)}, ` +
          `but Config says ${JSON.stringify(schema[field].meta.default)}; fix the README row`,
      )
    }
  }
})
