// Nexus Chat — 服务端专用 Supabase client（service_role）
// ⛔ 禁止前端代码 import 本文件（Rule 1）
// 本文件只应在 app/api/** 或 services/** 中被引用。

import { createClient } from '@supabase/supabase-js';

function getCredentials() {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
        throw new Error('[supabase/server] 缺少 NEXT_PUBLIC_SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');
    }
    return { url, key };
}

let cached: ReturnType<typeof createClient> | null = null;

/**
 * 返回一个全局单例的 service_role client。
 * - 关闭 persistSession / autoRefreshToken（服务端不需要）
 * - 不处理 cookie（那是 session 层的事）
 */
export function getAdminClient() {
    if (cached) return cached;
    const { url, key } = getCredentials();
    cached = createClient(url, key, {
        auth: { persistSession: false, autoRefreshToken: false },
    });
    return cached;
}
