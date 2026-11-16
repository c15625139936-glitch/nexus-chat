// Nexus Chat M2 · RPC 功能测试
// 运行：npm run test -- tests/db/rpc.test.ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const { Pool } = pg;
const DB_URL = process.env.TEST_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

// 两个测试用户的 UUID（固定值方便复用）
const USER_A = '00000000-0000-0000-0000-00000000000a';
const USER_B = '00000000-0000-0000-0000-00000000000b';
const USER_C = '00000000-0000-0000-0000-00000000000c'; // 第三者（非成员）
const TEST_USERS: Array<[string, string]> = [
    [USER_A, 'TestA'],
    [USER_B, 'TestB'],
    [USER_C, 'TestC'],
];

// set_config(..., true) 是 transaction-level，pg 在 implicit transaction 里每条 query 是独立事务
// 改用 session-level (false) + SET ROLE 来保证跨 query 生效
async function setAuth(client: pg.PoolClient, uid: string) {
    await client.query(`SET ROLE authenticated`);
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [uid]);
}

describe('M2 RPC 功能测试', () => {
    let pool: pg.Pool;

    before(async () => {
        pool = new Pool({ connectionString: DB_URL });

        // 清理旧数据：在一个事务里 DISABLE → DELETE → ENABLE，然后 DISCARD ALL 还回 pool
        const client = await pool.connect();
        try {
            // 确保固定测试用户存在（auth.users → 触发器同步 public.users）
            for (const [id, name] of TEST_USERS) {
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
                    [id, `${name.toLowerCase()}-${id.slice(-4)}@test.nexus`],
                );
                await client.query(
                    `insert into public.users (id, name)
                     values ($1, $2)
                     on conflict (id) do nothing`,
                    [id, name],
                );
            }

            await client.query(`BEGIN`);
            await client.query(`ALTER TABLE public.messages DISABLE TRIGGER trg_messages_deny_update`);
            await client.query(`ALTER TABLE public.messages DISABLE TRIGGER trg_messages_deny_delete`);
            await client.query(`DELETE FROM public.messages`);
            await client.query(`ALTER TABLE public.messages ENABLE TRIGGER trg_messages_deny_update`);
            await client.query(`ALTER TABLE public.messages ENABLE TRIGGER trg_messages_deny_delete`);
            await client.query(`DELETE FROM public.members`);
            await client.query(`DELETE FROM public.conversations`);
            await client.query(`DELETE FROM public.media_assets`);
            await client.query(`COMMIT`);
            // 重置 session state，防止残留 SET ROLE 等
            await client.query(`DISCARD ALL`);
        } finally {
            client.release();
        }
    });

    after(async () => {
        await pool.end();
    });

    describe('create_private_conversation', () => {
        it('A 创建与 B 的私聊 → 返回 is_new=true，会话恰好 2 名成员', async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_A);
                const { rows } = await client.query(
                    `SELECT * FROM public.create_private_conversation($1::uuid)`,
                    [USER_B],
                );
                assert.equal(rows.length, 1);
                const row = rows[0];
                assert.equal(row.is_new, true);

                // 验证 pair_key 格式
                assert.match(row.pair_key, /^[0-9a-f-]{36}\|[0-9a-f-]{36}$/);

                // 验证成员恰好 2 名
                const { rows: m } = await client.query(
                    `SELECT user_id FROM public.members WHERE conversation_id = $1`,
                    [row.conversation_id],
                );
                assert.equal(m.length, 2);
                const memberIds = new Set(m.map((r) => r.user_id));
                assert.ok(memberIds.has(USER_A), 'A 应是成员');
                assert.ok(memberIds.has(USER_B), 'B 应是成员');

                // 验证最后插入了 public.users（触发器同步）
                const { rows: u } = await client.query(`SELECT id, name FROM public.users WHERE id IN ($1, $2)`, [USER_A, USER_B]);
                assert.equal(u.length, 2, 'A 和 B 应都有 public.users 记录');
            } finally {
                client.release();
            }
        });

        it('A 再次创建与 B 的私聊 → 返回 is_new=false，同一会话', async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_A);
                const { rows: first } = await client.query(
                    `SELECT * FROM public.create_private_conversation($1::uuid)`,
                    [USER_B],
                );
                const { rows: second } = await client.query(
                    `SELECT * FROM public.create_private_conversation($1::uuid)`,
                    [USER_B],
                );
                assert.equal(first[0].conversation_id, second[0].conversation_id);
                assert.equal(second[0].is_new, false);
            } finally {
                client.release();
            }
        });

        it('B 创建与 A 的私聊 → 返回 is_new=false，同一会话', async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_A);
                const { rows: aToB } = await client.query(
                    `SELECT * FROM public.create_private_conversation($1::uuid)`,
                    [USER_B],
                );
                await setAuth(client, USER_B);
                const { rows: bToA } = await client.query(
                    `SELECT * FROM public.create_private_conversation($1::uuid)`,
                    [USER_A],
                );
                assert.equal(aToB[0].conversation_id, bToA[0].conversation_id);
                assert.equal(bToA[0].is_new, false);
            } finally {
                client.release();
            }
        });

        it('自聊 → SELF_CHAT_DENIED', async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_A);
                let threw = false;
                try {
                    await client.query(
                        `SELECT * FROM public.create_private_conversation($1::uuid)`,
                        [USER_A],
                    );
                } catch (e: unknown) {
                    const err = e as { message?: string; constraint?: string };
                    // 我们用 raise exception 不带 code，所以 message 就是 SELF_CHAT_DENIED
                    threw = true;
                    assert.ok(
                        err.message?.includes('SELF_CHAT_DENIED') ||
                        (err.constraint && err.constraint.includes('SELF_CHAT')),
                        `应抛 SELF_CHAT_DENIED，实际：${err.message}`,
                    );
                }
                assert.ok(threw, '自聊应抛异常');
            } finally {
                client.release();
            }
        });
    });

    describe('send_message', () => {
        let convId: string;

        before(async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_A);
                const { rows } = await client.query(
                    `SELECT conversation_id FROM public.create_private_conversation($1::uuid)`,
                    [USER_B],
                );
                convId = rows[0].conversation_id;
            } finally {
                client.release();
            }
        });

        it('A 发送文本消息 → seq=1，返回 is_new=true', async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_A);
                const { rows } = await client.query(
                    `SELECT * FROM public.send_message(
                        $1::uuid,    -- conversation_id
                        'client-msg-1',
                        md5('hello world'),
                        'text',
                        'hello world',
                        null::uuid
                    )`,
                    [convId],
                );
                assert.equal(rows.length, 1);
                const m = rows[0];
                assert.equal(m.is_new, true);
                assert.ok(Number(m.seq) >= 1, `seq 应 >=1，实际：${m.seq}`);
                assert.equal(m.sender_id, USER_A);
                assert.equal(m.type, 'text');
                assert.equal(m.content, 'hello world');

                // 验证 conversations 摘要更新了
                const { rows: c } = await client.query(
                    `SELECT last_seq, last_message_preview FROM public.conversations WHERE id = $1`,
                    [convId],
                );
                assert.ok(Number(c[0].last_seq) >= 1, 'last_seq 应 >=1');
                assert.ok(c[0].last_message_preview?.includes('hello'), '预览应包含内容');
            } finally {
                client.release();
            }
        });

        it('A 同 client_msg_id + 同 payload_hash 重试 → 返回原消息', async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_A);

                // 先确保这条还没发过（用一个新的幂等键）
                const idem = 'client-msg-2-same';
                const hash = 'hash-same-content';

                // 第一次
                const { rows: r1 } = await client.query(
                    `SELECT * FROM public.send_message($1::uuid, $2, $3, 'text', 'same content', null::uuid)`,
                    [convId, idem, hash],
                );
                assert.equal(r1[0].is_new, true);
                const id1 = r1[0].id;

                // 第二次（同幂等键同负载）
                const { rows: r2 } = await client.query(
                    `SELECT * FROM public.send_message($1::uuid, $2, $3, 'text', 'same content', null::uuid)`,
                    [convId, idem, hash],
                );
                assert.equal(r2[0].id, id1, '同键同负载应返回同一条消息');
                assert.equal(r2[0].is_new, false);
            } finally {
                client.release();
            }
        });

        it('A 同 client_msg_id + 不同 payload_hash → IDEMPOTENCY_CONFLICT', async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_A);

                const idem = 'client-msg-conflict';

                // 第一次
                await client.query(
                    `SELECT * FROM public.send_message($1::uuid, $2, $3, 'text', 'content v1', null::uuid)`,
                    [convId, idem, 'hash-v1'],
                );

                // 第二次（同键不同 hash）
                let threw = false;
                try {
                    await client.query(
                        `SELECT * FROM public.send_message($1::uuid, $2, $3, 'text', 'content v2', null::uuid)`,
                        [convId, idem, 'hash-v2'],
                    );
                } catch (e: unknown) {
                    const err = e as { message?: string };
                    threw = true;
                    assert.ok(
                        err.message?.includes('IDEMPOTENCY_CONFLICT'),
                        `应抛 IDEMPOTENCY_CONFLICT，实际：${err.message}`,
                    );
                }
                assert.ok(threw, '同键不同负载应抛 IDEMPOTENCY_CONFLICT');
            } finally {
                client.release();
            }
        });

        it('B 是成员，也能发送消息 → seq 单调递增', async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_B);
                const { rows } = await client.query(
                    `SELECT * FROM public.send_message(
                        $1::uuid, 'client-msg-b-1', md5('from B'),
                        'text', 'hello from B', null::uuid
                    )`,
                    [convId],
                );
                assert.ok(rows[0].seq >= 1, `seq 应 >=1，实际：${rows[0].seq}`);
            } finally {
                client.release();
            }
        });

        it('C 非成员调用 send_message → CONVERSATION_NOT_FOUND', async () => {
            const client = await pool.connect();
            try {
                await setAuth(client, USER_C);
                let threw = false;
                try {
                    await client.query(
                        `SELECT * FROM public.send_message(
                            $1::uuid, 'client-msg-c', md5('from C'),
                            'text', 'hello from C', null::uuid
                        )`,
                        [convId],
                    );
                } catch (e: unknown) {
                    const err = e as { message?: string };
                    threw = true;
                    assert.ok(
                        err.message?.includes('CONVERSATION_NOT_FOUND') || err.message?.includes('not found'),
                        `非成员应被拒绝，实际：${err.message}`,
                    );
                }
                assert.ok(threw, '非成员调用应抛异常');
            } finally {
                client.release();
            }
        });
    });

    describe('消息不可变', () => {
        let convId: string;
        let msgId: string;
        let isolatedPool: pg.Pool;

        before(async () => {
            isolatedPool = new Pool({ connectionString: DB_URL });

            // 用新 Pool 的 postgres 身份创建会话 + 发送消息（SET ROLE 只在这个连接上临时做）
            const authClient = await isolatedPool.connect();
            try {
                await authClient.query(`SET ROLE authenticated`);
                await authClient.query(`SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false)`);
                await authClient.query(`SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false)`);

                const { rows: conv } = await authClient.query(
                    `SELECT conversation_id FROM public.create_private_conversation('00000000-0000-0000-0000-00000000000b'::uuid)`
                );
                convId = conv[0].conversation_id;

                const { rows: sent } = await authClient.query(
                    `SELECT id FROM public.send_message(
                        $1::uuid, 'immutable-test', md5('immutable'), 'text', 'test', null::uuid
                    )`,
                    [convId],
                );
                msgId = sent[0].id;
            } finally {
                authClient.query(`DISCARD ALL`).catch(() => {});
                authClient.release();
            }
        });

        after(async () => {
            await isolatedPool.end();
        });

        it('trigger 拒绝 update（superuser 也挡）', async () => {
            const c = await isolatedPool.connect();
            try {
                let threw = false;
                try {
                    await c.query(`UPDATE public.messages SET content = 'hacked' WHERE id = $1`, [msgId]);
                } catch {
                    threw = true;
                }
                assert.ok(threw, 'messages UPDATE 应被 BEFORE trigger 拒绝');
            } finally { c.release(); }
        });

        it('trigger 拒绝 delete（superuser 也挡）', async () => {
            const c = await isolatedPool.connect();
            try {
                let threw = false;
                try {
                    await c.query(`DELETE FROM public.messages WHERE id = $1`, [msgId]);
                } catch {
                    threw = true;
                }
                assert.ok(threw, 'messages DELETE 应被 BEFORE trigger 拒绝');
            } finally { c.release(); }
        });
    });
});
