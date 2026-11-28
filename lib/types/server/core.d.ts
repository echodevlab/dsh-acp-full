/** 连接核心：会话注册表、事件接线、权限桥、turn 结算与连接清理。@module dsh-acp-full/server/core */
import type { StopReason } from '@agentclientprotocol/sdk';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionEvent, SessionId as SessionIdType } from '@deepseek-ai/dsh-session';
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval';
import type { SessionSelection } from './config-options.ts';
import { type NeutralUpdate } from './mapping.ts';
/** 与版本无关的 client 调用面（v1/v2 AgentContext 均满足）。 */
export interface AcpClientCall {
    request(method: string, params?: unknown): Promise<unknown>;
    notify(method: string, params?: unknown): Promise<void>;
}
/** 把中立更新发到 client 的传输函数（版本相关，由 v1/v2 层注入）。 */
export type EmitFn = (sessionId: SessionIdType, updates: readonly NeutralUpdate[]) => Promise<void>;
/**
 * 连接协商出的 ACP 协议代：`session/request_permission` 的 wire 结构按代切换。
 * v1 用 `toolCall` 顶层字段；v2 draft 用 `title` + `subject.toolCall`。
 */
export type ProtocolGeneration = 1 | 2;
export interface SessionRecord {
    sessionId: SessionIdType;
    agent: Agent;
    handle: AgentHandle;
    inflight: Inflight | null;
    selection: SessionSelection;
    /** agent/request waterfall disposer，closeSession 时释放。 */
    disposeRequestHook: (() => void) | null;
    usage: {
        input: number;
        output: number;
    };
    /**
     * 当前 drive 的用户消息 id；该消息的 `user/message` 事件回显被抑制
     * （客户端发 prompt 时已自行显示，回显会导致重复）。turn 结束后清除。
     */
    suppressUserMessageId: string | null;
}
export interface Inflight {
    resolve: (stopReason: StopReason) => void;
    reject: (error: unknown) => void;
}
export interface PromptOutcome {
    stopReason: StopReason;
    inputTokens: number;
    outputTokens: number;
}
/** `accept()` 的返回：先响应客户端，再等 turn 结算。 */
export interface AcceptedPrompt {
    completion: Promise<PromptOutcome>;
}
/**
 * 单个 ACP 连接的核心状态与接线。
 * initialize 时经 {@link activate} 绑定 client 与传输；事件监听按会话归属过滤。
 */
export declare class ConnectionCore {
    private readonly ctx;
    private readonly logger;
    readonly sessions: Map<SessionIdType, SessionRecord>;
    private activeClient;
    private emitFn;
    private protocolGeneration;
    private disposers;
    private closed;
    constructor(ctx: Context, logger: (message: string) => void);
    /**
     * 连接初始化时调用一次：绑定 client 与传输并开始事件接线。
     * @param client - 该连接的 client 调用面。
     * @param emit - 版本相关的中立更新传输。
     */
    activate(client: AcpClientCall, emit: EmitFn): void;
    /**
     * 设置该连接的协议代（由 v1/v2 层在 initialize 时声明）。
     * 决定 `session/request_permission` 的 wire 结构：v2 draft 的 schema 不接受
     * v1 的顶层 `toolCall`，混用会让客户端拒绝该请求、审批落空。
     * @param generation - 协商出的协议代。
     */
    setProtocolGeneration(generation: ProtocolGeneration): void;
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
    register(handle: AgentHandle, selection: SessionSelection): SessionRecord;
    /**
     * 把 selection 的模型与思考等级写到 agent 的持久模型选择上。
     *
     * 必须包含 provider/model：只写 effort 会被判为不完整的选择。没有 effort 时
     * 显式不传，让适配器用自身默认值（`select` 不会继承上一次的 effort）。
     * @param record - 目标会话记录。
     * @param selection - 要落地的新选择。
     */
    private applyModelSelection;
    /**
     * 更新会话选择并同步到 agent 的模型选择。
     *
     * config option 切换（model/effort）都走这里，保证磁盘上的选择、下一步请求、
     * 以及子代理继承的 `agent.options` 三者一致。
     * @param record - 目标会话记录。
     * @param selection - 新的会话选择。
     */
    updateSelection(record: SessionRecord, selection: SessionSelection): void;
    /** 按 id 查会话记录。 */
    get(id: SessionIdType): SessionRecord | undefined;
    /**
     * 把 agent.options 同步为当前 selection 的模型，使子代理（经
     * resolveChildAgentOptions 读 parent.options）继承切换后的模型而非创建时的初始模型。
     * agent.options 引用不可变但属性可变（AgentOptions 无 readonly 属性），直接赋值即可。
     * @param record - 已更新 selection 的会话记录。
     */
    syncAgentModel(record: SessionRecord): void;
    /**
     * 重放一个会话的既有事件（resume 后回放历史给 client）。
     * @param record - 目标会话记录。
     * @param events - 已提交的完整事件日志。
     */
    replay(record: SessionRecord, events: readonly SessionEvent[]): Promise<void>;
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
    accept(record: SessionRecord, message: UserMessage): AcceptedPrompt;
    /**
     * 运行一个 prompt 直到 turn 结算。
     *
     * v1 的语义：`session/prompt` 响应携带 `stopReason`，因此必须等结算。
     * @param record - 目标会话记录。
     * @param message - 已转换的用户消息。
     * @returns 停止原因与本 turn 的 token 增量。
     */
    drive(record: SessionRecord, message: UserMessage): Promise<PromptOutcome>;
    /** 取消当前 inflight prompt（用户取消）。 */
    cancel(record: SessionRecord): void;
    /**
     * 关闭一个会话：结算 inflight、dispose agent（会话日志仍持久化）。
     * @param id - 会话 id。
     */
    closeSession(id: SessionIdType): Promise<void>;
    /** 连接关闭清理：断开事件订阅并关掉所有会话。 */
    quiesce(): Promise<void>;
    /**
     * 权限瀑布：把 dsh approval 请求桥给 ACP 客户端。
     * 无活跃连接或请求不属于本连接时委托给下一级 answerer。
     * @param req - dsh 审批请求。
     * @param next - 瀑布后继。
     * @returns dsh 审批结果。
     */
    onApproval(req: ApprovalRequest, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome>;
    /**
     * 一次审批请求的 wire 主体（不含 options）：按协商的协议代生成。
     *
     * v1 wire：`sessionId` + 顶层 `toolCall`。
     * v2 draft wire：`sessionId` + `title` + `subject: { type: 'tool_call', toolCall }`，
     * `title` 是必填字段、顶层 `toolCall` 不再存在。用 v1 结构请求 v2 客户端会被
     * schema 拒绝（Invalid params），审批随之落空。
     * @param record - 请求所属会话。
     * @param req - dsh 审批请求。
     * @returns 可直接上线的请求主体。
     */
    private permissionRequest;
    private recordFor;
    private onSessionEvent;
    private onAgentStatus;
    private onAgentError;
    private emit;
}
//# sourceMappingURL=core.d.ts.map