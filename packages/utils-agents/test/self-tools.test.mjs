import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import {
  bufferDir,
  bufferPresetDir,
  bufferStatus,
  materializePreset,
  presetChanges,
  publishPreset,
  pullBuffer,
  servedPresetDir,
} from '../lib/buffer.js'
import { registerSelfTools } from '../lib/self-tools.js'
import { normalizeOptions } from '../lib/util.js'

const runFile = promisify(execFile)
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'buffer test',
  GIT_AUTHOR_EMAIL: 'buffer@example.com',
  GIT_COMMITTER_NAME: 'buffer test',
  GIT_COMMITTER_EMAIL: 'buffer@example.com',
}

async function git(args, cwd) {
  const { stdout } = await runFile('git', args, { cwd, env: GIT_ENV })
  return stdout.trim()
}

function fakeCtx() {
  const registeredTools = []
  return {
    registeredTools,
    tools: {
      register(definition, options = {}) {
        registeredTools.push({ ...definition, when: options.when })
        return () => {}
      },
    },
    logger: { warn() {}, debug() {}, info() {}, error() {} },
    effect(execute) {
      execute()
      return () => {}
    },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
  }
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'utils-agents-buffer-'))
  const home = join(root, 'home')
  const source = join(root, 'source')
  const origin = join(root, 'origin.git')
  await mkdir(home, { recursive: true })
  await mkdir(source, { recursive: true })
  await git(['init', '--bare', '-b', 'main', origin], root)
  await git(['init', '-b', 'main'], source)
  await git(['config', 'user.name', 'buffer test'], source)
  await git(['config', 'user.email', 'buffer@example.com'], source)
  await mkdir(join(source, '.dsh', 'preset', 'demo', 'skills', 'foo'), { recursive: true })
  await writeFile(join(source, '.dsh', 'preset', 'demo', 'preset.yml'), 'name: Demo\ndescription: buffer test\n')
  await writeFile(join(source, '.dsh', 'preset', 'demo', 'agent.cordis.yml'), '- id: persona\n  name: x\n')
  await writeFile(join(source, '.dsh', 'preset', 'demo', 'skills', 'foo', 'SKILL.md'), '# foo\n')
  await git(['add', '-A'], source)
  await git(['commit', '-m', 'seed'], source)
  await git(['remote', 'add', 'origin', 'file://' + origin], source)
  await git(['push', '-u', 'origin', 'main'], source)

  await mkdir(join(home, 'utils'), { recursive: true })
  await writeFile(join(home, 'utils', 'utils.json'), JSON.stringify({
    version: 1,
    skillRepositories: [{
      repoUrl: 'file://' + origin,
      branch: 'main',
      targetDir: source,
      keyPath: '',
      recurseSubmodules: false,
      lastSync: null,
    }],
    autoUpdate: false,
    autoSyncPresets: false,
    updateIntervalMinutes: 60,
  }))

  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  })
  return { root, home, source, origin }
}

test('the buffer clones the repository and materializes the preset copy', async (t) => {
  await fixture(t)
  const ctx = fakeCtx()
  const options = normalizeOptions({})
  const pulled = await pullBuffer(ctx, options)
  assert.equal(pulled.ok, true, pulled.message)
  assert.equal(await readFile(join(bufferPresetDir('demo'), 'preset.yml'), 'utf8'), 'name: Demo\ndescription: buffer test\n')

  const status = await bufferStatus(options)
  assert.equal(status.exists, true)
  assert.equal(status.ready, true, 'a fresh clone is clean and at origin')

  const served = await materializePreset(ctx, options, 'demo')
  assert.equal(served.written, 3)
  assert.equal(await readFile(join(servedPresetDir('demo'), 'skills', 'foo', 'SKILL.md'), 'utf8'), '# foo\n')
})

test('draft edits stay unserved until publish pushes and refreshes', async (t) => {
  const { origin } = await fixture(t)
  const ctx = fakeCtx()
  const options = normalizeOptions({})
  assert.equal((await pullBuffer(ctx, options)).ok, true)
  await materializePreset(ctx, options, 'demo')

  const draft = join(bufferPresetDir('demo'), 'skills', 'foo', 'SKILL.md')
  await writeFile(draft, '# foo edited\n')
  const changes = await presetChanges(options, 'demo')
  assert.deepEqual(changes.dirty, ['.dsh/preset/demo/skills/foo/SKILL.md'])
  assert.equal(changes.ready, false)

  // A dirty buffer is never pulled over: the draft is not accepted as upstream.
  const pulled = await pullBuffer(ctx, options)
  assert.equal(pulled.ok, false)
  assert.equal(pulled.skipped, true)
  assert.equal(await readFile(join(servedPresetDir('demo'), 'skills', 'foo', 'SKILL.md'), 'utf8'), '# foo\n')

  const published = await publishPreset(ctx, options, 'demo', 'test: self edit')
  assert.equal(published.pushed, true, published.message)
  assert.equal(await readFile(join(servedPresetDir('demo'), 'skills', 'foo', 'SKILL.md'), 'utf8'), '# foo edited\n')
  const upstream = await git(['show', 'main:.dsh/preset/demo/skills/foo/SKILL.md'], origin)
  assert.equal(upstream, '# foo edited')
  assert.deepEqual((await presetChanges(options, 'demo')).dirty, [])
})

test('publish refuses when the buffer is behind origin', async (t) => {
  const { root, origin } = await fixture(t)
  const ctx = fakeCtx()
  const options = normalizeOptions({})
  assert.equal((await pullBuffer(ctx, options)).ok, true)

  const other = join(root, 'other')
  await git(['clone', 'file://' + origin, other], root)
  await git(['config', 'user.name', 'other'], other)
  await git(['config', 'user.email', 'other@example.com'], other)
  await writeFile(join(other, '.dsh', 'preset', 'demo', 'preset.yml'), 'name: Remote edit\n')
  await git(['add', '-A'], other)
  await git(['commit', '-m', 'remote edit'], other)
  await git(['push', 'origin', 'main'], other)

  await writeFile(join(bufferPresetDir('demo'), 'preset.yml'), 'name: Local draft\n')
  await assert.rejects(() => publishPreset(ctx, options, 'demo', 'local'), /落后/)
})

test('auto preset sync never overwrites a buffer-managed preset', async (t) => {
  const { source } = await fixture(t)
  const ctx = fakeCtx()
  const options = normalizeOptions({})
  assert.equal((await pullBuffer(ctx, options)).ok, true)
  await writeFile(join(bufferPresetDir('demo'), 'preset.yml'), 'name: Published\n')
  assert.equal((await publishPreset(ctx, options, 'demo', 'publish')).pushed, true)

  await writeFile(join(source, '.dsh', 'preset', 'demo', 'preset.yml'), 'name: Checkout\n')
  const { autoSyncSharedPresets } = await import('../lib/shared.js')
  await autoSyncSharedPresets(ctx, options)
  assert.equal(await readFile(join(servedPresetDir('demo'), 'preset.yml'), 'utf8'), 'name: Published\n')
})

test('self tools are scoped to the session preset and refuse path escapes', async (t) => {
  await fixture(t)
  const ctx = fakeCtx()
  const options = normalizeOptions({})
  assert.equal((await pullBuffer(ctx, options)).ok, true)
  await materializePreset(ctx, options, 'demo')
  registerSelfTools(ctx, { options: () => options, refresh: async () => {} })
  const names = ctx.registeredTools.map((tool) => tool.name).sort()
  assert.deepEqual(names, ['preset_self_delete', 'preset_self_list', 'preset_self_read', 'preset_self_skill_add', 'preset_self_sync', 'preset_self_write'])
  const byName = (name) => ctx.registeredTools.find((tool) => tool.name === name)
  const exec = { agent: { session: { header: { agentPreset: 'demo' } } }, signal: new AbortController().signal }

  await assert.rejects(() => byName('preset_self_read').execute({ path: '../outside.md' }, exec), /\.\./)
  await assert.rejects(() => byName('preset_self_write').execute({ path: '/etc/passwd', content: 'x' }, exec), /路径/)

  const created = await byName('preset_self_write').execute({ path: 'notes.md', content: '# notes\n' }, exec)
  assert.equal(created.created, true)
  assert.equal((await byName('preset_self_read').execute({ path: 'notes.md' }, exec)).content, '# notes\n')
  const listed = await byName('preset_self_list').execute({ depth: 2 }, exec)
  assert.equal(listed.entries.some((entry) => entry.path === 'notes.md'), true)

  const added = await byName('preset_self_skill_add').execute({ name: 'gamma', description: 'Gamma skill', content: '# gamma\n' }, exec)
  assert.equal(added.path, 'skills/gamma/SKILL.md')
  const skillText = (await byName('preset_self_read').execute({ path: 'skills/gamma/SKILL.md' }, exec)).content
  assert.match(skillText, /^---\nname: gamma\n/)
  assert.match(skillText, /# gamma/)
  await assert.rejects(() => byName('preset_self_skill_add').execute({ name: 'gamma', description: 'again' }, exec), /已存在/)
  await assert.rejects(() => byName('preset_self_skill_add').execute({ name: '../escape', description: 'x' }, exec), /不合法/)

  const status = await byName('preset_self_sync').execute({ action: 'status' }, exec)
  assert.equal(status.dirty.length, 2)
  assert.equal(status.ready, false)

  const published = await byName('preset_self_sync').execute({ action: 'publish' }, exec)
  assert.equal(published.pushed, true, published.message)
  assert.equal(await readFile(join(servedPresetDir('demo'), 'notes.md'), 'utf8'), '# notes\n')
  assert.match(await readFile(join(servedPresetDir('demo'), 'skills', 'gamma', 'SKILL.md'), 'utf8'), /# gamma/)

  await byName('preset_self_delete').execute({ path: 'notes.md' }, exec)
  await assert.rejects(() => byName('preset_self_delete').execute({ path: 'skills' }, exec), /目录/)
})

test('tools are hidden without a configured repository', async (t) => {
  await fixture(t)
  await writeFile(join(process.env.DSH_HOME, 'utils', 'utils.json'), JSON.stringify({ version: 1, skillRepositories: [] }))
  const ctx = fakeCtx()
  registerSelfTools(ctx, { options: () => normalizeOptions({}), refresh: async () => {} })
  const tool = ctx.registeredTools[0]
  assert.equal(await tool.when({ agent: { session: { header: { agentPreset: 'demo' } } } }), false)
})
