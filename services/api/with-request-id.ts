import { runWithRequestId, getRequestId } from '@/services/logger';
import { resolveRequestId } from './request-context';

type RouteContext = { params: Promise<Record<string, string>> };

/**
 * 包裹 route handler：入口解析 request_id 放进 ALS 上下文，
 * handler 内部及 await 链上的 service 可通过 getRequestId() 读到同一个 id。
 */
export function withRequestId<C extends RouteContext>(
    handler: (req: Request, ctx: C) => Promise<Response>,
) {
    return async (req: Request, ctx: C): Promise<Response> => {
        const requestId = resolveRequestId(req.headers);
        return runWithRequestId(requestId, () => handler(req, ctx));
    };
}

export { getRequestId };
