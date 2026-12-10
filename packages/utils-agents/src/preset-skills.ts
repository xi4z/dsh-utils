/**
 * Preset-scoped recursive `SKILL.md` discovery.
 *
 * The legacy bridge mounts this row inside every directory preset's standing
 * composition, with `roots: [<preset>/skills]`. Because the row is mounted in
 * that preset's scope, its candidates land in that preset's skill layer alone:
 * a cloned skill repository, a nested container folder and submodule checkouts
 * all become loadable by the preset's agents, while the global catalog stays
 * untouched.
 *
 * It scans from `minDepth` (default 1, so the preset's flat skill level is
 * covered even when its composition mounts no other skill provider) down to
 * `maxDepth`. `.dsh` is always skipped, and the inferred project/user/repository
 * roots of the host-wide discovery never apply here.
 *
 * @module @xi4z/dsh-utils-utils-agents/preset-skills
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { applyPresetSkillDiscovery, type PresetSkillConfig } from './skill-discovery.js'

/** Plugin name reported to the preset loader. */
export const name = 'utils-preset-skills'

/** The registry must exist before this row can contribute candidates. */
export const inject = ['skills']

/** Row schema; the bridge fills `roots` with the preset's own skills directory. */
export const Config = z.object({
  roots: z.array(z.string().min(1)).default([])
    .description('递归扫描的技能根；目录预设由桥自动填成 <preset>/skills。'),
  minDepth: z.natural().min(1).default(1)
    .description('第一个可能包含 SKILL.md 的目录层级（根为 0）。'),
  maxDepth: z.natural().min(1).default(8)
    .description('递归扫描的最深目录层级。'),
  watch: z.boolean().default(true)
    .description('技能文件变化后刷新预设技能目录。'),
  debounceMs: z.natural().default(200)
    .description('监听失效的合并间隔（毫秒）。'),
  pollIntervalMs: z.natural().min(250).default(2000)
    .description('不支持递归监听时的兜底轮询间隔（毫秒）。'),
  followSymlinks: z.boolean().default(false)
    .description('跟随符号链接目录（带环路保护）。'),
  ignoreDirs: z.array(z.string().min(1)).default(['.system', 'node_modules', '.git'])
    .description('递归时永不进入的目录名；.dsh 始终排除。'),
})

/**
 * Activate the provider for one preset layer. A failure here must never
 * break the preset: the bridge mounts this row into every directory preset,
 * so a thrown error would surface as that preset's mount failure.
 * @param ctx - preset-scoped context carrying the `skills` service.
 * @param config - row config the bridge injected.
 */
export function apply(ctx: Context, config: PresetSkillConfig = {}): void {
  try {
    applyPresetSkillDiscovery(ctx, config)
  } catch (error) {
    ctx.logger.warn('utils-preset-skills: cannot register the preset skill provider: ' + String(error))
  }
}
