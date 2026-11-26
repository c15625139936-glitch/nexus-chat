// POST /api/v1/conversations/[id]/messages — 发送消息
// GET  /api/v1/conversations/[id]/messages — 消息历史 / 增量补拉
// Rule 3 强制：seq 分页，历史 DESC ≤ 50，增量 ASC ≤ 100，禁止 created_at

import { NextResponse } from 'next/server';
import { resolveRequestId, validateOrigin } from '@/services/api/request-context';
import { withRequestId, getRequestId } from '@/services/api/with-request-id';
import { err, httpStatusFor, ok } from '@/services/api/result';
import { resolveAuth, type AuthContext } from '@/services/auth/handler-auth';
import { MsgServiceError, listMessagesService, sendMessageService } from '@/services/messages';
import type { ApiErrorCode } from '@/types/api';

export const runtime = 'nodejs';

interface ErrorInfo {
    code?: ApiErrorCode;
    message?: string;
    internal?: unknown;
}

// —————— 通用辅助 ——————
function unauthResp(requestId: string, e: unknown) {
    const info = e as ErrorInfo;
    return NextResponse.json(
        err(info.code ?? 'UNAUTHORIZED', info.message ?? '未认证', requestId, info.internal ?? e),
        { status: httpStatusFor(info.code ?? 'UNAUTHORIZED'), headers: { 'x-request-id': requestId } },
    );
}
function originForbidden(requestId: string) {
    return NextResponse.json(
        err('CSRF_MISMATCH', 'Origin 不允许', requestId),
        { status: httpStatusFor('CSRF_MISMATCH'), headers: { 'x-request-id': requestId } },
    );
}
function msgErrResp(requestId: string, e: unknown) {
    if (e instanceof MsgServiceError) {
        return NextResponse.json(
            err(e.code, e.message, requestId, e.internal),
            { status: httpStatusFor(e.code), headers: { 'x-request-id': requestId } },
        );
    }
    const info = e as ErrorInfo;
    return NextResponse.json(
        err(info.code ?? 'INTERNAL_ERROR', info.message ?? '未知错误', requestId, info.internal ?? e),
        { status: httpStatusFor(info.code ?? 'INTERNAL_ERROR'), headers: { 'x-request-id': requestId } },
    );
}

// —————— POST 发送 ——————
export const POST = withRequestId(async (
    req: Request,
    { params }: { params: Promise<{ id: string }> },
) => {
    const requestId = getRequestId() ?? resolveRequestId(req.headers);
    const origin = req.headers.get('origin');
    if (!validateOrigin(origin)) return originForbidden(requestId);

    let accessToken: string;
    let writeCookie: AuthContext['writeCookie'] | null = null;
    try {
        const ctx = await resolveAuth();
        accessToken = ctx.accessToken;
        writeCookie = ctx.writeCookie;
    } catch (e: unknown) {
        return unauthResp(requestId, e);
    }

    const { id } = await params;
    if (!id) {
        return NextResponse.json(
            err('BAD_REQUEST', '缺少 conversation id', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    let body: Record<string, unknown> = {};
    try {
        const parsed: unknown = await req.json();
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
        }
    } catch {
        return NextResponse.json(
            err('BAD_REQUEST', '请求体不是合法 JSON', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    const clientMsgId = body.client_msg_id;
    if (typeof clientMsgId !== 'string' || !clientMsgId) {
        return NextResponse.json(
            err('BAD_REQUEST', '缺少 client_msg_id', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }
    const messageType = body.type;
    if (
        typeof messageType !== 'string'
        || !['text', 'image', 'voice'].includes(messageType)
    ) {
        return NextResponse.json(
            err('BAD_REQUEST', 'type 必须是 text/image/voice', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    try {
        const result = await sendMessageService(id, {
            client_msg_id: clientMsgId,
            type: messageType as 'text' | 'image' | 'voice',
            content: typeof body.content === 'string' ? body.content : '',
            media_id: typeof body.media_id === 'string' ? body.media_id : undefined,
        }, accessToken);
        const response = NextResponse.json(ok({ message: result.message, is_new: result.is_new }), {
            headers: { 'x-request-id': requestId },
        });
        writeCookie?.(response);
        return response;
    } catch (e) {
        return msgErrResp(requestId, e);
    }
});


// —————— GET 历史 / 增量 ——————
export const GET = withRequestId(async (
    req: Request,
    { params }: { params: Promise<{ id: string }> },
) => {
    const requestId = getRequestId() ?? resolveRequestId(req.headers);

    let accessToken: string;
    let writeCookie: AuthContext['writeCookie'] | null = null;
    try {
        const ctx = await resolveAuth();
        accessToken = ctx.accessToken;
        writeCookie = ctx.writeCookie;
    } catch (e: unknown) {
        return unauthResp(requestId, e);
    }

    const { id } = await params;
    if (!id) {
        return NextResponse.json(
            err('BAD_REQUEST', '缺少 conversation id', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    const url = new URL(req.url);
    const beforeSeqRaw = url.searchParams.get('before_seq');
    const afterSeqRaw = url.searchParams.get('after_seq');
    const limitRaw = url.searchParams.get('limit');

    // Rule 3：before_seq 与 after_seq 不得同时出现
    if (beforeSeqRaw !== null && afterSeqRaw !== null) {
        return NextResponse.json(
            err('BAD_REQUEST', 'before_seq 和 after_seq 不能同时存在', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    const isIncremental = afterSeqRaw !== null;
    let before_seq: number | undefined;
    let after_seq: number | undefined;
    let limit: number | undefined;

    try {
        if (beforeSeqRaw !== null) {
            before_seq = parseInt(beforeSeqRaw, 10);
            if (isNaN(before_seq) || before_seq <= 0) {
                return NextResponse.json(
                    err('BAD_REQUEST', 'before_seq 必须是正整数', requestId),
                    { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
                );
            }
        }
        if (afterSeqRaw !== null) {
            after_seq = parseInt(afterSeqRaw, 10);
            if (isNaN(after_seq) || after_seq < 0) {
                return NextResponse.json(
                    err('BAD_REQUEST', 'after_seq 必须是非负整数', requestId),
                    { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
                );
            }
        }
        if (limitRaw !== null) {
            limit = parseInt(limitRaw, 10);
            if (isNaN(limit) || limit <= 0) {
                return NextResponse.json(
                    err('BAD_REQUEST', 'limit 必须是正整数', requestId),
                    { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
                );
            }
        }
    } catch {
        return NextResponse.json(
            err('BAD_REQUEST', '参数解析失败', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    // Rule 3 上限
    const effectiveLimit = limit ?? (isIncremental ? 100 : 50);
    const MAX_LIMIT = isIncremental ? 100 : 50;
    if (effectiveLimit > MAX_LIMIT) {
        return NextResponse.json(
            err('BAD_REQUEST', `limit 不能超过 ${MAX_LIMIT}（${isIncremental ? '增量' : '历史'}模式）`, requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    try {
        const result = await listMessagesService(id, {
            before_seq,
            after_seq,
            limit: effectiveLimit,
        }, accessToken);
        const response = NextResponse.json(
            ok({ items: result.items, has_more: result.has_more }),
            { headers: { 'x-request-id': requestId } },
        );
        writeCookie?.(response);
        return response;
    } catch (e) {
        return msgErrResp(requestId, e);
    }
});
