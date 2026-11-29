# dsh-acp-full

Full-featured [Agent Client Protocol](https://agentclientprotocol.com) server plugin for DeepSeek Harness (dsh). Serves **ACP v1** and the **experimental ACP v2 draft** over one stdio connection, negotiated per connection by the SDK protocol router.

This package is an out-of-tree companion to dsh (modeled after `dsh-TUI`): it mounts as an ordinary cordis plugin on top of a dsh profile and reuses dsh's agent, session, and attachment services without modifying dsh core.

Targets **dsh 0.2.2-rc.5**: it uses the preset registry (`@deepseek-ai/dsh-agent-preset-registry`) that replaced `@deepseek-ai/dsh-agent-presets` in dsh 0.2, the `assistant/message` stream record that replaced `assistant/chunk` events, and the 0.2 `Session.snapshotEvents()` read path. All `@deepseek-ai/dsh-*` dependencies are pinned to the exact runtime version.

## Install

```sh
bun add github:echodevlab/dsh-acp-full#package
```

Then mount it in a dsh profile bundle (`dsh-base` + this patch):

```yaml
# cordis.yml overlay
plugins:
  dsh-base: {}
  dsh-acp-full:
    use: dsh-acp-full
    config:
      # provider/model/maxTokens are optional; omit to let the profile decide.
      provider: deepseek-official
      model: deepseek-chat
```

The package ships `cordis.patch.yml` (referenced by `dsh.bundle.patch`) for bundle-patch composition; edit it to match your provider routes.

## Usage with dsh profiles

dsh loads ACP server bundles through **profiles** stored in `~/.dsh/profiles/<name>/`. Each profile is a self-contained directory with `package.json`, `cordis.yml`, and `cordis.patch.yml`. Create one of the following two profiles depending on whether you want the published package or a local checkout.

### A — Released version (package branch)

Creates a profile named `acp` that installs `@echodevlab/dsh-acp-full` from the `package` branch
(pre-built artifacts committed by CI).

```sh
mkdir -p ~/.dsh/profiles/acp
cd ~/.dsh/profiles/acp
```

`package.json`:

```json
{
  "name": "dsh-profile-acp",
  "private": true,
  "dependencies": {
    "@deepseek-ai/dsh-base": "0.2.2-rc.5",
    "@deepseek-ai/dsh-error": "0.2.2-rc.5",
    "@deepseek-ai/dsh-subprocess": "0.2.2-rc.5",
    "@deepseek-ai/dsh-timeout": "0.2.2-rc.5",
    "@deepseek-ai/dsh-win32-process": "0.2.2-rc.5",
    "@deepseek-ai/dsh-permission-presets": "0.2.2-rc.5",
    "@deepseek-ai/dsh-experimental-auto-review": "0.2.2-rc.5",
    "@echodevlab/dsh-acp-full": "github:echodevlab/dsh-acp-full#package"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@echodevlab/dsh-acp-full",
        "@deepseek-ai/dsh-experimental-auto-review"
      ]
    }
  }
}
```

Install the packages the preset declarations name that `dsh-base` does not already depend on —
`@deepseek-ai/dsh-agent-preset`, `@deepseek-ai/dsh-agent-preset-registry`,
`@deepseek-ai/dsh-persona`, `@deepseek-ai/dsh-time-context`, `@deepseek-ai/dsh-tool-ask-user`,
`@deepseek-ai/dsh-terminal`, `@deepseek-ai/dsh-terminal-bash`, `@deepseek-ai/dsh-fs-local`,
`@deepseek-ai/dsh-tool-bash-persistent`, `@deepseek-ai/dsh-tool-pwsh-persistent`,
`@deepseek-ai/dsh-tool-str-replace-editor`, and `@deepseek-ai/dsh-tool-present` — all at
`0.2.2-rc.5`. A preset whose rows cannot resolve
fails its mount audit by name at startup rather than at the first prompt, so the roster tells you
immediately which one is incomplete.

`cordis.yml`:

```yaml
[]
```

`cordis.patch.yml` mounts the permission-preset table. `dsh-permission-presets` ships no bundle
patch of its own, so it must be a plugin row here rather than a bundle entry; without it the server
falls back to the standalone `sandbox` config option and no `auto` preset exists:

```yaml
- id: permission-presets
  name: "@deepseek-ai/dsh-permission-presets"
  config:
    presets:
      workspace-write:
        sandbox: workspace-write
        approval: ask
      danger-full-access:
        sandbox: danger-full-access
        approval: never
    defaultPreset: workspace-write
```

`pnpm-workspace.yaml` — the `allowBuilds` entries are **required**:

```yaml
packages:
  - .

nodeLinker: hoisted
# dsh plugins declare their @deepseek-ai/* peers, and pnpm does not install peers by
# default. Several of those peers are load-bearing at runtime, so this file lists them
# in `dependencies` above; leaving them out breaks subprocess spawning.
autoInstallPeers: false
# node-pty and koffi ship native code, and dsh-subprocess-local builds its Windows job
# runner in a postinstall. A profile that skips these builds starts fine but fails every
# shell tool call with "Windows Job runner exited with exit code 1".
allowBuilds:
  '@deepseek-ai/dsh-subprocess-local': true
  koffi: true
  node-pty: true
  protobufjs: true
```

Then configure at least one model route. `dsh-base` composes the DeepSeek adapters only; a profile
that uses another gateway (or none of the built-in credentials) starts fine but fails the first
prompt with `no adapter registered for provider ""`. Add the provider plugin to
`cordis.patch.yml` and pin a default model:

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      magpie:
        displayName: Magpie
        apiKeyEnv: MAGPIE_GATEWAY_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:3425/v1
        models:
          - id: axon/deepseek-flash
            name: DeepSeek Flash
            contextWindow: 1000000
            maxTokens: 384000
            input: [text, image]
- id: agent-default-model
  config:
    provider: magpie
    model: axon/deepseek-flash
```

Install and run:

```sh
pnpm install
dsh --profile acp
```

Verify before wiring a client — this must print an `initialize` result:

```sh
printf '%s
' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":2,"info":{"name":"probe","version":"1"},"capabilities":{}}}'   | dsh --profile acp | head -1
```

### B — Local development version (linked checkout)

Creates a profile named `acpdev` that links your local source tree, so edits take effect immediately.

```sh
mkdir -p ~/.dsh/profiles/acpdev
cd ~/.dsh/profiles/acpdev
```

`package.json` (note the `link:` dependency and the unscoped bundle name):

```json
{
  "name": "dsh-profile-acpdev",
  "private": true,
  "dependencies": {
    "@deepseek-ai/dsh-base": "0.2.2-rc.5",
    "@deepseek-ai/dsh-error": "0.2.2-rc.5",
    "@deepseek-ai/dsh-subprocess": "0.2.2-rc.5",
    "@deepseek-ai/dsh-timeout": "0.2.2-rc.5",
    "@deepseek-ai/dsh-win32-process": "0.2.2-rc.5",
    "@deepseek-ai/dsh-permission-presets": "0.2.2-rc.5",
    "@deepseek-ai/dsh-experimental-auto-review": "0.2.2-rc.5",
    "dsh-acp-full": "link:/path/to/dsh-acp-full"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "dsh-acp-full",
        "@deepseek-ai/dsh-experimental-auto-review"
      ]
    }
  }
}
```

`cordis.yml`, `cordis.patch.yml`, and `pnpm-workspace.yaml` are identical to the released profile
above, including the extra preset packages noted there. Drop
`@deepseek-ai/dsh-experimental-auto-review` from both the dependency list and the bundle list if you
do not want the experimental Auto review preset.

Install and run:

```sh
pnpm install
dsh --profile acpdev
```

### Choosing between the two

| | `--profile acp` | `--profile acpdev` |
| --- | --- | --- |
| Source | package branch (`@echodevlab/dsh-acp-full`) | Local checkout (`link:...`) |
| Updates | Requires a new tagged release | Instant — reuses your working tree |
| Use case | Production, reproducible runs | Development, debugging, testing |

## Using with T3 Code

T3 Code drives ACP agents through a **local provider** (`settings.source: "local"`). Two of its
launch rules matter on Windows:

- **No batch wrappers.** Local ACP commands are spawned with `shell: false` and T3 Code rejects
  `.cmd`/`.bat` paths outright ("Local ACP commands launch without a shell"). Point it at
  `node.exe` and pass the dsh entry script as an argument instead of using `dsh.exe`.
- **The command must be resolvable on `PATH`**, and `commandArgs` (not `agentArgs`) carries the
  extra arguments.

A working provider instance in T3 Code settings:

```jsonc
{
  "providerInstances": {
    "acpRegistry": {
      "driver": "acpRegistry",
      "enabled": true,
      "config": {
        "source": "local",
        // Resolve node from PATH; use the absolute path to the dsh bin script.
        "commandPath": "node",
        "commandArgs": [
          "C:/Users/<you>/.bun/install/global/node_modules/@deepseek-ai/dsh/lib/bin.js",
          "--profile", "acp"
        ]
      }
    }
  }
}
```

Verify the command works before configuring T3 Code:

```sh
printf '%s
' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":2,"info":{"name":"probe","version":"1"},"capabilities":{}}}'   | node <dsh>/lib/bin.js --profile acp | head -1
```

That must print an `initialize` result. If it prints a `required plugin did not activate`
diagnostic instead, that is a profile/dependency problem, not an ACP one — see
*Troubleshooting* below.

### What T3 Code exercises

T3 Code negotiates **ACP v2** and then:

| T3 Code action | ACP request the server handles |
| --- | --- |
| Probe a provider | `initialize` with v2 fields plus legacy `clientCapabilities`/`clientInfo` |
| New thread | `session/new` |
| New thread that reopens an old one | `session/resume` with `replayFrom: { type: "start" }` |
| Model / sandbox / mode pickers | `session/set_config_option` — values sent **without** the v2 `type` discriminator |
| Send a prompt | `session/prompt` |
| Approval prompt | server → client `session/request_permission` with `title` + `description` + `subject.toolCall` |
| Tool cards | `tool_call` / `tool_call_update` carrying `title`, `kind`, `content` and `locations` |

Three details of that traffic are handled specifically for T3 Code:

1. **`session/set_config_option` without `type`.** ACP v2 models the value as a discriminated union
   (`type: "id"` / `type: "boolean"`), but T3 Code sends `{ sessionId, configId, value }`. The server
   normalizes a bare string to `type: "id"` and a bare boolean to `type: "boolean"` **on the wire**,
   ahead of the protocol router. It cannot live in the request handler: SDK 1.4 parses built-in
   methods with generated schemas and refuses a replacement parser (`Cannot replace the built-in
   ACP v2 request parser`), so registering one throws and the whole plugin entry fails to activate.
   Both the strict and lax shapes work.
2. **`session/request_permission` per protocol generation.** v1 takes a top-level `toolCall`; v2
   takes `title` plus `subject: { type: "tool_call", toolCall }`. Emitting the v1 shape to a v2 client
   is rejected as *Invalid params*, which silently fails every approval.
3. **`session/resume` with `replayFrom`.** Omitted means resume without replay; `{ "type": "start" }`
   replays the full conversation before responding. Unknown cursors are rejected rather than guessed,
   and `session/load` semantics reach v2 clients through this field.

## Protocol surface

The connection router reads the client's `initialize` request and dispatches to the v1 or v2 handler for that connection. Both handlers share one connection core over dsh's durable session event feed.

| Capability | ACP v1 | ACP v2 draft |
| --- | --- | --- |
| initialize / capabilities | yes | yes |
| session/new, session/prompt, session/cancel | yes | yes |
| session/list, session/fork, session/resume, session/close | yes | yes |
| session/load | yes (resume session and replay history) | — (not in v2 draft) |
| session/set_mode | yes (agent preset id) | — (not in v2 draft) |
| session/delete | no (dsh logs are append-only) | no |
| session/set_config_option | yes for the `devin` client adapter | yes (mode/model/effort/sandbox/permission) |
| permission presets (sandbox + approval), incl. Auto review | via `configId: "permission"` | yes |
| providers/list | yes (dsh LLM routes) | yes |
| providers/set, providers/disable | no (deployment-owned) | no |
| auth / logout | no | no |
| NES | no | no |
| document notifications | ignored | ignored |
| MCP client connections | no | no |

Everything in the "no" rows answers JSON-RPC **-32601 method not found**, the code ACP defines
for a surface the agent does not implement, rather than a generic internal error. The advertised
capabilities match what is actually implemented: `additionalDirectories` and `session/delete` are
not declared, because dsh sessions hold a single `cwd` and its logs are append-only.

Prompt lifecycle differs per generation, per spec:

| | ACP v1 | ACP v2 draft |
| --- | --- | --- |
| `session/prompt` responds | after the turn settles, carrying `stopReason` (+ `usage`) | immediately, acknowledging acceptance |
| Completion is signalled by | that response | the idle `state_update` (`stopReason` attached) |

`session/list` reports `title` from the session log when one is recorded, and `session/fork`
accepts any session id — a persisted log is enough; the parent does not have to be live on the
connection.

### Prompt content

- `text` → dsh text blocks.
- `resource_link` → rendered as a textual reference.
- embedded `resource` → text payload inlined; image blobs stored through dsh's attachment service.
- `image` (png/jpeg/webp/gif) → durable dsh image attachments.
- `audio` and unknown/evidence blocks → explicit protocol error (never silently dropped).

### Live updates (streamed as `session/update` notifications)

| dsh durable event | v1 update | v2 update |
| --- | --- | --- |
| `user/message` | `user_message_chunk` (suppressed for the current prompt) | `user_message_chunk` (suppressed for the current prompt) |
| `agent/assistant-stream` chunk (live) | `agent_message_chunk` / `agent_thought_chunk` as produced | same |
| `assistant/message` (replay only) | `agent_message_chunk` / `agent_thought_chunk` | same |
| `assistant/attempt` | — (no surface content) | — |
| `tool/call` | `tool_call` (title/kind/content/locations from the tool's presenter) | `tool_call_update` (same fields) |
| `tool/result` | `tool_call_update` (+ `rawOutput`, `content`, `locations`) | `tool_call_content_chunk` per content item, then `tool_call_update` carrying the same `content` plus `rawOutput`/`locations` |
| `todo/write` | `plan` / `plan_removed` | `plan_update` / `plan_removed` |
| `plan/mode` | `current_mode_update` | — (v2 draft has no mode update) |
| `session/title` | `session_info_update` | `session_info_update` |
| `request/header` | `available_commands_update` | `available_commands_update` |
| `agent/status`, `turn/end` | — | `state_update` (incl. idle `stopReason`) |

Assistant chunk correlation uses the synthetic message id `assistant-<turn>-<step>`, because neither the live frames nor the persisted stream carry a message identity.

Text and reasoning stream **while the model is generating**. dsh 0.2 publishes
`agent/assistant-stream` per chunk frame (`start`/`chunk`/`end`); the server forwards text and
reasoning deltas and image blocks as they arrive. The durable `assistant/message` event carries the
same chunks compacted into one `stream` record, and is expanded only when replaying history
(`session/load`, `session/resume` with `replayFrom`) — expanding it on a live connection would
duplicate everything the client already received.

The `user/message` event for the prompt currently being driven is suppressed: the client already displayed the user's input when it sent `session/prompt`, so echoing it back would duplicate the message. Historical `user/message` events (replayed on `session/load`) are still streamed.

v1 `session/prompt` responses carry `stopReason` and per-turn `usage` (`totalTokens`/`inputTokens`/`outputTokens`); v2 conveys the stop reason through the idle `state_update` (v2 `PromptResponse` is empty by protocol).

### Tool call presentation

dsh tools declare how their calls render (`ToolDefinition.presentCall` / `presentResult`, see
`@deepseek-ai/dsh-tools`), and this server projects those views onto the standard ACP fields instead
of inventing its own vocabulary:

| Tool view | ACP `tool_call` / `tool_call_update` |
| --- | --- |
| `card: 'generic'` | `title`, `kind`, plus the view's `content` and `locations` |
| `card: 'terminal'` | `kind: 'execute'`, the command as `title`, the one-line `description` as content; the result's `output` becomes the update's content |
| `card: 'diff'` | `kind: 'edit'`, one `diff` content item per file (paths resolved against the session `cwd`, because ACP requires absolute paths) |
| `card: 'read'` | the read window's text as content, and a `locations` entry carrying `path` + `offset` |
| `card: 'search'` | match groups (`shape: 'matches'`) become one location per file at its first match; path lists (`shape: 'paths'`) become locations without a line |

When a tool declares no presenter, the mapping falls back to a name heuristic for `kind` and to the
call arguments / result `meta` for locations and diffs, so a deployment that composes no presenters
still renders sensibly. Results also carry `rawOutput` (the clipped model-facing text) for clients
that prefer plain text.

Location paths are always absolute: a relative path is resolved through the session `cwd` and
dropped when no absolute `cwd` is available, rather than emitted in a form ACP forbids.

`session/request_permission` reuses the pending call's `title` and `kind`, and carries the approval
reason as `description` (v2) or as a text content item on the tool call (v1). A localized
`displayReason` is preferred over the raw `reason`, matched against the process locale (`LC_ALL` /
`LANG`, then `Intl`), falling back to `en`.

### Modes are agent presets

The `mode` surface is dsh's **agent preset** registry, not an ACP plan mode. This package ships three
preset declarations (`presets/standard.patch.yml`, `ptc.patch.yml`, `minimal.patch.yml`) as separate
patch layers of its bundle:

| Preset | Composition |
| --- | --- |
| `standard` | the full coding agent: filesystem, shell, search, skills, plans, goals, subagents, workflows |
| `ptc` | the same composition with the Code Mode executor, so tools reach the model through a generated SDK and `run_code` |
| `minimal` | a persistent shell plus `str_replace_editor`, nothing else |

Because each preset is the profile's *complete* agent composition, `cordis.patch.yml` disables the
host-plane rows those presets restate (tools, prompt sections, delegation backends). Left enabled
they would apply to every session *in addition to* the preset's own rows, so a `minimal` session
would still see `read`/`glob`/`todo_write` and two competing `persona` sections. The registries
themselves stay on the host plane.

Preset selection is composed at agent creation (an unpublished `setup` callback), so:

- `meta.agentPreset` is snapshotted in the session header, and `session/load`, `session/resume`, and
  `session/fork` recompose the preset the log records — the history's tool calls are only
  interpretable under the composition that produced them.
- Switching modes goes through `AgentPresetRegistry.select`, which rejects a session that already
  produced output. A half-switched tool set would leave calls the new composition cannot explain.
- A deployment with no preset registry (a bare `dsh-base` profile) composes nothing and every
  session inherits the host composition; `listPresets` then reports an empty roster.

#### A preset that fails to compose disappears silently

The registry marks a preset it cannot compose as `broken`, and `listPresets` filters those out of
the mode roster by design — so the client shows a dropdown that is merely *short a few entries*,
with no error and no log. That is why `standard` and `ptc` once vanished together, leaving only
`minimal`: both re-declared `@deepseek-ai/dsh-working-directory`, which the host already mounts.

```
tool-working-directory (@deepseek-ai/dsh-working-directory):
  service "workingDirectory" has been registered at <WorkingDirectoryService>
```

`dsh-working-directory` is a **service**, not a tool. `dsh-base` mounts it once in the root
composition and the tool plugins (`dsh-tool-bash`, `dsh-tool-fs`, …) consume it through
`inject: ['workingDirectory']`. Mounting it again inside a preset registers the same service a
second time, and the whole preset is judged broken. **Keep service plugins out of presets**; a
preset only carries rows that belong to the agent plane alone.

The fastest way to diagnose this is to bypass the filter and ask the registry for each preset's
`broken` reason — the message quoted above is the registry's own `presets.list()` output.
`tests/presets.test.ts` statically audits the packaged patches, so a duplicated service mount
fails a unit test instead of quietly costing you a mode.

### Permissions

dsh approval questions are bridged to the client as `session/request_permission` (`allow-once` / `reject-once`). Cancelling the question, or having no live connection, falls back to the rest of dsh's approval waterfall.

### Permission presets and Auto review

dsh 0.2 bundles the file-effect sandbox with the approval policy into named **permission presets**
(`@deepseek-ai/dsh-permission-presets`) — the selector the desktop app shows as *Permissions*.
When `ctx.permissionPresets` is composed, this server exposes that selector directly:

```
configId: "permission"
values:   read-only | workspace-write | danger-full-access | auto   (whatever the deployment declares)
```

Switching it calls `permissionPresets.set(session, name)`, which writes a `permission/preset` event
and then each changed knob through its own setter (`sandbox/mode`, `approval/policy`). Both knobs
therefore survive `session/load` and `session/resume` by event-log replay.

Two consequences worth knowing:

- **The standalone `sandbox` option disappears.** When permission presets are available they own the
  sandbox knob, so exposing both would let two controls overwrite each other. Without the service the
  server falls back to the isolated `configId: "sandbox"` option described below.
- **`currentValue` may be `custom`.** If the session's knob pair matches no declared preset (for
  example after an explicit `sandbox` config override), the effective value is the reserved `custom`,
  which is reported as the current value but cannot be selected.

`auto` — *Auto review* — only appears when the deployment mounts
`@deepseek-ai/dsh-experimental-auto-review`. It is not a fixed knob pair: before each tool call the
current agent's own model assesses the pending action, executing it with full access when allowed and
asking the user otherwise. It is experimental, ships switched off, and spends additional tokens.

### Sandbox mode (fallback)

Without the permission-preset service, the file-effect sandbox mode (`read-only` /
`workspace-write` / `danger-full-access`) is exposed as its own v2 session config option
(`configId: "sandbox"`). Switching it appends a `sandbox/mode` event to the session log through
dsh's `sandbox-policy` service, so the override is restored from the event log on `session/load` and
`session/resume`. When the `sandbox-policy` service is not composed, the option is omitted entirely.
An initial override can be set via the `sandbox` config field.

## Data flow

```
ACP client ──stdio──> protocol router ──> v1 | v2 handler ──> ConnectionCore ──> dsh services
                        (initialize)         (session ops)      │
                                                               ├─ AgentRegistry (create/resume/fork)
                                                               ├─ SessionStore / session-query (list/read)
                                                               ├─ AttachmentStore (image content)
                                                               └─ approval/request waterfall (permissions)
dsh durable events (session/event) ──> mapping ──> neutral updates ──> version conversion ──> client
```

Durable session events are the single authoritative feed: live updates and `session/resume` replay both derive from the committed log.

## Configuration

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

## Troubleshooting

**`dsh: startup failed: … required plugin did not activate`.** The composition, not this package, is
incomplete. Check the diagnostic log path printed by the launcher: rows listed as *waiting for
services* mean a provider plugin is missing from the bundle stack. In particular a profile must
compose `@deepseek-ai/dsh-base` **before** this package; a profile that only composed
`@deepseek-ai/dsh-acp-app` will hang on `agents`, `llm`, `sessions`, `sessionPersistence`.

**The client hangs on startup and the mode list is empty or short.** Two silent-failure modes have
the same symptom, and both drop rows without an error on the connection:

- *An entry did not activate.* The launcher logs `dsh: warning: 1 entry did not activate`, then the
  entry id and its error. If that entry is `acp-full`, no ACP server is listening at all, so a probe
  never receives an `initialize` result. A stale `lib/` build is the usual cause when a linked
  profile is in use: the plugin loads `lib/index.js`, not `src/`. Re-run `bun run build` after
  changing the source, and check `package.json` `main`.
- *A preset is broken.* `listPresets()` drops presets whose mount audit failed, so a mode roster
  that lost `standard`/`ptc` looks exactly like a deployment that never declared them. Boot the
  profile in-process and read the registry's `listed[].broken` field for the actual reason.

**`Failed plugins: acp-full … does not provide an export named …`.** The global `dsh` installation
has mixed versions on disk — dsh 0.2.2-rc.5 publishes `@deepseek-ai/dsh-*` packages in lockstep, and
an older sibling (for example `dsh-sandbox@0.1.5-rc.2` beside `dsh-sandbox-policy@0.2.2-rc.5`)
breaks the import graph for *every* plugin, this one included. Audit and realign:

```sh
cd "$(dirname "$(which dsh)")/../install/global"   # the tree the dsh binary actually runs from
for p in node_modules/@deepseek-ai/dsh-*; do
  printf '%-42s %s
' "$(basename "$p")" "$(node -p "require('./$p/package.json').version")"
done | sort -k2 | uniq -f1 -D     # prints only the packages whose versions disagree
```

Reinstall the outliers with `bun add @deepseek-ai/<name>@0.2.2-rc.5`. Note that `npm install -g`
writes to a different prefix (`%APPDATA%/npm/node_modules`) than the bun-managed tree the `dsh`
binary loads from, so `npm i -g` alone may not fix a bun-installed dsh.

**`subprocess-local: Windows Job runner exited with exit code 1 before proving its managed range
empty`.** Every shell tool call fails while the ACP handshake still succeeds. The profile is missing
its subprocess peers and/or its native builds:

```sh
cd ~/.dsh/profiles/<name>
node node_modules/@deepseek-ai/dsh-subprocess-local/lib/runner.js   # prints the real error
```

Two causes, usually together:

- `@deepseek-ai/dsh-error` (a peer of `dsh-win32-process`) is not installed, because pnpm does not
  install peers by default. Add the peer packages to the profile's `dependencies`.
- `node-pty` / `koffi` / `dsh-subprocess-local` never ran their install scripts, because
  `allowBuilds` was left unset or as a placeholder. Set each to `true` and reinstall.

**`has no provider/model`.** A session was created with an empty model selection because the first
listed provider advertises no model catalog (API-key routes often do not). The server now skips
providers with an empty catalog; if a deployment exposes no catalogs at all, set `provider` and
`model` in the plugin config.

## Development

```sh
bun install
bun run typecheck   # tsc --noEmit
bun run lint        # oxlint
bun test            # unit + in-process ACP v1/v2 protocol tests
bun run build       # lib/ (bun) + lib/types (tsc)
```

## Known Limitations and Deferred Work

- **Session deletion is unsupported.** dsh persisted logs are append-only; `session/delete` is rejected and not advertised in capabilities.
- **v2 has no mode notification surface.** `plan/mode` changes reach v1 clients as `current_mode_update`; v2 clients observe plan state through `plan_update` only. (`session/set_mode` carries the agent preset id, which is a different surface: a preset switch recomposes the agent and is refused once the session has produced output.)
- **No `usage_update` notification.** dsh reports per-step token accounting but no context-window size; v1 prompt responses carry usage instead.
- **`terminal_update` (v2) has no dsh source.** dsh terminal output arrives through tool results; the terminal presenter's `output` and exit status ride on `tool_call_update` instead.
- **`supported` in `providers/list` is empty.** dsh provider routes do not expose ACP wire-protocol names; providers are reported as required.
- **Client-side MCP, NES, and document surfaces are not supported** by dsh; they are rejected or ignored as documented above. v2 `session/set_config_option` supports mode/model/effort/sandbox.
- **Tool locations are absolute-path only.** ACP types them as `AbsolutePath`; a tool that reports a relative path with no absolute session `cwd` available yields no location rather than a path the schema forbids.
- `resource_link` content is rendered as text rather than preserved as a structured link (dsh has no resource-link block).
