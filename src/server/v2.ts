/** ACP v2 draft agent 处理器。@module dsh-acp-full/server/v2 */

import { isAbsolute } from 'node:path'
import { PROTOCOL_VERSION, RequestError, agent } from '@agentclientprotocol/sdk/experimental/v2'
import type { ContentBlock as AcpContentBlock, SessionUpdate, SetSessionConfigOptionRequest } from '@agentclientprotocol/sdk/experimental/v2'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Session } from '@deepseek-ai/dsh-session'
import type { AcpFullConfig, ClientRuntimeMode } from '../types.ts'
import { DshBridge } from './bridge.ts'
import { acpPromptToUserMessage, resolveNeutralContent } from './content.ts'
import {
  applyConfigOption, descriptorsToV2, sessionConfigDescriptors, MODE_CONFIG_ID, PERMISSION_CONFIG_ID, SANDBOX_CONFIG_ID,
  type EffortOptionValue, type ModelSelection, type PermissionPresetEntry, type PresetEntry, type ProviderModels, type SessionSelection,
} from './config-options.ts'
import { type AcpClientCall, ConnectionCore } from './core.ts'
import type { NeutralContent, NeutralUpdate } from './mapping.ts'

/** dsh todo 列表在 v2 plan 面上的固定 planId。 */
const TODO_PLAN_ID = 'dsh-todo'

/** 客户端用 `_meta` 上报 runtime mode 时使用的键（见 `AcpFullConfig.runtimeModePresets`）。 */
const RUNTIME_MODE_META_KEY = 't3/runtimeMode'

/**
 * 从请求的 `_meta` 里读客户端上报的 runtime mode。
 *
 * T3 Code 目前把 runtime mode 留在自己进程内（`runtimePolicy` 只带 runtimeMode/cwd，
 * 不发给 agent），所以这条路径暂时收不到值；一旦客户端开始上报，这里无需改动即可生效。
 * 同时接受标准的 `_meta` 与顶层扩展字段，避免绑定到某一种写法。
 * @param params - 任意请求参数。
 * @returns 合法档位，或 undefined。
 */
function runtimeModeOf(params: unknown): ClientRuntimeMode | undefined {
  if (typeof params !== 'object' || params === null) return undefined
  const record = params as Record<string, unknown>
  const meta = record._meta
  const candidate = (typeof meta === 'object' && meta !== null ? (meta as Record<string, unknown>)[RUNTIME_MODE_META_KEY] : undefined)
    ?? record.runtimeMode
  return isClientRuntimeMode(candidate) ? candidate : undefined
}

/** runtime mode 字面量校验。 */
function isClientRuntimeMode(value: unknown): value is ClientRuntimeMode {
  return value === 'approval-required' || value === 'auto-accept-edits' || value === 'auto' || value === 'full-access'
}

/** 本包版本，作为 ACP `initialize` 的实现版本上报（须与 package.json 一致）。 */
const PACKAGE_VERSION = '0.2.1'

/**
 * `session/set_config_option` 的解析器：兼容省略 `type` 判别的客户端。
 *
 * ACP v2 draft 把取值建模为带 `type` 判别的 union（`type: 'id'` / `type: 'boolean'`），
 * 而多数客户端（含 T3 Code）沿 v1 习惯直接发 `{ sessionId, configId, value }`。
 * SDK 1.3 的严格 schema 会把这种载荷判成 Invalid params，配置切换全部失败。
 * 这里把裸字符串补成 `type: 'id'`、裸布尔补成 `type: 'boolean'`，其余交给 SDK 校验。
 * @param raw - 原始 JSON-RPC params。
 * @returns 补齐判别后的请求参数。
 */
function parseSetConfigOptionRequest(raw: unknown): SetSessionConfigOptionRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw as SetSessionConfigOptionRequest
  const params = raw as Record<string, unknown>
  if (params.type !== undefined) return raw as SetSessionConfigOptionRequest
  if (typeof params.value === 'string') return { ...params, type: 'id' } as SetSessionConfigOptionRequest
  if (typeof params.value === 'boolean') return { ...params, type: 'boolean' } as SetSessionConfigOptionRequest
  return raw as SetSessionConfigOptionRequest
}

/**
 * 从 bridge 和插件配置解析初始会话选择（mode=preset + model + effort + sandbox）。
 * 持久化恢复时传入 `persisted`：从 `request/header` 事件日志重建的模型与思考等级
 * 优先于配置覆写与默认值，使 session/resume 继承上次的模型选择。
 * @param bridge - dsh 桥（列 preset、模型与 reasoning）。
 * @param config - 插件配置（provider/model/sandbox 覆写决定初始值）。
 * @param persisted - 从持久化日志重建的模型选择（可选）。
 * @param recordedPreset - 日志记录的 preset id（可选；恢复时用，缺省取部署默认）。
 * @param session - 已存在的会话（用于读当前权限预设；新建会话不传）。
 */
async function resolveInitialSelection(
  bridge: DshBridge,
  config: AcpFullConfig,
  persisted?: { model: ModelSelection; effort?: string },
  recordedPreset?: string,
  session?: Session,
): Promise<{ selection: SessionSelection; presets: PresetEntry[]; providers: ProviderModels[]; efforts: EffortOptionValue[]; sandboxModes: readonly SandboxMode[]; permission?: { presets: readonly PermissionPresetEntry[]; current: string } }> {
  const [presets, providers] = await Promise.all([bridge.listPresets(), bridge.listAllModels()])
  // 模型优先级：持久化恢复 > 配置覆写 > 第一个有模型的 provider 的第一个模型。
  // 不能直接取 `providers[0]`：有的路由（如 api-key 型）不提供模型目录，
  // 会解析出空模型 id，首个 prompt 就会因 "has no provider/model" 失败。
  const fallback = providers.find(entry => entry.models.length > 0)
  const provider = persisted?.model.provider ?? config.provider ?? fallback?.providerId ?? ''
  const model = persisted?.model.model ?? config.model ?? fallback?.models[0]?.id ?? ''
  // mode 优先取日志记录的 preset，其次部署默认（无 preset registry 时为空字符串）。
  const mode = recordedPreset ?? presets[0]?.id ?? 'standard'
  const sandboxModes = bridge.sandboxModes()
  const sandbox = config.sandbox ?? bridge.defaultSandboxMode()
  const selection: SessionSelection = {
    mode,
    model: { provider, model },
    ...(persisted?.effort !== undefined ? { effort: persisted.effort } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
  }
  const rawEfforts = await bridge.resolveModelReasoning(provider, model)
  const efforts: EffortOptionValue[] = rawEfforts.map(e => ({ value: e.id, name: e.name, ...(e.description !== undefined ? { description: e.description } : {}) }))
  // 有 permissionPresets 时它给出打包选择器；部署可显式关闭（此时只有 sandbox 旋钮）。
  const permission = session === undefined ? undefined : bridge.permissionOption(session)
  return { selection, presets, providers, efforts, sandboxModes, ...(permission !== undefined ? { permission } : {}) }
}

/** v2 能力声明：与真实实现面对齐。 */
/**
 * v2 能力声明：只声明真正实现的面。
 *
 * `additionalDirectories` 不在此列——ACP 规定声明 `{}` 即表示支持该字段，而
 * dsh 的会话上下文只有单一 cwd，收到额外根目录也无法生效；声明了却忽略会让
 * 客户端以为工作区范围生效了。`delete` 同理不声明（日志仅追加）。
 */
const CAPABILITIES = {
  session: {
    prompt: { image: {}, embeddedContext: {} },
    fork: {},
  },
}

/** 中立更新 → v2 SessionUpdate；无对应面的更新返回 null。 */
async function toV2Update(update: NeutralUpdate, attachments: AttachmentStore | undefined): Promise<SessionUpdate | null> {
  switch (update.kind) {
    case 'user_message_chunk':
      return {
        sessionUpdate: 'user_message_chunk',
        messageId: update.messageId,
        content: await resolveNeutralContent(update.content, attachments),
      }
    case 'agent_message_chunk':
      return {
        sessionUpdate: 'agent_message_chunk',
        messageId: update.messageId,
        content: await resolveNeutralContent(update.content, attachments),
      }
    case 'agent_thought_chunk':
      return {
        sessionUpdate: 'agent_thought_chunk',
        messageId: update.messageId,
        content: await resolveNeutralContent(update.content, attachments),
      }
    case 'tool_call': {
      const content = update.content && update.content.length > 0
        ? await Promise.all(update.content.map(c => resolveToolCallContent(c, attachments)))
        : undefined
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: update.toolCallId,
        name: update.name,
        title: update.title,
        kind: update.toolKind,
        status: update.status,
        rawInput: update.rawInput,
        ...(update.locations !== undefined && update.locations.length > 0 ? { locations: update.locations } : {}),
        ...(content !== undefined ? { content: content as unknown as NonNullable<Extract<SessionUpdate, { sessionUpdate: 'tool_call_update' }>['content']> } : {}),
      }
    }
    case 'tool_call_update':
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: update.toolCallId,
        status: update.status,
        ...(update.title !== undefined ? { title: update.title } : {}),
        ...(update.toolKind !== undefined ? { kind: update.toolKind } : {}),
        ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
        ...(update.locations !== undefined && update.locations.length > 0 ? { locations: update.locations } : {}),
      }
    case 'plan':
      return {
        sessionUpdate: 'plan_update',
        plan: { type: 'items', planId: TODO_PLAN_ID, entries: update.entries.map(entry => ({ ...entry })) },
      }
    case 'plan_removed':
      return { sessionUpdate: 'plan_removed', planId: TODO_PLAN_ID }
    case 'current_mode_update':
      return null // v2 draft 没有 mode 通知面；plan/mode 变化经 plan_update 与 state 表达
    case 'session_info_update':
      return { sessionUpdate: 'session_info_update', title: update.title }
    case 'available_commands_update':
      return {
        sessionUpdate: 'available_commands_update',
        availableCommands: update.commands.map(command => ({ name: command.name, description: command.description })),
      }
    case 'state_update':
      return {
        sessionUpdate: 'state_update',
        state: update.state,
        ...(update.stopReason !== undefined ? { stopReason: update.stopReason } : {}),
      }
  }
}

/**
 * 中立内容 → v2 ToolCallContent。text/image 包为 { type:'content', content }；
 * diff 转为 v2 结构化 Diff（changes + git_patch 文本）。
 */
async function resolveToolCallContent(content: NeutralContent, attachments: AttachmentStore | undefined): Promise<Record<string, unknown>> {
  if (content.type === 'diff') {
    const operation = content.oldText === null ? 'add' : 'modify'
    return {
      type: 'diff',
      changes: [{ operation, path: content.path, fileType: 'text' }],
      patch: { format: 'git_patch', text: toGitPatch(content.path, content.oldText, content.newText) },
    }
  }
  return { type: 'content', content: await resolveNeutralContent(content, attachments) }
}

/** 把单个文件的 before/after 生成一段最小 git-patch 文本。 */
function toGitPatch(path: string, oldText: string | null, newText: string): string {
  if (oldText === null) {
    const header = `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`
    if (newText.length === 0) return header
    const newLines = newText.split('\n')
    return `${header}@@ -0,0 +1,${newLines.length} @@\n${newLines.map(l => `+${l}`).join('\n')}\n`
  }
  const header = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  const hunkHeader = `@@ -1,${oldLines.length} +1,${newLines.length} @@\n`
  const body = oldLines.map(l => `-${l}`).join('\n') + (oldLines.length > 0 ? '\n' : '') + newLines.map(l => `+${l}`).join('\n')
  return header + hunkHeader + body + '\n'
}

/** 把中立更新发给 v2 client；工具结果先发 content chunk，再在 tool_call_update 附带最终 content/locations/rawOutput。 */
async function emitV2(
  client: AcpClientCall,
  sessionId: SessionIdType,
  updates: readonly NeutralUpdate[],
  attachments: AttachmentStore | undefined,
): Promise<void> {
  for (const update of updates) {
    if (update.kind === 'tool_call_update' && update.content && update.content.length > 0) {
      const resolved = await Promise.all(update.content.map(c => resolveToolCallContent(c, attachments)))
      for (const content of resolved) {
        await client.notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_content_chunk',
            toolCallId: update.toolCallId,
            content,
          },
        })
      }
      const wire = await toV2Update(update, attachments)
      if (wire) {
        await client.notify('session/update', {
          sessionId,
          update: { ...wire, content: resolved },
        })
      }
      continue
    }
    const wire = await toV2Update(update, attachments)
    if (wire) await client.notify('session/update', { sessionId, update: wire })
  }
}

/**
 * 构建 ACP v2 draft agent app。
 * @param core - 共享连接核心。
 * @param bridge - dsh 桥。
 * @param config - 插件配置。
 * @param attachments - dsh 附件服务。
 * @param logger - 诊断日志。
 * @returns 注册好全部请求/通知处理器的 app。
 */
export function createV2App(
  core: ConnectionCore,
  bridge: DshBridge,
  config: AcpFullConfig,
  attachments: AttachmentStore | undefined,
  logger: (message: string) => void,
): ReturnType<typeof agent> {
  const app = agent()

  app.onRequest('initialize', ({ client }) => {
    core.setProtocolGeneration(2)
    core.activate(client, (sessionId, updates) => emitV2(client, sessionId, updates, attachments))
    return {
      protocolVersion: PROTOCOL_VERSION,
      info: { name: 'dsh-acp-full', title: 'DeepSeek Harness ACP Server', version: PACKAGE_VERSION },
      capabilities: CAPABILITIES,
    }
  })

  app.onRequest('session/new', async ({ params }) => {
    if (!isAbsolute(params.cwd)) throw new Error(`cwd must be an absolute path: ${params.cwd}`)
    if (params.mcpServers && params.mcpServers.length > 0) {
      logger(`session/new ignored ${params.mcpServers.length} mcpServers (dsh configures MCP servers through its own plugins)`)
    }
    const { selection, presets, providers, efforts, sandboxModes } = await resolveInitialSelection(bridge, config)
    // preset 在 agent 创建时就组合（unpublished setup），并写进会话头的 meta。
    const handle = await bridge.createSession({ cwd: params.cwd, model: selection.model, preset: selection.mode })
    // 配置覆写的 sandbox 模式写入会话日志（无覆写时沿用部署默认）。
    if (config.sandbox !== undefined) {
      try { bridge.setSandboxMode(handle.agent.session, config.sandbox) } catch (error) { logger(`sandbox override failed: ${String(error)}`) }
    }
    const record = core.register(handle, selection)
    // permissionPresets 读的是会话旋钮状态，必须在 register 之后、用真实 session 取。
    const permission = bridge.permissionOption(record.agent.session)
    return { sessionId: record.sessionId, configOptions: descriptorsToV2(sessionConfigDescriptors(bridge.refreshSelection(record), presets, providers, efforts, sandboxModes, permission)) }
  })

  app.onRequest('session/prompt', async ({ params }) => {
    const record = core.get(SessionId(params.sessionId))
    if (!record) throw new Error(`unknown session ${params.sessionId}`)
    // 客户端上报了 runtime mode 时先翻译成权限预设，使 ACP 侧权限跟随客户端档位。
    const mode = runtimeModeOf(params)
    if (mode !== undefined) bridge.applyRuntimeMode(record.agent.session, mode)
    // v2 与 v1 的 ContentBlock 结构相同，仅 Annotations 等装饰字段类型声明不同。
    const prompt = params.prompt as unknown as AcpContentBlock[]
    const message = await acpPromptToUserMessage(prompt, attachments)
    // ACP v2：响应只表示"已接受"，完成（含 stopReason）经 state_update 通知传达。
    // 这里必须立即返回，否则客户端在整个 turn 期间都收不到响应。
    const accepted = core.accept(record, message)
    // 结算在后台进行；失败只记日志——客户端看到的是 idle/turn 失败更新。
    void accepted.completion.catch(error => logger(`prompt failed: ${String(error)}`))
    return {}
  })

  app.onRequest('session/list', async () => {
    const listed = await bridge.listSessions()
    const sessions = []
    for (const item of listed) {
      if (item.header.cwd === undefined) continue
      // ACP 的 SessionInfo 允许 title/updatedAt；dsh 的标题是 `session/title` 事件，
      // 折叠失败不应让整个 list 失败，故按会话单独兜底。
      const title = await bridge.sessionTitle(item.header.id).catch(() => undefined)
      sessions.push({
        sessionId: item.header.id,
        cwd: item.header.cwd,
        updatedAt: new Date(item.header.createdAt).toISOString(),
        ...(title !== undefined ? { title } : {}),
      })
    }
    return { sessions }
  })

  // Not advertised (dsh logs are append-only), so ACP expects method_not_found.
  app.onRequest('session/delete', () => {
    throw RequestError.methodNotFound('session/delete')
  })

  app.onRequest('session/fork', async ({ params }) => {
    if (!isAbsolute(params.cwd)) throw new Error(`cwd must be an absolute path: ${params.cwd}`)
    // ACP 不要求 fork 的源会话在本连接上处于 live：持久化日志就足够。
    // 模型选择优先取 live 记录，否则从 `request/header` 快照重建。
    const parent = core.get(SessionId(params.sessionId))
    const events = await bridge.readSessionEvents(params.sessionId)
    const parentModel = parent?.selection.model ?? bridge.resolvePersistedModel(events)?.model
    if (parentModel === undefined) {
      throw new Error(`cannot fork session ${params.sessionId}: its log records no provider/model to inherit`)
    }
    // fork 继承父会话的 preset，而不只是模型：子会话的历史是父组合下产生的。
    const parentPreset = parent?.selection.mode ?? await bridge.recordedPreset(params.sessionId, events)
    const handle = await bridge.createSession({
      cwd: params.cwd,
      model: parentModel,
      ...(parentPreset !== undefined ? { preset: parentPreset } : {}),
      seed: bridge.forkSeed(events),
      parentSession: SessionId(params.sessionId),
    })
    // fork 继承父会话的模型选择；sandbox 模式从新会话事件日志解析（seed 继承父覆写）。
    const sandboxModes = bridge.sandboxModes()
    const inheritedSandbox = bridge.resolveSandboxMode(handle.agent.session)
    // 父会话非 live 时没有完整 selection，按重建出的模型选择 + 继承的 preset 组合。
    const parentSelection: SessionSelection = parent?.selection ?? {
      mode: parentPreset ?? 'standard',
      model: parentModel,
    }
    const record = core.register(handle, { ...parentSelection, ...(inheritedSandbox !== undefined ? { sandbox: inheritedSandbox } : {}) })
    const [presets, providers, rawEfforts] = await Promise.all([
      bridge.listPresets(),
      bridge.listAllModels(),
      bridge.resolveModelReasoning(record.selection.model.provider, record.selection.model.model),
    ])
    const efforts: EffortOptionValue[] = rawEfforts.map(e => ({ value: e.id, name: e.name, ...(e.description !== undefined ? { description: e.description } : {}) }))
    const permission = bridge.permissionOption(record.agent.session)
    return { sessionId: record.sessionId, configOptions: descriptorsToV2(sessionConfigDescriptors(bridge.refreshSelection(record), presets, providers, efforts, sandboxModes, permission)) }
  })

  app.onRequest('session/resume', async ({ params }) => {
    // 先读事件日志以恢复持久化的模型选择（request/header 快照）与 preset。
    const events = await bridge.readSessionEvents(params.sessionId)
    const persisted = bridge.resolvePersistedModel(events)
    const recorded = await bridge.recordedPreset(params.sessionId, events)
    const { selection, presets, providers, efforts, sandboxModes } = await resolveInitialSelection(bridge, config, persisted, recorded)
    const handle = await bridge.resumeSession(params.sessionId, selection.model, recorded)
    // resume 后从会话事件日志解析已持久化的 sandbox 覆写。
    const resumedSandbox = bridge.resolveSandboxMode(handle.agent.session)
    const record = core.register(handle, { ...selection, ...(resumedSandbox !== undefined ? { sandbox: resumedSandbox } : {}) })
    // ACP v2：replayFrom 缺省时不回放历史；`{ type: 'start' }` 时先回放完整对话再响应。
    // 客户端（如 T3 Code）把 session/load 映射到带 replayFrom:start 的 session/resume。
    // 未知游标按协议拒绝，不猜测回放起点。
    if (params.replayFrom !== undefined && params.replayFrom !== null) {
      if (params.replayFrom.type !== 'start') {
        throw new Error(`unsupported replay cursor ${String(params.replayFrom.type)}; only 'start' is supported`)
      }
      await core.replay(record, handle.agent.session.snapshotEvents())
    }
    const permission = bridge.permissionOption(record.agent.session)
    return { configOptions: descriptorsToV2(sessionConfigDescriptors(bridge.refreshSelection(record), presets, providers, efforts, sandboxModes, permission)) }
  })

  app.onRequest('session/close', async ({ params }) => {
    await core.closeSession(SessionId(params.sessionId))
  })

  app.onRequest('session/set_config_option', parseSetConfigOptionRequest, async ({ params }) => {
    const record = core.get(SessionId(params.sessionId))
    if (!record) throw new Error(`unknown session ${params.sessionId}`)
    // permission 预设走自己的写路径（一次写 sandbox + approval 两个旋钮），
    // 不经过 applyConfigOption 的会话选择。它写的 sandbox 旋钮与独立 sandbox
    // 选项是同一份状态：写完后 selection 必须重新从会话日志解析，否则同一响应
    // 里的 sandbox 选项会回报写之前的值（客户端据此判断「没生效」）。
    if (params.configId === PERMISSION_CONFIG_ID) {
      if (typeof params.value !== 'string') throw new Error('permission preset requires a string value')
      bridge.setPermissionPreset(record.agent.session, params.value)
      const presetsNow = bridge.permissionOption(record.agent.session)
      const [presetsAfter, providersAfter, effortsAfter] = await Promise.all([
        bridge.listPresets(),
        bridge.listAllModels(),
        bridge.resolveModelReasoning(record.selection.model.provider, record.selection.model.model),
      ])
      const effortValues: EffortOptionValue[] = effortsAfter.map(e => ({ value: e.id, name: e.name, ...(e.description !== undefined ? { description: e.description } : {}) }))
      return { configOptions: descriptorsToV2(sessionConfigDescriptors(bridge.refreshSelection(record), presetsAfter, providersAfter, effortValues, bridge.sandboxModes(), presetsNow)) }
    }
    const next = applyConfigOption(bridge.refreshSelection(record), params.configId, params.value as string | boolean)
    if (next === null) throw new Error(`unsupported config option ${params.configId} or value ${String(params.value)}`)
    // mode 切换：经 registry.select 重新组合（写 agent-preset/selected 日志；已产出
    // 的会话会被拒绝）。selectPreset 同时把实际生效的 id 写回 record.selection。
    if (params.configId === MODE_CONFIG_ID && next.mode !== record.selection.mode) {
      await bridge.selectPreset(record, next.mode)
    }
    // sandbox 切换：追加 sandbox/mode 事件到会话日志。写失败必须让客户端看到错误，
    // 静默吞掉会让面板显示新档位而会话仍跑在旧档位上。
    if (params.configId === SANDBOX_CONFIG_ID && next.sandbox !== record.selection.sandbox) {
      bridge.setSandboxMode(record.agent.session, next.sandbox!)
    }
    // model/effort 必须经 agent.model.select() 落地为持久选择：0.2 在 step
    // preparation 之后拒绝再从 agent/request 改写 reasoningEffort。
    // mode 的落地已发生在 selectPreset 里，这里只同步其余字段。
    core.updateSelection(record, { ...next, mode: record.selection.mode })
    const [presets, providers, rawEfforts] = await Promise.all([
      bridge.listPresets(),
      bridge.listAllModels(),
      bridge.resolveModelReasoning(next.model.provider, next.model.model),
    ])
    const efforts: EffortOptionValue[] = rawEfforts.map(e => ({ value: e.id, name: e.name, ...(e.description !== undefined ? { description: e.description } : {}) }))
    const permission = bridge.permissionOption(record.agent.session)
    return { configOptions: descriptorsToV2(sessionConfigDescriptors(bridge.refreshSelection(record), presets, providers, efforts, bridge.sandboxModes(), permission)) }
  })

  // ACP: an unadvertised method answers -32601 so clients see an unsupported
  // surface, not a server fault.
  app.onRequest('auth/login', () => {
    throw RequestError.methodNotFound('auth/login')
  })

  app.onRequest('auth/logout', () => {
    throw RequestError.methodNotFound('auth/logout')
  })

  app.onRequest('providers/list', () => ({ providers: bridge.listProviders() }))

  app.onRequest('providers/set', () => {
    throw RequestError.methodNotFound('providers/set')
  })

  app.onRequest('providers/disable', () => {
    throw RequestError.methodNotFound('providers/disable')
  })

  app.onRequest('mcp/message', () => {
    throw RequestError.methodNotFound('mcp/message')
  })

  app.onRequest('nes/start', () => {
    throw RequestError.methodNotFound('nes/start')
  })

  app.onRequest('nes/suggest', () => {
    throw RequestError.methodNotFound('nes/suggest')
  })

  app.onRequest('nes/close', () => {
    throw RequestError.methodNotFound('nes/close')
  })

  app.onNotification('session/cancel', ({ params }) => {
    const record = core.get(SessionId(params.sessionId))
    if (record) core.cancel(record)
  })

  app.onNotification('mcp/message', () => {
    logger('ignored mcp/message')
  })

  app.onNotification('document/didOpen', ({ params }) => {
    logger(`ignored document/didOpen for ${params.uri ?? ''}`)
  })

  app.onNotification('document/didChange', ({ params }) => {
    logger(`ignored document/didChange for ${params.uri ?? ''}`)
  })

  app.onNotification('document/didClose', ({ params }) => {
    logger(`ignored document/didClose for ${params.uri ?? ''}`)
  })

  app.onNotification('document/didSave', ({ params }) => {
    logger(`ignored document/didSave for ${params.uri ?? ''}`)
  })

  app.onNotification('document/didFocus', ({ params }) => {
    logger(`ignored document/didFocus for ${params.uri ?? ''}`)
  })

  app.onNotification('nes/accept', () => {
    logger('ignored nes/accept')
  })

  app.onNotification('nes/reject', () => {
    logger('ignored nes/reject')
  })

  return app
}
