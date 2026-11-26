// Nexus Chat — Conversations Service
// 职责：身份查找 → 校验 → 创建/复用/列表/详情

import { findUserByEmail, findUserByPhone, normalizePhone } from '@/db/identities.repo';
import { createConversation, getConversationDetail, listConversations } from '@/db/conversations.repo';
import { createAnonClient } from '@/db/clients/browser';
import type { ApiErrorCode } from '@/types/api';
import { createLogger } from './logger';

const log = createLogger('services/conversations');


export class ConvServiceError extends Error {
    constructor(
        public readonly code: ApiErrorCode,
        message: string,
        public readonly internal?: unknown,
    ) {
        super(message);
    }
}

export interface CreateConversationInput {
    peer_identifier: string;
    mode: 'email' | 'phone';
}

export interface CurrentUser { id: string; email?: string }

/** 从 access_token 解析当前用户 */
async function resolveCurrentUser(accessToken: string): Promise<CurrentUser> {
    const anon = createAnonClient();
    const { data: userData, error } = await anon.auth.getUser(accessToken);
    if (error || !userData.user) {
        throw new ConvServiceError('UNAUTHORIZED', 'access_token 无效');
    }
    return { id: userData.user.id, email: userData.user.email ?? undefined };
}

/** 创建或复用唯一 1:1 会话 */
export async function createOrFindConversation(
    input: CreateConversationInput,
    accessToken: string,
) {
    const self = await resolveCurrentUser(accessToken);

    // 查找目标
    let peer = null;
    if (input.mode === 'phone') {
        const phone = normalizePhone(input.peer_identifier);
        if (!phone.startsWith('+') || phone.length < 6) {
            throw new ConvServiceError('BAD_REQUEST', '手机号格式不合法');
        }
        peer = await findUserByPhone(phone, accessToken);
    } else {
        const email = input.peer_identifier.toLowerCase().trim();
        if (!email.includes('@')) {
            throw new ConvServiceError('BAD_REQUEST', '邮箱格式不合法');
        }
        peer = await findUserByEmail(email, accessToken);
    }

    if (!peer) throw new ConvServiceError('NOT_FOUND', '目标用户未注册');
    if (peer.user_id === self.id) throw new ConvServiceError('BAD_REQUEST', '不能跟自己聊天');

    try {
        const conv = await createConversation(peer.user_id, accessToken);
        return {
            id: conv.id,
            peer: { id: peer.user_id, name: peer.name, avatar_url: peer.avatar_url },
        };
        } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        const rawErr = e instanceof Error ? e : undefined;

        if (message === 'SELF_CHAT_DENIED') {
            log.warn('createOrFindConversation:rejected', { code: 'BAD_REQUEST' });
            throw new ConvServiceError('BAD_REQUEST', '不能跟自己聊天');
        }
        if (message === 'PEER_NOT_FOUND') {
            log.warn('createOrFindConversation:rejected', { code: 'NOT_FOUND' });
            throw new ConvServiceError('NOT_FOUND', '目标不存在');
        }

        log.error('createOrFindConversation:failed', {
            code: 'INTERNAL_ERROR',
            reason: message,
            stack: rawErr?.stack ?? null,
        });
        throw new ConvServiceError('INTERNAL_ERROR', '创建会话失败', e);
    }
}



/** 会话列表（keyset 游标） */
export async function fetchConversations(
    accessToken: string,
    opts: { cursor?: string; limit?: number } = {},
) {
    const self = await resolveCurrentUser(accessToken);
    return listConversations(accessToken, self.id, opts);
}

/** 单个会话详情（非成员返回 null 伪装 404） */
export async function fetchConversationDetail(conversationId: string, accessToken: string) {
    const self = await resolveCurrentUser(accessToken);
    return getConversationDetail(conversationId, accessToken, self.id);
}
