import type { SqliteDB } from "../src/core/database/libSqlDB.js";
import type { RedisClient } from "../src/core/database/redisDB.js";
import type { ContextSubscribe } from "../src/core/context/subscribe.js";

export { };

declare global {
    /**
     * SQLite / LibSQL 事务操作客户端接口定义（在事务内部生命周期可用，禁止外部 new 实例化）
     */
    interface TransactionLibSqlDB {
        /**
         * 事务内插入数据记录
         * @param sql - 插入 SQL 语句
         * @param params - 绑定参数
         * @param options - 操作配置选项
         */
        insert(sql: string, params?: any[], options?: DbOptions): Promise<ExecResult>;

        /**
         * 事务内删除数据记录
         * @param sql - 删除 SQL 语句
         * @param params - 绑定参数
         * @param options - 操作配置选项
         */
        delete(sql: string, params?: any[], options?: DbOptions): Promise<ExecResult>;

        /**
         * 事务内更新数据记录
         * @param sql - 更新 SQL 语句
         * @param params - 绑定参数
         * @param options - 操作配置选项
         */
        update(sql: string, params?: any[], options?: DbOptions): Promise<ExecResult>;

        /**
         * 事务内查询多条记录
         * @param sql - 查询 SQL 语句
         * @param params - 绑定参数
         * @param options - 操作配置选项
         */
        selectAll<T = any>(sql: string, params?: any[], options?: DbOptions): Promise<QueryResult<T>>;

        /**
         * 事务内查询单条记录
         * @param sql - 查询 SQL 语句
         * @param params - 绑定参数
         * @param options - 操作配置选项
         */
        selectOne<T = any>(sql: string, params?: any[], options?: DbOptions): Promise<T | null>;

        /**
         * 事务内执行多语句原始 SQL 脚本
         * @param sql - 多语句 SQL 文本
         */
        execute(sql: string): Promise<void>;

        /**
         * 事务内执行向量相似度检索
         * @param options - 向量检索参数
         */
        vectorSearch<T = any>(options: {
            tableName: string;
            embedColumn: string;
            embedStr: string;
            similarity?: number;
            limit?: number;
            selectColumns?: string[];
            extraWhere?: string;
            whereParams?: any[];
            indexName?: string;
            vectorFunc?: string;
            options?: DbOptions;
        }): Promise<QueryResult<T>>;

        /**
         * 开启并管理事务生命周期
         * @param callback - 事务内部执行回调
         */
        beginTransaction<R = any>(callback: (tx: TransactionLibSqlDB) => Promise<R>): Promise<R>;
    }

    /**
     * 事务操作客户端类型别名（与 TransactionLibSqlDB 等价）
     */
    type TransactionDB = TransactionLibSqlDB;

    interface ProcessArgs {
        [key: string]: any;
        /** 判断是否存在指定命令行参数 */
        has(key: string): boolean;
    }

    interface GlobalLogger {
        /** 控制台原始输出 (无级别前缀) */
        print(...message: any[]): void;
        /** 普通日志输出 (带 `>` 前缀) */
        log(...message: any[]): void;
        /** 错误日志输出 (ERROR 级别) */
        error(...message: any[]): void;
        /** 警告日志输出 (WARN 级别) */
        warn(...message: any[]): void;
        /** 信息日志输出 (INFO 级别) */
        info(...message: any[]): void;
        /** 调试日志输出 (DEBUG 级别) */
        debug(...message: any[]): void;
    }

    interface GlobalEnv {
        /** 获取环境配置项，支持点分嵌套路径与默认值 */
        get<T = any>(key: string, defaultValue?: T): T;
        /** 获取环境配置项并尝试执行数学/表达式计算 (基于 mathjs) */
        getEvaluate<T = any>(key: string, defaultValue?: T): T;
        /** 获取当前生效的完整配置快照副本 */
        getSnapshot(): Record<string, any>;
        /** 注册环境配置刷新监听订阅者 */
        subscribe(sub: ContextSubscribe | any): void;
        /** 注销环境配置刷新监听订阅者 */
        unsubscribe(sub: ContextSubscribe | any): void;
        /** 判断当前是否处于开发环境 (dev) */
        isDev(): boolean;
    }

    /**
     * 数据库列表查询结果泛型结构体
     * @template T - 单行记录的数据类型
     */
    interface QueryResult<T = any> {
        /** 查询返回的结果行数 */
        rows: number;
        /** 查询返回的数据对象列表 */
        data: T[];
    }

    /**
     * 数据库 DML (INSERT / UPDATE / DELETE) 执行结果结构体
     */
    interface ExecResult {
        /** 影响的行数 */
        rows: number;
        /** 插入自增 RowID（若有） */
        lastId?: number;
    }

    /**
     * 数据库批量操作执行结果结构体
     */
    interface BatchExecResult {
        /** 累计受影响行数 */
        rows: number;
        /** 最后一条插入的 RowID */
        lastId?: number;
        /** 每条 SQL 语句对应的执行结果列表 */
        results: ExecResult[];
    }

    /**
     * 数据库查询与执行配置项
     */
    interface DbOptions {
        /** 是否打印当前 SQL 执行日志 */
        print?: 'info' | 'debug' | null;
        /** 列名到实体属性名的映射 */
        resultMap?: Record<string, string> | Array<{ column: string; property: string }> | null;
        /** 批量执行模式 */
        mode?: 'write' | 'read' | 'deferred';
    }

    /**
     * 应用程序根目录绝对路径
     */
    var __dirname: string;

    /**
     * 命令行启动参数解析对象
     */
    var __args: ProcessArgs;

    /**
     * 全局多级别日志打印器
     */
    var __log: GlobalLogger;

    /**
     * 全局环境配置与上下文管理对象
     */
    var __env: GlobalEnv;

    interface GlobalShutdown {
        /**
         * 注册退出清理钩子，返回自增序号 ID
         * @param callback 清理回调函数（接收可选的 AbortSignal）
         * @param nameOrOptions 钩子名称或配置对象
         * @param priority 优先级（数值越大越先执行，默认为 0）
         */
        add(callback: (signal?: AbortSignal) => any | Promise<any>, nameOrOptions?: string | { name?: string; priority?: number }, priority?: number): number;
        /**
         * 根据序号 ID 取消注册
         * @param id 注册时返回的自增序号 ID
         */
        remove(id: number): boolean;
    }

    /**
     * 全局 SQLite (LibSQL) 数据库操作实例
     */
    var __sqliteDB: SqliteDB;

    /**
     * 全局 Redis 客户端操作实例 (若未启用 Redis 则为 null)
     */
    var __redisClient: RedisClient | null;

    /**
     * 全局停机与优雅退出钩子管理器
     */
    var __shutdown: GlobalShutdown;

    /**
     * 路径拼接工具函数（自动将 `@` 开头的路径解析映射为应用程序根路径）
     */
    function __join(...args: (string | undefined | null)[]): string;

    /**
     * 校验对象是否既非 undefined 也非 null (非空类型守卫)
     */
    function __notNull<T>(obj: T): obj is NonNullable<T>;

    /**
     * 校验字符串是否为空 (为 null / undefined 或去除首尾空格后为空字符串)
     */
    function __isBlank(str: any): boolean;

    /**
     * 校验传入的所有参数是否全部为空白
     */
    function __isAllBlank(...args: any[]): boolean;

    /**
     * 校验传入的参数中是否存在任意一个空白项
     */
    function __isAnyBlank(...args: any[]): boolean;

    /**
     * 若字符串非空白则返回原值，否则返回备用默认值
     */
    function __isBlankOr<T, U = T>(str: T, elseStr: U): NonNullable<T> | U;

    /**
     * 校验字符串是否非空 (非 null / undefined 且去除首尾空格后不为空)
     */
    function __isNotBlank(str: any): boolean;

    /**
     * 校验是否为非空数组 (非 null / undefined、为数组且 length > 0)
     */
    function __isNotEmptyArray<T = any>(arr: any): arr is T[];

    /**
     * 校验是否为空数组 (为 null / undefined、非数组或 length === 0)
     */
    function __isEmptyArray(arr: any): boolean;

    /**
     * 抛出标准 Error 异常
     */
    function __throwError(reason?: string | Error): never;

    /**
     * 抛出包含 msg、code、status 的结构化业务错误对象
     * @param message 业务错误提示消息
     * @param code 业务错误码（支持数字或语义字符串，默认为 -1）
     * @param status HTTP 状态码（默认为 200）
     */
    function __throwMessage(message: string, code?: number | string, status?: number): never;

    /**
     * 抛出包含 msg、code、status 及附加数据 data 的结构化业务错误对象
     * @param message 业务错误提示消息
     * @param code 业务错误码（支持数字或语义字符串，默认为 -1）
     * @param status HTTP 状态码（默认为 200）
     * @param data 附带的业务数据结构
     */
    function __throwWithData<T = any>(message: string, code?: number | string, status?: number, data?: T): never;

    /**
     * 校验目标值是否为函数 (函数类型守卫)
     */
    function __isFunction(func: any): func is (...args: any[]) => any;

    /**
     * 校验目标值是否为 Promise 实例 (Promise 类型守卫)
     */
    function __isPromise<T = any>(obj: any): obj is Promise<T>;

    /**
     * 校验目标值是否为 Error 实例 (Error 类型守卫)
     */
    function __isError(ex: any): ex is Error;
}