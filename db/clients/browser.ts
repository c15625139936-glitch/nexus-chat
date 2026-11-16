// Nexus Chat — 浏览器 / Route Handler 用的 anon client 工厂
// ⛔ 永远不要把 service_role key 传进这个 client（Rule 1）
//
// Route Handler 用：传入请求的 CookieStore（NextResponse.cookies 或 cookies()）
// 纯 Node 脚本（测试）用：传 null，自己 setSession / 不持久化
// 浏览器 Client Component 用：单独创建实例，access_token 只存内存
//
// ⚠️ Realtime WS 路径：
//   supabase-js 会以 `${url}/realtime/v1` 作为 endpoint，
//   Phoenix Socket 再拼 `/websocket` → `ws://host/realtime/v1/websocket`。
//   这正是当前 Realtime（v2.154.x）的期望路径，**不要**再手工改写 endpoint —
//   历史版本曾把路径改成 `/realtime/v1/socket`，在 v2.154 下会 404。

import { createClient } from '@supabase/supabase-js';

function getAnonCredentials() {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !anon) {
        throw new Error('[supabase/browser] 缺少 NEXT_PUBLIC_SUPABASE_URL 或 NEXT_PUBLIC_SUPABASE_ANON_KEY');
    }
    return { url, anon };
}

/**
 * 创建一个"无状态"的 anon client。
 * 默认 persistSession=false、autoRefreshToken=false — token 生命周期由调用方（session service）管理。
 * 这样避免了 @supabase/ssr 自动把 refresh token 写 cookie 的行为，
 * 我们在 session service 里自己控制 HttpOnly cookie 的 set/get/refresh/destroy。
 */
export function createAnonClient() {
    const { url, anon } = getAnonCredentials();
    return createClient(url, anon, {
        auth: { persistSession: false, autoRefreshToken: false },
    });
}

/**
 * 创建一个带短期 access_token 的 anon client。
 * 用于 RLS 表查询 — Supabase PostgREST 通过 Authorization header 的 JWT 提取 auth.uid()，
 * 没有 access_token 就只能用 anon 身份（auth.uid() 为 null）。
 * 适用于：Route Handler 查 RLS 表、或任何需要用已知 token 调 REST 的场景。
 */
export function createAnonClientWithToken(accessToken: string) {
    const { url, anon } = getAnonCredentials();
    return createClient(url, anon, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: {
            headers: { Authorization: `Bearer ${accessToken}` },
        },
    });
}
