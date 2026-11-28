/**
 * preset 声明的静态审计：packaged patch 里的每一行都要能被真正组合起来。
 * @module dsh-acp-full/tests/presets
 *
 * 这里只做不需要 dsh 运行时的检查（读 patch 文本，不引依赖），因为预设组合失败的
 * 形态是**静默**的：registry 把组合不起来的 preset 标成 `broken`，`listPresets()`
 * 按设计把它从 mode 选择器里滤掉，于是客户端只看到一个「少了几档」的下拉框，没有
 * 任何错误。这正是 `standard` / `ptc` 曾经一起消失、只剩 `minimal` 的原因——两个
 * preset 都重复声明了宿主已经挂过的 `dsh-working-directory`，该服务因此注册两次，
 * 组合在 `presets.list()` 里被判 broken。
 */

import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'bun:test'

/** packaged 的 preset patch 文件名（与 package.json `dsh.bundle.patch` 一致）。 */
const PATCHES = ['standard', 'ptc', 'minimal'] as const

function readPatch(preset: string): string {
  return readFileSync(new URL(`../presets/${preset}.patch.yml`, import.meta.url), 'utf8')
}

/** 抽出所有插件引用（`name:` 行），按出现顺序。 */
function pluginNames(text: string): string[] {
  return [...text.matchAll(/^\s*(?:-\s+)?name:\s*'([^']+)'\s*$/gm)].map(match => match[1]!)
}

/** 抽出所有行 id（`id:` 行），按出现顺序。 */
function rowIds(text: string): string[] {
  return [...text.matchAll(/^\s*(?:-\s+)?id:\s*([\w-]+)\s*$/gm)].map(match => match[1]!)
}

describe('preset 声明', () => {
  test('每个 packaged patch 只声明一个 preset，且身份与文件名一致', () => {
    for (const preset of PATCHES) {
      const text = readPatch(preset)
      const declarations = pluginNames(text).filter(name => name === '@deepseek-ai/dsh-agent-preset')
      expect(declarations).toHaveLength(1)
      // `config.id` 是 preset 身份，应恰好是该文件名一次
      const declared = rowIds(text).filter(id => (PATCHES as readonly string[]).includes(id))
      expect(declared).toEqual([preset])
    }
  })

  /**
   * 行 id 在 preset 内必须唯一。
   *
   * 同一个插件挂两次是**合法**的（`dsh-tool-subagent` 就同时提供 `subagent` 与
   * `subagent_fork` 两行），但两行的行 id 必须不同——id 是 preset 内定位与切换的
   * 唯一键，重了就无法区分是哪一行。
   */
  test('同一个 preset 里不重复使用同一个行 id', () => {
    for (const preset of PATCHES) {
      const ids = rowIds(readPatch(preset))
      const duplicated = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))]
      expect(duplicated).toEqual([])
    }
  })

  /**
   * 宿主已挂的服务型插件不能在 preset 里再挂一次。
   *
   * `dsh-working-directory` 是一个服务（`ctx.workingDirectory`），不是工具：它由
   * `dsh-base` 在根组合里挂载一次，工具插件（`dsh-tool-bash`、`dsh-tool-fs`、…）
   * 通过 `inject: ['workingDirectory']` 消费它。preset 再挂一遍会让第二次注册抛
   * `service "workingDirectory" has been registered`，整个 preset 被判 broken 并从
   * mode 列表里静默消失。工具侧不需要它，因此这里断言它不出现在任何 preset 里。
   */
  test('preset 不重复挂载宿主已经提供的 working-directory 服务', () => {
    for (const preset of PATCHES) {
      const offenders = pluginNames(readPatch(preset)).filter(name => name === '@deepseek-ai/dsh-working-directory')
      expect(offenders).toEqual([])
    }
  })
})
