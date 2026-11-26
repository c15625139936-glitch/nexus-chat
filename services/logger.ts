// 轻量结构化 logger：一行 JSON，不引第三方依赖。
// 并发安全：request_id 用 AsyncLocalStorage 隔离，runWithRequestId 内的代码自动透传。

import { AsyncLocalStorage } from 'node:async_hooks';

export type LogLevel = 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

const requestIdStore = new AsyncLocalStorage<string | undefined>();

/** 在独立请求上下文里执行 fn，内部的 getRequestId() 都会读到这个 id。 */
export function runWithRequestId<T>(requestId: string | undefined, fn: () => T): T {
    return requestIdStore.run(requestId ?? undefined, fn);
}

/** 读当前请求的 request_id；不在 runWithRequestId 内时返回 null。 */
export function getRequestId(): string | null {
    return requestIdStore.getStore() ?? null;
}

function emit(level: LogLevel, module_: string, msg: string, fields?: LogFields): void {
    const line = JSON.stringify({
        level,
        ts: new Date().toISOString(),
        module: module_,
        request_id: getRequestId(),
        msg,
        ...(fields ?? {}),
    });
    const dest = level === 'info' ? console.info : level === 'warn' ? console.warn : console.error;
    dest(line);
}

export interface Logger {
    info:  (msg: string, fields?: LogFields) => void;
    warn:  (msg: string, fields?: LogFields) => void;
    error: (msg: string, fields?: LogFields) => void;
}

/** 按模块名创建 logger；每次 info/warn/error 调用都会自动带上当前 request_id。 */
export function createLogger(module_: string): Logger {
    return {
        info:  (msg, f) => emit('info',  module_, msg, f),
        warn:  (msg, f) => emit('warn',  module_, msg, f),
        error: (msg, f) => emit('error', module_, msg, f),
    };
}
