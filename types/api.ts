// Nexus Chat — 统一 API 响应类型（Rule 5）
// 所有服务函数与 Route Handler 必须返回此结构，禁止直接 throw。

export interface ApiError {
    code: ApiErrorCode;
    message: string;
    request_id: string;
    /** 可选的内部错误（不暴露给客户端，但服务端日志可记录） */
    internal?: unknown;
}

export interface ApiResult<T = unknown> {
    ok: boolean;
    data?: T;
    error?: ApiError;
}

// 业务/HTTP 双重映射的错误码
// 客户端可以直接映射到 UI 文案
export type ApiErrorCode =
    // 认证
    | 'UNAUTHORIZED'        // 401 — 未认证 / token 失效
    | 'SESSION_EXPIRED'     // 401 — refresh session 失败（token 过期）
    | 'FORBIDDEN'           // 403 — 无权限
    | 'OTP_INVALID'         // 400 — OTP token/type 不匹配或已失效
    | 'OTP_RATE_LIMITED'    // 429 — OTP 发送过于频繁
    | 'EMAIL_NOT_VERIFIED'  // 403 — 需要邮箱验证

    // 请求
    | 'BAD_REQUEST'         // 400 — 参数缺失/非法
    | 'CSRF_MISMATCH'       // 403 — Origin / CSRF token 不匹配
    | 'NOT_FOUND'           // 404 — 资源不存在（或不可见，越权伪装）
    | 'RATE_LIMITED'        // 429 — 通用限流

    // 数据
    | 'CONFLICT'            // 409 — 幂等冲突 / 唯一约束
    | 'DATA_INTEGRITY'      // 500 — 数据不一致（RLS 绕过、RPC 返回异常）

    // 服务
    | 'INTERNAL_ERROR'      // 500 — 未分类的内部错误
    | 'SERVICE_UNAVAILABLE';// 503 — Supabase / 下游不可用

export const HTTP_STATUS: Record<ApiErrorCode, number> = {
    UNAUTHORIZED: 401,
    SESSION_EXPIRED: 401,
    FORBIDDEN: 403,
    OTP_INVALID: 400,
    OTP_RATE_LIMITED: 429,
    EMAIL_NOT_VERIFIED: 403,
    BAD_REQUEST: 400,
    CSRF_MISMATCH: 403,
    NOT_FOUND: 404,
    RATE_LIMITED: 429,
    CONFLICT: 409,
    DATA_INTEGRITY: 500,
    INTERNAL_ERROR: 500,
    SERVICE_UNAVAILABLE: 503,
};
