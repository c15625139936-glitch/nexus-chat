// Nexus Chat — 身份（手机号查找）Repo
// 负责：E.164 规范化 + HMAC-SHA256 → SECURITY DEFINER RPC 查找

import { createAnonClientWithToken } from '@/db/clients/browser';
import { randomUUID } from 'node:crypto';
import { createHmac } from 'node:crypto';

const PEPPER = process.env.PHONE_HASH_PEPPER ?? 'dev-pepper-change-me';

export interface IdentifiedUser {
    user_id: string;
    name: string;
    avatar_url: string | null;
    phone_last4?: string;
}

/**
 * E.164 规范化：
 * - 去掉空格 / 括号 / 连字符
 * - 确保以 + 开头（中国手机号 +86，其他国际号直接加 +）
 */
export function normalizePhone(raw: string): string {
    if (!raw) return '';
    let s = raw.replace(/[\s()\-]/g, '');
    if (!s.startsWith('+')) s = '+' + s;
    return s;
}

/**
 * HMAC-SHA256 生成 phone_hash（peppered，单向不可逆）
 * 入参：已规范化的 E.164 手机号
 * 出参：小写 hex 字符串
 */
export function hashPhone(phoneE164: string): string {
    return createHmac('sha256', PEPPER).update(phoneE164).digest('hex');
}

/**
 * 用 phone_hash 调用 SECURITY DEFINER RPC 查找用户
 * 注意：必须用带 access_token 的 client — 让 PostgREST 解析 auth.uid()
 */
export async function findUserByPhone(phoneE164: string, accessToken: string): Promise<IdentifiedUser | null> {
    const hash = hashPhone(phoneE164);
    const client = createAnonClientWithToken(accessToken);
    const { data, error } = await client.rpc('find_user_by_phone_hash', { p_phone_hash: hash });
    if (error) {
        console.warn('[identities] find_user_by_phone_hash failed:', error);
        return null;
    }
    const rows = Array.isArray(data) ? data : [];
    return (rows[0] as IdentifiedUser) ?? null;
}

/**
 * 用 email 调用 SECURITY DEFINER RPC 查找用户
 * 本地开发阶段替代 phone 查找 — 手机号通道打通后生产走 phone。
 */
export async function findUserByEmail(email: string, accessToken: string): Promise<IdentifiedUser | null> {
    const client = createAnonClientWithToken(accessToken);
    const { data, error } = await client.rpc('find_user_by_email', { p_email: email.toLowerCase() });
    if (error) {
        console.warn('[identities] find_user_by_email failed:', error);
        return null;
    }
    const rows = Array.isArray(data) ? data : [];
    return (rows[0] as IdentifiedUser) ?? null;
}

// 随机 UUID 生成辅助（给 tests / 幂等 key 用）
export function newId(): string { return randomUUID(); }
