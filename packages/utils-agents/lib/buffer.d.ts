/**
 * The component-owned checkout for model self-editing ("the buffer").
 *
 * `utils-agents` keeps one editable clone of the configured Skill repository
 * under `$DSH_HOME/storages/dsh-utils-agents/buffer`. The model edits only this
 * clone, through the tools in `self-tools.ts`; the preset directories DSH loads
 * (`$DSH_HOME/.agent-presets`) are refreshed from the buffer only after a
 * successful `git push`, so an unpushed draft never becomes effective.
 *
 * The buffer is deliberately separate from the checkout configured for the
 * panel (`utils.json` `skillRepositories[].targetDir`): that directory is the
 * user's working copy and may carry unrelated changes. The buffer only ever
 * contains what was pulled from the remote plus the model's own edits.
 *
 * Nothing here touches `utils.json`, the loaded preset copies while drafts are
 * pending, or the panel's runtime configuration.
 *
 * @module dsh-utils/utils-agents/buffer
 */
import type { Context } from '@deepseek-ai/cordis';
import { type Options } from './util.js';
/** The buffer root: `$DSH_HOME/storages/dsh-utils-agents/buffer`. */
export declare function bufferDir(): string;
/** One preset directory inside the buffer. */
export declare function bufferPresetDir(id: string): string;
/** The loaded preset directory the buffer publishes into. */
export declare function servedPresetDir(id: string): string;
/** Current buffer checkout status. */
export interface BufferStatus {
    readonly path: string;
    readonly repoUrl: string;
    readonly branch: string;
    readonly exists: boolean;
    readonly isRepo: boolean;
    readonly commit: string | null;
    readonly dirty: boolean;
    readonly ahead: number;
    readonly behind: number;
    /** True when the checkout is clean and exactly at `origin/<branch>`. */
    readonly ready: boolean;
}
/** Outcome of one pull. */
export interface BufferPullResult {
    readonly ok: boolean;
    readonly skipped?: boolean;
    readonly message: string;
    readonly commit?: string;
}
/** Outcome of one publish. */
export interface PublishResult {
    readonly changed: boolean;
    readonly pushed: boolean;
    readonly commit: string | null;
    readonly message: string;
}
/** One preset's pending edits plus remote position. */
export interface PresetChanges {
    readonly dirty: string[];
    readonly ahead: number;
    readonly behind: number;
    readonly commit: string | null;
    readonly ready: boolean;
}
/** Whether a Skill repository is configured, so the buffer can exist. */
export declare function bufferConfigured(options: Options): Promise<boolean>;
/** Preset ids the buffer currently carries. */
export declare function bufferPresetIds(): Promise<Set<string>>;
/** Validate a preset id before it is joined into the buffer path. */
export declare function assertBufferPresetId(id: string): string;
/** Read the buffer's current status without touching the network. */
export declare function bufferStatus(options: Options): Promise<BufferStatus>;
/**
 * Clone the buffer on first use, then fetch and fast-forward it.
 *
 * A dirty buffer is never merged over: the model's drafts must be published (or
 * discarded) first, otherwise a pull would silently rewrite them.
 */
export declare function pullBuffer(ctx: Context, options: Options): Promise<BufferPullResult>;
/** Pending files and remote position for one preset. */
export declare function presetChanges(options: Options, id: string): Promise<PresetChanges>;
/**
 * Commit the current preset's buffer changes and push them.
 *
 * The loaded preset copies are refreshed only after the push succeeded, so an
 * unpushed draft never becomes effective. A failed push keeps the local commit
 * and reports it; a later publish retries the push.
 */
export declare function publishPreset(ctx: Context, options: Options, id: string, message: string): Promise<PublishResult>;
/** One materialization summary. */
export interface MaterializeResult {
    readonly path: string;
    readonly written: number;
    readonly removed: number;
}
/**
 * Copy one published preset from the buffer into `~/.dsh/.agent-presets`.
 *
 * Only called after a successful publish (or a clean pull), so the buffer is at
 * a pushed commit. Files the previous pass wrote but the new tree no longer
 * carries are removed; files the plugin created on its own are left alone.
 */
export declare function materializePreset(ctx: Context, options: Options, id: string): Promise<MaterializeResult>;
/** Copy every preset the buffer carries into the loaded preset home. */
export declare function materializePresets(ctx: Context, options: Options): Promise<number>;
