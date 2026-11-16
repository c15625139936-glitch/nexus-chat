// Nexus Chat — Messages Service
// 职责：payload_hash 生成、参数校验、RPC 错误 → ApiErrorCode 映射

import { createHash } from 'crypto';
import { listMessages, sendMessage, type MessageRow } from '@/db/messages.repo';
import type { ApiErrorCode } from '@/types/api';

export class MsgServiceError extends Error {
    constructor(
        public readonly code: ApiErrorCode,
        message: string,
        public readonly internal?: unknown,
    ) {
        super(message);
    }
}

export interface SendMessageInput {
    client_msg_id: string;
    type: 'text' | 'image' | 'voice';
    content: string;
    media_id?: string;
}

export interface ListMessagesInput {
    before_seq?: number;
    after_seq?: number;
    limit?: number;
}

// —————— 工具：SHA-256 payload_hash ——————

function computePayloadHash(type: string, content: string, mediaId: string | null): string {
    const raw = JSON.stringify({ type, content, media_id: mediaId });
    return createHash('sha256').update(raw).digest('hex');
}

function isValidUUID(s: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

// —————— 发送 ——————

export async function sendMessageService(
    conversationId: string,
    input: SendMessageInput,
    accessToken: string,
): Promise<{ message: MessageRow; is_new: boolean }> {
    // 1. 基础校验
    if (!isValidUUID(conversationId)) {
        throw new MsgServiceError('BAD_REQUEST', 'conversationId 格式不合法');
    }
    if (!input.client_msg_id || !isValidUUID(input.client_msg_id)) {
        throw new MsgServiceError('BAD_REQUEST', 'client_msg_id 必须是 UUID');
    }
    if (!['text', 'image', 'voice'].includes(input.type)) {
        throw new MsgServiceError('BAD_REQUEST', 'type 必须是 text/image/voice');
    }

    // 2. 类型相关校验（RPC 也会校验，但 service 层先挡一层，省一次 DB 调用）
    if (input.type === 'text') {
        if (!input.content || input.content.trim().length === 0) {
            throw new MsgServiceError('BAD_REQUEST', '文本消息不能为空');
        }
        if (input.content.length > 4000) {
            throw new MsgServiceError('BAD_REQUEST', '文本消息不能超过 4000 字');
        }
        if (input.media_id) {
            throw new MsgServiceError('BAD_REQUEST', 'text 类型不能带 media_id');
        }
    } else {
        // image / voice
        if (!input.media_id) {
            throw new MsgServiceError('BAD_REQUEST', `${input.type} 类型必须带 media_id`);
        }
    }

    // 3. 计算 payload_hash
    const payloadHash = computePayloadHash(
        input.type,
        input.content,
        input.media_id ?? null,
    );

    // 4. 调 repo（repo 层用 createAnonClientWithToken，确保 RPC 能解析 auth.uid()）
    try {
        return await sendMessage({
            conversationId,
            clientMsgId: input.client_msg_id,
            payloadHash,
            type: input.type,
            content: input.content,
            mediaId: input.media_id,
        }, accessToken);
    } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        // RPC raise exception 字符串 → 业务错误码
        if (msg.includes('NOT_AUTHENTICATED')) throw new MsgServiceError('UNAUTHORIZED', '未认证');
        if (msg.includes('CONVERSATION_NOT_FOUND')) throw new MsgServiceError('NOT_FOUND', '会话不存在');
        if (msg.includes('IDEMPOTENCY_CONFLICT')) throw new MsgServiceError('CONFLICT', '幂等冲突：同 client_msg_id 不同 content');
        if (msg.includes('INVALID_MESSAGE_TYPE')) throw new MsgServiceError('BAD_REQUEST', '消息类型或内容不合法');
        if (msg.includes('TEXT_TOO_LONG')) throw new MsgServiceError('BAD_REQUEST', '文本超过 4000 字');
        if (msg.includes('MEDIA_NOT_READY')) throw new MsgServiceError('BAD_REQUEST', '媒体资源未就绪');
        if (msg.includes('MEDIA_NOT_OWNER')) throw new MsgServiceError('BAD_REQUEST', '媒体资源不归你所有');
        if (msg.includes('MEDIA_KIND_MISMATCH')) throw new MsgServiceError('BAD_REQUEST', '媒体类型与消息类型不匹配');
        if (msg.includes('SEND_MESSAGE_NO_ROW')) throw new MsgServiceError('DATA_INTEGRITY', 'RPC 返回异常');

        console.error('[sendMessageService] UNEXPECTED:', msg, e);
        throw new MsgServiceError('INTERNAL_ERROR', '发送消息失败', e);
    }
}

// —————— 历史 / 增量 ——————

export async function listMessagesService(
    conversationId: string,
    input: ListMessagesInput,
    accessToken: string,
): Promise<{ items: MessageRow[]; has_more: boolean }> {
    // 校验
    if (!isValidUUID(conversationId)) {
        throw new MsgServiceError('BAD_REQUEST', 'conversationId 格式不合法');
    }
    if (input.before_seq !== undefined && input.after_seq !== undefined) {
        throw new MsgServiceError('BAD_REQUEST', 'before_seq 和 after_seq 不能同时存在');
    }

    try {
        return await listMessages(conversationId, accessToken, {
            before_seq: input.before_seq,
            after_seq: input.after_seq,
            limit: input.limit,
        });
    } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes('NOT_AUTHENTICATED')) throw new MsgServiceError('UNAUTHORIZED', '未认证');
        if (msg.includes('LIST_MESSAGES_FAILED')) {
            console.error('[listMessagesService]', msg, e);
            throw new MsgServiceError('INTERNAL_ERROR', '查询消息失败', e);
        }
        console.error('[listMessagesService] UNEXPECTED:', msg, e);
        throw new MsgServiceError('INTERNAL_ERROR', '查询消息失败', e);
    }
}
