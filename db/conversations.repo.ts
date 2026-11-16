// Nexus Chat — Conversations Repo
// 所有对 conversations / members 的读写都经过这里，上层 service 不直接查表。

import { createAnonClientWithToken } from '@/db/clients/browser';

export interface ConversationRow {
    id: string;
    pair_key: string;
    last_seq: number;
    last_message_id: string | null;
    last_message_preview: string | null;
    last_message_at: string | null;
    created_at: string;
    updated_at: string;
}

export interface ConversationListItem {
    id: string;
    pair_key: string;
    last_message_preview: string | null;
    last_message_at: string | null;
    created_at: string;
    // 对方用户（用于列表展示）
    peer: { id: string; name: string; avatar_url: string | null } | null;
    // 游标用的稳定排序字段
    sort_key: string; // coalesce(last_message_at, created_at)
}

/** 列表/详情查询里 members 嵌套结构的形状 */
interface ConversationMemberQueryRow {
    user_id: string;
    user: { id: string; name: string; avatar_url: string | null };
}

interface ConversationQueryRow {
    id: string;
    pair_key: string;
    last_message_preview: string | null;
    last_message_at: string | null;
    created_at: string;
    members?: ConversationMemberQueryRow[];
}

/** 调 create_private_conversation RPC 确保唯一会话 + 双方成员 */
export async function createConversation(
    peerUserId: string,
    accessToken: string,
): Promise<ConversationRow> {
    // 关键：用带 access_token 的 client 让 PostgREST 通过 Authorization header
    // 解析 auth.uid() — setSession() 不可靠（supabase-js v2 的 setSession 只改内存状态）
    const client = createAnonClientWithToken(accessToken);

    const { data, error } = await client.rpc('create_private_conversation', { p_peer_user_id: peerUserId });
    if (error) {
        const msg = (error.message ?? '') as string;
        if (msg.includes('SELF_CHAT_DENIED')) throw new Error('SELF_CHAT_DENIED');
        if (msg.includes('PEER_NOT_FOUND')) throw new Error('PEER_NOT_FOUND');
        if (msg.includes('NOT_AUTHENTICATED')) throw new Error('NOT_AUTHENTICATED');
        throw new Error(`CREATE_CONVERSATION_FAILED: ${msg}`);
    }

    const rows = Array.isArray(data) ? data : [];
    const rpcRow = rows[0] as { conversation_id: string } | undefined;
    if (!rpcRow?.conversation_id) throw new Error('CREATE_CONVERSATION_NO_ROW');

    // RPC RETURNS TABLE 返回的字段不完整（只有 conversation_id, pair_key, is_new, created_at）
    // 再查一次 conversations 表拿完整行
    const { data: fullRow, error: qErr } = await client
        .from('conversations')
        .select('id, pair_key, last_seq, last_message_id, last_message_preview, last_message_at, created_at, updated_at')
        .eq('id', rpcRow.conversation_id)
        .maybeSingle();
    if (qErr || !fullRow) throw new Error('CREATE_CONVERSATION_NO_FULL_ROW');
    return fullRow as ConversationRow;
}

/**
 * 会话列表（keyset 游标，不用 offset）。
 * 排序：coalesce(last_message_at, created_at) DESC, id DESC
 * 返回最多 limit 条；最后一条的 sort_key + id 作为游标给下一页。
 */
export async function listConversations(
    accessToken: string,
    currentUserId: string,
    opts: { cursor?: string; limit?: number } = {},
): Promise<{ items: ConversationListItem[]; next_cursor: string | null }> {
    const limit = opts.limit ?? 50;
    const cursor = opts.cursor;

    const client = createAnonClientWithToken(accessToken);

    let query = client
        .from('conversations')
        .select(`
            id, pair_key, last_message_preview, last_message_at, created_at,
            members:members!members_conversation_id_fkey (
                user_id,
                user:users!members_user_id_fkey (id, name, avatar_url)
            )
        `)
        .order('last_message_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(limit + 1);

    if (cursor) {
        const [, cursorId] = decodeCursor(cursor);
        query = query.lt('id', cursorId);
    }

    const { data, error } = await query;
    if (error) throw new Error(`LIST_CONVS_FAILED: ${error.message}`);

    const rows = (Array.isArray(data) ? data : []) as unknown as ConversationQueryRow[];
    const hasMore = rows.length > limit;
    const trimmed = hasMore ? rows.slice(0, limit) : rows;

    const items: ConversationListItem[] = trimmed.map((row) => {
        const members = row.members ?? [];
        // peer = members 中不是 currentUserId 的那个（1:1 会话恰好 2 人）
        const peerEntry = members.find((m) => m.user_id !== currentUserId);
        const sortKey = row.last_message_at ?? row.created_at;
        return {
            id: row.id,
            pair_key: row.pair_key,
            last_message_preview: row.last_message_preview,
            last_message_at: row.last_message_at,
            created_at: row.created_at,
            peer: peerEntry?.user ?? null,
            sort_key: sortKey,
        };
    });

    const nextCursor = hasMore && items.length > 0
        ? encodeCursor(items[items.length - 1].sort_key, items[items.length - 1].id)
        : null;

    return { items, next_cursor: nextCursor };
}

/** 查单个会话详情 — 含双方成员资料 + RLS 确认是成员 */
export async function getConversationDetail(
    conversationId: string,
    accessToken: string,
    currentUserId: string,
): Promise<{
    id: string;
    peer: { id: string; name: string; avatar_url: string | null };
    last_message_preview: string | null;
    last_message_at: string | null;
    created_at: string;
} | null> {
    const client = createAnonClientWithToken(accessToken);

    const { data, error } = await client
        .from('conversations')
        .select(`
            id, last_message_preview, last_message_at, created_at,
            members:members!members_conversation_id_fkey (
                user_id,
                user:users!members_user_id_fkey (id, name, avatar_url)
            )
        `)
        .eq('id', conversationId)
        .maybeSingle();

    if (error) throw new Error(`GET_CONV_FAILED: ${error.message}`);
    if (!data) return null; // RLS 自动过滤非成员 → null（伪装成 404）

    const detail = data as unknown as ConversationQueryRow;
    const members = detail.members ?? [];
    const peerEntry = members.find((m) => m.user_id !== currentUserId);
    if (!peerEntry) return null; // 数据异常：单成员会话

    return {
        id: detail.id,
        peer: peerEntry.user,
        last_message_preview: detail.last_message_preview,
        last_message_at: detail.last_message_at,
        created_at: detail.created_at,
    };
}

// —————— 游标编解码 ——————

function encodeCursor(sortKey: string, id: string): string {
    const payload = `${sortKey}|${id}`;
    return Buffer.from(payload, 'utf8').toString('base64');
}

function decodeCursor(cursor: string): [string, string] {
    const decoded = Buffer.from(cursor, 'base64').toString('utf8');
    const idx = decoded.lastIndexOf('|');
    if (idx === -1) return ['', cursor];
    return [decoded.slice(0, idx), decoded.slice(idx + 1)];
}
