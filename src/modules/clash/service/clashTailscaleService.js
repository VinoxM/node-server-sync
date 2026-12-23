import fs from 'fs';
import path from 'path';
import clashConst from '../constants/clashFileNameConst.js';
import yaml, { isMap, isSeq } from 'yaml';
import { getItem } from '#utils/objectUtil.js';
import { getEffectiveDeviceConfig } from '#modules/tailscale/service/tailscaleKeyService.js';

/**
 * @typedef {import('#types/clashTypes.d.ts').ClashConfig} ClashConfig
 * @typedef {import('#types/clashTypes.d.ts').ClashTailscaleDeviceConfig} ClashTailscaleDeviceConfig
 */

/**
 * 将 Tailscale 专用的代理节点与分流规则融合追加到给定的 Clash 配置中
 * 1. 读取 `clash.path.tailscale` 目录下的 proxy-conf.yaml 并追加到 proxies 列表
 * 2. 读取 rules-conf.yaml 并前置插入到 rules 列表
 * @param {ClashConfig} data - 基础 Clash 配置对象
 * @returns {ClashConfig} 融合 Tailscale 后的新配置对象副本
 */
export function concatTailscale(data) {
    const dataObj = structuredClone(data);
    const tailscaleConfPath = __env.get('clash.path.tailscale');
    if (__isBlank(tailscaleConfPath)) {
        __log.warn('[Clash Tailscale] Tailscale config path is blank.');
        return dataObj;
    }
    // 1. 读取并合并 Tailscale proxies 配置
    const PROXY_CONF_PATH = path.join(tailscaleConfPath, clashConst.TAILSCALE_PROXY_FILE_NAME);
    if (!fs.existsSync(PROXY_CONF_PATH) || !fs.lstatSync(PROXY_CONF_PATH).isFile()) {
        __log.warn('[Clash Tailscale] Tailscale proxy conf file is not exists.');
        return dataObj;
    }
    const proxies = tryReadFileProperty(PROXY_CONF_PATH, 'proxies');
    if (!proxies || __isEmptyArray(proxies)) {
        __log.warn('[Clash Tailscale] Tailscale proxies is empty.');
        return dataObj;
    }
    dataObj.proxies = [...(dataObj.proxies || []), ...proxies];

    // 2. 读取并合并 Tailscale rules 配置 (前置插入)
    const RULES_CONF_PATH = path.join(tailscaleConfPath, clashConst.TAILSCALE_RULES_FILE_NAME);
    if (!fs.existsSync(RULES_CONF_PATH) || !fs.lstatSync(RULES_CONF_PATH).isFile()) {
        __log.warn('[Clash Tailscale] Tailscale rules conf file is not exists.');
        return dataObj;
    }
    const rules = tryReadFileProperty(RULES_CONF_PATH, 'rules');
    if (!rules || __isEmptyArray(rules)) {
        __log.warn('[Clash Tailscale] Tailscale rules is empty.');
        return dataObj;
    }
    dataObj.rules = [...rules, ...(dataObj.rules || [])];
    return dataObj;
}

/**
 * 从本地 SQLite (`tailscale.db -> tailscale_device_key`) 解析指定设备的有效 Tailscale 覆写配置
 * @param {unknown} device - 请求传入的设备标识
 * @returns {Promise<ClashTailscaleDeviceConfig>} 归一化后的设备覆写配置
 * @throws {object} 设备参数非法、未纳管、已禁用或密钥失效时抛出 400 错误
 */
export async function resolveTailscaleDeviceConfig(device) {
    return getEffectiveDeviceConfig(device);
}

/**
 * 在保留原有注释与 YAML 格式的前提下，覆写 Clash 配置中 `type: tailscale` 节点的 auth-key 与可选 hostname
 * @param {string} yamlContent - 原始 latest-tailscale.yaml 文本
 * @param {ClashTailscaleDeviceConfig} deviceConfig - 设备覆写配置
 * @returns {string} 覆写后的 YAML 文本
 * @throws {object} YAML 解析异常或不存在 tailscale 节点时抛出 500 错误
 */
export function applyTailscaleDeviceOverride(yamlContent, deviceConfig) {
    let doc;
    try {
        doc = yaml.parseDocument(yamlContent);
    } catch (ex) {
        __log.error('[Clash Tailscale] Parse latest-tailscale yaml failed.', ex);
        __throwMessage('Apply tailscale device config failed.', -1, 500);
    }

    if (doc.errors && doc.errors.length > 0) {
        __log.error('[Clash Tailscale] Parse latest-tailscale yaml has syntax errors.', doc.errors[0]);
        __throwMessage('Apply tailscale device config failed.', -1, 500);
    }

    const proxies = doc.get('proxies', true);
    if (!isSeq(proxies)) {
        __log.error('[Clash Tailscale] Tailscale config missing proxies sequence.');
        __throwMessage('Apply tailscale device config failed.', -1, 500);
    }

    let matchedCount = 0;
    for (const item of proxies.items) {
        if (isMap(item) && item.get('type') === 'tailscale') {
            item.set('auth-key', deviceConfig.authKey);
            if (deviceConfig.hostname) {
                item.set('hostname', deviceConfig.hostname);
            }
            matchedCount++;
        }
    }

    if (matchedCount === 0) {
        __log.error('[Clash Tailscale] No tailscale proxy entry found in latest-tailscale yaml.');
        __throwMessage('Apply tailscale device config failed.', -1, 500);
    }

    return doc.toString();
}

/**
 * 读取 YAML 文件并提取指定属性路径的值
 * @param {string} filePath - 文件路径
 * @param {string} property - 属性名
 * @returns {any} 提取到的属性值或 null
 */
function tryReadFileProperty(filePath, property) {
    try {
        const fileStr = fs.readFileSync(filePath).toString();
        const obj = yaml.parse(fileStr);
        return getItem(obj, property);
    } catch (ex) {
        __log.error(`[Clash Tailscale] Read yaml file[${filePath}] obj property[${property}] failed. Cause:`, ex.message ?? ex);
        return null;
    }
}