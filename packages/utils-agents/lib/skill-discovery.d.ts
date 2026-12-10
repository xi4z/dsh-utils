/**
 * `utils-agents` skill-discovery half: recursive `SKILL.md` discovery in nested
 * skill folders.
 *
 * The provider adds nested skill bundles (depth >= `minDepth`) to the skill
 * catalog, leaving depth-1 discovery to the built-in filesystem provider. A
 * configured Skill repository contributes its `<checkout>/Skills` directory
 * as a root (depth 0 there), and discovery defaults may come from the
 * checkout's own `utils.config`. It used to be the separate
 * `@xi4z/dsh-utils-main` component; the bundle now mounts it as part of
 * `@xi4z/dsh-utils-utils-agents`.
 *
 * The same scan also serves a second mount: {@link applyPresetSkillDiscovery}
 * registers a fixed-root provider inside one preset's standing composition,
 * so that preset's own `skills/` tree (a cloned skill repository and its
 * submodules) is discovered recursively without entering the global catalog.
 *
 * @module @xi4z/dsh-utils-utils-agents/skill-discovery
 */
import type { Context } from '@deepseek-ai/cordis';
/** Provider name reported in the skill catalog. */
export declare const PROVIDER_NAME = "utils-agents";
/** Provider name of the preset-scoped mount; lives in that preset's own layer. */
export declare const PRESET_PROVIDER_NAME = "utils-preset-skills";
/** Largest `SKILL.md` this provider reads; a bigger file is not a usable skill. */
export declare const SKILL_FILE_MAX_BYTES: number;
export declare const SKILL_DISCOVERY_DEFAULTS: {
    minDepth: number;
    maxDepth: number;
    watch: boolean;
    debounceMs: number;
    pollIntervalMs: number;
    includeProjectRoots: boolean;
    includeUserRoots: boolean;
    includeSkillRepositories: boolean;
    followSymlinks: boolean;
    extraRoots: string[];
    ignoreDirs: string[];
};
/** Volatile Config fields arrive as live references; `.get()` snapshots. */
interface VolatileRef<T> {
    get(): T;
}
/** One setting as the Loader supplies it: a live reference, or a plain value in tests. */
type MaybeRef<T> = T | VolatileRef<T>;
/** The runtime shape `apply` receives (every field volatile, every field optional). */
export interface SkillDiscoveryConfig {
    readonly minDepth?: MaybeRef<number>;
    readonly maxDepth?: MaybeRef<number>;
    readonly watch?: MaybeRef<boolean>;
    readonly debounceMs?: MaybeRef<number>;
    readonly pollIntervalMs?: MaybeRef<number>;
    readonly includeProjectRoots?: MaybeRef<boolean>;
    readonly includeUserRoots?: MaybeRef<boolean>;
    readonly includeSkillRepositories?: MaybeRef<boolean>;
    readonly followSymlinks?: MaybeRef<boolean>;
    readonly extraRoots?: MaybeRef<readonly string[]>;
    readonly ignoreDirs?: MaybeRef<readonly string[]>;
}
/**
 * Runtime shape of the preset-scoped mount. Every inferred root (project,
 * user, repository) is off: the row scans exactly the preset's own roots, so
 * nothing leaks into the global catalog.
 */
export interface PresetSkillConfig {
    readonly roots?: MaybeRef<readonly string[]>;
    readonly minDepth?: MaybeRef<number>;
    readonly maxDepth?: MaybeRef<number>;
    readonly watch?: MaybeRef<boolean>;
    readonly debounceMs?: MaybeRef<number>;
    readonly pollIntervalMs?: MaybeRef<number>;
    readonly followSymlinks?: MaybeRef<boolean>;
    readonly ignoreDirs?: MaybeRef<readonly string[]>;
}
/** Handle returned by {@link applySkillDiscovery} for out-of-band refreshes. */
export interface SkillDiscoveryHandle {
    /** Invalidate the catalog, for example after a Skill repository was pulled. */
    refresh(): void;
}
/**
 * Register the recursive skill provider on the host `skills` registry.
 * @param ctx - plugin context carrying the `skills` service.
 * @param config - optional row config; see {@link normalizeConfig}.
 * @returns a handle that refreshes the catalog from outside the provider.
 */
export declare function applySkillDiscovery(ctx: Context, config?: SkillDiscoveryConfig): SkillDiscoveryHandle;
/**
 * Register a preset-scoped recursive provider on the `skills` registry.
 *
 * The row is mounted inside one preset's standing composition, so the
 * registry files its candidates under that preset's layer alone. Roots are
 * fixed at mount time (normally the preset's `skills/` directory), which is
 * what lets a cloned skill repository and its submodules reach only the
 * agents running on that preset.
 * @param ctx - preset-scoped plugin context carrying `skills`.
 * @param config - optional row config; see {@link normalizePresetConfig}.
 * @returns a handle that refreshes the preset's catalog from outside.
 */
export declare function applyPresetSkillDiscovery(ctx: Context, config?: PresetSkillConfig): SkillDiscoveryHandle;
export {};
