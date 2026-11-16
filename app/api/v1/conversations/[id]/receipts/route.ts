// GET /api/v1/conversations/[id]/receipts?after_seq=0&limit=100
// 返回「我发出的消息」的聚合已读回执。
//
// 隐私设计：
//   - 只返回计数，绝不返回阅读者 user_id；
//   - 只允许查询自己发出的消息（数据最小化，由 RPC 强制）；
//   - 本人关闭回执时返回空集（对等性）；
//   - 不返回时间戳，避免被反推在线/活跃时间。

import { NextResponse } from 'next/server';
import { resolveRequestId } from '@/services/api/request-context';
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

export async function GET(
    req: Request,
    { params }: { params: Promise<{ id: string }> },
) {
    const requestId = resolveRequestId(req.headers);

    const authed = await resolveAuthOrNull(requestId);
    if (!authed.ok) return authed.response;

    const { id } = await params;
    const url = new URL(req.url);
    const controller = createReadReceiptsController(readReceiptService, requestId);
    const result = await controller.listReceipts(
        id,
        {
            after_seq: url.searchParams.get('after_seq'),
            limit: url.searchParams.get('limit'),
        },
        authed.auth.accessToken,
    );

    const response = NextResponse.json(result.body, {
        status: result.status,
        headers: { 'x-request-id': requestId },
    });
    authed.auth.writeCookie?.(response);
    return response;
}
