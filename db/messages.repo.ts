// Nexus Chat — Messages Repo
// 所有对 messages 的读写都经过这里，上层 service 不直接查表。
// Rule 1/3 关键约束：
//   - 全部用 createAnonClientWithToken(accessToken) 让 PostgREST 解析 auth.uid()
//   - 查询必须 conversation_id 过滤 + seq 分页（历史 DESC 50 / 增量 ASC 100）
//   - 禁止 created_at 排序/分页

import { createAnonClientWithToken } from '@/db/clients/browser';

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

export interface SendMessageInput {
    conversationId: string;
    clientMsgId: string;
    payloadHash: string;
    type: 'text' | 'image' | 'voice';
    content: string;
    mediaId?: string;
}

/**
 * 发送消息 — 调 send_message SECURITY DEFINER RPC。
 * 返回 { message, is_new }；幂等命中时 is_new=false。
 * RPC 错误码：NOT_AUTHENTICATED, CONVERSATION_NOT_FOUND, IDEMPOTENCY_CONFLICT,
 *             INVALID_MESSAGE_TYPE, TEXT_TOO_LONG, MEDIA_NOT_READY, MEDIA_NOT_OWNER, MEDIA_KIND_MISMATCH
 */
export async function sendMessage(
    input: SendMessageInput,
    accessToken: string,
): Promise<{ message: MessageRow; is_new: boolean }> {
    const client = createAnonClientWithToken(accessToken);

    const { data, error } = await client.rpc('send_message', {
        p_conversation_id: input.conversationId,
        p_client_msg_id: input.clientMsgId,
        p_payload_hash: input.payloadHash,
        p_type: input.type,
        p_content: input.content,
        p_media_id: input.mediaId ?? null,
    });

    if (error) {
        const msg = (error.message ?? '') as string;
        // 原样抛出错误字符串，由上层 service 映射成业务错误码
        throw new Error(msg);
    }

    const rows = Array.isArray(data) ? data : [];
    const row = rows[0] as any;
    if (!row?.id) {
        throw new Error('SEND_MESSAGE_NO_ROW');
    }

    return {
        message: {
            id: row.id,
            conversation_id: row.conversation_id,
            sender_id: row.sender_id,
            seq: Number(row.seq),
            client_msg_id: row.client_msg_id,
            payload_hash: row.payload_hash,
            type: row.type,
            content: row.content,
            media_id: row.media_id,
            created_at: row.created_at,
        },
        is_new: Boolean(row.is_new),
    };
}

export interface ListMessagesOptions {
    /** 历史分页：返回 seq < before_seq 的消息（DESC） */
    before_seq?: number;
    /** 增量补拉：返回 seq > after_seq 的消息（ASC） */
    after_seq?: number;
    /** 历史默认 50、最大 50；增量默认 100、最大 100 */
    limit?: number;
}

/**
 * 消息历史 / 增量补拉（Rule 3）。
 * - 历史模式（before_seq）：返回 seq DESC，最多 50 条，旧→新
 * - 增量模式（after_seq）：返回 seq ASC，最多 100 条
 * - RLS 自动校验会话成员身份
 * - before_seq 与 after_seq 不得同时出现（由 service 层校验）
 */
export async function listMessages(
    conversationId: string,
    accessToken: string,
    opts: ListMessagesOptions = {},
): Promise<{ items: MessageRow[]; has_more: boolean }> {
    const client = createAnonClientWithToken(accessToken);

    const isIncremental = opts.after_seq !== undefined;
    const effectiveLimit = isIncremental
        ? Math.min(opts.limit ?? 100, 100)
        : Math.min(opts.limit ?? 50, 50);

    let query = client
        .from('messages')
        .select('id, conversation_id, sender_id, seq, client_msg_id, payload_hash, type, content, media_id, created_at')
        .eq('conversation_id', conversationId);

    if (isIncremental) {
        // 增量补拉：seq > after_seq，ASC
        query = query
            .gt('seq', opts.after_seq!)
            .order('seq', { ascending: true })
            .limit(effectiveLimit + 1);
    } else if (opts.before_seq !== undefined) {
        // 历史分页：seq < before_seq，DESC
        query = query
            .lt('seq', opts.before_seq)
            .order('seq', { ascending: false })
            .limit(effectiveLimit + 1);
    } else {
        // 首屏：最新的 effectiveLimit 条，DESC
        query = query
            .order('seq', { ascending: false })
            .limit(effectiveLimit + 1);
    }

    const { data, error } = await query;
    if (error) throw new Error(`LIST_MESSAGES_FAILED: ${error.message}`);

    const rows = Array.isArray(data) ? data : [];
    const hasMore = rows.length > effectiveLimit;
    const trimmed = hasMore ? rows.slice(0, effectiveLimit) : rows;

    // 类型归一化
    const rawItems: MessageRow[] = trimmed.map((r: any) => ({
        id: r.id,
        conversation_id: r.conversation_id,
        sender_id: r.sender_id,
        seq: Number(r.seq),
        client_msg_id: r.client_msg_id,
        payload_hash: r.payload_hash,
        type: r.type,
        content: r.content,
        media_id: r.media_id,
        created_at: r.created_at,
    }));

    // 历史模式（DESC）返回的是新→旧，UI 需要旧→新 → reverse
    // 增量模式（ASC）已经是旧→新，不需要 reverse
    const items = isIncremental ? rawItems : [...rawItems].reverse();

    return { items, has_more: hasMore };
}
