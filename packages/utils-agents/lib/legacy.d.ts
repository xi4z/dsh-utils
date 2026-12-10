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
import type { Context } from '@deepseek-ai/cordis';
import { type AgentsConfig } from './util.js';
/** Row id of the preset-scoped recursive discovery this bridge injects. */
export declare const PRESET_SKILLS_ROW_ID = "dsh-utils-preset-skills";
/** Live status for one directory preset. */
export interface LegacyStatus {
    readonly registered: boolean;
    readonly broken: string | undefined;
}
/** The bridge owned by one plugin instance. */
export interface LegacyBridge {
    ensure(): Promise<void>;
    status(): Map<string, LegacyStatus>;
    dispose(): Promise<void>;
}
/**
 * Create the bridge. Registration is lazy: the first list request performs it,
 * so the route can report a useful status even when agentPresets is absent.
 */
export declare function createLegacyBridge(ctx: Context, config: AgentsConfig): LegacyBridge;
