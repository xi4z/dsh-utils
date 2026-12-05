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
/** Built-in recall/save policy, used when the operator leaves `guidance` empty. */
export const DEFAULT_GUIDANCE = [
    'Your memory is a local basic-memory knowledge base: durable Markdown notes shared across sessions. Search it before answering when it could change the answer, and write only facts that should outlive this conversation.',
    '',
    'Recall when:',
    '- the user refers to earlier work, a decision, a preference, or "last time";',
    '- you are about to change a repository, service or configuration that may already have a recorded convention;',
    '- a fact about this machine, project or setup is missing from the current context.',
    '',
    'Use memory_recall with short keyword phrases (not full questions), scoped by project and path when known. Then use memory_read for one note and memory_context to follow its relations. If nothing matches, say so plainly — never invent a memory.',
    '',
    'Save when:',
    '- the user asks you to remember something — do it immediately;',
    '- a durable decision and its reason, a user preference, an environment quirk, or a non-obvious fix emerges from the work.',
    'Write one fact per observation line, with a stable title so the permalink stays stable.',
    '',
    'Do not save secrets or credentials, transient task status, speculation, or personal facts the user has not shared or confirmed; ask before storing sensitive personal information. Prefer appending an observation to an existing note with memory_update over creating a near-duplicate, and search first with memory_recall.',
].join('\n');
/**
 * Compose the system-prompt section for the current settings.
 * @param settings - effective live settings.
 * @returns the section text ('' when guidance is disabled).
 */
export function guidanceText(settings) {
    if (!settings.enabled || !settings.injectGuidance)
        return '';
    const policy = settings.guidance.trim() === '' ? DEFAULT_GUIDANCE : settings.guidance.trim();
    const scope = [
        'Default project: ' + settings.project + '.',
        settings.directory === '' ? '' : 'Default write directory: ' + settings.directory + '.',
    ].filter(line => line !== '').join(' ');
    return '## Memory (basic-memory)\n\n' + policy + (scope === '' ? '' : '\n\n' + scope);
}
//# sourceMappingURL=prompt.js.map