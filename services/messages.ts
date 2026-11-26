// Nexus Chat — Messages Service
// 职责：payload_hash 生成、参数校验、RPC 错误 → ApiErrorCode 映射

import { createHash } from 'crypto';
import { listMessages, sendMessage, type MessageRow } from '@/db/messages.repo';
import type { ApiErrorCode } from '@/types/api';
import { createLogger } from './logger';

const log = createLogger('services/messages');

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

/** 业务可恢复错误码（日志 warn，不带堆栈）；其他兜底 → error + stack。 */
const RECOVERABLE_CODES: ReadonlySet<ApiErrorCode> = new Set<ApiErrorCode>([
    'CONFLICT',      // 幂等冲突
    'BAD_REQUEST',   // 校验失败（含 MEDIA_NOT_READY / MEDIA_NOT_OWNER / 类型不匹配）
    'UNAUTHORIZED',  // 未认证
    'NOT_FOUND',     // 会话不存在
]);

function logExit(
    durationMs: number,
    convId: string,
    result: { message_id: string; is_new: boolean } | { err: MsgServiceError },
): void {
    if ('err' in result) {
        const { err } = result;
        const duration = Math.round(durationMs);
        if (RECOVERABLE_CODES.has(err.code)) {
            log.warn('sendMessageService:rejected', {
                conversation_id: convId,
                code: err.code,
                duration_ms: duration,
            });
        } else {
            const internal = err.internal instanceof Error ? err.internal : undefined;
            log.error('sendMessageService:failed', {
                conversation_id: convId,
                code: err.code,
                reason: err.message,
                stack: internal?.stack ?? err.stack ?? null,
                duration_ms: duration,
            });
        }
        return;
    }
    log.info('sendMessageService:exit', {
        conversation_id: convId,
        message_id: result.message_id,
        is_new: result.is_new,
        duration_ms: Math.round(durationMs),
    });
}

// —————— 发送 ——————

export async function sendMessageService(
    conversationId: string,
    input: SendMessageInput,
    accessToken: string,
): Promise<{ message: MessageRow; is_new: boolean }> {
    const started = performance.now();

    // 入口：只打业务标识，禁 content / accessToken / media_id 明文
    log.info('sendMessageService:enter', {
        conversation_id: conversationId,
        msg_type: input.type,
        client_msg_id: input.client_msg_id,
        has_media: !!input.media_id,
    });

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
        const result = await sendMessage({
            conversationId,
            clientMsgId: input.client_msg_id,
            payloadHash,
            type: input.type,
            content: input.content,
            mediaId: input.media_id,
        }, accessToken);

        logExit(performance.now() - started, conversationId, {
            message_id: result.message.id,
            is_new: result.is_new,
        });

        return result;
    } catch (e: unknown) {
        // 注意：MsgServiceError 是我们自己抛的，透传出去但先打日志
        if (e instanceof MsgServiceError) {
            logExit(performance.now() - started, conversationId, { err: e });
            throw e;
        }

        const msg = e instanceof Error ? e.message : String(e);
        const rawErr = e instanceof Error ? e : undefined;

        // RPC raise exception 字符串 → 业务错误码
        let mapped: MsgServiceError;
        if (msg.includes('NOT_AUTHENTICATED')) mapped = new MsgServiceError('UNAUTHORIZED', '未认证', rawErr);
        else if (msg.includes('CONVERSATION_NOT_FOUND')) mapped = new MsgServiceError('NOT_FOUND', '会话不存在', rawErr);
        else if (msg.includes('IDEMPOTENCY_CONFLICT')) mapped = new MsgServiceError('CONFLICT', '幂等冲突：同 client_msg_id 不同 content', rawErr);
        else if (msg.includes('INVALID_MESSAGE_TYPE')) mapped = new MsgServiceError('BAD_REQUEST', '消息类型或内容不合法', rawErr);
        else if (msg.includes('TEXT_TOO_LONG')) mapped = new MsgServiceError('BAD_REQUEST', '文本超过 4000 字', rawErr);
        else if (msg.includes('MEDIA_NOT_READY')) mapped = new MsgServiceError('BAD_REQUEST', '媒体资源未就绪', rawErr);
        else if (msg.includes('MEDIA_NOT_OWNER')) mapped = new MsgServiceError('BAD_REQUEST', '媒体资源不归你所有', rawErr);
        else if (msg.includes('MEDIA_KIND_MISMATCH')) mapped = new MsgServiceError('BAD_REQUEST', '媒体类型与消息类型不匹配', rawErr);
        else if (msg.includes('SEND_MESSAGE_NO_ROW')) mapped = new MsgServiceError('DATA_INTEGRITY', 'RPC 返回异常', rawErr);
        else mapped = new MsgServiceError('INTERNAL_ERROR', '发送消息失败', rawErr);

        logExit(performance.now() - started, conversationId, { err: mapped });
        throw mapped;
    }
}

// —————— 历史 / 增量 ——————

export async function listMessagesService(
    conversationId: string,
    input: ListMessagesInput,
    accessToken: string,
): Promise<{ items: MessageRow[]; has_more: boolean }> {
    const started = performance.now();

    log.info('listMessagesService:enter', {
        conversation_id: conversationId,
        before_seq: input.before_seq,
        after_seq: input.after_seq,
        limit: input.limit,
    });

    // 校验
    if (!isValidUUID(conversationId)) {
        throw new MsgServiceError('BAD_REQUEST', 'conversationId 格式不合法');
    }
    if (input.before_seq !== undefined && input.after_seq !== undefined) {
        throw new MsgServiceError('BAD_REQUEST', 'before_seq 和 after_seq 不能同时存在');
    }

    try {
        const result = await listMessages(conversationId, accessToken, {
            before_seq: input.before_seq,
            after_seq: input.after_seq,
            limit: input.limit,
        });
        log.info('listMessagesService:exit', {
            conversation_id: conversationId,
            items: result.items.length,
            duration_ms: Math.round(performance.now() - started),
        });
        return result;
    } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        const rawErr = e instanceof Error ? e : undefined;

        if (msg.includes('NOT_AUTHENTICATED')) {
            log.warn('listMessagesService:rejected', {
                conversation_id: conversationId,
                code: 'UNAUTHORIZED',
                duration_ms: Math.round(performance.now() - started),
            });
            throw new MsgServiceError('UNAUTHORIZED', '未认证');
        }

        log.error('listMessagesService:failed', {
            conversation_id: conversationId,
            code: 'INTERNAL_ERROR',
            reason: msg,
            stack: rawErr?.stack ?? null,
            duration_ms: Math.round(performance.now() - started),
        });
        throw new MsgServiceError('INTERNAL_ERROR', '查询消息失败', e);
    }
}
