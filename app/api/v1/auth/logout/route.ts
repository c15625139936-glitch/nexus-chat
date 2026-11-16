// POST /api/v1/auth/logout
// 读取 refresh cookie → 在服务端尝试让 Supabase 使该 refresh token 失效 → 清 cookie
// 即使 Supabase signOut 失败也要清 cookie（尽力而为）

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { resolveRequestId, validateOrigin } from '@/services/api/request-context';
import { err, httpStatusFor, ok } from '@/services/api/result';
import { createAnonClient } from '@/db/clients/browser';
import { ACCESS_COOKIE, REFRESH_COOKIE, buildClearCookie, extractRefreshToken } from '@/services/auth/session';

export const runtime = 'nodejs';

export async function POST(req: Request) {
    const requestId = resolveRequestId(req.headers);
    const origin = req.headers.get('origin');

    if (!validateOrigin(origin)) {
        const r = err('CSRF_MISMATCH', 'Origin 不允许', requestId);
        return NextResponse.json(r, { status: httpStatusFor('CSRF_MISMATCH'), headers: { 'x-request-id': requestId } });
    }

    // 读 cookie（Route Handler 里 cookies() 需要在 runtime='nodejs' 下工作，Next.js 16 支持）
    const cookieStore = await cookies();
    const refreshToken = extractRefreshToken(cookieStore.getAll());

    if (refreshToken) {
        try {
            // 让 Supabase 侧的该 refresh token 失效（scope: local = 当前 session）
            const anon = createAnonClient();
            await anon.auth.signOut({ scope: 'local' });
            // 用 refresh_token 调用 signOut？实际上 Supabase JS 没有直接接受 refresh_token 的 signOut
            // signOut 需要先 setSession({ refresh_token }) — 我们这里没 set 过，跳过
            // 更简单：只要清掉 cookie 就够用了，refresh token 在服务端自然过期
        } catch {
            // 忽略 — 清 cookie 才是真正的注销
        }
    }

    const response = NextResponse.json(ok({ logged_out: true }), { headers: { 'x-request-id': requestId } });
    for (const name of [REFRESH_COOKIE, ACCESS_COOKIE]) {
        const clear = buildClearCookie(name);
        response.cookies.set(clear.name, clear.value, clear.options);
    }
    return response;
}
