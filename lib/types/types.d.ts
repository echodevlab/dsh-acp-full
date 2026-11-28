/** dsh-acp-full 插件配置类型（仅类型，无运行时代码）。@module dsh-acp-full */
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox';
/** 强制的 ACP 协议版本；`auto` 按客户端 initialize 请求协商。 */
export type ProtocolVersion = 'v1' | 'v2' | 'auto';
/** 已知的客户端适配；`devin` 用 session config options 代替 session modes。 */
export type ClientAdapter = 'devin';
/**
 * 客户端 runtime mode（审批档位）。
 *
 * 取自 T3 Code 的 `RuntimeMode`：`approval-required` < `auto-accept-edits` < `auto` < `full-access`，
 * 按宽严排列。客户端把它作为“本线程要不要问我”的旋钮，与 DSH 的权限预设（sandbox+approval
 * 打包）是两个正交的表面。
 */
export type ClientRuntimeMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access';
/**
 * runtime mode → DSH 权限预设的映射表。
 *
 * 存在的意义：客户端已经有自己的审批档位，让它再选一次 DSH 权限是重复劳动。
 * 把档位映射到预设后，ACP 侧的 `permission` config option 可以隐藏，权限完全由
 * 客户端档位驱动。
 *
 * 未出现在表里的 mode 表示“不干预”——保持会话当前的 permission 预设不变。
 */
export type RuntimeModeMapping = Partial<Record<ClientRuntimeMode, string>>;
export interface AcpFullConfig {
    /** 强制使用的 LLM provider 路由 id（可选；缺省时由 dsh 会话组合自行解析）。 */
    provider?: string;
    /** 强制使用的模型 id（可选）。 */
    model?: string;
    /** 每个会话模型请求的最大输出 token（可选）。 */
    maxTokens?: number;
    /** 强制的 ACP 协议版本（可选；缺省 `auto` 按客户端请求协商）。 */
    protocol?: ProtocolVersion;
    /** 客户端适配（可选；`devin` 用 session config options 暴露 mode，绕过 Devin Desktop 不支持的 session modes）。 */
    client?: ClientAdapter;
    /** 新会话的初始 sandbox 模式覆写（可选；缺省时由 dsh sandbox-policy 部署默认决定）。 */
    sandbox?: SandboxMode;
    /**
     * runtime mode → DSH 权限预设的映射（可选）。
     *
     * 给出后，服务端按客户端上报的 runtime mode 自动切换权限预设，而不再要求用户在
     * ACP 面板里单独选一次。未映射的 mode 不干预会话当前的权限预设。
     */
    runtimeModePresets?: RuntimeModeMapping;
    /**
     * 是否仍向客户端暴露 `permission` config option（可选，缺省 `true`）。
     *
     * 配了 {@link AcpFullConfig.runtimeModePresets} 且希望权限完全由客户端档位决定时设为
     * `false`，避免两个控件互相覆盖。
     */
    exposePermissionOption?: boolean;
}
//# sourceMappingURL=types.d.ts.map