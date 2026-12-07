/**
 * Fractional Indexing 排序键工具（与 magic-book / node-todo / vsc-magic-book-todo 100% 算法同构）
 * 采用 ASCII 字典序递增的 62 进制字符集，支持任意两点间 O(1) 插入排序
 */

export const RANK_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = RANK_ALPHABET.length; // 62
const MIN_CHAR = RANK_ALPHABET[0]; // '0'
const MAX_CHAR = RANK_ALPHABET[BASE - 1]; // 'z'
const MID_CHAR = RANK_ALPHABET[Math.floor(BASE / 2)]; // 'V'

function charToDigit(ch) {
    const idx = RANK_ALPHABET.indexOf(ch);
    return idx >= 0 ? idx : 0;
}

export function firstRank() {
    return 'a0';
}

export function rankBefore(first) {
    if (!first || typeof first !== 'string') return firstRank();
    let i = 0;
    let prefix = '';
    while (i < first.length) {
        const d = charToDigit(first[i]);
        if (d > 1) return prefix + RANK_ALPHABET[Math.floor(d / 2)];
        if (d === 1) return prefix + MIN_CHAR + MID_CHAR;
        prefix += MIN_CHAR;
        i++;
    }
    return `${MIN_CHAR}${MID_CHAR}`;
}

export function rankAfter(last) {
    if (!last || typeof last !== 'string') return firstRank();
    const firstDigit = charToDigit(last[0]);
    if (firstDigit < BASE - 2 && last.length <= 2) {
        return RANK_ALPHABET[firstDigit + 1] + MIN_CHAR;
    }
    for (let i = last.length - 1; i >= 0; i--) {
        const d = charToDigit(last[i]);
        if (d < BASE - 1) {
            const nextDigit = d + 1 < BASE - 1 ? Math.min(BASE - 1, d + 1) : BASE - 1;
            return last.slice(0, i) + RANK_ALPHABET[nextDigit];
        }
    }
    return `${last}${MID_CHAR}`;
}

export function rankBetween(prev, next) {
    const a = typeof prev === 'string' && prev.length > 0 ? prev : null;
    const b = typeof next === 'string' && next.length > 0 ? next : null;
    if (!a && !b) return firstRank();
    if (!a) return rankBefore(b);
    if (!b) return rankAfter(a);
    if (a >= b) return `${a}${MID_CHAR}`;

    let prefix = '';
    let i = 0;
    while (true) {
        const da = i < a.length ? charToDigit(a[i]) : 0;
        const db = i < b.length ? charToDigit(b[i]) : BASE;
        if (db - da > 1) {
            return prefix + RANK_ALPHABET[Math.floor((da + db) / 2)];
        }
        prefix += i < a.length ? a[i] : MIN_CHAR;
        i++;
        if (db - da === 1) {
            while (true) {
                const nextDa = i < a.length ? charToDigit(a[i]) : 0;
                if (nextDa < BASE - 1) {
                    return prefix + RANK_ALPHABET[Math.floor((nextDa + BASE) / 2)];
                }
                prefix += MAX_CHAR;
                i++;
            }
        }
    }
}

export function compareRank(a, b) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
}
