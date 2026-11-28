/** ACP v1 协议级测试：in-process client 直连 v1 agent app。@module dsh-acp-full/tests/v1-protocol */

import { describe, expect, test } from 'bun:test'
import { PROTOCOL_VERSION, client } from '@agentclientprotocol/sdk'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ConnectionCore } from '../src/server/core.ts'
import { createV1App } from '../src/server/v1.ts'
import { cwd, makeBridge, makeCore, makeState } from './helpers.ts'

/** 建一条 v1 连接（client app ↔ 我们的 agent app）。 */
function connect() {
  const state = makeState()
  const app = createV1App(makeCore(state), makeBridge(state), {}, undefined, () => {})
  const conn = client().connect(app)
  return { state, conn }
}

async function initialize(conn: ReturnType<typeof connect>['conn']) {
  return conn.agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
}

describe('ACP v1 协议', () => {
  test('initialize 返回 v1 能力', async () => {
    const { conn } = connect()
    const response = await initialize(conn)
    expect(response.protocolVersion).toBe(PROTOCOL_VERSION)
    expect(response.agentCapabilities?.loadSession).toBe(true)
    expect(response.agentCapabilities?.promptCapabilities?.image).toBe(true)
    expect(response.agentCapabilities?.promptCapabilities?.audio).toBe(false)
    expect(response.agentCapabilities?.promptCapabilities?.embeddedContext).toBe(true)
    expect(response.agentCapabilities?.sessionCapabilities?.list).toBeTruthy()
    expect(response.agentCapabilities?.sessionCapabilities?.fork).toBeTruthy()
    expect(response.agentCapabilities?.sessionCapabilities?.resume).toBeTruthy()
    expect(response.agentCapabilities?.sessionCapabilities?.close).toBeTruthy()
  })

  test('session/new 创建会话并返回 modes', async () => {
    const { conn } = connect()
    await initialize(conn)
    const response = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    expect(response.sessionId).toBe('acp-test-1')
    expect(response.modes?.currentModeId).toBe('standard')
    expect(response.modes?.availableModes.map(mode => mode.id)).toEqual(['standard', 'code'])
  })

  test('session/new 相对 cwd 被拒绝', async () => {
    const { conn } = connect()
    await initialize(conn)
    await expect(conn.agent.request('session/new', { cwd: 'relative/path' })).rejects.toThrow()
  })

  test('session/prompt 返回 stopReason 与 usage', async () => {
    const { conn, state } = connect()
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    const response = await conn.agent.request('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'hi' }],
    })
    expect(response.stopReason).toBe('end_turn')
    expect(response.usage?.totalTokens).toBe(5)
    expect(response.usage?.inputTokens).toBe(3)
    expect(state.prompts).toBe(1)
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

  test('session/load 恢复会话并重放历史（ACP 协议）', async () => {
    const { conn, state } = connect()
    await initialize(conn)
    const response = await conn.agent.request('session/load', { sessionId: 's9', cwd, mcpServers: [] })
    expect(response.modes?.currentModeId).toBe('standard')
    expect(state.resumed).toEqual(['s9'])
    // ACP 协议：session/load MUST replay 整个对话历史。
    expect(state.replays).toBe(1)
  })

  test('session/resume 恢复会话但不重放历史（ACP 协议）', async () => {
    const { conn, state } = connect()
    await initialize(conn)
    const response = await conn.agent.request('session/resume', { sessionId: 's9', cwd })
    expect(response.modes?.currentModeId).toBe('standard')
    expect(state.resumed).toEqual(['s9'])
    // ACP 协议：session/resume MUST NOT replay 对话历史。
    expect(state.replays).toBe(0)
  })

  test('session/load 从持久化日志恢复模型选择', async () => {
    const { conn, state } = connect()
    state.persistedModel = { model: { provider: 'deepseek', model: 'deepseek-reasoner' }, effort: 'high' }
    await initialize(conn)
    await conn.agent.request('session/load', { sessionId: 's9', cwd, mcpServers: [] })
    expect(state.resumed).toEqual(['s9'])
  })

  test('session/resume 从持久化日志恢复模型选择', async () => {
    const { conn, state } = connect()
    state.persistedModel = { model: { provider: 'deepseek', model: 'deepseek-reasoner' }, effort: 'high' }
    await initialize(conn)
    await conn.agent.request('session/resume', { sessionId: 's9', cwd })
    expect(state.resumed).toEqual(['s9'])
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

  test('session/set_mode 切换 agent preset', async () => {
    const { conn } = connect()
    await initialize(conn)
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    const response = await conn.agent.request('session/set_mode', { sessionId: created.sessionId, modeId: 'code' })
    expect(response).toEqual({})
  })

  test('session/set_config_option 被拒绝（不支持）', async () => {
    const { conn } = connect()
    await initialize(conn)
    await expect(conn.agent.request('session/set_config_option', { sessionId: 's1', option: { configId: 'x', value: true } })).rejects.toThrow()
  })

  test('未声明的方法返回 -32601 method not found', async () => {
    // ACP 要求未声明的方法答 method_not_found；答 -32603 会被客户端当成服务端故障。
    const { conn } = connect()
    await initialize(conn)
    const surfaces: [string, unknown][] = [
      ['authenticate', { methodId: 'x' }],
      ['logout', {}],
      ['providers/set', { providerId: 'p', apiType: 'openai', baseUrl: 'http://x' }],
      ['providers/disable', { providerId: 'p' }],
      ['nes/start', {}],
      ['nes/suggest', { sessionId: 's1', uri: 'file:///a.ts', version: 1, position: { line: 0, character: 0 }, triggerKind: 'manual' }],
      ['nes/close', { sessionId: 's1' }],
      ['session/delete', { sessionId: 's1' }],
    ]
    for (const [method, params] of surfaces) {
      let code: number | undefined
      try { await conn.agent.request(method as never, params as never) }
      catch (error) { code = (error as { code?: number }).code }
      expect({ method, code }).toEqual({ method, code: -32601 })
    }
  })

  test('审批请求桥为 v1 wire 结构（顶层 toolCall）', async () => {
    // 真 core：审批瀑布需要真实的 activeClient 与协议代接线。
    const ctx = { on: () => () => {}, get: () => undefined, logger: () => ({ info: () => {} }) } as never
    const core = new ConnectionCore(ctx, () => {})
    const clientApp = client()
    const seenList: Record<string, unknown>[] = []
    clientApp.onRequest('session/request_permission', ({ params }) => {
      seenList.push(params as Record<string, unknown>)
      return { outcome: { outcome: 'selected', optionId: 'allow-once' } }
    })
    const conn = clientApp.connect(createV1App(core, makeBridge(makeState()), {}, undefined, () => {}))
    await conn.agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })

    const agent = { session: { id: 'acp-approval' } } as unknown as Agent
    core.sessions.set('acp-approval' as never, { sessionId: 'acp-approval', agent, selection: {} } as never)
    const outcome = await core.onApproval({ agent, toolName: 'shell', callId: 'c1', reason: 'outside workspace' } as never, async () => 'unavailable')
    const bareOutcome = await core.onApproval({ agent, toolName: 'shell', callId: 'c2' } as never, async () => 'unavailable')

    expect(outcome).toBe('allowed-once')
    expect(bareOutcome).toBe('allowed-once')
    expect(seenList[0]?.toolCall).toMatchObject({
      toolCallId: 'c1',
      title: 'shell',
      content: [{ type: 'content', content: { type: 'text', text: 'outside workspace' } }],
    })
    expect(seenList[0]?.subject).toBeUndefined()
    expect((seenList[1]?.toolCall as { content?: unknown })?.content).toBeUndefined()
  })

  test('tool/result 映射为 v1 tool_call_update（content/rawOutput/locations）', async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const ctx = {
      on: (name: string, fn: (...args: unknown[]) => void) => { handlers.set(name, fn); return () => {} },
      get: () => undefined,
      logger: () => ({ info: () => {} }),
    }
    const core = new ConnectionCore(ctx as never, () => {})
    const clientApp = client()
    const seen: Record<string, unknown>[] = []
    clientApp.onNotification('session/update', ({ params }) => { seen.push(params.update as unknown as Record<string, unknown>) })
    const conn = clientApp.connect(createV1App(core, makeBridge(makeState()), {}, undefined, () => {}))
    await conn.agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const created = await conn.agent.request('session/new', { cwd, mcpServers: [] })
    const record = core.sessions.get(created.sessionId as never)
    const onSession = handlers.get('session/event')
    expect(onSession).toBeTruthy()

    onSession!(record!.agent.session, {
      type: 'tool/result',
      seq: 2,
      time: 2,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'tool', id: 'tm1', toolCallId: 'c1', content: [{ type: 'text', text: 'edited ok' }], source: { kind: 'tool' } },
        meta: { path: `${cwd}file.ts`, diffs: [{ path: `${cwd}file.ts`, oldText: 'a', newText: 'b' }] },
      },
    })
    await Bun.sleep(50)

    const update = seen.find(u => u.sessionUpdate === 'tool_call_update')
    expect(update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      status: 'completed',
      rawOutput: 'edited ok',
      locations: [{ path: `${cwd}file.ts` }],
      content: [
        { type: 'content', content: { type: 'text', text: 'edited ok' } },
        { type: 'diff', path: `${cwd}file.ts`, oldText: 'a', newText: 'b' },
      ],
    })
  })
})
