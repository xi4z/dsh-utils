/**
 * Model-facing memory policy.
 *
 * The component's whole point is to let the agent — not the plugin — decide
 * when to consult memory and when to change it. That decision is taught in one
 * system-prompt section plus the tool descriptions; the plugin itself never
 * reads or writes memory behind the model's back.
 *
 * The policy is intentionally conservative about writing: basic-memory is a
 * user-owned knowledge base, so durable facts are fair game but secrets,
 * transient status and unconfirmed personal details are not.
 *
 * @module @xi4z/dsh-utils-memory/prompt
 */
import type { MemorySettings } from './settings.js';
/** Built-in recall/save policy, used when the operator leaves `guidance` empty. */
export declare const DEFAULT_GUIDANCE: string;
/**
 * Compose the system-prompt section for the current settings.
 * @param settings - effective live settings.
 * @returns the section text ('' when guidance is disabled).
 */
export declare function guidanceText(settings: MemorySettings): string;
