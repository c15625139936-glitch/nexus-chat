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
