// Nexus Chat — 请求上下文：request_id 生成 + Origin/CSRF 校验
// 只做"我们发出去的请求"需要带的基础设施，不做复杂的状态管理。

import { randomUUID } from 'node:crypto';

/** 从 headers 生成 request_id，优先用客户端传的 x-request-id */
export function resolveRequestId(headers: Headers): string {
    const existing = headers.get('x-request-id')?.trim();
    if (existing && existing.length <= 256) return existing;
    return randomUUID();
}

/**
 * 简单的 Origin 校验
 * - 同源请求：Origin header 为空（非浏览器或 fetch 没带 credentials）→ 允许
 * - 跨源请求：Origin 必须在白名单里
 * - 白名单可通过环境变量 NEXUS_ALLOWED_ORIGINS（逗号分隔）配置
 *   开发默认允许 http://localhost:3002 / http://127.0.0.1:3002
 */
export function validateOrigin(origin: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
    if (!origin) return true; // 非浏览器客户端，不强制 Origin

    const raw = env.NEXUS_ALLOWED_ORIGINS ?? 'http://localhost:3002,http://127.0.0.1:3002';
    const allowed = raw.split(',').map((s) => s.trim()).filter(Boolean);
    return allowed.includes(origin);
}
