import type { z } from 'zod';
import type { ApiRequest } from './routeTypes.d.ts';

/**
 * 标准化 MCP 鉴权上下文（所有鉴权策略统一产出）
 */
export interface McpAuthContext {
  /** 鉴权来源策略标识，如 'pat' | 'oauth' | 'custom' */
  strategy: string;
  /** 令牌/会话唯一 ID */
  tokenId: string;
  /** 绑定用户 UID（系统级静态令牌可为 null） */
  uid: number | null;
  /** 令牌名称/主体标识 */
  name: string;
  /** 脱敏前缀，如 'mbt_9f3a1c2b' */
  tokenPrefix: string;
  /** 标准化的调用端设备标识，默认 `mcp:${tokenPrefix || 'agent'}` */
  deviceId: string;
  /** 授予的实时有效权限 Scope 列表（已与用户当前角色权限取交集） */
  scopes: string[];
  /** 绑定用户当前持有的角色列表 */
  roles?: string[];
  /** 调用来源真实 IP */
  clientIp: string;
  /** 原始扩展元数据（供 OAuth/自定义策略透传） */
  extra?: Record<string, any>;
}

/**
 * 传给 Tool / Resource / Prompt handler 的运行时上下文
 */
export interface McpToolContext {
  readonly auth: Readonly<McpAuthContext>;
  readonly uid: number | null;
  readonly roles: ReadonlyArray<string>;
  readonly deviceId: string;
  readonly clientIp: string;
  readonly moduleName: string;
  readonly isGateway: boolean;
  readonly req: ApiRequest;
}

/**
 * 单个 MCP Tool 声明
 */
export interface McpToolDefinition {
  /** 独立端点中的工具名，如 'list_tabs' */
  name: string;
  /** 可选：在聚合网关 `/mcp` 中的覆盖名；省略时按 `${namespace}_${name}` 生成 */
  gatewayName?: string;
  /** 可选：工具展示标题 */
  title?: string;
  /** 工具功能描述（面向 LLM） */
  description: string;
  /** Zod Raw Shape 入参定义 */
  inputSchema?: Record<string, z.ZodTypeAny>;
  /** 所需权限 Scope（字符串或字符串数组，满足全部才放行；为空表示仅需通过模块鉴权） */
  scopes?: string | string[];
  /** 工具注解（透传给 MCP SDK annotations，如 readOnlyHint / destructiveHint） */
  annotations?: Record<string, any>;
  /**
   * 业务执行函数：
   * - 返回普通 JS 对象/数组/字符串时，底座自动封装为 text JSON content；
   * - 若通过 `rawMcpResult(result)` 标记，则原样透传为原生 MCP CallToolResult。
   */
  handler: (args: Record<string, any>, ctx: McpToolContext) => any | Promise<any>;
}

/**
 * 单个 MCP Resource 声明（支持静态 URI 与 ResourceTemplate）
 */
export interface McpResourceDefinition {
  name: string;
  /** 静态 URI 字符串（如 'magicbook://todo/tabs'）或 MCP ResourceTemplate 实例 */
  uri: string | any;
  title?: string;
  description?: string;
  mimeType?: string;
  scopes?: string | string[];
  handler: (uri: URL, variables: Record<string, any>, ctx: McpToolContext) => any | Promise<any>;
}

/**
 * 单个 MCP Prompt 声明
 */
export interface McpPromptDefinition {
  name: string;
  /** 可选：在聚合网关 `/mcp` 中的覆盖名；省略时按 `${namespace}_${name}` 生成 */
  gatewayName?: string;
  title?: string;
  description?: string;
  argsSchema?: Record<string, z.ZodTypeAny>;
  scopes?: string | string[];
  handler: (args: Record<string, any>, ctx: McpToolContext) => any | Promise<any>;
}

/**
 * MCP 模块鉴权配置
 */
export interface McpAuthConfig {
  /** 允许的内置策略列表，默认 ['pat']（预留 'oauth'） */
  strategies?: Array<'pat' | 'oauth'>;
  /** 模块级所需权限点（单字符串或数组，AND 语义；不满足时独立端点返回 403，聚合网关自动隐藏） */
  requiredPermissions?: string | string[];
  /** 自定义鉴权函数（优先级高于内置策略，返回 McpAuthContext 或 null） */
  authenticate?: (req: ApiRequest) => McpAuthContext | null | Promise<McpAuthContext | null>;
  /** 鉴权通过后的模块级二次准入校验（如限定特定 uid/条件） */
  accessGuard?: (auth: McpAuthContext, req: ApiRequest) => boolean | Promise<boolean>;
}

/**
 * MCP 模块声明配置（供 defineMcpModule 使用）
 */
export interface McpModuleConfig {
  /** MCP Server 标识名，如 'magic-book-todo' */
  name: string;
  /** 独立端点路径段（挂载为 `/mcp/${endpoint}`），如 'todo' */
  endpoint: string;
  /** 聚合网关命名空间前缀，默认同 endpoint */
  namespace?: string;
  /** 版本号，默认 '1.0.0' */
  version?: string;
  /** WWW-Authenticate realm 标识，默认同 name */
  realm?: string;
  /** 模块描述 */
  description?: string;
  /** 是否禁用当前模块，默认 false */
  disabled?: boolean;
  /** 是否允许被聚合到总网关 `/mcp`，默认 true */
  includeInGateway?: boolean;
  /** 在聚合网关中是否为 Tool/Prompt 自动加 `${namespace}_` 前缀，默认 true */
  gatewayPrefix?: boolean;
  /**
   * 独立端点中是否隐藏当前 Token 无权调用的工具/资源/提示词：
   * - false（默认）：`tools/list` 全量展示，调用无权工具时返回 `isError: true`；
   * - true：`tools/list` 阶段即过滤无权项（聚合网关固定为 true）。
   */
  hideUnauthorized?: boolean;
  /** 鉴权配置，默认 `{ strategies: ['pat'] }` */
  auth?: McpAuthConfig;
  /** 模块级所需权限点快捷声明（单字符串或数组，AND 语义；不满足时独立端点返回 403，聚合网关自动隐藏） */
  requiredPermissions?: string | string[];
  /** 路由级网络白名单（直接透传到 ApiRouteConfig，并在聚合网关中二次校验） */
  allowCIDR?: string[];
  allowHosts?: string[];
  /** 可选：覆盖请求体体积上限 */
  bodyLimit?: number;
  /** 声明的 Tools / Resources / Prompts */
  tools?: McpToolDefinition[];
  resources?: McpResourceDefinition[];
  prompts?: McpPromptDefinition[];
}

/**
 * 聚合网关运行时配置
 */
export interface McpGatewayConfig {
  enable?: boolean;
  path?: string;
  name?: string;
  version?: string;
  realm?: string;
  toolNameSeparator?: string;
  hideUnauthorized?: boolean;
  auth?: McpAuthConfig;
  allowCIDR?: string[];
  allowHosts?: string[];
  bodyLimit?: number;
}
