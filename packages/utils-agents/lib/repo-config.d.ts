/**
 * Repository-carried general configuration.
 *
 * A configured Skill checkout may carry `utils.config` at its root: a JSON
 * document with the same top-level shape as `$DSH_HOME/utils/utils.json`
 * (repositories, auto-update switches and interval) plus optional
 * `skillDiscovery` defaults. Relative paths inside it are resolved against the
 * checkout root, so the repository can describe itself without embedding a
 * machine-specific layout.
 *
 * The local document always wins when it carries a non-default value; this
 * file only fills the gaps (see utils-config.ts). A malformed document is
 * reported and ignored instead of failing discovery or the updater.
 *
 * @module dsh-utils/utils-agents/repo-config
 */
import type { SkillRepositoryConfig } from './utils-config.js';
/** File name read from every configured checkout root. */
export declare const REPO_CONFIG_FILE = "utils.config";
/** Directory under a checkout root whose `SKILL.md` files are shared skills. */
export declare const REPO_SKILLS_DIR = "Skills";
/** Discovery defaults a shared repository may carry in `utils.config`. */
export interface RepoDiscoveryDefaults {
    readonly minDepth?: number;
    readonly maxDepth?: number;
    readonly watch?: boolean;
    readonly debounceMs?: number;
    readonly pollIntervalMs?: number;
    readonly includeProjectRoots?: boolean;
    readonly includeUserRoots?: boolean;
    readonly includeSkillRepositories?: boolean;
    readonly followSymlinks?: boolean;
    readonly extraRoots?: readonly string[];
    readonly ignoreDirs?: readonly string[];
}
/** One parsed `utils.config`. */
export interface RepoUtilsConfig {
    readonly root: string;
    readonly path: string;
    readonly skillRepositories: readonly SkillRepositoryConfig[];
    readonly autoUpdate?: boolean;
    readonly autoSyncPresets?: boolean;
    readonly updateIntervalMinutes?: number;
    readonly discovery: RepoDiscoveryDefaults;
}
/** Read result: an absent document is not an error, a malformed one is reported. */
export interface RepoUtilsConfigResult {
    readonly path: string;
    readonly config?: RepoUtilsConfig;
    readonly error?: string;
}
/** `<checkout>/utils.config`. */
export declare function repoConfigPath(root: string): string;
/** `<checkout>/Skills`, the shared-skill scan root. */
export declare function repoSkillsDir(root: string): string;
/**
 * Read and normalize `<checkout>/utils.config`.
 * @param root - absolute checkout directory.
 * @returns the parsed configuration, no configuration, or a parse error.
 */
export declare function readRepoUtilsConfig(root: string): Promise<RepoUtilsConfigResult>;
/**
 * Drop cached parses, for example after a pull rewrote the checkout.
 * @param root - checkout directory, or omitted to clear everything.
 */
export declare function clearRepoConfigCache(root?: string): void;
