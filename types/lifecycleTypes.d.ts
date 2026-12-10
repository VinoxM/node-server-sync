import type { HttpKernel } from '../src/core/http/httpKernel.js';
import type { ApiRequest, ApiResponse, ApiRouteConfig } from './routeTypes.d.ts';

/** 启动期传入 Guard.compile(route) / Interceptor.compile(route) 的路由描述符 */
export interface RouteDescriptor {
    readonly uniqueKey: string;
    readonly method: string;
    readonly routePath: string;
    readonly config: ApiRouteConfig & { routePath: string };
}

/** 准入守卫执行函数（原生 async：正常返回放行，抛出异常中断并进入统一错误处理） */
export type ApiGuardFn = (req: ApiRequest, res: ApiResponse, route: CompiledRoute) => void | Promise<void>;

/** 准入守卫模块定义（支持按 order 升序排序、启动期 compile() 自裁剪与运行期 enabled() 热开关） */
export interface ApiGuardModule {
    /** 守卫标识名 */
    name?: string;
    /** 执行顺序：数值越小越先执行（默认 0，同 order 保持注册顺序） */
    order?: number;
    /** 组件自定动态启用开关（可选，返回 false 时本请求跳过，天然支持配置热更新） */
    enabled?: () => boolean;
    /**
     * 可选：启动期按单条路由静态编译与自裁剪
     * - 返回 ApiGuardFn：为该路由生成预编译闭包
     * - 返回 null / false：表示该路由无需本守卫，启动期自动裁剪
     * - 抛错：fail-fast 阻断启动
     */
    compile?: (route: RouteDescriptor) => ApiGuardFn | null | false;
    /** 无需编译期裁剪时的标准运行期校验逻辑 */
    check?: ApiGuardFn;
}

/** 协议消息转换器上下文 */
export interface MessageConverterContext {
    readonly req: ApiRequest;
    readonly charset: string | undefined;
    readonly contentType: {
        readonly type: string;
        readonly parameters: Readonly<Record<string, string>>;
    };
    readonly config: ApiRouteConfig;
}

/** 协议消息转换器显式多字段返回结构（如 multipart 同时返回 fields 与 files） */
export interface MessageConverterResult {
    body?: any;
    files?: Array<any>;
}

/** 单个 MIME 类型的协议消息转换器 */
export type MessageConverterFn = (
    buffer: Buffer,
    ctx: MessageConverterContext
) => MessageConverterResult | any | Promise<MessageConverterResult | any>;

/** 编译后的单个处理器环绕拦截器节点 */
export interface ApiCompiledInterceptor {
    readonly name?: string;
    readonly enabled?: () => boolean;
    readonly match?: (route: CompiledRoute, req: ApiRequest) => boolean;
    readonly preHandle?: (req: ApiRequest, res: ApiResponse, route: CompiledRoute) => void | Promise<void>;
    readonly postHandle?: (req: ApiRequest, res: ApiResponse, route: CompiledRoute, result: any) => any | Promise<any>;
    readonly afterCompletion?: (req: ApiRequest, res: ApiResponse, route: CompiledRoute, error: any) => void | Promise<void>;
}

/** 处理器环绕拦截器（位于 MessageConverter 之后，环绕 Handler 执行；支持启动期 compile() 自裁剪） */
export interface ApiHandlerInterceptor {
    name?: string;
    order?: number;
    enabled?: () => boolean;
    match?: (route: CompiledRoute, req: ApiRequest) => boolean;
    /** 可选：启动期按单条路由静态编译与自裁剪（返回 null/false 表示该路由无需本拦截器） */
    compile?: (route: RouteDescriptor) => ApiCompiledInterceptor | null | false;
    preHandle?: (req: ApiRequest, res: ApiResponse, route: CompiledRoute) => void | Promise<void>;
    postHandle?: (req: ApiRequest, res: ApiResponse, route: CompiledRoute, result: any) => any | Promise<any>;
    afterCompletion?: (req: ApiRequest, res: ApiResponse, route: CompiledRoute, error: any) => void | Promise<void>;
}

/** 内核日志抽象接口 */
export interface HttpKernelLogger {
    debug?: (...args: any[]) => void;
    info: (...args: any[]) => void;
    warn: (...args: any[]) => void;
    error: (...args: any[]) => void;
}

/** 出站响应与异常解析上下文 */
export interface ResponseContext {
    readonly req: ApiRequest;
    readonly res: ApiResponse;
    readonly route?: CompiledRoute;
    readonly logger: HttpKernelLogger;
}

/** 可插拔出站响应编码器 */
export interface ResponseEncoder {
    encode: (result: any, ctx: ResponseContext) => void | Promise<void>;
}

/** 可插拔全局异常解析器 */
export interface ExceptionResolver {
    resolve: (error: any, ctx: ResponseContext) => void | Promise<void>;
}

/** 最外层请求上下文包装器（如 Tracer / AsyncLocalStorage / OpenTelemetry / 访问日志） */
export type RequestContextWrapper = (
    req: ApiRequest,
    res: ApiResponse,
    route: CompiledRoute,
    next: () => Promise<void>
) => void | Promise<void>;

/** HttpKernel 标准插件函数 */
export type HttpKernelPlugin = (kernel: HttpKernel) => void;

/** 启动期按单条路由配置编译裁剪后的只读路由执行计划 */
export interface CompiledRoute {
    readonly uniqueKey: string;
    readonly method: string;
    readonly routePath: string;
    readonly config: ApiRouteConfig & { routePath: string };
    readonly guards: ReadonlyArray<ApiGuardFn>;
    readonly interceptors: ReadonlyArray<ApiCompiledInterceptor>;
    readonly needsBodyDecoding: boolean;
}
