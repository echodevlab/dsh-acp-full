/** dsh 会话/agent 生命周期桥。@module dsh-acp-full/server/bridge */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle, CreateAgentOptions, ResumeAgentOptions } from '@deepseek-ai/dsh-agent'
import { SessionId, foldRequestHeader } from '@deepseek-ai/dsh-session'
import type { EpochHeader, Session, SessionEvent, SessionHeader, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { SANDBOX_MODES, setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import type { PermissionPresetService } from '@deepseek-ai/dsh-permission-presets'
import type { AgentPresetRegistry } from '@deepseek-ai/dsh-agent-preset-registry'
import type { SessionRecord } from './core.ts'
import type { PermissionPresetEntry } from './config-options.ts'
import type { SessionSelection } from './config-options.ts'
import type { AcpFullConfig, ClientRuntimeMode } from '../types.ts'
import type { ModelSelection } from './config-options.ts'

export interface NewSessionSpec {
  cwd: string
  /** 已解析的模型选择；注入 agent 创建的 agentOptions，使子代理可继承。 */
  model?: ModelSelection
  /** 要组合的 agent preset id；未给时由 preset registry 的默认值决定。 */
  preset?: string
  seed?: readonly SessionEvent[]
  parentSession?: SessionIdType
}

/** 一个 provider 下的模型条目（config option 用）。 */
export interface ProviderModels {
  providerId: string
  providerName: string
  models: { id: string; name: string; description?: string }[]
}

/** 会话列表条目（标题需读事件日志，由调用方按需解析）。 */
export interface ListedSession {
  header: SessionHeader
  live: boolean
  persisted: boolean
}

/**
 * 把 ACP 会话操作映射到 dsh 的 AgentRegistry / SessionStore / session-query。
 * 会话删除在 dsh 不受支持（日志仅追加），由协议层拒绝。
 */
export class DshBridge {
  constructor(
    private readonly ctx: Context,
    private readonly config: AcpFullConfig,
  ) {}

  /** 把插件配置与已解析的会话模型转成 dsh AgentOptions。 */
  private agentOptions(model?: ModelSelection): { provider?: string; model?: string; maxTokens?: number } {
    // 会话级已解析模型优先（已含 config 覆写），缺省回退部署级 config。
    return {
      ...(model !== undefined
        ? { provider: model.provider, model: model.model }
        : {
            ...(this.config.provider !== undefined ? { provider: this.config.provider } : {}),
            ...(this.config.model !== undefined ? { model: this.config.model } : {}),
          }),
      ...(this.config.maxTokens !== undefined ? { maxTokens: this.config.maxTokens } : {}),
    }
  }

  /**
   * 创建全新 live agent 会话（可选 preset 组合、fork seed 与父会话谱系）。
   *
   * preset 必须在这里（unpublished setup 内）组合，而不是建好 agent 之后再挂：
   * 组合失败要回滚整个创建，`meta.agentPreset` 也要在 session 边界快照 meta 之前
   * 就定下来，否则会话头里没有组合事实，恢复时会退回宿主组合。
   * @param spec - cwd、preset、seed 事件与可选 parentSession。
   * @returns 拥有会话的 agent 句柄。
   */
  async createSession(spec: NewSessionSpec): Promise<AgentHandle> {
    const sessionId = SessionId(`acp-${randomUUID()}`)
    const preset = await this.presetMount(spec.preset)
    const options: CreateAgentOptions = {
      sessionId,
      meta: {
        cwd: spec.cwd,
        ...(spec.parentSession !== undefined ? { parentSession: spec.parentSession } : {}),
        ...(preset !== undefined ? { agentPreset: preset.id } : {}),
      },
      ...(spec.seed !== undefined && spec.seed.length > 0 ? { seed: spec.seed } : {}),
      agentOptions: this.agentOptions(spec.model),
      ...(preset !== undefined ? { setup: preset.setup } : {}),
    }
    return await this.ctx.agents.create(options)
  }

  /**
   * 从持久化日志恢复 live agent，并重新组合它记录的 preset。
   *
   * 组合必须与创建时一致：历史里的工具调用只在新组合下可解释。id 取自日志
   * （会话可能在 blank 期切换过），日志没记录时才用部署默认。
   * @param sessionId - 已持久化会话 id。
   * @param model - 已解析的模型选择；注入 agentOptions 使子代理可继承。
   * @param recordedPreset - 日志里的 preset id（可选；缺省用部署默认）。
   * @returns 恢复后的 agent 句柄。
   */
  async resumeSession(sessionId: string, model?: ModelSelection, recordedPreset?: string): Promise<AgentHandle> {
    const preset = await this.presetMount(recordedPreset)
    const options: ResumeAgentOptions = {
      resumeSessionId: SessionId(sessionId),
      agentOptions: this.agentOptions(model),
      ...(preset !== undefined ? { setup: preset.setup } : {}),
    }
    return await this.ctx.agents.resume(options)
  }

  /**
   * 解析并准备一次 preset 组合。
   *
   * 没有 preset registry 或未声明任何 preset 的部署（例如只用 `dsh-base` 的最小
   * profile）组合不了 preset：此时返回 `undefined`，会话沿用宿主组合。
   * @param requested - 请求的 preset id；缺省时用 registry 的默认值。
   * @returns 会话头上要记录的 id 与 setup 回调，或 `undefined`（无可用 preset）。
   */
  private async presetMount(requested?: string): Promise<{ id: string; setup: (agentCtx: Context) => Promise<void> } | undefined> {
    const presets = this.ctx.get('agentPresets') as AgentPresetRegistry | undefined
    if (presets === undefined) return undefined
    const listed = await presets.list()
    if (listed.length === 0) return undefined
    const resolved = await presets.resolve(requested)
    return {
      id: resolved.id,
      setup: async (agentCtx: Context) => { await presets.mount(agentCtx, resolved.id) },
    }
  }

  /**
   * 读一个会话的完整事件日志（live 优先，回退持久化查询）。
   * @param sessionId - 会话 id。
   * @returns 该会话的完整事件序列。
   */
  async readSessionEvents(sessionId: string): Promise<readonly SessionEvent[]> {
    const live = this.ctx.sessions.get(SessionId(sessionId))
    // dsh 0.2 弃用了同步事件读取（`session.events`），`snapshotEvents()` 是完整的
    // 不可变快照——比 `ownEvents()` 更合适，因为 fork/回放需要含继承前缀的规范历史。
    if (live) return live.snapshotEvents()
    const query = this.ctx.get('session-query') as SessionQueryEngine | undefined
    if (query) {
      const log = await query.readSession(SessionId(sessionId))
      return log.events
    }
    throw new Error(`session ${sessionId} not found`)
  }

  /**
   * 列出会话（live + 持久化）。
   * @returns 头部与存在性标记。
   */
  async listSessions(): Promise<ListedSession[]> {
    const query = this.ctx.get('session-query') as SessionQueryEngine | undefined
    if (query) {
      const records = await query.listSessions()
      return records.map(record => ({ header: record.header, live: record.live, persisted: record.persisted }))
    }
    return this.ctx.sessions.list().map(session => ({ header: session.header, live: true, persisted: false }))
  }

  /**
   * 读一个会话的标题（`session/list` 用）。
   *
   * 优先顺序：session-query 的标题折叠（live + 持久化统一视图），回退到直接读
   * 事件日志。ACP 的 `SessionInfo.title` 是可选字段，取不到就不上报。
   * @param sessionId - 会话 id。
   * @returns 标题，或 undefined。
   */
  async sessionTitle(sessionId: string): Promise<string | undefined> {
    const query = this.ctx.get('session-query') as
      | { readTitle?: (id: SessionIdType) => Promise<{ title?: string } | undefined> }
      | undefined
    if (query?.readTitle) {
      try {
        const snapshot = await query.readTitle(SessionId(sessionId))
        if (typeof snapshot?.title === 'string' && snapshot.title.length > 0) return snapshot.title
      } catch {
        // 回退到事件日志
      }
    }
    try {
      return this.titleFrom(await this.readSessionEvents(sessionId))
    } catch {
      return undefined
    }
  }

  /**
   * 从事件日志读会话标题（最后一个 `session/title`）。
   * @param events - 会话事件日志。
   * @returns 标题或 undefined。
   */
  titleFrom(events: readonly SessionEvent[]): string | undefined {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type === 'session/title') {
        const data = event.data as { title?: unknown }
        if (typeof data.title === 'string') return data.title
      }
    }
    return undefined
  }

  /**
   * 从事件日志重建最后一次模型请求的持久化选择（provider/model/effort）。
   * dsh 把每次模型请求的 `LlmCallConfig` 写进 `request/header` 事件；
   * `foldRequestHeader` 取最新快照，由此恢复 resume/load 时应继承的模型与思考等级。
   * @param events - 会话事件日志。
   * @returns 持久化的模型选择，或 undefined（日志无 request/header）。
   */
  resolvePersistedModel(events: readonly SessionEvent[]): { model: ModelSelection; effort?: string } | undefined {
    const header: EpochHeader | undefined = foldRequestHeader(events)
    if (header === undefined) return undefined
    const { provider, model, reasoningEffort } = header.config
    if (typeof provider !== 'string' || typeof model !== 'string') return undefined
    return {
      model: { provider, model },
      ...(reasoningEffort !== undefined ? { effort: reasoningEffort } : {}),
    }
  }

  /**
   * fork 用的平衡前缀：最后一个 `turn/end`（含）之前的事件。
   * @param events - 父会话事件日志。
   * @returns 可作为子会话 seed 的事件切片。
   */
  forkSeed(events: readonly SessionEvent[]): readonly SessionEvent[] {
    let boundary = -1
    for (let i = 0; i < events.length; i++) {
      if (events[i]?.type === 'turn/end') boundary = i
    }
    return events.slice(0, boundary + 1)
  }

  /**
   * 列出 dsh LLM provider 路由。
   *
   * ACP 的 `ProviderInfo` 只有 providerId/supported/required/current 四个字段，没有
   * `name`；多塞一个字段会被 SDK 的严格 schema 判为非法载荷。显示名由客户端按 id
   * 自行渲染，因此这里不把 dsh 的显示名带进 wire。
   * @returns ACP provider 条目；dsh 不暴露 wire 协议，故 supported 为空、provider 均为必需。
   */
  listProviders(): { providerId: string; supported: string[]; required: boolean }[] {
    const llm = this.ctx.get('llm') as { listProviders?: () => { id: string; name: string }[] } | undefined
    if (!llm?.listProviders) return []
    return llm.listProviders().map(provider => ({
      providerId: provider.id,
      supported: [],
      required: true,
    }))
  }

  /**
   * 列出所有 provider 的所有模型，供 model config option 使用。
   * 遍历 `listProviders()` 后对每个 provider 调 `listModels()`；任一失败则该 provider 贡献空列表。
   * @returns provider 分组的模型列表。
   */
  async listAllModels(): Promise<ProviderModels[]> {
    const llm = this.ctx.get('llm') as {
      listProviders?: () => { id: string; name: string }[]
      listModels?: (provider: string) => Promise<{ id: string; name: string; description?: string }[]>
    } | undefined
    if (!llm?.listProviders || !llm.listModels) return []
    const providers = llm.listProviders()
    const result: ProviderModels[] = []
    for (const provider of providers) {
      try {
        const models = await llm.listModels(provider.id)
        result.push({ providerId: provider.id, providerName: provider.name, models })
      } catch {
        // provider 不可达时贡献空列表，不阻断其他 provider
      }
    }
    return result
  }

  /**
   * 解析一个 provider/model 的可选思考等级（reasoning efforts）。
   * @returns effort id 与名称列表；无 reasoning 能力时返回空。
   */
  async resolveModelReasoning(provider: string, model: string): Promise<{ id: string; name: string; description?: string }[]> {
    const llm = this.ctx.get('llm') as {
      resolveModelInfo?: (provider: string, model: string) => Promise<{ reasoning?: { efforts: { id: string; name: string; description?: string }[] } }>
    } | undefined
    if (!llm?.resolveModelInfo) return []
    try {
      const info = await llm.resolveModelInfo(provider, model)
      return info.reasoning?.efforts ?? []
    } catch {
      return []
    }
  }

  /**
   * 一个 agent preset 条目（config option 用）。
   *
   * dsh 0.2 的 `ctx.agentPresets` 由 `dsh-agent-preset-registry` 提供；`AgentPreset`
   * 额外携带 `broken`（组合失败的原因）。只暴露可用的 preset——把一个装不起来的
   * preset 放进 mode 选择器只会让客户端切换后失败。
   * @returns 可用的 preset id、显示名与描述。
   */
  async listPresets(): Promise<{ id: string; name: string; description?: string }[]> {
    const presets = this.ctx.get('agentPresets') as AgentPresetRegistry | undefined
    if (presets === undefined) return []
    try {
      const listed = await presets.list()
      return listed
        .filter(preset => preset.broken === undefined)
        .map(preset => ({
          id: preset.id,
          name: preset.name ?? preset.id,
          ...(preset.description !== undefined ? { description: preset.description } : {}),
        }))
    } catch {
      return []
    }
  }

  /**
   * 读会话日志里记录的 preset id（最后一次 `agent-preset/selected`，否则会话头）。
   *
   * 恢复必须按日志而不是只按会话头：header 是创建事实，blank 期切换过 preset 的
   * 会话，后续 turn 是在新组合下产生的。header 从 live store 或 session-query 取，
   * 都取不到时只看事件日志。
   * @param sessionId - 会话 id。
   * @param events - 该会话的完整事件日志。
   * @returns 生效的 preset id，或 undefined（会话没记录 preset）。
   */
  async recordedPreset(sessionId: string, events: readonly SessionEvent[]): Promise<string | undefined> {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event?.type === 'agent-preset/selected') {
        const agentPreset = (event.data as { agentPreset?: unknown }).agentPreset
        if (typeof agentPreset === 'string') return agentPreset
      }
    }
    const live = this.ctx.sessions.get(SessionId(sessionId))
    if (live?.header.agentPreset !== undefined) return live.header.agentPreset
    const query = this.ctx.get('session-query') as SessionQueryEngine | undefined
    if (query === undefined) return undefined
    try {
      const log = await query.readSession(SessionId(sessionId))
      return log.session.agentPreset
    } catch {
      // 只读宿主 meta 失败不阻断恢复：preset 缺省回到部署默认。
      return undefined
    }
  }

  /**
   * 动态切换一个 agent 的 preset（mode）。
   *
   * 走 registry 的 `select`：它校验 blank 约束、重新组合、并把
   * `agent-preset/selected` 事件写进会话日志（模型可见 ⟺ 已记录——preset 决定工具
   * schema 与 prompt section）。已有产出的会话切换会被 registry 拒绝，这正是要的：
   * 半途换工具会留下新组合无法解释的历史调用。
   * @param record - 目标会话记录。
   * @param presetId - 目标 preset id。
   * @returns 实际生效的 preset id。
   * @throws 无 preset registry、preset 不存在或会话已开始（错误文本直接可见）。
   */
  async selectPreset(record: SessionRecord, presetId: string): Promise<string> {
    const presets = this.ctx.get('agentPresets') as AgentPresetRegistry | undefined
    if (presets === undefined) throw new Error('agent presets service is not available; cannot switch mode')
    const applied = await presets.select(record.agent, presetId)
    // 切换后 agent 的 ctx 已挂到新组合上；子代理继承的 agent.options 不受影响，
    // 但 selection.mode 必须跟着走，否则 config option 会回报旧值。
    record.selection = { ...record.selection, mode: applied }
    return applied
  }

  /**
   * 读取权限预设：进程级可选项与会话当前生效值。
   *
   * dsh 的 `permissionPresets` 把 sandbox 与 approval 打包成一次选择；未组合该服务
   * 时返回 undefined。`current` 可能是 `custom`（旋钮组合不匹配任何预设）——它可用于
   * 展示，但不可作为切换目标。sandbox 旋钮本身另由 {@link SANDBOX_CONFIG_ID}
   * 这一独立选项公布，两者写同一份状态（见 {@link permissionOption}）。
   * @param session - 目标会话。
   * @returns 可选项与当前值，或 undefined（无该服务）。
   */
  permissionPresets(session: Session): { presets: readonly PermissionPresetEntry[]; current: string } | undefined {
    const service = this.ctx.get('permissionPresets') as PermissionPresetService | undefined
    if (!service) return undefined
    try {
      const catalog = service.catalog()
      return {
        presets: catalog.options.map(option => ({
          value: option.value,
          name: option.name,
          ...(option.description !== undefined ? { description: option.description } : {}),
        })),
        current: service.current(session),
      }
    } catch {
      return undefined
    }
  }

  /**
   * 切换权限预设：一次写入 sandbox 与 approval 两个旋钮事件。
   * @param session - 目标会话。
   * @param preset - 目标预设名。
   * @throws 无该服务或预设不可用时。
   */
  setPermissionPreset(session: Session, preset: string): void {
    const service = this.ctx.get('permissionPresets') as PermissionPresetService | undefined
    if (!service) throw new Error('permission presets service is not available; cannot switch permission')
    service.set(session, preset)
  }

  /**
   * 按客户端 runtime mode 应用映射的权限预设。
   *
   * 客户端（如 T3 Code）自己已有审批档位；再让用户在 ACP 面板里选一次权限是重复的。
   * 配置了 {@link AcpFullConfig.runtimeModePresets} 后，把档位翻译成预设并写入会话，
   * 使两侧语义对齐。未映射的档位不干预当前权限。
   * @param session - 目标会话。
   * @param mode - 客户端上报的 runtime mode。
   * @returns 实际应用的预设名，或 undefined（未映射/无预设服务/切换失败）。
   */
  applyRuntimeMode(session: Session, mode: ClientRuntimeMode): string | undefined {
    const preset = this.config.runtimeModePresets?.[mode]
    if (preset === undefined) return undefined
    try {
      this.setPermissionPreset(session, preset)
      return preset
    } catch {
      // 预设不可用（服务缺失或部署未声明该预设）时不阻断 prompt：保持会话当前权限。
      return undefined
    }
  }

  /**
   * 是否向客户端暴露 `permission` config option。
   * 配置了 runtime mode 映射并显式关闭时，权限预设完全不公布（sandbox 选项仍在，
   * 因为它是旋钮级选择而不是打包选择器）。
   */
  exposesPermissionOption(): boolean {
    return this.config.exposePermissionOption !== false
  }

  /**
   * 读取一个会话当前**应当公布**的权限预设（可选）。
   *
   * 把两个约束收在一处：部署可用 `exposePermissionOption: false` 关掉打包选择器；
   * 未组合 `permissionPresets` 时也没有预设可列。无论哪种情况，独立的 sandbox 选项
   * 都仍然公布——选项面由 {@link sessionConfigDescriptors} 统一决定。
   * @param session - 目标会话。
   * @returns 可选项与当前值，或 undefined（不公布）。
   */
  permissionOption(session: Session): { presets: readonly PermissionPresetEntry[]; current: string } | undefined {
    if (!this.exposesPermissionOption()) return undefined
    return this.permissionPresets(session)
  }

  /** 全部可选的 sandbox 模式（config option 用）。 */
  sandboxModes(): readonly SandboxMode[] {
    return SANDBOX_MODES
  }

  /**
   * 读取一个会话当前生效的 sandbox 模式：会话覆写优先，否则部署默认。
   * 无 sandbox-policy 服务时返回 undefined（sandbox 不可用）。
   * @param session - 目标会话。
   * @returns 当前生效的 sandbox 模式，或 undefined。
   */
  resolveSandboxMode(session: Session): SandboxMode | undefined {
    const policy = this.ctx.get('sandboxPolicy') as SandboxPolicyService | undefined
    if (!policy) return undefined
    return policy.resolve({ session }).mode
  }

  /**
   * 从会话日志重读选择里可变的旋钮字段（sandbox）并写回记录。
   *
   * permission 预设与独立的 sandbox 选项写的是同一份旋钮状态，任一侧被切换后
   * `record.selection.sandbox` 都会过期。config option 必须公布**实际生效**的值，
   * 写路径也必须拿实际值做比较（否则会跳过一次真正需要的写入）。
   * @param record - 目标会话记录。
   * @returns 刷新后的选择（无 sandbox 服务时 sans 该字段）。
   */
  refreshSelection(record: SessionRecord): SessionSelection {
    const sandbox = this.resolveSandboxMode(record.agent.session) ?? record.selection.sandbox
    record.selection = { ...record.selection, ...(sandbox !== undefined ? { sandbox } : {}) }
    return record.selection
  }

  /**
   * 读取部署默认 sandbox 模式（无会话时用）。
   * 无 sandbox-policy 服务时返回 undefined。
   */
  defaultSandboxMode(): SandboxMode | undefined {
    const policy = this.ctx.get('sandboxPolicy') as SandboxPolicyService | undefined
    return policy?.defaultMode
  }

  /**
   * 切换一个会话的 sandbox 模式：追加 `sandbox/mode` 事件到会话日志。
   * 无 sandbox-policy 服务时抛错（sandbox 不可用）。
   * @param session - 目标会话。
   * @param mode - 目标 sandbox 模式。
   */
  setSandboxMode(session: Session, mode: SandboxMode): void {
    const policy = this.ctx.get('sandboxPolicy') as SandboxPolicyService | undefined
    if (!policy) throw new Error('sandbox policy service is not available; cannot switch sandbox mode')
    setSandboxMode(session, mode)
  }
}
