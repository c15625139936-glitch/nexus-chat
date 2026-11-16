// GET /api/v1/conversations/[id] — 单个会话详情
// 非成员返回 404 NOT_FOUND（按 Rule 伪装）

import { NextResponse } from 'next/server';
import { resolveRequestId } from '@/services/api/request-context';
import { err, httpStatusFor, ok } from '@/services/api/result';
import { resolveAuth, type AuthContext } from '@/services/auth/handler-auth';
import { ConvServiceError, fetchConversationDetail } from '@/services/conversations';
import type { ApiErrorCode } from '@/types/api';

export const runtime = 'nodejs';

interface ErrorInfo {
    code?: ApiErrorCode;
    message?: string;
    internal?: unknown;
}

export async function GET(
    req: Request,
    { params }: { params: Promise<{ id: string }> },
) {
    const requestId = resolveRequestId(req.headers);

    let accessToken: string;
    let writeCookie: AuthContext['writeCookie'] | null = null;
    try {
        const ctx = await resolveAuth();
        accessToken = ctx.accessToken;
        writeCookie = ctx.writeCookie;
    } catch (e: unknown) {
        const info = e as ErrorInfo;
        return NextResponse.json(
            err(info.code ?? 'UNAUTHORIZED', info.message ?? '未认证', requestId, info.internal ?? e),
            { status: httpStatusFor(info.code ?? 'UNAUTHORIZED'), headers: { 'x-request-id': requestId } },
        );
    }

    const { id } = await params;
    if (!id) {
        return NextResponse.json(
            err('BAD_REQUEST', '缺少 conversation id', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    try {
        const detail = await fetchConversationDetail(id, accessToken);
        if (!detail) {
            // RLS 自动过滤 + 非成员伪装 404
            return NextResponse.json(
                err('NOT_FOUND', '会话不存在', requestId),
                { status: httpStatusFor('NOT_FOUND'), headers: { 'x-request-id': requestId } },
            );
        }
        const response = NextResponse.json(ok({ conversation: detail }), {
            headers: { 'x-request-id': requestId },
        });
        writeCookie?.(response);
        return response;
    } catch (e) {
        if (e instanceof ConvServiceError) {
            return NextResponse.json(
                err(e.code, e.message, requestId, e.internal),
                { status: httpStatusFor(e.code), headers: { 'x-request-id': requestId } },
            );
        }
        return NextResponse.json(
            err('INTERNAL_ERROR', '获取会话详情失败', requestId, e),
            { status: httpStatusFor('INTERNAL_ERROR'), headers: { 'x-request-id': requestId } },
        );
    }
}
