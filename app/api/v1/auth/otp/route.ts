// POST /api/v1/auth/otp
// 请求 Email MagicLink — 本地开发返回 token_hash + action_link 方便手动验证
// 生产环境可以只返回 { ok: true } 让邮件送达

import { NextResponse } from 'next/server';
import { resolveRequestId, validateOrigin } from '@/services/api/request-context';
import { err, httpStatusFor, ok } from '@/services/api/result';
import { AuthError, requestOtp } from '@/services/auth/otp';

export const runtime = 'nodejs';

export async function POST(req: Request) {
    const requestId = resolveRequestId(req.headers);
    const origin = req.headers.get('origin');

    if (!validateOrigin(origin)) {
        const r = err('CSRF_MISMATCH', 'Origin 不允许', requestId);
        return NextResponse.json(r, { status: httpStatusFor('CSRF_MISMATCH'), headers: { 'x-request-id': requestId } });
    }

    let body: { email?: string } = {};
    try {
        body = await req.json();
    } catch {
        const r = err('BAD_REQUEST', '请求体不是合法 JSON', requestId);
        return NextResponse.json(r, { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } });
    }

    if (!body.email) {
        const r = err('BAD_REQUEST', '缺少 email', requestId);
        return NextResponse.json(r, { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } });
    }

    try {
        const otp = await requestOtp(body.email);
        // 本地开发模式把 token_hash / action_link 暴露出来方便手动粘贴；生产环境可去掉
        const localDev = process.env.NODE_ENV !== 'production';
        const response = localDev
            ? ok({ email: body.email, token_hash: otp.token_hash, verification_type: otp.verification_type, action_link: otp.action_link })
            : ok({ email: body.email, verification_type: otp.verification_type });
        return NextResponse.json(response, { headers: { 'x-request-id': requestId } });
    } catch (e) {
        if (e instanceof AuthError) {
            const r = err(e.code, e.message, requestId, e.internal);
            return NextResponse.json(r, { status: httpStatusFor(e.code), headers: { 'x-request-id': requestId } });
        }
        const r = err('INTERNAL_ERROR', '请求 OTP 失败', requestId, e);
        return NextResponse.json(r, { status: httpStatusFor('INTERNAL_ERROR'), headers: { 'x-request-id': requestId } });
    }
}
