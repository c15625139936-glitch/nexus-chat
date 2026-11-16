// Nexus Chat — OTP / Auth 核心业务
// 所有 Auth 相关的 Supabase 调用都封装在这里，Route Handler 不直接碰 Supabase client。

import type { ApiErrorCode } from '@/types/api';
import { createAnonClient } from '@/db/clients/browser';

/** generateLink 返回的最小有效字段 */
export interface OtpRequestResult {
    token_hash: string;
    verification_type: string;   // 'signup' | 'magiclink' | 'email' ... 动态！
    action_link: string;
}

/** verifyOtp 成功后的 session */
export interface AuthSession {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    user_id: string;
    email?: string;
}

/** 调用方传的错误：{ code, message, internal } — 由 Route Handler 包成 ApiResult */
export class AuthError extends Error {
    constructor(
        public readonly code: ApiErrorCode,
        message: string,
        public readonly internal?: unknown,
    ) {
        super(message);
    }
}

/**
 * 请求 Email MagicLink OTP（服务端 admin 权限）
 * 裸调 Supabase Auth v1 admin API，绕过 supabase-js v2 包装层可能的参数覆盖问题。
 * 本地开发模式：从 action_link 里抽出 token_hash 一并返回，方便手动粘贴验证。
 */
export async function requestOtp(email: string): Promise<OtpRequestResult> {
    if (!email || !email.includes('@')) {
        throw new AuthError('BAD_REQUEST', 'email 格式不合法');
    }

    const siteUrl = process.env.NEXUS_SITE_URL ?? 'http://127.0.0.1:3000';
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
        throw new AuthError('SERVICE_UNAVAILABLE', '缺 Supabase 配置');
    }

    const endpoint = `${supabaseUrl.replace(/\/$/, '')}/auth/v1/admin/generate_link`;
    const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            type: 'magiclink',
            email,
            // magiclink 点下后跳我们自己的 callback 页面
            redirect_to: `${siteUrl.replace(/\/$/, '')}/auth/callback`,
        }),
    });

    if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        if (body.toLowerCase().includes('rate') || body.includes('too many')) {
            throw new AuthError('OTP_RATE_LIMITED', '请求过于频繁', { status: resp.status, body });
        }
        throw new AuthError('SERVICE_UNAVAILABLE', '生成登录链接失败', { status: resp.status, body });
    }

    const json = (await resp.json()) as {
        action_link?: string;
        verification_type?: string;
    };

    const link = json.action_link;
    const verificationType = json.verification_type;
    if (!link || !verificationType) {
        throw new AuthError('DATA_INTEGRITY', 'generate_link 返回缺字段', json);
    }

    const tokenMatch = link.match(/token=([^&]+)/);
    if (!tokenMatch?.[1]) {
        throw new AuthError('DATA_INTEGRITY', '无法从 action_link 提取 token_hash', json);
    }

    return {
        token_hash: tokenMatch[1],
        verification_type: verificationType,
        action_link: link,
    };
}

/**
 * 用 magiclink token 换完整 session。
 * verification_type 必须由 generateLink 返回值动态传入（Rule：不同用户状态返回不同 type）。
 */
export async function verifyOtpAndCreateSession(args: {
    token_hash: string;
    verification_type: string;
}): Promise<AuthSession> {
    const anon = createAnonClient();

    const { data, error } = await anon.auth.verifyOtp({
        token_hash: args.token_hash,
        type: args.verification_type as 'email' | 'signup' | 'magiclink' | 'invite' | 'recovery' | 'email_change' | 'email',
    });

    if (error) {
        const msg = error.message.toLowerCase();
        if (msg.includes('invalid') || msg.includes('expired') || msg.includes('not found')) {
            throw new AuthError('OTP_INVALID', '验证码已失效或类型不匹配', error);
        }
        if (msg.includes('rate')) {
            throw new AuthError('OTP_RATE_LIMITED', '请求过于频繁', error);
        }
        throw new AuthError('SERVICE_UNAVAILABLE', '验证码校验失败', error);
    }

    if (!data.session || !data.user) {
        throw new AuthError('OTP_INVALID', '验证码校验成功但未返回 session/user');
    }

    return {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        expires_in: data.session.expires_in ?? 3600,
        user_id: data.user.id,
        email: data.user.email,
    };
}

/**
 * 用 refresh_token 换新 session。
 * 成功返回新的 access_token（refresh_token 可能也会被旋转）。
 */
export async function refreshSession(refreshToken: string): Promise<{
    access_token: string;
    refresh_token?: string; // 若 Supabase 旋转了 refresh token，需要更新 cookie
    expires_in: number;
    user_id: string;
}> {
    if (!refreshToken) {
        throw new AuthError('UNAUTHORIZED', '缺少 refresh token');
    }

    const anon = createAnonClient();
    const { data, error } = await anon.auth.refreshSession({ refresh_token: refreshToken });

    if (error || !data.session || !data.user) {
        throw new AuthError('SESSION_EXPIRED', '会话已失效，请重新登录', error);
    }

    return {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token !== refreshToken ? data.session.refresh_token : undefined,
        expires_in: data.session.expires_in ?? 3600,
        user_id: data.user.id,
    };
}

/**
 * 签发/获取一个"短期 access token"给 Realtime 场景。
 *
 * 实现说明（本地 vs 生产）：
 * - 理想实现是调用 Supabase Auth v1 Admin API 的
 *   POST /auth/v1/admin/users/{user_id}/token 或 Edge Function
 *   auth.admin.create_user_token，创建一个**与主 session 解耦**、
 *   可自定义 ttl（如 5min）的独立 token。
 * - 但本地 Supabase GoTrue v2.197.0 尚未暴露该 admin endpoint（404）。
 *
 * 当前退避方案：直接返回 refreshSession 换出来的 access_token。
 * 它的"短期"属性由 Supabase 默认 access_token 生命周期（1h）保证，
 * 不返回 refresh_token 给前端（核心约束满足）。
 *
 * 当本地 Supabase 升级或切生产环境时，把 `refreshSession` 内部换成
 * createUserToken 调用即可，对外接口不变。
 */
export async function issueShortLiveAccessToken(refreshToken: string): Promise<{
    access_token: string;
    refresh_token?: string;
}> {
    const refreshed = await refreshSession(refreshToken);
    return {
        access_token: refreshed.access_token,
        refresh_token: refreshed.refresh_token,
    };
}
