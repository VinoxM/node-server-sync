import syncChangelogRep from '../repository/syncChangelogRep.js';
import syncDocumentRep from '../repository/syncDocumentRep.js';
import { assertDeviceAuthorized, touchDeviceActiveTime } from '#modules/account/service/userDeviceService.js';
import syncProfileRep from '../repository/syncProfileRep.js';
import vaultMetaRep from '../repository/vaultMetaRep.js';
import vaultEntryRep from '../repository/vaultEntryRep.js';
import { applyTodoChangeInTx } from './todoService.js';
import { SYNC_ENTITY_TYPE, SYNC_PULL_LIMIT, TODO_ERROR_CODE, VAULT_CONFIG, VAULT_ERROR_CODE } from '../constants/magicBookConst.js';

const dbName = 'magic_book';

/**
 * 增量拉取变更列表 (支持泛型二维作用域模型、旧版向下兼容及 entity_types 实体过滤)
 * @param {number} uid - 用户 ID
 * @param {number} [cursor=0] - 客户端本地保存的最大游标
 * @param {number} [limit=100] - 单次最大条数
 * @param {Array<string>|object} [optionsOrEntityTypes=null] - 可选的实体类型过滤选项
 */
export const pullChanges = async (uid, cursor = 0, limit = SYNC_PULL_LIMIT.DEFAULT, optionsOrEntityTypes = null) => {
    const validLimit = Math.min(Math.max(1, Number(limit) || SYNC_PULL_LIMIT.DEFAULT), SYNC_PULL_LIMIT.MAX);
    const validCursor = Math.max(0, Number(cursor) || 0);

    let requestedEntityTypes = null;
    let allowedEntityTypes = null;
    if (Array.isArray(optionsOrEntityTypes)) {
        requestedEntityTypes = optionsOrEntityTypes;
    } else if (optionsOrEntityTypes && typeof optionsOrEntityTypes === 'object') {
        requestedEntityTypes = optionsOrEntityTypes.entity_types || optionsOrEntityTypes.entityTypes || null;
        allowedEntityTypes = optionsOrEntityTypes.allowedEntityTypes || optionsOrEntityTypes.allowed_entity_types || null;
    }

    let entityTypes = null;
    if (Array.isArray(allowedEntityTypes)) {
        if (Array.isArray(requestedEntityTypes) && requestedEntityTypes.length > 0) {
            entityTypes = requestedEntityTypes.filter((type) => allowedEntityTypes.includes(type));
        } else {
            entityTypes = [...allowedEntityTypes];
        }
        // 空交集安全拦截：绝不透传空数组给仓库层（避免跳过 IN 过滤泄出全表流水）
        if (entityTypes.length === 0) {
            return {
                has_more: false,
                next_cursor: validCursor,
                changes: []
            };
        }
    } else if (Array.isArray(requestedEntityTypes) && requestedEntityTypes.length > 0) {
        entityTypes = requestedEntityTypes;
    }

    // 查询 validLimit + 1 条以判断是否有更多数据
    const queryRes = await syncChangelogRep.selectChangesAfterCursor(uid, validCursor, validLimit + 1, entityTypes);
    const rawList = queryRes.data || [];

    const hasMore = rawList.length > validLimit;
    const items = hasMore ? rawList.slice(0, validLimit) : rawList;
    const nextCursor = items.length > 0 ? items[items.length - 1].cursor : validCursor;

    const changes = items.map(item => {
        const scopeType = item.scopeType || null;
        const scopeId = item.scopeId || null;

        // 向下兼容衍生字段：提取纯净 profile_id
        let legacyProfileId = '';
        if (scopeType === 'profile' && scopeId) {
            legacyProfileId = scopeId.includes(':') ? scopeId.split(':').slice(1).join(':') : scopeId;
        } else if (scopeType === 'user') {
            legacyProfileId = '';
        } else {
            legacyProfileId = scopeId || '';
        }

        return {
            cursor: item.cursor,
            device_id: item.deviceId || null,
            entity_type: item.entityType,
            scope_type: scopeType,
            scope_id: scopeId,
            name: item.name,
            value: item.value,
            is_deleted: Number(item.isDeleted),
            client_timestamp: Number(item.clientTimestamp),
            // 向下兼容旧客户端字段
            scope: scopeType,
            profile_id: legacyProfileId
        };
    });

    return {
        has_more: hasMore,
        next_cursor: nextCursor,
        changes
    };
};

/**
 * 提交增量变更集合（事务执行快照更新与流水追加，自动兼容泛型与旧版格式，支持 VAULT / TODO 实体、客户端最小权限白名单与逐条拒绝反馈）
 * @param {number} uid - 用户 ID
 * @param {string} deviceId - 设备标识
 * @param {Array<object>} changes - 变更集合
 * @param {{ allowedEntityTypes?: ReadonlyArray<string>|null, touchMeta?: { clientId?: string|null, loginIp?: string|null } }} [options={}] - 可选权限、过滤与设备活跃刷新元信息
 */
export const pushChanges = async (uid, deviceId, changes = [], options = {}) => {
    __isBlank(deviceId) && __throwMessage('Device id is required.', -1, 400);

    // 校验设备合法性：若设备不存在或已被吊销，阻断写入
    await assertDeviceAuthorized(uid, deviceId);

    if (!Array.isArray(changes) || changes.length === 0) {
        const currentCursor = await syncChangelogRep.selectLatestCursor(uid);
        return {
            success: true,
            latest_cursor: currentCursor,
            applied: 0,
            rejected: []
        };
    }

    const allowedEntityTypes = Array.isArray(options?.allowedEntityTypes)
        ? options.allowedEntityTypes
        : (Array.isArray(options?.allowed_entity_types) ? options.allowed_entity_types : null);

    return __sqliteDB.getTransactionDB(async (tx) => {
        let appliedCount = 0;
        const rejectedList = [];
        let cachedVaultMeta;
        let cachedActiveCount;
        const todoQuotaState = {};

        for (const change of changes) {
            const entityType = change.entity_type || change.entityType || SYNC_ENTITY_TYPE.DOCUMENT;
            const isDeleted = change.is_deleted ? 1 : 0;
            const clientTimestamp = Number(change.client_timestamp || change.clientTimestamp) || Date.now();
            const name = change.name || null;
            const rawValue = change.value;
            const valueStr = typeof rawValue === 'object' && rawValue !== null ? JSON.stringify(rawValue) : (rawValue ?? null);

            // 客户端实体最小权限拦截
            if (allowedEntityTypes && !allowedEntityTypes.includes(entityType)) {
                rejectedList.push({ id: name || 'unknown', reason: TODO_ERROR_CODE.ENTITY_FORBIDDEN });
                continue;
            }

            // 统一解析与归一化 scopeType 和 scopeId（向下兼容旧客户端）
            let scopeType = change.scope_type || change.scopeType || change.scope || 'profile';
            let scopeId = change.scope_id ?? change.scopeId;
            if (scopeId === undefined || scopeId === null) {
                if (scopeType === 'user') {
                    scopeId = String(uid);
                } else if (scopeType === 'global') {
                    scopeId = 'global';
                } else {
                    const pid = change.profile_id || change.profileId || '';
                    scopeId = pid ? `${uid}:${pid}` : '';
                }
            }

            if (entityType === SYNC_ENTITY_TYPE.DOCUMENT) {
                if (__isBlank(name)) {
                    continue;
                }
                // 1. 更新文档最新快照 (按泛型主键 UPSERT)
                await syncDocumentRep.upsertDocument({
                    uid,
                    scopeType,
                    scopeId: String(scopeId),
                    name,
                    value: valueStr ?? '',
                    lastDeviceId: deviceId,
                    isDeleted
                }, tx);

                // 2. 追加变更流水 (泛型)
                await syncChangelogRep.insertChangelog({
                    uid,
                    deviceId,
                    entityType: SYNC_ENTITY_TYPE.DOCUMENT,
                    scopeType,
                    scopeId: String(scopeId),
                    name,
                    value: valueStr,
                    isDeleted,
                    clientTimestamp
                }, tx);
                appliedCount++;
            } else if (entityType === SYNC_ENTITY_TYPE.PROFILE) {
                const pureProfileId = change.profile_id || change.profileId || (String(scopeId).includes(':') ? String(scopeId).split(':').slice(1).join(':') : String(scopeId)) || '';
                if (__isBlank(pureProfileId)) {
                    continue;
                }
                // 1. 更新 Profile 状态
                if (isDeleted) {
                    await syncProfileRep.softDeleteProfile(uid, pureProfileId, tx);
                } else {
                    let parsedData = {};
                    try {
                        parsedData = typeof rawValue === 'string' ? JSON.parse(rawValue) : (rawValue || {});
                    } catch (ignored) { }

                    await syncProfileRep.insertProfile({
                        uid,
                        profileId: pureProfileId,
                        label: parsedData.label || change.label || '',
                        isDefault: parsedData.is_default || change.is_default ? 1 : 0
                    }, tx);
                }

                // 2. 追加流水
                await syncChangelogRep.insertChangelog({
                    uid,
                    deviceId,
                    entityType: SYNC_ENTITY_TYPE.PROFILE,
                    scopeType: 'profile',
                    scopeId: `${uid}:${pureProfileId}`,
                    name: null,
                    value: valueStr,
                    isDeleted,
                    clientTimestamp
                }, tx);
                appliedCount++;
            } else if (entityType === SYNC_ENTITY_TYPE.VAULT) {
                scopeType = 'user';
                scopeId = String(uid);

                // 1. 校验条目 UUID 格式
                const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
                if (!name || !uuidRegex.test(name)) {
                    rejectedList.push({ id: name || 'unknown', reason: VAULT_ERROR_CODE.INVALID_UUID });
                    continue;
                }

                // 2. 校验单条密文体积上限 (≤ 16KB)
                if (valueStr && valueStr.length > VAULT_CONFIG.MAX_CIPHER_LENGTH) {
                    rejectedList.push({ id: name, reason: VAULT_ERROR_CODE.PAYLOAD_TOO_LARGE });
                    continue;
                }

                // 3. 校验 Epoch 纪元防重置炸弹 (拦截整批旧数据)
                if (cachedVaultMeta === undefined) {
                    cachedVaultMeta = await vaultMetaRep.selectMeta(uid, tx);
                }
                const currentEpoch = cachedVaultMeta ? Number(cachedVaultMeta.epoch) : 1;
                const changeEpoch = change.epoch !== undefined ? Number(change.epoch) : currentEpoch;

                if (changeEpoch < currentEpoch) {
                    __throwWithData(
                        'Epoch stale. Vault has been reset on remote.',
                        VAULT_ERROR_CODE.EPOCH_STALE,
                        409,
                        { current_epoch: currentEpoch, current_envelope: cachedVaultMeta }
                    );
                }

                // 4. 用户配额硬防护 (针对活跃条目，仅新增或墓碑复活时递增计数)
                let isNewOrRevived = false;
                if (!isDeleted) {
                    if (cachedActiveCount === undefined) {
                        cachedActiveCount = await vaultEntryRep.countActiveEntries(uid, currentEpoch, tx);
                    }
                    const existing = await vaultEntryRep.selectEntry(uid, name, tx);
                    isNewOrRevived = !existing || Boolean(existing.isDeleted);
                    if (isNewOrRevived && cachedActiveCount >= VAULT_CONFIG.MAX_ENTRIES_PER_USER) {
                        rejectedList.push({ id: name, reason: VAULT_ERROR_CODE.QUOTA_EXCEEDED });
                        continue;
                    }
                }

                // 5. 写入 vault_entries 快照表
                const clientVersion = Number(change.client_version || change.clientVersion || 1);
                const keyId = change.key_id || change.keyId || cachedVaultMeta?.keyId || '';
                await vaultEntryRep.upsertEntry({
                    id: name,
                    uid,
                    epoch: changeEpoch,
                    cipher: valueStr || '',
                    clientVersion,
                    keyId,
                    isDeleted
                }, tx);

                if (isNewOrRevived && cachedActiveCount !== undefined) {
                    cachedActiveCount++;
                }

                // 6. 追加增量流水 sync_changelog
                await syncChangelogRep.insertChangelog({
                    uid,
                    deviceId,
                    entityType: SYNC_ENTITY_TYPE.VAULT,
                    scopeType: 'user',
                    scopeId: String(uid),
                    name,
                    value: valueStr,
                    isDeleted,
                    clientTimestamp
                }, tx);
                appliedCount++;
            } else if (entityType === SYNC_ENTITY_TYPE.TODO_TAB || entityType === SYNC_ENTITY_TYPE.TODO_ITEM) {
                const res = await applyTodoChangeInTx(uid, deviceId, {
                    entityType,
                    id: name,
                    value: rawValue,
                    isDeleted,
                    clientTimestamp,
                    clientVersion: Number(change.client_version || change.clientVersion || 1)
                }, todoQuotaState, tx);

                if (res.rejected) {
                    rejectedList.push(res.rejected);
                } else if (res.applied) {
                    appliedCount++;
                }
            }
        }

        // 3. 获取最新的全局游标
        const latestCursor = await syncChangelogRep.selectLatestCursor(uid, tx);

        return {
            success: true,
            latest_cursor: latestCursor,
            applied: appliedCount,
            rejected: rejectedList
        };
    }, null, dbName).then(async (result) => {
        // 4. 事务提交后独立刷新 account.db 中的设备活跃时间与最近活跃 IP（避免跨库事务）
        await touchDeviceActiveTime(uid, deviceId, options?.touchMeta || {});
        return result;
    });
};

/**
 * 获取全量基准快照数据 (支持按泛型 scopeType, scopeId 或传统 profileId 筛选)
 * @param {number} uid - 用户 ID
 * @param {string|object} [profileIdOrOptions] - 可选档案过滤标识或参数选项对象
 */
export const getBaselineSnapshot = async (uid, profileIdOrOptions) => {
    const filter = typeof profileIdOrOptions === 'string' ? { profileId: profileIdOrOptions } : (profileIdOrOptions || {});
    let targetScopeId = filter.scopeId || filter.scope_id;
    if (!targetScopeId && filter.profileId) {
        targetScopeId = `${uid}:${filter.profileId}`;
    }

    const docRes = await syncDocumentRep.selectDocuments(uid, {
        scopeType: filter.scopeType || filter.scope_type,
        scopeId: targetScopeId,
        profileId: filter.profileId,
        includeDeleted: false
    });

    const serverCursor = await syncChangelogRep.selectLatestCursor(uid);

    const documents = docRes.data.map(doc => {
        const scopeType = doc.scopeType;
        const scopeId = doc.scopeId;

        let legacyProfileId = '';
        if (scopeType === 'profile' && scopeId) {
            legacyProfileId = scopeId.includes(':') ? scopeId.split(':').slice(1).join(':') : scopeId;
        } else if (scopeType === 'user') {
            legacyProfileId = '';
        } else {
            legacyProfileId = scopeId || '';
        }

        return {
            scope_type: scopeType,
            scope_id: scopeId,
            name: doc.name,
            value: doc.value,
            version: doc.version,
            last_device_id: doc.lastDeviceId,
            update_time: doc.updateTime,
            // 向下兼容旧客户端字段
            scope: scopeType,
            profile_id: legacyProfileId
        };
    });

    return {
        server_cursor: serverCursor,
        documents
    };
};

/**
 * 历史增量流水日志归档修剪任务
 * @param {number} [retentionDays=30] - 保留天数
 */
export const cleanExpiredChangelog = async (retentionDays = 30) => {
    const expireDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const res = await syncChangelogRep.deleteChangelogBefore(expireDate);
    return { cleanedRows: res.rows };
};
