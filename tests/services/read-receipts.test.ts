// ReadReceiptService 单元测试
// 运行：npm run test -- tests/services/read-receipts.test.ts
// 目标：覆盖参数校验、依赖编排、全部错误映射与默认值降级。

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
    ReadReceiptService,
    ReadReceiptServiceError,
} from '../../services/read-receipts';
import type {
    MarkConversationReadInput,
    MarkReadResult,
    ReadReceiptRepository,
} from '../../db/read-receipts.repo';
import type { ApiErrorCode } from '../../types/api';

const USER_A = '00000000-0000-0000-0000-00000000000a';
const CONVERSATION_ID = '11111111-1111-1111-1111-111111111111';
const UPDATED_AT = '2026-11-16T12:00:00.000Z';
const MESSAGE_ID = '22222222-2222-2222-2222-222222222222';

interface MarkCall {
    input: MarkConversationReadInput;
    accessToken: string;
}

function markResult(lastReadSeq: number, enabled = true): MarkReadResult {
    return {
        receipt: {
            conversation_id: CONVERSATION_ID,
            user_id: USER_A,
            last_read_seq: lastReadSeq,
            updated_at: UPDATED_AT,
        },
        receipts_enabled: enabled,
    };
}

/**
 * 创建假仓储；默认 mark 回显入参、sync 返回 0/0、设置默认开启。
 * 通过 overrides 注入错误/自定义返回值。
 */
function createHarness(overrides: Partial<ReadReceiptRepository> = {}) {
    const markCalls: MarkCall[] = [];
    const syncCalls: string[] = [];
    const listCalls: Array<{ conversationId: string; after?: number; limit?: number }> = [];

    const repository: ReadReceiptRepository = {
        async markConversationRead(input, accessToken) {
            markCalls.push({ input, accessToken });
            return markResult(input.lastReadSeq);
        },
        async syncReadState(conversationId) {
            syncCalls.push(conversationId);
            return { my_last_read_seq: 0, peer_last_read_seq: 0 };
        },
        async getReadReceiptsEnabled() {
            return true;
        },
        async setReadReceiptsEnabled(enabled) {
            return enabled;
        },
        async listMessageReceipts(conversationId, _token, options = {}) {
            listCalls.push({
                conversationId,
                after: options.after_seq,
                limit: options.limit,
            });
            return [];
        },
        ...overrides,
    };

    return {
        service: new ReadReceiptService({ repository }),
        markCalls,
        syncCalls,
        listCalls,
    };
}

async function expectServiceError(
    operation: Promise<unknown>,
    expectedCode: ApiErrorCode,
): Promise<ReadReceiptServiceError> {
    let captured: ReadReceiptServiceError | null = null;

    await assert.rejects(operation, (error: unknown) => {
        assert.ok(
            error instanceof ReadReceiptServiceError,
            `期望 ReadReceiptServiceError，实际：${String(error)}`,
        );
        assert.equal(error.code, expectedCode);
        captured = error;
        return true;
    });

    return captured as unknown as ReadReceiptServiceError;
}

describe('ReadReceiptService.markRead', () => {
    it('合法入参 → 调用仓储并返回回执', async () => {
        const harness = createHarness();

        const result = await harness.service.markRead(
            CONVERSATION_ID,
            { last_read_seq: 12 },
            'token-a',
        );

        assert.equal(result.receipt.last_read_seq, 12);
        assert.equal(result.receipts_enabled, true);
        assert.deepEqual(harness.markCalls, [{
            input: { conversationId: CONVERSATION_ID, lastReadSeq: 12 },
            accessToken: 'token-a',
        }]);
    });

    it('opt-out 用户 → receipts_enabled=false 透传', async () => {
        const harness = createHarness({
            async markConversationRead() {
                return markResult(0, false);
            },
        });

        const result = await harness.service.markRead(
            CONVERSATION_ID,
            { last_read_seq: 3 },
            'token',
        );

        assert.equal(result.receipts_enabled, false);
        assert.equal(result.receipt.last_read_seq, 0);
    });

    it('允许 last_read_seq = 0（清空已读水位线）', async () => {
        const harness = createHarness();

        const result = await harness.service.markRead(
            CONVERSATION_ID,
            { last_read_seq: 0 },
            'token-a',
        );

        assert.equal(result.receipt.last_read_seq, 0);
        assert.equal(harness.markCalls.length, 1);
    });

    it('conversationId 非 UUID → BAD_REQUEST 且不调用仓储', async () => {
        const harness = createHarness();

        await expectServiceError(
            harness.service.markRead('not-a-uuid', { last_read_seq: 1 }, 't'),
            'BAD_REQUEST',
        );
        await expectServiceError(
            harness.service.markRead('', { last_read_seq: 1 }, 't'),
            'BAD_REQUEST',
        );

        assert.equal(harness.markCalls.length, 0);
    });

    it('last_read_seq 非法 → BAD_REQUEST', async () => {
        const harness = createHarness();
        const invalidValues = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null];

        for (const value of invalidValues) {
            await expectServiceError(
                harness.service.markRead(
                    CONVERSATION_ID,
                    { last_read_seq: value as unknown as number },
                    't',
                ),
                'BAD_REQUEST',
            );
        }

        assert.equal(harness.markCalls.length, 0);
    });

    it('last_read_seq 超过安全整数范围 → BAD_REQUEST', async () => {
        const harness = createHarness();

        await expectServiceError(
            harness.service.markRead(
                CONVERSATION_ID,
                { last_read_seq: Number.MAX_SAFE_INTEGER + 1 },
                't',
            ),
            'BAD_REQUEST',
        );
    });

    it('RPC NOT_AUTHENTICATED → UNAUTHORIZED', async () => {
        const harness = createHarness({
            async markConversationRead() {
                throw new Error('NOT_AUTHENTICATED');
            },
        });

        await expectServiceError(
            harness.service.markRead(CONVERSATION_ID, { last_read_seq: 1 }, 't'),
            'UNAUTHORIZED',
        );
    });

    it('RPC CONVERSATION_NOT_FOUND → NOT_FOUND', async () => {
        const harness = createHarness({
            async markConversationRead() {
                throw new Error('CONVERSATION_NOT_FOUND');
            },
        });

        await expectServiceError(
            harness.service.markRead(CONVERSATION_ID, { last_read_seq: 1 }, 't'),
            'NOT_FOUND',
        );
    });

    it('RPC READ_BATCH_DENIED → NOT_FOUND（越权伪装）', async () => {
        const harness = createHarness({
            async markConversationRead() {
                throw new Error('READ_BATCH_DENIED');
            },
        });

        await expectServiceError(
            harness.service.markRead(CONVERSATION_ID, { last_read_seq: 1 }, 't'),
            'NOT_FOUND',
        );
    });

    it('RPC INVALID_READ_SEQ → BAD_REQUEST', async () => {
        const harness = createHarness({
            async markConversationRead() {
                throw new Error('INVALID_READ_SEQ');
            },
        });

        await expectServiceError(
            harness.service.markRead(CONVERSATION_ID, { last_read_seq: 1 }, 't'),
            'BAD_REQUEST',
        );
    });

    it('RPC 无返回行 → DATA_INTEGRITY', async () => {
        const harness = createHarness({
            async markConversationRead() {
                throw new Error('MARK_READ_NO_ROW');
            },
        });

        await expectServiceError(
            harness.service.markRead(CONVERSATION_ID, { last_read_seq: 1 }, 't'),
            'DATA_INTEGRITY',
        );
    });

    it('未知仓储错误 → INTERNAL_ERROR 并记录日志', async () => {
        const errorLog = mock.method(console, 'error', () => {});
        const harness = createHarness({
            async markConversationRead() {
                throw new Error('SOMETHING_BROKEN');
            },
        });

        try {
            const error = await expectServiceError(
                harness.service.markRead(CONVERSATION_ID, { last_read_seq: 1 }, 't'),
                'INTERNAL_ERROR',
            );
            assert.equal(error.message, '保存已读回执失败');
            assert.equal(errorLog.mock.callCount(), 1);
        } finally {
            errorLog.mock.restore();
        }
    });

    it('非 Error 抛出值也能被映射', async () => {
        const harness = createHarness({
            async markConversationRead() {
                throw 'CONVERSATION_NOT_FOUND';
            },
        });

        await expectServiceError(
            harness.service.markRead(CONVERSATION_ID, { last_read_seq: 1 }, 't'),
            'NOT_FOUND',
        );
    });
});

describe('ReadReceiptService.getReadState', () => {
    it('返回自己与对方的水位线', async () => {
        const harness = createHarness({
            async syncReadState() {
                return { my_last_read_seq: 8, peer_last_read_seq: 5 };
            },
        });

        const state = await harness.service.getReadState(CONVERSATION_ID, 'token-a');

        assert.deepEqual(state, { my_last_read_seq: 8, peer_last_read_seq: 5 });
    });

    it('没有任何回执 → 双方均为 0', async () => {
        const harness = createHarness();

        const state = await harness.service.getReadState(CONVERSATION_ID, 'token-a');

        assert.deepEqual(state, { my_last_read_seq: 0, peer_last_read_seq: 0 });
        assert.deepEqual(harness.syncCalls, [CONVERSATION_ID]);
    });

    it('conversationId 非法 → BAD_REQUEST 且不调用仓储', async () => {
        const harness = createHarness();

        await expectServiceError(
            harness.service.getReadState('bad-id', 't'),
            'BAD_REQUEST',
        );
        assert.equal(harness.syncCalls.length, 0);
    });

    it('仓储查询失败（NOT_AUTHENTICATED）→ UNAUTHORIZED', async () => {
        const harness = createHarness({
            async syncReadState() {
                throw new Error('NOT_AUTHENTICATED');
            },
        });

        await expectServiceError(
            harness.service.getReadState(CONVERSATION_ID, 't'),
            'UNAUTHORIZED',
        );
    });

    it('仓储查询失败（未知原因）→ INTERNAL_ERROR', async () => {
        const errorLog = mock.method(console, 'error', () => {});
        const harness = createHarness({
            async syncReadState() {
                throw new Error('SYNC_READ_STATE_FAILED: boom');
            },
        });

        try {
            await expectServiceError(
                harness.service.getReadState(CONVERSATION_ID, 't'),
                'INTERNAL_ERROR',
            );
        } finally {
            errorLog.mock.restore();
        }
    });
});

describe('ReadReceiptService 隐私设置', () => {
    it('读取设置 → 返回布尔值', async () => {
        const harness = createHarness();

        assert.deepEqual(
            await harness.service.getSettings('token'),
            { read_receipts_enabled: true },
        );
    });

    it('更新设置要求布尔值 → 非布尔 BAD_REQUEST', async () => {
        const harness = createHarness();

        for (const value of ['true', 1, null, undefined]) {
            await expectServiceError(
                harness.service.updateSettings(value, 'token'),
                'BAD_REQUEST',
            );
        }
    });

    it('更新设置为关闭 → 透传仓储结果', async () => {
        const harness = createHarness({
            async setReadReceiptsEnabled() {
                return false;
            },
        });

        assert.deepEqual(
            await harness.service.updateSettings(false, 'token'),
            { read_receipts_enabled: false },
        );
    });

    it('读取/更新设置失败 → INTERNAL_ERROR', async () => {
        const errorLog = mock.method(console, 'error', () => {});
        try {
            const readFail = createHarness({
                async getReadReceiptsEnabled() {
                    throw new Error('GET_RECEIPT_SETTINGS_FAILED: boom');
                },
            });
            await expectServiceError(
                readFail.service.getSettings('token'),
                'INTERNAL_ERROR',
            );

            const writeFail = createHarness({
                async setReadReceiptsEnabled() {
                    throw new Error('SET_RECEIPT_SETTINGS_FAILED: boom');
                },
            });
            await expectServiceError(
                writeFail.service.updateSettings(true, 'token'),
                'INTERNAL_ERROR',
            );
        } finally {
            errorLog.mock.restore();
        }
    });

    it('RPC INVALID_SETTING → BAD_REQUEST', async () => {
        const harness = createHarness({
            async setReadReceiptsEnabled() {
                throw new Error('INVALID_SETTING');
            },
        });

        await expectServiceError(
            harness.service.updateSettings(true, 'token'),
            'BAD_REQUEST',
        );
    });
});

describe('ReadReceiptService.listReceipts', () => {
    it('合法分页参数 → 透传仓储', async () => {
        const harness = createHarness();

        const result = await harness.service.listReceipts(
            CONVERSATION_ID,
            { after_seq: 2, limit: 50 },
            'token',
        );

        assert.deepEqual(result.items, []);
        assert.deepEqual(harness.listCalls, [{
            conversationId: CONVERSATION_ID,
            after: 2,
            limit: 50,
        }]);
    });

    it('仓储返回聚合行 → 原样透出', async () => {
        const service = new ReadReceiptService({
            repository: {
                async markConversationRead() {
                    throw new Error('not used');
                },
                async syncReadState() {
                    return { my_last_read_seq: 0, peer_last_read_seq: 0 };
                },
                async getReadReceiptsEnabled() {
                    return true;
                },
                async setReadReceiptsEnabled(enabled) {
                    return enabled;
                },
                async listMessageReceipts() {
                    return [{
                        message_id: MESSAGE_ID,
                        message_seq: 3,
                        read_count: 1,
                        member_count: 1,
                    }];
                },
            },
        });

        const result = await service.listReceipts(CONVERSATION_ID, {}, 'token');

        assert.deepEqual(result.items, [{
            message_id: MESSAGE_ID,
            message_seq: 3,
            read_count: 1,
            member_count: 1,
        }]);
    });

    it('分页参数非法 → BAD_REQUEST', async () => {
        const harness = createHarness();

        await expectServiceError(
            harness.service.listReceipts(CONVERSATION_ID, { after_seq: -1 }, 't'),
            'BAD_REQUEST',
        );
        await expectServiceError(
            harness.service.listReceipts(CONVERSATION_ID, { limit: 0 }, 't'),
            'BAD_REQUEST',
        );
        await expectServiceError(
            harness.service.listReceipts(CONVERSATION_ID, { limit: 201 }, 't'),
            'BAD_REQUEST',
        );
        await expectServiceError(
            harness.service.listReceipts(CONVERSATION_ID, { limit: 1.5 }, 't'),
            'BAD_REQUEST',
        );

        assert.equal(harness.listCalls.length, 0);
    });

    it('会话 ID 非法 → BAD_REQUEST', async () => {
        const harness = createHarness();

        await expectServiceError(
            harness.service.listReceipts('nope', {}, 't'),
            'BAD_REQUEST',
        );
    });

    it('仓储失败 → INTERNAL_ERROR', async () => {
        const errorLog = mock.method(console, 'error', () => {});
        const harness = createHarness({
            async listMessageReceipts() {
                throw new Error('LIST_RECEIPTS_FAILED: boom');
            },
        });

        try {
            await expectServiceError(
                harness.service.listReceipts(CONVERSATION_ID, {}, 't'),
                'INTERNAL_ERROR',
            );
        } finally {
            errorLog.mock.restore();
        }
    });
});
