/**
 * 种子下载/转码流水线任务状态枚举
 * @readonly
 * @enum {string}
 */
export const TASK_STATUS = {
    /** 任务失败 */
    FAILED: '0',
    /** 下载中 */
    DOWNLOADING: '1',
    /** 资源解析中 (提取字幕/字体/转码/上传 MinIO 等) */
    RESOLVING: '2',
    /** 资源解析失败 */
    RESOLVE_FAILED: '3',
    /** 上传对象存储中 (过渡兼容旧状态) */
    UPLOADING: '4',
    /** 全部完成 */
    COMPLETE: '5',
    /** 部分完成 (部分集数成功) */
    PARTIALLY_COMPLETE: '6',
};

/**
 * 单话剧集处理状态枚举
 * @readonly
 * @enum {string}
 */
export const EPISODE_STATUS = {
    /** 待处理 */
    PREPARED: '0',
    /** 处理完成并就绪 */
    COMPLETE: '1',
    /** 处理失败 */
    FAILED: '2'
};

/**
 * 异常剧集处理状态枚举（与原始失败原因 reason 解耦）
 * @readonly
 * @enum {string}
 */
export const EPISODE_FAILED_STATUS = {
    /** 待处理 */
    PENDING: '0',
    /** 重试处理中 */
    RETRYING: '1',
    /** 已修复 */
    RESOLVED: '2',
    /** 已忽略 (如 NCOP/PV/CM 等非正片视频) */
    IGNORED: '3'
};

/**
 * 异常剧集 AI 兜底解析状态枚举（供阶段 3 本地小模型异步回填使用）
 * @readonly
 * @enum {number}
 */
export const EPISODE_FAILED_AI_STATUS = {
    /** 尚未尝试 */
    PENDING: 0,
    /** 已识别并生成建议集数 */
    RESOLVED: 1,
    /** 无法识别（防止重复唤醒推理） */
    UNRESOLVABLE: 2
};

/**
 * 剧集解析失败原因枚举（仅表达根因，不再混用处理状态）
 * @readonly
 * @enum {string}
 */
export const EPISODE_FAILED_REASON = {
    /** 上传对象存储失败 */
    UPLOAD_MINIO_FAILED: '-4',
    /** 提取内嵌字体失败 */
    EXTRACT_FONTS_FAILED: '-3',
    /** 提取字幕失败 */
    EXTRACT_SUBTITLE_FAILED: '-2',
    /** MKV 转封装 MP4 失败 */
    CONVERT_MKV_TO_MP4_FAILED: '-1',
    /** 未知错误 */
    UNKNOWN: '0',
    /** 通用集数解析失败 */
    RESOLVE_FAILED: '1',
    /** 剧集已存在重复跳过 */
    EPISODE_EXISTS: '2'
};

/** 不能重试的失败剧集状态集合 */
export const CAN_NOT_RETRY_FAILED_EPISODE_STATUS = [
    EPISODE_FAILED_STATUS.RESOLVED,
    EPISODE_FAILED_STATUS.RETRYING
];

/** 未解决的失败剧集状态集合（用于角标统计与列表联查） */
export const UNRESOLVED_FAILED_EPISODE_STATUS = [
    EPISODE_FAILED_STATUS.PENDING,
    EPISODE_FAILED_STATUS.RETRYING
];

/** 异常失败任务状态集合（用于外层异常角标统计、总览计数与重试范围） */
export const FAILED_TASK_STATUS = [
    TASK_STATUS.FAILED,
    TASK_STATUS.RESOLVE_FAILED
];
