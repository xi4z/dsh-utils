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
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { errorMessage, expandAbsolute } from './util.js';
/** File name read from every configured checkout root. */
export const REPO_CONFIG_FILE = 'utils.config';
/** Directory under a checkout root whose `SKILL.md` files are shared skills. */
export const REPO_SKILLS_DIR = 'Skills';
const DEFAULT_BRANCH = 'main';
const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 1440;
/** Parsed documents keyed by absolute path, invalidated by mtime and size. */
const cache = new Map();
/** `<checkout>/utils.config`. */
export function repoConfigPath(root) {
    return join(root, REPO_CONFIG_FILE);
}
/** `<checkout>/Skills`, the shared-skill scan root. */
export function repoSkillsDir(root) {
    return join(root, REPO_SKILLS_DIR);
}
/**
 * Read and normalize `<checkout>/utils.config`.
 * @param root - absolute checkout directory.
 * @returns the parsed configuration, no configuration, or a parse error.
 */
export async function readRepoUtilsConfig(root) {
    const path = repoConfigPath(root);
    let info;
    try {
        info = await stat(path);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return { path };
        throw error;
    }
    if (!info.isFile())
        return { path };
    const cached = cache.get(path);
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size)
        return cached.result;
    let result;
    try {
        const raw = JSON.parse(await readFile(path, 'utf8'));
        result = { path, config: normalizeRepoConfig(root, path, raw) };
    }
    catch (error) {
        result = { path, error: REPO_CONFIG_FILE + ' 无法读取或不是合法 JSON：' + errorMessage(error) };
    }
    cache.set(path, { mtimeMs: info.mtimeMs, size: info.size, result });
    return result;
}
/**
 * Drop cached parses, for example after a pull rewrote the checkout.
 * @param root - checkout directory, or omitted to clear everything.
 */
export function clearRepoConfigCache(root) {
    if (root === undefined) {
        cache.clear();
        return;
    }
    cache.delete(repoConfigPath(root));
}
/**
 * Normalize one parsed document.
 * @param root - checkout root used for relative paths.
 * @param path - document path for diagnostics.
 * @param raw - parsed JSON value.
 * @returns a normalized document.
 */
function normalizeRepoConfig(root, path, raw) {
    if (!isRecord(raw))
        throw new Error('顶层必须是 JSON 对象');
    const repositories = Array.isArray(raw.skillRepositories)
        ? raw.skillRepositories
            .map((entry) => normalizeRepository(root, entry))
            .filter((entry) => entry !== undefined)
        : [];
    const updateIntervalMinutes = integerValue(raw.updateIntervalMinutes, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES);
    const autoUpdate = booleanValue(raw.autoUpdate);
    const autoSyncPresets = booleanValue(raw.autoSyncPresets);
    return {
        root,
        path,
        skillRepositories: repositories,
        ...(autoUpdate !== undefined ? { autoUpdate } : {}),
        ...(autoSyncPresets !== undefined ? { autoSyncPresets } : {}),
        ...(updateIntervalMinutes !== undefined ? { updateIntervalMinutes } : {}),
        discovery: normalizeDiscovery(root, raw),
    };
}
/**
 * Normalize one repository entry; relative checkout paths resolve against the
 * repository that carries the configuration.
 * @param root - checkout root carrying the configuration.
 * @param raw - one array entry.
 * @returns the entry, or undefined when it names no repository or checkout.
 */
function normalizeRepository(root, raw) {
    if (!isRecord(raw))
        return undefined;
    const repoUrl = textValue(raw.repoUrl);
    const targetDir = pathValue(root, raw.targetDir);
    if (repoUrl === undefined || targetDir === undefined)
        return undefined;
    const keyPath = pathValue(root, raw.keyPath);
    return {
        repoUrl,
        branch: textValue(raw.branch) ?? DEFAULT_BRANCH,
        targetDir,
        keyPath: keyPath ?? '',
        recurseSubmodules: raw.recurseSubmodules !== false,
        lastSync: null,
    };
}
/**
 * Normalize the discovery defaults. Fields are accepted inside
 * `skillDiscovery` first and at the document top level second, so a file that
 * mirrors `utils.json` can stay flat.
 * @param root - checkout root for relative extra roots.
 * @param raw - parsed document.
 * @returns the defaults with invalid entries omitted.
 */
function normalizeDiscovery(root, raw) {
    const nested = isRecord(raw.skillDiscovery) ? raw.skillDiscovery : {};
    const field = (key) => nested[key] !== undefined ? nested[key] : raw[key];
    const discovery = {};
    const minDepth = integerValue(field('minDepth'), 1, 64);
    const maxDepth = integerValue(field('maxDepth'), 1, 64);
    const debounceMs = integerValue(field('debounceMs'), 0, 60_000);
    const pollIntervalMs = integerValue(field('pollIntervalMs'), 250, 600_000);
    const watch = booleanValue(field('watch'));
    const includeProjectRoots = booleanValue(field('includeProjectRoots'));
    const includeUserRoots = booleanValue(field('includeUserRoots'));
    const includeSkillRepositories = booleanValue(field('includeSkillRepositories'));
    const followSymlinks = booleanValue(field('followSymlinks'));
    const extraRoots = pathList(root, field('extraRoots'));
    const ignoreDirs = stringList(field('ignoreDirs'));
    if (minDepth !== undefined)
        discovery.minDepth = minDepth;
    if (maxDepth !== undefined)
        discovery.maxDepth = maxDepth;
    if (debounceMs !== undefined)
        discovery.debounceMs = debounceMs;
    if (pollIntervalMs !== undefined)
        discovery.pollIntervalMs = pollIntervalMs;
    if (watch !== undefined)
        discovery.watch = watch;
    if (includeProjectRoots !== undefined)
        discovery.includeProjectRoots = includeProjectRoots;
    if (includeUserRoots !== undefined)
        discovery.includeUserRoots = includeUserRoots;
    if (includeSkillRepositories !== undefined)
        discovery.includeSkillRepositories = includeSkillRepositories;
    if (followSymlinks !== undefined)
        discovery.followSymlinks = followSymlinks;
    if (extraRoots !== undefined)
        discovery.extraRoots = extraRoots;
    if (ignoreDirs !== undefined)
        discovery.ignoreDirs = ignoreDirs;
    return discovery;
}
/** Whether a JSON value is a plain object. */
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** One trimmed non-empty string. */
function textValue(value) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
/** One boolean, or undefined for anything else. */
function booleanValue(value) {
    return typeof value === 'boolean' ? value : undefined;
}
/** One clamped integer, or undefined for anything else. */
function integerValue(value, minimum, maximum) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return undefined;
    return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}
/**
 * Resolve one path against the checkout root. Absolute paths, `~` and
 * environment-variable forms keep their meaning; anything else is relative to
 * the repository that carries the document.
 * @param root - checkout root.
 * @param value - raw path value.
 * @returns an absolute path, or undefined when the value is unusable.
 */
function pathValue(root, value) {
    const raw = textValue(value);
    if (raw === undefined)
        return undefined;
    try {
        if (isAbsolute(raw) || raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') || raw.includes('${') || raw.includes('$')) {
            return expandAbsolute(raw);
        }
        return resolve(root, raw);
    }
    catch {
        return undefined;
    }
}
/** Resolve a list of paths, dropping duplicates and unusable entries. */
function pathList(root, value) {
    if (!Array.isArray(value))
        return undefined;
    const out = [];
    for (const entry of value) {
        const path = pathValue(root, entry);
        if (path !== undefined && !out.includes(path))
            out.push(path);
    }
    return out;
}
/** Trim and de-duplicate a string list, dropping empty entries. */
function stringList(value) {
    if (!Array.isArray(value))
        return undefined;
    const out = [];
    for (const entry of value) {
        const text = textValue(entry);
        if (text !== undefined && !out.includes(text))
            out.push(text);
    }
    return out;
}
//# sourceMappingURL=repo-config.js.map