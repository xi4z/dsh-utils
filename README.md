# @xi4z/dsh-utils

DeepSeek Harness 的工具 bundle。根包 `@xi4z/dsh-utils` 只做拼装：`cordis.patch.yml` 声明六个挂载行，`locale/{en,zh}.json` 提供 bundle 展示名，`icon.svg` 是图标；组件代码都在独立发布的包里，根包用同版本精确依赖把它们装起来。挂载行 id 同时是 settings 命名空间，插件页按 `@xi4z/dsh-utils#<行 id>` 定位该行的配置页。

| 组件 | 行 id | 包 | 作用 |
|---|---|---|---|
| utils-agents | `utils-agents` | `@xi4z/dsh-utils-utils-agents` | 技能与预设的宿主：嵌套 `SKILL.md` 发现、模型可见性开关、按预设管理 skills、技能仓库与 AGENTS.md，以及供模型自改预设/技能的缓冲区工具 |
| 无人值守审批门控 | `dsh-approval-policy` | `@xi4z/dsh-utils-approval-policy` | 给审批请求设应答窗口，超时 fail-closed；对外发布窗口读数 |
| 会话通知与 QQ 卡片 | `dsh-notify` | `@xi4z/dsh-utils-notify` | 会话结束 / 等授权 / 等回答时经 Gotify 网关推送 markdown 排版的固定正文（加粗字段、行内代码、回复引用块）与「跳转至会话」文字超链接；同一行还负责 QQ 审批卡片（允许／拒绝按钮，点击回填审批结论）和单题单选的提问卡片（每个选项一个按钮，点一下直接作答），两张卡片共用一套 relay；提问卡片可用 `questionCardSkipSessions`（session id glob）排除指定会话，让自带内联卡片的渠道不再重复推送 |
| 反向代理入口 | `dsh-remote` | `@xi4z/dsh-utils-remote` | 本机回环反代：Host/Origin 改写后转发给 DSH Web，供自备隧道发布界面；desktop profile 保持原版桌面 UI 并由宿主自举首次鉴权 |
| 浏览器界面 | `utils-ui` | `@xi4z/dsh-utils-ui` | 各宿主行的配置页 + 右侧栏 utils-agents 面板；宿主侧只有空 `apply()` |
| 上游流失败重试 | `dsh-retry` | `@xi4z/dsh-utils-retry` | 模型流以配置的上游错误（默认 `upstream SSE stream`）结束时，在同一个 agent step 内按有界指数退避自动重试 |

## 安装

装一次 bundle 即可；六个组件由 pnpm 作为根包的精确版本依赖从 registry 装上。

| 想要的 | `target` |
|---|---|
| 最近一次发布 | `@xi4z/dsh-utils` |
| `main` 最新提交 | `https://github.com/xi4z/dsh-utils`（组件包仍需 registry 上有同版本） |
| 离线 | 七个 tarball（见下） |
| 改代码、即时生效 | 目录 `link:`，profile 里同时 link 六个组件 |

```
plugin_manager action=install_bundle target=@xi4z/dsh-utils
```

```sh
dsh plugin --profile <profile> add @xi4z/dsh-utils
```

根包的 `dependencies` 固定到六个 `@xi4z/dsh-utils-*`，版本与 bundle 相同，所以发布版只需要这一个 spec。GitHub 地址装的是 `main` 当前状态、不钉版本；要钉就用 npm 名或 `#<commit>`（组件仍从 registry 取同版本）。

根包 tarball 只含拼装层，组件在各自的包里。离线搬运要把发行列的七个包（六个组件 + bundle）都 pack：

```sh
pnpm install && pnpm build
pnpm -r --filter "./packages/*" pack --pack-destination dist   # 也会带上 packages/memory、packages/unified-panel，发行列用不到
pnpm pack --pack-destination dist
# 目标机器 profile 里六个组件的 tarball 都加 file: 依赖，再装 bundle
```

本地开发装目录（`link:`，不复制文件，改完 `pnpm build` 重启宿主）。组件是精确版本依赖，profile 要把六个组件也 link 进来，pnpm 才会用本地目录而不是去 registry 解析：

```json
{
  "dependencies": {
    "@xi4z/dsh-utils": "link:/abs/path/dsh-utils",
    "@xi4z/dsh-utils-approval-policy": "link:/abs/path/dsh-utils/packages/approval-policy",
    "@xi4z/dsh-utils-notify": "link:/abs/path/dsh-utils/packages/notify",
    "@xi4z/dsh-utils-remote": "link:/abs/path/dsh-utils/packages/remote",
    "@xi4z/dsh-utils-retry": "link:/abs/path/dsh-utils/packages/retry",
    "@xi4z/dsh-utils-utils-agents": "link:/abs/path/dsh-utils/packages/utils-agents",
    "@xi4z/dsh-utils-ui": "link:/abs/path/dsh-utils/packages/ui"
  }
}
```

profile 的 `dsh.profile.bundles` 里是 `@xi4z/dsh-utils`。装后 bundle 的 patch 自动插七行，不手写挂载块；`config:` 只管配置。挂载项新增/改名要重启宿主。

## 配置覆盖

覆盖写在 profile 的 `cordis.patch.yml`，只写 `id` 与 `config`，`name` 交给 bundle：

```yaml
- id: utils-agents
  config:
    maxDepth: 6
    extraRoots:
      - D:/Core/Projects/Skill
- id: dsh-approval-policy
  config:
    windowSeconds: 300
- id: dsh-notify
  config:
    gotifyUrl: 'https://notify.example.com'
    # 只写密钥：显式填写，设置页可改但永不回显；不做环境变量插值
    gotifyToken: 'gtfya.该系列的token'
    dryRun: false
```

各字段与默认值见下面各组件的配置表。`utils-ui` 没有 config，只是浏览器半侧的挂载行。宿主行的字段全部 volatile：在插件页保存即生效，改 `cordis.patch.yml` 则需要重启。

## 发布

发行列的七个包同版本、按依赖顺序发布：六个组件在前，bundle 在后。`scripts/release.mjs` 先 `npm view` 探一遍，版本已在 registry 上就跳过（重复跑安全、失败可续）；任一包版本与根包不一致会直接报错退出。

推 GitHub 与发 npm 合成一次操作——打 tag 触发 [`publish.yml`](.github/workflows/publish.yml)：

```sh
git push                                                   # 先推代码
git tag v$(node -p "require('./package.json').version")     # 打 tag：版本号取根包 version
git push origin --follow-tags                              # 再推 tag，CI 里 build + 发布发行列的七个包
```

tag 必须等于根包 `package.json` 的版本，否则 job 直接失败。CI 里 `pnpm release` 按依赖顺序发七个包，带 `--provenance`。

一次性准备：npm 建一个 Automation token，存成仓库 secret `NPM_TOKEN`。scope 是公开的 `@xi4z`，token 所属账号要能用这个 scope（scope 通常是 npm 用户名或已创建的组织）。

手动发（本机 `npm login` 后，脚本逻辑与 CI 相同）：

```sh
pnpm build
pnpm release             # 按顺序发组件与 bundle；已发布版本跳过
pnpm release --dry-run   # 只看会不会发，不动 registry
```

改了任何组件都要把发行列七个 `package.json` 的版本一起提到同一个值，再打 tag（`packages/memory`、`packages/unified-panel` 不在发布链里，但版本号也要跟着一起提）。

### 升级已安装的 profile

发版只保证 registry 上发行列的七个包同版本；profile 的依赖清单在仓库之外，`release.mjs` 碰不到它，**只 `add` bundle 常常不够**。

原因：bundle 精确依赖六个组件。如果 profile 里还留着早期的显式组件依赖（`"@xi4z/dsh-utils-remote": "0.18.2"` 这种），pnpm 不会用传递依赖覆盖你写死的版本，于是顶层留旧份、bundle 内部装新份；bundle patch 里的行是裸包名，运行时从 profile 根解析，命中的永远是**旧的那份**。

```sh
# 1. 先看有没有两份
dsh plugin --profile web why @xi4z/dsh-utils-remote    # 期望 Found 1 version

# 2. 删掉冗余的显式组件依赖（只留 @xi4z/dsh-utils；memory / unified-panel 不在发布列车里，保持原样）
dsh plugin --profile web install

# 3. 重启宿主后验证：只剩一个新版本，且装上的是新代码
node -p "require('/root/.dsh/profiles/web/node_modules/@xi4z/dsh-utils-remote/package.json').version"
```

新版本若被 profile 的最小发布时长挡住，把 `@xi4z/<pkg>@<version>` 加进 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 再装。

## 组件一：utils-agents

### 嵌套技能发现

技能根下第 1 层的扁平技能由 DSH 内置提供方处理；本组件补第 2 层及更深的技能包：

```
.dsh/skills/
├── flat-skill/SKILL.md            ← 内置提供方
└── obsidian-skills/               ← 容器目录
    ├── defuddle/SKILL.md          ← 本组件
    └── json-canvas/SKILL.md       ← 本组件
```

扫描根按优先级：项目最近的 `.git` 下的 `.dsh/skills`、`.agents/skills`；`extraRoots`；`$DSH_HOME/skills`；`$DSH_AGENTS_HOME/skills`（两个 home 默认是 `~/.dsh` 与 `~/.agents`）；最后是 `$DSH_HOME/utils/utils.json` 里配置的 Skill 仓库的 `Skills` 目录（见下）。同名技能以 rank 小者为准，扁平技能优先（嵌套候选 rank 低一档）。

| 字段 | 默认 | 含义 |
|---|---|---|
| `minDepth` | `2` | 技能第一个目录层级（相对技能根） |
| `maxDepth` | `8` | 最深扫描层级 |
| `watch` | `true` | 监听技能根，变化刷新目录 |
| `debounceMs` | `200` | 监听失效防抖 |
| `pollIntervalMs` | `2000` | 不支持递归监听时的轮询间隔 |
| `includeProjectRoots` | `true` | 扫项目级技能根 |
| `includeUserRoots` | `true` | 扫用户级技能根 |
| `includeSkillRepositories` | `true` | 把配置的 Skill 仓库的 `Skills` 目录作为扫描根 |
| `followSymlinks` | `false` | 跟随符号链接目录（带环路保护） |
| `extraRoots` | `[]` | 追加技能根，绝对路径 |
| `ignoreDirs` | `[".system",".dsh","node_modules",".git"]` | 永不进入的目录名；`.dsh` 始终排除 |
| `presetSkillsRecursive` | `true` | 为每个目录预设自动挂载预设作用域的递归发现（见下） |
| `presetSkillsMaxDepth` | `8` | 预设技能递归的最深层级（以 `<preset>/skills` 为根） |

识别的 frontmatter 字段：`name`、`description`，可选 `whenToUse`、`disable-model-invocation`、`user-invocable`。非法文件记 warning，跳过。

### 预设独占技能的递归发现

预设目录（`$DSH_HOME/.agent-presets/<id>/`）里的技能默认由该预设 composition 里的 `skill-filesystem` 挂载，而它只扫一层（`<preset>/skills/<name>/SKILL.md`）。技能仓库检出到 `<preset>/skills/<targetSubdir>`、或者仓库本身带子模块时，技能至少在第 2 层，模型就加载不到——面板能列出来，目录里却没有。

本组件因此默认给每个由桥注册的目录预设**追加一行只在内存里的** `dsh-utils-preset-skills`（`@xi4z/dsh-utils-utils-agents/preset-skills` 的绝对路径）：

```yaml
- id: dsh-utils-preset-skills
  name: file:///…/@xi4z/dsh-utils-utils-agents/lib/preset-skills.js
  config:
    roots: ['/…/.agent-presets/<id>/skills']
    minDepth: 1
    maxDepth: 8
    watch: true
```

因为这一行挂在该预设自己的 composition 里，它注册的 provider 落在该预设的 skill 层，候选只对该预设的 agent 可见，**不进入全局技能目录**；`<preset>/skills` 下的容器目录、`skill-repo/` 检出、子模块里的 `SKILL.md` 都会被递归发现。`minDepth: 1` 让预设即使没有别的 `skill-filesystem` 也能看到自己的一级技能；`.dsh` 永远跳过，`node_modules`/`.git` 等按 `ignoreDirs` 跳过。

- 文件不改：`agent.cordis.yml` 原样保留，导入/导出与外发预设不会带上这行；面板的技能列表本来就递归到 8 层，现在与模型目录一致。
- 关闭：设置 `presetSkillsRecursive: false`，预设回到内置的一层扫描；`presetSkillsMaxDepth` 控制递归深度（1–16）。
- 预设自己已经声明了同 id 的行（想做不同的根或深度）时，桥不再追加。
- 只作用于**目录预设**（`$DSH_HOME/.agent-presets`、`presetDirs` 与同步/导入的共享预设）；profile 里直接声明或 DSH 内置的原生预设没有预设目录，bridge 不会也不能改写它们。

#### 配置的 Skill 仓库：扫描 `Skills/` + 仓库内 `utils.config` + 定时更新

`$DSH_HOME/utils/utils.json` 是 utils 的配置文件；面板「共享技能仓库」保存的就是这一份（首次读取时若文件不存在，会自动从旧的 `$DSH_HOME/storages/dsh-utils-ui.json` 迁移，旧文件保留不删；迁移不到仓库、或旧文件本身就是空配置 `{}` 时，会写入默认配置并继续使用，见下面的「默认配置」）：

```json
{
  "version": 1,
  "skillRepositories": [
    {
      "repoUrl": "git@github.com:<你的账号>/Agents.git",
      "branch": "main",
      "targetDir": "/root/core/projects/Agent",
      "keyPath": "",
      "recurseSubmodules": true,
      "lastSync": { "at": "2026-11-22T10:00:00.000Z", "ok": true, "commit": "…", "skills": 96, "message": "已快进到最新提交" }
    }
  ],
  "autoUpdate": true,
  "autoSyncPresets": true,
  "updateIntervalMinutes": 60
}
```

- **默认配置**：文件不存在又迁移不到仓库、或旧文件本身是空配置（`{}`、`{"version":1}`，没有任何仓库和设置）时，第一次读取会把它写成默认配置——`skillRepositories` 为**空列表**（发布物里不带任何仓库地址，仓库由使用者自己配置），`autoUpdate`/`autoSyncPresets` 为 `true`、`updateIntervalMinutes` 为 `60`。**升级前配置为空的老 profile 因此会直接变成默认配置**；已经写了任何配置（仓库或 `autoUpdate` 等设置）的文件读取时原样保留，坏掉的 JSON 只按默认值读取、不覆盖，方便手工修复。想保持空仓库列表，写一条显式设置即可（例如 `"autoUpdate": false`）。
- 每个 `targetDir` 的发现范围是 **`<targetDir>/Skills`**：从该目录（depth 0）开始递归，`Skills/SKILL.md` 和任意深度的技能包都会进目录，不受 `minDepth` 限制；`maxDepth` 仍然生效，`ignoreDirs` 照旧跳过。仓库根下 `Skills/` 以外的 `SKILL.md`（包括仓库根自己的）不再进入全局技能目录——升级时把共用技能目录移进仓库根的 `Skills/` 即可。**`.dsh` 目录始终跳过**（不受 `ignoreDirs` 配置影响）：`.dsh/preset/<id>/skills` 是预设专属技能，由该预设自己的 composition 挂载（见「预设独占技能的递归发现」），不会进入全局技能目录。
- **仓库内 `utils.config`（可选）**：检出根目录可以放一份 `utils.config`，用 JSON 携带更通用的配置。顶层字段与 `$DSH_HOME/utils/utils.json` 同构（`skillRepositories` / `autoUpdate` / `autoSyncPresets` / `updateIntervalMinutes`），另可加 `skillDiscovery` 段（也接受写在顶层）放发现默认值：`minDepth`、`maxDepth`、`watch`、`debounceMs`、`pollIntervalMs`、`includeProjectRoots`、`includeUserRoots`、`includeSkillRepositories`、`followSymlinks`、`extraRoots`、`ignoreDirs`。`extraRoots` 和 `skillRepositories[].targetDir` 的相对路径按**仓库根**解析；本机 `utils.json` / 插件设置里**非默认值优先**，仍为默认值的字段由仓库补位（例如本机 `autoUpdate` 还是默认 `true` 时，仓库可以设成 `false`）。文件损坏只记 warning（updater 的日志里可见），不影响发现或拉取。

```json
{
  "version": 1,
  "autoUpdate": true,
  "updateIntervalMinutes": 60,
  "skillDiscovery": {
    "extraRoots": ["Extras"],
    "ignoreDirs": [".system", "node_modules"]
  }
}
```

- 配置仓库的 rank 是 90，优先于项目级/用户级技能根；同一文件同时通过软链接（如 `~/.dsh/skills -> <checkout>`）被两个根看到时，按真实路径去重，只保留 rank 更小的那份。
- 定时更新：激活 5 分钟后第一次，之后每隔 `updateIntervalMinutes`（默认 60，可设 5–1440）执行 clone 或 `fetch` + `merge --ff-only`，再 `submodule sync --recursive` + `submodule update --init --recursive`；**上游新增的子模块在同一轮 `--init`**，批量命令后仍未初始化的会按路径逐个再 `update --init --recursive` 一次（配了 Deploy Key 时这次重试把 HTTPS 子模块地址重写成 SSH）；只有提交或子模块真的变了才刷新技能目录。
- 预设同步：**仓库是唯一事实来源**。`autoSyncPresets`（默认 `true`）为真时，每次定时更新后对**列表里每个仓库**执行：
  - `new` / `update`：复制到 `$DSH_HOME/.agent-presets/<id>/` 并立即注册成宿主预设，`same` 不重写；
  - 仓库里已删除、且本机存在同一预设（`shared-presets.json` 清单记录过，或内容本来就一致而被自动登记）的：删除本机 `<id>` 目录并注销；
  - **DSH 自带预设（`builtinPresets`，默认 `standard`/`ptc`/`minimal`/`creator`）豁免**，不同步、不删除；本机自己新建、清单里没有的预设也不会被删；checkout 缺失或不可读时不做任何删除。
  - 只处理 `utils.json` 里列出的 Skill 仓库，`presetSourceDirs` 等额外来源仍走面板「预设同步」手动同步；**自动方向永远不会写仓库或 push**，增删预设请在仓库里改完推送。
- 自动更新不碰脏工作区：`git status --porcelain` 有输出就跳过（面板手动「拉取」仍会失败并给出原因）；所有失败只记 warning，不 reset、不 force、不 push。
- `autoUpdate` / `autoSyncPresets` 两个开关互相独立，分别关掉「拉仓库」和「同步预设」，面板的「拉取」「同步」「发布预设」按钮仍可用。

### 模型可见性

配置页的「技能」开关列出当前会话能读到的 Skill：关掉 = 在 `ctx.skills.snapshot()` / `list()` 里把该技能标成 `modelInvocable: false`，模型下一轮拿到的 `<available_skills>` 里不再出现，手动 `/名称` 仍可加载。只能手动调用的技能显示「仅手动」，开关禁用。

技能列表过长时默认折叠（超过 8 个），标题栏显示「共 N 个 · 模型可见 M」与「展开（N）」，展开后才能逐个开关；技能较少时自动展开。折叠只影响显示，不改任何开关。

数据来源：`GET /api/dsh-utils/skill-panel/list`（Connection owner 认证）；带 `sessionId` 时用该会话的 cwd 与 preset skill 层，不带时用宿主默认工作目录。持久化在 `utils-agents` 命名空间的 `disabledSkills`（volatile，保存即生效）。这里只影响模型可见性，不改预设目录里的 `SKILL.md`；按预设开关技能在右侧栏面板的「技能」视图（重命名 `SKILL.md` / `SKILL.md.disabled`）。

### 面板：预设、技能仓库与 AGENTS.md

顶部选择预设（或「全局 / 项目 AGENTS.md」），下面四个视图：

| 视图 | 作用 |
|---|---|
| 技能 | 列出 `<preset>/skills/` 下任意深度的 `SKILL.md` / `SKILL.md.disabled`（含技能仓库与子模块），显示名称、描述、路径；开关直接重命名文件；「编辑 SKILL.md」跳到 Markdown 视图 |
| Markdown | 列出该预设的 `AGENTS.md`（缺失也列出，保存即创建）以及全部 `.md` / `.md.disabled`；带草稿、还原、重读、`Ctrl/Cmd+S` |
| 技能仓库 | 仓库地址、分支、`skills/` 下的目标子目录、密钥路径、Deploy Key、递归子模块；保存设置与「同步（拉取）」 |
| 预设同步 | 配置共享技能仓库（仓库地址、分支、检出目录、Deploy Key）并 clone/快进私有仓库；读取其 `.dsh/preset` 下的共享预设，逐条或全部复制到 `$DSH_HOME/.agent-presets/`；导入非内置原生预设，并发布目录预设到共享仓库、提交推送 |

目录预设注册：宿主启动、首次打开面板或点「刷新」时，把每个含 `agent.cordis.yml` 的目录注册成真正的 agent preset。注册时由插件自己解析这份组合（`js-yaml` + 与宿主 Include 相同的 `!!js` 方言），把插件行直接交给注册表，在 **profile 目录**这一解析基下挂载——预设目录里没有 `node_modules`，所以不能靠 `cordis:include` 让宿主从预设目录解析插件（那样每一行都会 `ERR_MODULE_NOT_FOUND`，面板只会看到 `never started`）。注册成功后 DSH 的预设选择器就能选到它；加载失败会在面板列出 `broken` 诊断。新增目录不必重启，面板「刷新」即补注册；组合内容或 `preset.yml` 变化会在下一次「刷新」时注销旧定义并重新注册（解析失败则保留正在运行的旧定义并在面板报错，删掉组合文件会注销该预设）。注册时会按 `presetSkillsRecursive`（默认开）在内存里追加预设作用域的递归发现行，见上文「预设独占技能的递归发现」；`agent.cordis.yml` 本身不被改写。

预设来自 `$DSH_HOME/.agent-presets/<id>/`、`$DSH_AGENTS_HOME/.agent-presets/<id>/` 与 `presetDirs`，顶部显示 `preset.yml` 的 name/description。「全局 / 项目」视图列出 `$DSH_HOME/AGENTS.md`、`$DSH_AGENTS_HOME/AGENTS.md`，以及项目根到当前目录的 `AGENTS.md` / `CLAUDE.md`（含 `.local` 变体）链；`scanNestedAgents` 再向下递归。全局/项目 AGENTS.md 由 `dsh-agent-instructions` 读取。

### 自改缓冲区与模型工具

组件会在 `$DSH_HOME/storages/dsh-utils-agents/buffer/` 维护一份自己的 checkout（缓冲区），
从 `utils.json` 的 `skillRepositories[0]` 拉取（clone 或 fetch + `merge --ff-only`，仓库脏时跳过）。
当前会话的预设由 `session.header.agentPreset` 决定，模型只能编辑缓冲区里该预设目录
（含它的 `skills/`）。

**只有推送之后才生效**：`publish` 先把该预设路径提交、`git push`，成功后才把预设物化到
`$DSH_HOME/.agent-presets/<id>` 并重新注册；没推送的编辑只是缓冲区里的草稿。配置仓库的
自动预设同步会跳过缓冲区里已有的预设，不会用工作区内容把它们覆盖回去。

工具只在配置了 Skill 仓库、且当前会话有目录预设时出现：

| 工具 | 作用 |
|---|---|
| `preset_self_list` | 列出当前预设（含 `skills/`）在缓冲区里的文件 |
| `preset_self_read` | 读一个文件 |
| `preset_self_write` | 写/新建一个文件（草稿） |
| `preset_self_skill_add` | 在当前预设的 `skills/` 下新建一个预设独占技能（草稿） |
| `preset_self_delete` | 删一个文件（草稿，只允许文件） |
| `preset_self_sync` | `status` / `pull` / `publish`；`publish` 只提交当前预设并推送 |

边界：路径必须落在 `<缓冲区>/.dsh/preset/<当前预设>/` 内，绝对路径、`..` 与符号链接会被拒绝，
单次读写上限 512 KiB；缓冲区不修改 `utils.json`、插件代码，也不直接写已经加载的预设副本。

#### 技能仓库同步

仓库同步只拉取：

- 目标 `<preset>/skills/<targetSubdir>` 不存在：`git clone --depth 1 --branch <branch> --single-branch`；
- 已存在：必须是同一仓库的 checkout、当前分支等于配置分支；`fetch` + `merge --ff-only`，浅克隆首次同步会 `--unshallow`；
- 子模块可选：`git submodule sync --recursive` + `git submodule update --init --recursive`；上游新增的子模块会在同一轮初始化，批量命令后仍未初始化的按路径再 `update --init --recursive` 一次（配了 Deploy Key 时这次重试把 HTTPS 子模块地址重写成 SSH），失败只记 warning；
- 不 reset、不 force、不推送。

Deploy Key 按预设保存到 `$DSH_HOME/storages/dsh-utils-agents/<preset>.key`（600），接口不回显；也可以填「密钥路径」指向已有私钥。公开 `https://` / `file://` 可免密钥。

#### 私有仓库与通用 Deploy Key

面板底部固定有一栏**通用 Deploy Key**：粘贴一个 OpenSSH 私钥并保存，之后所有由这个面板发起的 clone / fetch，在缺少更具体的密钥时都会使用它。查找顺序：

1. 该仓库自己配置的「密钥路径」；
2. 该仓库保存的 Deploy Key（技能仓库按预设、预设同步按共享仓库）；
3. 面板底部的通用 Deploy Key。

私钥写入 `$DSH_HOME/storages/dsh-utils-agents/deploy-key`（600），接口只回 `source`，从不回显内容；清空输入再点「保存/清除」即删除。HTTPS 地址在存在密钥时改写为 `git@<host>:<path>.git`；SSH 地址（`git@host:path`）直接用它。拉取仍然只读：clone 或 `fetch` + `merge --ff-only`，不 reset、不 push。

#### 共享预设同步（`.dsh`）

跟踪技能的 Git 仓库可以顺带携带预设：仓库根下的 `.dsh/preset` 目录被当作只读来源，面板把其中的预设目录复制到本机 `$DSH_HOME/.agent-presets/<id>/`，同步完立即注册成真正的 agent preset。支持的布局：

```text
<repo>/.dsh/preset/<id>/           # 推荐：一个仓库携带多个预设
<repo>/.dsh/preset/                # 目录本身就是一个预设（preset.yml / agent.cordis.yml 直接放在这里）
<repo>/.dsh/presets/<id>/          # 别名
<repo>/.dsh/.agent-presets/<id>/   # 别名，镜像 $DSH_HOME 结构
<repo>/.dsh/<id>/                  # 目录内需有 preset.yml 或 agent.cordis.yml
```

预设目录必须带 `preset.yml` 或 `agent.cordis.yml`；单个预设目录形式的 id 取 `preset.yml` 的 `id`，没有就取目录名。

扫描来源：当前选中预设同步出来的技能仓库 checkout（`<preset>/skills/<targetSubdir>`）、共享技能仓库的 checkout（`$DSH_HOME/utils/utils.json` 的 `skillRepositories[0].targetDir`，默认 `$DSH_HOME/skills/utils-skill`）、`$DSH_HOME/skills` 及其带 `.dsh` 的一级子目录，以及配置项 `presetSourceDirs` 里列出的额外仓库，按真实路径去重。仓库本身不会被修改。

共享技能仓库在面板里直接配置：仓库地址、分支、检出目录、可选密钥路径、Deploy Key 私钥；点「拉取」做 clone 或 `fetch` + `merge --ff-only`（浅克隆先 `--unshallow`，子模块可选），完成后 `.dsh/preset` 自动出现在下面的来源列表。检出目录就是**仓库根目录**，可以是普通项目目录（如 `~/core/projects/skills`、`~/.dsh/skills-src/skills`），不必叫 `.dsh`，也不需要指向 `~/.dsh`；预设固定从 `<检出目录>/.dsh/preset` 读取。为避免误写或把整个 home 当成技能根递归扫描，`/`、`/etc` 这类文件系统根的直接子目录、用户主目录本身和 `$DSH_HOME` 本身/上级目录会被拒绝。

存储：

- 设置：`$DSH_HOME/utils/utils.json`（`skillRepositories[]` 里的 `repoUrl` / `branch` / `targetDir` / `keyPath` / `recurseSubmodules` / `lastSync`，以及 `autoUpdate` / `autoSyncPresets` / `updateIntervalMinutes`）
- 迁移：`$DSH_HOME/utils/utils.json` 不存在时读取一次旧的 `$DSH_HOME/storages/dsh-utils-ui.json` 并写回新文件；旧文件保留。旧文件里没有仓库、或旧配置本身为空时，写回的是默认配置（默认共享仓库 + 默认开关）
- Deploy Key：`$DSH_HOME/storages/dsh-utils-ui.deploy-key`（600，不返回浏览器；密钥不是配置，仍留在 `storages`）
- 通用 Deploy Key：`$DSH_HOME/storages/dsh-utils-agents/deploy-key`（600，不返回浏览器）
- 密钥优先级：`keyPath` 指向的私钥 > 该仓库保存的 Deploy Key > 通用 Deploy Key > 无；公开 `https://` / `file://` 可免密钥

同步规则：

- 逐文件写临时文件再 rename；内容相同则跳过，按源文件保留可执行位；跳过符号链接与 `.git` / `node_modules` 等忽略目录；单文件上限 8 MiB；
- 「删除源中已移除的文件」只删**上一次同步清单里记录过、这次源里已消失**的文件，本机自己加的文件和预设里的 `.dsh-utils/repo.json` 不会被删；
- 同步清单在 `$DSH_HOME/storages/dsh-utils-agents/shared-presets.json`（600），用于显示「已接管」与上次同步时间；
- 状态：`new`（本地没有）、`update`（文件内容不同）、`same`（已一致）、`invalid`（id 不合法，拒绝同步）。

#### 原生预设接管与发布

DSH 的预设除了目录版，还可能来自 Cordis 声明（随包内置的 `standard` / `ptc`，或 `dsh-butler-preset` 这类 bundle）。面板的「原生预设接管」会列出注册表里的全部声明：

- `builtinPresets`（默认 `standard`、`ptc`、`minimal`、`creator`）保留原生，不导入；
- 其余声明若是「可导入」，点「导入到本地预设」后调用注册表的 `readDocument(id)`，把组合 YAML 写成 `$DSH_HOME/.agent-presets/<id>/agent.cordis.yml`，并把 name/description 写进 `preset.yml`（已存在的目录默认跳过，避免覆盖本地修改）；
- 导入后立即注册；不会删除/停用任何原生声明。

「发布非内置预设」把本机所有非内置目录预设复制到共享仓库的 `.dsh/preset/<id>/`，然后：

- 只 `git add` / `git commit` 路径 `.dsh/preset`，不碰仓库里的其他改动；
- 勾选推送时执行 `git push origin HEAD:<分支>`，分支必须等于共享仓库配置里的分支；
- 共享仓库必须是已拉取的 Git checkout；提交信息可自定义，默认 `presets: sync from dsh-utils`。

#### 版本检查

面板顶部显示当前 bundle 版本、安装来源徽标（npm / GitHub / 本地）和「检查更新」按钮。宿主按 `updateCheckIntervalHours`（默认 6 小时）在后台检查，激活后约 15 秒先查一次；远端比当前版本新时，按钮旁出现「有新版本 x.y.z」。

查哪里取决于 profile 里 `@xi4z/dsh-utils` 的安装方式（读 profile 的 `package.json`）：

| 安装方式 | 检查目标 |
|---|---|
| registry spec（`^0.4.0`、`latest` 等） | `<registry>/@xi4z%2Fdsh-utils/latest`（默认 `https://registry.npmjs.org`） |
| GitHub spec（`github:owner/repo`、`owner/repo`、`git+https://…#ref`、`git@github.com:owner/repo`） | `https://raw.githubusercontent.com/<owner>/<repo>/<ref>/package.json`；`ref` 取 `#` 后的分支/tag/sha（默认 `HEAD`），公开仓库免 token |
| `link:` / `file:` / 读不到 profile 清单 | 没有远端可比，标为「本地」，仍对比 npm `latest` 作参考 |

**自动安装**（`updateAutoInstall`，默认开）：查到更新且安装方式可更新时，后台在 profile 目录执行：

- registry 安装 → `pnpm add @xi4z/dsh-utils@<version> --save-exact`；
- GitHub 安装 → `pnpm add <profile 里的 spec>`（分支/标签会重新解析到该 ref 的最新提交）；
- 固定 40 位 commit 的 Git spec、`link:`、`file:` 一律跳过（没有可移动的远端）。

安装失败会回滚 `package.json` 与 `pnpm-lock.yaml` 并显示原因；同一版本只自动装一次。装完必须重启 `dsh web` 才生效——面板显示「已自动更新到 x.y.z（重启 dsh web 生效）」，安装中每 3 秒刷新一次状态。

- 每次只请求一个 URL，8 秒超时；失败不重试、不弹窗，只把错误写进面板并保留上一次读到的版本。
- 结果缓存到 `$DSH_HOME/storages/dsh-utils-agents/update.json`（600）：重启后先显示缓存，首次检查完成再覆盖。
- 「检查更新」按钮立即查询；与后台检查撞车时复用同一个请求。
- `updateCheck: false` 只关掉后台检查（按钮仍然可用）。
- 私有 GitHub 仓库读不到（HTTP 404）时显示「检查失败」，需要手动更新。

### 路由

全部走 Connection owner 认证：

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/dsh-utils/utils-agents/list` | 预设列表、技能、AGENTS.md 元数据、全局文件；带 `sessionId` 时用该会话 cwd |
| `GET` | `/api/dsh-utils/utils-agents/files?presetId=…` | 一个预设或全局目标的 Markdown 文件 |
| `GET / POST` | `/api/dsh-utils/utils-agents/file` | 读文件；POST `{id, content, baseMtimeMs, sessionId?}` 原子写入 |
| `POST` | `/api/dsh-utils/utils-agents/skill` | `{presetId, path, enabled}`，重命名 SKILL.md |
| `GET / POST` | `/api/dsh-utils/utils-agents/repo` | 读/存每个预设的仓库设置 |
| `POST` | `/api/dsh-utils/utils-agents/key` | `{presetId, key}`，保存或清除 Deploy Key |
| `POST` | `/api/dsh-utils/utils-agents/sync` | `{presetId}`，clone 或快进 |
| `GET` | `/api/dsh-utils/utils-agents/shared?presetId=…` | 扫描技能仓库 `.dsh` 下的共享预设及同步状态 |
| `POST` | `/api/dsh-utils/utils-agents/shared-sync` | `{presetId, ids?, prune?}`，把共享预设复制到本机预设目录 |
| `GET / POST` | `/api/dsh-utils/utils-agents/shared-repo` | 读/存共享技能仓库设置 |
| `POST` | `/api/dsh-utils/utils-agents/shared-key` | `{key}`，保存或清除共享仓库 Deploy Key |
| `POST` | `/api/dsh-utils/utils-agents/shared-pull` | 用配置的 Deploy Key（或通用 Deploy Key）clone 或快进共享技能仓库 |
| `GET / POST` | `/api/dsh-utils/utils-agents/deploy-key` | 读/存面板通用的 Deploy Key；只回 `source`，不回显内容 |
| `GET / POST` | `/api/dsh-utils/utils-agents/update` | 读缓存/立即检查远端版本（npm 或 GitHub，按安装方式） |
| `GET` | `/api/dsh-utils/utils-agents/native-presets` | 列出注册表里的预设及内置 / 已是目录预设 / 可导入状态 |
| `POST` | `/api/dsh-utils/utils-agents/native-presets-import` | `{ids?, force?}`，把非内置声明导出为目录预设 |
| `POST` | `/api/dsh-utils/utils-agents/presets-publish` | `{ids?, message?, push?}`，发布到共享仓库并提交/推送 |
| `GET` | `/api/dsh-utils/skill-panel/list` | 模型可见性开关的 Skill 列表（带 `sessionId` 时用该会话） |

### 配置

全 volatile，保存即生效：

| 字段 | 默认 | 含义 |
|---|---|---|
| `maxBytes` | `524288` | 单文件读写上限（字节） |
| `presetDirs` | `[]` | 额外的预设根目录；每个子目录视为一个预设 |
| `presetSourceDirs` | `[]` | 额外的共享预设来源（技能仓库绝对路径）；读取其 `.dsh` 下的预设 |
| `builtinPresets` | `['standard','ptc','minimal','creator']` | 保留为原生的预设 id；其余声明可导入为目录预设 |
| `extraAgentsFiles` | `[]` | 全局视图额外暴露的 AGENTS.md 类绝对路径 |
| `scanNestedAgents` | `false` | 全局视图递归寻找嵌套 AGENTS.md |
| `nestedDepth` | `3` | 全局视图递归深度 |
| `defaultRepoUrl` | `''` | 新预设的默认仓库地址；留空 = 不预置，发布物里不写死某个人的仓库 |
| `defaultBranch` | `main` | 新预设的默认分支 |
| `updateCheck` | `true` | 后台定时检查发布版本 |
| `updateCheckIntervalHours` | `6` | 两次自动检查之间的小时数（1–168） |
| `updateRegistry` | `https://registry.npmjs.org` | 查询发布版本用的 registry，可换镜像 |
| `updateAutoInstall` | `true` | 查到新版本就后台执行 `pnpm add` 自动安装（重启后生效） |

技能发现字段见上面的表；`disabledSkills` 见「模型可见性」。宿主半侧在 `packages/utils-agents/src/`（`index.ts` 路由、`presets.ts` 预设/技能/文件、`git.ts` 预设仓库同步、`global-repo.ts` 共享仓库与定时刷新、`utils-config.ts` 配置读写、`repo-config.ts` 仓库内 `utils.config`、`skill-repo-updater.ts` 定时器、`skill-discovery.ts` 递归发现、`update.ts` 发布版本检查），浏览器半侧在 `@xi4z/dsh-utils-ui` 的 `client.js`。停用 `utils-agents` 行后路由消失，侧边栏面板显示 404 提示。

## 组件二：无人值守审批门控

挂宿主 `'approval/request'` waterfall 链首（`prepend`）。判定无人值守的请求先 `next()` 给下游：窗口内有人答，用人的答案；窗口耗尽，按 fail-closed 默认值落定，turn 立即结束，不长期挂起。**请求一旦落定就撤回仍未回答的提示**，不管是谁落定的：门控把自己的 controller 融进请求的 signal，窗口到期、下游（网页/ACP/自动审批）作答、或外部人类渠道通过 `approvalPolicyInfo.withdraw(request, outcome)` 报回答案时都会 abort，宿主随即取消那条转发的 Remote 请求，网页审批卡片和侧栏「等待审批」标记一起消失，不会堆成一片已经决定过的旧卡片。交互会话不改变。

| 字段 | 默认 | 含义 |
|---|---|---|
| `origins` | `[subagent, scheduled]` | 无人值守来源：`subagent` / `scheduled` / `cron` / `interactive` / `all`；`interactive` = 人类驱动的 turn 也进窗口（会话进行中的审批） |
| `sessions` | `[]` | 按 agent id 的 glob 点名会话，命中即门控该会话所有 turn |
| `windowSeconds` | `60` | 应答窗口（秒）；`0` = 立即拒绝，不询问下游 |
| `defaultOutcome` | `rejected` | 窗口到期落定值：`rejected` 或 `unavailable`。没有 `allowed-once` |
| `defaultPermissionPreset` | `''` | 新会话权限档；`auto` 走实验性自动审批（要对应 bundle） |
| `autoReviewContent` | `true` | 窗口拒绝自动审批的请求时，把复核内容附进模型读到的工具结果 |

判定粒度：`sessions` 命中与 `all` 是会话级。`subagent` 看 `session.header.origin`。`scheduled` / `cron` 看最后一条带溯源 user 消息的 `source.kind`。合成注入（`runtime-context`、`skill-catalog`）跳过；默认人插过话就不门控。`interactive` 是机器来源的补集：最后一条溯源消息是 `user` / `user-question-reply` 且不是 subagent 时也门控——即**会话进行中的审批**同样有截止时间；它不覆盖未知溯源（那仍然只有 `all` 覆盖），可与机器来源组合（`[subagent, scheduled, interactive]` ≈ 除 cron 外全覆盖）。审计由宿主 `approval/asked` + `approval/decided` 写会话日志；本组件不写日志、不落盘。

## 组件三：会话通知与 QQ 卡片

每轮跑完，或 agent 挂起在「等你回答 / 等你授权」，推一条消息到指定出口。出口默认**公网 Gotify 网关**。插件不持 Bot 凭据、不建 WebSocket、不加依赖，只发一个 HTTP POST。任何能上网的设备（笔记本、服务器、云主机）装同一份 bundle、填网关地址和 token 就能发。每条消息带**发送设备名**（默认主机名），多台机器共用一个 QQ 也能分清。

**「等待回答」还能更近一步**：配好本行的 QQ relay 后，单题单选（带选项）的提问会推成一张 QQ 卡片，每个选项一个按钮；点一下按钮就把选中项作为答案回填给 agent，不用再打开网页。多题、多选、自定义答案、计划确认仍走原来的文本通知 + 网页卡片。审批请求同理，见下面的「审批卡片」小节。

### 接线

```
session/event         →  记录这一轮的结束原因 + 最后一条 assistant 文本
tool/call             →  exit_plan_mode = 挂起等人（提示词确认）
user-questions/request →  ask_user_question：单题单选 + 有 relay = 发带选项按钮的 QQ 卡片
                         其它形状 / 无 relay = 仍走 tool/call 的文本通知
approval/asked        →  挂起等授权
agent/status          →  running → idle 的边沿 = 整个任务结束
                       ↓
       标题（设备 · 目录 · 会话名 · 状态）→ 回复超长时调宿主模型压一句
       → POST {gotifyUrl}/message → relay → QQ
       （提问卡片则 POST {relayUrl}（带 choices）→ relay 发卡 → 按钮点击 → 长轮询取回）
```

### 事件来源：只读会话日志

| 通知类型 | 日志信号 | 去抖 |
|---|---|---|
| 会话完成/出错/中止/阻塞 | `turn/end` 的 `reason.kind` | 无 |
| 等待你回答（文本） | `tool/call`，`name` 为 `ask_user_question` / `exit_plan_mode`，且该提问没有发成卡片 | `questionDelayMs`（默认 2500），`tool/result` 到达取消 |
| 等待你回答（按钮卡片） | `user-questions/request`，单题 + 单选 + 有选项 + 有 relay | 同一个 `questionDelayMs`；界面先答则不出卡 |
| 需要授权 | `approval/asked` | `approvalDelayMs`（默认 3000），`approval/decided` 到达取消 |

在去抖窗口内界面答了，或策略自动裁决了，就不打扰。

### 配置

`cordis.patch.yml` 的 `config`，或插件页设置。字段全 volatile：改完即生效，不重启。`gotifyToken` 是**只写密钥**：设置页可以修改，但永不回显，也按字面量使用（不做 `${ENV}` 插值、不读环境变量）。

| 字段 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | — | `true` | 总开关 |
| `transport` | — | `gotify` | `gotify` = 公网网关；`onebot` = 直连 NapCat 的兼容出口 |
| `deviceName` | `DSH_QQ_NOTIFY_DEVICE` | 主机名 | 设备唯一名，多设备区分基础 |
| `deviceLabel` | `DSH_QQ_NOTIFY_DEVICE_LABEL` | 同 `deviceName` | 给人看的名字，用于 `{device}`、标题前缀和 QQ 卡片上的设备名 |
| `deviceInTitle` | — | `false` | `true` 时 Gotify 标题加 `[设备名]` 前缀 |
| `gotifyUrl` | `DSH_QQ_NOTIFY_GOTIFY_URL` | `''` | 网关地址，如 `https://notify.example.com` |
| `gotifyToken` | — | `''` | 该系列的 Gotify application token；**只写密钥**，显式填写，不回显、不插值；设置页只显示是否已存在（留空保存保持不变）；全角标点/前缀大小写/漏点会自动纠正 |
| `gotifyPriority` | — | `3` | 默认优先级，`targets` 未单独指定时用 |
| `gotifyHeaders` | `DSH_QQ_NOTIFY_GOTIFY_HEADERS`（JSON） | `{}` | 追加请求头，用于反代 Basic Auth 等 |
| `targets` | `DSH_QQ_NOTIFY_TARGETS`（JSON） | `[]` | 多目标列表；非空时不用 `gotifyUrl` / `gotifyToken` |
| `notifyOnReasons` | — | `[completed, error, aborted]` | 通知的结束原因：`completed` / `error` / `aborted` / `blocked` |
| `notifyOnApproval` | — | `true` | 等审批决定时通知 |
| `notifyOnQuestion` | — | `true` | 等用户回答时通知 |
| `questionDelayMs` | — | `2500` | 提问通知去抖窗口（文本推送和按钮卡共用） |
| `questionCard` | — | `true` | 单题单选的提问推成带选项按钮的 QQ 卡片；没有 relay 时自动回退文本通知 |
| `questionCardMaxOptions` | — | `6` | 选项数超过它就不发卡（最多 9，正好三行 QQ 键盘） |
| `questionCardReceipt` | — | `''` | 点击后的被动回执文案，支持 `{label}`；留空 = 静默 |
| `relayUrl` | — | `''` | QQ relay 的审批基地址（审批卡片与提问卡片共用），以 `/approval` 结尾，如 `https://notify.xiaz.work/_qq/approval`；支持 `${ENV}` |
| `sharedKey` | — | `''` | relay 侧鉴权，两张卡片共用：relay 没配 `approval.key` 时填它的 `gotify.clientToken`；**只写密钥**，显式填写，不回显、不插值 |
| `approvalCard` | — | `false` | 把待审批请求镜像成 QQ 卡片（允许／拒绝按钮）；关闭时完全不碰 `approval/request` |
| `sendDelayMs` | — | `1200` | 发卡防抖；期间自动裁决或网页抢答就不出卡 |
| `approvalIncludeSubagents` | — | `true` | 子代理会话发起的审批也镜像到 QQ |
| `allowReceipt` / `denyReceipt` | — | `''` | 点击后的被动回执文案；**默认空 = 不发回调**，点完只 ack |
| `translateEnglish` | — | `true` | 英文审批原因（多见于自动审批升级）先经宿主模型翻成中文再出卡 |
| `translateTimeoutMs` | — | `4000` | 翻译预算；超时/失败保留英文原文，不阻塞审批 |
| `translateProvider` / `translateModel` | — | `''` | 翻译用的模型路由；留空 = 宿主的 `agentDefaultModel` 当前选择 |
| `cardPollWaitSeconds` | — | `25` | 两张卡片等按钮点击的长轮询窗口；点击到恢复通常 <1s |
| `cardTimeoutMs` | — | `10000` | 单次 relay HTTP 超时（两张卡片共用） |
| `approvalDelayMs` | — | `3000` | 审批通知去抖窗口 |
| `includeSubagents` | — | `false` | 子会话（subagent）也通知？ |
| `summaryChars` | — | `120` | `{reply}` 纯文本化后的预算，也是触发模型摘要的阈值 |
| `summarize` | — | `true` | 回复超预算时让宿主模型压成一句话；模型不可用 / 超时 / 空答案回退纯截断 |
| `summaryProvider` | — | `''` | 摘要调用的 provider 覆盖；空 = 跟随宿主 `agentDefaultModel` 当前选择 |
| `summaryModel` | — | `''` | 摘要调用的 model 覆盖 |
| `summaryTimeoutMs` | — | `4000` | 单次摘要完成的预算（毫秒） |
| `timeoutMs` | — | `8000` | 单次 HTTP 超时，失败自动重试 1 次 |
| `dryRun` | — | `true` | 默认开：只打日志不发消息（文本通知和两张 QQ 卡片都受影响）；确认配置再关 |
| `traceFile` | — | `''` | 可选 JSONL 诊断轨迹（排障），空则不记 |

`transport: onebot` 时才读 `endpoint`（默认 `http://127.0.0.1:3000`）、`token`、`targetType`（`private` / `group`）、`targetId`，对应 `DSH_QQ_NOTIFY_URL`、`DSH_QQ_NOTIFY_TOKEN`、`DSH_QQ_NOTIFY_TARGET_TYPE`、`DSH_QQ_NOTIFY_TARGET_ID`。

### 密钥：显式配置、只写不回显

`gotifyToken` 声明为 schemastery 的 `role('secret')`：DSH 设置接口在把配置发给浏览器前会剥掉实际值，只留下「是否已设置」；设置页因此不回显 token，只显示「当前已存在密钥 / 当前未设置密钥」，输入框留空保存会保持现有密钥，填入新值才替换。空字符串在 schema 层归一为「未设置」，所以这个状态不会因为默认空值而误报。运行时组件仍从 live config 读到真实值，配置写在 profile 的 `cordis.patch.yml` 或插件页里均可，且按字面量使用。

`gotifyToken`（以及 `targets[].token`）在投递前会做一次**兜底**：去掉首尾空白、零宽字符和包裹引号，全角 ASCII 和中文标点转半角（`。`→`.`），`gtfya` / `gtfyc` 前缀转小写并补上漏掉的分隔点。修完仍有非 ASCII 字符的目标直接跳过并记 warning，不再让 `fetch` 在构造请求头时抛 `Cannot convert argument to a ByteString`。

> token 只能从 Gotify 创建 application 时显示的那一次复制。`gotify.db` 的 `applications.token` 列存的是摘要而不是可用凭据，从数据库/备份里抄出来的值一律 401。

其余字符串字段仍支持 `${NAME}` / `${NAME:-默认值}` 插值：`gotifyUrl`、`endpoint`、`token`、`targetId`、`gotifyHeaders` 的值，`targets[]` 的 `url` / `token`。

变量未设或为空，展开成空串。该目标缺 token 就跳过，记 warning。**不发字面量** `${...}`。插值在每次投递前解析，密钥不进日志。

```yaml
- id: dsh-notify
  config:
    gotifyUrl: '${DSH_GOTIFY_URL}'
    gotifyToken: 'gtfya.该系列的token'   # 只写密钥：必须是字面量
    targets:
      - name: qq-home
        urlEnv: DSH_GOTIFY_URL
        tokenEnv: DSH_GOTIFY_TOKEN
```

`targets[]` 也支持 `urlEnv` / `tokenEnv`：直接写变量名，优先于字面量字段。对象级的环境覆盖仍可用 `DSH_QQ_NOTIFY_GOTIFY_URL`、`DSH_QQ_NOTIFY_TARGETS` 等；`DSH_QQ_NOTIFY_GOTIFY_TOKEN` 已移除——`gotifyToken` 只认显式字面量。`targets[].token` 位于 JSON 数组内，无法标记 secret，需要保密时用 `tokenEnv`；`gotifyHeaders` 里的 `Authorization` 等头同样会以明文出现在配置页，别把长期凭证放在这里。

### 多设备：都能发，也能分清是谁

公网网关对任何来源 IP 开放（按 token/IP 限流）。其他设备不用部署 relay，不用 NapCat，不用开本机端口。

1. **设备身份**：`deviceName` 留空自动取 `os.hostname()`。建议设 `deviceLabel`（办公本、家里的服务器），渲染进 `{device}`。
2. **各自一套 token**：Gotify 里给每台设备建一个 application（一个「系列」）。`gotifyToken` 写在每台设备自己的 profile `cordis.patch.yml`（或插件页）里，别每台共用一把：

   ```yaml
   - id: dsh-notify
     config:
       deviceName: 'laptop-01'
       deviceLabel: '随身本'
       gotifyToken: 'gtfya.该设备的token'
   ```

   系列不同，relay 侧就可以把不同系列路由到不同 QQ 收件人。需要环境变量时改用 `targets[].tokenEnv`。

3. **一套配置分发多台设备**：用 `targets` + `devices` 让每个目标只对命中设备生效。`devices` 空 = 所有设备都发：

   ```yaml
   targets:
     - name: qq-home
       url: 'https://notify.example.com'
       token: 'gtfya.home-series-token'
       priority: 3
       devices: ['办公本']
     - name: qq-laptop
       url: 'https://notify.example.com'
       token: 'gtfya.laptop-series-token'
       priority: 5
       devices: ['laptop-01']
   ```

   配 `targets` 后不读 `gotifyUrl` / `gotifyToken`；`gotifyPriority` 仍作为未单独指定优先级的回退值。每目标可单设 `priority`。一条事件并发发所有命中目标，一个失败不影响其他。

### 固定消息格式

通知正文**不再是配置项**：`dsh-notify` 只用内置固定模板渲染，设置页也不再提供任何模板输入框。

第一行是标题，之后是正文（网关按「首行当标题、其余当正文」拆；`deviceInTitle: true` 时再加 `[设备名]` 前缀）：

```
[DSH] 设备 · 目录 · 会话名 · 状态
```

- `设备` = `deviceLabel`
- `目录` = 会话工作目录的**末级目录名**，在家目录下显示 `~`（完整路径留在会话页，标题里放不下）
- `会话名` = `session/title` 生成的会话标题；还没有标题时退回首 8 位会话 id
- `状态` = 完成 / 出错 / 被中止 / 被阻塞；提问通知是「需要你回答」，授权通知是「需要授权」

空字段整段消失，不会留下多余的 `·`。

**Gotify 网关出口（默认）按 markdown 渲染**（网关转给 QQ 的是 `msg_type=2`），正文只留内容、不再重复标题里的元信息：

```
- **错误**: {error}

> {reply}
```

```
- **问题**: {question}
- **补充**: {detail}
- **选项**: {options}
```

```
- **操作**: `{tool}`
- **原因**: {reason}
```

历史 OneBot 直连出口发的是纯 `text` 段，markdown 不会渲染，所以那边用不带装饰的旧模板（`错误: …` / `回复: …` 一行一个字段）。只有 `transport: gotify` 才走 markdown 模板。

`{reply}` 分两步取值：先转纯文本；长度仍超过 `summaryChars` 且 `summarize: true` 时，交给宿主模型（`ctx.llm`）压成**一句话中文摘要**，路由取 `summaryProvider` / `summaryModel`，留空跟随宿主的 `agentDefaultModel`，单次预算 `summaryTimeoutMs`。模型不可用、超时、空答案一律回退到原来的截断文本——摘要只是增强，永远不会让通知丢掉。

每条通知末尾统一追加一行。Gotify 出口是**文字超链接**，客户端里只显示「跳转至会话」四个字，点一下打开：

```
[跳转至会话](https://dsh.example.com/?session=session-<完整会话 id>)
```

链接**不在这里配置**：`dsh-notify` 在每次投递时读取 `dsh-remote` 提供的 `utilsRemote` 服务（旧版 `dsh-remote` 的 `dshRemote` 作为兼容回退，但该名字属于宿主自带的远端桥，不能由本行占用），用该行配置的 `publicUrl` 拼出 `?session=<id>`。未安装该行、反向代理未启用（`enabled: false`），或 `publicUrl` 为空、非法时，这一行整体省略，不生成死链。

点击后由 `dsh-remote` 在返回的 HTML 里注入一小段选择脚本：打开**完整界面**并选中通知发起的那个会话（`?embed=1&session=<id>` 仍然是之前的嵌入视图，两者的区别见「组件四」）。

固定模板内部仍按下列占位符渲染，但这些字段不再对外暴露：

| 占位符 | 值 |
|---|---|
| `{status}` | 中文结果：完成 / 出错 / 被中止 / 被阻塞 |
| `{kind}` | 原始原因：`completed` / `error` / `aborted` / `blocked` |
| `{device}` | `deviceLabel`，默认主机名 |
| `{host}` | `deviceName`（默认 `os.hostname()`） |
| `{sessionId}` | 会话 id 去 `session-` 前缀，取前 8 位 |
| `{cwd}` | 会话工作目录；markdown 出口包成行内代码（反引号会被去掉，闭合不了代码段） |
| `{tool}` | 工具名；markdown 出口包成行内代码 |
| `{reply}` | 最后一条 assistant 文本，去 Markdown，按 `summaryChars` 截断（或模型摘要）；markdown 出口放进 `>` 引用块 |
| `{error}` | 失败信息（仅 `error` 有值），去 Markdown，截 120 字 |
| `{date}` / `{time}` | 本机日期 / 时间 |

提问通知额外使用 `{question}` / `{detail}` / `{options}`。审批通知额外使用 `{tool}` / `{reason}`。

`{reply}` / `{error}` / 审批 `{reason}` 先转**纯文本**：代码块整段丢；行内代码留文字；标题/列表符号/表格竖线/加粗斜体/链接语法全去；连续空白压一个空格。`session_id` 这类下划线标识符不受影响。所以模型输出里带的 markdown 不会漏进模板、破坏排版。

三条替换规则：

- **值为空的行整行删**：`completed` 时 `错误` 整行消失；markdown 出口下连 `- ` 项目符号一起删，空的 `>` 引用行也删。
- **不认识的占位符原样保留**，方便发现拼写错误。
- **标题里的空字段也整段删**：没有设备名时不会出现 `[DSH] · core · …` 这种双分隔符。

效果（Gotify 出口，QQ 里实际就是这么滚的）：

```
[DSH] 办公本 · dsh-utils · 通知改 markdown · 完成
> 三个服务都已部署，健康检查全绿

[跳转至会话](https://dsh.example.com/?session=session-878e75f4-...)
```

标题被网关加粗、回复是一行引用、末行只剩四个字可点，整串公网地址不会摊在消息里。

### 提问卡片：选项变成按钮

单题单选的 `ask_user_question` 请求会被镜像成一张 QQ markdown 卡片，键盘里**每个选项一个按钮**（每行最多 3 个，最多 9 个选项）。点一下按钮，relay 把点击存下来，`dsh-notify` 的长轮询取回选项下标，作为 `selected: ["<选项标签>"]` 回填给模型。卡片正文保留完整的问题、补充、带编号的选项和「跳转至会话」链接，按钮上只放截断后的短标签。

触发条件（全部满足才发卡，否则仍按旧路径推文本通知）：

- 整次调用只有**一个问题**；
- `multi_select` 不是 `true`；
- 请求没有 `intent`（计划确认 / 审批选择已有自己的界面，不抢）；
- 选项数在 1..`questionCardMaxOptions` 之间；
- 请求带 `wait.callId`，且不是带前台倒计时的 timed wait（避免卡片在窗口关闭后还能点）；
- 能解析出 relay 地址与密钥。

**relay 从哪来**：就是本行的 `relayUrl` + `sharedKey`，审批卡片与提问卡片共用同一套坐标，密钥只填一次。两者都非空才会发卡；留空时提问回退文本通知、审批只走网页。

**竞速与回退**：

- 进入 answerer 后立刻调用下游（网页卡片照常出现），等 `questionDelayMs`。窗口内网页先答 → 不发卡。
- 发卡失败（relay 不通、鉴权失败、平台拒绝）→ 立即改发原来的文本通知。
- 网页先答 / turn 中断 / relay 关单 → 卡片被 settle 为 `ignored`，静默关闭。
- 点击后 `settle` 用 `outcome: "answered"`；配了 `questionCardReceipt` 才会被动回执一条，例如 `✅ 已回答：{label}`。

已知取舍：卡片点击后，网页端那张同一问题的提问卡不会自动消失（它仍等你在浏览器里回答）；再点一次或刷新页面即可清掉，host 侧已经按卡片答案继续了。

### 出口（Gotify 网关）

网关收 `POST {gotifyUrl}/message`，body `{title, message, priority}`，鉴权 `X-Gotify-Key`。正文按「首行当标题、其余当正文」拆，relay 再拼回「标题 + 换行 + 正文」。

`deviceInTitle: true` 时标题变「[设备名] 原标题」。`gotifyHeaders` 自定义头合并进请求，但 `X-Gotify-Key` 始终以当前目标 token 为准，自定义头不能覆盖。

### 审批卡片（并入本行）

把 dsh 的 `approval/request` 桥到 QQ：一个待审批请求，除了网页卡片，还会在 QQ 里出现一张带「允许一次／拒绝」按钮的 markdown 卡片。点按钮即回答审批；不点则按无人值守门控的窗口自动拒绝。

边界很清楚：

| 谁 | 负责 |
|---|---|
| 本组件（DSH 内） | 是否镜像、卡片文案、与网页竞速、把按钮点击落回 waterfall |
| relay（`gotify-qq-relay`） | 发卡、收 `INTERACTION_CREATE`、3 秒内 ack、存点击、点击后发被动回执 |
| 无人值守门控（`approval-policy`） | 唯一期限：`windowSeconds`。本组件通过 `approvalPolicyInfo` 服务读它，不自己设 TTL |

卡片和文本通知现在**同一行、同一套 relay**：`relayUrl` / `sharedKey` 只填一次，审批卡片与提问卡片共用；`dryRun`、`deviceLabel`、`timeoutMs` 也各只有一份。

### 时序

```text
审批挂起
  └─ 本组件 prepend 监听 approval/request
       ├─ 立刻 next()：网页卡片照常弹，门控窗口开始计时
       ├─ 防抖 sendDelayMs：期间自动裁决/网页抢答 → 不出卡
       └─ 出卡（正文含「N 秒内未处理将自动拒绝」）
            ├─ 网页先答 / 门控到期 → POST settle ignored（静默关闭）
            └─ 点击 → relay ack(0) → 长轮询取到 clicked
                 → 调 approvalPolicyInfo.withdraw(request, 结果) 关掉网页那张卡
                 → 回填 allowed-once / rejected → POST settle（默认静默，不发回执）
```

门控到期时，本组件看到的是一次**撤回**（abort 原因 `UnattendedApprovalWindowExpired`）：卡片照旧静默关闭（settle `ignored`，原因 `auto-rejected`），但回给宿主的是门控自己的 fail-closed 结果——不会把这次「拒绝」记成 `cancelled`，模型读到的仍是拒绝。反向同理：网页先答时门控会以 `UnattendedApprovalSettledElsewhere` 撤回，本组件把卡片 settle 成 `answered-elsewhere` 并回填对方的结果。

没有 TTL 字段：卡片上的倒计时来自 `approval-policy.windowSeconds`。把门控窗口调大，卡片上的数字会跟着变；`approval-policy` 未安装时没有倒计时，卡片一直有效到被回答或会话中断。

英文原因的处理：自动审批的 `reason` 常常是英文（`Auto review denied tool ...`）。出卡前会做一次纯文本、无工具的一次性模型调用（`ctx.llm`）翻成中文，保留工具名、命令、路径不译；模型不可用、超时或返回不含中文时**保留英文原文**继续出卡。翻译结果按原文缓存（最多 100 条），不会每次重复调用。

### relay 侧

`config.json` 增加一段（**不用再建单独密钥**）：

```json
{
  "approval": {
    "enabled": true,
    "host": "127.0.0.1",
    "port": 8787,
    "route": "1"
  }
}
```

- 鉴权复用 relay 顶层已有的 `gotify.clientToken`：DSH 的 `sharedKey` 填同一把即可。
  `approval.key` 仍可作为显式覆盖。

- `route` 指向发卡的私聊系列（默认 `1`）；审批卡片只支持单聊。
- relay 会额外连一条 QQ 机器人 WebSocket（只订阅 `INTERACTION`），与现有 Gotify 单向投递并行；同一 shard 只能有一个连接，所以不要再起第二个 relay 实例。
- 端点：`POST /approval`、`GET /approval/{askId}?wait=N`、`POST /approval/{askId}/settle`、`GET /healthz`；鉴权头 `X-Approval-Key` 或 `X-Gotify-Key`（同一把 token）。

openresty 反代一条受保护路径：

```nginx
location ^~ /_qq/approval {
    limit_req zone=qqapproval burst=10 nodelay;
    proxy_pass http://127.0.0.1:8787;
    proxy_read_timeout 35s;   # 长轮询 25s + 余量
    client_max_body_size 8k;
}
```

点击后默认**不回任何消息**：relay 只 ack、关单，按钮停止 loading。若显式配了 `allowReceipt` / `denyReceipt`，才用事件被动回复（`event_id = INTERACTION_CREATE:<id>`，不消耗主动消息额度）发一条回执。自动拒绝/网页抢先的卡片静默关闭，之后再点按钮只会被 ack、不会再生效。

## 组件四：反向代理入口

`dsh-remote` 在本机回环端口起一个反向代理，把「自备隧道」接进来的请求转给 DSH Web：

```
浏览器 → 你的隧道（TLS + 你自己的鉴权） → 127.0.0.1:3079 → 127.0.0.1:<webServer.port>
```

它不提供隧道，也不取代你的鉴权；它只负责让 DSH 认这笔请求。

**对外端口固定，上游端口每次启动重新解析。** Desktop 的 Host 默认由操作系统分配端口（`apps/desktop`：listen on an OS-assigned port，避免和 `dsh web` 的 3080 撞车），只有打 `webserver.config.port` 补丁才会固定。所以代理自己始终监听配置里的 `listenPort`（默认 3079），而 `webServer.port` 在**每个请求**上重新读取：宿主重启换了端口，隧道侧不用改，代理也不会指着一个死端口。

### 为什么不能把隧道直接指向 3080

DSH Web 有三道门，任意一道都会把远端挡在外面：

| 门 | 远端看到的现象 |
|---|---|
| 只监听回环（`--host 0.0.0.0` 被硬拒绝） | 隧道必须转发到 `127.0.0.1` |
| `/api` 的 Host/Origin 栅栏 | 公网 Host 一律 403；只把 Host 改回回环、Origin 仍是公网，也是 403 |
| 每个 RPC 都要 `dsh-auth-*` cookie，签名绑定 authority | 远端没有 cookie；`?token=` 是进程启动时随机生成、只在宿主本地可见 |

代理因此只做三件事：把 `Host`/`Origin`/`Referer` 改写成回环权威；转发 HTTP、SSE 与 WebSocket；首页拿到 401 时 302 一次到**宿主自己签发**的带 token 地址。它不读 `.credentials.yaml`、不伪造 cookie、不改文档。

### profile 判定与 UI 策略

激活时按强度顺序判定：`process.versions.electron`（Electron Node 模式的桌面宿主）→ desktop；`DSH_PROFILE`；argv 里的 `--profile desktop` 或 `…/profiles/desktop/` 路径；宿主是否挂了桌面服务；都没有则 unknown。

| profile | 默认策略 | 行为 |
|---|---|---|
| desktop | `preserve-desktop-ui` | 原版桌面界面原样转发，不注入客户端模块、不改 HTML、不替换 fallback；首次未登录由代理引导到宿主签发的 token 地址（Desktop 不打印启动 URL，只有宿主能签） |
| web | `passthrough` | 你已经有启动行打印的 token 地址，代理只转发，不额外跳转 |
| unknown | 视 `publicUrl` | 配了公网地址就按 desktop 策略自举，否则 passthrough |

`strategy: auto` 走上面的表；`preserve-desktop-ui` / `passthrough` 可以强制。判断结果与原因写在启动日志和状态路由里。

### 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关；和隧道一起打开 |
| `listenHost` | `127.0.0.1` | 代理监听地址；非回环需要 `allowRemoteListen: true` |
| `listenPort` | `3079` | 隧道转发到的本机端口 |
| `publicUrl` | `''` | 公网 HTTPS 根地址，如 `https://dsh.example.com/`；desktop 自举鉴权需要它 |
| `strategy` | `auto` | `auto` / `preserve-desktop-ui` / `passthrough` |
| `autoBootstrap` | `true` | 首页 401 时是否 302 到宿主签发的 token 地址 |
| `autoSignIn` | `true` | 直接访问宿主端口时的自动登录：没有 cookie 就用宿主自己的 launch token 换 cookie；与 `enabled` 无关 |
| `signInMaxPerMinute` | `30` | 直接端口自动登录的跳转预算（进程级，不是按来源），防止浏览器拒收 cookie 时来回跳 |
| `allowRemoteListen` | `false` | 允许非回环监听；只在隧道拨不到回环时才打开 |
| `bootstrapMaxPerMinute` | `6` | 每个来源每分钟的跳转预算，防止 cookie 被拒时来回跳 |
| `logAuthCookie` | `false` | 把宿主刚签发的 `dsh-auth-*` cookie 回显到宿主日志；默认关闭（那是一枚可用的会话凭据） |

全部字段都是 volatile：DSH 的设置文档只把 volatile 字段暴露给配置页，非 volatile 字段在页面上读不到值、保存还会被宿主拒绝，所以这一行没有「只读字段」。`publicUrl`、`strategy`、`autoBootstrap`、`bootstrapMaxPerMinute`、`autoSignIn`、`signInMaxPerMinute`、`logAuthCookie` 保存即生效；`enabled`、`listenHost`、`listenPort`、`allowRemoteListen` 在激活时读取，保存后会写进 profile 的 `cordis.patch.yml`，重启宿主才生效。

### 直接端口自动登录

代理只处理走了隧道的那条路；宿主自己打印的 `127.0.0.1:3080` 是另一扇门，隧道没开、或者浏览器把启动 URL 弄丢了，人就卡在 `401 dsh web authentication required`。`autoSignIn` 补的就是这一扇：

1. 浏览器 `GET /`，没有 `dsh-auth-*` cookie，URL 也没带 token；
2. 插件用宿主自己的 `browserAuth.launchToken` 回 `303 Location: /?token=<launchToken>`；
3. 宿主的 `BrowserAuth` 校验 token、签发 cookie，再 `303` 回干净的 `/`；
4. 地址栏停在 `/`，之后的页面、`/api`、WebSocket 都沿用这张 cookie。

它只包裹 `authorizeIndex()`，不读凭据、不伪造 cookie：token 是否有效、cookie 怎么签、Host/Origin 栅栏都留在宿主原逻辑里。已经带 token 的请求直接交给宿主，token 无效时看到的就是宿主的 `401`，不会来回弹；浏览器不收 cookie 的情况由每分钟跳转预算兜底（默认 30 次），用尽后交回 `401` 并告警一次。

它与代理的 `autoBootstrap` 是两套入口：那个在反代层接 401，这个在宿主索引层接 401，可以各自开关。

### 嵌入视图（`?embed=1`）

同一份宿主页面可以通过查询参数切成“无侧栏”的嵌入视图，供其他面板用 iframe 挂载：

- `?embed=1`：注入一段样式与脚本，把布局压成单列，隐藏侧栏、工作区头，以及新建 / 搜索 / 添加工作区 / 账户等入口；
- `?embed=1&session=<id>`：额外按会话 id 选中该行，确认 `aria-selected="true"` 后才隐藏侧栏；等不到或点不中时保留完整界面，不留下“侧栏没了但会话没打开”的半残态；
- `?session=<id>`：只注入选中脚本，**保留完整界面**。通知里的「跳转至会话」链接就用这个形式，点开后侧栏仍在，并切到通知发起的会话。

已有 DSH 登录态（有 `dsh-auth-*` cookie）时链接一次到位。浏览器还没有 cookie、需要走启动令牌登录时，宿主的 303 会回到 `/` 并丢掉 `session` 参数：登录完成后再点一次通知链接即可；这只影响首次未登录的一步。

注入只发生在带 `?embed=1` 或非空 `?session=` 的 HTML 请求上，桌面自己的窗口直连宿主端口，不受影响；token 与 303 链路没有改动。三个已知限制：无 cookie 首次经 303 进来时可能落到完整界面（先访问一次 `/` 拿到 cookie 再嵌）；选中依赖客户端 DOM（工作区树 `data-row-key="workspace:…"`、会话行 `data-row-key="session:session-<id>"`，要点行内的 `.title`），客户端改版可能失效；公网域名前置 SSO（如 Casdoor）时 iframe 无法登录，嵌入应走回环或内网地址。

### 用 frp 接入（沿用现有 frps）

假设 frps 已经在跑，PC 上的 frpc 已经给别的服务做穿透，只需在同一个 `frpc.toml` 里加一段代理：

```toml
[[proxies]]
name = "dsh-remote"
type = "tcp"
localIP = "127.0.0.1"
localPort = 3079
remotePort = 6040
```

- `remotePort` 必须落在 frps 的 `allowPorts` 里（如 `allowPorts = [{ start = 6040, end = 6040 }]`），否则 frpc 登录成功、代理却报 `port not allowed` 并反复重试；示例里的 6040 只是占位，按你自己的放行区间改；
- 浏览器地址就是 `http://<frps 主机>:6040/`，因此 `publicUrl` 必须一字不差地填这个根地址；
- `tcp` 类型原样保留浏览器的 Host，代理本来就会改写，**不需要**动 DSH 的 `trustedHosts`。

> **这个端口必须只对本机开放。** frps 会把 `remotePort` 监听在 `0.0.0.0`，直连它等于跳过前面那层反代/SSO。前置 Nginx 就在同一台机器上时，用 nftables 收掉外部来源（`tcp dport 6040 ip saddr != 127.0.0.1 drop`，同机参考 `dsh-guard.service` 的做法），或者干脆用下面的 `stcp`，让 frps 一个公网端口都不开。

想让隧道本身不开放任何公网端口，用 `stcp` + 本机 `visitor`（frps 主机上再跑一个 frpc 只做 visitor）：

```toml
# PC 的 frpc.toml
[[proxies]]
name = "dsh-remote"
type = "stcp"
secretKey = "<双方一致的长随机串>"
localIP = "127.0.0.1"
localPort = 3079
```

```toml
# frps 主机上的 frpc（visitor），nginx 仍然 proxy_pass 到 127.0.0.1:6040
[[visitors]]
name = "dsh-remote-visitor"
type = "stcp"
serverName = "dsh-remote"
secretKey = "<同一个串>"
bindAddr = "127.0.0.1"
bindPort = 6040
```

有域名和 TLS 时，让 frps 做 vhost（或在前置 Nginx/Caddy 终止 TLS）：

```toml
[[proxies]]
name = "dsh-remote"
type = "https"
customDomains = ["dsh.example.com"]
```

```nginx
location / {
  proxy_pass http://127.0.0.1:6040;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_read_timeout 3600s;
  client_max_body_size 300m;
}
```

此时 `publicUrl` 填 `https://dsh.example.com/`。三个容易漏的点：WebSocket 必须通（否则界面打开后一直“重连中”）、请求体上限 ≥ 300 MiB（图片上行）、以及前面若还有一层自己的鉴权，确保 302 与 `Set-Cookie` 能穿过它。

### 安全边界

- 代理不持有任何凭据：它只改请求头，`dsh-auth-*` 始终由宿主签发与校验。
- 默认只监听回环；`allowRemoteListen` 是显式例外。
- 它不是鉴权层。DSH 只有 owner 一个主体，进门即拥有本机全部权限（工具、凭据、文件），**隧道侧的口令/设备白名单/短时令牌才是唯一那道门**。
- 状态路由 `/_dsh_utils_remote/status` 只对回环来源开放，返回判定结果、上游地址与计数，不含 token。
- 自举只在请求的 `Host` 等于 `publicUrl` 的 authority 时发生：直连隧道端口（`http://<ip>:6040/`）拿到的是宿主的 `401`，不会拿到 `?token=`。
- 走隧道进来的请求会被代理标上 `x-dsh-forwarded-host`（客户端自带的 `x-dsh-*` 一律剥掉），宿主半侧的 `autoSignIn` 只对与 `publicUrl` 一致的 authority 签发 303。注意 TCP 隧道下这些头仍可被构造，**它只降低误开放的后果，不能替代把端口关掉**。
- `logAuthCookie` 默认关闭；打开时宿主日志会出现 `dsh-remote: auth cookie minted for <ip>: dsh-auth-…=…`。这行里就是**一枚可用的 30 天会话凭据**：它不离开本机，但任何能读日志的人（含发给 agent 的日志、备份、工单附件）都能拿它登录。排障后请关掉。

### 验证

1. patch 里 `enabled: true`、填好 `publicUrl`，重启宿主；
2. `curl -s http://127.0.0.1:3079/_dsh_utils_remote/status`：应看到 `profile`、`strategy`、`upstream`；宿主重启后 `upstream` 会变，而 3079 不变；
3. 临时打开 `logAuthCookie` 后，首次公网访问的宿主日志应出现 `auth cookie minted for …`；验证完记得关掉；
4. 公网地址第一次访问应 302 到 `?token=…`，跟随后 200 且是原版界面；
5. 隧道只对你的鉴权入口开放，不要把 3079 直接暴露。

## 组件五：utils-ui（浏览器半侧）

宿主半侧只有一个空 `apply()`，`client.js` 提供全部界面。`packages/ui/package.json` 声明 `dsh.client` 并导出 `./client`；patch 的 `utils-ui` 行挂裸包名，DSH 的客户端扫描器因此把 `client.js` 挂在这一行。六个宿主行不声明 `dsh.client`。

- 配置页：`plugins.row.config`，key 是 `@xi4z/dsh-utils#<行 id>`；utils-agents 一页含「递归技能发现 / 模型可见性 / 预设与技能仓库」三块，审批门控、通知（出口与设备 / 会话通知 / QQ relay 与卡片 / 审批卡片 / 提问卡片五块）、反向代理入口、上游流失败重试与基础记忆各一页。反向代理页可直接改监听端口、公网地址、界面策略与日志选项：界面策略、公网地址、自动登录与日志选项保存即生效，`enabled`/`listenHost`/`listenPort`/`allowRemoteListen` 保存后要重启宿主。每个配置区的「保存」旁有「恢复默认」：一次点击只对本区 `user` 层出现过的字段发 `unset`，回落到宿主的 base／默认值；本节没有用户覆盖时按钮置灰。技能列表超过 8 个默认折叠，避免把下面的配置区挤下去。
- 右侧栏：`sidebar.right.pane.tab` 的 `utils-agents` 面板，路由全部由 `@xi4z/dsh-utils-utils-agents` 提供。
- 两套 Deploy Key 的保存/清除、技能仓库配置、版本检查与自动安装都在这个面板里。
- 保存失败会指出「哪里出错」并带回宿主的真实原因：状态行先给区名（如「反向代理入口」）和这次保存涉及的字段；宿主消息点名字段时（schema 拒绝通常写成 `Config field "publicUrl" is not volatile`），该字段直接标成「出错位置」，并在字段下方显示红字标记。页面直接调 `settings.mutate`，`settings/conflict`（并显示两端的 revision）、`settings/rejected` 等失败原文照原样带出；走共享表单、宿主只回布尔值时没有原因可显示，页面改为提示检查该组件是否已在宿主里激活。技能开关同样先显示技能名与原因再还原。写失败后条目被重载或 revision 变化时，刷新页面再保存即可。

停用 `utils-ui` 只失去界面与面板，六个宿主行继续工作。

## 组件六：上游流失败重试

模型供应商前面若有网关（例如 opencode2api 这类 OpenAI 兼容桥），上游连接中途断开时它会在流里回一条 `upstream SSE stream failed: …` 错误。宿主把这类终止错误归成 `PI_AI_ERROR`（除非错误尾巴恰好带 transport 字样），而 `@deepseek-ai/dsh-llm-retry` 的默认 normal 策略只重试 `EMPTY_RESPONSE`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`，于是转身就结束整个 turn。本组件在宿主的 `agent/request-error` waterfall 上补一段有界重试，让同一个 step 重发一次。

行为：

- 只处理 `agent/request-error` 上的失败；`signal` 已中止或 failure code 是 `ABORTED` 时原样放行。
- 失败消息（大小写不敏感）命中 `patterns` 里任意一条才重试；默认 `upstream SSE stream`，同时覆盖 `upstream SSE stream ended before a terminal event`。
- 重试预算按 agent + turn + step 计：同一个 step 最多补 `maxRetries` 次，换 turn 或换 step 后重新计数。
- 等待是 1s → 2s → 4s … 的有界指数退避（上限 `maxDelayMs`，默认 15s，带 `jitterRatio` 抖动）；turn 取消或插件卸载会立刻中断等待。
- 官方 `llm-retry` 先跑：provider 策略覆盖的 code 由它处理；它不再重试时才轮到本组件。因此 `TRANSPORT` 这类失败可能是「官方 5 次 + 这里 3 次」。
- 不写 session log；失败的 attempt 本来就有 `assistant/attempt` 记录，重试请求按同一份 durable 历史重建。每次重试都是一次新的计费请求。

配置：

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关；关闭后所有失败原样结束 |
| `patterns` | `["upstream SSE stream"]` | 不区分大小写的失败消息子串；显式清空 = 不匹配任何失败 |
| `maxRetries` | `3` | 同一个 agent + turn + step 的额外重试次数 |
| `initialDelayMs` | `1000` | 第一次退避；之后按 2 倍递增 |
| `maxDelayMs` | `15000` | 单次等待上限 |
| `jitterRatio` | `0.2` | 每次等待在 ±jitterRatio 内随机，避免多会话同时重试 |

## 移出发布链：基础记忆（basic-memory）

> **状态：** 自 2.0.0 起 `dsh-memory` 行不再随 bundle 挂载，`@xi4z/dsh-utils-memory` 也不再随发布列车发布（npm 上停在 1.3.0）；源码与单测仍保留在 `packages/memory/`，继续参与 `pnpm build` / `pnpm test`。下面的配置与部署说明只在手动挂载该行时适用。

典型部署是 Docker 容器 `basic-memory`：宿主 `127.0.0.1:8010` 映射到容器 `8000`，MCP 端点为 `http://127.0.0.1:8010/mcp`（**streamable-http**，无鉴权，因此只绑回环；老式 SSE 端点 DSH 连不上）。知识目录是容器里的 `/app/data`，按项目分目录：`global/` 放跨仓约定与机器环境坑，`repos/<仓库>/` 放单仓库事实。

这个组件把该端点接进宿主，并把服务端 12 个 `bm_*` 工具收窄成 6 个 `memory_*` 工具：

| 工具 | 上游 | 作用 |
|---|---|---|
| `memory_recall` | `bm_search` | 关键词检索（全文 / 语义 / 标题 / 路径），返回标题、permalink、文件路径与命中摘要 |
| `memory_read` | `bm_read` | 读一条笔记，带回 `checksum` |
| `memory_context` | `bm_context` | 沿知识图展开 1–5 跳，带观察与相关笔记 |
| `memory_remember` | `bm_write` / `bm_edit append` | 新建、追加，或按 `identifier` 覆盖 |
| `memory_update` | `bm_edit` | `append` / `prepend` / `find_replace` / 章节替换与插入 |
| `memory_forget` | `bm_delete` | 删除笔记；默认关闭 |

为什么不直接用 `@deepseek-ai/dsh-mcp-client` 挂 basic-memory：那样模型看到的是 12 个 `mcp__basic-memory__bm_*` 原生工具，没有「何时该写」的策略，也没有统一的参数默认值（项目、目录、结果上限、读取预算）。本组件用统一前缀、带策略的描述、以及一段系统提示来完成「让 agent 自己决定何时检索、何时变更」。

### 何时检索、何时写入

组件**只在模型调用工具时**读写记忆，自己不自动保存、不自动注入检索结果。是否注入策略段由 `injectGuidance` 控制，内置策略是：

- **检索**：用户提到「上次 / 以前 / 偏好 / 约定」，准备改仓库、服务或配置，或当前上下文缺少这台机器 / 项目的事实时，先用短关键词调 `memory_recall`（中文用词组，不要用长问句）；不够再 `memory_read` / `memory_context`。没有命中就直说，不要编造记忆。
- **写入**：用户明确要求「记住」时立即写；出现长期有效的决定与理由、用户偏好、环境坑、非显然的修复时写。一条事实一行 `- [category] 内容`，标题稳定（决定 permalink）；先搜再写，优先给已有笔记追加而不是新建近似重复。
- **不写**：密钥 / 凭据、临时任务进度、猜测，以及用户没分享或没确认过的个人隐私；不确定时先问。

`guidance` 留空使用内置正文；填了则替换正文，默认项目与写入目录的说明仍会自动附在末尾。本机语义召回目前为空（embeddings 已建但 `mode=semantic` 返回 No results），默认 `text` 最稳；模型也能在单次调用里覆盖 mode。

### 配置

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关；关闭后 `memory_*` 工具在下一步不可见，策略段也不注入 |
| `url` | `http://127.0.0.1:8010/mcp` | basic-memory 的 streamable-http 端点，结尾必须是 `/mcp` |
| `headers` | `{}` | 附加到每次 MCP 请求的 HTTP 头（反代鉴权等）；与 `url` 一起构成连接身份，任一变化都会在下次调用时重连 |
| `project` | `main` | 工具未显式指定 `project` 时的默认项目 |
| `directory` | （空） | `memory_remember` 新建笔记的默认目录，如 `repos/dsh-utils`；留空 = 项目根 |
| `defaultSearchMode` | `text` | 默认检索模式 |
| `maxResults` | `5` | 单次召回上限（1–20） |
| `toolCallTimeoutMs` | `60000` | 单次 MCP 调用预算 |
| `connectTimeoutMs` | `10000` | 首次连接 / 重连的握手预算；容器没起时在预算内返回可读错误 |
| `injectGuidance` | `true` | 是否注入「何时检索、何时写入」策略段 |
| `guidance` | （空） | 自定义策略正文 |
| `enableRecall` / `enableRead` / `enableContext` / `enableRemember` / `enableUpdate` | `true` | 逐工具开关 |
| `enableForget` | `false` | 破坏性删除工具，默认关闭 |

连接是惰性的：宿主启动不连 basic-memory，第一次记忆调用才握手；传输失败会丢弃这条连接，下一次调用重连；改 `url` / `headers` 也是下一次调用重连。两种情况都不需要重启宿主。字段全部 volatile，设置页保存即生效；工具开关按 step 判定，改完下一步就生效。

### 从其他设备连接

端点就是配置项 `url`（设置页「MCP 端点」，或 `cordis.patch.yml` 里 `dsh-memory.config.url`），改完下一次调用生效，不需要重启宿主。但 basic-memory 的 MCP 端点**没有鉴权**，本机部署只绑 `127.0.0.1:8010`，所以不要把 8010 直接暴露到公网。按场景三选一：

**A. SSH 隧道（推荐，服务端零改动）**

在另一台设备上：

```sh
ssh -N -L 8010:127.0.0.1:8010 <user>@<bm-host>
```

保持 `url` 为默认的 `http://127.0.0.1:8010/mcp`。那台设备上的 DSH 宿主会把 8010 当成自己的 localhost；隧道断了调用会报连接失败，重连隧道后下一次调用自动恢复。

**B. 受信局域网直连**

把 compose 的端口映射改到宿主局域网地址（或 `0.0.0.0`），并在防火墙只放行需要的来源：

```yaml
ports:
  - "192.168.1.10:8010:8000"
```

然后 `url: http://192.168.1.10:8010/mcp`。端点仍无鉴权，**只适合完全受信的网段**；不要在路由器上给 8010 做公网端口转发。

**C. 带鉴权的反向代理（跨公网）**

在 BM 前面放 nginx/Caddy 做 TLS + Basic Auth / Bearer，`url` 指向代理的 `/mcp`，鉴权头写进 `headers`：

```yaml
url: 'https://bm.example.com/mcp'
headers:
  authorization: 'Bearer <token>'
```

（设置页的「附加请求头」就是同一个 JSON。）streamable-http 会保持长连接，反代要关缓冲并放宽读超时，例如 nginx：

```nginx
location /mcp {
  proxy_pass http://127.0.0.1:8010;
  proxy_http_version 1.1;
  proxy_set_header Connection '';
  proxy_buffering off;
  proxy_read_timeout 1h;
}
```

`headers` 随每次 MCP 请求发送，值只在本页明文显示，不会写进日志。多台设备共享的是同一份 Markdown 知识库：写之前先 `memory_recall`，优先给已有笔记追加，避免重复笔记。

### 验证

```sh
# 1. 容器与端点：握手应返回 Basic Memory 的 serverInfo
docker ps --filter name=basic-memory
curl -s -X POST http://127.0.0.1:8010/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

# 2. 离线单测（不需要服务器）
pnpm --filter @xi4z/dsh-utils-memory test

# 3. 真机冒烟：写一条 scratch 笔记 → 读 → 追加 → 搜 → 删，结束后自清理
DSH_UTILS_MEMORY_SMOKE=1 pnpm --filter @xi4z/dsh-utils-memory test
```

冒烟测试默认跳过，只有 `DSH_UTILS_MEMORY_SMOKE=1` 时才连 `DSH_UTILS_MEMORY_URL`（默认 `http://127.0.0.1:8010/mcp`）；要连带鉴权的反代，再把 `DSH_UTILS_MEMORY_HEADERS` 设成 JSON（如 `{"authorization":"Bearer <token>"}`）。装进宿主后，在插件页 `@xi4z/dsh-utils#dsh-memory` 行能看到本页配置；模型侧应出现 `memory_recall` 等工具与「Memory (basic-memory)」提示段。

### 恢复发布链

1. 把 `dsh-memory` 行加回 `cordis.patch.yml`（放在 `dsh-retry` 行后）；
2. 把 `@xi4z/dsh-utils-memory` 加回根 `package.json` 的 dependencies、`scripts/release.mjs` 的 `COMPONENTS` 与 `test/layout.test.mjs` 的 `COMPONENTS`；
3. 确认 `packages/memory/package.json` 的版本与 bundle 一致，跑 `pnpm install --lockfile-only`、`pnpm check && pnpm test`，升版本并重新发布。

## 暂时移除：跨机会话（unified-panel）

`unified-panel`（SSH/本地聚合各机会话、把远端会话注入工作区树、用 `?embed=1&session=` 在中间区域打开远端画面）从 1.0.0 起**暂时不挂载、不发布**：它依赖的 `data-row-key` / 客户端快照形状还在变，先移出发布链避免拖住 bundle 升级。

源码与文档仍保留在 `packages/unified-panel/`（含 `peers.example.json`，不含 `peers.json`）。恢复时：

1. 在 `cordis.patch.yml` 的 `dsh-retry` 行后加回 `unified-panel` 行；
2. 把 `unified-panel` 加回根 `package.json` 的 dependencies、`scripts/release.mjs` 的 `COMPONENTS` 与 `test/layout.test.mjs` 的 `COMPONENTS`；
3. 跑 `pnpm install --lockfile-only`、`pnpm check && pnpm test`，升版本并重新发布。

## 包结构

```
@xi4z/dsh-utils/            只做拼装的 bundle：patch + locale + icon，无组件代码
├── package.json              dsh.bundle.patch；dependencies = 六个同版本组件
├── pnpm-workspace.yaml       把 packages/* 串成一个 workspace，本地链接同版本组件
├── cordis.patch.yml          六行：按裸包名挂六个组件
├── locale/{en,zh}.json       bundle 展示名
├── icon.svg
├── src/index.ts              空入口
├── scripts/release.mjs       按依赖顺序发七个包，已发布版本跳过
├── test/layout.test.mjs      布局守卫
└── packages/                 六个进发布链 + 两个留在仓库
    ├── approval-policy/      @xi4z/dsh-utils-approval-policy   行 dsh-approval-policy
    ├── memory/               @xi4z/dsh-utils-memory            已移出发布链（不发布）
    ├── notify/               @xi4z/dsh-utils-notify          行 dsh-notify（含审批/提问卡片）
    ├── remote/               @xi4z/dsh-utils-remote            行 dsh-remote
    ├── retry/                @xi4z/dsh-utils-retry          行 dsh-retry
    ├── unified-panel/        @xi4z/dsh-utils-unified-panel    暂时移出发布链
    ├── utils-agents/         @xi4z/dsh-utils-utils-agents   行 utils-agents
    └── ui/                   @xi4z/dsh-utils-ui             行 utils-ui + client.js
```

`packages/<名>/` 各自是标准插件包（`src/index.ts` + `locale/` + `package.json`），发布链里的六个与根包同版本发布。`packages/memory/` 与 `packages/unified-panel/` 仍留在仓库里（继续构建、跑测试），但不挂载、不计入发布链，npm 上停在最后一次发布的版本（仓库里的版本号仍跟 bundle 一致）。

## 开发

```sh
pnpm install
pnpm build     # 根包空入口 + packages/* 全部组件（含两个未进发布链的）
pnpm test      # 构建 + client.js 语法检查 + 布局守卫 + 各包的 node --test
```

## 兼容性

DeepSeek Harness `>=0.2.2-rc.1 <0.4.0-0`，Node.js 22.19 及以上。宿主组件运行时依赖 `@deepseek-ai/schemastery`；`@xi4z/dsh-utils-ui` 的 `client.js` 只依赖宿主提供的 React 运行时。utils-agents 面板需要宿主带右侧栏（web 组合默认带）。基础记忆组件自 2.0.0 起移出发布链、不再随 bundle 安装；需要时手动挂载 `@xi4z/dsh-utils-memory@1.3.0`（它自带 `@modelcontextprotocol/client` 依赖，容器没起不影响宿主启动）。

## License

[MIT](LICENSE)
