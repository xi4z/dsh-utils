/**
 * Curated `memory_*` tools over the basic-memory MCP server.
 *
 * The upstream server exposes twelve `bm_*` tools. This component publishes a
 * smaller surface whose descriptions carry the recall/save policy, and whose
 * defaults make the common cases safe: `output_format=json`, the configured
 * project, a bounded result count, a read budget, and checksums on writes.
 *
 * Argument builders and formatters are exported as pure functions so the
 * package tests can pin them without a live server.
 *
 * @module @xi4z/dsh-utils-memory/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CallToolResult } from '@modelcontextprotocol/client'
import type { BmClient } from './client.js'
import { EDIT_COMMANDS } from './settings.js'
import type { EditCommand, MemorySettings, MemoryToolSwitches, SearchMode } from './settings.js'
import { SEARCH_MODES, normalizeRelativePath, normalizeSearchMode, projectOf } from './settings.js'

/** Model-facing shape every memory tool returns. */
export interface MemoryToolValue {
  /** Complete model-facing text; the canonical value carries no hidden state. */
  text: string
}

/** Output schema shared by every memory tool. */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', required: true },
  },
} as const

/** Render the canonical value as one text block. */
function renderValue(_args: unknown, value: MemoryToolValue) {
  return [{ type: 'text' as const, text: value.text }]
}

/** Join every text block of one MCP result. */
export function resultText(result: CallToolResult): string {
  const blocks = Array.isArray(result.content) ? result.content : []
  return blocks
    .filter((block): block is { type: 'text'; text: string } => block !== null && typeof block === 'object'
      && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Turn one MCP result into the JSON value its `output_format=json` mode returns.
 * A tool-level error becomes a thrown Error with the server's own message, so
 * the model reads the failure instead of a fabricated empty success.
 * @param result - raw MCP result.
 * @param tool - upstream tool name used in fallback diagnostics.
 * @returns parsed JSON object.
 */
export function resultJson(result: CallToolResult, tool: string): Record<string, unknown> {
  const text = resultText(result)
  if (result.isError === true) throw new Error('basic-memory ' + tool + ' failed: ' + (text === '' ? 'unknown error' : text))
  if (text === '') return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : { result: parsed }
  } catch {
    return { raw: text }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Collapse whitespace and bound one excerpt. */
function excerpt(value: string, max: number): string {
  const flat = value.replace(/\s+/gu, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max - 1) + '…'
}

/** Clamp an integral argument. */
function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** Non-empty trimmed model argument, or a thrown message the model can fix. */
function requiredText(value: unknown, name: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') throw new Error(name + ' must be a non-empty string')
  return text
}

/** One recall hit as the server reports it. */
interface SearchHit {
  title: string
  permalink: string
  filePath: string
  snippet: string
  score?: number
}

function searchHits(value: Record<string, unknown>): SearchHit[] {
  return asArray(value.results).map((entry) => {
    const hit = asRecord(entry)
    const content = str(hit.matched_chunk) || str(hit.content)
    return {
      title: str(hit.title) || str(hit.permalink),
      permalink: str(hit.permalink) || str(hit.entity),
      filePath: str(hit.file_path),
      snippet: excerpt(content, 400),
      score: num(hit.score),
    }
  })
}

/**
 * Format one `bm_search` response for the model.
 * @param value - parsed JSON result.
 * @param meta - query facts echoed in the header.
 * @returns the model-facing text.
 */
export function formatRecall(
  value: Record<string, unknown>,
  meta: { query: string; project: string; mode: SearchMode },
): string {
  const hits = searchHits(value)
  if (hits.length === 0) {
    return 'No memory matched "' + meta.query + '" in project ' + meta.project + ' (mode ' + meta.mode + ').'
      + ' Try shorter keyword phrases, a known path prefix, or mode "text"; do not fabricate a memory.'
  }
  const total = num(value.total)
  const header = 'Memory hits for "' + meta.query + '" in project ' + meta.project + ' (mode ' + meta.mode
    + (total === undefined ? '' : ', total ' + total) + '):'
  const lines = hits.map((hit) => {
    const ref = hit.permalink === '' ? '' : ' — ' + hit.permalink
    const place = hit.filePath === '' ? '' : ' [' + hit.filePath + ']'
    const score = hit.score === undefined ? '' : ' (score ' + hit.score.toFixed(2) + ')'
    const snippet = hit.snippet === '' ? '' : '\n  ' + hit.snippet
    return '- ' + hit.title + ref + place + score + snippet
  })
  return [header, ...lines].join('\n')
}

/**
 * Format one `bm_read` response: body plus the checksum an edit needs.
 * @param value - parsed JSON result.
 * @returns the model-facing text.
 */
export function formatRead(value: Record<string, unknown>): string {
  const title = str(value.title) || str(value.permalink) || 'note'
  const permalink = str(value.permalink)
  const filePath = str(value.file_path)
  const checksum = str(value.checksum)
  const content = str(value.content)
  const header = [
    title,
    permalink === '' ? '' : 'permalink: ' + permalink,
    filePath === '' ? '' : 'path: ' + filePath,
    checksum === '' ? '' : 'checksum: ' + checksum,
  ].filter(line => line !== '').join('\n')
  return header + (content === '' ? '' : '\n\n' + content)
}

/**
 * Format one `bm_context` response: the seed note, its observations, and the
 * related notes the graph reached.
 * @param value - parsed JSON result.
 * @returns the model-facing text.
 */
export function formatContext(value: Record<string, unknown>): string {
  const results = asArray(value.results)
  if (results.length === 0) return 'No memory context was found for that identifier.'
  const sections: string[] = []
  for (const entry of results) {
    const item = asRecord(entry)
    const primary = asRecord(item.primary_result)
    const title = str(primary.title) || str(primary.permalink) || 'note'
    const permalink = str(primary.permalink)
    const body = excerpt(str(primary.content), 900)
    const header = title + (permalink === '' ? '' : ' — ' + permalink)
    const observations = asArray(item.observations).map((observation) => {
      const record = asRecord(observation)
      const category = str(record.category)
      return '- ' + (category === '' ? '' : '[' + category + '] ') + excerpt(str(record.content), 300)
    })
    const related = asArray(item.related_results).map((relation) => {
      const record = asRecord(relation)
      const nested = asRecord(record.primary_result)
      const nestedTitle = str(nested.title) || str(record.title) || str(record.permalink) || 'related note'
      const nestedPermalink = str(nested.permalink) || str(record.permalink)
      return '- ' + nestedTitle + (nestedPermalink === '' ? '' : ' — ' + nestedPermalink)
    })
    sections.push([
      header,
      body === '' ? '' : body,
      observations.length === 0 ? '' : 'Observations:\n' + observations.join('\n'),
      related.length === 0 ? '' : 'Related:\n' + related.join('\n'),
    ].filter(part => part !== '').join('\n'))
  }
  return sections.join('\n\n---\n\n')
}

/**
 * Format one `bm_write` or `bm_edit` response.
 * @param value - parsed JSON result.
 * @param action - what the caller asked for.
 * @returns the model-facing text.
 */
export function formatWrite(value: Record<string, unknown>, action: 'create' | 'append' | 'replace' | 'update'): string {
  const title = str(value.title) || str(value.permalink) || 'note'
  const permalink = str(value.permalink)
  const filePath = str(value.file_path)
  const checksum = str(value.checksum)
  const lead = action === 'create' ? 'Created' : action === 'append' ? 'Appended to' : action === 'replace' ? 'Replaced' : 'Updated'
  const similar = asArray(value.similar_notes).map((entry) => {
    const note = asRecord(entry)
    return '- ' + (str(note.title) || str(note.permalink))
      + (str(note.permalink) === '' ? '' : ' — ' + str(note.permalink))
  })
  return [
    lead + ' "' + title + '"' + (permalink === '' ? '' : ' (' + permalink + ')') + (filePath === '' ? '' : ' at ' + filePath),
    checksum === '' ? '' : 'checksum: ' + checksum + ' (use it as expectedChecksum for later edits)',
    similar.length === 0 ? '' : 'Similar notes exist; prefer appending there instead of creating duplicates:\n' + similar.join('\n'),
  ].filter(line => line !== '').join('\n')
}

/**
 * Format one `bm_delete` response.
 * @param value - parsed JSON result.
 * @returns the model-facing text.
 */
export function formatForget(value: Record<string, unknown>): string {
  const title = str(value.title) || str(value.identifier) || 'note'
  const filePath = str(value.file_path)
  return 'Deleted "' + title + '"' + (filePath === '' ? '' : ' at ' + filePath) + '.'
}

/** Model arguments of `memory_recall`. */
export interface RecallInput {
  query: string
  project?: string
  path?: string
  mode?: SearchMode
  limit?: number
  since?: string
}

/**
 * Build the upstream `bm_search` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export function buildSearchArgs(input: RecallInput, settings: MemorySettings): Record<string, unknown> {
  const args: Record<string, unknown> = {
    query: input.query,
    project: projectOf(input.project, settings.project),
    mode: normalizeSearchMode(input.mode, settings.defaultSearchMode),
    page_size: clampInt(input.limit, settings.maxResults, 1, 20),
    output_format: 'json',
  }
  const path = input.path === undefined ? '' : normalizeRelativePath(input.path)
  if (path !== '') args.path = path
  const since = input.since === undefined ? '' : input.since.trim()
  if (since !== '') args.since = since
  return args
}

/** Model arguments of `memory_read`. */
export interface ReadInput {
  identifier: string
  project?: string
  section?: string
  startLine?: number
  endLine?: number
  maxTokens?: number
}

/**
 * Build the upstream `bm_read` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export function buildReadArgs(input: ReadInput, settings: MemorySettings): Record<string, unknown> {
  const args: Record<string, unknown> = {
    identifier: input.identifier,
    project: projectOf(input.project, settings.project),
    max_tokens: clampInt(input.maxTokens, 4_000, 200, 32_000),
    output_format: 'json',
  }
  const section = input.section === undefined ? '' : input.section.trim()
  if (section !== '') args.section = section
  if (typeof input.startLine === 'number') args.start_line = clampInt(input.startLine, 1, 1, 10_000_000)
  if (typeof input.endLine === 'number') args.end_line = clampInt(input.endLine, 1, 1, 10_000_000)
  return args
}

/** Model arguments of `memory_context`. */
export interface ContextInput {
  identifier: string
  project?: string
  depth?: number
  maxRelated?: number
}

/**
 * Build the upstream `bm_context` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export function buildContextArgs(input: ContextInput, settings: MemorySettings): Record<string, unknown> {
  return {
    identifier: input.identifier,
    project: projectOf(input.project, settings.project),
    depth: clampInt(input.depth, 2, 1, 5),
    ...(typeof input.maxRelated === 'number' ? { max_related: clampInt(input.maxRelated, 10, 1, 50) } : {}),
    output_format: 'json',
  }
}

/** Model arguments of `memory_remember`. */
export interface RememberInput {
  content: string
  mode?: 'create' | 'append' | 'replace'
  identifier?: string
  title?: string
  directory?: string
  tags?: string[]
  noteType?: string
  expectedChecksum?: string
  project?: string
}

/**
 * Build the upstream arguments for one remember call, choosing `bm_write` or
 * `bm_edit` from the requested mode.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns the upstream tool name and arguments.
 */
export function buildRememberArgs(
  input: RememberInput,
  settings: MemorySettings,
): { tool: 'bm_write' | 'bm_edit'; args: Record<string, unknown> } {
  const mode = input.mode ?? 'create'
  const content = requiredText(input.content, 'content')
  const project = projectOf(input.project, settings.project)
  if (mode === 'append') {
    const identifier = (input.identifier ?? input.title ?? '').trim()
    if (identifier === '') throw new Error('mode "append" requires identifier (title, permalink or path)')
    return {
      tool: 'bm_edit',
      args: { identifier, command: 'append', content, project, output_format: 'json' },
    }
  }
  const identifier = (input.identifier ?? '').trim()
  const title = (input.title ?? '').trim()
  const directory = (input.directory ?? settings.directory).trim()
  if (identifier === '' && title === '') throw new Error('mode "' + mode + '" requires title or identifier')
  if (mode === 'replace' && identifier === '') throw new Error('mode "replace" requires identifier (the exact note to overwrite)')
  const args: Record<string, unknown> = {
    content,
    project,
    overwrite: mode === 'replace',
    output_format: 'json',
  }
  if (identifier !== '') args.identifier = identifier
  else args.title = title
  if (identifier === '' && directory !== '') args.directory = normalizeRelativePath(directory)
  const tags = Array.isArray(input.tags) ? input.tags.map(tag => String(tag).trim()).filter(tag => tag !== '') : []
  if (tags.length > 0) args.tags = tags
  const noteType = (input.noteType ?? '').trim()
  if (noteType !== '') args.note_type = noteType
  const checksum = (input.expectedChecksum ?? '').trim()
  if (checksum !== '') args.expected_checksum = checksum
  return { tool: 'bm_write', args }
}

/** Model arguments of `memory_update`. */
export interface UpdateInput {
  identifier: string
  command: EditCommand
  content: string
  section?: string
  findText?: string
  expectedReplacements?: number
  expectedChecksum?: string
  project?: string
}

/**
 * Build the upstream `bm_edit` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export function buildUpdateArgs(input: UpdateInput, settings: MemorySettings): Record<string, unknown> {
  const command = input.command
  if (!(EDIT_COMMANDS as readonly string[]).includes(command)) {
    throw new Error('command must be one of: ' + EDIT_COMMANDS.join(', '))
  }
  const content = requiredText(input.content, 'content')
  const args: Record<string, unknown> = {
    identifier: input.identifier,
    command,
    content,
    project: projectOf(input.project, settings.project),
    output_format: 'json',
  }
  if (command === 'find_replace') {
    args.find_text = requiredText(input.findText, 'findText (required for find_replace)')
    args.expected_replacements = clampInt(input.expectedReplacements, 1, 1, 50)
  }
  if (command === 'replace_section' || command === 'insert_before_section' || command === 'insert_after_section') {
    args.section = requiredText(input.section, 'section (required for section commands)')
  }
  const checksum = (input.expectedChecksum ?? '').trim()
  if (checksum !== '') args.expected_checksum = checksum
  return args
}

/** Model arguments of `memory_forget`. */
export interface ForgetInput {
  identifier: string
  expectedChecksum?: string
  project?: string
}

/**
 * Build the upstream `bm_delete` arguments.
 * @param input - validated model arguments.
 * @param settings - effective settings.
 * @returns upstream arguments.
 */
export function buildForgetArgs(input: ForgetInput, settings: MemorySettings): Record<string, unknown> {
  const args: Record<string, unknown> = {
    identifier: input.identifier,
    project: projectOf(input.project, settings.project),
    output_format: 'json',
  }
  const checksum = (input.expectedChecksum ?? '').trim()
  if (checksum !== '') args.expected_checksum = checksum
  return args
}

/** Tool-name to per-tool switch name. */
type ToolSwitch = keyof MemoryToolSwitches

/**
 * Register the curated memory tools.
 *
 * Every tool is registered once with a live `when` gate, so changing a switch
 * takes effect on the next step without reloading the plugin. The MCP
 * connection stays lazy: nothing connects until a memory tool actually runs.
 *
 * @param ctx - plugin context owning the tool registry.
 * @param client - lazy basic-memory MCP client.
 * @param settingsNow - live effective settings.
 */
export function applyMemoryTools(
  ctx: Context,
  client: BmClient,
  settingsNow: () => MemorySettings,
): void {
  const gate = (tool: ToolSwitch) => (): boolean => {
    const settings = settingsNow()
    return settings.enabled && settings.tools[tool]
  }

  const recallTool = defineTool({
    name: 'memory_recall',
    description: 'Search the user\'s basic-memory knowledge base of durable, cross-session notes. Call it before answering '
      + 'questions about earlier work, decisions, preferences, conventions, this machine or this repository. Use short '
      + 'keyword phrases (quoted phrases, AND/OR/NOT and tag:name are supported), scoped by project and path when known. '
      + 'Returns ranked notes with permalinks; follow up with memory_read or memory_context. The reliable local mode is '
      + '"text"; "semantic" may return nothing until embeddings are indexed.',
    parameters: {
      query: { type: 'string', required: true, description: 'Keywords or a short phrase, not a full question.' },
      project: { type: 'string', description: 'basic-memory project; defaults to the configured project.' },
      path: { type: 'string', description: 'Folder prefix inside the project, e.g. "repos/dsh-utils".' },
      mode: {
        type: 'string',
        enum: [...SEARCH_MODES],
        description: 'Search mode; defaults to the configured mode (text).',
      },
      limit: { type: 'integer', description: 'Maximum hits (1-20); defaults to the configured count.' },
      since: { type: 'string', description: 'Only notes changed since this point, e.g. "30d" or an ISO date.' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    execute: async (args, exec) => {
      const settings = settingsNow()
      const input: RecallInput = {
        query: requiredText(args.query, 'query'),
        ...(args.project === undefined ? {} : { project: args.project }),
        ...(args.path === undefined ? {} : { path: args.path }),
        ...(args.mode === undefined ? {} : { mode: args.mode }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
        ...(args.since === undefined ? {} : { since: args.since }),
      }
      const bmArgs = buildSearchArgs(input, settings)
      const value = resultJson(
        await client.call('bm_search', bmArgs, {
          signal: exec.signal,
          timeoutMs: settings.toolCallTimeoutMs,
        }),
        'bm_search',
      )
      return {
        text: formatRecall(value, {
          query: input.query,
          project: String(bmArgs.project),
          mode: bmArgs.mode as SearchMode,
        }),
      }
    },
    presentCall: args => ({ card: 'generic', title: 'Recall memory: ' + args.query, kind: 'search', rawInput: args.query }),
  })

  const readTool = defineTool({
    name: 'memory_read',
    description: 'Read one basic-memory note by path, permalink or exact title. Returns the body and its checksum; pass '
      + 'that checksum as expectedChecksum to memory_update or memory_forget to guard against concurrent edits. Use '
      + 'section or line bounds to read a long note without pulling all of it.',
    parameters: {
      identifier: { type: 'string', required: true, description: 'Path, permalink, memory:// URL or exact title.' },
      project: { type: 'string', description: 'basic-memory project; defaults to the configured project.' },
      section: { type: 'string', description: 'Read one heading section instead of the whole note.' },
      startLine: { type: 'integer', description: 'First line to read (1-based).' },
      endLine: { type: 'integer', description: 'Last line to read (inclusive).' },
      maxTokens: { type: 'integer', description: 'Token budget for the body; defaults to 4000.' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    execute: async (args, exec) => {
      const settings = settingsNow()
      const input: ReadInput = {
        identifier: requiredText(args.identifier, 'identifier'),
        ...(args.project === undefined ? {} : { project: args.project }),
        ...(args.section === undefined ? {} : { section: args.section }),
        ...(args.startLine === undefined ? {} : { startLine: args.startLine }),
        ...(args.endLine === undefined ? {} : { endLine: args.endLine }),
        ...(args.maxTokens === undefined ? {} : { maxTokens: args.maxTokens }),
      }
      const value = resultJson(
        await client.call('bm_read', buildReadArgs(input, settings), {
          signal: exec.signal,
          timeoutMs: settings.toolCallTimeoutMs,
        }),
        'bm_read',
      )
      return { text: formatRead(value) }
    },
    presentCall: args => ({ card: 'generic', title: 'Read memory: ' + args.identifier, kind: 'other', rawInput: args.identifier }),
  })

  const contextTool = defineTool({
    name: 'memory_context',
    description: 'Follow the basic-memory knowledge graph from one note: the note, its observations, and the notes its '
      + 'relations reach up to depth hops. Use it when a note points at related decisions, conventions or projects.',
    parameters: {
      identifier: { type: 'string', required: true, description: 'Path, permalink or exact title to start from.' },
      project: { type: 'string', description: 'basic-memory project; defaults to the configured project.' },
      depth: { type: 'integer', description: 'Relation hops (1-5); defaults to 2.' },
      maxRelated: { type: 'integer', description: 'Maximum related notes (1-50); defaults to 10.' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    execute: async (args, exec) => {
      const settings = settingsNow()
      const input: ContextInput = {
        identifier: requiredText(args.identifier, 'identifier'),
        ...(args.project === undefined ? {} : { project: args.project }),
        ...(args.depth === undefined ? {} : { depth: args.depth }),
        ...(args.maxRelated === undefined ? {} : { maxRelated: args.maxRelated }),
      }
      const value = resultJson(
        await client.call('bm_context', buildContextArgs(input, settings), {
          signal: exec.signal,
          timeoutMs: settings.toolCallTimeoutMs,
        }),
        'bm_context',
      )
      return { text: formatContext(value) }
    },
    presentCall: args => ({ card: 'generic', title: 'Memory context: ' + args.identifier, kind: 'other', rawInput: args.identifier }),
  })

  const rememberTool = defineTool({
    name: 'memory_remember',
    description: 'Create a note in the user\'s basic-memory knowledge base, or append to / replace an existing note when '
      + 'mode says so. Write only durable facts (decisions and reasons, preferences, environment quirks, non-obvious '
      + 'fixes) — never secrets, transient status or unconfirmed personal details. One fact per observation line '
      + '("- [category] text"). Search first with memory_recall, and prefer appending to an existing note with '
      + 'memory_update over a near-duplicate.',
    parameters: {
      content: { type: 'string', required: true, description: 'Markdown body; one observation per "- [category] text" line.' },
      mode: {
        type: 'string',
        enum: ['create', 'append', 'replace'],
        description: 'create (default) refuses to overwrite; append edits an existing note; replace overwrites it.',
      },
      identifier: { type: 'string', description: 'Exact note path, permalink or title; required for append/replace.' },
      title: { type: 'string', description: 'New note title (determines the permalink); required for create without identifier.' },
      directory: { type: 'string', description: 'Project-relative folder for a new note; defaults to the configured folder.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Frontmatter tags for a new note.' },
      noteType: { type: 'string', description: 'Optional basic-memory note type.' },
      expectedChecksum: { type: 'string', description: 'Only replace when the note still has this checksum.' },
      project: { type: 'string', description: 'basic-memory project; defaults to the configured project.' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    execute: async (args, exec) => {
      const settings = settingsNow()
      const input: RememberInput = {
        content: requiredText(args.content, 'content'),
        ...(args.mode === undefined ? {} : { mode: args.mode }),
        ...(args.identifier === undefined ? {} : { identifier: args.identifier }),
        ...(args.title === undefined ? {} : { title: args.title }),
        ...(args.directory === undefined ? {} : { directory: args.directory }),
        ...(args.tags === undefined ? {} : { tags: args.tags }),
        ...(args.noteType === undefined ? {} : { noteType: args.noteType }),
        ...(args.expectedChecksum === undefined ? {} : { expectedChecksum: args.expectedChecksum }),
        ...(args.project === undefined ? {} : { project: args.project }),
      }
      const plan = buildRememberArgs(input, settings)
      const value = resultJson(
        await client.call(plan.tool, plan.args, { signal: exec.signal, timeoutMs: settings.toolCallTimeoutMs }),
        plan.tool,
      )
      const action = input.mode ?? 'create'
      return { text: formatWrite(value, action) }
    },
    presentCall: args => ({ card: 'generic', title: 'Remember: ' + (args.title ?? args.identifier ?? 'note'), kind: 'other', rawInput: args.title ?? args.identifier }),
  })

  const updateTool = defineTool({
    name: 'memory_update',
    description: 'Change part of an existing basic-memory note: append or prepend observations, exact find_replace, or a '
      + 'section replacement/insertion. Read the note first with memory_read and pass its checksum as expectedChecksum '
      + 'so a concurrent change fails safely. It never creates a missing note.',
    parameters: {
      identifier: { type: 'string', required: true, description: 'Path, permalink or exact title of the note.' },
      command: {
        type: 'string',
        required: true,
        enum: [...EDIT_COMMANDS],
        description: 'Edit operation to run.',
      },
      content: { type: 'string', required: true, description: 'New text to append/prepend/insert or replacement text.' },
      section: { type: 'string', description: 'Heading name for the section commands.' },
      findText: { type: 'string', description: 'Exact text to replace; required for find_replace.' },
      expectedReplacements: { type: 'integer', description: 'Exact occurrence count for find_replace; defaults to 1.' },
      expectedChecksum: { type: 'string', description: 'Fail instead of editing when the note changed.' },
      project: { type: 'string', description: 'basic-memory project; defaults to the configured project.' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    execute: async (args, exec) => {
      const settings = settingsNow()
      const input: UpdateInput = {
        identifier: requiredText(args.identifier, 'identifier'),
        command: args.command,
        content: requiredText(args.content, 'content'),
        ...(args.section === undefined ? {} : { section: args.section }),
        ...(args.findText === undefined ? {} : { findText: args.findText }),
        ...(args.expectedReplacements === undefined ? {} : { expectedReplacements: args.expectedReplacements }),
        ...(args.expectedChecksum === undefined ? {} : { expectedChecksum: args.expectedChecksum }),
        ...(args.project === undefined ? {} : { project: args.project }),
      }
      const value = resultJson(
        await client.call('bm_edit', buildUpdateArgs(input, settings), {
          signal: exec.signal,
          timeoutMs: settings.toolCallTimeoutMs,
        }),
        'bm_edit',
      )
      return { text: formatWrite(value, 'update') }
    },
    presentCall: args => ({ card: 'generic', title: 'Update memory: ' + args.identifier, kind: 'edit', rawInput: args.identifier }),
  })

  const forgetTool = defineTool({
    name: 'memory_forget',
    description: 'Delete one basic-memory note. Destructive and disabled by default in settings. Read the note first, pass '
      + 'its checksum as expectedChecksum, and confirm with the user before deleting.',
    parameters: {
      identifier: { type: 'string', required: true, description: 'Path, permalink or exact title of the note to delete.' },
      expectedChecksum: { type: 'string', description: 'Delete only when the note still has this checksum.' },
      project: { type: 'string', description: 'basic-memory project; defaults to the configured project.' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    execute: async (args, exec) => {
      const settings = settingsNow()
      const input: ForgetInput = {
        identifier: requiredText(args.identifier, 'identifier'),
        ...(args.expectedChecksum === undefined ? {} : { expectedChecksum: args.expectedChecksum }),
        ...(args.project === undefined ? {} : { project: args.project }),
      }
      const value = resultJson(
        await client.call('bm_delete', buildForgetArgs(input, settings), {
          signal: exec.signal,
          timeoutMs: settings.toolCallTimeoutMs,
        }),
        'bm_delete',
      )
      return { text: formatForget(value) }
    },
    presentCall: args => ({ card: 'generic', title: 'Forget memory: ' + args.identifier, kind: 'delete', rawInput: args.identifier }),
  })

  // The gate is registration options, not a tool field: it is evaluated per
  // step, so toggling a switch applies to the next step without a reload.
  ctx.tools.register(recallTool, { when: gate('recall') })
  ctx.tools.register(readTool, { when: gate('read') })
  ctx.tools.register(contextTool, { when: gate('context') })
  ctx.tools.register(rememberTool, { when: gate('remember') })
  ctx.tools.register(updateTool, { when: gate('update') })
  ctx.tools.register(forgetTool, { when: gate('forget') })
}
