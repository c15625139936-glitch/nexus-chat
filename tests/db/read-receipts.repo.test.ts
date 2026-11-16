// Read Receipts Repo 单元测试
// 运行：npm run test -- tests/db/read-receipts.repo.test.ts
// 通过注入假 Supabase 客户端，覆盖 RPC 调用参数、结果归一化与错误分支。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    createReadReceiptsRepo,
    type ReadReceiptsClient,
} from '../../db/read-receipts.repo';

const CONVERSATION_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = '00000000-0000-0000-0000-00000000000a';
const MESSAGE_ID = '22222222-2222-2222-2222-222222222222';
const UPDATED_AT = '2026-11-16T12:00:00.000Z';

interface FakeResult {
    data: unknown;
    error: { message?: string } | null;
}

function createClientHarness() {
    const state: { rpcResult: FakeResult; settingsResult: FakeResult } = {
        rpcResult: { data: [], error: null },
        settingsResult: { data: null, error: null },
    };
    const calls = {
        rpc: [] as Array<{ fn: string; args: Record<string, unknown> }>,
        from: [] as string[],
        select: [] as string[],
        tokens: [] as string[],
    };

    const client: ReadReceiptsClient = {
        rpc(fn, args) {
            calls.rpc.push({ fn, args });
            return Promise.resolve(state.rpcResult);
        },
        from(table) {
            calls.from.push(table);
            return {
                select(columns) {
                    calls.select.push(columns);
                    const filter = Promise.resolve(
                        state.settingsResult,
                    ) as Promise<FakeResult> & {
                        maybeSingle(): Promise<FakeResult>;
                    };
                    filter.maybeSingle = () => Promise.resolve(state.settingsResult);
                    return filter;
                },
            };
        },
    };

    const repo = createReadReceiptsRepo((accessToken) => {
        calls.tokens.push(accessToken);
        return client;
    });

    return { repo, calls, state };
}

describe('ReadReceiptsRepo.markConversationRead', () => {
    it('调用 mark_conversation_read 并归一化返回行', async () => {
        const { repo, calls, state } = createClientHarness();
        state.rpcResult = {
            data: [{
                conversation_id: CONVERSATION_ID,
                user_id: USER_ID,
                last_read_seq: '7',
                updated_at: UPDATED_AT,
                receipts_enabled: true,
            }],
            error: null,
        };

        const result = await repo.markConversationRead(
            { conversationId: CONVERSATION_ID, lastReadSeq: 7 },
            'token-a',
        );

        assert.deepEqual(result, {
            receipt: {
                conversation_id: CONVERSATION_ID,
                user_id: USER_ID,
                last_read_seq: 7,
                updated_at: UPDATED_AT,
            },
            receipts_enabled: true,
        });
        assert.deepEqual(calls.tokens, ['token-a']);
        assert.deepEqual(calls.rpc, [{
            fn: 'mark_conversation_read',
            args: {
                p_conversation_id: CONVERSATION_ID,
                p_last_read_seq: 7,
            },
        }]);
    });

    it('opt-out 用户的 no-op 回执 → receipts_enabled=false', async () => {
        const { repo, state } = createClientHarness();
        state.rpcResult = {
            data: [{
                conversation_id: CONVERSATION_ID,
                user_id: USER_ID,
                last_read_seq: 0,
                updated_at: UPDATED_AT,
                receipts_enabled: false,
            }],
            error: null,
        };

        const result = await repo.markConversationRead(
            { conversationId: CONVERSATION_ID, lastReadSeq: 9 },
            'token',
        );

        assert.equal(result.receipts_enabled, false);
        assert.equal(result.receipt.last_read_seq, 0);
    });

    it('RPC 返回错误 → 抛出原始错误信息', async () => {
        const { repo, state } = createClientHarness();
        state.rpcResult = {
            data: null,
            error: { message: 'CONVERSATION_NOT_FOUND' },
        };

        await assert.rejects(
            repo.markConversationRead(
                { conversationId: CONVERSATION_ID, lastReadSeq: 1 },
                'token',
            ),
            /CONVERSATION_NOT_FOUND/,
        );
    });

    it('RPC 错误没有 message → MARK_READ_FAILED', async () => {
        const { repo, state } = createClientHarness();
        state.rpcResult = { data: null, error: {} };

        await assert.rejects(
            repo.markConversationRead(
                { conversationId: CONVERSATION_ID, lastReadSeq: 1 },
                'token',
            ),
            /MARK_READ_FAILED/,
        );
    });

    it('返回结果不含有效行 → MARK_READ_NO_ROW', async () => {
        const invalidResults = [[], null, { id: 'x' }];

        for (const data of invalidResults) {
            const { repo, state } = createClientHarness();
            state.rpcResult = { data, error: null };

            await assert.rejects(
                repo.markConversationRead(
                    { conversationId: CONVERSATION_ID, lastReadSeq: 1 },
                    'token',
                ),
                /MARK_READ_NO_ROW/,
            );
        }
    });
});

describe('ReadReceiptsRepo.syncReadState', () => {
    it('调用 sync_read_batch 并归一化双方水位线', async () => {
        const { repo, calls, state } = createClientHarness();
        state.rpcResult = {
            data: [{
                conversation_id: CONVERSATION_ID,
                own_last_read_seq: '8',
                peer_last_read_seq: '5',
            }],
            error: null,
        };

        const result = await repo.syncReadState(CONVERSATION_ID, 'token-a');

        assert.deepEqual(result, {
            my_last_read_seq: 8,
            peer_last_read_seq: 5,
        });
        assert.deepEqual(calls.rpc, [{
            fn: 'sync_read_batch',
            args: { p_conversation_ids: [CONVERSATION_ID] },
        }]);
    });

    it('空结果 / 非法水位线 → 0', async () => {
        const empty = createClientHarness();
        assert.deepEqual(
            await empty.repo.syncReadState(CONVERSATION_ID, 't'),
            { my_last_read_seq: 0, peer_last_read_seq: 0 },
        );

        const invalid = createClientHarness();
        invalid.state.rpcResult = {
            data: [{ own_last_read_seq: -3, peer_last_read_seq: 'oops' }],
            error: null,
        };
        assert.deepEqual(
            await invalid.repo.syncReadState(CONVERSATION_ID, 't'),
            { my_last_read_seq: 0, peer_last_read_seq: 0 },
        );
    });

    it('RPC 错误 → SYNC_READ_STATE_FAILED', async () => {
        const { repo, state } = createClientHarness();
        state.rpcResult = { data: null, error: { message: 'permission denied' } };

        await assert.rejects(
            repo.syncReadState(CONVERSATION_ID, 't'),
            /SYNC_READ_STATE_FAILED: permission denied/,
        );
    });
});

describe('ReadReceiptsRepo 隐私设置', () => {
    it('缺失设置行 → 默认开启', async () => {
        const { repo, calls } = createClientHarness();

        assert.equal(await repo.getReadReceiptsEnabled('token'), true);
        assert.deepEqual(calls.from, ['user_privacy_settings']);
        assert.deepEqual(calls.select, ['read_receipts_enabled']);
    });

    it('读取到关闭状态', async () => {
        const { repo, state } = createClientHarness();
        state.settingsResult = {
            data: { read_receipts_enabled: false },
            error: null,
        };

        assert.equal(await repo.getReadReceiptsEnabled('token'), false);
    });

    it('读取设置失败 → GET_RECEIPT_SETTINGS_FAILED', async () => {
        const { repo, state } = createClientHarness();
        state.settingsResult = { data: null, error: { message: 'boom' } };

        await assert.rejects(
            repo.getReadReceiptsEnabled('token'),
            /GET_RECEIPT_SETTINGS_FAILED: boom/,
        );
    });

    it('更新开关调用 RPC 并返回布尔值', async () => {
        const { repo, calls, state } = createClientHarness();
        state.rpcResult = { data: false, error: null };

        assert.equal(await repo.setReadReceiptsEnabled(false, 'token'), false);
        assert.deepEqual(calls.rpc, [{
            fn: 'set_read_receipts_enabled',
            args: { p_enabled: false },
        }]);
    });

    it('更新开关失败 → SET_RECEIPT_SETTINGS_FAILED', async () => {
        const { repo, state } = createClientHarness();
        state.rpcResult = { data: null, error: {} };

        await assert.rejects(
            repo.setReadReceiptsEnabled(true, 'token'),
            /SET_RECEIPT_SETTINGS_FAILED/,
        );
    });
});

describe('ReadReceiptsRepo.listMessageReceipts', () => {
    it('默认分页参数并归一化计数', async () => {
        const { repo, calls, state } = createClientHarness();
        state.rpcResult = {
            data: [{
                message_id: MESSAGE_ID,
                message_seq: '12',
                read_count: 1,
                member_count: '1',
            }],
            error: null,
        };

        const rows = await repo.listMessageReceipts(CONVERSATION_ID, 'token');

        assert.deepEqual(rows, [{
            message_id: MESSAGE_ID,
            message_seq: 12,
            read_count: 1,
            member_count: 1,
        }]);
        assert.deepEqual(calls.rpc, [{
            fn: 'get_message_receipts',
            args: {
                p_conversation_id: CONVERSATION_ID,
                p_after_seq: 0,
                p_limit: 100,
            },
        }]);
    });

    it('透传 after_seq / limit 并处理空结果', async () => {
        const { repo, calls, state } = createClientHarness();

        const rows = await repo.listMessageReceipts(CONVERSATION_ID, 'token', {
            after_seq: 30,
            limit: 20,
        });

        assert.deepEqual(rows, []);
        assert.deepEqual(calls.rpc[0].args, {
            p_conversation_id: CONVERSATION_ID,
            p_after_seq: 30,
            p_limit: 20,
        });
        assert.equal(state.rpcResult.error, null);
    });

    it('RPC 错误 → LIST_RECEIPTS_FAILED', async () => {
        const { repo, state } = createClientHarness();
        state.rpcResult = { data: null, error: { message: 'denied' } };

        await assert.rejects(
            repo.listMessageReceipts(CONVERSATION_ID, 't'),
            /LIST_RECEIPTS_FAILED: denied/,
        );
    });
});
