// Nexus Chat — Session Cookie 管理
// 原则：
// - access_token 与 refresh_token 都放 HttpOnly cookie（浏览器 JS 不可读）
// - access_token 短期有效，请求命中时直接复用；只有过期才触发一次 refresh
// - cookie 操作统一通过 NextResponse.cookies 或 cookies() 进行

import type { ResponseCookie } from 'next/dist/compiled/@edge-runtime/cookies';

// Cookie 名：与 Supabase 默认名隔离
// ⚠️ Cookie 不区分端口：v1/v2/v3 都跑在 localhost 的不同端口上，
// 如果 Cookie 名相同，三个应用会互相覆盖登录态（表现为「只能有一个在线」）。
// 因此加一个项目级后缀做隔离，由 .env.local 的 NEXUS_COOKIE_SUFFIX 指定。
const COOKIE_SUFFIX = process.env.NEXUS_COOKIE_SUFFIX ?? '';
export const REFRESH_COOKIE = `nexus_refresh${COOKIE_SUFFIX}`;
export const ACCESS_COOKIE = `nexus_access${COOKIE_SUFFIX}`;

// Cookie 生命周期：7 天，与 Supabase Auth 默认 refresh token 有效期对齐
const REFRESH_MAX_AGE_SEC = 7 * 24 * 60 * 60; // 604800

// Cookie 基础属性
function baseCookie(): Partial<ResponseCookie> {
    const isProd = process.env.NODE_ENV === 'production';
    return {
        httpOnly: true,
        secure: isProd,          // 开发本地（HTTP）不强制 Secure，否则浏览器不会发
        sameSite: 'lax',
        path: '/',
        maxAge: REFRESH_MAX_AGE_SEC,
        // domain 留 undefined — 让浏览器按当前域名处理
    };
}

/** 写入 refresh token 到 HttpOnly cookie */
export function buildRefreshCookie(refreshToken: string): { name: string; value: string; options: Partial<ResponseCookie> } {
    return {
        name: REFRESH_COOKIE,
        value: refreshToken,
        options: baseCookie(),
    };
}

/** 写入 access token 到 HttpOnly cookie（maxAge 跟随 token 有效期） */
export function buildAccessCookie(
    accessToken: string,
    expiresInSec: number,
): { name: string; value: string; options: Partial<ResponseCookie> } {
    return {
        name: ACCESS_COOKIE,
        value: accessToken,
        options: {
            ...baseCookie(),
            maxAge: Math.max(60, Math.floor(expiresInSec)),
        },
    };
}

/** 构造"清除 cookie"的 set-cookie（maxAge=0 + 过去的 expires） */
export function buildClearCookie(
    name: string = REFRESH_COOKIE,
): { name: string; value: string; options: Partial<ResponseCookie> } {
    return {
        name,
        value: '',
        options: { ...baseCookie(), maxAge: 0, expires: new Date(0) },
    };
}

/** 从 cookie 字符串数组里取 refresh token */
export function extractRefreshToken(
    cookies: Iterable<{ name: string; value: string }> | ReadonlyArray<{ name: string; value: string }>,
): string | undefined {
    return extractCookieValue(cookies, REFRESH_COOKIE);
}

/** 从 cookie 字符串数组里取 access token */
export function extractAccessToken(
    cookies: Iterable<{ name: string; value: string }> | ReadonlyArray<{ name: string; value: string }>,
): string | undefined {
    return extractCookieValue(cookies, ACCESS_COOKIE);
}

function extractCookieValue(
    cookies: Iterable<{ name: string; value: string }> | ReadonlyArray<{ name: string; value: string }>,
    name: string,
): string | undefined {
    for (const c of cookies) {
        if (c.name === name && c.value) return c.value;
    }
    return undefined;
}

/**
 * 判断 access token 是否仍然可用（不解析签名，只读 exp）。
 * skewSeconds 预留提前刷新窗口，避免请求途中的边界过期。
 */
export function isAccessTokenFresh(
    accessToken: string | undefined,
    skewSeconds = 30,
    nowMs = Date.now(),
): boolean {
    if (!accessToken) return false;

    const parts = accessToken.split('.');
    if (parts.length !== 3) return false;

    try {
        const payload = JSON.parse(
            Buffer.from(parts[1], 'base64url').toString('utf8'),
        ) as { exp?: unknown };

        if (typeof payload.exp !== 'number') return false;
        return payload.exp - skewSeconds > Math.floor(nowMs / 1000);
    } catch {
        return false;
    }
}
