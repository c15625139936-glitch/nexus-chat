// Nexus Chat — API 响应工厂
// 所有 Route Handler 必须通过此模块构造返回，禁止直接 throw 或返回裸对象。

import type { ApiErrorCode, ApiResult } from '@/types/api';
import { HTTP_STATUS } from '@/types/api';

// request_id 从 Next.js headers() 或 x-request-id header 提取
// 这里通过参数注入，避免在纯函数里依赖 Next.js 运行时
export function ok<T>(data: T): ApiResult<T> {
    return { ok: true, data };
}

export function err(
    code: ApiErrorCode,
    message: string,
    requestId: string,
    internal?: unknown,
): ApiResult<never> {
    return { ok: false, error: { code, message, request_id: requestId, internal } };
}

export function httpStatusFor(code: ApiErrorCode): number {
    return HTTP_STATUS[code] ?? 500;
}
