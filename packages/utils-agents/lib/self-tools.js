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
import { defineTool } from '@deepseek-ai/dsh-tools';
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { AgentsError, exists, isInside, } from './util.js';
import { assertBufferPresetId, bufferConfigured, bufferDir, bufferPresetDir, bufferStatus, materializePreset, presetChanges, publishPreset, pullBuffer, } from './buffer.js';
/** Largest file a tool reads or writes in one call. */
const MAX_TOOL_BYTES = 512 * 1024;
/** Largest entry count a single list returns. */
const MAX_LIST_ENTRIES = 300;
/** Directory names the tools never walk or edit. */
const IGNORED_NAMES = new Set(['.git', 'node_modules', '.temp', '.tmp', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.dsh-utils']);
/** Read the preset id the session was composed from. */
function presetIdOf(agent) {
    const header = agent?.session?.header;
    const value = header?.agentPreset;
    return typeof value === 'string' && value !== '' ? value : null;
}
/** Normalize a tool-supplied relative path; refuses escapes. */
function normalizeRelative(raw) {
    const value = typeof raw === 'string' ? raw : '';
    if (value.includes('\u0000'))
        throw new AgentsError('路径不能包含 NUL 字符', 400);
    if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/u.test(value)) {
        throw new AgentsError('路径必须是相对于预设目录的路径', 400);
    }
    const parts = value.replace(/\\/gu, '/').split('/').filter((part) => part !== '' && part !== '.');
    if (parts.some((part) => part === '..'))
        throw new AgentsError('路径不能包含 ..', 400);
    return parts.join('/');
}
/** Resolve a path inside one preset and refuse symlinked components. */
async function resolveInside(root, raw) {
    const rel = normalizeRelative(raw);
    const target = rel === '' ? root : resolve(root, rel);
    if (target !== root && !isInside(root, target))
        throw new AgentsError('路径越界', 400);
    let current = target;
    while (current !== root) {
        try {
            const info = await lstat(current);
            if (info.isSymbolicLink())
                throw new AgentsError('路径经过符号链接，拒绝操作', 409);
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
        current = dirname(current);
    }
    let parent = dirname(target);
    while (parent !== root && isInside(root, parent)) {
        if (await exists(join(parent, '.git'))) {
            throw new AgentsError('不能编辑子模块或嵌套 git 仓库里的文件', 409);
        }
        parent = dirname(parent);
    }
    return target;
}
/** The current preset's buffer root, pulling the buffer once when it is missing. */
async function presetRootFor(ctx, deps, agent) {
    const id = presetIdOf(agent);
    if (id === null)
        throw new AgentsError('当前会话没有预设 id，无法编辑自己的预设', 409);
    assertBufferPresetId(id);
    if (!(await exists(bufferDir()))) {
        const pulled = await pullBuffer(ctx, deps.options());
        if (!pulled.ok)
            throw new AgentsError('缓冲区不可用：' + pulled.message, 409);
    }
    const root = bufferPresetDir(id);
    if (!(await exists(root)))
        throw new AgentsError('缓冲区里没有当前预设：' + id, 404);
    return { id, root };
}
/** Atomic write that keeps the executable bit when the file already has it. */
async function writeAtomic(path, content, mode) {
    await mkdir(dirname(path), { recursive: true });
    const temp = path + '.tool-' + process.pid + '-' + Math.random().toString(16).slice(2);
    await writeFile(temp, content, { mode });
    await rename(temp, path);
    await chmod(path, mode);
}
/** Build one tool that lists the preset tree. */
function listTool(ctx, deps) {
    return defineTool({
        name: 'preset_self_list',
        description: 'List the files of the preset this session runs under, inside the self-edit buffer, including its skills. Paths are relative to the preset directory.',
        parameters: {
            path: { type: 'string', description: 'Subdirectory to list; omit for the preset root.' },
            depth: { type: 'integer', description: 'How many directory levels to walk (default 3, max 8).' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    path: { type: 'string', required: true, description: 'Listed directory, relative to the preset root.' },
                    entries: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                path: { type: 'string', required: true, description: 'Path relative to the preset root.' },
                                kind: { type: 'string', required: true, enum: ['file', 'dir'], description: 'Entry kind.' },
                                size: { type: 'integer', required: true, description: 'File size in bytes; 0 for directories.' },
                            },
                        },
                    },
                    truncated: { type: 'boolean', required: true, description: 'True when the entry cap cut the listing.' },
                },
            },
            render: (_args, value) => [{ type: 'text', text: renderList(value) }],
        },
        async execute(args, exec) {
            const { id, root } = await presetRootFor(ctx, deps, exec.agent);
            const base = await resolveInside(root, args.path ?? '');
            if (!(await exists(base)))
                throw new AgentsError('目录不存在：' + normalizeRelative(args.path ?? ''), 404);
            const limit = Math.max(1, Math.min(8, typeof args.depth === 'number' ? args.depth : 3));
            const entries = [];
            const visit = async (dir, rel, depth) => {
                if (entries.length >= MAX_LIST_ENTRIES)
                    return;
                const items = await readdir(dir, { withFileTypes: true });
                items.sort((left, right) => left.name.localeCompare(right.name));
                for (const item of items) {
                    if (entries.length >= MAX_LIST_ENTRIES)
                        return;
                    if (IGNORED_NAMES.has(item.name))
                        continue;
                    const relPath = rel === '' ? item.name : rel + '/' + item.name;
                    if (item.isSymbolicLink())
                        continue;
                    if (item.isDirectory()) {
                        entries.push({ path: relPath, kind: 'dir', size: 0 });
                        if (depth > 1)
                            await visit(join(dir, item.name), relPath, depth - 1);
                        continue;
                    }
                    if (item.isFile()) {
                        const info = await stat(join(dir, item.name));
                        entries.push({ path: relPath, kind: 'file', size: info.size });
                    }
                }
            };
            await visit(base, '', limit);
            const relBase = base === root ? '' : normalizeRelative(args.path ?? '');
            return { path: relBase, entries, truncated: entries.length >= MAX_LIST_ENTRIES };
        },
    });
}
/** Human-readable list rendering. */
function renderList(value) {
    const lines = [value.path === '' ? '（预设根）' : value.path];
    for (const entry of value.entries) {
        lines.push(entry.kind === 'dir' ? 'dir  ' + entry.path : 'file ' + entry.path + '  ' + entry.size + ' B');
    }
    if (value.entries.length === 0)
        lines.push('（空）');
    if (value.truncated)
        lines.push('… 已截断，先缩小目录范围');
    return lines.join('\n');
}
/** Build one tool that reads a preset file. */
function readTool(ctx, deps) {
    return defineTool({
        name: 'preset_self_read',
        description: 'Read one text file of the preset this session runs under from the self-edit buffer.',
        parameters: {
            path: { type: 'string', required: true, description: 'File path relative to the preset root.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    path: { type: 'string', required: true, description: 'File path relative to the preset root.' },
                    bytes: { type: 'integer', required: true, description: 'UTF-8 byte length.' },
                    content: { type: 'string', required: true, description: 'File text.' },
                },
            },
            render: (_args, value) => [{ type: 'text', text: value.content }],
        },
        async execute(args, exec) {
            const { root } = await presetRootFor(ctx, deps, exec.agent);
            const target = await resolveInside(root, args.path);
            if (target === root)
                throw new AgentsError('请给出文件路径', 400);
            const info = await stat(target).catch(() => null);
            if (info === null || !info.isFile())
                throw new AgentsError('文件不存在：' + args.path, 404);
            if (info.size > MAX_TOOL_BYTES)
                throw new AgentsError('文件超过 ' + MAX_TOOL_BYTES + ' 字节，拒绝读取', 409);
            const content = await readFile(target);
            if (content.includes(0))
                throw new AgentsError('不是文本文件，拒绝读取', 409);
            const text = content.toString('utf8');
            return { path: normalizeRelative(args.path), bytes: content.length, content: text };
        },
    });
}
/** Build one tool that writes a preset file. */
function writeTool(ctx, deps) {
    return defineTool({
        name: 'preset_self_write',
        description: 'Write one file of the preset this session runs under into the self-edit buffer. The change stays a draft until preset_self_sync publishes it.',
        parameters: {
            path: { type: 'string', required: true, description: 'File path relative to the preset root; parent directories are created.' },
            content: { type: 'string', required: true, description: 'Complete new file content (UTF-8).' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    path: { type: 'string', required: true, description: 'File path relative to the preset root.' },
                    bytes: { type: 'integer', required: true, description: 'UTF-8 byte length written.' },
                    created: { type: 'boolean', required: true, description: 'True when the file did not exist before.' },
                },
            },
            render: (_args, value) => [{ type: 'text', text: (value.created ? 'created ' : 'updated ') + value.path + ' (' + value.bytes + ' B，未发布)' }],
        },
        async execute(args, exec) {
            const { root } = await presetRootFor(ctx, deps, exec.agent);
            const target = await resolveInside(root, args.path);
            if (target === root)
                throw new AgentsError('请给出文件路径', 400);
            const content = Buffer.from(args.content, 'utf8');
            if (content.length > MAX_TOOL_BYTES)
                throw new AgentsError('内容超过 ' + MAX_TOOL_BYTES + ' 字节，拒绝写入', 409);
            const before = await lstat(target).catch(() => null);
            if (before !== null && before.isDirectory())
                throw new AgentsError('目标是目录：' + args.path, 409);
            if (before !== null && before.isSymbolicLink())
                throw new AgentsError('目标是符号链接，拒绝写入', 409);
            const mode = before !== null && (before.mode & 0o111) !== 0 ? 0o755 : 0o644;
            await writeAtomic(target, content, mode);
            return { path: normalizeRelative(args.path), bytes: content.length, created: before === null };
        },
    });
}
/** Build one tool that adds a preset-exclusive skill. */
function skillAddTool(ctx, deps) {
    return defineTool({
        name: 'preset_self_skill_add',
        description: "Create a new preset-exclusive skill under this preset's skills/ directory in the self-edit buffer. The skill is a draft until preset_self_sync publishes it.",
        parameters: {
            name: { type: 'string', required: true, description: 'Skill directory name: letters, digits, dot, dash or underscore; no slashes.' },
            description: { type: 'string', required: true, description: 'One-line description for the SKILL.md frontmatter.' },
            content: { type: 'string', description: 'Markdown body after the frontmatter; omit for a stub.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    path: { type: 'string', required: true, description: 'Created file, relative to the preset root.' },
                    name: { type: 'string', required: true, description: 'Skill directory name.' },
                    bytes: { type: 'integer', required: true, description: 'UTF-8 byte length written.' },
                },
            },
            render: (_args, value) => [{ type: 'text', text: 'created ' + value.path + '（未发布）' }],
        },
        async execute(args, exec) {
            const { root } = await presetRootFor(ctx, deps, exec.agent);
            const name = String(args.name ?? '').trim();
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name))
                throw new AgentsError('技能目录名不合法：' + name, 400);
            const description = String(args.description ?? '').replace(/\s+/gu, ' ').trim();
            if (description === '')
                throw new AgentsError('缺少技能描述', 400);
            if (description.length > 200)
                throw new AgentsError('技能描述太长（上限 200 字符）', 400);
            const skillsRoot = await resolveInside(root, 'skills');
            await mkdir(skillsRoot, { recursive: true });
            const directory = await resolveInside(root, 'skills/' + name);
            if (await exists(directory))
                throw new AgentsError('技能已存在：' + name, 409);
            const body = typeof args.content === 'string' ? args.content.trim() : '';
            const frontmatter = '---\nname: ' + name + '\ndescription: ' + JSON.stringify(description) + '\n---\n';
            const text = body === '' ? frontmatter + '\n# ' + name + '\n' : frontmatter + '\n' + body + '\n';
            const content = Buffer.from(text, 'utf8');
            if (content.length > MAX_TOOL_BYTES)
                throw new AgentsError('技能内容超过 ' + MAX_TOOL_BYTES + ' 字节，拒绝写入', 409);
            await mkdir(directory, { recursive: true });
            await writeAtomic(join(directory, 'SKILL.md'), content, 0o644);
            return { path: 'skills/' + name + '/SKILL.md', name, bytes: content.length };
        },
    });
}
/** Build one tool that deletes a preset file. */
function deleteTool(ctx, deps) {
    return defineTool({
        name: 'preset_self_delete',
        description: 'Delete one file of the preset this session runs under from the self-edit buffer. Directories are refused.',
        parameters: {
            path: { type: 'string', required: true, description: 'File path relative to the preset root.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    path: { type: 'string', required: true, description: 'Deleted file path.' },
                    deleted: { type: 'boolean', required: true, description: 'True when a file was removed.' },
                },
            },
            render: (_args, value) => [{ type: 'text', text: 'deleted ' + value.path + '（未发布）' }],
        },
        async execute(args, exec) {
            const { root } = await presetRootFor(ctx, deps, exec.agent);
            const target = await resolveInside(root, args.path);
            if (target === root)
                throw new AgentsError('请给出文件路径', 400);
            const info = await lstat(target).catch(() => null);
            if (info === null)
                throw new AgentsError('文件不存在：' + args.path, 404);
            if (info.isDirectory())
                throw new AgentsError('只允许删除文件，不允许删除目录', 409);
            await rm(target, { force: true });
            return { path: normalizeRelative(args.path), deleted: true };
        },
    });
}
/** Build one tool that inspects/pulls/publishes the preset buffer. */
function syncTool(ctx, deps) {
    return defineTool({
        name: 'preset_self_sync',
        description: 'Inspect, pull, or publish the self-edit buffer for the preset this session runs under. publish commits only this preset and pushes it; the change becomes effective only after the push succeeds.',
        parameters: {
            action: { type: 'string', required: true, enum: ['status', 'pull', 'publish'], description: 'status: show pending edits; pull: fast-forward the buffer; publish: commit + push + refresh the loaded preset.' },
            message: { type: 'string', description: 'Commit message for publish; defaults to a generated one.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    action: { type: 'string', required: true, description: 'Requested action.' },
                    preset: { type: 'string', required: true, description: 'Preset id.' },
                    dirty: { type: 'array', required: true, items: { type: 'string' }, description: 'Pending file paths under the preset.' },
                    ahead: { type: 'integer', required: true, description: 'Unpushed local commits in the buffer.' },
                    behind: { type: 'integer', required: true, description: 'Commits the buffer is behind origin.' },
                    ready: { type: 'boolean', required: true, description: 'True when the buffer is clean and exactly at origin.' },
                    pushed: { type: 'boolean', required: true, description: 'True when publish pushed a commit.' },
                    commit: { type: 'string', required: true, description: 'Current or published commit; empty when unknown.' },
                    message: { type: 'string', required: true, description: 'Outcome summary.' },
                },
            },
            render: (_args, value) => [{ type: 'text', text: renderSync(value) }],
        },
        async execute(args, exec) {
            const options = deps.options();
            const id = presetIdOf(exec.agent);
            if (id === null)
                throw new AgentsError('当前会话没有预设 id，无法编辑自己的预设', 409);
            assertBufferPresetId(id);
            if (args.action === 'pull') {
                const pulled = await pullBuffer(ctx, options);
                if (pulled.ok && await exists(bufferPresetDir(id))) {
                    await materializePreset(ctx, options, id);
                    await deps.refresh();
                }
                const changes = await presetChanges(options, id);
                return {
                    action: args.action,
                    preset: id,
                    dirty: changes.dirty,
                    ahead: changes.ahead,
                    behind: changes.behind,
                    ready: changes.ready,
                    pushed: false,
                    commit: changes.commit ?? '',
                    message: pulled.message,
                };
            }
            if (args.action === 'publish') {
                const message = typeof args.message === 'string' && args.message.trim() !== '' ? args.message.trim() : 'preset(' + id + '): self edit';
                const result = await publishPreset(ctx, options, id, message);
                if (result.pushed)
                    await deps.refresh();
                const changes = await presetChanges(options, id);
                return {
                    action: args.action,
                    preset: id,
                    dirty: changes.dirty,
                    ahead: changes.ahead,
                    behind: changes.behind,
                    ready: changes.ready,
                    pushed: result.pushed,
                    commit: result.commit ?? '',
                    message: result.message,
                };
            }
            const status = await bufferStatus(options);
            const changes = await presetChanges(options, id);
            return {
                action: args.action,
                preset: id,
                dirty: changes.dirty,
                ahead: status.ahead,
                behind: status.behind,
                ready: changes.ready,
                pushed: false,
                commit: changes.commit ?? '',
                message: !status.exists ? '缓冲区还没创建' : changes.dirty.length === 0 ? '没有未发布的改动' : '有 ' + changes.dirty.length + ' 个未发布文件，publish 后生效',
            };
        },
    });
}
/** Human-readable sync rendering. */
function renderSync(value) {
    const lines = ['preset ' + value.preset + ' · ' + value.action];
    lines.push(value.message);
    if (value.commit !== '')
        lines.push('commit ' + value.commit.slice(0, 8));
    lines.push('ahead ' + value.ahead + ' / behind ' + value.behind + ' · ready ' + value.ready);
    if (value.dirty.length > 0) {
        lines.push('未发布：');
        for (const file of value.dirty.slice(0, 20))
            lines.push('  ' + file);
        if (value.dirty.length > 20)
            lines.push('  … 另有 ' + (value.dirty.length - 20) + ' 个');
    }
    return lines.join('\n');
}
/**
 * Register the self-editing tools.
 *
 * They stay invisible for sessions without a directory preset, and before the
 * first buffer pull they remain visible so the model can create the buffer via
 * `preset_self_sync({ action: 'pull' })`.
 */
export function registerSelfTools(ctx, deps) {
    const tools = [listTool(ctx, deps), readTool(ctx, deps), writeTool(ctx, deps), skillAddTool(ctx, deps), deleteTool(ctx, deps), syncTool(ctx, deps)];
    for (const tool of tools) {
        ctx.effect(() => ctx.tools.register(tool, {
            when: async (context) => {
                const preset = presetIdOf(context.agent);
                if (preset === null)
                    return false;
                const options = deps.options();
                if (options.builtinPresets.includes(preset))
                    return false;
                if (!(await bufferConfigured(options)))
                    return false;
                if (await exists(bufferPresetDir(preset)))
                    return true;
                return !(await exists(bufferDir()));
            },
        }), 'utils-agents: self tool ' + tool.name);
    }
}
//# sourceMappingURL=self-tools.js.map