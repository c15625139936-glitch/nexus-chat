'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import {
    getConversation,
    getCurrentUser,
    listMessages,
    requestRealtimeSession,
    sendMessage,
    type MessageRow,
} from '@/services/auth/client';
import { MessageList } from '@/components/chat/MessageList';
import { useRealtimeMessages } from '@/components/chat/useRealtimeMessages';

export default function ConversationMessagesPage() {
    const params = useParams<{ id: string }>();
    const router = useRouter();
    const convId = params?.id ?? '';

    const [peerName, setPeerName] = useState<string | null>(null);
    const [currentUserId, setCurrentUserId] = useState<string | null>(null);
    const [realtimeToken, setRealtimeToken] = useState<string | null>(null);

    const [items, setItems] = useState<MessageRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [err, setErr] = useState<string | null>(null);
    const [loadingMore, setLoadingMore] = useState(false);
    const [hasMore, setHasMore] = useState(false);

    const [input, setInput] = useState('');
    const [sending, setSending] = useState(false);

    const lastSeqRef = useRef<number>(0);

    // —————— 1. 初始化：拿用户 + 会话 + 首屏消息 + Realtime token ——————
    useEffect(() => {
        if (!convId) return;
        let cancelled = false;

        async function init() {
            setLoading(true);
            setErr(null);

            try {
                // 并行拿 3 样东西
                const [me, conv, initialMsgs, realtime] = await Promise.all([
                    getCurrentUser(),
                    getConversation(convId),
                    listMessages(convId, { limit: 50 }),
                    requestRealtimeSession(),
                ]);

                if (cancelled) return;

                if (!me.ok) throw new Error(me.error?.message ?? '获取用户失败');
                if (!conv.ok) throw new Error(conv.error?.message ?? '获取会话失败');
                if (!initialMsgs.ok) throw new Error(initialMsgs.error?.message ?? '获取消息失败');

                setCurrentUserId(me.data!.user.id);
                setPeerName(conv.data!.conversation.peer.name);
                setItems(initialMsgs.data!.items);
                setHasMore(initialMsgs.data!.has_more);
                if (initialMsgs.data!.items.length > 0) {
                    lastSeqRef.current = initialMsgs.data!.items[initialMsgs.data!.items.length - 1].seq;
                }

                if (realtime.ok) {
                    console.log('[Realtime] session OK, token length:', realtime.data!.access_token.length);
                    setRealtimeToken(realtime.data!.access_token);
                } else {
                    console.warn('[Realtime] session 未获取:', realtime.error?.message);
                }
            } catch (e: any) {
                if (!cancelled) {
                    setErr(e?.message ?? '加载失败');
                }
            } finally {
                if (!cancelled) setLoading(false);
            }
        }

        init();
        return () => { cancelled = true; };
    }, [convId]);

    // —————— 2. Realtime 订阅 ——————
    const handleRealtimeInsert = useCallback(async (_payload: MessageRow) => {
        // Rule 7：收到 INSERT 通知后，按 after_seq 补拉一次
        // 不信任单条 payload.new，可能批量/漏/顺序问题
        const afterSeq = lastSeqRef.current;
        const r = await listMessages(convId, { after_seq: afterSeq, limit: 100 });
        if (!r.ok || !r.data) return;

        const newItems = r.data.items;
        if (newItems.length === 0) return;

        // 去重 + 追加（按 seq 排序）
        setItems((prev) => {
            const seen = new Set(prev.map((m) => m.id));
            const merged = [...prev, ...newItems.filter((m) => !seen.has(m.id))];
            merged.sort((a, b) => a.seq - b.seq); // 升序（旧→新）
            return merged;
        });
        lastSeqRef.current = Math.max(...newItems.map((m) => m.seq), afterSeq);
    }, [convId]);

    // 断线重连 / 回到前台：从本地最大 seq 增量补齐（Rule 7）
    const handleResync = useCallback(() => {
        void handleRealtimeInsert({} as MessageRow);
    }, [handleRealtimeInsert]);

    useRealtimeMessages({
        conversationId: convId,
        accessToken: realtimeToken,
        onMessageInsert: handleRealtimeInsert,
        onResync: handleResync,
    });

    // —————— 3. 加载更多历史 ——————
    const onLoadMore = async () => {
        if (loadingMore || !hasMore || items.length === 0) return;
        setLoadingMore(true);
        const oldest = items[0].seq;
        try {
            const r = await listMessages(convId, { before_seq: oldest, limit: 50 });
            if (r.ok && r.data) {
                setItems((prev) => [...r.data!.items, ...prev]);
                setHasMore(r.data!.has_more);
            }
        } finally {
            setLoadingMore(false);
        }
    };

    // —————— 4. 发送消息 ——————
    const handleSend = async () => {
        const text = input.trim();
        if (!text || sending || !convId) return;
        setSending(true);

        const clientMsgId = crypto.randomUUID();

        // 先乐观插入一条（seq=-1 占位，等 RPC 返回后替换）
        const optimistic: MessageRow = {
            id: `pending-${clientMsgId}`,
            conversation_id: convId,
            sender_id: currentUserId ?? '',
            seq: -1,
            client_msg_id: clientMsgId,
            payload_hash: '',
            type: 'text',
            content: text,
            media_id: null,
            created_at: new Date().toISOString(),
        };
        setItems((prev) => [...prev, optimistic]);
        setInput('');

        try {
            const r = await sendMessage(convId, {
                client_msg_id: clientMsgId,
                type: 'text',
                content: text,
            });

            if (r.ok && r.data) {
                // 用 RPC 返回的真实消息替换乐观版本
                setItems((prev) => prev.map((m) => m.id === optimistic.id ? r.data!.message : m));
                const newSeq = r.data.message.seq;
                if (newSeq > lastSeqRef.current) {
                    lastSeqRef.current = newSeq;
                }
            } else {
                // 发送失败 → 移除乐观插入 + 恢复输入
                setItems((prev) => prev.filter((m) => m.id !== optimistic.id));
                setInput(text);
                alert(r.error?.message ?? '发送失败');
            }
        } catch {
            setItems((prev) => prev.filter((m) => m.id !== optimistic.id));
            setInput(text);
            alert('网络异常，请重试');
        } finally {
            setSending(false);
        }
    };

    return (
        <main style={styles.shell}>
            <header style={styles.header}>
                <button onClick={() => router.back()} style={styles.backBtn} aria-label="返回">‹</button>
                <h1 style={styles.title}>
                    {loading ? '加载中...' : err ? '错误' : peerName ?? '会话'}
                </h1>
                <div style={{ width: 36 }} />
            </header>

            <div style={styles.listArea}>
                {loading ? (
                    <div style={styles.center}>加载中...</div>
                ) : err ? (
                    <div style={styles.center}>
                        <p style={{ color: '#dc2626', margin: 0 }}>{err}</p>
                        <button onClick={() => window.location.reload()} style={styles.btn}>重试</button>
                    </div>
                ) : (
                    <MessageList
                        items={items}
                        currentUserId={currentUserId ?? ''}
                        loadingMore={loadingMore}
                        hasMore={hasMore}
                        onLoadMore={onLoadMore}
                    />
                )}
            </div>

            <footer style={styles.inputArea}>
                <input
                    type="text"
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), handleSend())}
                    placeholder="输入消息..."
                    style={styles.input}
                    disabled={sending}
                />
                <button
                    onClick={handleSend}
                    disabled={!input.trim() || sending}
                    style={sendBtnStyle(!input.trim() || sending)}
                >
                    {sending ? '...' : '发送'}
                </button>
            </footer>
        </main>
    );
}

function sendBtnStyle(disabled: boolean): React.CSSProperties {
    return {
        padding: '10px 18px',
        background: disabled ? '#d4d4d8' : '#18181b',
        color: '#fff',
        border: 'none',
        borderRadius: 20,
        fontSize: 14,
        fontWeight: 500,
        cursor: disabled ? 'not-allowed' : 'pointer',
    };
}

const styles: Record<string, React.CSSProperties> = {
    shell: {
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--bg, #f4f4f5)',
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
    },
    header: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '12px 16px',
        background: '#fff',
        borderBottom: '1px solid #e4e4e7',
        flexShrink: 0,
    },
    backBtn: { background: 'none', border: 'none', fontSize: 28, color: '#18181b', cursor: 'pointer' },
    title: { fontSize: 17, fontWeight: 600, margin: 0, color: '#18181b' },
    listArea: {
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
    },
    center: {
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        padding: 24,
        textAlign: 'center',
    },
    btn: {
        padding: '10px 16px', background: '#18181b', color: '#fff',
        border: 'none', borderRadius: 8, fontSize: 14, cursor: 'pointer',
    },
    inputArea: {
        display: 'flex',
        gap: 8,
        padding: '12px 16px',
        background: '#fff',
        borderTop: '1px solid #e4e4e7',
        flexShrink: 0,
    },
    input: {
        flex: 1,
        padding: '10px 16px',
        border: '1px solid #e4e4e7',
        borderRadius: 20,
        fontSize: 15,
        outline: 'none',
        background: '#fafafa',
    },
};
