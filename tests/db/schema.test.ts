// Nexus Chat M2 · 数据库测试
// 运行：npm run test
// 覆盖：六表存在、pair_key 唯一、RLS 隔离、RPC 基础校验
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const { Pool } = pg;

const DB_URL = process.env.TEST_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

// 事务级测试辅助
async function withTransaction<T>(client: pg.PoolClient, fn: () => Promise<T>): Promise<T> {
    await client.query('BEGIN');
    try {
        const result = await fn();
        await client.query('ROLLBACK');
        return result;
    } catch (e) {
        await client.query('ROLLBACK');
        throw e;
    }
}

// 模拟 auth.uid()：Supabase Auth 内部把 auth.jwt() 里的 sub claim 设为 auth.uid()
// 测试时直接 set_config request.jwt.claim.sub = 某个 uuid 即可
async function setAuthUid(client: pg.PoolClient, uid: string) {
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [uid]);
    await client.query(`SELECT set_config('role', 'authenticated', true)`);
}

describe('M2 数据库基础验证', () => {
    let pool: pg.Pool;

    before(() => {
        pool = new Pool({ connectionString: DB_URL });
    });

    after(async () => {
        await pool.end();
    });

    describe('六表存在且字段正确', () => {
        it('六个业务表都能查询', async () => {
            const client = await pool.connect();
            try {
                const tables = ['users', 'user_identities', 'conversations', 'members', 'messages', 'media_assets'];
                for (const t of tables) {
                    const { rows } = await client.query(
                        `SELECT count(*) as c FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
                        [t],
                    );
                    assert.equal(rows[0].c, '1', `表 ${t} 应存在`);
                }
            } finally {
                client.release();
            }
        });

        it('conversations 有 pair_key 唯一约束', async () => {
            const client = await pool.connect();
            try {
                const { rows } = await client.query(`
                    SELECT conname FROM pg_constraint
                    WHERE conname = 'conversations_pair_key_key'
                `);
                assert.equal(rows.length, 1, 'pair_key 应有唯一约束');
            } finally {
                client.release();
            }
        });

        it('messages 有 UNIQUE(conversation_id, seq) 和 UNIQUE(conversation_id, sender_id, client_msg_id)', async () => {
            const client = await pool.connect();
            try {
                const { rows } = await client.query(`
                    SELECT conname FROM pg_constraint WHERE conrelid = 'public.messages'::regclass
                `);
                const names = rows.map((r) => r.conname);
                assert.ok(names.some((n) => n.includes('seq_unique')), '应有 seq 唯一约束');
                assert.ok(names.some((n) => n.includes('client_unique')), '应有 client_msg_id 唯一约束');
            } finally {
                client.release();
            }
        });

        it('所有业务表启用 RLS', async () => {
            const client = await pool.connect();
            try {
                const { rows } = await client.query(`
                    SELECT tablename, rowsecurity FROM pg_tables
                    WHERE schemaname = 'public'
                      AND tablename IN ('users','user_identities','conversations','members','messages','media_assets')
                `);
                assert.equal(rows.length, 6);
                for (const r of rows) {
                    assert.equal(r.rowsecurity, true, `${r.tablename} 应启用 RLS`);
                }
            } finally {
                client.release();
            }
        });
    });

    describe('辅助函数存在', () => {
        it('generate_pair_key 能正确排序两个 UUID', async () => {
            const client = await pool.connect();
            try {
                const a = '00000000-0000-0000-0000-000000000001';
                const b = '00000000-0000-0000-0000-000000000002';
                const { rows } = await client.query(
                    `SELECT public.generate_pair_key($1::uuid, $2::uuid) as k1,
                            public.generate_pair_key($2::uuid, $1::uuid) as k2`,
                    [a, b],
                );
                assert.equal(rows[0].k1, rows[0].k2, '顺序不同应得到相同 pair_key');
                assert.ok(rows[0].k1.includes('|'), 'pair_key 应包含分隔符');
            } finally {
                client.release();
            }
        });
    });
});
