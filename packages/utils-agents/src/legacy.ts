/**
 * Bridge directory presets into the live DSH preset registry.
 *
 * DSH 0.2.x no longer scans $DSH_HOME/.agent-presets by itself. This panel
 * still treats those directories as editable sources, so this module parses
 * each directory's agent.cordis.yml and registers its rows directly as a real
 * Agent preset.
 *
 * The rows are mounted by the registry, whose resolution base is the profile
 * directory, so bare plugin specifiers (`@deepseek-ai/dsh-*`) resolve exactly as
 * they do for a preset declared in the profile. Declaring the file through a
 * `cordis:include` row instead re-anchors `ctx.baseUrl` on the preset directory,
 * where no `node_modules` exists: every module row then fails to import and the
 * registry reports each of them as "never started".
 *
 * @module dsh-utils/utils-agents/legacy
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JSON_SCHEMA, Type, load } from 'js-yaml'
import type { Context } from '@deepseek-ai/cordis'
import { discoverPresets } from './presets.js'
import {
  AgentsError,
  errorMessage,
  normalizeOptions,
  serviceOf,
  type PresetInfo,
  type AgentsConfig,
} from './util.js'

/** Error marker for a preset directory the legacy bridge cannot register yet. */
const MISSING_COMPOSITION = '缺少 agent.cordis.yml'

/** Registry methods this bridge uses. */
interface PresetRegistry {
  list(): Promise<Array<{ id: string; broken?: string }>>
  register(definition: Record<string, unknown>): Promise<() => Promise<void>>
}

/** One parsed plugin row of an agent composition. */
type CompositionRow = Record<string, unknown>

/** One registration this bridge owns. */
interface Registered {
  readonly id: string
  readonly path: string
  readonly order: number
  /** Composition content plus display metadata the live registration was built from. */
  signature: string | undefined
  unregister: (() => Promise<void>) | undefined
  error: string | undefined
}

/** Live status for one directory preset. */
export interface LegacyStatus {
  readonly registered: boolean
  readonly broken: string | undefined
}

/** The bridge owned by one plugin instance. */
export interface LegacyBridge {
  ensure(): Promise<void>
  status(): Map<string, LegacyStatus>
  dispose(): Promise<void>
}

/**
 * The loader's `!!js` YAML dialect, so a composition parses to exactly the
 * expression nodes the host Include plugin would produce. A `!!js` scalar keeps
 * its source text and is evaluated later against the entry's own context.
 */
const JS_EXPRESSION = new Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data) => typeof data === 'string',
  construct: (data) => ({ __jsExpr: data }),
})

/** Schema shared by every agent composition file. */
const COMPOSITION_SCHEMA = JSON_SCHEMA.extend(JS_EXPRESSION)

/** Parse one agent.cordis.yml into loader rows. */
function parseComposition(text: string, filename: string): CompositionRow[] {
  let data: unknown
  try {
    data = load(text, { schema: COMPOSITION_SCHEMA, filename })
  } catch (error) {
    throw new AgentsError('无法解析 ' + filename + '：' + errorMessage(error), 409)
  }
  if (!Array.isArray(data)) throw new AgentsError(filename + ' 的顶层必须是插件行数组', 409)
  for (const row of data) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new AgentsError(filename + ' 里有不是插件行的条目', 409)
    }
    if (typeof (row as { name?: unknown }).name !== 'string' || (row as { name?: string }).name === '') {
      throw new AgentsError(filename + ' 里有缺少 name 的插件行', 409)
    }
  }
  return data as CompositionRow[]
}

/** Content-plus-metadata key; a change re-registers the preset. */
function signatureOf(content: string, preset: PresetInfo): string {
  return content + '\u0000' + preset.name + '\u0000' + preset.description
}

/** Drop one registration this bridge made, ignoring a disposal failure. */
async function release(ctx: Context, record: Registered): Promise<void> {
  const unregister = record.unregister
  if (unregister === undefined) return
  record.unregister = undefined
  try {
    await unregister()
  } catch (error) {
    ctx.logger.warn('utils-agents: cannot unregister preset ' + record.id + ': ' + errorMessage(error))
  }
}

/**
 * Create the bridge. Registration is lazy: the first list request performs it,
 * so the route can report a useful status even when agentPresets is absent.
 */
export function createLegacyBridge(ctx: Context, config: AgentsConfig): LegacyBridge {
  const records = new Map<string, Registered>()
  const statuses = new Map<string, LegacyStatus>()
  let inflight: Promise<void> | null = null
  let disposed = false

  const ensure = async function (): Promise<void> {
    if (disposed) return
    if (inflight !== null) return await inflight
    inflight = run().finally(function () { inflight = null })
    return await inflight
  }

  const run = async function (): Promise<void> {
    const options = normalizeOptions(config)
    const presets = await discoverPresets(ctx, options)
    const byId = new Map<string, PresetInfo>()
    for (const preset of presets) if (!byId.has(preset.id)) byId.set(preset.id, preset)

    // A directory that left the configured roots no longer owns a registration.
    for (const [id, record] of [...records]) {
      if (byId.has(id)) continue
      records.delete(id)
      await release(ctx, record)
    }

    const registry = serviceOf(ctx, 'agentPresets') as PresetRegistry | undefined
    if (registry === undefined || typeof registry.register !== 'function') {
      statuses.clear()
      for (const id of byId.keys()) statuses.set(id, { registered: false, broken: '宿主没有提供 agentPresets 服务' })
      return
    }

    let listed: Array<{ id: string; broken?: string }> = []
    try {
      listed = await registry.list()
    } catch (error) {
      ctx.logger.warn('utils-agents: cannot list agent presets: ' + errorMessage(error))
    }
    const known = new Set(listed.map((row) => row.id))

    let order = 1000
    const allocate = function (): number { return (order += 1) }

    for (const preset of byId.values()) {
      const recorded = records.get(preset.id)
      // A preset declared by the profile itself owns its id; only refresh our own rows.
      if (recorded === undefined && known.has(preset.id)) continue
      const composition = join(preset.path, 'agent.cordis.yml')

      let content: string
      try {
        content = await readFile(composition, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ctx.logger.debug('utils-agents: cannot read ' + composition + ': ' + errorMessage(error))
        if (recorded !== undefined) await release(ctx, recorded)
        records.set(preset.id, {
          id: preset.id,
          path: preset.path,
          order: recorded?.order ?? allocate(),
          signature: undefined,
          unregister: undefined,
          error: MISSING_COMPOSITION,
        })
        continue
      }

      const signature = signatureOf(content, preset)
      if (recorded !== undefined && recorded.signature === signature) continue
      const nextOrder = recorded?.order ?? allocate()

      let plugins: CompositionRow[]
      try {
        plugins = parseComposition(content, composition)
      } catch (error) {
        // Keep a live registration running when an edit no longer parses.
        const message = errorMessage(error)
        records.set(preset.id, {
          id: preset.id,
          path: preset.path,
          order: nextOrder,
          signature,
          unregister: recorded?.unregister,
          error: message,
        })
        ctx.logger.warn('utils-agents: cannot parse preset composition ' + composition + ': ' + message)
        continue
      }

      if (recorded !== undefined) await release(ctx, recorded)
      try {
        const unregister = await registry.register({
          id: preset.id,
          name: preset.name,
          description: preset.description,
          order: nextOrder,
          plugins,
        })
        records.set(preset.id, {
          id: preset.id,
          path: preset.path,
          order: nextOrder,
          signature,
          unregister,
          error: undefined,
        })
        ctx.logger.info('utils-agents: registered agent preset ' + preset.id + ' from ' + composition)
      } catch (error) {
        const message = errorMessage(error)
        records.set(preset.id, {
          id: preset.id,
          path: preset.path,
          order: nextOrder,
          signature,
          unregister: undefined,
          error: message,
        })
        ctx.logger.warn('utils-agents: cannot register preset ' + preset.id + ': ' + message)
      }
    }

    try {
      listed = await registry.list()
    } catch {
      // Keep the previous listing when the registry is temporarily unavailable.
    }
    const broken = new Map(listed.map((row) => [row.id, row.broken]))
    statuses.clear()
    for (const preset of byId.values()) {
      const record = records.get(preset.id)
      const inRegistry = broken.has(preset.id)
      statuses.set(preset.id, {
        registered: inRegistry,
        broken: inRegistry ? (broken.get(preset.id) ?? record?.error) : record?.error,
      })
    }
  }

  return {
    ensure,
    status: function (): Map<string, LegacyStatus> { return new Map(statuses) },
    dispose: async function (): Promise<void> {
      disposed = true
      for (const record of records.values()) await release(ctx, record)
      records.clear()
      statuses.clear()
    },
  }
}
