/**
 * 真实启动 smoke：用 0.2.3-alpha.2 的临时 profile 起一个 ACP 服务器，
 * 走「initialize → session/new → session/set_config_option（裸值） → 断开」。
 *
 * 目的是验证两件事：新版 dsh 能把 preset + 工具面组合起来，以及 T3 Code 那种
 * 省略 `type` 判别的载荷在真实 stdio 路径上确实被补齐、配置切换真的落地。
 * 用法：bun run scripts/smoke-0.2.3.ts [profileName]
 * 运行时默认取 PATH 上的 `dsh`；要验证另一份安装就设 `DSH_BIN`（可指向 bin.js）。
 * 指向 bin.js 时还必须给 `DSH_NODE`：dsh 0.2.3 的原生模块按 V8 版本加载，而脚本本身
 * 可能跑在 bun 下（`process.execPath` 此时是 bun，不是 Node），用错宿主会以
 * `node-addon-require-builtin unsupported` 在主机准备阶段失败。
 * 例如：DSH_BIN=<tmp>/node_modules/@deepseek-ai/dsh/lib/bin.js DSH_NODE=<node26.13+/node.exe>
 */
import { spawn } from 'node:child_process'

const profile = process.argv[2] ?? 'acpdev-next'
const bin = process.env.DSH_BIN
const node = process.env.DSH_NODE ?? process.execPath
// 指向 bin.js 时用 Node 起，指向可执行文件时直接执行；两者都保持 stdio 为管道。
const child = bin === undefined
  ? spawn('dsh', ['--profile', profile], { stdio: ['pipe', 'pipe', 'pipe'], shell: true })
  : bin.endsWith('.js')
    ? spawn(node, [bin, '--profile', profile], { stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn(bin, ['--profile', profile], { stdio: ['pipe', 'pipe', 'pipe'], shell: true })

let pending = ''
const waiters = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: unknown) => void }>()
let stderr = ''

child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
child.stdout.on('data', (chunk: Buffer) => {
  pending += chunk.toString()
  let index = pending.indexOf('\n')
  while (index >= 0) {
    const line = pending.slice(0, index).trim()
    pending = pending.slice(index + 1)
    if (line.length > 0) {
      try {
        const message = JSON.parse(line) as Record<string, unknown>
        const id = typeof message.id === 'number' ? message.id : undefined
        if (id !== undefined) waiters.get(id)?.resolve(message)
      } catch {
        // 非 JSON 行忽略（启动日志偶尔混进 stdout）
      }
    }
    index = pending.indexOf('\n')
  }
})

let nextId = 1
const request = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const id = nextId++
  const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
    waiters.set(id, { resolve, reject })
    setTimeout(() => { if (waiters.delete(id)) reject(new Error(`${method} timed out`)) }, 120_000)
  })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return promise
}

const fail = (message: string): never => {
  console.error(`FAIL: ${message}`)
  console.error('--- stderr ---')
  console.error(stderr.slice(-4000))
  child.kill()
  process.exit(1)
}

try {
  // v2 是 T3 Code 实际使用的协议面；v1 只在 `client: devin` 时才公布 config options，
  // 走 v1 会得到 "session config options are not supported by dsh"（设计如此）。
  const init = await request('initialize', {
    protocolVersion: 2,
    capabilities: {},
    info: { name: 'smoke-0.2.3', title: 'Smoke 0.2.3', version: '0.0.0' },
  })
  if (init.error) fail(`initialize failed: ${JSON.stringify(init.error)}`)
  const result = init.result as { protocolVersion?: number, info?: { name?: string } }
  console.log('initialize ok; negotiated =', result.protocolVersion, '; agent =', result.info?.name)

  const created = await request('session/new', { cwd: process.cwd(), mcpServers: [] })
  if (created.error) fail(`session/new failed: ${JSON.stringify(created.error)}`)
  const sessionId = (created.result as { sessionId: string }).sessionId
  const createdOptions = (created.result as { configOptions?: { configId: string }[] }).configOptions ?? []
  console.log('session/new ok:', sessionId)
  console.log('configOptions:', createdOptions.map(option => option.configId).join(', ') || '(none)')

  // T3 Code 的写法：没有 type 判别，值就是裸字符串。
  const switched = await request('session/set_config_option', {
    sessionId,
    configId: 'permission',
    value: 'danger-full-access',
  })
  if (switched.error) fail(`set_config_option (bare permission) failed: ${JSON.stringify(switched.error)}`)
  const options = (switched.result as { configOptions?: { configId: string; currentValue?: unknown }[] }).configOptions ?? []
  const permission = options.find(option => option.configId === 'permission')
  console.log('set_config_option ok; permission =', JSON.stringify(permission?.currentValue))
  if (permission?.currentValue !== 'danger-full-access') fail(`permission did not take effect: ${JSON.stringify(permission?.currentValue)}`)

  console.log('PASS: 0.2.3-alpha.2 boots, composes presets, and accepts the bare config payload')
  child.stdin.end()
  setTimeout(() => { child.kill(); process.exit(0) }, 1500)
}
catch (error) {
  fail(String(error))
}
