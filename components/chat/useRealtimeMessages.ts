// Nexus Chat — Realtime 消息订阅 Hook
// Rule 7：只做增量提示，收到 INSERT 后按 after_seq 补拉
// Rule 8：首屏服务端拉 50，Realtime 只负责后续
//
// ⚠️ 关键：
//   - Realtime WS 连接鉴权用 supabase.auth.setSession({ access_token }) 没问题
//   - 但 RPC / RLS 表查询仍必须用 createAnonClientWithToken() 硬塞 Authorization header
//   - 本 hook 只管订阅 + 通知，补拉逻辑由调用方（messages 页面）用 listMessages 完成

'use client';

import { useEffect, useRef } from 'react';
import { createAnonClient } from '@/db/clients/browser';
import type { MessageRow } from '@/services/auth/client';

interface Props {
    conversationId: string;
    /** 短期 access_token，从 /realtime/session 换的 */
    accessToken: string | null;
    /** 收到 INSERT 通知后，由调用方决定如何补拉/合并 */
    onMessageInsert: (payload: MessageRow) => void;
    /** 断线重连 / 回到前台时按 after_seq 增量补齐（Rule 7） */
    onResync?: () => void;
}

/**
 * 订阅指定会话的 messages INSERT 事件。
 * 每个 conversationId 只会创建一个 channel（Rule 7：禁止重复订阅）。
 * 组件 unmount 或 conversationId/accessToken 变化时自动 unsubscribe。
 */
export function useRealtimeMessages({ conversationId, accessToken, onMessageInsert, onResync }: Props) {
    const channelRef = useRef<any>(null);
    const clientRef = useRef<any>(null);
    const resyncRef = useRef<(() => void) | undefined>(undefined);

    useEffect(() => {
        resyncRef.current = onResync;
    }, [onResync]);

    useEffect(() => {
        if (!accessToken || !conversationId) {
            console.log('[Realtime] skip subscribe:', { hasToken: !!accessToken, convId: conversationId });
            return;
        }

        console.log('[Realtime] subscribing:', { conversationId, tokenLen: accessToken.length });

        // createAnonClient() — 浏览器端，persistSession=false
        // realtime.setAuth 给 WS 连接鉴权（join payload 的 access_token）
        const client = createAnonClient();
        clientRef.current = client;
        client.realtime.setAuth(accessToken);

        let hadSubscribed = false;
        const channel = client
            .channel(`msgs-${conversationId}`)
            .on(
                'postgres_changes',
                {
                    event: 'INSERT',
                    schema: 'public',
                    table: 'messages',
                    filter: `conversation_id=eq.${conversationId}`,
                },
                (payload: any) => {
                    const newMsg = payload.new as MessageRow;
                    console.log('[Realtime] INSERT received:', newMsg?.seq, newMsg?.content);
                    if (newMsg) {
                        onMessageInsert(newMsg);
                    }
                },
            )
            .subscribe((status: string) => {
                console.log('[Realtime] subscribe status:', status);
                if (status === 'SUBSCRIBED') {
                    // 重连成功（非首次订阅）→ 按 after_seq 补齐断线期间的消息
                    if (hadSubscribed) resyncRef.current?.();
                    hadSubscribed = true;
                } else if (status !== 'SUBSCRIBED') {
                    console.warn(`[Realtime] channel msgs-${conversationId} status: ${status}`);
                }
            });

        channelRef.current = channel;

        // 回到前台时补齐（移动端切后台常被系统断连）
        const onVisible = () => {
            if (document.visibilityState === 'visible') resyncRef.current?.();
        };
        document.addEventListener('visibilitychange', onVisible);

        return () => {
            // cleanup — Rule 7：unmount 时取消订阅
            document.removeEventListener('visibilitychange', onVisible);
            client.removeChannel(channel);
            channelRef.current = null;
            clientRef.current = null;
        };
        // 只在 conversationId / accessToken 变化时重建
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [conversationId, accessToken]);
}
