// Nexus Chat — Read Receipts HTTP Controller
// 职责：把「HTTP 语义」（状态码 / ApiResult 包装 / 请求体形状校验）
// 从 Next.js Route Handler 中剥离出来，使其可以脱离 Next 运行时做集成测试。
// 业务规则全部委托给 ReadReceiptService。

import { err, httpStatusFor, ok } from '@/services/api/result';
import {
    ReadReceiptServiceError,
    type MessageReceiptRow,
    type ReadReceiptService,
    type ReadReceiptSettings,
    type ReadState,
} from '@/services/read-receipts';
import type { MarkReadResult } from '@/db/read-receipts.repo';
import type { ApiErrorCode, ApiResult } from '@/types/api';

export interface HttpResult<T> {
    status: number;
    body: ApiResult<T>;
}

type ParseResult<T> =
    | { ok: true; value: T }
    | { ok: false; message: string };

/** 校验 POST /read-receipts 的请求体形状 */
function parseMarkReadBody(rawBody: unknown): ParseResult<number> {
    if (
        typeof rawBody !== 'object'
        || rawBody === null
        || Array.isArray(rawBody)
    ) {
        return { ok: false, message: '请求体必须是 JSON 对象' };
    }

    const value = (rawBody as Record<string, unknown>).last_read_seq;
    if (value === undefined) {
        return { ok: false, message: '缺少 last_read_seq' };
    }
    if (
        typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value < 0
    ) {
        return { ok: false, message: 'last_read_seq 必须是非负整数' };
    }

    return { ok: true, value };
}

/** 校验 PATCH /users/me/privacy 的请求体形状 */
function parsePrivacyBody(rawBody: unknown): ParseResult<boolean> {
    if (
        typeof rawBody !== 'object'
        || rawBody === null
        || Array.isArray(rawBody)
    ) {
        return { ok: false, message: '请求体必须是 JSON 对象' };
    }

    const value = (rawBody as Record<string, unknown>).read_receipts_enabled;
    if (value === undefined) {
        return { ok: false, message: '缺少 read_receipts_enabled' };
    }
    if (typeof value !== 'boolean') {
        return { ok: false, message: 'read_receipts_enabled 必须是布尔值' };
    }

    return { ok: true, value };
}

/** 从查询字符串解析整数参数；缺省/非法分别处理 */
function parseQueryInt(
    raw: string | null,
    name: string,
    min: number,
    max: number,
    fallback: number,
): ParseResult<number> {
    if (raw === null) return { ok: true, value: fallback };

    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
        return { ok: false, message: `${name} 必须是 ${min}..${max} 的整数` };
    }
    return { ok: true, value };
}

export class ReadReceiptsController {
    private readonly service: ReadReceiptService;
    private readonly requestId: string;

    constructor(service: ReadReceiptService, requestId: string) {
        this.service = service;
        this.requestId = requestId;
    }

    /** POST /api/v1/conversations/[id]/read-receipts */
    async markRead(
        conversationId: string | undefined,
        rawBody: unknown,
        accessToken: string,
    ): Promise<HttpResult<MarkReadResult>> {
        if (!conversationId) {
            return this.failure('BAD_REQUEST', '缺少 conversation id');
        }

        const parsed = parseMarkReadBody(rawBody);
        if (!parsed.ok) {
            return this.failure('BAD_REQUEST', parsed.message);
        }

        try {
            const result = await this.service.markRead(
                conversationId,
                { last_read_seq: parsed.value },
                accessToken,
            );
            return this.success(result);
        } catch (error) {
            return this.mapError(error);
        }
    }

    /** GET /api/v1/conversations/[id]/read-receipts */
    async getReadState(
        conversationId: string | undefined,
        accessToken: string,
    ): Promise<HttpResult<ReadState>> {
        if (!conversationId) {
            return this.failure('BAD_REQUEST', '缺少 conversation id');
        }

        try {
            const state = await this.service.getReadState(
                conversationId,
                accessToken,
            );
            return this.success(state);
        } catch (error) {
            return this.mapError(error);
        }
    }

    /** GET /api/v1/conversations/[id]/receipts?after_seq=&limit= */
    async listReceipts(
        conversationId: string | undefined,
        query: { after_seq?: string | null; limit?: string | null },
        accessToken: string,
    ): Promise<HttpResult<{ items: MessageReceiptRow[] }>> {
        if (!conversationId) {
            return this.failure('BAD_REQUEST', '缺少 conversation id');
        }

        const afterSeq = parseQueryInt(
            query?.after_seq ?? null,
            'after_seq',
            0,
            Number.MAX_SAFE_INTEGER,
            0,
        );
        if (!afterSeq.ok) return this.failure('BAD_REQUEST', afterSeq.message);

        const limit = parseQueryInt(query?.limit ?? null, 'limit', 1, 200, 100);
        if (!limit.ok) return this.failure('BAD_REQUEST', limit.message);

        try {
            const result = await this.service.listReceipts(
                conversationId,
                { after_seq: afterSeq.value, limit: limit.value },
                accessToken,
            );
            return this.success(result);
        } catch (error) {
            return this.mapError(error);
        }
    }

    /** GET /api/v1/users/me/privacy */
    async getSettings(
        accessToken: string,
    ): Promise<HttpResult<ReadReceiptSettings>> {
        try {
            return this.success(await this.service.getSettings(accessToken));
        } catch (error) {
            return this.mapError(error);
        }
    }

    /** PATCH /api/v1/users/me/privacy */
    async updateSettings(
        rawBody: unknown,
        accessToken: string,
    ): Promise<HttpResult<ReadReceiptSettings>> {
        const parsed = parsePrivacyBody(rawBody);
        if (!parsed.ok) {
            return this.failure('BAD_REQUEST', parsed.message);
        }

        try {
            return this.success(
                await this.service.updateSettings(parsed.value, accessToken),
            );
        } catch (error) {
            return this.mapError(error);
        }
    }

    private success<T>(data: T): HttpResult<T> {
        return { status: 200, body: ok(data) };
    }

    private failure(
        code: ApiErrorCode,
        message: string,
        internal?: unknown,
    ): HttpResult<never> {
        return {
            status: httpStatusFor(code),
            body: err(code, message, this.requestId, internal),
        };
    }

    private mapError(error: unknown): HttpResult<never> {
        if (error instanceof ReadReceiptServiceError) {
            return this.failure(error.code, error.message, error.internal);
        }
        return this.failure('INTERNAL_ERROR', '已读回执处理失败', error);
    }
}

/** 工厂：Route Handler 每次请求创建一个轻量 controller */
export function createReadReceiptsController(
    service: ReadReceiptService,
    requestId: string,
): ReadReceiptsController {
    return new ReadReceiptsController(service, requestId);
}
