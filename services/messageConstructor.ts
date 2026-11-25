// 消息构造工厂：本地组装待发送消息结构，不碰 DB / RPC。

export type MessageStatus = 'sending' | 'sent' | 'failed';

export interface Message {
    id: string;
    sender_id: string;
    conversation_id: string;
    content: string;
    status: MessageStatus;
    sent_at: string;
}

export function constructMessage(content: string, senderId: string, conversationId: string, status: MessageStatus = 'sending'): Message {
    return {
        id: crypto.randomUUID(),
        sender_id: senderId,
        conversation_id: conversationId,
        content,
        status,
        sent_at: new Date().toISOString(),
    };
}
