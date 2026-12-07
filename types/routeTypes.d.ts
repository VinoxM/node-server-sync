import type { Request, Response } from "express";
import type { UserInfo } from './authorizationTypes';

/**
 * API 统一请求对象（扩展自 Express.Request，包含 userInfo 鉴权载荷）
 */
interface ApiRequest extends Request {
  userInfo?: UserInfo;
  [key: string]: any;
}

/**
 * API 统一响应对象（扩展自 Express.Response）
 */
interface ApiResponse extends Response {
  /** 是否已自定义管道处理过 */
  __customPiped?: boolean;
  [key: string]: any;
}

/** 鉴权前条件断言使用的不可变请求上下文（AUTHORIZATION 阶段 req.body 尚未解析） */
export interface ApiAuthRequestContext {
  readonly requestHeaders: Readonly<Record<string, string | string[] | undefined>>;
  readonly requestQuery: Readonly<Record<string, any>>;
  readonly requestParams: Readonly<Record<string, string>>;
}

/** 鉴权后二次校验使用的不可变上下文（包含已校验通过的用户载荷） */
export interface ApiAuthVerifyContext extends ApiAuthRequestContext {
  readonly userInfo: Readonly<UserInfo>;
}

export interface ApiNeedAuthConfig {
  /** 允许访问的客户端 ID 白名单（省略或空数组时不限制客户端类型） */
  clients?: Array<string>;
  /** 所需细粒度权限点（单字符串或数组，AND 语义；同时叠加 CLIENT_REQUIRED_PERMISSIONS 基线约束） */
  permissions?: string | Array<string>;
  /** 可选角色白名单语法糖（满足任一角色即可） */
  roles?: Array<string>;
  /** 鉴权前条件断言：返回 false 时跳过鉴权，缺省默认执行鉴权 */
  when?: (ctx: ApiAuthRequestContext) => boolean;
  /** 鉴权后权限校验（可选）：返回 false 时拒绝并返回 401 */
  verify?: (ctx: ApiAuthVerifyContext) => boolean | Promise<boolean>;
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
  /** 是否需要鉴权验证 */
  needAuth?: boolean | ApiNeedAuthConfig;
  /** 请求通信签名/秘钥（支持固定值或动态函数） */
  needSecret?: string | (() => string);
  /** 是否忽略通信秘钥验证 */
  ignoreSecret?: boolean;
  /** 允许访问的域名列表 */
  allowHosts?: string[];
  /** 允许访问的IP列表 */
  allowCIDR?: string[];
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

export type ApiRouteModule = {
  /** 路由基础前缀 */
  basePath?: string;
} & {
  /** 路由路径配置映射 */
  [path: `/${string}`]: ApiRouteConfig;
};  