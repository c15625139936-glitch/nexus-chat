'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useSession } from '@/components/auth/SessionProvider';
import { ConversationItem, listConversations } from '@/services/auth/client';

export default function ConversationsPage() {
    const { user, loading: authLoading } = useSession();
    const [items, setItems] = useState<ConversationItem[]>([]);
    const [cursor, setCursor] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [loadingMore, setLoadingMore] = useState(false);

    useEffect(() => {
        if (authLoading) return;
        if (!user) return;
        void load();
    }, [authLoading, user]);

    async function load() {
        setLoading(true);
        setError(null);
        const r = await listConversations();
        setLoading(false);
        if (!r.ok) {
            setError(r.error?.message ?? '加载失败');
            return;
        }
        setItems(r.data?.items ?? []);
        setCursor(r.data?.next_cursor ?? null);
    }

    async function loadMore() {
        if (!cursor || loadingMore) return;
        setLoadingMore(true);
        const r = await listConversations(cursor);
        setLoadingMore(false);
        if (r.ok && r.data) {
            setItems((prev) => [...prev, ...r.data!.items]);
            setCursor(r.data.next_cursor);
        }
    }

    // 仅在有登录用户时才把页面级 loading 视为「加载中」；
    // 未登录/鉴权失败时直接渲染下方状态，避免永久卡在加载中。
    if (authLoading || (user !== null && loading)) {
        return (
            <main style={styles.shell}>
                <div style={styles.center}>加载中...</div>
            </main>
        );
    }
    if (!user) {
        return (
            <main style={styles.shell}>
                <div style={styles.center}>
                    <p>未登录</p>
                    <Link href="/login" style={styles.btn}>去登录</Link>
                </div>
            </main>
        );
    }
    if (error) {
        return (
            <main style={styles.shell}>
                <div style={styles.center}>
                    <p style={{ color: '#dc2626' }}>{error}</p>
                    <button onClick={load} style={styles.btn}>重试</button>
                </div>
            </main>
        );
    }

    return (
        <main style={styles.shell}>
            <header style={styles.header}>
                <h1 style={styles.title}>消息</h1>
                <div style={styles.headerActions}>
                    <Link href="/settings/privacy" style={styles.settingsLink}>隐私设置</Link>
                    <Link href="/conversations/new" style={styles.newBtn}>+</Link>
                </div>
            </header>

            {items.length === 0 ? (
                <div style={styles.center}>
                    <p style={styles.empty}>还没有会话</p>
                    <Link href="/conversations/new" style={styles.btn}>发起第一个会话</Link>
                </div>
            ) : (
                <ul style={styles.list}>
                    {items.map((item) => (
                        <li key={item.id} style={styles.item}>
                            <Link href={`/conversations/${item.id}/messages`} style={styles.itemLink}>
                                <div style={styles.avatar}>
                                    {item.peer.name?.charAt(0)?.toUpperCase() ?? '?'}
                                </div>
                                <div style={styles.itemBody}>
                                    <div style={styles.itemTop}>
                                        <span style={styles.peerName}>{item.peer.name ?? '未知用户'}</span>
                                        <span style={styles.time}>{formatTime(item.last_message_at ?? item.created_at)}</span>
                                    </div>
                                    <p style={styles.preview}>
                                        {item.last_message_preview ?? '开始聊天吧'}
                                    </p>
                                </div>
                            </Link>
                        </li>
                    ))}
                    {cursor && (
                        <li style={styles.loadMore}>
                            <button onClick={loadMore} disabled={loadingMore} style={styles.btn}>
                                {loadingMore ? '加载中...' : '加载更多'}
                            </button>
                        </li>
                    )}
                </ul>
            )}
        </main>
    );
}

function formatTime(iso: string): string {
    const d = new Date(iso);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) {
        return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    }
    const diffDays = Math.floor((now.getTime() - d.getTime()) / 86400000);
    if (diffDays < 7) return `${diffDays}天前`;
    return d.toLocaleDateString('zh-CN');
}

// —————— 移动端样式 ——————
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
        padding: '16px 20px',
        background: '#fff',
        borderBottom: '1px solid #e4e4e7',
    },
    title: { fontSize: 20, fontWeight: 600, margin: 0, color: '#18181b' },
    headerActions: { display: 'flex', alignItems: 'center', gap: 12 },
    settingsLink: {
        fontSize: 13, color: '#52525b', textDecoration: 'none',
    },
    newBtn: {
        width: 36, height: 36, borderRadius: 18, background: '#18181b', color: '#fff',
        fontSize: 22, display: 'flex', alignItems: 'center', justifyContent: 'center',
        textDecoration: 'none', lineHeight: 1,
    },
    center: {
        flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center',
        justifyContent: 'center', gap: 12, padding: 24,
    },
    empty: { color: '#71717a', fontSize: 14, margin: 0 },
    btn: {
        padding: '10px 16px', background: '#18181b', color: '#fff', border: 'none',
        borderRadius: 8, fontSize: 14, cursor: 'pointer', textDecoration: 'none',
    },
    list: { listStyle: 'none', margin: 0, padding: 0 },
    item: { borderBottom: '1px solid #f4f4f5' },
    itemLink: {
        display: 'flex', gap: 12, padding: '14px 20px',
        textDecoration: 'none', color: 'inherit',
    },
    avatar: {
        width: 44, height: 44, borderRadius: 22, background: '#d4d4d8', color: '#18181b',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 18, fontWeight: 600, flexShrink: 0,
    },
    itemBody: { flex: 1, minWidth: 0 },
    itemTop: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' },
    peerName: { fontSize: 15, fontWeight: 500, color: '#18181b' },
    time: { fontSize: 12, color: '#a1a1aa' },
    preview: {
        fontSize: 13, color: '#71717a', margin: '4px 0 0', whiteSpace: 'nowrap',
        overflow: 'hidden', textOverflow: 'ellipsis',
    },
    loadMore: { padding: '16px 20px', display: 'flex', justifyContent: 'center' },
};
