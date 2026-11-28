/** dsh durable session 事件 → 版本中立更新。@module dsh-acp-full/server/mapping */

import { isAbsolute, resolve } from 'node:path'
import type { StopReason, ToolCallStatus, ToolKind } from '@agentclientprotocol/sdk'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { expandAssistantStream } from '@deepseek-ai/dsh-llm'
import type { AssistantStreamRecord, ContentBlock as DshContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionEventMap, TurnEndReason } from '@deepseek-ai/dsh-session'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
// Side-effect type imports: declaration-merge the plugin-owned session events this mapping reads.
import type {} from '@deepseek-ai/dsh-tool-todo'
import type {} from '@deepseek-ai/dsh-session-title'

/** 中立内容：text 立即可用；image 由传输层经附件服务异步解析字节；diff 携带文件修改。 */
export type NeutralContent =
  | { type: 'text'; text: string }
  | { type: 'image'; ref: ImageAttachmentRef }
  | { type: 'diff'; path: string; oldText: string | null; newText: string }

export interface NeutralPlanEntry {
  content: string
  priority: 'low' | 'medium' | 'high'
  status: 'pending' | 'in_progress' | 'completed'
}

export interface NeutralCommand {
  name: string
  description: string
}

export interface NeutralLocation {
  path: string
  line?: number
}

/** 版本中立的会话更新；v1/v2 传输层各自转换。 */
export type NeutralUpdate =
  | { kind: 'user_message_chunk'; messageId: string; content: NeutralContent }
  | { kind: 'agent_message_chunk'; messageId: string; content: NeutralContent }
  | { kind: 'agent_thought_chunk'; messageId: string; content: NeutralContent }
  | { kind: 'tool_call'; toolCallId: string; title: string; toolKind: ToolKind; status: ToolCallStatus; name: string; rawInput: unknown; content?: NeutralContent[]; locations?: NeutralLocation[] }
  | { kind: 'tool_call_update'; toolCallId: string; status: ToolCallStatus; title?: string; toolKind?: ToolKind; content?: NeutralContent[]; locations?: NeutralLocation[]; rawOutput?: unknown }
  | { kind: 'plan'; entries: NeutralPlanEntry[] }
  | { kind: 'plan_removed' }
  | { kind: 'current_mode_update'; modeId: string }
  | { kind: 'session_info_update'; title: string }
  | { kind: 'available_commands_update'; commands: NeutralCommand[] }
  | { kind: 'state_update'; state: 'idle' | 'running'; stopReason?: StopReason }

export interface MapEventOptions {
  expandStream?: boolean
  cwd?: string
  callView?: ToolCallView
  resultView?: ToolResultView
}

/** assistant 消息的合成 id：把流式 chunk 关联到其 turn/step。 */
export function assistantMessageId(turn: number, step: number): string {
  return `assistant-${turn}-${step}`
}

/** dsh 工具名 → ACP 工具类别（按名字启发式；无匹配时 `other`）。 */
export function toolKindFor(name: string): ToolKind {
  if (/(shell|bash|pwsh|powershell|terminal|exec|run|process)/i.test(name)) return 'execute'
  if (/(todo|plan|think)/i.test(name)) return 'think'
  if (/(switch_mode|plan_mode)/i.test(name)) return 'switch_mode'
  if (/(grep|glob|search|find|rg)/i.test(name)) return 'search'
  if (/(read|cat|list|ls)/i.test(name)) return 'read'
  if (/(remove|delete)/i.test(name)) return 'delete'
  if (/(move|rename)/i.test(name)) return 'move'
  if (/(write|edit|patch|replace|create)/i.test(name)) return 'edit'
  if (/(fetch|http|web|url)/i.test(name)) return 'fetch'
  return 'other'
}

/** dsh turn 结束原因 → ACP stop reason（与 dsh 核心 codec 约定一致）。 */
export function stopReasonFor(reason: TurnEndReason): StopReason {
  switch (reason.kind) {
    case 'completed': return 'end_turn'
    case 'interrupted':
    case 'aborted': return 'cancelled'
    default: {
      // Merge-extensible union：插件扩展的 kind（如 agent-loop 的 max-tokens）按字面名映射。
      const kind = (reason as { kind?: string }).kind
      if (kind === 'max-tokens') return 'max_tokens'
      return 'end_turn' // blocked、error 与未来扩展
    }
  }
}

/** dsh 内容块 → 中立内容（reasoning/tool 块与未知块跳过）。 */
export function contentToNeutral(blocks: readonly DshContentBlock[]): NeutralContent[] {
  const result: NeutralContent[] = []
  for (const block of blocks) {
    if (block.type === 'text') result.push({ type: 'text', text: block.text })
    else if (block.type === 'image') result.push({ type: 'image', ref: block.attachment })
  }
  return result
}

/** 中立内容 → 纯文本（v1 rawOutput 等）。 */
export function neutralToText(content: readonly NeutralContent[]): string {
  const parts: string[] = []
  for (const item of content) if (item.type === 'text') parts.push(item.text)
  return parts.join('\n')
}

/** 最大工具结果输出字符数（wire 边界）。 */
const MAX_TOOL_OUTPUT_CHARS = 64 * 1024

/** 把工具输出截断到 wire 边界。 */
export function clipText(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text
  return text.slice(0, MAX_TOOL_OUTPUT_CHARS) + '\n[output truncated]'
}

/** 安全解析工具调用参数 JSON；失败时返回原始字符串。 */
export function parseToolArguments(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/** 一个文件 diff 的最小结构（dsh-tool-fs 的 meta.diffs 条目）。 */
interface ResultFileDiff {
  path: string
  oldText: string | null
  newText: string
}

/**
 * 从 tool/result 事件的 meta 字段窄化出文件修改 diff 列表。
 * dsh-tool-fs 的 write/edit 工具把 { diffs: FileDiff[] } 写进 meta，
 * 每条 FileDiff = { path, oldText: string | null, newText: string }。
 * @param meta - tool/result 事件的 meta 字段（不透明 JSON）。
 * @returns 验证通过的 diff 列表；缺失或格式不符时返回空数组。
 */
function diffsFromResultMeta(meta: unknown): ResultFileDiff[] {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return []
  const diffs = (meta as Record<string, unknown>).diffs
  if (!Array.isArray(diffs) || diffs.length === 0) return []
  const result: ResultFileDiff[] = []
  for (const item of diffs) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return []
    const { path, oldText, newText } = item as Record<string, unknown>
    if (typeof path !== 'string') return []
    if (oldText !== null && typeof oldText !== 'string') return []
    if (typeof newText !== 'string') return []
    result.push({ path, oldText: oldText as string | null, newText })
  }
  return result
}

/** 跨平台绝对路径判定（兼顾 Windows 盘符路径在非 Windows 单测环境）。 */
function isAbsoluteFilePath(path: string): boolean {
  return isAbsolute(path) || /^[A-Za-z]:[/\\]/.test(path)
}

/** 有 cwd 时把相对路径解析为绝对路径，满足 ACP AbsolutePath 约束。 */
function resolveLocationPath(path: string, cwd?: string): string {
  if (isAbsoluteFilePath(path)) return path
  if (cwd !== undefined && cwd.length > 0 && isAbsoluteFilePath(cwd)) return resolve(cwd, path)
  return path
}

/** 向去重表里记录一个绝对路径位置，已有同路径时补充缺失的 line。 */
function pushLocation(map: Map<string, NeutralLocation>, path: unknown, line?: unknown, cwd?: string): void {
  if (typeof path !== 'string' || path.trim().length === 0) return
  const resolved = resolveLocationPath(path, cwd)
  if (!isAbsoluteFilePath(resolved)) return
  const validLine = typeof line === 'number' && Number.isInteger(line) && line >= 0 ? line : undefined
  const existing = map.get(resolved)
  if (!existing) {
    map.set(resolved, validLine !== undefined ? { path: resolved, line: validLine } : { path: resolved })
  } else if (existing.line === undefined && validLine !== undefined) {
    existing.line = validLine
  }
}

/**
 * 从 tool/result 的 meta 字段提取绝对路径位置列表（read/write/edit/patch/grep）。
 * 有 cwd 时相对路径会先解析为绝对路径；否则仅保留绝对路径。
 */
function locationsFromResultMeta(meta: unknown, cwd?: string): NeutralLocation[] {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return []
  const record = meta as Record<string, unknown>
  const byPath = new Map<string, NeutralLocation>()
  pushLocation(byPath, record.path, record.offset, cwd)
  if (Array.isArray(record.diffs)) {
    for (const item of record.diffs) {
      if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        pushLocation(byPath, (item as Record<string, unknown>).path, undefined, cwd)
      }
    }
  }
  if (record.shape === 'matches' && Array.isArray(record.files)) {
    for (const file of record.files) {
      if (typeof file !== 'object' || file === null || Array.isArray(file)) continue
      const f = file as Record<string, unknown>
      const firstMatch = Array.isArray(f.matches) && f.matches.length > 0 ? f.matches[0] : undefined
      const line = typeof firstMatch === 'object' && firstMatch !== null ? (firstMatch as Record<string, unknown>).lineNumber : undefined
      pushLocation(byPath, f.path, line, cwd)
    }
  }
  return [...byPath.values()]
}

/** 从工具调用参数对象提取常见文件位置（无 ToolCallView 时兜底）。 */
function locationsFromArgs(rawInput: unknown, cwd?: string): NeutralLocation[] {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return []
  const args = rawInput as Record<string, unknown>
  const byPath = new Map<string, NeutralLocation>()
  pushLocation(byPath, args.file_path ?? args.path, args.offset ?? args.line, cwd)
  return [...byPath.values()]
}

/** 把 dsh ToolCallView 投影为 ACP 标准 tool_call 字段。 */
function mapToolCall(
  callId: string,
  name: string,
  rawInput: unknown,
  callView: ToolCallView | undefined,
  cwd: string | undefined,
): NeutralUpdate {
  let title = name
  let toolKind = toolKindFor(name)
  const content: NeutralContent[] = []
  const byPath = new Map<string, NeutralLocation>()

  if (callView?.card === 'generic') {
    if (callView.title.trim().length > 0) title = callView.title
    if (callView.kind !== undefined) toolKind = callView.kind
    if (callView.content) content.push(...contentToNeutral(callView.content))
    if (callView.locations) {
      for (const loc of callView.locations) pushLocation(byPath, loc.path, loc.line, cwd)
    }
  } else if (callView?.card === 'terminal') {
    if (callView.title.trim().length > 0) title = callView.title
    toolKind = 'execute'
    if (callView.description && callView.description.trim().length > 0) {
      content.push({ type: 'text', text: callView.description })
    }
  } else if (callView?.card === 'diff') {
    if (callView.title.trim().length > 0) title = callView.title
    toolKind = 'edit'
    for (const diff of callView.diffs) {
      const path = resolveLocationPath(diff.path, cwd)
      content.push({ type: 'diff', path, oldText: diff.oldText, newText: diff.newText })
      pushLocation(byPath, path, undefined, cwd)
    }
    if (callView.locations) {
      for (const loc of callView.locations) pushLocation(byPath, loc.path, loc.line, cwd)
    }
  } else {
    for (const loc of locationsFromArgs(rawInput, cwd)) pushLocation(byPath, loc.path, loc.line, cwd)
  }

  const locations = [...byPath.values()]
  return {
    kind: 'tool_call',
    toolCallId: callId,
    title,
    toolKind,
    status: 'in_progress',
    name,
    rawInput,
    ...(content.length > 0 ? { content } : {}),
    ...(locations.length > 0 ? { locations } : {}),
  }
}

/** 把 dsh ToolResultView + durable result 投影为 ACP 标准 tool_call_update 字段。 */
function mapToolResult(
  data: SessionEventMap['tool/result'],
  resultView: ToolResultView | undefined,
  cwd: string | undefined,
): NeutralUpdate {
  const { message, error } = data
  const failed = error !== undefined || message.isError === true
  const messageContent = contentToNeutral(message.content)
  if (messageContent.length === 0 && error !== undefined) {
    messageContent.push({ type: 'text', text: error.reason ?? `${error.name}: ${error.code}` })
  }
  const meta = (data as { meta?: unknown }).meta
  const rawText = neutralToText(messageContent)
  const rawOutput = rawText.length > 0 ? clipText(rawText) : undefined

  const title = resultView?.title !== undefined && resultView.title.trim().length > 0 ? resultView.title : undefined
  const content: NeutralContent[] = []
  const byPath = new Map<string, NeutralLocation>()

  if (resultView?.card === 'diff') {
    content.push(...messageContent)
    for (const diff of resultView.diffs) {
      const path = resolveLocationPath(diff.path, cwd)
      content.push({ type: 'diff', path, oldText: diff.oldText, newText: diff.newText })
      pushLocation(byPath, path, undefined, cwd)
    }
  } else if (resultView?.card === 'read') {
    content.push(...(resultView.content ? contentToNeutral(resultView.content) : messageContent))
    pushLocation(byPath, resultView.path, resultView.offset, cwd)
  } else if (resultView?.card === 'generic') {
    content.push(...(resultView.content ? contentToNeutral(resultView.content) : messageContent))
  } else if (resultView?.card === 'search') {
    content.push(...messageContent)
    if (resultView.shape === 'matches') {
      for (const file of resultView.files) pushLocation(byPath, file.path, file.matches[0]?.lineNumber, cwd)
    } else {
      for (const path of resultView.paths) pushLocation(byPath, path, undefined, cwd)
    }
  } else if (resultView?.card === 'terminal') {
    if (messageContent.length > 0) content.push(...messageContent)
    else if (resultView.output !== undefined && resultView.output.length > 0) {
      content.push({ type: 'text', text: resultView.output })
    }
  } else {
    content.push(...messageContent)
    for (const diff of diffsFromResultMeta(meta)) {
      const path = resolveLocationPath(diff.path, cwd)
      content.push({ type: 'diff', path, oldText: diff.oldText, newText: diff.newText })
      pushLocation(byPath, path, undefined, cwd)
    }
  }

  for (const loc of locationsFromResultMeta(meta, cwd)) {
    pushLocation(byPath, loc.path, loc.line, cwd)
  }
  const locations = [...byPath.values()]
  return {
    kind: 'tool_call_update',
    toolCallId: message.toolCallId,
    status: failed ? 'failed' : 'completed',
    ...(title !== undefined ? { title } : {}),
    ...(content.length > 0 ? { content } : {}),
    ...(locations.length > 0 ? { locations } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
  }
}

/**
 * 把一段持久化的 assistant 流展开为增量更新。
 *
 * 只在回放历史时使用：实时连接已经通过 `agent/assistant-stream` 逐帧发过同样的内容。
 * @param data - `assistant/message` 事件的数据。
 * @returns text / reasoning 增量与图片块更新。
 */
export function expandAssistantStreamUpdates(data: SessionEventMap['assistant/message']): NeutralUpdate[] {
  const { turn, step, stream } = data
  const messageId = assistantMessageId(turn, step)
  const updates: NeutralUpdate[] = []
  for (const { chunk } of expandAssistantStream(stream as readonly AssistantStreamRecord[])) {
    if (chunk.type === 'text-delta') {
      updates.push({ kind: 'agent_message_chunk', messageId, content: { type: 'text', text: chunk.text } })
    }
    else if (chunk.type === 'reasoning-delta') {
      updates.push({ kind: 'agent_thought_chunk', messageId, content: { type: 'text', text: chunk.text } })
    }
    else if (chunk.type === 'block-end' && chunk.block.type === 'image') {
      updates.push({ kind: 'agent_message_chunk', messageId, content: { type: 'image', ref: chunk.block.attachment } })
    }
  }
  return updates
}

/**
 * 一个 durable 会话事件 → 中立更新序列。
 * 不产生更新的边界事件（turn/step 等）返回空数组。
 *
 * `assistant/message` 的流只在回放时展开：实时连接的内容已由 `agent/assistant-stream`
 * 逐帧发出，重复展开会让客户端看到两份相同文本。
 * @param event - 已提交的会话事件。
 * @param options - `expandStream` 为真时展开 assistant 流（回放历史用）。
 * @returns 该事件产生的全部中立更新。
 */
export function mapSessionEvent(event: SessionEvent, options?: MapEventOptions): NeutralUpdate[] {
  const expandStream = options?.expandStream === true
  const { type, data } = event
  const rawType = type as string
  // 插件扩展事件（plan/mode、session/title）不在核心 SessionEventMap 联合内，先按字面结构收窄。
  if (rawType === 'plan/mode') {
    const active = (data as { active?: unknown }).active
    return [{ kind: 'current_mode_update', modeId: active === true ? 'plan' : 'default' }]
  }
  if (rawType === 'session/title') {
    const title = (data as { title?: unknown }).title
    return typeof title === 'string' ? [{ kind: 'session_info_update', title }] : []
  }
  switch (type) {
    case 'user/message': {
      const message = data as SessionEventMap['user/message']
      const content = contentToNeutral(message.content)
      if (content.length === 0) return []
      return content.map(item => ({ kind: 'user_message_chunk' as const, messageId: message.id, content: item }))
    }
    case 'assistant/message': {
      // 0.2 把每个 step 的完整模型流随结算事件持久化（`stream`），取代了逐块的
      // `assistant/chunk` 事件。
      //
      // 实时连接上这些增量已由 `agent/assistant-stream` 逐帧发出，这里再发一遍会让
      // 客户端看到重复文本。因此只有**回放**（session/load、resume 重放历史）才展开
      // 该流；`ConnectionCore` 通过 replay 路径显式传入 `expandStream: true`。
      return expandStream === true ? expandAssistantStreamUpdates(data as SessionEventMap['assistant/message']) : []
    }
    case 'assistant/attempt': {
      // 0.2 起模型流以 `assistant/message.stream` 的形式随结算事件持久化，
      // 不再有独立的 `assistant/chunk` 事件。注意：这一事件不产生模型可见消息
      // （失败/重试的尝试被保留，但没有 surface 内容），因此不回放给客户端。
      return []
    }
    case 'tool/call': {
      const { callId, name, arguments: raw } = data as SessionEventMap['tool/call']
      return [mapToolCall(callId, name, parseToolArguments(raw), options?.callView, options?.cwd)]
    }
    case 'tool/result': {
      return [mapToolResult(data as SessionEventMap['tool/result'], options?.resultView, options?.cwd)]
    }
    case 'todo/write': {
      const { todos } = data as SessionEventMap['todo/write']
      if (todos.length === 0) return [{ kind: 'plan_removed' }]
      return [{
        kind: 'plan' as const,
        entries: todos.map((todo: { content: string; status: NeutralPlanEntry['status'] }) => ({
          content: todo.content,
          priority: 'medium' as const,
          status: todo.status,
        })),
      }]
    }
    case 'request/header': {
      const { header } = data as SessionEventMap['request/header']
      const tools = header.tools
      if (!tools || tools.length === 0) return []
      return [{
        kind: 'available_commands_update' as const,
        commands: tools.map(tool => ({ name: tool.name, description: tool.description })),
      }]
    }
    default: return []
  }
}
