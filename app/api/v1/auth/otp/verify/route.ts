// POST /api/v1/auth/otp/verify
// 用 magiclink token_hash 换 session → 写入 HttpOnly refresh cookie
// 返回短期 access_token（仅内存，不存 cookie）+ 用户基本信息

import { NextResponse } from 'next/server';
import { resolveRequestId, validateOrigin } from '@/services/api/request-context';
import { err, httpStatusFor, ok } from '@/services/api/result';
import { AuthError, verifyOtpAndCreateSession } from '@/services/auth/otp';
import { buildAccessCookie, buildRefreshCookie } from '@/services/auth/session';

export const runtime = 'nodejs';

export async function POST(req: Request) {
    const requestId = resolveRequestId(req.headers);
    const origin = req.headers.get('origin');

    if (!validateOrigin(origin)) {
        const r = err('CSRF_MISMATCH', 'Origin 不允许', requestId);
        return NextResponse.json(r, { status: httpStatusFor('CSRF_MISMATCH'), headers: { 'x-request-id': requestId } });
    }

    let body: { token_hash?: string; verification_type?: string } = {};
    try {
        body = await req.json();
    } catch {
        const r = err('BAD_REQUEST', '请求体不是合法 JSON', requestId);
        return NextResponse.json(r, { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } });
    }

    if (!body.token_hash || !body.verification_type) {
        const r = err('BAD_REQUEST', '缺少 token_hash 或 verification_type', requestId);
        return NextResponse.json(r, { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } });
    }

    try {
        const session = await verifyOtpAndCreateSession({
            token_hash: body.token_hash,
            verification_type: body.verification_type,
        });

        const response = NextResponse.json(
            ok({
                access_token: session.access_token, // 前端存内存
                user: { id: session.user_id, email: session.email },
                expires_in: session.expires_in,
            }),
            { headers: { 'x-request-id': requestId } },
        );

        // HttpOnly cookie — access 短期复用，refresh 用于到期后续期
        const accessCookie = buildAccessCookie(
            session.access_token,
            session.expires_in,
        );
        response.cookies.set(
            accessCookie.name,
            accessCookie.value,
            accessCookie.options,
        );

        const refreshCookie = buildRefreshCookie(session.refresh_token);
        response.cookies.set(
            refreshCookie.name,
            refreshCookie.value,
            refreshCookie.options,
        );

        return response;
    } catch (e) {
        if (e instanceof AuthError) {
            const r = err(e.code, e.message, requestId, e.internal);
            return NextResponse.json(r, { status: httpStatusFor(e.code), headers: { 'x-request-id': requestId } });
        }
        const r = err('INTERNAL_ERROR', 'OTP 校验失败', requestId, e);
        return NextResponse.json(r, { status: httpStatusFor('INTERNAL_ERROR'), headers: { 'x-request-id': requestId } });
    }
}
