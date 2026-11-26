// Nexus Chat — Read Receipts Service
// 职责（单一职责）：
//   1. 校验入参（conversationId / last_read_seq / 分页参数 / 开关值）
//   2. 编排回执的读写与隐私设置
//   3. 将仓储/RPC 错误映射为统一 ApiErrorCode
// 不关心 HTTP、React、Supabase 客户端；依赖通过构造函数注入，便于单测。

import type { ApiErrorCode } from '@/types/api';
import { createLogger } from './logger';

const log = createLogger('services/read-receipts');

import type {
    ListReceiptsOptions,
    MarkReadResult,
    MessageReceiptRow,
    ReadReceiptRepository,
} from '@/db/read-receipts.repo';

export type { MessageReceiptRow };

export class ReadReceiptServiceError extends Error {
    readonly code: ApiErrorCode;
    readonly internal?: unknown;

    constructor(code: ApiErrorCode, message: string, internal?: unknown) {
        super(message);
        this.name = 'ReadReceiptServiceError';
        this.code = code;
        this.internal = internal;
    }
}

export interface MarkReadInput {
    /** 客户端已读到的最大 seq；0 表示清空已读水位线 */
    last_read_seq: number;
}

export interface ReadState {
    /** 当前用户的已读水位线 */
    my_last_read_seq: number;
    /** 对方用户的已读水位线；无记录或对方关闭回执时为 0 */
    peer_last_read_seq: number;
}

export interface ReadReceiptSettings {
    read_receipts_enabled: boolean;
}

export interface ReadReceiptServiceDeps {
    repository: ReadReceiptRepository;
}

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertConversationId(conversationId: string): void {
    if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) {
        throw new ReadReceiptServiceError(
            'BAD_REQUEST',
            'conversationId 格式不合法',
        );
    }
}

function assertLastReadSeq(value: unknown): asserts value is number {
    if (
        typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value < 0
    ) {
        throw new ReadReceiptServiceError(
            'BAD_REQUEST',
            'last_read_seq 必须是非负整数',
        );
    }
}

function assertOptionalSeq(value: unknown, name: string): void {
    if (value === undefined) return;
    if (
        typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value < 0
    ) {
        throw new ReadReceiptServiceError(
            'BAD_REQUEST',
            `${name} 必须是非负整数`,
        );
    }
}

function assertLimit(value: unknown): void {
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 200) {
        throw new ReadReceiptServiceError(
            'BAD_REQUEST',
            'limit 必须是 1..200 的整数',
        );
    }
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class ReadReceiptService {
    private readonly deps: ReadReceiptServiceDeps;

    constructor(deps: ReadReceiptServiceDeps) {
        this.deps = deps;
    }

    /**
     * 标记当前用户已读到 `last_read_seq`。
     * 水位线由数据库保证单调递增，且不会超过会话的 last_seq；
     * 关闭回执的用户这次调用是 no-op，返回 receipts_enabled=false。
     *
     * @throws ReadReceiptServiceError BAD_REQUEST / UNAUTHORIZED / NOT_FOUND /
     *         DATA_INTEGRITY / INTERNAL_ERROR
     */
    async markRead(
        conversationId: string,
        input: MarkReadInput,
        accessToken: string,
    ): Promise<MarkReadResult> {
        assertConversationId(conversationId);

        const lastReadSeq = (input as { last_read_seq?: unknown } | undefined)
            ?.last_read_seq;
        assertLastReadSeq(lastReadSeq);

        try {
            return await this.deps.repository.markConversationRead(
                { conversationId, lastReadSeq },
                accessToken,
            );
        } catch (error) {
            throw this.mapRepositoryError(error, '保存已读回执失败');
        }
    }

    /**
     * 读取当前会话双方的水位线。
     * 发送方用 `peer_last_read_seq` 判断自己的消息是否已读；
     * 对等规则由数据库 RPC 保证（任一方关闭回执即为 0）。
     */
    async getReadState(
        conversationId: string,
        accessToken: string,
    ): Promise<ReadState> {
        assertConversationId(conversationId);

        try {
            return await this.deps.repository.syncReadState(
                conversationId,
                accessToken,
            );
        } catch (error) {
            throw this.mapRepositoryError(error, '查询已读回执失败');
        }
    }

    /** 读取本人的回执开关 */
    async getSettings(accessToken: string): Promise<ReadReceiptSettings> {
        try {
            const enabled = await this.deps.repository.getReadReceiptsEnabled(
                accessToken,
            );
            return { read_receipts_enabled: enabled };
        } catch (error) {
            throw this.mapRepositoryError(error, '读取隐私设置失败');
        }
    }

    /** 更新回执开关（关闭时服务端同时删除历史水位） */
    async updateSettings(
        enabled: unknown,
        accessToken: string,
    ): Promise<ReadReceiptSettings> {
        if (typeof enabled !== 'boolean') {
            throw new ReadReceiptServiceError(
                'BAD_REQUEST',
                'read_receipts_enabled 必须是布尔值',
            );
        }

        try {
            const next = await this.deps.repository.setReadReceiptsEnabled(
                enabled,
                accessToken,
            );
            return { read_receipts_enabled: next };
        } catch (error) {
            throw this.mapRepositoryError(error, '更新隐私设置失败');
        }
    }

    /** 查询「我发出的消息」的聚合已读计数 */
    async listReceipts(
        conversationId: string,
        input: ListReceiptsOptions,
        accessToken: string,
    ): Promise<{ items: MessageReceiptRow[] }> {
        assertConversationId(conversationId);
        assertOptionalSeq(input?.after_seq, 'after_seq');
        assertLimit(input?.limit);

        try {
            const items = await this.deps.repository.listMessageReceipts(
                conversationId,
                accessToken,
                input,
            );
            return { items };
        } catch (error) {
            throw this.mapRepositoryError(error, '查询已读回执失败');
        }
    }

    private mapRepositoryError(
        error: unknown,
        fallbackMessage: string,
    ): ReadReceiptServiceError {
        if (error instanceof ReadReceiptServiceError) return error;

        const message = messageOf(error);

        if (message.includes('NOT_AUTHENTICATED')) {
            return new ReadReceiptServiceError('UNAUTHORIZED', '未认证');
        }
        if (message.includes('CONVERSATION_NOT_FOUND')) {
            return new ReadReceiptServiceError('NOT_FOUND', '会话不存在');
        }
        if (message.includes('READ_BATCH_DENIED') || message.includes('READ_SYNC_DENIED')) {
            return new ReadReceiptServiceError('NOT_FOUND', '会话不存在');
        }
        if (message.includes('INVALID_READ_SEQ') || message.includes('INVALID_SETTING')) {
            return new ReadReceiptServiceError(
                'BAD_REQUEST',
                '已读回执参数不合法',
            );
        }
        if (message.includes('MARK_READ_NO_ROW')) {
            return new ReadReceiptServiceError(
                'DATA_INTEGRITY',
                '已读回执写入异常',
            );
        }

                const rawErr = error instanceof Error ? error : undefined;
        log.error('readReceiptService:unexpected', {
            code: 'INTERNAL_ERROR',
            reason: message,
            stack: rawErr?.stack ?? null,
        });
        return new ReadReceiptServiceError(
            'INTERNAL_ERROR',
            fallbackMessage,
            error,
        );
    }
}
