// GET  /api/v1/conversations/[id]/read-receipts — 读取双方已读水位线
// POST /api/v1/conversations/[id]/read-receipts — 标记当前用户已读到 last_read_seq
//
// 传输层只负责：鉴权、Origin 校验、JSON 解析、把 controller 结果写成 NextResponse。
// 业务校验与错误映射在 ReadReceiptService / ReadReceiptsController 中完成。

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
        const ctx = await resolveAuth();
        return { ok: true, auth: ctx };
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

/** GET — 返回 { my_last_read_seq, peer_last_read_seq } */
export async function GET(
    req: Request,
    { params }: { params: Promise<{ id: string }> },
) {
    const requestId = resolveRequestId(req.headers);

    const authed = await resolveAuthOrNull(requestId);
    if (!authed.ok) return authed.response;

    const { id } = await params;
    const controller = createReadReceiptsController(readReceiptService, requestId);
    const result = await controller.getReadState(id, authed.auth.accessToken);

    const response = NextResponse.json(result.body, {
        status: result.status,
        headers: { 'x-request-id': requestId },
    });
    authed.auth.writeCookie?.(response);
    return response;
}

/** POST — 请求体 { last_read_seq: number } */
export async function POST(
    req: Request,
    { params }: { params: Promise<{ id: string }> },
) {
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

    const { id } = await params;
    const controller = createReadReceiptsController(readReceiptService, requestId);
    const result = await controller.markRead(
        id,
        body,
        authed.auth.accessToken,
    );

    const response = NextResponse.json(result.body, {
        status: result.status,
        headers: { 'x-request-id': requestId },
    });
    authed.auth.writeCookie?.(response);
    return response;
}
