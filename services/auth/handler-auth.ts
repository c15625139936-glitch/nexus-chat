// Nexus Chat — Route Handler Auth 辅助
// 统一封装：读 HttpOnly cookie → refreshSession → 返回 access_token + 可选新 refresh token
// 避免每个 handler 都写一遍相同的 cookie / refreshSession 逻辑

import { cookies } from 'next/headers';
import { refreshSession, AuthError } from '@/services/auth/otp';
import { extractRefreshToken } from '@/services/auth/session';
import type { ApiErrorCode } from '@/types/api';

export interface AuthContext {
    accessToken: string;
    newRefreshToken?: string; // 如果 Supabase 旋转了 refresh token，调用方应更新 cookie
    /** 写 cookie 的便捷方法 */
    writeCookie: (res: { cookies: { set: (n: string, v: string, o: any) => void } }) => void;
}

/**
 * 从请求的 HttpOnly refresh cookie 拿 access_token。
 * 失败时抛 { code, message }，由 handler 包成 ApiResult。
 */
export async function resolveAuth(): Promise<AuthContext> {
    const cookieStore = await cookies();
    const refreshToken = extractRefreshToken(cookieStore.getAll());
    if (!refreshToken) {
        throw new AuthError('UNAUTHORIZED', '缺少会话');
    }
    const refreshed = await refreshSession(refreshToken);
    const newRefresh = refreshed.refresh_token; // 旋转了就有值

    return {
        accessToken: refreshed.access_token,
        newRefreshToken: newRefresh,
        writeCookie(res) {
            if (newRefresh) {
                res.cookies.set(
                    'nexus_refresh',
                    newRefresh,
                    { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 604800 },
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
