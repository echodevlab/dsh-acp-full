/** wire 规范化单测：客户端省略 `type` 判别时的补齐规则。@module dsh-acp-full/tests/wire */

import { describe, expect, test } from 'bun:test'
import { normalizeWireMessage } from '../src/server/wire.ts'

/** 构造一条 `session/set_config_option` 请求。 */
function configRequest(params: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: '2.0', id: 1, method: 'session/set_config_option', params }
}

describe('normalizeWireMessage', () => {
  test('裸字符串值补成 type: id', () => {
    const message = normalizeWireMessage(configRequest({ sessionId: 's1', configId: 'model', value: 'gpt' }))
    expect((message as { params: unknown }).params).toEqual({ sessionId: 's1', configId: 'model', value: 'gpt', type: 'id' })
  })

  test('裸布尔值补成 type: boolean', () => {
    const message = normalizeWireMessage(configRequest({ sessionId: 's1', configId: 'flag', value: true }))
    expect((message as { params: { type?: string } }).params.type).toBe('boolean')
  })

  test('已有 type 的载荷原样通过', () => {
    const original = configRequest({ sessionId: 's1', configId: 'model', value: 'gpt', type: 'custom' })
    expect((normalizeWireMessage(original) as { params: unknown }).params).toEqual(original.params)
  })

  test('其他方法不受影响', () => {
    const original = { jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's1', prompt: [] } }
    expect(normalizeWireMessage(original)).toBe(original)
  })

  test('非字符串/布尔的取值交给 SDK 拒绝，不臆造判别', () => {
    const original = configRequest({ sessionId: 's1', configId: 'model', value: { nested: true } })
    expect((normalizeWireMessage(original) as { params: { type?: string } }).params.type).toBeUndefined()
  })

  test('批量消息逐条规范化', () => {
    const batch = [configRequest({ sessionId: 's1', configId: 'model', value: 'gpt' }), { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} }]
    const normalized = normalizeWireMessage(batch) as { params?: { type?: string } }[]
    expect(normalized[0]?.params?.type).toBe('id')
    expect(normalized[1]?.params).toEqual({})
  })
})
