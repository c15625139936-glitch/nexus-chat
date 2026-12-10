// withRequestId 包装器单元测试
// 覆盖：x-request-id 透传 ALS、无 header/超长 header 生成 UUID、返回值透传、抛错原样透传
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withRequestId, getRequestId } from '../../services/api/with-request-id';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const mockCtx = { params: Promise.resolve<Record<string, string>>({}) };

function makeRequest(headers?: Record<string, string>): Request {
    return new Request('http://localhost/api/v1/conversations/c/messages', {
        method: 'POST',
        headers,
    });
}

describe('services/api/with-request-id', () => {
    it('带 x-request-id → handler 内 ALS 拿到同一个 id', async () => {
        let seen: string | null = null;
        const wrapped = withRequestId(async () => {
            seen = getRequestId();
            return new Response('ok', { status: 200 });
        });

        const res = await wrapped(makeRequest({ 'x-request-id': 'req-trace-1' }), mockCtx);
        assert.equal(res.status, 200);
        assert.equal(seen, 'req-trace-1');
    });

    it('无 header → 生成 v4 UUID 并进入 ALS', async () => {
        let seen: string | null = null;
        const wrapped = withRequestId(async () => {
            seen = getRequestId();
            return new Response('ok');
        });

        await wrapped(makeRequest(), mockCtx);
        assert.ok(seen);
        assert.match(seen as string, UUID_RE);
    });

    it('超长 x-request-id → 回退生成 UUID', async () => {
        let seen: string | null = null;
        const wrapped = withRequestId(async () => {
            seen = getRequestId();
            return new Response('ok');
        });

        await wrapped(makeRequest({ 'x-request-id': 'x'.repeat(257) }), mockCtx);
        assert.ok(seen);
        assert.match(seen as string, UUID_RE);
    });

    it('handler 返回的 Response 原样透出（status/body/header）', async () => {
        const wrapped = withRequestId(async () =>
            new Response('{"a":1}', {
                status: 201,
                headers: { 'content-type': 'application/json' },
            }),
        );

        const res = await wrapped(makeRequest(), mockCtx);
        assert.equal(res.status, 201);
        assert.equal(res.headers.get('content-type'), 'application/json');
        assert.equal(await res.text(), '{"a":1}');
    });

    it('handler 抛错原样抛出，包装器不吞错', async () => {
        const boom = new Error('boom');
        const wrapped = withRequestId(async () => {
            throw boom;
        });

        await assert.rejects(
            () => wrapped(makeRequest(), mockCtx),
            (err: unknown) => err === boom,
        );
    });
});
