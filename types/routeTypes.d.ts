import type { Request, Response } from "express";
import type { UserInfo } from './authorizationTypes';

/** 请求主体类型（匿名 / 已认证交互用户 / 个人访问令牌 PAT / 内部服务） */
export type ApiActorType = 'anonymous' | 'user' | 'pat' | 'service';

/**
 * 统一不可变请求主体（由 ApiServer 内建 AuthEngine 注入至 req.actor）
 * 用于打通路由层（BFLA）与业务/领域层对象级鉴权（BOLA）
 */
export interface ApiActor {
  readonly type: ApiActorType;
  readonly isAuthenticated: boolean;
  readonly isUser: boolean;
  readonly isPat: boolean;
  readonly isService: boolean;
  readonly uid: number | null;
  readonly uname: string | null;
  readonly clientId: string | null;
  readonly deviceId: string | null;
  readonly tokenId: string | null;
  readonly tokenName: string | null;
  readonly tokenPrefix: string | null;
  readonly serviceName: string | null;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  /** 原始兼容用户载荷（仅 user 态非空） */
  readonly userInfo: Readonly<UserInfo> | null;
  /** 是否具备全部指定权限点（user 与 pat 均支持） */
  can: (permissions: string | ReadonlyArray<string>) => boolean;
  /** 是否具备任一指定角色（仅交互式 user 生效，pat 恒返回 false） */
  hasRole: (roles: string | ReadonlyArray<string>) => boolean;
  /** 断言为已认证用户或有效 PAT 主体，否则抛出 401 */
  assertAuthenticated: (msg?: string) => void;
  /** 断言交互式客户端在白名单内，否则抛出 401（pat 恒拒绝） */
  assertClient: (clients: ReadonlyArray<string>, msg?: string) => void;
  /** 断言具备全部指定权限点：未认证抛 401，权限/Scope 不足抛 403 */
  assertCan: (permissions: string | ReadonlyArray<string>, msg?: string) => void;
}

/** 一次性短效票据核销元数据（仅通过 ?ticket= 完成鉴权时挂载至 req.authTicket） */
export interface ApiAuthTicketMeta {
  readonly purpose: 'sse' | 'ws' | 'http-download';
  readonly target: string;
  readonly resourceId: string | null;
  readonly issuedAt: number;
  readonly ip: string | null;
}

/**
 * API 统一请求对象（扩展自 Express.Request，包含 actor 与兼容的 userInfo 鉴权载荷）
 */
export interface ApiRequest extends Request {
  actor?: ApiActor;
  userInfo?: UserInfo;
  authTicket?: ApiAuthTicketMeta;
  [key: string]: any;
}

/**
 * API 统一响应对象（扩展自 Express.Response）
 */
export interface ApiResponse extends Response {
  /** 是否已自定义管道处理过 */
  __customPiped?: boolean;
  [key: string]: any;
}

/** 鉴权前条件断言使用的不可变请求上下文（AuthEngine 阶段 req.body 尚未解析） */
export interface ApiAuthRequestContext {
  readonly requestHeaders: Readonly<Record<string, string | string[] | undefined>>;
  readonly requestQuery: Readonly<Record<string, any>>;
  readonly requestParams: Readonly<Record<string, string>>;
  readonly realIp?: string;
  readonly host?: string;
}

/** 鉴权后二次校验与条件权限使用的不可变上下文（包含已校验通过的用户载荷与主体） */
export interface ApiAuthVerifyContext extends ApiAuthRequestContext {
  readonly userInfo: Readonly<UserInfo>;
  readonly actor: ApiActor;
}

/** 已通过基础认证后，按请求/主体条件动态追加校验的权限规则 */
export interface ApiConditionalPermission {
  /** 条件断言：返回 true 时追加校验 permissions */
  when: (ctx: ApiAuthVerifyContext) => boolean;
  /** 条件命中时额外要求的细粒度权限点（AND 语义，缺失返回 403） */
  permissions: string | ReadonlyArray<string>;
}

export type ApiAuthMode = 'public' | 'optional' | 'service' | 'pat' | 'required';

export interface ApiNeedAuthConfig {
  /**
   * 鉴权模式（省略时沿用既有推断语义：配置了 clients/permissions/roles/when/verify/conditionalPermissions 时为 'required'）
   * - 'public': 显式声明游客可访问（注入 anonymous actor）
   * - 'optional': 尝试解析已登录用户并注入 actor，无凭据不拦截（适合登录增强或 BOLA 资源级鉴权接口）
   * - 'service': 机器 / 内网脚本 / Webhook 通道（需配合 allowCIDR / needSecret / serviceCheck）
   * - 'pat': 个人访问令牌通道（Authorization: Bearer mbt_...，必须声明非空 patIssuable 权限点）
   * - 'required': 强制用户认证与 RBAC 鉴权
   */
  mode?: ApiAuthMode;
  /** 服务通道标识名（仅 mode='service' 时用于 actor.serviceName 与审计） */
  serviceName?: string;
  /** 服务通道可选自定义凭据校验（返回 false 时拒绝并返回 401） */
  serviceCheck?: (ctx: ApiAuthRequestContext) => boolean | Promise<boolean>;
  /** OR 组合分支：任一子策略通过即放行 */
  anyOf?: ReadonlyArray<ApiNeedAuthConfig>;
  /** 允许访问的客户端 ID 白名单（省略或空数组时不限制客户端类型） */
  clients?: ReadonlyArray<string>;
  /** 所需细粒度权限点（单字符串或数组，AND 语义；同时叠加 CLIENT_REQUIRED_PERMISSIONS 基线约束） */
  permissions?: string | ReadonlyArray<string>;
  /** 可选角色白名单语法糖（满足任一角色即可） */
  roles?: ReadonlyArray<string>;
  /** 鉴权前条件断言：返回 false 时跳过强制鉴权，缺省默认执行鉴权 */
  when?: (ctx: ApiAuthRequestContext) => boolean;
  /** 当 when() 返回 false 时，是否顺带尝试 optional 解析已登录用户并填充 req.actor（默认 true） */
  optionalWhenSkipped?: boolean;
  /** 已通过基础认证后，按条件动态追加校验的细粒度权限点列表 */
  conditionalPermissions?: ReadonlyArray<ApiConditionalPermission>;
  /** 鉴权后权限校验（可选）：返回 false 时拒绝并返回 401（亦可主动抛出 403 业务异常） */
  verify?: (ctx: ApiAuthVerifyContext) => boolean | Promise<boolean>;
  /** 是否允许通过 `POST /auth/ticket` 签发的一次性短效票据（`?ticket=...`）完成认证，默认 false */
  allowTicket?: boolean;
  /** 可选资源 ID 提取器：开启 allowTicket 且返回非空值时，强制校验 ticket.resourceId 一致（防跨资源越权） */
  ticketResourceId?: (ctx: ApiAuthRequestContext) => string | number | null | undefined;
}

export interface ApiRouteConfig {
  /** HTTP 请求方法，如 GET / POST / PUT / DELETE / ALL */
  method: 'get' | 'post' | 'put' | 'delete' | 'all';
  /** 显式绑定的路由相对路径（用于支持同一路径挂载不同 HTTP 方法，例如 path: '/envelope'） */
  path?: string;
  /** 接口前置参数/条件校验 */
  preCheck?: (req: ApiRequest) => any;
  /** 接口前置数据解密/预处理 */
  preHandle?: (req: ApiRequest) => any;
  /** 核心业务处理回调 */
  callback: (req: ApiRequest, res: ApiResponse) => any | Promise<any>;
  /** 路由鉴权策略声明（支持 boolean 或结构化 ApiNeedAuthConfig，含 public/optional/service/required/anyOf） */
  needAuth?: boolean | ApiNeedAuthConfig;
  /** 请求通信签名/秘钥（支持固定值或动态函数） */
  needSecret?: string | (() => string);
  /** 是否忽略通信秘钥验证 */
  ignoreSecret?: boolean;
  /** 允许访问的域名列表 */
  allowHosts?: string[];
  /** 允许访问的IP列表 */
  allowCIDR?: string[];
  /** 请求体允许的 Content-Type */
  acceptType?: string;
  /** 请求体体积上限覆盖（字节） */
  bodyLimit?: number;
  /** 是否禁用该路由 */
  disabled?: boolean;
  /** 是否忽略访问日志打印 */
  ignoreAccessPrint?: boolean;
  /** 是否忽略返回体包装 */
  ignoreReturn?: boolean;
  /** 是否忽略返回日志打印 */
  ignoreReturnPrint?: boolean;
  /** 是否在返回日志中打印响应体 */
  printResponse?: boolean;
  /** 是否使用正则匹配路径 */
  pathRegex?: boolean;
  /** 是否可能是流式响应 (如 SSE) */
  maybeStream?: boolean;
  /** 是否忽略全链路追踪 Trace */
  ignoreTrace?: boolean;
}

/** 模块级默认路由配置（可被单条路由显式覆写） */
export type ApiRouteDefaults = Partial<Omit<ApiRouteConfig, 'method' | 'path' | 'callback'>>;

export type ApiRouteModule = {
  /** 路由基础前缀 */
  basePath?: string;
  /** 模块内所有路由的默认配置（浅合并，单条路由优先） */
  defaults?: ApiRouteDefaults;
} & {
  /** 路由路径配置映射 */
  [path: `/${string}`]: ApiRouteConfig;
};