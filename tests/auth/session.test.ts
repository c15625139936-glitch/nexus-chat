// Session cookie / refresh token 单飞 单元测试
// 运行：npm run test -- tests/auth/session.test.ts

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    ACCESS_COOKIE,
    REFRESH_COOKIE,
    buildAccessCookie,
    buildClearCookie,
    buildRefreshCookie,
    extractAccessToken,
    extractRefreshToken,
    isAccessTokenFresh,
} from '../../services/auth/session';
import { createSingleFlightRefresher } from '../../services/auth/single-flight';

function base64url(value: unknown): string {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** 构造仅用于解析测试的假 JWT（不校验签名） */
function fakeJwt(payload: unknown): string {
    return `${base64url({ alg: 'HS256', typ: 'JWT' })}.${base64url(payload)}.signature`;
}

function nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

describe('session cookies', () => {
    it('buildAccessCookie 使用固定 cookie 名并至少保留 60s', () => {
        const cookie = buildAccessCookie('token', 5);
        assert.equal(cookie.name, ACCESS_COOKIE);
        assert.equal(cookie.value, 'token');
        assert.equal(cookie.options.maxAge, 60);
        assert.equal(cookie.options.httpOnly, true);
        assert.equal(cookie.options.path, '/');
    });

    it('buildRefreshCookie 保留 access token 之外的 refresh cookie', () => {
        const cookie = buildRefreshCookie('refresh-token');
        assert.equal(cookie.name, REFRESH_COOKIE);
        assert.equal(cookie.value, 'refresh-token');
        assert.equal(cookie.options.httpOnly, true);
    });

    it('buildClearCookie 支持指定 cookie 名且立即过期', () => {
        const cookie = buildClearCookie(ACCESS_COOKIE);
        assert.equal(cookie.name, ACCESS_COOKIE);
        assert.equal(cookie.value, '');
        assert.equal(cookie.options.maxAge, 0);
    });

    it('extractAccessToken / extractRefreshToken 只返回各自的值', () => {
        const cookies = [
            { name: REFRESH_COOKIE, value: 'r1' },
            { name: ACCESS_COOKIE, value: 'a1' },
            { name: 'other', value: 'x' },
        ];

        assert.equal(extractAccessToken(cookies), 'a1');
        assert.equal(extractRefreshToken(cookies), 'r1');
        assert.equal(extractAccessToken([]), undefined);
        assert.equal(extractRefreshToken([{ name: ACCESS_COOKIE, value: 'a1' }]), undefined);
    });
});

describe('isAccessTokenFresh', () => {
    it('未过期的 token → true', () => {
        const token = fakeJwt({ exp: nowSeconds() + 3600 });
        assert.equal(isAccessTokenFresh(token), true);
    });

    it('已过期的 token → false', () => {
        const token = fakeJwt({ exp: nowSeconds() - 10 });
        assert.equal(isAccessTokenFresh(token), false);
    });

    it('落在提前刷新窗口内 → false', () => {
        const token = fakeJwt({ exp: nowSeconds() + 10 });
        assert.equal(isAccessTokenFresh(token, 30), false);
    });

    it('缺少 exp → false', () => {
        assert.equal(isAccessTokenFresh(fakeJwt({ sub: 'u1' })), false);
    });

    it('exp 不是数字 → false', () => {
        assert.equal(isAccessTokenFresh(fakeJwt({ exp: String(nowSeconds() + 100) })), false);
    });

    it('格式非法 / payload 非法 / 空值 → false', () => {
        assert.equal(isAccessTokenFresh(undefined), false);
        assert.equal(isAccessTokenFresh('not-a-jwt'), false);
        assert.equal(isAccessTokenFresh('a.%%%%.c'), false);
    });
});

describe('createSingleFlightRefresher', () => {
    it('同一 token 的并发刷新只执行一次', async () => {
        let calls = 0;
        let resolveRefresh!: (value: string) => void;

        const refresh = createSingleFlightRefresher(() => {
            calls += 1;
            return new Promise<string>((resolve) => {
                resolveRefresh = resolve;
            });
        });

        const first = refresh('r1');
        const second = refresh('r1');
        resolveRefresh('session');

        assert.equal(await first, 'session');
        assert.equal(await second, 'session');
        assert.equal(calls, 1);
    });

    it('TTL 内复用缓存结果', async () => {
        let calls = 0;
        const refresh = createSingleFlightRefresher(async () => {
            calls += 1;
            return `v${calls}`;
        }, 30_000);

        assert.equal(await refresh('r1'), 'v1');
        assert.equal(await refresh('r1'), 'v1');
        assert.equal(calls, 1);
        assert.equal(refresh.size(), 1);
    });

    it('TTL 过期后重新刷新', async () => {
        let calls = 0;
        const refresh = createSingleFlightRefresher(async () => {
            calls += 1;
            return calls;
        }, 0);

        assert.equal(await refresh('r1'), 1);
        assert.equal(await refresh('r1'), 2);
    });

    it('失败不缓存，下一次可以重试', async () => {
        let calls = 0;
        const refresh = createSingleFlightRefresher(async () => {
            calls += 1;
            if (calls === 1) throw new Error('boom');
            return 'ok';
        });

        await assert.rejects(refresh('r1'), /boom/);
        assert.equal(await refresh('r1'), 'ok');
        assert.equal(calls, 2);
    });

    it('不同 token 互不共享', async () => {
        const refresh = createSingleFlightRefresher(async (token: string) => `session:${token}`);

        assert.equal(await refresh('a'), 'session:a');
        assert.equal(await refresh('b'), 'session:b');
        assert.equal(refresh.size(), 2);
    });

    it('超过 maxEntries 时清理缓存避免无界增长', async () => {
        const refresh = createSingleFlightRefresher(async (token: string) => token, 30_000, 1);

        await refresh('a');
        await refresh('b');

        assert.equal(refresh.size(), 1);
        assert.equal(await refresh('b'), 'b');
    });
});
