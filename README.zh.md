# dsh-acp-full

DeepSeek Harness (dsh) 的完整 [Agent Client Protocol](https://agentclientprotocol.com) 服务器插件。单条 stdio 连接上同时提供 **ACP v1** 与 **实验性 ACP v2 draft**，由 SDK 协议路由器按连接协商版本。

本包是 dsh 的独立树外插件（参照 `dsh-TUI` 模式）：以普通 cordis 插件形式挂载在 dsh profile 之上，复用 dsh 的 agent / session / attachment 服务，不修改 dsh 核心。

## 安装

```sh
bun add github:echodevlab/dsh-acp-full#package
```

挂载到 dsh profile bundle（`dsh-base` + 本补丁）：

```yaml
# cordis.yml overlay
plugins:
  dsh-base: {}
  dsh-acp-full:
    use: dsh-acp-full
    config:
      # provider/model/maxTokens 均可省略，省略时由 profile 自行决定。
      provider: deepseek-official
      model: deepseek-chat
```

包内置 `cordis.patch.yml`（由 `dsh.bundle.patch` 引用）用于 bundle-patch 组合；按你的 provider 路由修改。

## 通过 dsh profile 使用

dsh 通过存放在 `~/.dsh/profiles/<名称>/` 的 **profile** 加载 ACP 服务器 bundle。每个 profile 是一个独立目录，包含 `package.json`、`cordis.yml`、`cordis.patch.yml`。按以下两种方式之一创建 profile，取决于你要用已发布包还是本地检出。

### A — 远程发布版（package 分支）

创建名为 `acp` 的 profile，从 `package` 分支安装 `@echodevlab/dsh-acp-full`（CI 预构建产物）。

```sh
mkdir -p ~/.dsh/profiles/acp
cd ~/.dsh/profiles/acp
```

`package.json`：

```json
{
  "name": "dsh-profile-acp",
  "private": true,
  "dependencies": {
    "@echodevlab/dsh-acp-full": "github:echodevlab/dsh-acp-full#package"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@echodevlab/dsh-acp-full"
      ]
    }
  }
}
```

`cordis.yml` 和 `cordis.patch.yml`（均为空数组）：

```yaml
[]
```

`pnpm-workspace.yaml`：

```yaml
packages:
  - .
nodeLinker: hoisted
autoInstallPeers: false
```

安装并运行：

```sh
pnpm install
dsh --profile acp
```

还要安装 preset 声明引用、而 `dsh-base` 自己并不依赖的包（均 `0.2.2-rc.5`）：
`@deepseek-ai/dsh-agent-preset`、`@deepseek-ai/dsh-agent-preset-registry`、
`@deepseek-ai/dsh-persona`、`@deepseek-ai/dsh-time-context`、`@deepseek-ai/dsh-tool-ask-user`、
`@deepseek-ai/dsh-terminal`、`@deepseek-ai/dsh-terminal-bash`、`@deepseek-ai/dsh-fs-local`、
`@deepseek-ai/dsh-tool-bash-persistent`、`@deepseek-ai/dsh-tool-pwsh-persistent`、
`@deepseek-ai/dsh-tool-str-replace-editor`、`@deepseek-ai/dsh-tool-present`。某个 preset 里有装不起来的行时，启动阶段就会按名字
报出该 preset 的挂载审计失败，而不是等到第一次 prompt 才失败。

### B — 本地开发版（link 检出）

创建名为 `acpdev` 的 profile，链接本地源码目录，编辑代码即时生效。

```sh
mkdir -p ~/.dsh/profiles/acpdev
cd ~/.dsh/profiles/acpdev
```

`package.json`（注意 `link:` 依赖与无 scope 的 bundle 名）：

```json
{
  "name": "dsh-profile-acpdev",
  "private": true,
  "dependencies": {
    "dsh-acp-full": "link:/你的路径/dsh-acp-full"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "dsh-acp-full"
      ]
    }
  }
}
```

`cordis.yml`、`cordis.patch.yml`、`pnpm-workspace.yaml` 与发布版相同（同样需要上面列出的 preset 依赖包）。

安装并运行：

```sh
pnpm install
dsh --profile acpdev
```

### 两种 profile 的选择

| | `--profile acp` | `--profile acpdev` |
| --- | --- | --- |
| 来源 | package 分支（`@echodevlab/dsh-acp-full`） | 本地检出（`link:...`） |
| 更新 | 需打新 tag 发布 | 即时——复用工作区源码 |
| 适用场景 | 生产、可复现运行 | 开发、调试、测试 |

## 协议面

连接路由器读取客户端的 `initialize` 请求后，把该连接分派给 v1 或 v2 处理器。两个处理器共享同一个连接核心，核心建立在 dsh 的 durable session 事件流之上。

| 能力 | ACP v1 | ACP v2 draft |
| --- | --- | --- |
| initialize / capabilities | 支持 | 支持 |
| session/new、session/prompt、session/cancel | 支持 | 支持 |
| session/list、session/fork、session/resume、session/close | 支持 | 支持 |
| session/load | 支持（恢复会话并重放历史） | —（v2 draft 无此方法） |
| session/set_mode | 支持（agent preset id） | —（v2 draft 无此方法） |
| session/delete | 不支持（dsh 日志仅追加） | 不支持 |
| session/set_config_option | 不支持 | 支持（mode/model/effort/sandbox/permission） |
| providers/list | 支持（dsh LLM 路由） | 支持 |
| providers/set、providers/disable | 不支持（部署持有） | 不支持 |
| auth / logout | 不支持 | 不支持 |
| NES | 不支持 | 不支持 |
| document 通知 | 忽略 | 忽略 |
| 客户端侧 MCP 连接 | 不支持 | 不支持 |

### Prompt 内容

- `text` → dsh 文本块。
- `resource_link` → 渲染为文本引用。
- 内嵌 `resource` → 文本负载内联；图片 blob 经 dsh 附件服务持久化。
- `image`（png/jpeg/webp/gif）→ durable 图片附件。
- `audio` 与未知/证据块 → 明确协议错误（绝不静默丢弃）。

### 实时更新（以 `session/update` 通知流式发送）

| dsh durable 事件 | v1 更新 | v2 更新 |
| --- | --- | --- |
| `user/message` | `user_message_chunk`（当前 prompt 的被抑制） | `user_message_chunk`（当前 prompt 的被抑制） |
| `agent/assistant-stream` chunk（实时） | `agent_message_chunk` / `agent_thought_chunk`（按产生顺序） | 同上 |
| `assistant/message`（仅回放） | `agent_message_chunk` / `agent_thought_chunk` | 同上 |
| `assistant/attempt` | —（无展示面） | — |
| `tool/call` | `tool_call`（title/kind/content/locations 来自工具的 presenter） | `tool_call_update`（同上字段） |
| `tool/result` | `tool_call_update`（含 `rawOutput`、`content`、`locations`） | 先按内容项逐个发 `tool_call_content_chunk`，再发带同样 `content` 与 `rawOutput`/`locations` 的 `tool_call_update` |
| `todo/write` | `plan` / `plan_removed` | `plan_update` / `plan_removed` |
| `plan/mode` | `current_mode_update` | —（v2 draft 无 mode 更新） |
| `session/title` | `session_info_update` | `session_info_update` |
| `request/header` | `available_commands_update` | `available_commands_update` |
| `agent/status`、`turn/end` | — | `state_update`（含 idle `stopReason`） |

assistant 流式 chunk 使用合成消息 id `assistant-<turn>-<step>`（dsh 流式 chunk 不携带消息身份）。

文本与推理在模型生成过程中就流式发出：dsh 0.2 按 chunk 帧发布 `agent/assistant-stream`
（`start`/`chunk`/`end`），服务器把文本增量、推理增量与图片块即时转发。durable 的
`assistant/message` 事件把同样的 chunk 压成一条 `stream` 记录，只在回放历史
（`session/load`、带 `replayFrom` 的 `session/resume`）时展开——在实时连接上展开会把客户端已收到的
内容再发一遍。

当前正在驱动的 prompt 的 `user/message` 事件被抑制：客户端发送 `session/prompt` 时已自行显示用户输入，再回显会导致重复。历史 `user/message` 事件（`session/load` 回放时）仍正常流式发送。

v1 `session/prompt` 响应携带 `stopReason` 与当轮 `usage`（`totalTokens`/`inputTokens`/`outputTokens`）；v2 通过 idle `state_update` 传达停止原因（v2 `PromptResponse` 协议上为空对象）。

### 工具调用的展示

dsh 工具自己声明调用的渲染方式（`ToolDefinition.presentCall` / `presentResult`，见
`@deepseek-ai/dsh-tools`），本服务器把这些视图投影到 ACP 的标准字段上，而不是自造词汇：

| 工具视图 | ACP `tool_call` / `tool_call_update` |
| --- | --- |
| `card: 'generic'` | `title`、`kind`，以及视图给出的 `content` 与 `locations` |
| `card: 'terminal'` | `kind: 'execute'`，命令作 `title`，一行 `description` 作 content；结果的 `output` 成为更新的 content |
| `card: 'diff'` | `kind: 'edit'`，每个文件一个 `diff` 内容项（路径按会话 `cwd` 解析为绝对路径，ACP 要求如此） |
| `card: 'read'` | 读取窗口的文本作 content，并给出一条带 `path` + `offset` 的 `locations` |
| `card: 'search'` | `shape: 'matches'` 时每个文件按首个命中给一条 location；`shape: 'paths'` 时给出无行号的 location |

工具没声明 presenter 时，`kind` 回退到名字启发式，locations 与 diffs 回退到调用参数和结果
`meta`，因此没有组合任何 presenter 的部署也能正常渲染。结果同时带 `rawOutput`（裁剪后的模型可见
文本），供偏好纯文本的客户端使用。

location 路径一律是绝对路径：相对路径会经会话 `cwd` 解析，取不到绝对 `cwd` 时直接丢弃，而不是发出
ACP schema 禁止的形式。

`session/request_permission` 复用待审批调用的 `title` 与 `kind`，理由以 `description`（v2）或
工具调用上的 text content 项（v1）携带；本地化后的 `displayReason` 优先于原始 `reason`，按进程语言
（`LC_ALL` / `LANG`，再次 `Intl`）匹配，回退 `en`。

### mode 即 agent preset

`mode` 面就是 dsh 的 **agent preset** 注册表，不是 ACP 的 plan mode。本包以独立 patch 层随 bundle
发布三个 preset 声明（`presets/standard.patch.yml`、`ptc.patch.yml`、`minimal.patch.yml`）：

| Preset | 组合 |
| --- | --- |
| `standard` | 完整编码 agent：文件系统、shell、搜索、skills、plan、goal、子代理、workflow |
| `ptc` | 同样的组合，但换成 Code Mode 执行器：工具经生成的 SDK 暴露，模型用 `run_code` 一次执行多步 |
| `minimal` | 只有持久 shell 与 `str_replace_editor` |

因为每个 preset 是该 profile **完整的** agent 组合，`cordis.patch.yml` 会把那些被 preset 重新声明的
宿主平面行（工具、prompt 段落、委派后端）关掉。留在宿主上它们会作用到每个会话**并叠加** preset 自己
的行，于是 `minimal` 会话仍会看到 `read`/`glob`/`todo_write`，还会有两个互相竞争的 `persona` 段落。
注册表本身仍留在宿主平面。

preset 在 agent 创建时就组合（unpublished `setup` 回调），因此：

- `meta.agentPreset` 会随会话头快照下来，`session/load`、`session/resume`、`session/fork` 都按日志
  记录的 preset 重新组合——历史里的工具调用只产生它的那个组合下才可解释。
- 切换 mode 走 `AgentPresetRegistry.select`，它会拒绝已经产出过内容的会话：半途换工具集会给历史留下
  新组合无法解释的调用。
- 没有 preset registry 的部署（裸 `dsh-base` profile）不组合任何东西，每个会话沿用宿主组合，
  `listPresets` 此时报告空花名册。

#### 组合失败的 preset 是静默消失的

注册表把组合不起来的 preset 标记为 `broken`，`listPresets` 按设计把他们从 mode 花名册里滤掉，
所以客户端只会看到一个「少了几档」的下拉框——**没有错误、没有日志**。`standard` / `ptc` 曾经一起
消失、只剩 `minimal`，原因就是两者都重复声明了宿主已经挂过的 `@deepseek-ai/dsh-working-directory`：

```
tool-working-directory (@deepseek-ai/dsh-working-directory):
  service "workingDirectory" has been registered at <WorkingDirectoryService>
```

`dsh-working-directory` 是**服务**而不是工具，由 `dsh-base` 在根组合里挂一次，工具插件
（`dsh-tool-bash`、`dsh-tool-fs`、…）通过 `inject: ['workingDirectory']` 消费它。preset 再挂一遍
等于第二次注册同一个服务，整个 preset 因此被判 broken。**服务型插件不要放进 preset**，preset 只该
声明 agent 平面独有的行。

排查这类问题最快的办法是绕开过滤，直接问注册表每个 preset 的 `broken` 原因（上面那段文本就是
`presets.list()` 原样输出）。`tests/presets.test.ts` 对 packaged patch 做了静态审计，重复挂载
服务型插件会在单测里直接失败，不必等到启动后才发现少了几档。

### 权限

dsh 的审批问题被桥接为 `session/request_permission`（`allow-once` / `reject-once`）。取消问题、或没有活跃连接时，回落到 dsh 审批瀑布的其余环节。

### 权限预设（打包选择器）

dsh 0.2 把文件沙箱与审批策略打包成命名**权限预设**（`@deepseek-ai/dsh-permission-presets`），
即桌面端的「权限」下拉框。组合了 `ctx.permissionPresets` 时本服务直接公布它（`configId:
"permission"`）。切换会写 `permission/preset` 事件，再经各自的 setter 写变动过的旋钮
（`sandbox/mode`、`approval/policy`），因此两个旋钮都能靠事件日志在 `session/load` 与
`session/resume` 时恢复。

预设与独立的 `sandbox` 选项写的是**同一份旋钮状态，且两者同时公布**：

- **有预设时 `sandbox` 仍在。** 不同客户端各有自己的一面：T3 Code 的档位选择器写 `sandbox`，
  权限下拉框写 `permission`。只公布其一会让另一侧的写入落到未公布的 `configId` 上，被客户端
  静默跳过——T3 Code 的 *Full access* 就永远不生效。两侧的当前值每次都从会话日志重读，所以
  显示始终同步。
- **`currentValue` 可能是 `custom`。** 旋钮组合不匹配任何已声明预设时（例如显式改过
  `sandbox` 之后），生效值是保留值 `custom`：可展示，但不可作为切换目标。
- **sandbox 写失败会报错。** `setSandboxMode` 的异常会作为请求错误返回给客户端，而不是记日志
  后吞掉——静默丢弃的写入会让面板显示会话并未真正运行的档位。

### Sandbox 模式

文件沙箱模式（`read-only` / `workspace-write` / `danger-full-access`）作为会话 config option 暴露（`configId: "sandbox"`），无论是否组合权限预设。切换时通过 dsh 的 `sandbox-policy` 服务向会话日志追加 `sandbox/mode` 事件，覆写在 `session/load` 与 `session/resume` 时从事件日志解析恢复。未组合 `sandbox-policy` 服务时该选项整体省略。初始覆写可通过 `sandbox` 配置字段设置。

## 数据流

```
ACP 客户端 ──stdio──> 协议路由器 ──> v1 | v2 处理器 ──> ConnectionCore ──> dsh 服务
                        (initialize)       (会话操作)     │
                                                         ├─ AgentRegistry（创建/恢复/fork）
                                                         ├─ SessionStore / session-query（列表/读取）
                                                         ├─ AttachmentStore（图片内容）
                                                         └─ approval/request 瀑布（权限）
dsh durable 事件 (session/event) ──> 映射 ──> 中立更新 ──> 版本转换 ──> 客户端
```

durable 会话事件是唯一权威数据源：实时更新与 `session/resume` 回放都从已提交日志推导。

## 配置

```ts
export interface AcpFullConfig {
  /** 强制使用的 LLM provider 路由 id（可选）。 */
  provider?: string
  /** 强制使用的模型 id（可选）。 */
  model?: string
  /** 每个会话模型请求的最大输出 token（可选）。 */
  maxTokens?: number
  /** 新会话的初始 sandbox 模式覆写（可选；缺省时由 dsh sandbox-policy 部署默认决定）。 */
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'
}
```

## 开发

```sh
bun install
bun run typecheck   # tsc --noEmit
bun run lint        # oxlint
bun test            # 单测 + 进程内 ACP v1/v2 协议测试
bun run build       # lib/（bun 打包）+ lib/types（tsc 声明）
```

## 排查

**客户端卡在启动、mode 列表为空或偏少。** 两种静默失败的症状相同，都不会在连接上报错：

- **条目没有激活。** 启动器会打 `dsh: warning: 1 entry did not activate`，随后是条目 id 与错误。
  如果那个条目是 `acp-full`，就根本没有 ACP 服务在监听，探针永远收不到 `initialize` 响应。
  profile 用 `link:` 指向本地检出时，最常见的成因是 `lib/` 是旧构建——插件加载的是
  `lib/index.js`，不是 `src/`。改完源码要重跑 `bun run build`，并确认 `package.json` 的 `main`。
- **preset 被判 broken。** `listPresets()` 会把挂载审计失败的 preset 从花名册里滤掉，所以少了
  `standard`/`ptc` 的列表，看起来和「部署根本没声明它们」一模一样。在进程内 boot profile，读
  注册表 `listed[].broken` 才能看到真实原因。

**`dsh: startup failed: … required plugin did not activate`。** 是组合（不是本包）不完整。看启动器
打印的诊断日志路径：标成 *waiting for services* 的行意味着 bundle 栈里缺了某个 provider 插件。
特别是 profile 必须在**本包之前**组合 `@deepseek-ai/dsh-base`；只组合了 `@deepseek-ai/dsh-acp-app`
的 profile 会卡在 `agents`、`llm`、`sessions`、`sessionPersistence` 上。

**`Failed plugins: acp-full … does not provide an export named …`。** 全局 `dsh` 安装里混了版本——
dsh 0.2.2-rc.5 的 `@deepseek-ai/dsh-*` 是锁步发布的，磁盘上留一个旧兄弟包（例如
`dsh-sandbox@0.1.5-rc.2` 与 `dsh-sandbox-policy@0.2.2-rc.5` 并存）就会让**每个**插件的导入图断掉。

## Known Limitations and Deferred Work（已知限制与后续工作）

- **会话删除不受支持。** dsh 持久化日志仅追加；`session/delete` 被拒绝且不在 capabilities 中声明。
- **v2 没有 mode 通知面。** `plan/mode` 变化以 `current_mode_update` 到达 v1 客户端；v2 客户端只能通过 `plan_update` 观察计划状态。（`session/set_mode` 承载的是 agent preset id，属另一个面：切 preset 会重新组合 agent，且会话已产出后会被拒绝。）
- **不发 `usage_update` 通知。** dsh 只报告每步 token 账目、无上下文窗口大小；usage 改由 v1 prompt 响应携带。
- **v2 `terminal_update` 没有 dsh 数据源。** dsh 终端输出经由工具结果到达；终端 presenter 的 `output` 与退出状态改为随 `tool_call_update` 携带。
- **工具 location 只接受绝对路径。** ACP 将其类型定为 `AbsolutePath`；工具给出相对路径且拿不到绝对会话 `cwd` 时不发 location，而不是发 schema 禁止的路径。
- **`providers/list` 的 `supported` 为空。** dsh provider 路由不暴露 ACP wire 协议名；provider 均报告为 required。
- **客户端侧 MCP、NES、document 面不受 dsh 支持**，按上表拒绝或忽略。v2 的 `session/set_config_option` 支持 mode/model/effort/sandbox/permission。
- `resource_link` 内容渲染为文本而非结构化链接（dsh 没有资源链接块）。
