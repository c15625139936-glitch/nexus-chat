// Read Receipts API Controller 集成测试
// 运行：npm run test -- tests/api/read-receipts.controller.test.ts
// 覆盖：HTTP 状态码、ApiResult 结构、请求体校验、查询参数校验、错误映射。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createReadReceiptsController } from '../../services/read-receipts.controller';
import { ReadReceiptService } from '../../services/read-receipts';
import type {
    MarkConversationReadInput,
    ReadReceiptRepository,
} from '../../db/read-receipts.repo';

const USER_A = '00000000-0000-0000-0000-00000000000a';
const CONVERSATION_ID = '11111111-1111-1111-1111-111111111111';
const REQUEST_ID = 'req-read-receipt-1';
const UPDATED_AT = '2026-11-16T12:00:00.000Z';

function createHarness(overrides: Partial<ReadReceiptRepository> = {}) {
    const markCalls: MarkConversationReadInput[] = [];

    const repository: ReadReceiptRepository = {
        async markConversationRead(input) {
            markCalls.push(input);
            return {
                receipt: {
                    conversation_id: CONVERSATION_ID,
                    user_id: USER_A,
                    last_read_seq: input.lastReadSeq,
                    updated_at: UPDATED_AT,
                },
                receipts_enabled: true,
            };
        },
        async syncReadState() {
            return { my_last_read_seq: 7, peer_last_read_seq: 4 };
        },
        async getReadReceiptsEnabled() {
            return true;
        },
        async setReadReceiptsEnabled(enabled) {
            return enabled;
        },
        async listMessageReceipts() {
            return [{
                message_id: '22222222-2222-2222-2222-222222222222',
                message_seq: 3,
                read_count: 1,
                member_count: 1,
            }];
        },
        ...overrides,
    };

    const service = new ReadReceiptService({ repository });

    return {
        controller: createReadReceiptsController(service, REQUEST_ID),
        markCalls,
    };
}

describe('POST /conversations/[id]/read-receipts', () => {
    it('缺少 conversation id → 400 BAD_REQUEST', async () => {
        const { controller } = createHarness();

        const result = await controller.markRead(
            undefined,
            { last_read_seq: 1 },
            'token',
        );

        assert.equal(result.status, 400);
        assert.equal(result.body.ok, false);
        assert.equal(result.body.error?.code, 'BAD_REQUEST');
        assert.equal(result.body.error?.request_id, REQUEST_ID);
    });

    it('请求体不是对象 → 400 BAD_REQUEST', async () => {
        const { controller } = createHarness();

        for (const body of [null, [], 'text', 42]) {
            const result = await controller.markRead(
                CONVERSATION_ID,
                body,
                'token',
            );
            assert.equal(result.status, 400);
            assert.equal(result.body.error?.code, 'BAD_REQUEST');
            assert.match(result.body.error?.message ?? '', /JSON 对象/);
        }
    });

    it('缺少 last_read_seq → 400 BAD_REQUEST', async () => {
        const { controller } = createHarness();

        const result = await controller.markRead(CONVERSATION_ID, {}, 'token');

        assert.equal(result.status, 400);
        assert.equal(result.body.error?.message, '缺少 last_read_seq');
    });

    it('last_read_seq 非法 → 400 BAD_REQUEST', async () => {
        const { controller } = createHarness();
        const invalidValues = [-1, 1.5, '3', null, Number.NaN];

        for (const value of invalidValues) {
            const result = await controller.markRead(
                CONVERSATION_ID,
                { last_read_seq: value },
                'token',
            );
            assert.equal(result.status, 400);
            assert.equal(result.body.error?.code, 'BAD_REQUEST');
        }
    });

    it('合法请求 → 200 并返回回执', async () => {
        const { controller, markCalls } = createHarness();

        const result = await controller.markRead(
            CONVERSATION_ID,
            { last_read_seq: 9 },
            'token-a',
        );

        assert.equal(result.status, 200);
        assert.equal(result.body.ok, true);
        assert.equal(result.body.data?.receipt.last_read_seq, 9);
        assert.equal(result.body.data?.receipts_enabled, true);
        assert.deepEqual(markCalls, [{
            conversationId: CONVERSATION_ID,
            lastReadSeq: 9,
        }]);
    });

    it('服务层 NOT_FOUND → 404', async () => {
        const { controller } = createHarness({
            async markConversationRead() {
                throw new Error('CONVERSATION_NOT_FOUND');
            },
        });

        const result = await controller.markRead(
            CONVERSATION_ID,
            { last_read_seq: 1 },
            'token',
        );

        assert.equal(result.status, 404);
        assert.equal(result.body.error?.code, 'NOT_FOUND');
        assert.equal(result.body.error?.request_id, REQUEST_ID);
    });

    it('服务层未预期异常 → 500 INTERNAL_ERROR', async () => {
        const stubService = {
            async markRead() {
                throw new Error('boom');
            },
        } as unknown as ReadReceiptService;

        const controller = createReadReceiptsController(stubService, REQUEST_ID);
        const result = await controller.markRead(
            CONVERSATION_ID,
            { last_read_seq: 1 },
            'token',
        );

        assert.equal(result.status, 500);
        assert.equal(result.body.error?.code, 'INTERNAL_ERROR');
        assert.equal(result.body.error?.message, '已读回执处理失败');
    });
});

describe('GET /conversations/[id]/read-receipts', () => {
    it('合法请求 → 200 返回双方水位线', async () => {
        const { controller } = createHarness();

        const result = await controller.getReadState(CONVERSATION_ID, 'token');

        assert.equal(result.status, 200);
        assert.deepEqual(result.body.data, {
            my_last_read_seq: 7,
            peer_last_read_seq: 4,
        });
    });

    it('缺少 conversation id → 400 BAD_REQUEST', async () => {
        const { controller } = createHarness();

        const result = await controller.getReadState(undefined, 'token');

        assert.equal(result.status, 400);
        assert.equal(result.body.error?.code, 'BAD_REQUEST');
    });

    it('服务层 UNAUTHORIZED → 401', async () => {
        const { controller } = createHarness({
            async syncReadState() {
                throw new Error('NOT_AUTHENTICATED');
            },
        });

        const result = await controller.getReadState(CONVERSATION_ID, 'token');

        assert.equal(result.status, 401);
        assert.equal(result.body.error?.code, 'UNAUTHORIZED');
    });

    it('服务层未预期异常 → 500 INTERNAL_ERROR', async () => {
        const stubService = {
            async getReadState() {
                throw new Error('boom');
            },
        } as unknown as ReadReceiptService;

        const controller = createReadReceiptsController(stubService, REQUEST_ID);
        const result = await controller.getReadState(CONVERSATION_ID, 'token');

        assert.equal(result.status, 500);
        assert.equal(result.body.error?.code, 'INTERNAL_ERROR');
    });
});

describe('GET /conversations/[id]/receipts', () => {
    it('默认分页 → 200 返回聚合计数', async () => {
        const { controller } = createHarness();

        const result = await controller.listReceipts(CONVERSATION_ID, {}, 'token');

        assert.equal(result.status, 200);
        assert.equal(result.body.data?.items.length, 1);
        assert.equal(result.body.data?.items[0].read_count, 1);
    });

    it('非法分页参数 → 400 BAD_REQUEST', async () => {
        const { controller } = createHarness();

        const cases = [
            { after_seq: '-1' },
            { after_seq: 'x' },
            { limit: '0' },
            { limit: '201' },
            { limit: '2.5' },
        ];

        for (const query of cases) {
            const result = await controller.listReceipts(
                CONVERSATION_ID,
                query,
                'token',
            );
            assert.equal(result.status, 400, JSON.stringify(query));
            assert.equal(result.body.error?.code, 'BAD_REQUEST');
        }
    });

    it('缺少 conversation id → 400', async () => {
        const { controller } = createHarness();

        const result = await controller.listReceipts(undefined, {}, 'token');

        assert.equal(result.status, 400);
    });
});

describe('隐私设置接口', () => {
    it('GET → 200 返回开关', async () => {
        const { controller } = createHarness();

        const result = await controller.getSettings('token');

        assert.equal(result.status, 200);
        assert.deepEqual(result.body.data, { read_receipts_enabled: true });
    });

    it('PATCH 缺少字段 / 非布尔 → 400', async () => {
        const { controller } = createHarness();

        for (const body of [{}, { read_receipts_enabled: 'yes' }, null, []]) {
            const result = await controller.updateSettings(body, 'token');
            assert.equal(result.status, 400);
            assert.equal(result.body.error?.code, 'BAD_REQUEST');
        }
    });

    it('PATCH 合法 → 200 返回新值', async () => {
        const { controller } = createHarness();

        const result = await controller.updateSettings(
            { read_receipts_enabled: false },
            'token',
        );

        assert.equal(result.status, 200);
        assert.deepEqual(result.body.data, { read_receipts_enabled: false });
    });

    it('设置读写失败 → 401 / 500', async () => {
        const unauthorized = createHarness({
            async getReadReceiptsEnabled() {
                throw new Error('NOT_AUTHENTICATED');
            },
        });
        assert.equal(
            (await unauthorized.controller.getSettings('t')).status,
            401,
        );

        const broken = createHarness({
            async setReadReceiptsEnabled() {
                throw new Error('boom');
            },
        });
        assert.equal(
            (await broken.controller.updateSettings(
                { read_receipts_enabled: true },
                't',
            )).status,
            500,
        );
    });
});
