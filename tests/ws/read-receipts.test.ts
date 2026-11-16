import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createReadReceiptServer } from '../../server/read-receipt-ws.ts';

const USER_A = '00000000-0000-0000-0000-00000000000a';
const USER_B = '00000000-0000-0000-0000-00000000000b';
const CONVERSATION = '10000000-0000-4000-8000-000000000001';
const tokens: Record<string, string> = { 'token-a': USER_A, 'token-b': USER_B };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface TestReceipt {
    conversation_id?: string;
    reader_id?: string;
    last_read_seq?: number;
    own_last_read_seq?: number;
    peer_last_read_seq?: number;
}

interface TestMessage {
    type?: string;
    code?: string;
    ack_id?: string;
    request_id?: string;
    items?: TestReceipt[];
}

class Peer {
    socket: WebSocket;
    messages: TestMessage[] = [];
    private waiters: Array<{ predicate: (message: TestMessage) => boolean; resolve: (message: TestMessage) => void; timer: NodeJS.Timeout }> = [];

    private constructor(socket: WebSocket) {
        this.socket = socket;
        socket.on('message', (raw) => {
            const message = JSON.parse(raw.toString());
            this.messages.push(message);
            for (const waiter of [...this.waiters]) {
                if (!waiter.predicate(message)) continue;
                clearTimeout(waiter.timer);
                this.waiters.splice(this.waiters.indexOf(waiter), 1);
                waiter.resolve(message);
            }
        });
    }

    static async connect(port: number, token?: string): Promise<Peer> {
        const socket = new WebSocket(`ws://127.0.0.1:${port}`);
        const peer = new Peer(socket);
        await new Promise<void>((resolve, reject) => {
            socket.once('open', resolve);
            socket.once('error', reject);
        });
        if (token) peer.send({ type: 'auth', token });
        return peer;
    }

    send(message: unknown) {
        this.socket.send(JSON.stringify(message));
    }

    waitFor(predicate: (message: TestMessage) => boolean, timeoutMs = 1000): Promise<TestMessage> {
        const existing = this.messages.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
            const waiter = {
                predicate,
                resolve,
                timer: setTimeout(() => {
                    this.waiters.splice(this.waiters.indexOf(waiter), 1);
                    reject(new Error(`等待 WS 消息超时：${JSON.stringify(this.messages)}`));
                }, timeoutMs),
            };
            this.waiters.push(waiter);
        });
    }

    waitForClose(): Promise<number> {
        return new Promise((resolve) => this.socket.once('close', resolve));
    }
}

describe('已读回执 WS 协议', () => {
    let service: ReturnType<typeof createReadReceiptServer>;
    let port: number;
    let peers: Peer[];
    let highWater: Map<string, number>;
    let markCalls: number;
    let syncCalls: number;
    let markDelay: number;

    beforeEach(async () => {
        peers = [];
        highWater = new Map();
        markCalls = 0;
        syncCalls = 0;
        markDelay = 0;

        const clientFactory = (token: string) => {
            const userId = tokens[token];
            return {
                auth: {
                    getUser: async () => userId
                        ? { data: { user: { id: userId } }, error: null }
                        : { data: { user: null }, error: { message: 'invalid token' } },
                },
                rpc: async (name: string, args: Record<string, unknown>) => {
                    if (!userId) return { data: null, error: { message: 'invalid JWT' } };
                    if (name === 'mark_read_batch') {
                        markCalls += 1;
                        if (markDelay) await delay(markDelay);
                        const grouped = new Map<string, number>();
                        for (const item of args.p_items as Array<{ conversation_id: string; last_read_seq: number }>) {
                            grouped.set(item.conversation_id, Math.max(grouped.get(item.conversation_id) ?? 0, item.last_read_seq));
                        }
                        const rows = [...grouped].map(([conversationId, requested]) => {
                            const key = `${userId}:${conversationId}`;
                            const previous = highWater.get(key) ?? 0;
                            const changed = requested > previous;
                            if (changed) highWater.set(key, requested);
                            return {
                                conversation_id: conversationId,
                                reader_id: userId,
                                last_read_seq: Math.max(previous, requested),
                                read_at: new Date().toISOString(),
                                changed,
                                member_ids: [USER_A, USER_B],
                            };
                        });
                        return { data: rows, error: null };
                    }
                    if (name === 'sync_read_batch') {
                        syncCalls += 1;
                        const peerId = userId === USER_A ? USER_B : USER_A;
                        const rows = (args.p_conversation_ids as string[]).map((conversationId) => ({
                            conversation_id: conversationId,
                            own_last_read_seq: highWater.get(`${userId}:${conversationId}`) ?? 0,
                            peer_last_read_seq: highWater.get(`${peerId}:${conversationId}`) ?? 0,
                            own_read_at: null,
                            peer_read_at: null,
                        }));
                        return { data: rows, error: null };
                    }
                    return { data: null, error: { message: 'unknown rpc' } };
                },
            };
        };

        service = createReadReceiptServer({ clientFactory });
        port = await service.listen(0, '127.0.0.1');
    });

    afterEach(async () => {
        for (const peer of peers) peer.socket.terminate();
        await service.close();
    });

    async function authenticatedPeer(token: string): Promise<Peer> {
        const peer = await Peer.connect(port, token);
        peers.push(peer);
        await peer.waitFor((message) => message.type === 'auth.ok');
        return peer;
    }

    it('首包必须鉴权，伪造 token 会被关闭', async () => {
        const unauthenticated = await Peer.connect(port);
        peers.push(unauthenticated);
        const closed = unauthenticated.waitForClose();
        unauthenticated.send({
            type: 'read.sync', request_id: 'before-auth', conversation_ids: [CONVERSATION],
        });
        await unauthenticated.waitFor((message) => message.code === 'AUTH_REQUIRED');
        assert.equal(await closed, 4401);

        const invalid = await Peer.connect(port, 'forged-token');
        peers.push(invalid);
        const invalidClosed = invalid.waitForClose();
        await invalid.waitFor((message) => message.code === 'UNAUTHORIZED');
        assert.equal(await invalidClosed, 4401);
    });

    it('单次 RPC 提交后才 ACK，双方在线连接各收到一帧批量回执', async () => {
        const a = await authenticatedPeer('token-a');
        const b = await authenticatedPeer('token-b');
        markDelay = 25;

        const started = Date.now();
        b.send({
            type: 'read.mark.batch',
            ack_id: 'ack-1',
            items: [{ conversation_id: CONVERSATION, last_read_seq: 42 }],
        });
        const ack = await b.waitFor((message) => message.type === 'read.ack');
        assert.ok(Date.now() - started >= 20, 'ACK 不得早于 RPC 提交');
        assert.equal(ack.ack_id, 'ack-1');
        assert.equal(ack.items?.[0].last_read_seq, 42);
        assert.equal(markCalls, 1);

        const [receiptA, receiptB] = await Promise.all([
            a.waitFor((message) => message.type === 'read.receipt.batch'),
            b.waitFor((message) => message.type === 'read.receipt.batch'),
        ]);
        assert.equal(receiptA.items?.length, 1);
        assert.equal(receiptB.items?.[0].reader_id, USER_B);
        assert.ok(
            b.messages.findIndex((message) => message.type === 'read.ack')
            < b.messages.findIndex((message) => message.type === 'read.receipt.batch'),
        );
    });

    it('重复高水位只 ACK，不重复广播；重连 sync 可恢复', async () => {
        const a = await authenticatedPeer('token-a');
        const b = await authenticatedPeer('token-b');
        const item = { conversation_id: CONVERSATION, last_read_seq: 9 };

        b.send({ type: 'read.mark.batch', ack_id: 'first', items: [item] });
        await b.waitFor((message) => message.ack_id === 'first');
        await a.waitFor((message) => message.type === 'read.receipt.batch');

        b.send({ type: 'read.mark.batch', ack_id: 'duplicate', items: [item] });
        await b.waitFor((message) => message.ack_id === 'duplicate');
        await delay(30);
        assert.equal(b.messages.filter((message) => message.type === 'read.receipt.batch').length, 1);
        assert.equal(markCalls, 2);

        const reconnected = await authenticatedPeer('token-b');
        reconnected.send({
            type: 'read.sync', request_id: 'sync-after-reconnect', conversation_ids: [CONVERSATION],
        });
        const synced = await reconnected.waitFor((message) => message.type === 'read.sync.result');
        assert.equal(synced.items?.[0].own_last_read_seq, 9);
        assert.equal(syncCalls, 1);
    });

    it('非法批次不进入 RPC，过多 in-flight 请求触发背压关闭', async () => {
        const peer = await authenticatedPeer('token-a');
        peer.send({
            type: 'read.mark.batch',
            ack_id: 'too-large',
            items: Array.from({ length: 51 }, () => ({ conversation_id: CONVERSATION, last_read_seq: 1 })),
        });
        await peer.waitFor((message) => message.code === 'BAD_REQUEST');
        assert.equal(markCalls, 0);

        markDelay = 100;
        const closed = peer.waitForClose();
        for (let index = 0; index < 5; index += 1) {
            peer.send({
                type: 'read.mark.batch',
                ack_id: `busy-${index}`,
                items: [{ conversation_id: CONVERSATION, last_read_seq: index + 1 }],
            });
        }
        assert.equal(await closed, 1013);
    });
});
