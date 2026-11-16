// Nexus Chat — 客户端 BFF 调用封装
// Client Component 用 fetch 调 Next.js Route Handlers
// 注意：浏览器端绝不直接 import Supabase service_role，
// 所有鉴权通过 HttpOnly cookie 自动携带。

import type { ApiResult } from '@/types/api';

const BASE = '/api/v1';

async function request<T>(
    path: string,
    init?: RequestInit,
): Promise<ApiResult<T>> {
    const res = await fetch(`${BASE}${path}`, {
        credentials: 'include', // 关键：让浏览器自动带 HttpOnly cookie
        headers: {
            'Content-Type': 'application/json',
            ...(init?.headers ?? {}),
        },
        ...init,
    });

    const body = await res.json().catch(() => null);
    // 约定：无论 HTTP 状态码，body.ok=false 即业务失败
    if (body && typeof body === 'object' && 'ok' in body) {
        return body as ApiResult<T>;
    }
    // 意外响应（非我们的 ApiResult 格式）
    return {
        ok: false,
        error: {
            code: 'INTERNAL_ERROR',
            message: `API 返回异常格式 (${res.status})`,
            request_id: res.headers.get('x-request-id') ?? 'unknown',
        },
    };
}

// —————— Auth ——————

export interface OtpRequestInput {
    email: string;
}

export async function requestOtp(input: OtpRequestInput) {
    return request<{
        email: string;
        token_hash?: string;        // 本地 dev 暴露；生产可去掉
        verification_type: string;  // signup | magiclink ... 动态！
        action_link?: string;       // 本地 dev 方便手动点击
    }>('/auth/otp', {
        method: 'POST',
        body: JSON.stringify(input),
    });
}

export async function verifyOtp(args: { token_hash: string; verification_type: string }) {
    return request<{
        access_token: string;
        user: { id: string; email?: string };
        expires_in: number;
    }>('/auth/otp/verify', {
        method: 'POST',
        body: JSON.stringify(args),
    });
}

export async function logout() {
    return request<{ logged_out: true }>('/auth/logout', {
        method: 'POST',
    });
}

// —————— User ——————

export interface CurrentUser {
    id: string;
    name: string;
    avatar_url: string | null;
}

export async function getCurrentUser() {
    return request<{ user: CurrentUser }>('/users/me');
}

// —————— Realtime ——————

export async function requestRealtimeSession() {
    return request<{ access_token: string; expires_in: number }>('/realtime/session', {
        method: 'POST',
    });
}

// —————— Conversations ——————

export interface ConversationPeer {
    id: string;
    name: string;
    avatar_url: string | null;
}

export interface ConversationItem {
    id: string;
    peer: ConversationPeer;
    last_message_preview: string | null;
    last_message_at: string | null;
    created_at: string;
}

export async function listConversations(cursor?: string, limit = 50) {
    const qs = new URLSearchParams();
    if (cursor) qs.set('cursor', cursor);
    qs.set('limit', String(limit));
    return request<{ items: ConversationItem[]; next_cursor: string | null }>(
        `/conversations?${qs.toString()}`,
    );
}

export async function createConversation(peerIdentifier: string, mode: 'email' | 'phone' = 'email') {
    return request<{ conversation: { id: string; peer: ConversationPeer } }>('/conversations', {
        method: 'POST',
        body: JSON.stringify({ peer_identifier: peerIdentifier, mode }),
    });
}

export async function getConversation(id: string) {
    return request<{
        conversation: {
            id: string;
            peer: ConversationPeer;
            last_message_preview: string | null;
            last_message_at: string | null;
            created_at: string;
        };
    }>(`/conversations/${encodeURIComponent(id)}`);
}

// —————— Messages ——————

export interface MessageRow {
    id: string;
    conversation_id: string;
    sender_id: string;
    seq: number;
    client_msg_id: string;
    payload_hash: string;
    type: 'text' | 'image' | 'voice';
    content: string;
    media_id: string | null;
    created_at: string;
}

export async function sendMessage(
    conversationId: string,
    input: { client_msg_id: string; type: 'text' | 'image' | 'voice'; content: string; media_id?: string },
) {
    return request<{ message: MessageRow; is_new: boolean }>(
        `/conversations/${encodeURIComponent(conversationId)}/messages`,
        { method: 'POST', body: JSON.stringify(input) },
    );
}

export async function listMessages(
    conversationId: string,
    opts: { before_seq?: number; after_seq?: number; limit?: number } = {},
) {
    const qs = new URLSearchParams();
    if (opts.before_seq !== undefined) qs.set('before_seq', String(opts.before_seq));
    if (opts.after_seq !== undefined) qs.set('after_seq', String(opts.after_seq));
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
    const query = qs.toString();
    return request<{ items: MessageRow[]; has_more: boolean }>(
        `/conversations/${encodeURIComponent(conversationId)}/messages${query ? `?${query}` : ''}`,
    );
}

// —————— Read Receipts ——————

export interface ReadReceiptRecord {
    conversation_id: string;
    user_id: string;
    /** 已读水位线：seq ≤ last_read_seq 的消息均视为已读 */
    last_read_seq: number;
    updated_at: string;
}

export interface ReadReceiptState {
    my_last_read_seq: number;
    peer_last_read_seq: number;
}

/** 读取会话双方的已读水位线（发送方据 peer_last_read_seq 展示「已读」） */
export async function getReadReceiptState(conversationId: string) {
    return request<ReadReceiptState>(
        `/conversations/${encodeURIComponent(conversationId)}/read-receipts`,
    );
}

/** 上报当前用户的已读水位线（单调递增，由服务端保证不回退） */
export async function markConversationRead(
    conversationId: string,
    lastReadSeq: number,
) {
    return request<{ receipt: ReadReceiptRecord; receipts_enabled: boolean }>(
        `/conversations/${encodeURIComponent(conversationId)}/read-receipts`,
        {
            method: 'POST',
            body: JSON.stringify({ last_read_seq: lastReadSeq }),
        },
    );
}

/** 单条消息的聚合已读计数（只有计数，没有阅读者身份） */
export interface MessageReceiptSummary {
    message_id: string;
    message_seq: number;
    read_count: number;
    member_count: number;
}

/**
 * 拉取「我发出的消息」的聚合回执。
 * 1:1 会话 read_count 恒为 0/1；群聊（本版本未启用）也只给计数。
 */
export async function getMessageReceipts(
    conversationId: string,
    opts: { after_seq?: number; limit?: number } = {},
) {
    const qs = new URLSearchParams();
    if (opts.after_seq !== undefined) qs.set('after_seq', String(opts.after_seq));
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
    const query = qs.toString();
    return request<{ items: MessageReceiptSummary[] }>(
        `/conversations/${encodeURIComponent(conversationId)}/receipts${query ? `?${query}` : ''}`,
    );
}

// —————— 隐私设置 ——————

/** 读取自己的已读回执开关 */
export async function getReadReceiptSetting() {
    return request<{ read_receipts_enabled: boolean }>('/users/me/privacy');
}

/** 更新已读回执开关（关闭时会清除历史已读水位） */
export async function setReadReceiptsEnabled(enabled: boolean) {
    return request<{
        read_receipts_enabled: boolean;
    }>('/users/me/privacy', {
        method: 'PATCH',
        body: JSON.stringify({ read_receipts_enabled: enabled }),
    });
}
