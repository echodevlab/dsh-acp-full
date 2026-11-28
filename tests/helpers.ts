/** 协议测试共享 fake：无 dsh 运行时，直接驱动 v1/v2 handler 面。@module dsh-acp-full/tests/helpers */

import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import { DshBridge } from '../src/server/bridge.ts'
import { ConnectionCore } from '../src/server/core.ts'

/** 跨平台绝对路径（dsh 校验绝对 cwd）。 */
export const cwd = process.platform === 'win32' ? 'C:/' : '/tmp'

export interface FakeState {
  cancelled: string[]
  resumed: string[]
  closed: string[]
  prompts: number
  /** replay 调用次数（验证 session/load 回放、session/resume 不回放）。 */
  replays: number
  /** 持久化模型选择（模拟 request/header 事件日志重建结果）。 */
  persistedModel?: { model: { provider: string; model: string }; effort?: string }
  /** 权限预设切换记录（验证走 permissionPresets 而非 applyConfigOption）。 */
  permissionSwitches: { preset: string; session?: unknown }[]
  /** preset 切换记录（验证走 registry.select 的写路径）。 */
  presetSelections: string[]
  /** 恢复时会话日志记录的 preset id。 */
  recordedPreset?: string
  /**
   * 会话日志里的 sandbox 旋钮（permission 预设与独立 sandbox 选项共写这一份）。
   * undefined 表示日志里还没有覆写。
   */
  sandboxKnob?: string
}

export function makeState(): FakeState {
  return { cancelled: [], resumed: [], closed: [], prompts: 0, replays: 0, permissionSwitches: [], presetSelections: [] }
}

/** 最小 agent 句柄。 */
export function makeHandle(sessionId: string): AgentHandle {
  return {
    agent: {
      session: { id: SessionId(sessionId), snapshotEvents: () => [] },
      followup() {},
      cancel() {},
      whenIdle: async () => {},
    },
    dispose: async () => {},
  } as unknown as AgentHandle
}

/** 记录调用的假 bridge。 */
export function makeBridge(state: FakeState): DshBridge {
  return {
    createSession: async () => makeHandle('acp-test-1'),
    resumeSession: async (id: string) => {
      state.resumed.push(id)
      return makeHandle(id)
    },
    readSessionEvents: async () => [],
    resolvePersistedModel: () => state.persistedModel,
    recordedPreset: async () => state.recordedPreset,
    sessionTitle: async () => 'Test session',
    forkSeed: (events: readonly unknown[]) => events,
    listSessions: async () => [{
      header: { version: 0, id: SessionId('s1'), createdAt: 0, cwd },
      live: true,
      persisted: false,
    }],
    listProviders: () => [{ providerId: 'deepseek', supported: [], required: true }],
    listAllModels: async () => [{ providerId: 'deepseek', providerName: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
    resolveModelReasoning: async () => [],
    listPresets: async () => [{ id: 'standard', name: 'Standard mode' }, { id: 'code', name: 'PTC mode' }],
    selectPreset: async (record: { selection: { mode?: string } }, presetId: string) => {
      state.presetSelections.push(presetId)
      record.selection = { ...record.selection, mode: presetId }
      return presetId
    },
    // 默认不组合 permissionPresets：只会公布独立的 sandbox 选项。
    permissionPresets: () => undefined,
    // 与真实 bridge 同义：exposePermissionOption 开关 + permissionPresets 组合与否。
    // 测试用 spread 覆盖 permissionPresets 时这里必须跟着走，故委托给 this。
    permissionOption(this: { permissionPresets?: () => unknown }) {
      return this.permissionPresets?.() as never
    },
    // fake 没有 sandbox-policy 服务：会话日志里那份旋钮值就是当前选择。
    refreshSelection: (record: { selection: Record<string, unknown> }) => {
      const sandbox = state.sandboxKnob
      record.selection = { ...record.selection, ...(sandbox !== undefined ? { sandbox } : {}) }
      return record.selection
    },
    setPermissionPreset: () => {},
    applyRuntimeMode: () => undefined,
    exposesPermissionOption: () => true,
    sandboxModes: () => ['read-only', 'workspace-write', 'danger-full-access'],
    defaultSandboxMode: () => 'read-only',
    resolveSandboxMode: () => state.sandboxKnob as never,
    setSandboxMode: (_session: unknown, mode: string) => { state.sandboxKnob = mode },
  } as unknown as DshBridge
}

/** 记录调用的假 core：register 存入 map，drive 返回固定结算。 */
export function makeCore(state: FakeState): ConnectionCore {
  const fake = {
    sessions: new Map<SessionIdType, unknown>(),
    activate() {},
    setProtocolGeneration() {},
    syncAgentModel() {},
    updateSelection(record: { selection: unknown }, next: unknown) {
      record.selection = next
    },
    register(handle: AgentHandle, selection: unknown) {
      const record = {
        sessionId: handle.agent.session.id,
        agent: handle.agent,
        handle,
        inflight: null,
        selection,
        disposeRequestHook: null,
        usage: { input: 0, output: 0 },
        suppressUserMessageId: null,
      }
      fake.sessions.set(record.sessionId, record)
      return record
    },
    get(id: SessionIdType) {
      return fake.sessions.get(id)
    },
    replay() {
      state.replays++
    },
    async drive() {
      state.prompts++
      return { stopReason: 'end_turn', inputTokens: 3, outputTokens: 2 }
    },
    accept() {
      state.prompts++
      return { completion: Promise.resolve({ stopReason: 'end_turn', inputTokens: 3, outputTokens: 2 }) }
    },
    cancel(record: { sessionId: SessionIdType }) {
      state.cancelled.push(record.sessionId)
    },
    async closeSession(id: SessionIdType) {
      state.closed.push(id)
      fake.sessions.delete(id)
    },
    async quiesce() {},
    onApproval: async (_req: unknown, next: () => Promise<unknown>) => next(),
  } as unknown as ConnectionCore
  return fake
}

/** 构造一个带 provider/model 的 request/header 事件（模拟持久化日志）。 */
export function requestHeaderEvent(provider: string, model: string, effort?: string): SessionEvent {
  return {
    type: 'request/header',
    seq: 0,
    time: 1,
    data: {
      header: {
        config: {
          provider,
          model,
          ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        },
      },
      reason: 'initial',
    },
  } as unknown as SessionEvent
}
