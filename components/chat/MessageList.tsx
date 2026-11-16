// Nexus Chat — 消息气泡列表（纯 UI，无业务逻辑）
// Rule 4：组件只负责展示，不直接查 Supabase / 写业务

import type { MessageRow } from '@/services/auth/client';

interface Props {
    items: MessageRow[];
    currentUserId: string;
    loadingMore: boolean;
    hasMore: boolean;
    onLoadMore: () => void;
}

function formatTime(iso: string): string {
    const d = new Date(iso);
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

export function MessageList({ items, currentUserId, loadingMore, hasMore, onLoadMore }: Props) {
    return (
        <div style={styles.container}>
            {hasMore && (
                <button
                    onClick={onLoadMore}
                    disabled={loadingMore}
                    style={styles.loadMoreBtn}
                >
                    {loadingMore ? '加载中...' : '加载更多历史'}
                </button>
            )}

            {items.map((msg) => {
                const isMine = msg.sender_id === currentUserId;
                return (
                    <div key={msg.id} style={{ ...styles.row, justifyContent: isMine ? 'flex-end' : 'flex-start' }}>
                        <div style={{
                            ...styles.bubble,
                            ...(isMine ? styles.mine : styles.theirs),
                        }}>
                            <div style={styles.bubbleText}>{msg.content}</div>
                            <div style={{
                                ...styles.bubbleTime,
                                textAlign: isMine ? 'right' : 'left',
                            }}>
                                {formatTime(msg.created_at)}
                            </div>
                        </div>
                    </div>
                );
            })}

            {items.length === 0 && !loadingMore && (
                <div style={styles.empty}>还没有消息，发条问候吧 👋</div>
            )}
        </div>
    );
}

const styles: Record<string, React.CSSProperties> = {
    container: {
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        overflowY: 'auto',
        padding: '12px 16px',
        gap: 4,
    },
    row: {
        display: 'flex',
        padding: '2px 0',
    },
    bubble: {
        maxWidth: '75%',
        padding: '10px 14px',
        borderRadius: 18,
        wordBreak: 'break-word',
    },
    mine: {
        background: '#18181b',
        color: '#fff',
        borderBottomRightRadius: 6,
    },
    theirs: {
        background: '#fff',
        color: '#18181b',
        border: '1px solid #e4e4e7',
        borderBottomLeftRadius: 6,
    },
    bubbleText: {
        fontSize: 15,
        lineHeight: 1.5,
    },
    bubbleTime: {
        fontSize: 10,
        marginTop: 2,
        opacity: 0.6,
    },
    empty: {
        textAlign: 'center',
        color: '#71717a',
        fontSize: 14,
        padding: 24,
    },
    loadMoreBtn: {
        alignSelf: 'center',
        padding: '6px 14px',
        fontSize: 12,
        background: '#f4f4f5',
        border: 'none',
        borderRadius: 14,
        color: '#52525b',
        cursor: 'pointer',
        marginBottom: 8,
    },
};
