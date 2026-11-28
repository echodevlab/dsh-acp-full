/** 入站 wire 规范化：补齐客户端省略的协议判别字段。@module dsh-acp-full/server/wire */

import type { Stream as WireStream } from '@agentclientprotocol/sdk/experimental/v2'

/** 唯一需要规范化的方法：ACP v2 把取值建模为带 `type` 判别的 union。 */
const CONFIG_OPTION_METHOD = 'session/set_config_option'

/**
 * 给 `session/set_config_option` 的裸值补上 `type` 判别。
 *
 * ACP v2 draft 把取值建模为带 `type` 判别的 union（`type: 'id'` / `type: 'boolean'`），
 * 而多数客户端（含 T3 Code）沿 v1 习惯直接发 `{ sessionId, configId, value }`；SDK
 * 的严格 schema 会把这种载荷判成 Invalid params，配置切换全部失败。
 *
 * 兼容层放在 wire 上而不是替换内置 parser：SDK 可能禁止替换内置方法 parser
 * （`Cannot replace the built-in ACP v2 request parser`），wire 层在消息进入协议
 * 路由之前工作，不受该限制。v2.ts 里的同名 parser 是这条路径之外的兜底，两者
 * 都是幂等的（已有 `type` 的载荷原样通过）。
 *
 * 只补判别、不改语义：已有 `type` 的载荷原样通过，非字符串/布尔的取值也原样交给
 * SDK 拒绝。v1 的同一方法接受该字段，因此这里不区分协议版本。
 * @param call - 一条 JSON-RPC 调用（请求或通知）。
 * @returns 原对象，或在需要补齐时的新对象。
 */
function normalizeCall<T>(call: T): T {
  if (typeof call !== 'object' || call === null) return call
  const record = call as Record<string, unknown>
  if (record.method !== CONFIG_OPTION_METHOD) return call
  const params = record.params
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return call
  const payload = params as Record<string, unknown>
  if (payload.type !== undefined) return call
  const value = payload.value
  if (typeof value !== 'string' && typeof value !== 'boolean') return call
  return { ...record, params: { ...payload, type: typeof value === 'boolean' ? 'boolean' : 'id' } } as T
}

/**
 * 规范化一条 wire 消息；批量消息逐条处理。
 * @param message - 单条消息或非空批量数组。
 * @returns 规范化后的消息（必要时为新对象）。
 */
export function normalizeWireMessage<T>(message: T): T {
  if (!Array.isArray(message)) return normalizeCall(message)
  return message.map(entry => normalizeCall(entry)) as T
}

/**
 * 在入站方向挂上规范化：返回的流对上层与原始流等价，只是在消息被读取前补齐判别字段。
 * 出站方向直接复用原始 writable，不做任何改写。
 * @param stream - 路由器入口的 wire 流。
 * @returns 规范化后的 wire 流。
 */
export function normalizeWireStream(stream: WireStream): WireStream {
  const readable = stream.readable.pipeThrough(new TransformStream({
    transform(message, controller) {
      controller.enqueue(normalizeWireMessage(message))
    },
  }))
  return { readable, writable: stream.writable }
}
