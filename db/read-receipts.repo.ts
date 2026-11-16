// Nexus Chat — Read Receipts Repo
// 所有对已读回执的读写都经过这里，上层 service 不直接查表。
//
// 隐私约束（见 0007_read_receipts_privacy.sql）：
//   - read_receipts 对客户端完全不可见（RLS deny-all），只能走 RPC；
//   - 只能读自己的隐私设置行（RLS）；
//   - 不向调用方回传任何他人的 user_id / 时间戳。
//
// 设计：仓储通过 client factory 注入 Supabase 客户端，
// 使数据访问逻辑可以在不连接数据库的情况下做单元测试。

export interface ReadReceiptRecord {
    conversation_id: string;
    user_id: string;
    /** 已读水位线：seq ≤ last_read_seq 的消息均视为已读 */
    last_read_seq: number;
    updated_at: string;
}

export interface MarkConversationReadInput {
    conversationId: string;
    lastReadSeq: number;
}

export interface MarkReadResult {
    receipt: ReadReceiptRecord;
    /** 本人是否开启已读回执；false 表示本次上报为 no-op */
    receipts_enabled: boolean;
}

export interface ReadStateSnapshot {
    my_last_read_seq: number;
    peer_last_read_seq: number;
}

export interface MessageReceiptRow {
    message_id: string;
    message_seq: number;
    /** 已读人数（不含发送者本人，且只统计开启回执的读者） */
    read_count: number;
    /** 其他成员总数；1:1 恒为 1 */
    member_count: number;
}

export interface ListReceiptsOptions {
    /** 只返回 seq 大于该值的消息；默认 0 */
    after_seq?: number;
    /** 1..200；默认 100 */
    limit?: number;
}

/**
 * 已读回执仓储接口。
 * service 层依赖此接口而非具体实现，便于单元测试注入假实现。
 */
export interface ReadReceiptRepository {
    /** 标记「已读到 lastReadSeq」，由 RPC 保证单调递增与上限夹紧 */
    markConversationRead(
        input: MarkConversationReadInput,
        accessToken: string,
    ): Promise<MarkReadResult>;

    /**
     * 一次性对账双方水位线（首屏 / 断线重连）。
     * 走 sync_read_batch RPC：不创建行、不产生写负载，
     * 且已经按隐私开关做了对等裁剪。
     */
    syncReadState(
        conversationId: string,
        accessToken: string,
    ): Promise<ReadStateSnapshot>;

    /** 读取自己的回执开关（缺失行按产品默认值 true） */
    getReadReceiptsEnabled(accessToken: string): Promise<boolean>;

    /** 更新回执开关；关闭时服务端会同时删除历史水位 */
    setReadReceiptsEnabled(
        enabled: boolean,
        accessToken: string,
    ): Promise<boolean>;

    /** 查询「我发出的消息」的聚合回执（只给计数，不给身份） */
    listMessageReceipts(
        conversationId: string,
        accessToken: string,
        options?: ListReceiptsOptions,
    ): Promise<MessageReceiptRow[]>;
}

interface PostgrestResult {
    data: unknown;
    error: { message?: string } | null;
}

/** maybeSingle() 与查询链都返回 thenable，这里统一成最小接口 */
interface PostgrestFilter extends PromiseLike<PostgrestResult> {
    maybeSingle(): PromiseLike<PostgrestResult>;
}

/** 只声明 repo 实际用到的 Supabase 能力，避免测试构造庞大客户端 */
export interface ReadReceiptsClient {
    rpc(
        fn: string,
        args: Record<string, unknown>,
    ): PromiseLike<PostgrestResult>;
    from(table: string): {
        select(columns: string): PostgrestFilter;
    };
}

export type ReadReceiptsClientFactory = (
    accessToken: string,
) => ReadReceiptsClient;

/** 将 RPC 返回值归一化为非负整数，异常数据降级为 0 */
function toSeq(value: unknown): number {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function normalizeRow(row: Record<string, unknown>): ReadReceiptRecord {
    return {
        conversation_id: String(row.conversation_id),
        user_id: String(row.user_id),
        last_read_seq: toSeq(row.last_read_seq),
        updated_at: String(row.updated_at ?? ''),
    };
}

/**
 * 创建仓储实例。
 * @param clientFactory 生产环境传入 `createAnonClientWithToken`；测试可注入假客户端
 */
export function createReadReceiptsRepo(
    clientFactory: ReadReceiptsClientFactory,
): ReadReceiptRepository {
    return {
        /**
         * 标记已读水位线。
         * RPC 错误字符串原样抛出，由 service 映射为业务错误码。
         * 错误：NOT_AUTHENTICATED / CONVERSATION_NOT_FOUND / INVALID_READ_SEQ
         */
        async markConversationRead(input, accessToken) {
            const client = clientFactory(accessToken);

            const { data, error } = await client.rpc('mark_conversation_read', {
                p_conversation_id: input.conversationId,
                p_last_read_seq: input.lastReadSeq,
            });

            if (error) {
                throw new Error(error.message ?? 'MARK_READ_FAILED');
            }

            const rows = Array.isArray(data) ? data : [];
            const row = rows[0] as Record<string, unknown> | undefined;
            if (!row) throw new Error('MARK_READ_NO_ROW');

            return {
                receipt: normalizeRow(row),
                receipts_enabled: row.receipts_enabled !== false,
            };
        },

        /**
         * 首屏/重连对账：一次 RPC 拿回双方水位线。
         * 只查询 1 个会话，复用 WS 协议里的批量 RPC，避免两套语义。
         */
        async syncReadState(conversationId, accessToken) {
            const client = clientFactory(accessToken);

            const { data, error } = await client.rpc('sync_read_batch', {
                p_conversation_ids: [conversationId],
            });

            if (error) {
                throw new Error(`SYNC_READ_STATE_FAILED: ${error.message}`);
            }

            const rows = Array.isArray(data) ? data : [];
            const row = rows[0] as Record<string, unknown> | undefined;

            return {
                my_last_read_seq: toSeq(row?.own_last_read_seq),
                peer_last_read_seq: toSeq(row?.peer_last_read_seq),
            };
        },

        /** 读自己的开关；RLS 保证只能看到自己的行 */
        async getReadReceiptsEnabled(accessToken) {
            const client = clientFactory(accessToken);

            const { data, error } = await client
                .from('user_privacy_settings')
                .select('read_receipts_enabled')
                .maybeSingle();

            if (error) {
                throw new Error(`GET_RECEIPT_SETTINGS_FAILED: ${error.message}`);
            }

            const row = data as { read_receipts_enabled?: boolean } | null;
            return row?.read_receipts_enabled ?? true;
        },

        async setReadReceiptsEnabled(enabled, accessToken) {
            const client = clientFactory(accessToken);

            const { data, error } = await client.rpc(
                'set_read_receipts_enabled',
                { p_enabled: enabled },
            );

            if (error) {
                throw new Error(
                    error.message ?? 'SET_RECEIPT_SETTINGS_FAILED',
                );
            }

            return Boolean(data);
        },

        /**
         * 聚合回执：按消息返回已读人数。
         * 1:1 会话计数退化为 0/1；群聊（本版本未启用）也只给计数。
         */
        async listMessageReceipts(conversationId, accessToken, options = {}) {
            const client = clientFactory(accessToken);

            const { data, error } = await client.rpc('get_message_receipts', {
                p_conversation_id: conversationId,
                p_after_seq: options.after_seq ?? 0,
                p_limit: options.limit ?? 100,
            });

            if (error) {
                throw new Error(
                    `LIST_RECEIPTS_FAILED: ${error.message ?? 'unknown'}`,
                );
            }

            const rows = Array.isArray(data) ? data : [];
            return rows.map((raw) => {
                const row = raw as Record<string, unknown>;
                return {
                    message_id: String(row.message_id),
                    message_seq: toSeq(row.message_seq),
                    read_count: toSeq(row.read_count),
                    member_count: toSeq(row.member_count),
                };
            });
        },
    };
}
