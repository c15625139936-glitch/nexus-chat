// POST /api/v1/realtime/session
// 用 refresh cookie 换一个"短期 access token"给 Realtime 连接用
// - 不返回 refresh token（即使旋转也只在 cookie 里更新）
// - token 生命周期 = Supabase 默认 access_token 过期（1h），可按需续发
// - 当前实现：refreshSession 直接拿新 access_token（本地 Supabase 暂未暴露独立 createUserToken admin API）

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { resolveRequestId, validateOrigin } from '@/services/api/request-context';
import { err, httpStatusFor, ok } from '@/services/api/result';
import { AuthError, refreshSession } from '@/services/auth/otp';
import { buildRefreshCookie, extractRefreshToken } from '@/services/auth/session';

export const runtime = 'nodejs';

export async function POST(req: Request) {
    const requestId = resolveRequestId(req.headers);
    const origin = req.headers.get('origin');

    if (!validateOrigin(origin)) {
        const r = err('CSRF_MISMATCH', 'Origin 不允许', requestId);
        return NextResponse.json(r, { status: httpStatusFor('CSRF_MISMATCH'), headers: { 'x-request-id': requestId } });
    }

    const cookieStore = await cookies();
    const refreshToken = extractRefreshToken(cookieStore.getAll());

    if (!refreshToken) {
        const r = err('UNAUTHORIZED', '缺少会话，请先登录', requestId);
        return NextResponse.json(r, { status: httpStatusFor('UNAUTHORIZED'), headers: { 'x-request-id': requestId } });
    }

    try {
        const refreshed = await refreshSession(refreshToken);

        const response = NextResponse.json(
            ok({
                access_token: refreshed.access_token,
                expires_in: refreshed.expires_in,
            }),
            { headers: { 'x-request-id': requestId } },
        );

        // 如果 refresh token 被旋转了（Supabase 默认 rotate），更新 cookie
        if (refreshed.refresh_token) {
            const { name, value, options } = buildRefreshCookie(refreshed.refresh_token);
            response.cookies.set(name, value, options);
        }

        return response;
    } catch (e) {
        if (e instanceof AuthError) {
            const r = err(e.code, e.message, requestId, e.internal);
            return NextResponse.json(r, { status: httpStatusFor(e.code), headers: { 'x-request-id': requestId } });
        }
        const r = err('INTERNAL_ERROR', '签发 Realtime token 失败', requestId, e);
        return NextResponse.json(r, { status: httpStatusFor('INTERNAL_ERROR'), headers: { 'x-request-id': requestId } });
    }
}
