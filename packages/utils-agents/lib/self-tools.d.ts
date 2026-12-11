/**
 * Model-facing tools for editing the agent's own preset inside the buffer.
 *
 * The tools never write the preset directories DSH has loaded
 * (`$DSH_HOME/.agent-presets`): they only touch the component's buffer clone.
 * `preset_self_sync` is the single way a draft becomes effective — it commits
 * the current preset path, pushes it to the configured repository, and only
 * then refreshes the loaded copy.
 *
 * Scope: the preset the current session was composed from
 * (`session.header.agentPreset`), its Markdown files and its `skills/` tree.
 * New skills are created only under that preset's `skills/`, so they stay
 * preset-exclusive instead of leaking into the global skill catalog.
 * Paths are resolved inside that directory; symlinks and `..` are refused.
 *
 * @module dsh-utils/utils-agents/self-tools
 */
import type { Context } from '@deepseek-ai/cordis';
import { type Options } from './util.js';
/** Host capabilities the tools need. */
export interface SelfToolDeps {
    /** Live normalized settings. */
    readonly options: () => Options;
    /** Re-register directory presets after a successful publish/pull. */
    readonly refresh: () => Promise<void>;
}
/**
 * Register the self-editing tools.
 *
 * They stay invisible for sessions without a directory preset, and before the
 * first buffer pull they remain visible so the model can create the buffer via
 * `preset_self_sync({ action: 'pull' })`.
 */
export declare function registerSelfTools(ctx: Context, deps: SelfToolDeps): void;
