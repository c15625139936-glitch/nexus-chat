// GET   /api/v1/users/me/privacy — 读取自己的隐私设置
// PATCH /api/v1/users/me/privacy — 更新已读回执开关
//
// 隐私设计：只返回 read_receipts_enabled 一个字段；
// 不返回、也不存储任何「最后在线 / 最后活跃」信息。

import { NextResponse } from 'next/server';
import { resolveRequestId, validateOrigin } from '@/services/api/request-context';
import { err, httpStatusFor } from '@/services/api/result';
import { resolveAuth, type AuthContext } from '@/services/auth/handler-auth';
import { createReadReceiptsController } from '@/services/read-receipts.controller';
import { readReceiptService } from '@/services/read-receipts.instance';
import type { ApiErrorCode } from '@/types/api';

export const runtime = 'nodejs';

interface ErrorInfo {
    code?: ApiErrorCode;
    message?: string;
    internal?: unknown;
}

async function resolveAuthOrNull(requestId: string): Promise<
    { ok: true; auth: AuthContext } | { ok: false; response: NextResponse }
> {
    try {
        return { ok: true, auth: await resolveAuth() };
    } catch (e: unknown) {
        const info = e as ErrorInfo;
        return {
            ok: false,
            response: NextResponse.json(
                err(
                    info.code ?? 'UNAUTHORIZED',
                    info.message ?? '未认证',
                    requestId,
                    info.internal ?? e,
                ),
                {
                    status: httpStatusFor(info.code ?? 'UNAUTHORIZED'),
                    headers: { 'x-request-id': requestId },
                },
            ),
        };
    }
}

export async function GET(req: Request) {
    const requestId = resolveRequestId(req.headers);

    const authed = await resolveAuthOrNull(requestId);
    if (!authed.ok) return authed.response;

    const controller = createReadReceiptsController(readReceiptService, requestId);
    const result = await controller.getSettings(authed.auth.accessToken);

    const response = NextResponse.json(result.body, {
        status: result.status,
        headers: { 'x-request-id': requestId },
    });
    authed.auth.writeCookie?.(response);
    return response;
}

export async function PATCH(req: Request) {
    const requestId = resolveRequestId(req.headers);

    if (!validateOrigin(req.headers.get('origin'))) {
        return NextResponse.json(
            err('CSRF_MISMATCH', 'Origin 不允许', requestId),
            {
                status: httpStatusFor('CSRF_MISMATCH'),
                headers: { 'x-request-id': requestId },
            },
        );
    }

    const authed = await resolveAuthOrNull(requestId);
    if (!authed.ok) return authed.response;

    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json(
            err('BAD_REQUEST', '请求体不是合法 JSON', requestId),
            {
                status: httpStatusFor('BAD_REQUEST'),
                headers: { 'x-request-id': requestId },
            },
        );
    }

    const controller = createReadReceiptsController(readReceiptService, requestId);
    const result = await controller.updateSettings(body, authed.auth.accessToken);

    const response = NextResponse.json(result.body, {
        status: result.status,
        headers: { 'x-request-id': requestId },
    });
    authed.auth.writeCookie?.(response);
    return response;
}
