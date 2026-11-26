import { createServer, type Server as HttpServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { createAnonClientWithToken } from '../db/clients/browser.ts';
import { validateOrigin } from '../services/api/request-context.ts';
import { randomUUID } from 'node:crypto';
import { runWithRequestId, createLogger } from '../services/logger.ts';


const MAX_BATCH = 50;
const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_PENDING_MESSAGES = 4;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const log = createLogger('server/read-receipt-ws');

interface AuthClient {
    auth: {
        getUser(token: string): Promise<{
            data: { user: { id: string } | null };
            error: { message: string } | null;
        }>;
    };
    rpc(name: string, args: Record<string, unknown>): Promise<{
        data: unknown;
        error: { message: string } | null;
    }>;
}

type ClientFactory = (token: string) => AuthClient;

interface ReadReceipt {
    conversation_id: string;
    reader_id: string;
    last_read_seq: number;
    read_at: string | null;
    changed: boolean;
    member_ids: string[];
}

interface ClientMessage {
    type?: string;
    token?: string;
    ack_id?: string;
    request_id?: string;
    items?: unknown;
    conversation_ids?: unknown;
}

interface ReadSyncRow {
    conversation_id: string;
    own_last_read_seq: number | string;
    peer_last_read_seq: number | string;
    own_read_at: string | null;
    peer_read_at: string | null;
}

interface ConnectionState {
    socket: WebSocket;
    requestId: string;
    userId: string | null;
    client: AuthClient | null;
    queue: Promise<void>;
    pending: number;
    alive: boolean;
    authTimer: NodeJS.Timeout;
}

interface ServerOptions {
    clientFactory?: ClientFactory;
}

function correlationId(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 && value.length <= 100 ? value : null;
}

function validConversationIds(value: unknown): value is string[] {
    return Array.isArray(value)
        && value.length >= 1
        && value.length <= MAX_BATCH
        && value.every((id) => typeof id === 'string' && UUID_RE.test(id));
}

function validReadItems(value: unknown): value is Array<{ conversation_id: string; last_read_seq: number }> {
    return Array.isArray(value)
        && value.length >= 1
        && value.length <= MAX_BATCH
        && value.every((item) => item
            && typeof item === 'object'
            && typeof item.conversation_id === 'string'
            && UUID_RE.test(item.conversation_id)
            && Number.isSafeInteger(item.last_read_seq)
            && item.last_read_seq >= 0);
}

function isAuthExpiry(message: string): boolean {
    return /jwt|token.*expired|expired.*token|PGRST301/i.test(message);
}

export function createReadReceiptServer(options: ServerOptions = {}) {
    const clientFactory = options.clientFactory
        ?? (createAnonClientWithToken as unknown as ClientFactory);
    const httpServer: HttpServer = createServer();
    const wss = new WebSocketServer({ server: httpServer, maxPayload: 16 * 1024 });
    const connections = new Set<ConnectionState>();
    const byUser = new Map<string, Set<WebSocket>>();


    function send(socket: WebSocket, payload: Record<string, unknown>): boolean {
        if (socket.readyState !== WebSocket.OPEN) return false;
        if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
            socket.close(1013, 'Slow consumer');
            return false;
        }
        socket.send(JSON.stringify(payload));
        return true;
    }

    function sendError(
        socket: WebSocket,
        code: string,
        message: string,
        correlation: Record<string, string> = {},
    ) {
        send(socket, { type: 'read.error', code, message: message.slice(0, 256), ...correlation });
    }

    function publicReceipt(receipt: ReadReceipt) {
        return {
            conversation_id: receipt.conversation_id,
            reader_id: receipt.reader_id,
            last_read_seq: receipt.last_read_seq,
            read_at: receipt.read_at,
        };
    }

    function broadcastChanged(rows: ReadReceipt[]) {
        // 同一目标连接只发送一帧，即使批次包含多个会话。
        const frames = new Map<WebSocket, Array<ReturnType<typeof publicReceipt>>>();
        for (const row of rows) {
            if (!row.changed) continue;
            for (const memberId of row.member_ids) {
                for (const socket of byUser.get(memberId) ?? []) {
                    const items = frames.get(socket) ?? [];
                    items.push(publicReceipt(row));
                    frames.set(socket, items);
                }
            }
        }
        for (const [socket, items] of frames) {
            send(socket, { type: 'read.receipt.batch', items });
        }
    }

    async function authenticate(state: ConnectionState, message: ClientMessage) {
        if (message.type !== 'auth' || typeof message.token !== 'string' || !message.token) {
            sendError(state.socket, 'AUTH_REQUIRED', '首条消息必须携带有效 token');
            state.socket.close(4401, 'Authentication required');
            return;
        }

        const client = clientFactory(message.token);
        const { data, error } = await client.auth.getUser(message.token);
        if (error || !data.user?.id) {
            sendError(state.socket, 'UNAUTHORIZED', error?.message ?? '无效 token');
            state.socket.close(4401, 'Invalid token');
            return;
        }

        state.userId = data.user.id;
        log.info('ws:authenticated', { user_id: state.userId });
        state.client = client;
        clearTimeout(state.authTimer);
        const sockets = byUser.get(state.userId) ?? new Set<WebSocket>();
        sockets.add(state.socket);
        byUser.set(state.userId, sockets);
        send(state.socket, { type: 'auth.ok', user_id: state.userId });
    }

    async function markRead(state: ConnectionState, message: ClientMessage) {
        const ackId = correlationId(message.ack_id);
        if (!ackId || !validReadItems(message.items)) {
            sendError(state.socket, 'BAD_REQUEST', 'ack_id 或 items 无效');
            return;
        }

        const { data, error } = await state.client!.rpc('mark_read_batch', { p_items: message.items });
        if (error) {
            const code = isAuthExpiry(error.message) ? 'AUTH_EXPIRED' : 'RPC_ERROR';
            sendError(state.socket, code, error.message, { ack_id: ackId });
            if (code === 'AUTH_EXPIRED') state.socket.close(4401, 'Token expired');
            return;
        }

        const rows = (Array.isArray(data) ? data : []) as ReadReceipt[];
        for (const row of rows) row.last_read_seq = Number(row.last_read_seq);
        send(state.socket, {
            type: 'read.ack',
            ack_id: ackId,
            items: rows.map(publicReceipt),
        });
        broadcastChanged(rows);
        log.info('ws:mark_read', { ack_id: ackId, items: rows.length });
    }

    async function syncRead(state: ConnectionState, message: ClientMessage) {
        const requestId = correlationId(message.request_id);
        if (!requestId || !validConversationIds(message.conversation_ids)) {
            sendError(state.socket, 'BAD_REQUEST', 'request_id 或 conversation_ids 无效');
            return;
        }

        const { data, error } = await state.client!.rpc('sync_read_batch', {
            p_conversation_ids: message.conversation_ids,
        });
        if (error) {
            const code = isAuthExpiry(error.message) ? 'AUTH_EXPIRED' : 'RPC_ERROR';
            sendError(state.socket, code, error.message, { request_id: requestId });
            if (code === 'AUTH_EXPIRED') state.socket.close(4401, 'Token expired');
            return;
        }

        const rows = (Array.isArray(data) ? data : []) as ReadSyncRow[];
        send(state.socket, {
            type: 'read.sync.result',
            request_id: requestId,
            items: rows.map((row) => ({
                conversation_id: row.conversation_id,
                own_last_read_seq: Number(row.own_last_read_seq),
                peer_last_read_seq: Number(row.peer_last_read_seq),
                own_read_at: row.own_read_at,
                peer_read_at: row.peer_read_at,
            })),
        });
        log.info('ws:sync_read', { request_id: requestId, items: rows.length });
    }

    function enqueue(state: ConnectionState, message: ClientMessage) {
        if (state.pending >= MAX_PENDING_MESSAGES) {
            state.socket.close(1013, 'Too many pending requests');
            return;
        }
        state.pending += 1;
        state.queue = state.queue.then(async () => {
            if (state.socket.readyState !== WebSocket.OPEN) return;
            // 帧级关联 id：mark 用 ack_id，sync 用 request_id，auth/其他回退到连接 id
            const frameId = correlationId(message.request_id ?? message.ack_id) ?? state.requestId;
            await runWithRequestId(frameId, async () => {
                if (!state.userId) {
                    await authenticate(state, message);
                    return;
                }
                if (message.type === 'read.mark.batch') await markRead(state, message);
                else if (message.type === 'read.sync') await syncRead(state, message);
                else sendError(state.socket, 'UNKNOWN_EVENT', '不支持的事件类型');
            });
        }).catch((error: unknown) => {
            sendError(state.socket, 'INTERNAL_ERROR', error instanceof Error ? error.message : '未知错误');
            log.error('ws:handler_failed', {
                reason: error instanceof Error ? error.message : '未知错误',
                stack: error instanceof Error ? error.stack : null,
            });
        }).finally(() => {
            state.pending -= 1;
        });
    }

    wss.on('connection', (socket, request) => {
        if (!validateOrigin(request.headers.origin ?? null)) {
            socket.close(4403, 'Origin forbidden');
            return;
        }

        const state: ConnectionState = {
            socket,
            requestId: randomUUID(),
            userId: null,
            client: null,
            queue: Promise.resolve(),
            pending: 0,
            alive: true,
            authTimer: setTimeout(() => socket.close(4401, 'Authentication timeout'), 5000),
        };
        connections.add(state);
        log.info('ws:connected', { request_id: state.requestId });
        socket.on('pong', () => { state.alive = true; });
        socket.on('message', (raw: RawData) => {
            let message: ClientMessage;
            try {
                message = JSON.parse(raw.toString());
            } catch {
                sendError(socket, 'BAD_JSON', '消息必须是合法 JSON');
                if (!state.userId) socket.close(4400, 'Invalid JSON');
                return;
            }
            enqueue(state, message);
        });
        socket.on('close', () => {
            clearTimeout(state.authTimer);
            connections.delete(state);
            if (state.userId) {
                const sockets = byUser.get(state.userId);
                sockets?.delete(socket);
                if (sockets?.size === 0) byUser.delete(state.userId);
            }
        });
        socket.on('error', () => {
            // close 事件统一清理路由，避免错误日志意外记录 token 或消息内容。
        });
    });

    const heartbeat = setInterval(() => {
        for (const state of connections) {
            if (!state.alive) {
                state.socket.terminate();
                continue;
            }
            state.alive = false;
            if (state.socket.readyState === WebSocket.OPEN) state.socket.ping();
        }
    }, 30_000);
    heartbeat.unref();

    return {
        async listen(port: number, host: string): Promise<number> {
            await new Promise<void>((resolve, reject) => {
                httpServer.once('error', reject);
                httpServer.listen(port, host, () => {
                    httpServer.off('error', reject);
                    resolve();
                });
            });
            const address = httpServer.address();
            return typeof address === 'object' && address ? address.port : port;
        },
        async close(): Promise<void> {
            clearInterval(heartbeat);
            for (const state of connections) {
                clearTimeout(state.authTimer);
                state.socket.terminate();
            }
            await new Promise<void>((resolve, reject) => {
                wss.close((error) => {
                    if (error) {
                        reject(error);
                        return;
                    }
                    httpServer.close((closeError) => closeError ? reject(closeError) : resolve());
                });
            });
        },
    };
}

async function main() {
    const service = createReadReceiptServer();
    const port = await service.listen(Number(process.env.READ_WS_PORT ?? 3102), '0.0.0.0');
    log.info('ws:listening', { port });


    let stopping = false;
    const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        await service.close();
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
    log.error('ws:startup_failed', {
        reason: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : null,
    });
    process.exit(1);
});
}
