// Nexus Chat — Route Handler Auth 辅助
// 统一封装：读取 HttpOnly access cookie →
//   1. 未过期：直接复用，不触发任何刷新（避免旋转 token 并发冲突）
//   2. 已过期：单飞刷新一次，并回写 access + refresh cookie

import { cookies } from 'next/headers';
import { refreshSession, AuthError } from '@/services/auth/otp';
import {
    buildAccessCookie,
    buildRefreshCookie,
    extractAccessToken,
    extractRefreshToken,
    isAccessTokenFresh,
} from '@/services/auth/session';
import { createSingleFlightRefresher } from '@/services/auth/single-flight';
import type { ApiErrorCode } from '@/types/api';

/** 同一个 refresh token 的并发刷新共享一次网络请求 */
const refreshSessionSingleFlight = createSingleFlightRefresher(refreshSession);

/** 只声明本模块写 cookie 所需的选项，避免 any 并保持与 NextResponse 结构兼容 */
interface CookieWriteOptions {
    path?: string;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: boolean | 'lax' | 'strict' | 'none';
    maxAge?: number;
    expires?: number | Date;
}

export interface AuthContext {
    accessToken: string;
    newRefreshToken?: string; // 如果 Supabase 旋转了 refresh token，调用方应更新 cookie
    /** 写 cookie 的便捷方法 */
    writeCookie: (res: {
        cookies: {
            set: (
                n: string,
                v: string,
                o?: CookieWriteOptions,
            ) => void;
        };
    }) => void;
}

/**
 * 从请求 cookie 获取 access_token。
 * 失败时抛 { code, message }，由 handler 包成 ApiResult。
 */
export async function resolveAuth(): Promise<AuthContext> {
    const cookieStore = await cookies();
    const allCookies = cookieStore.getAll();

    const accessToken = extractAccessToken(allCookies);
    if (isAccessTokenFresh(accessToken) && accessToken) {
        // 快速路径：绝大多数请求不接触 Supabase Auth
        return { accessToken, writeCookie() {} };
    }

    const refreshToken = extractRefreshToken(allCookies);
    if (!refreshToken) {
        throw new AuthError('UNAUTHORIZED', '缺少会话');
    }

    const refreshed = await refreshSessionSingleFlight(refreshToken);
    const newRefresh = refreshed.refresh_token; // 旋转了就有值

    return {
        accessToken: refreshed.access_token,
        newRefreshToken: newRefresh,
        writeCookie(res) {
            const accessCookie = buildAccessCookie(
                refreshed.access_token,
                refreshed.expires_in,
            );
            res.cookies.set(
                accessCookie.name,
                accessCookie.value,
                accessCookie.options,
            );

            if (newRefresh) {
                const refreshCookie = buildRefreshCookie(newRefresh);
                res.cookies.set(
                    refreshCookie.name,
                    refreshCookie.value,
                    refreshCookie.options,
                );
            }
        },
    };
}

export class HandlerAuthError extends Error {
    constructor(public readonly code: ApiErrorCode, message: string, public readonly internal?: unknown) {
        super(message);
    }
}
