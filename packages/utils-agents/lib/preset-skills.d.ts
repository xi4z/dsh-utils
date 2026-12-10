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
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { type PresetSkillConfig } from './skill-discovery.js';
/** Plugin name reported to the preset loader. */
export declare const name = "utils-preset-skills";
/** The registry must exist before this row can contribute candidates. */
export declare const inject: string[];
/** Row schema; the bridge fills `roots` with the preset's own skills directory. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    roots: z<string[], string[], "defined">;
    minDepth: z<number, number, "defined">;
    maxDepth: z<number, number, "defined">;
    watch: z<boolean, boolean, "defined">;
    debounceMs: z<number, number, "defined">;
    pollIntervalMs: z<number, number, "defined">;
    followSymlinks: z<boolean, boolean, "defined">;
    ignoreDirs: z<string[], string[], "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    roots: z<string[], string[], "defined">;
    minDepth: z<number, number, "defined">;
    maxDepth: z<number, number, "defined">;
    watch: z<boolean, boolean, "defined">;
    debounceMs: z<number, number, "defined">;
    pollIntervalMs: z<number, number, "defined">;
    followSymlinks: z<boolean, boolean, "defined">;
    ignoreDirs: z<string[], string[], "defined">;
}>>, "plain">;
/**
 * Activate the provider for one preset layer. A failure here must never
 * break the preset: the bridge mounts this row into every directory preset,
 * so a thrown error would surface as that preset's mount failure.
 * @param ctx - preset-scoped context carrying the `skills` service.
 * @param config - row config the bridge injected.
 */
export declare function apply(ctx: Context, config?: PresetSkillConfig): void;
