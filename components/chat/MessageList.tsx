// Nexus Chat — 消息气泡列表（纯 UI，无业务逻辑）
// Rule 4：组件只负责展示，不直接查 Supabase / 写业务
// 已读回执：由上游 useReadReceipts 传入 peerLastReadSeq，本组件只做比较与渲染。

import type { MessageRow } from '@/services/auth/client';

export interface MessageListProps {
    /** 当前会话消息（按 seq 升序，旧 → 新） */
    items: MessageRow[];
    /** 当前登录用户 ID，用于区分左右气泡 */
    currentUserId: string;
    /** 是否正在加载更早的历史消息 */
    loadingMore: boolean;
    /** 是否还有更早的历史消息 */
    hasMore: boolean;
    /** 加载更多历史消息 */
    onLoadMore: () => void;
    /** 对方已读水位线：自己 seq ≤ 该值的消息展示为「已读」 */
    peerLastReadSeq: number;
    /**
     * 可选的聚合已读计数（message_id → 已读人数）。
     * 用于补齐水位线之外的历史消息；WS 水位线仍然优先。
     */
    receipts?: Record<string, { read_count: number; member_count: number }>;
}

interface MessageBubbleProps {
    message: MessageRow;
    /** 是否是当前用户发送的消息 */
    isMine: boolean;
    /** 对方是否已读（仅对自己发送的消息有意义） */
    isRead: boolean;
}

function formatTime(iso: string): string {
    const d = new Date(iso);
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

/**
 * 单条消息气泡。
 * 只负责渲染单条消息及其时间/已读状态，不持有任何状态。
 */
function MessageBubble({ message, isMine, isRead }: MessageBubbleProps) {
    // seq <= 0 是本地乐观占位消息，尚未被服务端确认，不展示已读状态
    const showReadState = isMine && message.seq > 0;

    return (
        <div style={{ ...styles.row, justifyContent: isMine ? 'flex-end' : 'flex-start' }}>
            <div style={{
                ...styles.bubble,
                ...(isMine ? styles.mine : styles.theirs),
            }}>
                <div style={styles.bubbleText}>{message.content}</div>
                <div style={{
                    ...styles.bubbleMeta,
                    justifyContent: isMine ? 'flex-end' : 'flex-start',
                }}>
                    <span>{formatTime(message.created_at)}</span>
                    {showReadState && (
                        <span
                            aria-label={isRead ? '对方已读' : '对方未读'}
                            style={{
                                ...styles.readState,
                                color: isRead ? '#2563eb' : '#a1a1aa',
                            }}
                        >
                            {isRead ? '已读' : '未读'}
                        </span>
                    )}
                </div>
            </div>
        </div>
    );
}

/**
 * 消息气泡列表。
 *
 * - 纯展示组件：不发起网络请求，不订阅 Realtime；
 * - 已读状态完全由 `peerLastReadSeq` 决定，保持数据流单向；
 * - 历史分页通过 `onLoadMore` 交还给页面容器处理。
 */
export function MessageList({
    items,
    currentUserId,
    loadingMore,
    hasMore,
    onLoadMore,
    peerLastReadSeq,
    receipts,
}: MessageListProps) {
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
                // 水位线（WS 实时）或聚合计数（HTTP 兜底）任一表明已读即视为已读
                const summary = receipts?.[msg.id];
                const isRead = isMine && msg.seq > 0 && (
                    msg.seq <= peerLastReadSeq
                    || (summary?.read_count ?? 0) > 0
                );
                return (
                    <MessageBubble
                        key={msg.id}
                        message={msg}
                        isMine={isMine}
                        isRead={isRead}
                    />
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
    bubbleMeta: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        fontSize: 10,
        marginTop: 2,
        opacity: 0.6,
    },
    readState: {
        fontWeight: 500,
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
