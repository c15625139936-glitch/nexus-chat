// POST /api/v1/conversations/[id]/messages — 发送消息
// GET  /api/v1/conversations/[id]/messages — 消息历史 / 增量补拉
// Rule 3 强制：seq 分页，历史 DESC ≤ 50，增量 ASC ≤ 100，禁止 created_at

import { NextResponse } from 'next/server';
import { resolveRequestId, validateOrigin } from '@/services/api/request-context';
import { err, httpStatusFor, ok } from '@/services/api/result';
import { resolveAuth } from '@/services/auth/handler-auth';
import { MsgServiceError, listMessagesService, sendMessageService } from '@/services/messages';

export const runtime = 'nodejs';

// —————— 通用辅助 ——————
function unauthResp(requestId: string, e: any) {
    return NextResponse.json(
        err(e?.code ?? 'UNAUTHORIZED', e?.message ?? '未认证', requestId, e?.internal ?? e),
        { status: httpStatusFor(e?.code ?? 'UNAUTHORIZED'), headers: { 'x-request-id': requestId } },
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
    const anyE = e as any;
    return NextResponse.json(
        err(anyE?.code ?? 'INTERNAL_ERROR', anyE?.message ?? '未知错误', requestId, anyE?.internal ?? e),
        { status: httpStatusFor(anyE?.code ?? 'INTERNAL_ERROR'), headers: { 'x-request-id': requestId } },
    );
}

// —————— POST 发送 ——————
export async function POST(
    req: Request,
    { params }: { params: Promise<{ id: string }> },
) {
    const requestId = resolveRequestId(req.headers);
    const origin = req.headers.get('origin');
    if (!validateOrigin(origin)) return originForbidden(requestId);

    let accessToken: string;
    let writeCookie: ((res: any) => void) | null = null;
    try {
        const ctx = await resolveAuth();
        accessToken = ctx.accessToken;
        writeCookie = ctx.writeCookie;
    } catch (e: any) {
        return unauthResp(requestId, e);
    }

    const { id } = await params;
    if (!id) {
        return NextResponse.json(
            err('BAD_REQUEST', '缺少 conversation id', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    let body: any = {};
    try {
        body = await req.json();
    } catch {
        return NextResponse.json(
            err('BAD_REQUEST', '请求体不是合法 JSON', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    if (!body.client_msg_id) {
        return NextResponse.json(
            err('BAD_REQUEST', '缺少 client_msg_id', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }
    if (!body.type || !['text', 'image', 'voice'].includes(body.type)) {
        return NextResponse.json(
            err('BAD_REQUEST', 'type 必须是 text/image/voice', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    try {
        const result = await sendMessageService(id, {
            client_msg_id: body.client_msg_id,
            type: body.type,
            content: body.content ?? '',
            media_id: body.media_id,
        }, accessToken);
        const response = NextResponse.json(ok({ message: result.message, is_new: result.is_new }), {
            headers: { 'x-request-id': requestId },
        });
        writeCookie?.(response);
        return response;
    } catch (e) {
        return msgErrResp(requestId, e);
    }
}

// —————— GET 历史 / 增量 ——————
export async function GET(
    req: Request,
    { params }: { params: Promise<{ id: string }> },
) {
    const requestId = resolveRequestId(req.headers);

    let accessToken: string;
    let writeCookie: ((res: any) => void) | null = null;
    try {
        const ctx = await resolveAuth();
        accessToken = ctx.accessToken;
        writeCookie = ctx.writeCookie;
    } catch (e: any) {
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
}
