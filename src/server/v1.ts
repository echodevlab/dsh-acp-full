/** ACP v1 agent 处理器。@module dsh-acp-full/server/v1 */

import { isAbsolute } from 'node:path'
import { PROTOCOL_VERSION, RequestError, agent } from '@agentclientprotocol/sdk'
import type { ContentBlock as AcpContentBlock, SessionId as AcpSessionId, SessionUpdate } from '@agentclientprotocol/sdk'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Session } from '@deepseek-ai/dsh-session'
import type { AcpFullConfig, ClientRuntimeMode } from '../types.ts'
import { DshBridge } from './bridge.ts'
import { acpPromptToUserMessage, resolveNeutralContent } from './content.ts'
import {
  applyConfigOption, descriptorsToV1,
  sessionConfigDescriptors, MODE_CONFIG_ID, PERMISSION_CONFIG_ID, SANDBOX_CONFIG_ID,
  type EffortOptionValue, type ModelSelection, type PermissionPresetEntry, type PresetEntry, type ProviderModels, type SessionSelection,
} from './config-options.ts'
import { type AcpClientCall, ConnectionCore } from './core.ts'
import type { NeutralContent, NeutralUpdate } from './mapping.ts'

/** 会话 mode 面：v1 标准 modes，从 dsh agent presets 构建。 */
function modesFromPresets(presets: readonly PresetEntry[], currentMode: string): { currentModeId: string; availableModes: { id: string; name: string }[] } {
  return {
    currentModeId: currentMode,
    availableModes: presets.map(p => ({ id: p.id, name: p.name })),
  }
}

/** dsh todo 列表在 ACP plan 面上的固定 planId。 */
const TODO_PLAN_ID = 'dsh-todo'

/**
 * runtime mode 字面量校验。
 *
 * 客户端可能把审批档位经 `session/set_mode` 上报；先按档位识别，避免被当成
 * agent preset id 去 recompose。
 * @param value - 待校验值。
 * @returns 是否是已知的 runtime mode。
 */
function isClientRuntimeMode(value: unknown): value is ClientRuntimeMode {
  return value === 'approval-required' || value === 'auto-accept-edits' || value === 'auto' || value === 'full-access'
}

/**
 * 从 bridge 和插件配置解析初始会话选择（mode/model/effort/sandbox）。
 * 持久化恢复时传入 `persisted`：从 `request/header` 事件日志重建的模型与思考等级
 * 优先于配置覆写与默认值，使 session/load 与 session/resume 继承上次的模型选择。
 * @param bridge - dsh 桥（列模型与 reasoning）。
 * @param config - 插件配置（provider/model/sandbox 覆写决定初始值）。
 * @param persisted - 从持久化日志重建的模型选择（可选）。
 * @param recordedPreset - 日志记录的 preset id（可选；恢复时用，缺省取部署默认）。
 * @param session - 已存在的会话（用于读当前权限预设；新建会话不传）。
 * @returns 初始选择 + 构造 configOptions 所需的 providers/efforts/sandboxModes。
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
  // 初始 sandbox：配置覆写优先，否则部署默认；无 sandbox 服务时 undefined。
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
  // 有 permissionPresets 时由它决定 sandbox/approval，选项面以预设为准。
  const permission = session === undefined ? undefined : bridge.permissionPresets(session)
  return { selection, presets, providers, efforts, sandboxModes, ...(permission !== undefined ? { permission } : {}) }
}

/**
 * 按 client 适配返回 session setup 的 mode 相关字段。
 * Devin Desktop 不支持 session modes，改用 config options（mode/model/effort/sandbox）；
 * 其他客户端沿用 v1 的 modes 面（仅 mode）。
 * @param selection - 当前会话选择。
 * @param providers - provider 分组的模型列表。
 * @param efforts - 当前模型支持的思考等级。
 * @param sandboxModes - 可选的 sandbox 模式列表。
 * @param config - 插件配置（读取 `client` 适配标志）。
 */
function sessionSetupExtras(
  selection: SessionSelection,
  presets: readonly PresetEntry[],
  providers: readonly ProviderModels[],
  efforts: readonly EffortOptionValue[],
  sandboxModes: readonly SandboxMode[],
  config: AcpFullConfig,
  permission?: { presets: readonly PermissionPresetEntry[]; current: string },
): { modes: ReturnType<typeof modesFromPresets> } | { configOptions: ReturnType<typeof descriptorsToV1> } {
  if (config.client === 'devin') {
    return { configOptions: descriptorsToV1(sessionConfigDescriptors(selection, presets, providers, efforts, sandboxModes, permission)) }
  }
  return { modes: modesFromPresets(presets, selection.mode) }
}

/** v1 能力声明：与真实实现面对齐。 */
/**
 * v1 能力声明：只声明真正实现的面。
 *
 * `additionalDirectories` 不在此列——ACP 规定声明 `{}` 即表示支持该字段，而 dsh
 * 的会话上下文只有单一 cwd，声明了却忽略会让客户端误以为工作区范围生效。
 * `delete` 同理不声明（日志仅追加）。
 */
const AGENT_CAPABILITIES = {
  loadSession: true,
  promptCapabilities: { image: true, audio: false, embeddedContext: true },
  sessionCapabilities: {
    list: {},
    fork: {},
    resume: {},
    close: {},
  },
}

/** 中立工具内容 → v1 ToolCallContent（diff 直转，text/image 包一层 `{ type:'content', content }`）。 */
async function resolveV1ToolCallContent(content: NeutralContent, attachments: AttachmentStore | undefined): Promise<Record<string, unknown>> {
  if (content.type === 'diff') {
    return await resolveNeutralContent(content, attachments) as Record<string, unknown>
  }
  return { type: 'content', content: await resolveNeutralContent(content, attachments) }
}

/** 中立更新 → v1 SessionUpdate；无对应面的更新返回 null。 */
async function toV1Update(update: NeutralUpdate, attachments: AttachmentStore | undefined): Promise<SessionUpdate | null> {
  switch (update.kind) {
    case 'user_message_chunk':
      return {
        sessionUpdate: 'user_message_chunk',
        messageId: update.messageId,
        content: await resolveNeutralContent(update.content, attachments) as AcpContentBlock,
      }
    case 'agent_message_chunk':
      return {
        sessionUpdate: 'agent_message_chunk',
        messageId: update.messageId,
        content: await resolveNeutralContent(update.content, attachments) as AcpContentBlock,
      }
    case 'agent_thought_chunk':
      return {
        sessionUpdate: 'agent_thought_chunk',
        messageId: update.messageId,
        content: await resolveNeutralContent(update.content, attachments) as AcpContentBlock,
      }
    case 'tool_call': {
      const content = update.content && update.content.length > 0
        ? await Promise.all(update.content.map(c => resolveV1ToolCallContent(c, attachments)))
        : undefined
      return {
        sessionUpdate: 'tool_call',
        toolCallId: update.toolCallId,
        title: update.title,
        kind: update.toolKind,
        status: update.status,
        name: update.name,
        rawInput: update.rawInput,
        ...(update.locations !== undefined && update.locations.length > 0 ? { locations: update.locations } : {}),
        ...(content !== undefined ? {
          content: content as unknown as NonNullable<Extract<SessionUpdate, { sessionUpdate: 'tool_call' }>['content']>,
        } : {}),
      }
    }
    case 'tool_call_update': {
      const content = update.content && update.content.length > 0
        ? await Promise.all(update.content.map(c => resolveV1ToolCallContent(c, attachments)))
        : undefined
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: update.toolCallId,
        status: update.status,
        ...(update.title !== undefined ? { title: update.title } : {}),
        ...(update.toolKind !== undefined ? { kind: update.toolKind } : {}),
        ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
        ...(update.locations !== undefined && update.locations.length > 0 ? { locations: update.locations } : {}),
        ...(content !== undefined ? {
          content: content as unknown as NonNullable<Extract<SessionUpdate, { sessionUpdate: 'tool_call_update' }>['content']>,
        } : {}),
      }
    }
    case 'plan':
      return { sessionUpdate: 'plan', entries: update.entries.map(entry => ({ ...entry })) }
    case 'plan_removed':
      return { sessionUpdate: 'plan_removed', planId: TODO_PLAN_ID }
    case 'current_mode_update':
      return { sessionUpdate: 'current_mode_update', currentModeId: update.modeId }
    case 'session_info_update':
      return { sessionUpdate: 'session_info_update', title: update.title }
    case 'available_commands_update':
      return {
        sessionUpdate: 'available_commands_update',
        availableCommands: update.commands.map(command => ({ name: command.name, description: command.description })),
      }
    case 'state_update':
      return null // v1 没有 state_update
  }
}

/** 把中立更新逐个发给 v1 client。 */
async function emitV1(
  client: AcpClientCall,
  sessionId: SessionIdType,
  updates: readonly NeutralUpdate[],
  attachments: AttachmentStore | undefined,
): Promise<void> {
  for (const update of updates) {
    const wire = await toV1Update(update, attachments)
    if (!wire) continue
    await client.notify('session/update', { sessionId, update: wire })
  }
}

/**
 * 构建 ACP v1 agent app。
 * @param core - 共享连接核心。
 * @param bridge - dsh 桥。
 * @param config - 插件配置。
 * @param attachments - dsh 附件服务。
 * @param logger - 诊断日志。
 * @returns 注册好全部请求/通知处理器的 app。
 */
export function createV1App(
  core: ConnectionCore,
  bridge: DshBridge,
  config: AcpFullConfig,
  attachments: AttachmentStore | undefined,
  logger: (message: string) => void,
): ReturnType<typeof agent> {
  const app = agent()

  app.onRequest('initialize', ({ client }) => {
    core.setProtocolGeneration(1)
    core.activate(client, (sessionId, updates) => emitV1(client, sessionId, updates, attachments))
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: AGENT_CAPABILITIES }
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
    return { sessionId: record.sessionId as AcpSessionId, ...sessionSetupExtras(bridge.refreshSelection(record), presets, providers, efforts, sandboxModes, config, bridge.permissionOption(record.agent.session)) }
  })

  app.onRequest('session/load', async ({ params }) => {
    if (!isAbsolute(params.cwd)) throw new Error(`cwd must be an absolute path: ${params.cwd}`)
    if (params.mcpServers && params.mcpServers.length > 0) {
      logger(`session/load ignored ${params.mcpServers.length} mcpServers (dsh configures MCP servers through its own plugins)`)
    }
    // 先读事件日志以恢复持久化的模型选择（request/header 快照）与 preset。
    const events = await bridge.readSessionEvents(params.sessionId)
    const persisted = bridge.resolvePersistedModel(events)
    const recorded = await bridge.recordedPreset(params.sessionId, events)
    const { selection, presets, providers, efforts, sandboxModes } = await resolveInitialSelection(bridge, config, persisted, recorded)
    const handle = await bridge.resumeSession(params.sessionId, selection.model, recorded)
    // resume 后从会话事件日志解析已持久化的 sandbox 覆写。
    const resumedSandbox = bridge.resolveSandboxMode(handle.agent.session)
    const record = core.register(handle, { ...selection, ...(resumedSandbox !== undefined ? { sandbox: resumedSandbox } : {}) })
    // ACP 协议：session/load MUST replay 整个对话历史（session/update 通知）。
    await core.replay(record, handle.agent.session.snapshotEvents())
    return sessionSetupExtras(bridge.refreshSelection(record), presets, providers, efforts, sandboxModes, config, bridge.permissionOption(record.agent.session))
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
    const [presets, rawEfforts] = await Promise.all([
      bridge.listPresets(),
      bridge.resolveModelReasoning(record.selection.model.provider, record.selection.model.model),
    ])
    const efforts: EffortOptionValue[] = rawEfforts.map(e => ({ value: e.id, name: e.name, ...(e.description !== undefined ? { description: e.description } : {}) }))
    const providers = await bridge.listAllModels()
    return { sessionId: record.sessionId as AcpSessionId, ...sessionSetupExtras(bridge.refreshSelection(record), presets, providers, efforts, sandboxModes, config, bridge.permissionOption(record.agent.session)) }
  })

  app.onRequest('session/list', async () => {
    const listed = await bridge.listSessions()
    const sessions = []
    for (const item of listed) {
      if (item.header.cwd === undefined) continue
      sessions.push({
        sessionId: item.header.id as AcpSessionId,
        cwd: item.header.cwd,
        updatedAt: new Date(item.header.createdAt).toISOString(),
      })
    }
    return { sessions }
  })

  // Not advertised in capabilities (dsh logs are append-only), so ACP expects
  // method_not_found rather than an internal error.
  app.onRequest('session/delete', () => {
    throw RequestError.methodNotFound('session/delete')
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
    // ACP 协议：session/resume MUST NOT replay 对话历史（与 session/load 相反）。
    return sessionSetupExtras(bridge.refreshSelection(record), presets, providers, efforts, sandboxModes, config, bridge.permissionOption(record.agent.session))
  })

  app.onRequest('session/close', async ({ params }) => {
    await core.closeSession(SessionId(params.sessionId))
  })

  app.onRequest('session/prompt', async ({ params }) => {
    const record = core.get(SessionId(params.sessionId))
    if (!record) throw new Error(`unknown session ${params.sessionId}`)
    const message = await acpPromptToUserMessage(params.prompt, attachments)
    const outcome = await core.drive(record, message)
    const total = outcome.inputTokens + outcome.outputTokens
    return {
      stopReason: outcome.stopReason,
      ...(total > 0 ? {
        usage: { totalTokens: total, inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens },
      } : {}),
    }
  })

  app.onRequest('session/set_mode', async ({ params, client }) => {
    const record = core.get(SessionId(params.sessionId))
    if (!record) throw new Error(`unknown session ${params.sessionId}`)
    // 客户端若把 runtime mode 走 set_mode 上报，先翻译成权限预设（不影响 agent preset）。
    if (isClientRuntimeMode(params.modeId)) {
      bridge.applyRuntimeMode(record.agent.session, params.modeId)
      return {}
    }
    // mode 现在是 agent preset id；切换时经 registry.select 重新组合（写
    // agent-preset/selected 日志；已产出的会话会被拒绝）。
    if (params.modeId !== record.selection.mode) {
      await bridge.selectPreset(record, params.modeId)
    }
    await client.notify('session/update', {
      sessionId: record.sessionId,
      update: { sessionUpdate: 'current_mode_update', currentModeId: record.selection.mode },
    })
    return {}
  })

  app.onRequest('session/set_config_option', async ({ params }) => {
    if (config.client !== 'devin') {
      throw new Error('session config options are not supported by dsh')
    }
    const record = core.get(SessionId(params.sessionId))
    if (!record) throw new Error(`unknown session ${params.sessionId}`)
    // permission 预设走自己的写路径（一次写 sandbox + approval 两个旋钮）。
    // 它与独立 sandbox 选项写同一份旋钮状态：写完后必须重新解析 selection，
    // 否则同一响应里的 sandbox 选项回报的是写之前的值。
    if (params.configId === PERMISSION_CONFIG_ID) {
      if (typeof params.value !== 'string') throw new Error('permission preset requires a string value')
      bridge.setPermissionPreset(record.agent.session, params.value)
      const [presetsAfter, providersAfter, effortsAfter] = await Promise.all([
        bridge.listPresets(),
        bridge.listAllModels(),
        bridge.resolveModelReasoning(record.selection.model.provider, record.selection.model.model),
      ])
      const effortValues: EffortOptionValue[] = effortsAfter.map(e => ({ value: e.id, name: e.name, ...(e.description !== undefined ? { description: e.description } : {}) }))
      return { configOptions: descriptorsToV1(sessionConfigDescriptors(bridge.refreshSelection(record), presetsAfter, providersAfter, effortValues, bridge.sandboxModes(), bridge.permissionOption(record.agent.session))) }
    }
    const next = applyConfigOption(bridge.refreshSelection(record), params.configId, params.value)
    if (next === null) throw new Error(`unsupported config option ${params.configId} or value ${String(params.value)}`)
    // mode 切换：经 registry.select 重新组合（写 agent-preset/selected 日志；已产出
    // 的会话会被拒绝）。selectPreset 同时把实际生效的 id 写回 record.selection。
    if (params.configId === MODE_CONFIG_ID && next.mode !== record.selection.mode) {
      await bridge.selectPreset(record, next.mode)
    }
    // sandbox 切换：追加 sandbox/mode 事件到会话日志。写失败必须让客户端看到错误。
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
    return { configOptions: descriptorsToV1(sessionConfigDescriptors(bridge.refreshSelection(record), presets, providers, efforts, bridge.sandboxModes(), bridge.permissionOption(record.agent.session))) }
  })

  // ACP: a method the agent does not advertise must answer -32601, not a generic
  // internal error — clients treat -32603 as a server fault rather than an
  // unsupported surface.
  app.onRequest('authenticate', () => {
    throw RequestError.methodNotFound('authenticate')
  })

  app.onRequest('providers/list', () => ({ providers: bridge.listProviders() }))

  app.onRequest('providers/set', () => {
    throw RequestError.methodNotFound('providers/set')
  })

  app.onRequest('providers/disable', () => {
    throw RequestError.methodNotFound('providers/disable')
  })

  app.onRequest('logout', () => {
    throw RequestError.methodNotFound('logout')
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
