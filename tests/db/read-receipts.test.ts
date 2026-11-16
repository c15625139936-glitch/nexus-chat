// 已读回执数据库集成测试
// 运行：npm run test -- tests/db/read-receipts.test.ts（需要本地 Supabase：npm run db:start）
// 覆盖：表结构 / RLS 焊死 / mark_conversation_read / 批量与同步 RPC / 聚合计数 / 隐私开关。

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const DB_URL = process.env.TEST_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

// 每次运行使用独立用户，避免与其他测试文件（并行执行）互相干扰
const USER_A = randomUUID();
const USER_B = randomUUID();
const USER_C = randomUUID();

describe('已读回执（0006 + 0007）', () => {
    let pool: pg.Pool;
    let conversationId: string;

    async function seedUser(client: pg.PoolClient, id: string, name: string) {
        await client.query(
            `insert into auth.users (
                id, instance_id, aud, role, email, encrypted_password,
                email_confirmed_at, created_at, updated_at
             )
             values (
                $1, '00000000-0000-0000-0000-000000000000',
                'authenticated', 'authenticated', $2, '', now(), now(), now()
             )
             on conflict (id) do nothing`,
            [id, `${name.toLowerCase()}-${id.slice(0, 8)}@test.nexus`],
        );
        await client.query(
            `insert into public.users (id, name)
             values ($1, $2)
             on conflict (id) do nothing`,
            [id, name],
        );
    }

    async function withAuth<T>(
        userId: string,
        fn: (client: pg.PoolClient) => Promise<T>,
    ): Promise<T> {
        const client = await pool.connect();
        try {
            await client.query('set role authenticated');
            await client.query(
                `select set_config('request.jwt.claim.sub', $1, false)`,
                [userId],
            );
            return await fn(client);
        } finally {
            await client.query('discard all').catch(() => {});
            client.release();
        }
    }

    async function markRead(userId: string, seq: number) {
        return withAuth(userId, (client) => client.query(
            `select * from public.mark_conversation_read($1::uuid, $2::bigint)`,
            [conversationId, seq],
        ));
    }

    async function syncRead(userId: string, ids: string[] = [conversationId]) {
        return withAuth(userId, (client) => client.query(
            `select * from public.sync_read_batch($1::uuid[])`,
            [ids],
        ));
    }

    async function setEnabled(userId: string, enabled: boolean) {
        return withAuth(userId, (client) => client.query(
            `select public.set_read_receipts_enabled($1::boolean) as enabled`,
            [enabled],
        ));
    }

    before(async () => {
        pool = new Pool({ connectionString: DB_URL });

        const client = await pool.connect();
        try {
            await seedUser(client, USER_A, 'ReadA');
            await seedUser(client, USER_B, 'ReadB');
            await seedUser(client, USER_C, 'ReadC');

            await client.query('set role authenticated');
            await client.query(
                `select set_config('request.jwt.claim.sub', $1, false)`,
                [USER_A],
            );

            const { rows: conv } = await client.query(
                `select conversation_id
                 from public.create_private_conversation($1::uuid)`,
                [USER_B],
            );
            conversationId = conv[0].conversation_id;

            // 产生两条消息，让 conversations.last_seq = 2
            for (const seq of [1, 2]) {
                await client.query(
                    `select * from public.send_message(
                        $1::uuid, $2, $3,
                        'text', $4, null::uuid
                    )`,
                    [conversationId, `read-receipt-seed-${seq}`, `seed-hash-${seq}`, `hello ${seq}`],
                );
            }
        } finally {
            await client.query('discard all').catch(() => {});
            client.release();
        }
    });

    after(async () => {
        if (conversationId) {
            const client = await pool.connect();
            try {
                await client.query('begin');
                await client.query(
                    `alter table public.messages disable trigger trg_messages_deny_update`,
                );
                await client.query(
                    `alter table public.messages disable trigger trg_messages_deny_delete`,
                );
                await client.query(
                    `delete from public.conversations where id = $1`,
                    [conversationId],
                );
                await client.query(
                    `alter table public.messages enable trigger trg_messages_deny_update`,
                );
                await client.query(
                    `alter table public.messages enable trigger trg_messages_deny_delete`,
                );
                await client.query('commit');
                await client.query(
                    `delete from auth.users where id = any($1::uuid[])`,
                    [[USER_A, USER_B, USER_C]],
                );
            } finally {
                client.release();
            }
        }
        await pool.end();
    });

    describe('结构与 RLS 焊死', () => {
        it('read_receipts 启用 RLS 且 replica identity 为 full', async () => {
            const { rows } = await pool.query(
                `select relrowsecurity, relreplident
                 from pg_class
                 where oid = 'public.read_receipts'::regclass`,
            );
            assert.equal(rows.length, 1);
            assert.equal(rows[0].relrowsecurity, true);
            assert.equal(rows[0].relreplident, 'f');
        });

        it('user_privacy_settings 启用 RLS', async () => {
            const { rows } = await pool.query(
                `select relrowsecurity
                 from pg_class
                 where oid = 'public.user_privacy_settings'::regclass`,
            );
            assert.equal(rows[0].relrowsecurity, true);
        });
    });

    describe('mark_conversation_read', () => {
        it('未认证 → NOT_AUTHENTICATED', async () => {
            await assert.rejects(
                pool.query(
                    `select * from public.mark_conversation_read($1::uuid, 1)`,
                    [conversationId],
                ),
                /NOT_AUTHENTICATED/,
            );
        });

        it('负数水位线 → INVALID_READ_SEQ', async () => {
            await assert.rejects(markRead(USER_B, -1), /INVALID_READ_SEQ/);
        });

        it('非成员 → CONVERSATION_NOT_FOUND', async () => {
            await assert.rejects(
                markRead(USER_C, 1),
                /CONVERSATION_NOT_FOUND/,
            );
        });

        it('不存在的会话 → CONVERSATION_NOT_FOUND', async () => {
            await assert.rejects(
                withAuth(USER_A, (client) => client.query(
                    `select * from public.mark_conversation_read($1::uuid, 1)`,
                    [randomUUID()],
                )),
                /CONVERSATION_NOT_FOUND/,
            );
        });

        it('A 标记 0 → 创建一行水位线', async () => {
            const { rows } = await markRead(USER_A, 0);
            assert.equal(rows.length, 1);
            assert.equal(rows[0].conversation_id, conversationId);
            assert.equal(rows[0].user_id, USER_A);
            assert.equal(Number(rows[0].last_read_seq), 0);
            assert.equal(rows[0].receipts_enabled, true);
        });

        it('B 标记 2 → 水位线为 2', async () => {
            const { rows } = await markRead(USER_B, 2);
            assert.equal(rows.length, 1);
            assert.equal(rows[0].user_id, USER_B);
            assert.equal(Number(rows[0].last_read_seq), 2);
        });

        it('B 回退标记 0 → 水位线保持 2（单调不回退）', async () => {
            const { rows } = await markRead(USER_B, 0);
            assert.equal(Number(rows[0].last_read_seq), 2);
        });

        it('B 标记超过会话 last_seq → 夹紧到 2', async () => {
            const { rows } = await markRead(USER_B, 999);
            assert.equal(Number(rows[0].last_read_seq), 2);
        });
    });

    describe('批量与同步 RPC', () => {
        it('mark_read_batch 首次推进 changed=true，重复推进 changed=false', async () => {
            const first = await withAuth(USER_A, (client) => client.query(
                `select * from public.mark_read_batch($1::jsonb)`,
                [JSON.stringify([{ conversation_id: conversationId, last_read_seq: 1 }])],
            ));
            assert.equal(first.rows.length, 1);
            assert.equal(first.rows[0].changed, true);
            assert.equal(Number(first.rows[0].last_read_seq), 1);
            assert.deepEqual(
                [...first.rows[0].member_ids].sort(),
                [USER_A, USER_B].sort(),
            );

            const second = await withAuth(USER_A, (client) => client.query(
                `select * from public.mark_read_batch($1::jsonb)`,
                [JSON.stringify([{ conversation_id: conversationId, last_read_seq: 1 }])],
            ));
            assert.equal(second.rows[0].changed, false);
        });

        it('mark_read_batch 拒绝非法批次与非成员', async () => {
            await assert.rejects(
                withAuth(USER_A, (client) => client.query(
                    `select * from public.mark_read_batch($1::jsonb)`,
                    [JSON.stringify(
                        Array.from({ length: 51 }, () => ({
                            conversation_id: conversationId,
                            last_read_seq: 1,
                        })),
                    )],
                )),
                /READ_BATCH_SIZE_INVALID/,
            );

            await assert.rejects(
                withAuth(USER_C, (client) => client.query(
                    `select * from public.mark_read_batch($1::jsonb)`,
                    [JSON.stringify([{ conversation_id: conversationId, last_read_seq: 1 }])],
                )),
                /READ_BATCH_DENIED/,
            );
        });

        it('sync_read_batch 返回双方水位线', async () => {
            const { rows } = await syncRead(USER_A);
            assert.equal(rows.length, 1);
            assert.equal(Number(rows[0].own_last_read_seq), 1);
            assert.equal(Number(rows[0].peer_last_read_seq), 2);
        });

        it('sync_read_batch 拒绝非成员', async () => {
            await assert.rejects(
                syncRead(USER_C),
                /READ_SYNC_DENIED/,
            );
        });
    });

    describe('get_message_receipts 聚合计数', () => {
        it('A 查询自己的消息 → 只返回计数，不返回身份', async () => {
            const { rows } = await withAuth(USER_A, (client) => client.query(
                `select * from public.get_message_receipts($1::uuid, 0, 100)`,
                [conversationId],
            ));

            assert.equal(rows.length, 2);
            const columns = Object.keys(rows[0]);
            assert.deepEqual(columns.sort(), [
                'member_count',
                'message_id',
                'message_seq',
                'read_count',
            ]);
            for (const row of rows) {
                assert.equal(row.read_count, 1);
                assert.equal(row.member_count, 1);
            }
        });

        it('B 查询 → 没有自己发出的消息，返回空集', async () => {
            const { rows } = await withAuth(USER_B, (client) => client.query(
                `select * from public.get_message_receipts($1::uuid, 0, 100)`,
                [conversationId],
            ));
            assert.equal(rows.length, 0);
        });
    });

    describe('RLS：水位表对客户端完全不可见', () => {
        it('成员直接 SELECT read_receipts → permission denied', async () => {
            await assert.rejects(
                withAuth(USER_A, (client) => client.query(
                    `select * from public.read_receipts where conversation_id = $1`,
                    [conversationId],
                )),
                /permission denied/i,
            );
        });

        it('成员不能直接 INSERT / UPDATE（只允许 RPC）', async () => {
            await assert.rejects(
                withAuth(USER_B, (client) => client.query(
                    `insert into public.read_receipts
                        (conversation_id, user_id, last_read_seq)
                     values ($1, $2, 0)`,
                    [conversationId, USER_B],
                )),
                /permission denied/i,
            );

            await assert.rejects(
                withAuth(USER_B, (client) => client.query(
                    `update public.read_receipts
                     set last_read_seq = 0
                     where conversation_id = $1 and user_id = $2`,
                    [conversationId, USER_B],
                )),
                /permission denied/i,
            );
        });
    });

    describe('隐私开关与对等规则', () => {
        it('默认开启：设置表没有行', async () => {
            const { rows } = await withAuth(USER_A, (client) => client.query(
                `select * from public.user_privacy_settings`,
            ));
            assert.equal(rows.length, 0);
        });

        it('关闭回执 → 删除已有水位且上报变为 no-op', async () => {
            const off = await setEnabled(USER_A, false);
            assert.equal(off.rows[0].enabled, false);

            const own = await withAuth(USER_A, (client) => client.query(
                `select * from public.user_privacy_settings where user_id = $1`,
                [USER_A],
            ));
            assert.equal(own.rows.length, 1);
            assert.equal(own.rows[0].read_receipts_enabled, false);

            const watermark = await pool.query(
                `select * from public.read_receipts where user_id = $1`,
                [USER_A],
            );
            assert.equal(watermark.rows.length, 0);

            const marked = await markRead(USER_A, 2);
            assert.equal(marked.rows[0].receipts_enabled, false);
            assert.equal(Number(marked.rows[0].last_read_seq), 0);

            const synced = await syncRead(USER_A);
            assert.equal(Number(synced.rows[0].own_last_read_seq), 0);
            assert.equal(Number(synced.rows[0].peer_last_read_seq), 0);

            const receipts = await withAuth(USER_A, (client) => client.query(
                `select * from public.get_message_receipts($1::uuid, 0, 100)`,
                [conversationId],
            ));
            assert.equal(receipts.rows.length, 0);
        });

        it('重新开启 → 恢复上报能力', async () => {
            const on = await setEnabled(USER_A, true);
            assert.equal(on.rows[0].enabled, true);

            const marked = await markRead(USER_A, 2);
            assert.equal(marked.rows[0].receipts_enabled, true);
            assert.equal(Number(marked.rows[0].last_read_seq), 2);

            const receipts = await withAuth(USER_A, (client) => client.query(
                `select * from public.get_message_receipts($1::uuid, 0, 100)`,
                [conversationId],
            ));
            assert.equal(receipts.rows.length, 2);
        });

        it('对方关闭回执 → 本方 peer 水位线为 0', async () => {
            await setEnabled(USER_B, false);
            try {
                const { rows } = await syncRead(USER_A);
                assert.equal(Number(rows[0].peer_last_read_seq), 0);
            } finally {
                await setEnabled(USER_B, true);
            }
        });
    });
});
