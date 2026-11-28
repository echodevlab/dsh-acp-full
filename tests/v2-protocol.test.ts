/** ACP v2 draft 协议级测试：in-process client 直连 v2 agent app。@module dsh-acp-full/tests/v2-protocol */

import { describe, expect, test } from 'bun:test'
import { PROTOCOL_VERSION, client } from '@agentclientprotocol/sdk/experimental/v2'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ConnectionCore } from '../src/server/core.ts'
import { createV2App } from '../src/server/v2.ts'
import { cwd, makeBridge, makeCore, makeState } from './helpers.ts'

/** 建一条 v2 连接（client app ↔ 我们的 agent app）。 */
function connect() {
  const state = makeState()
  const app = createV2App(makeCore(state), makeBridge(state), {}, undefined, () => {})
  const conn = client().connect(app)
  return { state, conn }
}

async function initialize(conn: ReturnType<typeof connect>['conn']) {
  return conn.agent.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    info: { name: 'test-client', title: 'Test Client', version: '0.0.0' },
  })
}

describe('ACP v2 协议', () => {
  test('initialize 返回 v2 能力与实现信息', async () => {
    const { conn } = connect()
    const response = await initialize(conn)
    expect(response.protocolVersion).toBe(PROTOCOL_VERSION)
    expect(response.info.name).toBe('dsh-acp-full')
    expect(response.capabilities?.session?.prompt?.image).toBeTruthy()
    expect(response.capabilities?.session?.prompt?.embeddedContext).toBeTruthy()
    expect(response.capabilities?.session?.fork).toBeTruthy()
  })

  test('session/new 创建会话', async () => {
    const { conn } = connect()
    await initialize(conn)
    const response = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    expect(response.sessionId).toBe('acp-test-1')
  })

  test('session/new 相对 cwd 被拒绝', async () => {
    const { conn } = connect()
    await initialize(conn)
    await expect(conn.agent.request('session/new', { cwd: 'relative/path' })).rejects.toThrow()
  })

  test('session/prompt 空响应（stop reason 走 state_update）', async () => {
    const { conn, state } = connect()
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    const response = await conn.agent.request('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'hi' }],
    })
    expect(response).toEqual({})
    expect(state.prompts).toBe(1)
  })

  test('实时 assistant 流逐帧转发为增量更新', async () => {
    // dsh 0.2 在生成过程中发布 agent/assistant-stream；结算事件只在回放时展开，
    // 所以实时路径必须依赖这些帧，否则客户端要等整个 turn 才看到文本。
    const ctx = {
      handlers: new Map<string, (payload: unknown) => void>(),
      on(this: any, name: string, fn: (payload: any) => void) { this.handlers.set(name, fn); return () => {} },
      get: () => undefined,
      logger: () => ({ info: () => {} }),
    }
    const core = new ConnectionCore(ctx as never, () => {})
    const clientApp = client()
    const seen: any[] = []
    clientApp.onNotification('session/update', ({ params }) => { seen.push(params.update) })
    const conn = clientApp.connect(createV2App(core, makeBridge(makeState()), {}, undefined, () => {}))
    await conn.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      info: { name: 'test-client', title: 'Test Client', version: '0.0.0' },
    })
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    const record = core.sessions.get(created.sessionId as never)
    expect(record).toBeTruthy()

    const stream = ctx.handlers.get('agent/assistant-stream')
    expect(stream).toBeTruthy()
    // start 帧提供 turn/step；chunk 帧只带 attemptId。
    stream!({ agent: record!.agent, frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 3, step: 1 } })
    stream!({ agent: record!.agent, frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'pondering' } } })
    stream!({ agent: record!.agent, frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 1, time: 2, chunk: { type: 'text-delta', index: 1, text: 'answer' } } })
    await Bun.sleep(50)

    const thought = seen.find(u => u.sessionUpdate === 'agent_thought_chunk')
    const message = seen.find(u => u.sessionUpdate === 'agent_message_chunk')
    expect(thought).toMatchObject({ content: { type: 'text', text: 'pondering' } })
    expect(message).toMatchObject({ content: { type: 'text', text: 'answer' } })
    // 两条增量必须共享合成的消息 id，客户端才能归到同一个 step。
    expect(thought.messageId).toBe(message.messageId)
  })

  test('未知会话的 prompt 被拒绝', async () => {
    const { conn } = connect()
    await initialize(conn)
    await expect(conn.agent.request('session/prompt', {
      sessionId: 'missing',
      prompt: [{ type: 'text', text: 'hi' }],
    })).rejects.toThrow()
  })

  test('session/cancel 通知取消当前会话', async () => {
    const { conn, state } = connect()
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    await conn.agent.notify('session/cancel', { sessionId: created.sessionId })
    await Bun.sleep(50) // notify 是 fire-and-forget，等通知派发
    expect(state.cancelled).toEqual([created.sessionId])
  })

  test('session/delete 被拒绝（dsh 仅追加）', async () => {
    const { conn } = connect()
    await initialize(conn)
    await expect(conn.agent.request('session/delete', { sessionId: 's1' })).rejects.toThrow()
  })

  test('session/list 返回持久化会话', async () => {
    const { conn } = connect()
    await initialize(conn)
    const response = await conn.agent.request('session/list', {})
    expect(response.sessions.length).toBe(1)
    expect(response.sessions[0]?.sessionId).toBe('s1')
    expect(response.sessions[0]?.cwd).toBe(cwd)
  })

  test('session/resume 恢复会话但不重放历史（ACP 协议）', async () => {
    const { conn, state } = connect()
    await initialize(conn)
    const response = await conn.agent.request('session/resume', { sessionId: 's9', cwd })
    expect(response.configOptions).toHaveLength(3)
    expect(response.configOptions[0].configId).toBe('mode')
    expect(response.configOptions[1].configId).toBe('model')
    expect(response.configOptions[2].configId).toBe('sandbox')
    expect(response.configOptions[0].currentValue).toBe('standard')
    expect(response.configOptions[2].currentValue).toBe('read-only')
    expect(state.resumed).toEqual(['s9'])
    // ACP 协议：session/resume MUST NOT replay 对话历史。
    expect(state.replays).toBe(0)
  })

  test('session/resume 从持久化日志恢复模型选择', async () => {
    const { conn, state } = connect()
    state.persistedModel = { model: { provider: 'deepseek', model: 'deepseek-reasoner' }, effort: 'high' }
    await initialize(conn)
    const response = await conn.agent.request('session/resume', { sessionId: 's9', cwd })
    expect(state.resumed).toEqual(['s9'])
    // 持久化的 model 选择应反映在 config option 的 currentValue 中。
    const modelOption = response.configOptions.find((o: { configId: string }) => o.configId === 'model')
    expect(modelOption.currentValue).toBe('deepseek/deepseek-reasoner')
  })

  test('providers/list 返回 dsh provider 路由', async () => {
    const { conn } = connect()
    await initialize(conn)
    const response = await conn.agent.request('providers/list', {})
    expect(response.providers).toEqual([{
      providerId: 'deepseek',
      name: 'DeepSeek',
      supported: [],
      required: true,
    }])
  })

  test('session/set_config_option 切换 sandbox 模式', async () => {
    const { conn } = connect()
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    const response = await conn.agent.request('session/set_config_option', {
      sessionId: created.sessionId,
      configId: 'sandbox',
      value: 'workspace-write',
      type: 'id',
    })
    const sandboxOption = response.configOptions.find((o: { configId: string }) => o.configId === 'sandbox')
    expect(sandboxOption.currentValue).toBe('workspace-write')
  })

  test('session/set_config_option 拒绝非法 sandbox 值', async () => {
    const { conn } = connect()
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    await expect(conn.agent.request('session/set_config_option', {
      sessionId: created.sessionId,
      configId: 'sandbox',
      value: 'invalid-mode',
      type: 'id',
    })).rejects.toThrow()
  })

  test('session/set_config_option 接受省略 type 判别的载荷（T3 Code 习惯）', async () => {
    const { conn } = connect()
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    // ACP v2 把取值建模为带 type 判别的 union；客户端沿 v1 习惯直接发裸值。
    const response = await conn.agent.request('session/set_config_option', {
      sessionId: created.sessionId,
      configId: 'model',
      value: 'deepseek/deepseek-chat',
    } as never)
    const modelOption = response.configOptions.find((o: { configId: string }) => o.configId === 'model')
    expect(modelOption.currentValue).toBe('deepseek/deepseek-chat')
  })

  test('session/resume 按 replayFrom:start 回放完整历史', async () => {
    const { conn, state } = connect()
    await initialize(conn)
    await conn.agent.request('session/resume', {
      sessionId: 'persisted-1',
      cwd,
      mcpServers: [],
      replayFrom: { type: 'start' },
    })
    // session/load 语义在 v2 由 replayFrom 表达；无游标时不得回放。
    expect(state.replays).toBe(1)
  })

  test('session/resume 无 replayFrom 时不回放历史', async () => {
    const { conn, state } = connect()
    await initialize(conn)
    await conn.agent.request('session/resume', { sessionId: 'persisted-1', cwd, mcpServers: [] })
    expect(state.replays).toBe(0)
  })

  test('session/resume 拒绝未知 replayFrom 游标', async () => {
    const { conn } = connect()
    await initialize(conn)
    await expect(conn.agent.request('session/resume', {
      sessionId: 'persisted-1',
      cwd,
      mcpServers: [],
      replayFrom: { type: 'future-cursor' },
    } as never)).rejects.toThrow()
  })

  test('有 permissionPresets 时以预设取代独立 sandbox 选项', async () => {
    // 两个控件会覆盖同一份状态，因此只能出现其一。
    const state = makeState()
    const bridge = makeBridge(state)
    const withPresets = {
      ...bridge,
      permissionPresets: () => ({
        presets: [
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'danger-full-access', name: 'Full access' },
          { value: 'auto', name: 'Auto review' },
        ],
        current: 'workspace-write',
      }),
      setPermissionPreset: (session: unknown, preset: string) => {
        state.permissionSwitches.push({ session, preset })
      },
    } as unknown as typeof bridge
    const app = createV2App(makeCore(state), withPresets, {}, undefined, () => {})
    const conn = client().connect(app)
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    const ids = created.configOptions.map(o => o.configId)
    expect(ids).toContain('permission')
    expect(ids).not.toContain('sandbox')
    const permission = created.configOptions.find(o => o.configId === 'permission')
    expect(permission?.currentValue).toBe('workspace-write')
    expect(permission?.options.map(o => o.value)).toContain('auto')
  })

  test('session/set_config_option 切换权限预设走预设写路径', async () => {
    const state = makeState()
    const bridge = makeBridge(state)
    let current = 'workspace-write'
    const withPresets = {
      ...bridge,
      permissionPresets: () => ({
        presets: [
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'danger-full-access', name: 'Full access' },
          { value: 'auto', name: 'Auto review' },
        ],
        current,
      }),
      setPermissionPreset: (_session: unknown, preset: string) => {
        state.permissionSwitches.push({ preset })
        current = preset
      },
    } as unknown as typeof bridge
    const app = createV2App(makeCore(state), withPresets, {}, undefined, () => {})
    const conn = client().connect(app)
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    const response = await conn.agent.request('session/set_config_option', {
      sessionId: created.sessionId,
      configId: 'permission',
      value: 'auto',
    } as never)
    const permission = response.configOptions.find(o => o.configId === 'permission')
    expect(permission?.currentValue).toBe('auto')
    expect(state.permissionSwitches).toEqual([{ preset: 'auto' }])
  })

  test('未声明的方法返回 -32601 method not found', async () => {
    // ACP 要求未声明的方法答 method_not_found；答 -32603 会被客户端当成服务端故障。
    const { conn } = connect()
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    const surfaces: [string, unknown][] = [
      ['auth/login', { methodId: 'x' }],
      ['auth/logout', {}],
      ['providers/set', { providerId: 'p', apiType: 'openai', baseUrl: 'http://x' }],
      ['providers/disable', { providerId: 'p' }],
      ['mcp/message', { connectionId: 'c1', method: 'tools/list' }],
      ['nes/start', {}],
      ['nes/suggest', { sessionId: created.sessionId, uri: 'file:///a.ts', version: 1, position: { line: 0, character: 0 }, triggerKind: 'manual' }],
      ['nes/close', { sessionId: created.sessionId }],
      ['session/delete', { sessionId: created.sessionId }],
    ]
    for (const [method, params] of surfaces) {
      let code: number | undefined
      try { await conn.agent.request(method as never, params as never) }
      catch (error) { code = (error as { code?: number }).code }
      expect({ method, code }).toEqual({ method, code: -32601 })
    }
  })

  test('审批请求桥为 v2 wire 结构（title + subject.toolCall）', async () => {
    // ACP v2 的 schema 没有顶层 toolCall；混用 v1 结构会被客户端拒绝、审批落空。
    const ctx = { on: () => () => {}, get: () => undefined, logger: () => ({ info: () => {} }) } as never
    const core = new ConnectionCore(ctx, () => {})
    const clientApp = client()
    let seen: Record<string, unknown> | null = null
    clientApp.onRequest('session/request_permission', ({ params }) => {
      seen = params as Record<string, unknown>
      return { outcome: { outcome: 'selected', optionId: 'allow-once' } }
    })
    const conn = clientApp.connect(createV2App(core, makeBridge(makeState()), {}, undefined, () => {}))
    await conn.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      info: { name: 'test-client', title: 'Test Client', version: '0.0.0' },
    })

    const agent = { session: { id: 'acp-approval' } } as unknown as Agent
    core.sessions.set('acp-approval' as never, { sessionId: 'acp-approval', agent, selection: {} } as never)
    const outcome = await core.onApproval({ agent, toolName: 'shell', callId: 'c1' } as never, async () => 'unavailable')

    expect(outcome).toBe('allowed-once')
    expect(seen?.title).toBe('shell')
    expect((seen?.subject as { type?: string })?.type).toBe('tool_call')
    expect(seen?.toolCall).toBeUndefined()
  })
})
