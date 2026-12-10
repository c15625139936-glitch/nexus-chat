'use client';

// Nexus Chat — 已读回执状态 Hook（WS 内核 + HTTP 兜底）
// 状态管理逻辑与消息列表 UI 分离：
//   - 本 hook 负责：拉取水位线、去抖上报、接收批量回执推送
//   - MessageList 只负责按 peerLastReadSeq 渲染「已读 / 未读」
//
// 传输策略：
//   1. 有短期 access_token 时优先走专用 WebSocket（/server/read-receipt-ws.ts）：
//      首帧 auth → 一次 read.sync 对账 → 之后 read.mark.batch 去抖上报，
//      双方连接各自收到一帧 read.receipt.batch；
//   2. WS 不可用（token 缺失 / 断线 / 鉴权过期）时退化为 HTTP：
//      GET/POST /api/v1/conversations/[id]/read-receipts（HttpOnly cookie 鉴权）。
//
// 隐私：回执不经过 Supabase Realtime，避免把订阅事件当成在线信号。

import { useCallback, useEffect, useRef, useState } from 'react';
import {
    getReadReceiptState,
    markConversationRead,
} from '@/services/auth/client';

/** 内部快照带上会话 ID：切换会话时无需在 effect 里同步重置 state */
interface ReadStateSnapshot {
    conversationId: string;
    myLastReadSeq: number;
    peerLastReadSeq: number;
}

const EMPTY_SNAPSHOT: ReadStateSnapshot = {
    conversationId: '',
    myLastReadSeq: 0,
    peerLastReadSeq: 0,
};

const FLUSH_DEBOUNCE_MS = 300;
const MAX_RECONNECT_MS = 10_000;

interface ServerReceipt {
    conversation_id: string;
    reader_id: string;
    last_read_seq: number;
}

interface ServerMessage {
    type?: string;
    code?: string;
    ack_id?: string;
    request_id?: string;
    items?: unknown;
}

export interface UseReadReceiptsOptions {
    /** 当前会话 ID */
    conversationId: string;
    /** 当前登录用户 ID；用于区分「自己的回执」与「对方的回执」 */
    currentUserId: string | null;
    /** 本地已知的最大消息 seq；变化时自动上报已读 */
    latestSeq: number;
    /** 页面就绪后才允许上报，避免初始化期间产生无效请求 */
    enabled?: boolean;
    /** WS 鉴权用的短期 access_token；为 null 时只用 HTTP */
    accessToken?: string | null;
    /** WS 鉴权过期（4401）时通知上层重新换取 token */
    onTokenExpired?: () => void;
}

export interface UseReadReceiptsResult {
    /** 自己的已读水位线 */
    myLastReadSeq: number;
    /** 对方的已读水位线；发送方据此展示「已读」 */
    peerLastReadSeq: number;
    /** 手动上报已读到指定 seq（幂等、单调、尽力而为） */
    markRead: (seq: number) => Promise<void>;
    /** 重新从服务端拉取双方水位线（断线重连 / 回到前台时对账） */
    refresh: () => Promise<void>;
}

/**
 * 管理 1:1 会话的已读水位线。
 *
 * 设计要点：
 * 1. 服务端是唯一真源：本地只做乐观更新，失败时回退到最近一次服务端确认值；
 * 2. 水位线单调：只前进不后退，重复上报会被数据库忽略；
 * 3. 页面不可见时不上报，避免后台标签页把消息标记为已读；
 * 4. WS 一次只允许一个 mark 请求在飞，避免高频抖动；
 * 5. 快照携带 conversationId，切换会话时旧数据不会被误用于新会话。
 */
export function useReadReceipts({
    conversationId,
    currentUserId,
    latestSeq,
    enabled = true,
    accessToken = null,
    onTokenExpired,
}: UseReadReceiptsOptions): UseReadReceiptsResult {
    const [snapshot, setSnapshot] = useState<ReadStateSnapshot>(EMPTY_SNAPSHOT);

    /** 最近一次被服务端确认的「我的水位线」 */
    const confirmedRef = useRef(0);
    /** 已知的对方水位线 */
    const peerRef = useRef(0);
    /** 当前会话 ID，用于丢弃切换会话后返回的旧响应 */
    const conversationIdRef = useRef(conversationId);
    /** 最新 seq，供 visibilitychange / WS 回调读取 */
    const latestSeqRef = useRef(latestSeq);
    /** 待上报的候选水位线（去抖后提交） */
    const candidateRef = useRef(0);
    /** HTTP 上报是否有请求在飞 */
    const httpInFlightRef = useRef(false);
    /** WS 是否已完成 auth 且空闲 */
    const wsReadyRef = useRef(false);
    /** 服务端已确认的水位线：只有 ACK / sync / HTTP 成功才推进，乐观更新不碰它 */
    const ackedRef = useRef(0);
    /** WS 迟迟没完成鉴权时的兜底计时器 */
    const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const wsRef = useRef<WebSocket | null>(null);
    const scheduleFlushRef = useRef<() => void>(() => {});
    const currentUserRef = useRef(currentUserId);
    const tokenExpiredRef = useRef(onTokenExpired);

    useEffect(() => {
        conversationIdRef.current = conversationId;
    }, [conversationId]);

    useEffect(() => {
        latestSeqRef.current = latestSeq;
    }, [latestSeq]);

    useEffect(() => {
        currentUserRef.current = currentUserId;
    }, [currentUserId]);

    useEffect(() => {
        tokenExpiredRef.current = onTokenExpired;
    }, [onTokenExpired]);

    // —————— 1. 本地水位线推进（单调） ——————
    const advanceOwn = useCallback((seq: number) => {
        if (!Number.isSafeInteger(seq) || seq <= confirmedRef.current) return;
        confirmedRef.current = seq;
        setSnapshot((prev) => {
            if (prev.conversationId !== conversationIdRef.current) {
                return {
                    conversationId: conversationIdRef.current,
                    myLastReadSeq: seq,
                    peerLastReadSeq: 0,
                };
            }
            return { ...prev, myLastReadSeq: seq };
        });
    }, []);

    const advancePeer = useCallback((seq: number) => {
        if (!Number.isSafeInteger(seq) || seq <= peerRef.current) return;
        peerRef.current = seq;
        setSnapshot((prev) => {
            if (prev.conversationId !== conversationIdRef.current) {
                return {
                    conversationId: conversationIdRef.current,
                    myLastReadSeq: 0,
                    peerLastReadSeq: seq,
                };
            }
            return { ...prev, peerLastReadSeq: seq };
        });
    }, []);

    // —————— 2. HTTP 上报（WS 不可用时的兜底） ——————
    const markReadViaHttp = useCallback(async (seq: number) => {
        const targetConversationId = conversationIdRef.current;
        if (!targetConversationId || httpInFlightRef.current) return;

        httpInFlightRef.current = true;
        try {
            const result = await markConversationRead(targetConversationId, seq);
            if (conversationIdRef.current !== targetConversationId) return;

            if (result.ok && result.data) {
                ackedRef.current = Math.max(ackedRef.current, result.data.receipt.last_read_seq);
                advanceOwn(result.data.receipt.last_read_seq);
            } else {
                console.warn(
                    '[useReadReceipts] 上报已读失败:',
                    result.error?.message,
                );
            }
        } catch (error: unknown) {
            console.warn('[useReadReceipts] 上报已读异常:', error);
        } finally {
            httpInFlightRef.current = false;
        }
    }, [advanceOwn]);

    // —————— 3. 服务端状态拉取（HTTP，切会话/回前台/重连） ——————
    const refresh = useCallback(async () => {
        const targetConversationId = conversationIdRef.current;
        if (!targetConversationId) return;

        try {
            const result = await getReadReceiptState(targetConversationId);
            if (conversationIdRef.current !== targetConversationId) return;

            if (!result.ok || !result.data) {
                console.warn(
                    '[useReadReceipts] 拉取已读状态失败:',
                    result.error?.message,
                );
                return;
            }

            advanceOwn(result.data.my_last_read_seq);
            advancePeer(result.data.peer_last_read_seq);
        } catch (error: unknown) {
            console.warn('[useReadReceipts] 拉取已读状态异常:', error);
        }
    }, [advanceOwn, advancePeer]);

    // —————— 4. 暴露给页面/UI 的上报入口 ——————
    const markRead = useCallback(async (seq: number) => {
        if (!Number.isSafeInteger(seq) || seq <= 0) return;
        if (seq <= confirmedRef.current) return;

        candidateRef.current = Math.max(candidateRef.current, seq);
        // 乐观更新：UI 立刻显示自己已读。注意 confirmedRef 只是展示用，
        // 不代表服务端确认，flush 必须比对 ackedRef。
        advanceOwn(seq);

        // 优先走 WS：HTTP 兜底直连数据库、不经过回执服务，对端收不到推送。
        const live = wsRef.current;
        const usable = live !== null
            && (live.readyState === WebSocket.CONNECTING || live.readyState === WebSocket.OPEN);
        if (wsReadyRef.current || usable) {
            scheduleFlushRef.current();
            // 兜底：WS 迟迟没完成鉴权（例如 token 失效）就退回 HTTP，别把水位线丢在这
            if (fallbackTimerRef.current) clearTimeout(fallbackTimerRef.current);
            fallbackTimerRef.current = setTimeout(() => {
                fallbackTimerRef.current = null;
                if (candidateRef.current > ackedRef.current) {
                    void markReadViaHttp(candidateRef.current);
                }
            }, 2000);
            return;
        }
        await markReadViaHttp(seq);
    }, [advanceOwn, markReadViaHttp]);

    // —————— 5. 切换会话：重置水位线并拉一次 ——————
    useEffect(() => {
        confirmedRef.current = 0;
        peerRef.current = 0;
        candidateRef.current = 0;
        ackedRef.current = 0;
        if (!conversationId) return;
        // setState 发生在 refresh 内部 await 之后
        void refresh();
    }, [conversationId, refresh]);

    // —————— 6. 最新消息变化时自动上报（仅页面可见） ——————
    useEffect(() => {
        if (!enabled || latestSeq <= 0) return;
        // 已读语义 = 会话页已经拿到这条消息，不再要求窗口在前台。
        // 否则对端窗口一旦被遮挡就永远不上报，只有刷新才能看到已读。
        void markRead(latestSeq);
    }, [enabled, latestSeq, markRead]);

    // —————— 7. 回到前台时补报 + 对账 ——————
    useEffect(() => {
        if (!enabled || typeof document === 'undefined') return;

        const onVisibilityChange = () => {
            if (document.visibilityState !== 'visible') return;
            void refresh();
            void markRead(latestSeqRef.current);
        };

        document.addEventListener('visibilitychange', onVisibilityChange);
        return () => {
            document.removeEventListener('visibilitychange', onVisibilityChange);
        };
    }, [enabled, markRead, refresh]);

    // —————— 8. WS 内核：批量上报 + 批量回执推送 ——————
    useEffect(() => {
        if (!enabled || !conversationId || !accessToken) return;

        let disposed = false;
        let socket: WebSocket | null = null;
        let authenticated = false;
        let syncing = false;
        let inFlight = false;
        let reconnectAttempt = 0;
        let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
        let flushTimer: ReturnType<typeof setTimeout> | null = null;
        let responseTimer: ReturnType<typeof setTimeout> | null = null;

        const clearResponseTimer = () => {
            if (responseTimer) clearTimeout(responseTimer);
            responseTimer = null;
        };
        const armResponseTimer = (currentSocket: WebSocket) => {
            clearResponseTimer();
            responseTimer = setTimeout(
                () => currentSocket.close(4000, 'Read request timeout'),
                5000,
            );
        };

        const applyReceipt = (receipt: ServerReceipt) => {
            if (receipt.conversation_id !== conversationIdRef.current) return;
            const seq = Number(receipt.last_read_seq);
            if (receipt.reader_id === currentUserRef.current) {
                ackedRef.current = Math.max(ackedRef.current, seq);
                advanceOwn(seq);
            } else {
                advancePeer(seq);
            }
        };

        const flush = () => {
            if (disposed || !socket || socket.readyState !== WebSocket.OPEN) return;
            if (!authenticated || syncing || inFlight) return;

            const seq = candidateRef.current;
            if (seq <= ackedRef.current) return;

            inFlight = true;
            socket.send(JSON.stringify({
                type: 'read.mark.batch',
                ack_id: crypto.randomUUID(),
                items: [{
                    conversation_id: conversationIdRef.current,
                    last_read_seq: seq,
                }],
            }));
            armResponseTimer(socket);
        };

        const scheduleFlush = () => {
            if (disposed) return;
            if (flushTimer) clearTimeout(flushTimer);
            flushTimer = setTimeout(() => {
                flushTimer = null;
                flush();
            }, FLUSH_DEBOUNCE_MS);
        };
        scheduleFlushRef.current = scheduleFlush;

        const scheduleReconnect = () => {
            if (disposed || reconnectTimer) return;
            const base = Math.min(MAX_RECONNECT_MS, 500 * 2 ** reconnectAttempt);
            reconnectAttempt += 1;
            reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                connect();
            }, base + Math.floor(Math.random() * 250));
        };

        const connect = () => {
            if (disposed) return;
            const endpoint = process.env.NEXT_PUBLIC_READ_WS_URL ?? 'ws://127.0.0.1:3102';
            const nextSocket = new WebSocket(endpoint);
            socket = nextSocket;
            wsRef.current = nextSocket;
            authenticated = false;
            syncing = false;
            inFlight = false;

            // 首帧鉴权：服务端要求 5 秒内收到 auth，否则 4401 关闭。
            nextSocket.onopen = () => {
                if (disposed || socket !== nextSocket) return;
                nextSocket.send(JSON.stringify({ type: 'auth', token: accessToken }));
            };

            nextSocket.onmessage = (event) => {
                if (disposed || socket !== nextSocket) return;

                let message: ServerMessage;
                try {
                    message = JSON.parse(String(event.data));
                } catch {
                    return;
                }

                if (message.type === 'auth.ok') {
                    authenticated = true;
                    wsReadyRef.current = true;
                    reconnectAttempt = 0;
                    syncing = true;
                    nextSocket.send(JSON.stringify({
                        type: 'read.sync',
                        request_id: crypto.randomUUID(),
                        conversation_ids: [conversationIdRef.current],
                    }));
                    armResponseTimer(nextSocket);
                    return;
                }

                if (message.type === 'read.sync.result') {
                    clearResponseTimer();
                    syncing = false;
                    for (const row of (message.items ?? []) as Array<Record<string, unknown>>) {
                        if (row.conversation_id !== conversationIdRef.current) continue;
                        ackedRef.current = Math.max(ackedRef.current, Number(row.own_last_read_seq));
                        advanceOwn(Number(row.own_last_read_seq));
                        advancePeer(Number(row.peer_last_read_seq));
                    }
                    flush();
                    return;
                }

                if (message.type === 'read.ack') {
                    clearResponseTimer();
                    inFlight = false;
                    for (const receipt of (message.items ?? []) as ServerReceipt[]) {
                        applyReceipt(receipt);
                    }
                    if (candidateRef.current > confirmedRef.current) scheduleFlush();
                    return;
                }

                if (message.type === 'read.receipt.batch') {
                    for (const receipt of (message.items ?? []) as ServerReceipt[]) {
                        applyReceipt(receipt);
                    }
                    return;
                }

                if (message.type === 'read.error') {
                    clearResponseTimer();
                    if (message.ack_id) inFlight = false;
                    if (message.request_id) syncing = false;
                    if (message.code === 'AUTH_EXPIRED') {
                        // 交给上层重新换取 token；effect 会随 token 变化重连
                        wsReadyRef.current = false;
                        tokenExpiredRef.current?.();
                    }
                }
            };

            nextSocket.onclose = (event) => {
                if (disposed || socket !== nextSocket) return;
                clearResponseTimer();
                authenticated = false;
                syncing = false;
                inFlight = false;
                wsReadyRef.current = false;
                if (wsRef.current === nextSocket) wsRef.current = null;

                if (event.code === 4401) {
                    // token 失效：不再用同一 token 重连，等上层换取新 token
                    tokenExpiredRef.current?.();
                    return;
                }
                scheduleReconnect();
            };

            nextSocket.onerror = () => nextSocket.close();
        };

        const onVisible = () => {
            if (document.visibilityState === 'visible') scheduleFlush();
        };
        document.addEventListener('visibilitychange', onVisible);
        connect();

        return () => {
            disposed = true;
            wsReadyRef.current = false;
            document.removeEventListener('visibilitychange', onVisible);
            if (reconnectTimer) clearTimeout(reconnectTimer);
            if (flushTimer) clearTimeout(flushTimer);
            if (fallbackTimerRef.current) clearTimeout(fallbackTimerRef.current);
            clearResponseTimer();
            if (scheduleFlushRef.current === scheduleFlush) {
                scheduleFlushRef.current = () => {};
            }
            if (wsRef.current === socket) wsRef.current = null;
            socket?.close();
        };
    }, [conversationId, accessToken, enabled, advanceOwn, advancePeer]);

    const effective = snapshot.conversationId === conversationId
        ? snapshot
        : EMPTY_SNAPSHOT;

    return {
        myLastReadSeq: effective.myLastReadSeq,
        peerLastReadSeq: effective.peerLastReadSeq,
        markRead,
        refresh,
    };
}
