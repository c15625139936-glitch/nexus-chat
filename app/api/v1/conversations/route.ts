// GET /api/v1/conversations — 会话列表（keyset 游标）
// POST /api/v1/conversations — 创建或复用唯一 1:1 会话

import { NextResponse } from 'next/server';
import { resolveRequestId, validateOrigin } from '@/services/api/request-context';
import { err, httpStatusFor, ok } from '@/services/api/result';
import { resolveAuth, type AuthContext } from '@/services/auth/handler-auth';
import { ConvServiceError, createOrFindConversation, fetchConversations } from '@/services/conversations';
import type { ApiErrorCode } from '@/types/api';

export const runtime = 'nodejs';

interface ErrorInfo {
    code?: ApiErrorCode;
    message?: string;
    internal?: unknown;
}

// —————— 通用：auth 失败兜底 ——————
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

// —————— GET 列表 ——————
export async function GET(req: Request) {
    const requestId = resolveRequestId(req.headers);

    let accessToken: string;
    let writeCookie: AuthContext['writeCookie'] | null = null;
    try {
        const ctx = await resolveAuth();
        accessToken = ctx.accessToken;
        writeCookie = ctx.writeCookie;
    } catch (e: unknown) {
        return unauthResp(requestId, e);
    }

    const url = new URL(req.url);
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const limitRaw = url.searchParams.get('limit');
    const limit = Math.min(Math.max(parseInt(limitRaw ?? '50', 10) || 50, 1), 50);

    try {
        const { items, next_cursor } = await fetchConversations(accessToken, { cursor, limit });
        const response = NextResponse.json(
            ok({ items, next_cursor }),
            { headers: { 'x-request-id': requestId } },
        );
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
            err('INTERNAL_ERROR', '获取会话列表失败', requestId, e),
            { status: httpStatusFor('INTERNAL_ERROR'), headers: { 'x-request-id': requestId } },
        );
    }
}

// —————— POST 创建 ——————
export async function POST(req: Request) {
    const requestId = resolveRequestId(req.headers);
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

    let body: { peer_identifier?: string; mode?: string } = {};
    try {
        body = await req.json();
    } catch {
        return NextResponse.json(
            err('BAD_REQUEST', '请求体不是合法 JSON', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    if (!body.peer_identifier) {
        return NextResponse.json(
            err('BAD_REQUEST', '缺少 peer_identifier', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }
    const mode = (body.mode as 'email' | 'phone') ?? 'email';
    if (mode !== 'email' && mode !== 'phone') {
        return NextResponse.json(
            err('BAD_REQUEST', 'mode 必须是 email 或 phone', requestId),
            { status: httpStatusFor('BAD_REQUEST'), headers: { 'x-request-id': requestId } },
        );
    }

    try {
        const result = await createOrFindConversation(
            { peer_identifier: body.peer_identifier!, mode },
            accessToken,
        );
        const response = NextResponse.json(ok({ conversation: result }), {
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
            err('INTERNAL_ERROR', '创建会话失败', requestId, e),
            { status: httpStatusFor('INTERNAL_ERROR'), headers: { 'x-request-id': requestId } },
        );
    }
}
