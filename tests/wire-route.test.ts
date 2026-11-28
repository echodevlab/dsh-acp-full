/** wire 路由集成测试：真实协议路由 + 规范化流，验证 stdio 路径上的裸值兼容。@module dsh-acp-full/tests/wire-route */

import { describe, expect, test } from 'bun:test'
import { PROTOCOL_VERSION, agentProtocolRouter } from '@agentclientprotocol/sdk/experimental/v2'
import type { AnyWireMessage } from '@agentclientprotocol/sdk/jsonrpc'
import { normalizeWireStream } from '../src/server/wire.ts'
import { createV2App } from '../src/server/v2.ts'
import { cwd, makeBridge, makeCore, makeState } from './helpers.ts'

/**
 * 把两个内存流接成一条 wire 连接：客户端写入 → 规范化 → agent；agent 回复 → 客户端。
 *
 * 用真实的路由器而不是 in-process `client().connect(app)`：后者直连 agent app，
 * 绕过 wire 层，而客户端兼容恰好落在那一层。
 */
function connectOverWire() {
  const state = makeState()
  const app = createV2App(makeCore(state), makeBridge(state), {}, undefined, () => {})
  const toAgent = new TransformStream<AnyWireMessage, AnyWireMessage>()
  const toClient = new TransformStream<AnyWireMessage, AnyWireMessage>()
  const router = agentProtocolRouter().withV2(app)
  router.connect(normalizeWireStream({ readable: toAgent.readable, writable: toClient.writable }))
  return {
    state,
    write: (message: unknown) => {
      const writer = toAgent.writable.getWriter()
      void writer.write(message as AnyWireMessage)
      writer.releaseLock()
    },
    read: async (): Promise<Record<string, unknown>> => {
      const reader = toClient.readable.getReader()
      const { value } = await reader.read()
      reader.releaseLock()
      return value as Record<string, unknown>
    },
  }
}

describe('wire 规范化（真实路由）', () => {
  test('省略 type 判别的 set_config_option 仍然生效', async () => {
    const conn = connectOverWire()
    conn.write({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        info: { name: 'wire-client', title: 'Wire Client', version: '0.0.0' },
      },
    })
    expect((await conn.read()).id).toBe(1)

    conn.write({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd, mcpServers: [] },
    })
    const created = await conn.read()
    const sessionId = (created.result as { sessionId: string }).sessionId

    // 裸字符串：T3 Code 沿 v1 习惯这么发，SDK 1.4 的严格 schema 会拒绝。
    conn.write({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/set_config_option',
      params: { sessionId, configId: 'sandbox', value: 'workspace-write' },
    })
    const response = await conn.read()
    expect(response.error).toBeUndefined()
    const options = (response.result as { configOptions: { configId: string; currentValue: unknown }[] }).configOptions
    expect(options.find(option => option.configId === 'sandbox')?.currentValue).toBe('workspace-write')
  })
})
