// GET /api/v1/users/me
// 读 refresh cookie → refreshSession → 拿 access_token → Supabase Auth.getUser() → 查 public.users（RLS）
// 未认证返回 401，越权/不存在返回 404（按 Rule "非成员越权 404" 精神）

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { resolveRequestId } from '@/services/api/request-context';
import { err, httpStatusFor, ok } from '@/services/api/result';
import { refreshSession } from '@/services/auth/otp';
import { AuthError } from '@/services/auth/otp';
import { createAnonClient, createAnonClientWithToken } from '@/db/clients/browser';
import { extractRefreshToken, buildRefreshCookie } from '@/services/auth/session';

export const runtime = 'nodejs';

export async function GET(req: Request) {
    const requestId = resolveRequestId(req.headers);

    const cookieStore = await cookies();
    const refreshToken = extractRefreshToken(cookieStore.getAll());

    if (!refreshToken) {
        const r = err('UNAUTHORIZED', '缺少会话，请先登录', requestId);
        return NextResponse.json(r, { status: httpStatusFor('UNAUTHORIZED'), headers: { 'x-request-id': requestId } });
    }

    let newRefresh: string | undefined;
    let userId: string;
    let accessToken: string;

    try {
        const refreshed = await refreshSession(refreshToken);
        userId = refreshed.user_id;
        accessToken = refreshed.access_token;
        if (refreshed.refresh_token) {
            newRefresh = refreshed.refresh_token; // Supabase 旋转了 refresh token → 需要更新 cookie
        }

        // 用新 access_token 调 getUser
        const anon = createAnonClient();
        const { data: userData, error: userErr } = await anon.auth.getUser(accessToken);
        if (userErr || !userData.user) {
            throw new AuthError('SESSION_EXPIRED', 'token 校验失败');
        }
    } catch (e) {
        if (e instanceof AuthError) {
            const r = err(e.code, e.message, requestId, e.internal);
            return NextResponse.json(r, { status: httpStatusFor(e.code), headers: { 'x-request-id': requestId } });
        }
        const r = err('INTERNAL_ERROR', '获取用户信息失败', requestId, e);
        return NextResponse.json(r, { status: httpStatusFor('INTERNAL_ERROR'), headers: { 'x-request-id': requestId } });
    }

    // 查 RLS 表 public.users — 必须带 access_token 让 RLS 能识别 auth.uid()
    const authedClient = createAnonClientWithToken(accessToken);
    const { data: user, error: usersErr } = await authedClient
        .from('users')
        .select('id, name, avatar_url')
        .eq('id', userId)
        .maybeSingle();

    if (usersErr) {
        const r = err('INTERNAL_ERROR', '查询用户资料失败', requestId, usersErr);
        return NextResponse.json(r, { status: httpStatusFor('INTERNAL_ERROR'), headers: { 'x-request-id': requestId } });
    }

    // 用户不存在（RLS 过滤或用户表未插入）→ 返回 404（伪装成 not found，不暴露真实状态）
    if (!user) {
        const r = err('NOT_FOUND', '用户不存在', requestId);
        return NextResponse.json(r, { status: httpStatusFor('NOT_FOUND'), headers: { 'x-request-id': requestId } });
    }

    const response = NextResponse.json(
        ok({ user: { id: user.id, name: user.name, avatar_url: user.avatar_url } }),
        { headers: { 'x-request-id': requestId } },
    );

    // 如果 refresh token 被旋转了，更新 cookie
    if (newRefresh) {
        const { name, value, options } = buildRefreshCookie(newRefresh);
        response.cookies.set(name, value, options);
    }

    return response;
}
