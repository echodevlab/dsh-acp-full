/** 连接核心：会话注册表、事件接线、权限桥、turn 结算与连接清理。@module dsh-acp-full/server/core */

import type { StopReason, ToolKind } from '@agentclientprotocol/sdk'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import type { Session, SessionEvent, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import type { ToolCallView, ToolResultView, ToolsService } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type { SessionSelection } from './config-options.ts'
import { assistantMessageId, mapSessionEvent, parseToolArguments, stopReasonFor, toolKindFor, type NeutralUpdate } from './mapping.ts'

/** 与版本无关的 client 调用面（v1/v2 AgentContext 均满足）。 */
export interface AcpClientCall {
  request(method: string, params?: unknown): Promise<unknown>
  notify(method: string, params?: unknown): Promise<void>
}

/** 把中立更新发到 client 的传输函数（版本相关，由 v1/v2 层注入）。 */
export type EmitFn = (sessionId: SessionIdType, updates: readonly NeutralUpdate[]) => Promise<void>

/**
 * 连接协商出的 ACP 协议代：`session/request_permission` 的 wire 结构按代切换。
 * v1 用 `toolCall` 顶层字段；v2 draft 用 `title` + `subject.toolCall`。
 */
export type ProtocolGeneration = 1 | 2

export interface ToolCallCacheEntry {
  name: string
  args: unknown
  title?: string
  kind?: ToolKind
}

export interface SessionRecord {
  sessionId: SessionIdType
  agent: Agent
  handle: AgentHandle
  inflight: Inflight | null
  selection: SessionSelection
  /** agent/request waterfall disposer，closeSession 时释放。 */
  disposeRequestHook: (() => void) | null
  usage: { input: number; output: number }
  /**
   * 当前 drive 的用户消息 id；该消息的 `user/message` 事件回显被抑制
   * （客户端发 prompt 时已自行显示，回显会导致重复）。turn 结束后清除。
   */
  suppressUserMessageId: string | null
  /** 按 callId 暂存已开始的工具调用（供 result presenter 与审批窗口对齐 title/kind）。 */
  toolCalls: Map<string, ToolCallCacheEntry>
}

export interface Inflight {
  resolve: (stopReason: StopReason) => void
  reject: (error: unknown) => void
}

export interface PromptOutcome {
  stopReason: StopReason
  inputTokens: number
  outputTokens: number
}

/** `accept()` 的返回：先响应客户端，再等 turn 结算。 */
export interface AcceptedPrompt {
  completion: Promise<PromptOutcome>
}

/** dsh 的 StopReason 是 merge-extensible union，这里只约束已实现的字面量。 */
type PromptOutcomeDefaultless = PromptOutcome

/**
 * 从环境变量或 Intl 解析当前运行时语言标签（如 `zh-CN`）。
 */
function resolveLocaleTag(): string {
  const env = process.env.LC_ALL ?? process.env.LC_MESSAGES ?? process.env.LANG
  if (env !== undefined) {
    const cleaned = env.split('.')[0]?.trim() ?? ''
    if (cleaned.length > 0 && cleaned !== 'C' && cleaned !== 'POSIX') {
      return cleaned.replaceAll('_', '-')
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().locale
}

/** 从本地化映射中按语言标签挑出非空文本（完整标签 → 主语言 → `en` → 首个非空值）。 */
function pickDisplayReason(displayReason: Record<string, string>, locale: string): string | undefined {
  const entries = new Map<string, string>()
  for (const [key, value] of Object.entries(displayReason)) {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) entries.set(key.toLowerCase(), trimmed)
    }
  }
  if (entries.size === 0) return undefined
  const normalized = locale.trim().toLowerCase().replaceAll('_', '-')
  const primary = normalized.split('-')[0] ?? ''
  for (const candidate of [normalized, primary, 'en']) {
    if (candidate.length === 0) continue
    const match = entries.get(candidate)
    if (match !== undefined) return match
  }
  return entries.values().next().value
}

/**
 * 从审批请求中解析展示给用户的理由文本。
 * 优先取与语言匹配的 `displayReason`（回退 `en`），缺省取 `reason`。
 * @param req - dsh 审批请求。
 * @param locale - 可选 BCP-47 语言标签（测试用，缺省读当前运行时 locale）。
 * @returns 非空理由文本，或 undefined。
 */
export function approvalReason(req: Pick<ApprovalRequest, 'reason' | 'displayReason'>, locale = resolveLocaleTag()): string | undefined {
  if (req.displayReason !== undefined) {
    const localized = pickDisplayReason(req.displayReason, locale)
    if (localized !== undefined) return localized
  }
  if (typeof req.reason === 'string') {
    const trimmed = req.reason.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

/**
 * 单个 ACP 连接的核心状态与接线。
 * initialize 时经 {@link activate} 绑定 client 与传输；事件监听按会话归属过滤。
 */
export class ConnectionCore {
  readonly sessions = new Map<SessionIdType, SessionRecord>()
  /** 每个活跃流尝试的 turn/step，由 start 帧填充、end 帧清除。 */
  private readonly streamPositions = new Map<string, { turn: number; step: number }>()
  private activeClient: AcpClientCall | null = null
  private emitFn: EmitFn | null = null
  private protocolGeneration: ProtocolGeneration = 1
  private disposers: (() => void)[] = []
  private closed = false

  constructor(
    private readonly ctx: Context,
    private readonly logger: (message: string) => void,
  ) {}

  /**
   * 连接初始化时调用一次：绑定 client 与传输并开始事件接线。
   * @param client - 该连接的 client 调用面。
   * @param emit - 版本相关的中立更新传输。
   */
  activate(client: AcpClientCall, emit: EmitFn): void {
    if (this.activeClient) return
    this.activeClient = client
    this.emitFn = emit
    this.disposers.push(this.ctx.on('session/event', (session, event) => void this.onSessionEvent(session, event)))
    this.disposers.push(this.ctx.on('agent/status', ({ agent, status }) => void this.onAgentStatus(agent, status)))
    this.disposers.push(this.ctx.on('agent/error', payload => this.onAgentError(payload.agent, payload.error)))
    // 实时流：`agent/assistant-stream` 是进程内逐帧发布（start/chunk/end），
    // 而 `session/event` 的 assistant/message 是**结算后**的持久化事件。
    // 只订阅前者产生增量，避免同一段文本被发两次。
    this.disposers.push(this.ctx.on('agent/assistant-stream', payload => void this.onAssistantStream(payload.agent, payload.frame)))
  }

  /**
   * 设置该连接的协议代（由 v1/v2 层在 initialize 时声明）。
   * 决定 `session/request_permission` 的 wire 结构：v2 draft 的 schema 不接受
   * v1 的顶层 `toolCall`，混用会让客户端拒绝该请求、审批落空。
   * @param generation - 协商出的协议代。
   */
  setProtocolGeneration(generation: ProtocolGeneration): void {
    this.protocolGeneration = generation
  }

  /**
   * 注册一个 agent 句柄为受管会话，并把当前 model/effort 选择落到 agent 上。
   *
   * dsh 0.2 起，模型选择是 agent 拥有的**持久**状态：`agent.model.select()` 会把
   * `provider`/`model`/`effort` 作为一个完整选择记录进会话日志，step preparation
   * 之后再改 `agent/request` 的 `reasoningEffort` 会被拒绝（"proposed reasoning
   * effort after step preparation fixed ..."）。因此这里用官方写路径，而不是
   * 在 `agent/request` waterfall 里改写请求。
   * @param handle - 创建/恢复得到的 agent 句柄。
   * @param selection - 初始会话选择（mode/model/effort）。
   * @returns 该会话的记录。
   */
  register(handle: AgentHandle, selection: SessionSelection): SessionRecord {
    const record: SessionRecord = {
      sessionId: handle.agent.session.id,
      agent: handle.agent,
      handle,
      inflight: null,
      selection,
      disposeRequestHook: null,
      usage: { input: 0, output: 0 },
      suppressUserMessageId: null,
      toolCalls: new Map(),
    }
    this.applyModelSelection(record, selection)
    this.sessions.set(record.sessionId, record)
    return record
  }

  /**
   * 把 selection 的模型与思考等级写到 agent 的持久模型选择上。
   *
   * 必须包含 provider/model：只写 effort 会被判为不完整的选择。没有 effort 时
   * 显式不传，让适配器用自身默认值（`select` 不会继承上一次的 effort）。
   * @param record - 目标会话记录。
   * @param selection - 要落地的新选择。
   */
  private applyModelSelection(record: SessionRecord, selection: SessionSelection): void {
    const model = record.agent.model
    if (model === undefined) return
    model.select({
      provider: selection.model.provider,
      model: selection.model.model,
      ...(selection.effort !== undefined ? { reasoningEffort: selection.effort as ReasoningEffortId } : {}),
    })
  }

  /**
   * 更新会话选择并同步到 agent 的模型选择。
   *
   * config option 切换（model/effort）都走这里，保证磁盘上的选择、下一步请求、
   * 以及子代理继承的 `agent.options` 三者一致。
   * @param record - 目标会话记录。
   * @param selection - 新的会话选择。
   */
  updateSelection(record: SessionRecord, selection: SessionSelection): void {
    record.selection = selection
    this.applyModelSelection(record, selection)
    this.syncAgentModel(record)
  }

  /** 按 id 查会话记录。 */
  get(id: SessionIdType): SessionRecord | undefined {
    return this.sessions.get(id)
  }

  /**
   * 把 agent.options 同步为当前 selection 的模型，使子代理（经
   * resolveChildAgentOptions 读 parent.options）继承切换后的模型而非创建时的初始模型。
   * agent.options 引用不可变但属性可变（AgentOptions 无 readonly 属性），直接赋值即可。
   * @param record - 已更新 selection 的会话记录。
   */
  syncAgentModel(record: SessionRecord): void {
    record.agent.options.provider = record.selection.model.provider
    record.agent.options.model = record.selection.model.model
  }

  /**
   * 重放一个会话的既有事件（resume 后回放历史给 client）。
   * @param record - 目标会话记录。
   * @param events - 已提交的完整事件日志。
   */
  async replay(record: SessionRecord, events: readonly SessionEvent[]): Promise<void> {
    for (const event of events) {
      if (event.type === 'assistant/message') {
        const usage = event.data.usage
        if (usage) {
          record.usage.input += usage.inputTokens
          record.usage.output += usage.outputTokens
        }
      }
      // 回放历史：实时流已经过去，只能从持久化事件里展开增量。
      const updates = this.mapEventForRecord(record, event, true)
      if (updates.length === 0) continue
      await this.emit(record.sessionId, updates)
    }
  }

  /**
   * 接受一个 prompt 并立即返回结算句柄，不等待 turn 完成。
   *
   * ACP v2 的 `session/prompt` 响应只表示"已接受"，完成状态经 `state_update`
   * 传达，所以协议层必须先响应再继续驱动。v1 需要 `stopReason`，则 await
   * 返回的 {@link AcceptedPrompt.completion}。
   * @param record - 目标会话记录。
   * @param message - 已转换的用户消息。
   * @returns 结算句柄；await 它得到停止原因与 token 增量。
   */
  accept(record: SessionRecord, message: UserMessage): AcceptedPrompt {
    if (record.inflight) throw new Error('session already has a prompt in flight')
    const beforeInput = record.usage.input
    const beforeOutput = record.usage.output
    // 抑制当前 prompt 用户消息的回显：客户端发 prompt 时已自行显示，
    // dsh 产生的 user/message 事件再回显会导致重复。turn 结束后清除。
    record.suppressUserMessageId = message.id
    const completion = new Promise<PromptOutcomeDefaultless>((resolve, reject) => {
      record.inflight = {
        resolve: (stopReason: StopReason) => {
          record.suppressUserMessageId = null
          resolve({
            stopReason,
            inputTokens: record.usage.input - beforeInput,
            outputTokens: record.usage.output - beforeOutput,
          })
        },
        reject: (error: unknown) => {
          record.suppressUserMessageId = null
          reject(error)
        },
      }
      record.agent.followup(message)
    })
    return { completion }
  }

  /**
   * 运行一个 prompt 直到 turn 结算。
   *
   * v1 的语义：`session/prompt` 响应携带 `stopReason`，因此必须等结算。
   * @param record - 目标会话记录。
   * @param message - 已转换的用户消息。
   * @returns 停止原因与本 turn 的 token 增量。
   */
  async drive(record: SessionRecord, message: UserMessage): Promise<PromptOutcome> {
    return await this.accept(record, message).completion
  }

  /** 取消当前 inflight prompt（用户取消）。 */
  cancel(record: SessionRecord): void {
    record.agent.cancel({ kind: 'user' })
  }

  /**
   * 关闭一个会话：结算 inflight、dispose agent（会话日志仍持久化）。
   * @param id - 会话 id。
   */
  async closeSession(id: SessionIdType): Promise<void> {
    const record = this.sessions.get(id)
    if (!record) return
    this.sessions.delete(id)
    if (record.inflight) {
      const inflight = record.inflight
      record.inflight = null
      inflight.reject(new Error('session closed'))
    }
    record.disposeRequestHook?.()
    record.toolCalls?.clear()
    await record.handle.dispose()
  }

  /** 连接关闭清理：断开事件订阅并关掉所有会话。 */
  async quiesce(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const dispose of this.disposers.splice(0)) dispose()
    this.activeClient = null
    this.emitFn = null
    for (const id of this.sessions.keys()) {
      await this.closeSession(id)
    }
  }

  /**
   * 权限瀑布：把 dsh approval 请求桥给 ACP 客户端。
   * 无活跃连接或请求不属于本连接时委托给下一级 answerer。
   * @param req - dsh 审批请求。
   * @param next - 瀑布后继。
   * @returns dsh 审批结果。
   */
  async onApproval(req: ApprovalRequest, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> {
    if (this.closed || !this.activeClient) return next()
    const record = this.recordFor(req.agent)
    if (!record) return next()
    const client = this.activeClient
    try {
      const response = await client.request('session/request_permission', {
        ...this.permissionRequest(record, req),
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
        ],
      }) as { outcome?: { outcome?: string; optionId?: string } }
      const outcome = response.outcome?.outcome
      if (outcome === 'cancelled') return 'cancelled'
      if (outcome === 'selected') {
        if (response.outcome?.optionId === 'allow-once') return 'allowed-once'
        if (response.outcome?.optionId === 'reject-once') return 'rejected'
      }
      return 'unavailable'
    } catch (error) {
      this.logger(`permission bridge failed: ${String(error)}`)
      return next()
    }
  }

  /**
   * 一次审批请求的 wire 主体（不含 options）：按协商的协议代生成。
   *
   * v1 wire：`sessionId` + 顶层 `toolCall`（有理由时附带 `toolCall.content`）。
   * v2 draft wire：`sessionId` + `title` + 可选 `description` + `subject: { type: 'tool_call', toolCall }`，
   * `title` 是必填字段、顶层 `toolCall` 不再存在。用 v1 结构请求 v2 客户端会被
   * schema 拒绝（Invalid params），审批随之落空。
   * @param record - 请求所属会话。
   * @param req - dsh 审批请求。
   * @returns 可直接上线的请求主体。
   */
  private permissionRequest(record: SessionRecord, req: ApprovalRequest): Record<string, unknown> {
    const reason = approvalReason(req)
    const cached = req.callId !== undefined ? record.toolCalls?.get(req.callId) : undefined
    const title = cached?.title ?? req.toolName
    const toolCall = {
      toolCallId: req.callId ?? `approval-${Date.now()}`,
      title,
      name: req.toolName,
      kind: cached?.kind ?? toolKindFor(req.toolName),
      status: 'pending',
    }
    if (this.protocolGeneration === 2) {
      return {
        sessionId: record.sessionId,
        title,
        ...(reason !== undefined ? { description: reason } : {}),
        subject: { type: 'tool_call', toolCall },
      }
    }
    return {
      sessionId: record.sessionId,
      toolCall: {
        ...toolCall,
        ...(reason !== undefined ? { content: [{ type: 'content', content: { type: 'text', text: reason } }] } : {}),
      },
    }
  }

  private recordFor(agent: Agent): SessionRecord | undefined {
    for (const record of this.sessions.values()) {
      if (record.agent === agent) return record
    }
    return undefined
  }

  private mapEventForRecord(record: SessionRecord, event: SessionEvent, expandStream: boolean): NeutralUpdate[] {
    const cwd = record.agent.session.header?.cwd
    const tools = this.ctx.get('tools') as ToolsService | undefined
    const getTool = typeof tools?.get === 'function' ? tools.get.bind(tools) : undefined

    if (event.type === 'tool/call') {
      const { callId, name, arguments: raw } = event.data
      const args = parseToolArguments(raw)
      let callView: ToolCallView | undefined
      if (getTool) {
        try {
          callView = getTool(name, record.agent)?.presentCall?.(args)
        } catch (error) {
          this.logger(`tool presentCall failed for ${name}: ${String(error)}`)
        }
      }
      const updates = mapSessionEvent(event, { expandStream, cwd, callView })
      const first = updates[0]
      if (first?.kind === 'tool_call') {
        record.toolCalls?.set(callId, { name, args, title: first.title, kind: first.toolKind })
      }
      return updates
    }

    if (event.type === 'tool/result') {
      const { message, error } = event.data
      const cached = record.toolCalls?.get(message.toolCallId)
      record.toolCalls?.delete(message.toolCallId)
      let resultView: ToolResultView | undefined
      if (cached && getTool) {
        try {
          const meta = (event.data as { meta?: unknown }).meta
          resultView = getTool(cached.name, record.agent)?.presentResult?.(cached.args, {
            content: [...message.content],
            isError: error !== undefined || message.isError === true,
            ...(meta !== undefined ? { meta: meta as never } : {}),
          })
        } catch (error) {
          this.logger(`tool presentResult failed for ${cached.name}: ${String(error)}`)
        }
      }
      return mapSessionEvent(event, { expandStream, cwd, resultView })
    }

    return mapSessionEvent(event, { expandStream, cwd })
  }

  private async onSessionEvent(session: Session, event: SessionEvent): Promise<void> {
    const record = this.sessions.get(session.id)
    if (!record || record.agent.session !== session) return
    if (event.type === 'assistant/message') {
      const usage = event.data.usage
      if (usage) {
        record.usage.input += usage.inputTokens
        record.usage.output += usage.outputTokens
      }
    }
    const updates: NeutralUpdate[] = this.mapEventForRecord(record, event, false)
    // 抑制当前 drive 用户消息的回显（客户端发 prompt 时已自行显示）。
    if (record.suppressUserMessageId !== null) {
      for (let i = updates.length - 1; i >= 0; i--) {
        const u = updates[i]
        if (u?.kind === 'user_message_chunk' && u.messageId === record.suppressUserMessageId) {
          updates.splice(i, 1)
        }
      }
    }
    if (event.type === 'turn/end') {
      const inflight = record.inflight
      if (inflight) {
        record.inflight = null
        inflight.resolve(stopReasonFor(event.data.reason))
      }
      updates.push({ kind: 'state_update', state: 'idle', stopReason: stopReasonFor(event.data.reason) })
    }
    if (updates.length === 0) return
    await this.emit(record.sessionId, updates)
  }

  /**
   * 实时转发一个 assistant 流帧为 ACP 增量更新。
   *
   * dsh 0.2 的 `agent/assistant-stream` 在模型产出时逐帧发布 `start`/`chunk`/`end`；
   * `start` 与 `end` 只标记尝试边界，没有可转发的内容。chunk 帧携带原始
   * `StreamChunk`，这里只取 text / reasoning 增量与图片块——与结算事件展开出的
   * 序列一致，但发生在生成过程中。
   * @param agent - 产生该帧的 agent。
   * @param frame - 一帧流发布。
   */
  private async onAssistantStream(agent: Agent, frame: AssistantStreamFrame): Promise<void> {
    const record = this.recordFor(agent)
    if (!record) return
    // `turn`/`step` 只出现在 start 帧上；chunk 帧靠 attemptId 关联。
    if (frame.type === 'start') {
      this.streamPositions.set(frame.attemptId, { turn: frame.turn, step: frame.step })
      return
    }
    if (frame.type === 'end') {
      this.streamPositions.delete(frame.attemptId)
      return
    }
    const position = this.streamPositions.get(frame.attemptId)
    // 没有 start 帧就无法确定 messageId（客户端会把它归错消息），宁可不发。
    if (position === undefined) return
    const messageId = assistantMessageId(position.turn, position.step)
    const chunk = frame.chunk
    const updates: NeutralUpdate[] = []
    if (chunk.type === 'text-delta') {
      updates.push({ kind: 'agent_message_chunk', messageId, content: { type: 'text', text: chunk.text } })
    }
    else if (chunk.type === 'reasoning-delta') {
      updates.push({ kind: 'agent_thought_chunk', messageId, content: { type: 'text', text: chunk.text } })
    }
    else if (chunk.type === 'block-end' && chunk.block.type === 'image') {
      updates.push({ kind: 'agent_message_chunk', messageId, content: { type: 'image', ref: chunk.block.attachment } })
    }
    if (updates.length === 0) return
    await this.emit(record.sessionId, updates)
  }

  private async onAgentStatus(agent: Agent, status: 'idle' | 'running'): Promise<void> {
    const record = this.recordFor(agent)
    if (!record) return
    await this.emit(record.sessionId, [{ kind: 'state_update', state: status }])
  }

  private onAgentError(agent: Agent, error: unknown): void {
    const record = this.recordFor(agent)
    if (!record) return
    const inflight = record.inflight
    if (inflight) {
      record.inflight = null
      inflight.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private async emit(sessionId: SessionIdType, updates: readonly NeutralUpdate[]): Promise<void> {
    if (!this.emitFn) return
    try {
      await this.emitFn(sessionId, updates)
    } catch (error) {
      this.logger(`session update emission failed: ${String(error)}`)
    }
  }
}
