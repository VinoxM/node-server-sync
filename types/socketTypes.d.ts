import type { Request } from 'express';
import type { IncomingMessage } from 'http';
import type { SocketClient } from '../src/core/infra/socketClient.js';
import type { SSEClient } from '../src/core/infra/sseClient.js';
import type { ApiGuardModule, ApiHandlerInterceptor, MessageConverterFn } from './lifecycleTypes.d.ts';
import type { ApiNeedAuthConfig, ApiRouteModule } from './routeTypes.d.ts';

/**
 * 实时长连接频道（SSE / WebSocket）公共声明式安全配置
 * 与 HTTP 路由 `ApiRouteConfig` 保持同构，复用 AuthEngine 启动期编译与运行期求值
 */
export interface RealtimeChannelSecurityConfig {
  /** 频道唯一标识名称 */
  channel: string;
  /** 是否禁用当前频道（默认 false） */
  disabled?: boolean;
  /** 来源 Host 白名单 */
  allowHosts?: ReadonlyArray<string>;
  /** 来源 CIDR 白名单（复用 hostMatchUtil） */
  allowCIDR?: ReadonlyArray<string>;
  /** 可选静态或动态通信密钥（默认校验请求头 `secret` 的 Base64 值） */
  needSecret?: string | (() => string);
  /** 允许回落从 URL 查询参数 `?secret=` 读取明文密钥（仅限浏览器原生 EventSource / WebSocket 兼容场景，默认 false） */
  allowQuerySecret?: boolean;
  /** 是否启用 TOTP 动态口令校验（兼容旧 WS 能力，默认 false） */
  totpSecret?: boolean;
  /** 是否允许通过 `POST /auth/ticket` 签发的一次性短效 Ticket（`?ticket=...`）完成握手认证（默认 false） */
  allowTicket?: boolean;
  /** `allowTicket` 的兼容别名（默认 false） */
  allowStreamTicket?: boolean;
  /**
   * 声明式鉴权策略（必填，Default Deny）
   * 直接复用 authPublic / authOptional / authService / authAuthenticated / authManage / authPermission / authAnyOf
   */
  needAuth: boolean | ApiNeedAuthConfig;
}

/**
 * WebSocket 频道路由模块配置
 */
export interface SocketChannelConfig extends RealtimeChannelSecurityConfig {
  /** 自定义升级路径（默认 `/channel/${channel}`） */
  path?: string;
  /** @deprecated 请改用 `totpSecret` */
  secret?: string | boolean;
  /** 是否在控制台打印消息日志（默认 false） */
  printMessage?: boolean;
  /** 客户端连接前置业务校验函数（此时 req.actor / req.query 均已就绪，支持异步） */
  validator?: (req: IncomingMessage & Record<string, any>, clients: SocketClient[]) => boolean | Promise<boolean>;
  /** @deprecated 兼容旧版同步回调，请改用 `validator` */
  validation?: (realIp: string, searchParams: URLSearchParams) => boolean | Promise<boolean>;
  /** 客户端成功建立连接后的回调 (可在此进行身份绑定、下发首屏数据) */
  onConnect?: (client: SocketClient, searchParams: URLSearchParams) => void | Promise<void>;
  /** 收到客户端发送消息时的回调处理 */
  onMessage?: (data: any, client: SocketClient) => void | Promise<void>;
  /** 客户端断开连接后的清理回调 */
  onDisconnected?: (client: SocketClient) => void | Promise<void>;
}

/**
 * SSE 频道路由模块配置
 */
export interface SSEChannelConfig extends RealtimeChannelSecurityConfig {
  /** 是否允许通过通用 `GET /events?channel=...` 基座接入（需用户鉴权的专用频道应设为 false，默认 true） */
  allowPublicEntry?: boolean;
  /** 是否使用标准 UTF-8 明文 SSE data 帧（false 时沿用旧版 base64 编码，默认 false） */
  rawData?: boolean;
  /** 客户端连接纯业务准入校验函数（如 uname 去重、参数校验；支持异步，默认通过） */
  validator?: (req: Request, clients: Record<string, SSEClient[]>) => boolean | Promise<boolean>;
  /** 客户端成功建立长连接后的回调 (可下发欢迎语或快照数据) */
  onConnected?: (client: SSEClient, query: any) => void | Promise<void>;
  /** 环境变量/全局配置热刷新时的联动通知回调 */
  onConfigurationRefreshed?: (client: SSEClient) => void;
  /** 广播事件写入过滤判定函数 (返回 true 才允许向该客户端推送当前消息) */
  canWrite?: (query: any, opts: any, client: SSEClient) => boolean | Promise<boolean>;
  /** 客户端断开连接时的清理回调 */
  onDisconnected?: (client: SSEClient) => void;
}

/**
 * API 服务启动选项
 */
export interface ServerStartOptions {
  /** 启动监听端口覆盖 */
  port?: number;
  /** 额外注入的业务准入守卫列表 */
  guards?: Array<ApiGuardModule>;
  /** 额外注入的处理器环绕拦截器列表 */
  interceptors?: Array<ApiHandlerInterceptor>;
  /** 额外注册的协议消息转换器映射（MIME -> Converter） */
  messageConverters?: Record<string, MessageConverterFn>;
  /** 额外注入的自定义路由配置 */
  apiMapping?: Array<ApiRouteModule>;
}
