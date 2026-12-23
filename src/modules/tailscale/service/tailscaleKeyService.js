import { aesCrypto } from '#core/instance/aesCrypto.js';
import { pushNotification } from '#notification';
import { NOTIFICATION_EVENT, NOTIFICATION_LEVEL } from '#modules/notification/constants/notificationConst.js';
import {
    FORBIDDEN_DEVICE_KEYS,
    TAILSCALE_DEFAULTS,
    TAILSCALE_DEVICE_KEY_STATUS,
    TAILSCALE_DEVICE_NAME_REGEX,
    TAILSCALE_ERROR_MSG,
    TAILSCALE_HOSTNAME_REGEX
} from '../constants/tailscaleConst.js';
import {
    assertTailscaleConfigured,
    createAuthKey,
    deleteManagedAuthKey,
    getTailscaleConfig,
    isTailscaleConfigured,
    listManagedAuthKeys
} from '../client/tailscaleClient.js';
import tailscaleDeviceKeyRep from '../repository/tailscaleDeviceKeyRep.js';

/**
 * 校验并归一化逻辑设备标识
 * @param {unknown} device
 * @param {string} [errorMsg]
 * @returns {string}
 */
export function normalizeTailscaleDeviceName(device, errorMsg = TAILSCALE_ERROR_MSG.INVALID_DEVICE) {
    if (typeof device !== 'string') {
        __throwMessage(errorMsg, -1, 400);
    }
    const normalized = device.trim();
    if (!normalized || FORBIDDEN_DEVICE_KEYS.has(normalized) || !TAILSCALE_DEVICE_NAME_REGEX.test(normalized)) {
        __throwMessage(errorMsg, -1, 400);
    }
    return normalized;
}

/**
 * 校验并归一化可选 hostname
 * @param {unknown} hostname
 * @returns {string | null}
 */
function normalizeHostname(hostname) {
    if (hostname === undefined || hostname === null) return null;
    if (typeof hostname !== 'string') {
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_PARAMS, -1, 400);
    }
    const trimmed = hostname.trim();
    if (!trimmed) return null;
    if (!TAILSCALE_HOSTNAME_REGEX.test(trimmed)) {
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_PARAMS, -1, 400);
    }
    return trimmed;
}

/**
 * 校验并归一化可选备注
 * @param {unknown} remark
 * @returns {string | null}
 */
function normalizeRemark(remark) {
    if (remark === undefined || remark === null) return null;
    if (typeof remark !== 'string') {
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_PARAMS, -1, 400);
    }
    const trimmed = remark.trim();
    if (!trimmed) return null;
    if (trimmed.length > 255) {
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_PARAMS, -1, 400);
    }
    return trimmed;
}

/**
 * 校验并归一化密钥有效期秒数
 * @param {unknown} rawValue
 * @param {number} fallback
 * @returns {number}
 */
function normalizeExpirySeconds(rawValue, fallback) {
    if (rawValue === undefined || rawValue === null || rawValue === '') {
        return fallback;
    }
    const parsed = Number(rawValue);
    if (
        !Number.isInteger(parsed)
        || parsed < TAILSCALE_DEFAULTS.MIN_EXPIRY_SECONDS
        || parsed > TAILSCALE_DEFAULTS.MAX_EXPIRY_SECONDS
    ) {
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_PARAMS, -1, 400);
    }
    return parsed;
}

/**
 * 判断时间字符串是否为有效的非零时间戳（兼容 Go 零值 0001-01-01T00:00:00Z）
 * @param {string | null | undefined} value
 * @returns {number | null} 有效毫秒时间戳或 null
 */
function parsePositiveTimestampMs(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const ts = Date.parse(value);
    if (!Number.isFinite(ts) || ts <= 0) return null;
    return ts;
}

/**
 * 加密 Auth-Key 明文（失败时不暴露明文或原始异常细节）
 * @param {string} plainKey
 * @returns {string}
 */
function encryptAuthKey(plainKey) {
    try {
        return aesCrypto.encrypt(plainKey);
    } catch (err) {
        __log.error('[Tailscale Key] Encrypt auth-key failed.');
        __throwMessage(TAILSCALE_ERROR_MSG.KEY_CRYPTO_FAILED, -1, 500);
    }
}

/**
 * 解密 Auth-Key 密文
 * @param {string} cipherText
 * @returns {string}
 */
function decryptAuthKey(cipherText) {
    try {
        const plain = aesCrypto.decrypt(cipherText);
        if (typeof plain !== 'string' || !plain.trim()) {
            throw new Error('Decrypted key is blank');
        }
        return plain.trim();
    } catch (err) {
        __log.error('[Tailscale Key] Decrypt auth-key failed.');
        __throwMessage(TAILSCALE_ERROR_MSG.KEY_CRYPTO_FAILED, -1, 500);
    }
}

/**
 * 将数据库实体转换为对外安全展示对象（严禁返回 authKeyCipher 或明文）
 * @param {any} row
 */
export function toSafeDeviceDto(row) {
    if (!row) return null;
    return {
        id: row.id,
        device: row.device,
        hostname: row.hostname,
        tag: row.tag,
        keyId: row.keyId,
        hasAuthKey: Boolean(row.authKeyCipher),
        reusable: row.reusable,
        ephemeral: row.ephemeral,
        preauthorized: row.preauthorized,
        expirySeconds: row.expirySeconds,
        keyCreatedAt: row.keyCreatedAt,
        keyExpiresAt: row.keyExpiresAt,
        prevKeyId: row.prevKeyId,
        prevKeyRevokeAfter: row.prevKeyRevokeAfter,
        protectMachine: Boolean(row.protectMachine),
        enabled: row.enabled,
        status: row.status,
        remark: row.remark,
        lastRotatedAt: row.lastRotatedAt,
        lastSyncAt: row.lastSyncAt,
        createTime: row.createTime,
        updateTime: row.updateTime
    };
}

/**
 * 获取 Tailscale 运行态非敏感配置摘要（供管理后台状态展示与默认值对齐，严禁包含任何 OAuth 凭证）
 */
export function getTailscaleRuntimeStatus() {
    const config = getTailscaleConfig();
    return {
        enable: config.enable,
        configured: isTailscaleConfigured(config),
        managedTag: config.managedTag,
        keyDescriptionPrefix: config.keyDescriptionPrefix,
        keyDefaults: { ...config.keyDefaults },
        rotation: { ...config.rotation },
        machineScan: { ...config.machineScan },
        machineCleanup: {
            enable: config.machineCleanup.enable,
            dryRun: config.machineCleanup.dryRun,
            maxDeletePerRun: config.machineCleanup.maxDeletePerRun,
            protectedHostnames: [...config.machineCleanup.protectedHostnames]
        }
    };
}

/**
 * 查询全部已纳管设备列表（安全脱敏视图）
 */
export async function listManagedDeviceKeys() {
    const rows = await tailscaleDeviceKeyRep.selectAll();
    return rows.map(toSafeDeviceDto);
}

/**
 * 供 Clash 订阅覆写调用：按逻辑设备名从 SQLite 读取有效且未过期的解密 Auth-Key 与可选 hostname
 * @param {unknown} device
 * @returns {Promise<{ authKey: string, hostname?: string }>}
 */
export async function getEffectiveDeviceConfig(device) {
    const normalizedDevice = normalizeTailscaleDeviceName(device, TAILSCALE_ERROR_MSG.INVALID_DEVICE);
    let row;
    try {
        row = await tailscaleDeviceKeyRep.selectByDevice(normalizedDevice);
    } catch (err) {
        __log.error(`[Tailscale Key] Query device[${normalizedDevice}] from sqlite failed.`, err);
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_DEVICE, -1, 400);
    }

    if (!row || !row.enabled || row.status !== TAILSCALE_DEVICE_KEY_STATUS.ACTIVE || !row.authKeyCipher) {
        __log.warn(`[Tailscale Key] Tailscale device[${normalizedDevice}] is missing, disabled, or inactive.`);
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_DEVICE, -1, 400);
    }

    const expiresMs = parsePositiveTimestampMs(row.keyExpiresAt);
    if (expiresMs !== null && expiresMs <= Date.now()) {
        __log.warn(`[Tailscale Key] Tailscale device[${normalizedDevice}] auth-key has expired.`);
        __throwMessage(TAILSCALE_ERROR_MSG.INVALID_DEVICE, -1, 400);
    }

    const authKey = decryptAuthKey(row.authKeyCipher);
    return row.hostname ? { authKey, hostname: row.hostname } : { authKey };
}

/**
 * 新增受管设备并向 Tailscale 签发带受管 Tag 的 Auth-Key 加密落库
 * 若落库失败自动尝试回滚吊销刚创建的远端 Key
 * @param {{
 *   device: string,
 *   hostname?: string | null,
 *   reusable?: boolean,
 *   ephemeral?: boolean,
 *   preauthorized?: boolean,
 *   expirySeconds?: number,
 *   remark?: string | null
 * }} payload
 */
export async function createDeviceKey(payload) {
    const config = assertTailscaleConfigured();
    const device = normalizeTailscaleDeviceName(payload?.device, TAILSCALE_ERROR_MSG.INVALID_PARAMS);
    const hostname = normalizeHostname(payload?.hostname);
    const remark = normalizeRemark(payload?.remark);
    const reusable = payload?.reusable !== undefined ? Boolean(payload.reusable) : config.keyDefaults.reusable;
    const ephemeral = payload?.ephemeral !== undefined ? Boolean(payload.ephemeral) : config.keyDefaults.ephemeral;
    const preauthorized = payload?.preauthorized !== undefined ? Boolean(payload.preauthorized) : config.keyDefaults.preauthorized;
    const protectMachine = payload?.protectMachine !== undefined ? Boolean(payload.protectMachine) : false;
    const expirySeconds = normalizeExpirySeconds(payload?.expirySeconds, config.keyDefaults.expirySeconds);

    const existing = await tailscaleDeviceKeyRep.selectByDevice(device);
    if (existing) {
        __throwMessage(TAILSCALE_ERROR_MSG.DEVICE_ALREADY_EXISTS, -1, 409);
    }

    const created = await createAuthKey({
        device,
        tags: [config.managedTag],
        reusable,
        ephemeral,
        preauthorized,
        expirySeconds
    });

    const nowIso = new Date().toISOString();
    const keyCreatedAt = created.created || nowIso;
    const keyExpiresAt = created.expires || new Date(Date.now() + expirySeconds * 1000).toISOString();
    const authKeyCipher = encryptAuthKey(created.key);

    try {
        await tailscaleDeviceKeyRep.insert({
            device,
            hostname,
            tag: config.managedTag,
            keyId: created.id,
            authKeyCipher,
            reusable,
            ephemeral,
            preauthorized,
            expirySeconds,
            keyCreatedAt,
            keyExpiresAt,
            prevKeyId: null,
            prevKeyRevokeAfter: null,
            protectMachine,
            enabled: true,
            status: TAILSCALE_DEVICE_KEY_STATUS.ACTIVE,
            remark,
            lastRotatedAt: nowIso,
            lastSyncAt: nowIso,
            createTime: nowIso,
            updateTime: nowIso
        });
    } catch (err) {
        __log.error(`[Tailscale Key] Persist device[${device}] failed, rolling back remote key[${created.id}].`, err);
        try {
            await deleteManagedAuthKey(created.id, { allowTrackedWithoutPrefix: true });
        } catch (rollbackErr) {
            __log.error(`[Tailscale Key] Rollback remote key[${created.id}] failed.`, rollbackErr);
        }
        __throwMessage('Persist tailscale device key failed.', -1, 500);
    }

    const saved = await tailscaleDeviceKeyRep.selectByDevice(device);
    return toSafeDeviceDto(saved);
}

/**
 * 为指定受管设备轮换新的 Auth-Key（默认先落库生效，旧 Key 保留宽限期后再自动吊销）
 * @param {string} rawDevice
 * @param {{ revokeImmediately?: boolean, reason?: string }} [options={}]
 */
export async function rotateDeviceKey(rawDevice, options = {}) {
    const config = assertTailscaleConfigured();
    const device = normalizeTailscaleDeviceName(rawDevice, TAILSCALE_ERROR_MSG.INVALID_PARAMS);
    const existing = await tailscaleDeviceKeyRep.selectByDevice(device);
    if (!existing) {
        __throwMessage(TAILSCALE_ERROR_MSG.DEVICE_NOT_FOUND, -1, 404);
    }

    const created = await createAuthKey({
        device,
        tags: [config.managedTag],
        reusable: existing.reusable,
        ephemeral: existing.ephemeral,
        preauthorized: existing.preauthorized,
        expirySeconds: existing.expirySeconds
    });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const keyCreatedAt = created.created || nowIso;
    const keyExpiresAt = created.expires || new Date(nowMs + existing.expirySeconds * 1000).toISOString();
    const authKeyCipher = encryptAuthKey(created.key);

    const revokeImmediately = Boolean(options.revokeImmediately) || config.rotation.oldKeyGraceHours === 0;
    const oldKeyId = existing.keyId || null;
    const olderPrevKeyId = existing.prevKeyId || null;

    const nextPrevKeyId = !revokeImmediately && oldKeyId ? oldKeyId : null;
    const nextPrevRevokeAfter = nextPrevKeyId
        ? new Date(nowMs + config.rotation.oldKeyGraceHours * 60 * 60 * 1000).toISOString()
        : null;
    const nextStatus = existing.enabled ? TAILSCALE_DEVICE_KEY_STATUS.ACTIVE : TAILSCALE_DEVICE_KEY_STATUS.DISABLED;

    try {
        await tailscaleDeviceKeyRep.updateKeyAfterRotation({
            device,
            tag: config.managedTag,
            keyId: created.id,
            authKeyCipher,
            keyCreatedAt,
            keyExpiresAt,
            prevKeyId: nextPrevKeyId,
            prevKeyRevokeAfter: nextPrevRevokeAfter,
            status: nextStatus,
            lastRotatedAt: nowIso,
            lastSyncAt: nowIso,
            updateTime: nowIso
        });
    } catch (err) {
        __log.error(`[Tailscale Key] Update rotated key for device[${device}] failed, rolling back key[${created.id}].`, err);
        try {
            await deleteManagedAuthKey(created.id, { allowTrackedWithoutPrefix: true });
        } catch (rollbackErr) {
            __log.error(`[Tailscale Key] Rollback rotated remote key[${created.id}] failed.`, rollbackErr);
        }
        __throwMessage('Rotate tailscale device key failed.', -1, 500);
    }

    const revokedKeyIds = [];
    // 若存在更早未清理的 prevKeyId，先尽力吊销避免堆积
    if (olderPrevKeyId && olderPrevKeyId !== oldKeyId && olderPrevKeyId !== created.id) {
        try {
            const res = await deleteManagedAuthKey(olderPrevKeyId, { allowTrackedWithoutPrefix: true });
            if (res.deleted) revokedKeyIds.push(olderPrevKeyId);
        } catch (err) {
            __log.warn(`[Tailscale Key] Best-effort revoke older prevKey[${olderPrevKeyId}] failed.`);
        }
    }

    if (revokeImmediately && oldKeyId && oldKeyId !== created.id) {
        try {
            const res = await deleteManagedAuthKey(oldKeyId, { allowTrackedWithoutPrefix: true });
            if (res.deleted) revokedKeyIds.push(oldKeyId);
        } catch (err) {
            __log.warn(`[Tailscale Key] Immediate revoke old key[${oldKeyId}] for device[${device}] failed.`);
        }
    }

    const updated = await tailscaleDeviceKeyRep.selectByDevice(device);
    __log.info(`[Tailscale Key] Rotated auth-key for device[${device}], newKeyId=${created.id}, reason=${options.reason || 'manual'}`);
    return {
        device: toSafeDeviceDto(updated),
        rotatedFromKeyId: oldKeyId,
        newKeyId: created.id,
        revokedImmediately: revokeImmediately,
        revokedKeyIds
    };
}

/**
 * 更新受管设备元信息与策略（可选触发立即重新签发）
 * @param {{
 *   device: string,
 *   hostname?: string | null,
 *   reusable?: boolean,
 *   ephemeral?: boolean,
 *   preauthorized?: boolean,
 *   expirySeconds?: number,
 *   enabled?: boolean,
 *   remark?: string | null,
 *   rotateNow?: boolean,
 *   revokeImmediately?: boolean
 * }} payload
 */
export async function updateDeviceMeta(payload) {
    const device = normalizeTailscaleDeviceName(payload?.device, TAILSCALE_ERROR_MSG.INVALID_PARAMS);
    const existing = await tailscaleDeviceKeyRep.selectByDevice(device);
    if (!existing) {
        __throwMessage(TAILSCALE_ERROR_MSG.DEVICE_NOT_FOUND, -1, 404);
    }

    const hostname = payload?.hostname !== undefined ? normalizeHostname(payload.hostname) : existing.hostname;
    const remark = payload?.remark !== undefined ? normalizeRemark(payload.remark) : existing.remark;
    const reusable = payload?.reusable !== undefined ? Boolean(payload.reusable) : existing.reusable;
    const ephemeral = payload?.ephemeral !== undefined ? Boolean(payload.ephemeral) : existing.ephemeral;
    const preauthorized = payload?.preauthorized !== undefined ? Boolean(payload.preauthorized) : existing.preauthorized;
    const expirySeconds = payload?.expirySeconds !== undefined
        ? normalizeExpirySeconds(payload.expirySeconds, existing.expirySeconds)
        : existing.expirySeconds;
    const protectMachine = payload?.protectMachine !== undefined ? Boolean(payload.protectMachine) : Boolean(existing.protectMachine);
    const enabled = payload?.enabled !== undefined ? Boolean(payload.enabled) : existing.enabled;

    let nextStatus = existing.status;
    if (!enabled) {
        nextStatus = TAILSCALE_DEVICE_KEY_STATUS.DISABLED;
    } else if (existing.status === TAILSCALE_DEVICE_KEY_STATUS.DISABLED) {
        const expiresMs = parsePositiveTimestampMs(existing.keyExpiresAt);
        const hasValidKey = Boolean(existing.authKeyCipher) && (expiresMs === null || expiresMs > Date.now());
        nextStatus = hasValidKey ? TAILSCALE_DEVICE_KEY_STATUS.ACTIVE : TAILSCALE_DEVICE_KEY_STATUS.INVALID;
    }

    await tailscaleDeviceKeyRep.updateMeta({
        device,
        hostname,
        reusable,
        ephemeral,
        preauthorized,
        expirySeconds,
        protectMachine,
        enabled,
        status: nextStatus,
        remark,
        updateTime: new Date().toISOString()
    });

    if (payload?.rotateNow === true && enabled) {
        const rotated = await rotateDeviceKey(device, {
            revokeImmediately: Boolean(payload.revokeImmediately),
            reason: 'meta-update'
        });
        return rotated.device;
    }

    const updated = await tailscaleDeviceKeyRep.selectByDevice(device);
    return toSafeDeviceDto(updated);
}

/**
 * 删除受管设备记录，并默认吊销远端关联的 Auth-Key（及尚未吊销的旧 Key）
 * @param {string} rawDevice
 * @param {{ revokeRemote?: boolean }} [options={}]
 */
export async function deleteDeviceKey(rawDevice, options = {}) {
    const device = normalizeTailscaleDeviceName(rawDevice, TAILSCALE_ERROR_MSG.INVALID_PARAMS);
    const existing = await tailscaleDeviceKeyRep.selectByDevice(device);
    if (!existing) {
        __throwMessage(TAILSCALE_ERROR_MSG.DEVICE_NOT_FOUND, -1, 404);
    }

    const revokeRemote = options.revokeRemote !== undefined ? Boolean(options.revokeRemote) : true;
    const revokedKeyIds = [];
    const revokeWarnings = [];

    if (revokeRemote && isTailscaleConfigured()) {
        const candidateIds = Array.from(new Set([existing.keyId, existing.prevKeyId].filter(Boolean)));
        for (const kid of candidateIds) {
            try {
                const res = await deleteManagedAuthKey(kid, { allowTrackedWithoutPrefix: true });
                if (res.deleted) {
                    revokedKeyIds.push(kid);
                }
            } catch (err) {
                __log.warn(`[Tailscale Key] Revoke remote key[${kid}] while deleting device[${device}] failed.`);
                revokeWarnings.push(kid);
            }
        }
    }

    await tailscaleDeviceKeyRep.deleteByDevice(device);
    return {
        device,
        deleted: true,
        revokedKeyIds,
        revokeWarnings
    };
}

/**
 * 对账受管 Tag 下的 Auth-Key：清理宽限期到期旧 Key、检测失效或临期 Key 并自动轮换
 * @param {string} [trigger='Manual']
 */
export async function syncAndRotateExpiringKeys(trigger = 'Manual') {
    const config = getTailscaleConfig();
    if (!isTailscaleConfigured(config)) {
        __log.warn(`[Tailscale Sync] Skip syncAndRotateExpiringKeys(${trigger}): Tailscale integration is disabled or incomplete.`);
        return {
            skipped: true,
            reason: 'not_configured',
            managedTag: config.managedTag
        };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const renewThresholdMs = config.rotation.renewBeforeDays * 24 * 60 * 60 * 1000;

    const remoteKeys = await listManagedAuthKeys({ all: true });
    const remoteKeyMap = new Map(remoteKeys.map((k) => [k.id, k]));

    // 1. 清理宽限期已到期的旧 Key
    const pendingRevocations = await tailscaleDeviceKeyRep.selectPendingPrevKeyRevocations(nowIso);
    const revokedPrevKeys = [];
    const failedPrevRevocations = [];

    for (const row of pendingRevocations) {
        const prevKeyId = row.prevKeyId;
        if (!prevKeyId) continue;
        try {
            const remotePrev = remoteKeyMap.get(prevKeyId);
            if (remotePrev) {
                await deleteManagedAuthKey(prevKeyId, { allowTrackedWithoutPrefix: true });
            }
            await tailscaleDeviceKeyRep.clearPrevKey({ device: row.device, updateTime: new Date().toISOString() });
            revokedPrevKeys.push({ device: row.device, keyId: prevKeyId });
        } catch (err) {
            __log.warn(`[Tailscale Sync] Revoke expired grace key[${prevKeyId}] for device[${row.device}] failed.`);
            failedPrevRevocations.push({ device: row.device, keyId: prevKeyId });
        }
    }

    // 2. 遍历所有启用设备：对账远端状态 & 临期自动轮换
    const enabledRows = await tailscaleDeviceKeyRep.selectEnabled();
    const rotated = [];
    const failed = [];
    let unchanged = 0;

    for (const row of enabledRows) {
        const remote = row.keyId ? remoteKeyMap.get(row.keyId) : null;
        let rotateReason = null;

        if (!row.keyId || !row.authKeyCipher) {
            rotateReason = 'missing_local_key';
        } else if (!remote) {
            rotateReason = 'remote_missing';
        } else if (remote.invalid || parsePositiveTimestampMs(remote.revoked) !== null) {
            rotateReason = 'remote_invalid_or_revoked';
        } else {
            const effectiveExpiresMs = parsePositiveTimestampMs(remote.expires) ?? parsePositiveTimestampMs(row.keyExpiresAt);
            if (effectiveExpiresMs === null || effectiveExpiresMs <= nowMs) {
                rotateReason = 'expired';
            } else if (effectiveExpiresMs - nowMs <= renewThresholdMs) {
                rotateReason = 'expiring_soon';
            }
        }

        if (rotateReason) {
            try {
                const res = await rotateDeviceKey(row.device, {
                    revokeImmediately: false,
                    reason: `${trigger}:${rotateReason}`
                });
                rotated.push({
                    device: row.device,
                    reason: rotateReason,
                    oldKeyId: res.rotatedFromKeyId,
                    newKeyId: res.newKeyId
                });
            } catch (err) {
                __log.error(`[Tailscale Sync] Auto-rotate device[${row.device}] failed (reason=${rotateReason}).`);
                failed.push({ device: row.device, reason: rotateReason });
            }
        } else {
            unchanged++;
            await tailscaleDeviceKeyRep.updateSyncInfo({
                device: row.device,
                keyExpiresAt: remote?.expires || row.keyExpiresAt,
                status: TAILSCALE_DEVICE_KEY_STATUS.ACTIVE,
                lastSyncAt: nowIso,
                updateTime: nowIso
            });
        }
    }

    // 3. 识别远端带有托管前缀但本地不再关联的活跃孤儿 Key（仅报告，不自动删除）
    const allLatestRows = await tailscaleDeviceKeyRep.selectAll();
    const trackedKeyIds = new Set();
    for (const r of allLatestRows) {
        if (r.keyId) trackedKeyIds.add(r.keyId);
        if (r.prevKeyId) trackedKeyIds.add(r.prevKeyId);
    }

    const orphanKeys = remoteKeys
        .filter((k) => {
            if (trackedKeyIds.has(k.id)) return false;
            if (!k.description.startsWith(config.keyDescriptionPrefix)) return false;
            if (k.invalid || parsePositiveTimestampMs(k.revoked) !== null) return false;
            const expMs = parsePositiveTimestampMs(k.expires);
            if (expMs !== null && expMs <= nowMs) return false;
            return true;
        })
        .map((k) => ({ id: k.id, description: k.description, expires: k.expires }));

    const summary = {
        skipped: false,
        managedTag: config.managedTag,
        syncedAt: nowIso,
        checked: enabledRows.length,
        unchanged,
        rotated,
        revokedPrevKeys,
        failedPrevRevocations,
        failed,
        orphanKeys
    };

    // 4. 按收敛事件发送运维通知（仅在有轮换或异常时发送，避免静默期刷屏）
    if (failed.length > 0 || failedPrevRevocations.length > 0) {
        Promise.resolve(pushNotification({
            event: NOTIFICATION_EVENT.TAILSCALE,
            title: 'Tailscale Auth-Key 对账/轮换异常',
            message: `检查 ${summary.checked} 台设备：轮换成功 ${rotated.length}，轮换失败 ${failed.length}，旧 Key 吊销失败 ${failedPrevRevocations.length}`,
            extra: {
                action: 'key-sync-failed',
                level: failed.length > 0 ? NOTIFICATION_LEVEL.ERROR : NOTIFICATION_LEVEL.WARN,
                trigger,
                managedTag: config.managedTag,
                rotatedCount: rotated.length,
                failedDevices: failed.map((item) => item.device),
                failedPrevCount: failedPrevRevocations.length
            }
        }, trigger)).catch((notifyErr) => {
            __log.warn('[Tailscale Sync] Push failure notification failed.', notifyErr);
        });
    } else if (rotated.length > 0) {
        Promise.resolve(pushNotification({
            event: NOTIFICATION_EVENT.TAILSCALE,
            title: 'Tailscale Auth-Key 自动轮换完成',
            message: `已为 ${rotated.length} 台设备轮换新 Auth-Key（${rotated.map((r) => r.device).join(', ')}），吊销到期旧 Key ${revokedPrevKeys.length} 个`,
            extra: {
                action: 'key-rotated',
                level: NOTIFICATION_LEVEL.SUCCESS,
                trigger,
                managedTag: config.managedTag,
                rotatedDevices: rotated.map((r) => ({ device: r.device, reason: r.reason })),
                revokedPrevCount: revokedPrevKeys.length,
                orphanKeyCount: orphanKeys.length
            }
        }, trigger)).catch((notifyErr) => {
            __log.warn('[Tailscale Sync] Push rotation notification failed.', notifyErr);
        });
    }

    return summary;
}
