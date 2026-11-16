// Nexus Chat — Refresh Token 单飞（single-flight）
// 背景：Supabase 开启 refresh token rotation 后，同一个 refresh token
// 并发换取 session 会导致其中一个请求失败（token 已被使用）。
// 这里对「同一个 refresh token」的并发刷新做去重：
//   - 同一时刻只有一个真实刷新请求；
//   - 其余调用共享同一个 Promise；
//   - 结果短期缓存，覆盖紧随其后的并发请求。
// access token 正常情况下直接从 cookie 复用，只有过期时才会走到这里。

type Refresher<T> = (refreshToken: string) => Promise<T>;

interface CacheEntry<T> {
    promise: Promise<T>;
    expiresAt: number;
}

export interface SingleFlightRefresher<T> {
    (refreshToken: string): Promise<T>;
    /** 仅供测试/诊断：当前缓存条目数 */
    size(): number;
}

/**
 * @param refresher 真实刷新函数
 * @param ttlMs 成功结果的缓存时长（默认 30s）
 * @param maxEntries 缓存上限，超出时先清理过期项
 */
export function createSingleFlightRefresher<T>(
    refresher: Refresher<T>,
    ttlMs = 30_000,
    maxEntries = 1_000,
): SingleFlightRefresher<T> {
    const cache = new Map<string, CacheEntry<T>>();

    function cleanup(now: number): void {
        for (const [key, entry] of cache) {
            if (entry.expiresAt <= now) cache.delete(key);
        }
    }

    const singleFlight = async (refreshToken: string): Promise<T> => {
        const now = Date.now();
        const cached = cache.get(refreshToken);
        if (cached && cached.expiresAt > now) {
            return cached.promise;
        }

        if (cache.size >= maxEntries) {
            cleanup(now);
            // 仍然超限时整表清空，避免内存无界增长
            if (cache.size >= maxEntries) cache.clear();
        }

        const promise = refresher(refreshToken).catch((error: unknown) => {
            // 失败不缓存，下一次请求可以重试
            cache.delete(refreshToken);
            throw error;
        });

        cache.set(refreshToken, { promise, expiresAt: now + ttlMs });
        return promise;
    };

    const wrapped = singleFlight as SingleFlightRefresher<T>;
    wrapped.size = () => cache.size;
    return wrapped;
}
