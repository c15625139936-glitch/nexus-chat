// Nexus Chat — Session Cookie 管理
// 原则：
// - refresh_token 存 HttpOnly Secure SameSite=Lax cookie（浏览器 JS 不可读）
// - access_token 不存 cookie、不存 localStorage（只在内存，用完即弃）
// - 所有 cookie 操作通过 NextResponse.cookies 或 cookies() 进行

import type { ResponseCookie } from 'next/dist/compiled/@edge-runtime/cookies';

// Cookie 名：nexus_refresh（不叫 supabase-auth-refresh — 与 Supabase 默认名隔离）
export const REFRESH_COOKIE = 'nexus_refresh';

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

/** 构造"清除 cookie"的 set-cookie（maxAge=0 + 过去的 expires） */
export function buildClearCookie(): { name: string; value: string; options: Partial<ResponseCookie> } {
    return {
        name: REFRESH_COOKIE,
        value: '',
        options: { ...baseCookie(), maxAge: 0, expires: new Date(0) },
    };
}

/** 从 cookie 字符串数组里取 refresh token（Next.js cookies() 迭代器返回的 name/value 形式） */
export function extractRefreshToken(
    cookies: Iterable<{ name: string; value: string }> | ReadonlyArray<{ name: string; value: string }>,
): string | undefined {
    for (const c of cookies) {
        if (c.name === REFRESH_COOKIE && c.value) return c.value;
    }
    return undefined;
}
