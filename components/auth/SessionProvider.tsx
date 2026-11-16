'use client';

import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { getCurrentUser, logout as apiLogout, type CurrentUser } from '@/services/auth/client';

interface SessionState {
    /** 是否正在加载初始会话 / 正在进行某个网络请求 */
    loading: boolean;
    /** 当前用户 — null 表示未登录 */
    user: CurrentUser | null;
    /** 最近一次错误（供 UI 展示） */
    error: string | null;
    /** 主动刷新会话（比如登录后立刻调） */
    refresh: () => Promise<void>;
    /** 登出（清 cookie + 清客户端状态） */
    signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionState | null>(null);

/**
 * 客户端会话 Provider。
 * - 初始化时 GET /users/me 检查 HttpOnly cookie 是否有效
 * - 只在内存管理 user 状态，浏览器完全不碰 Supabase token
 * - 登录/登出后由调用方显式调用 refresh
 *
 * 注意：
 * - 浏览器端绝不要从 localStorage / sessionStorage 读任何长期 token
 * - 所有鉴权凭据都在 HttpOnly cookie 里（由浏览器自动带 credentials: 'include'）
 */
export function SessionProvider({ children }: { children: React.ReactNode }) {
    const [user, setUser] = useState<CurrentUser | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const refresh = useCallback(async () => {
        try {
            const r = await getCurrentUser();
            setError(null);
            if (r.ok && r.data) {
                setUser(r.data.user);
            } else {
                setUser(null);
                if (r.error?.code !== 'UNAUTHORIZED') {
                    setError(r.error?.message ?? '会话检查失败');
                }
            }
        } catch {
            setUser(null);
            setError('会话检查失败');
        } finally {
            setLoading(false);
        }
    }, []);

    const signOut = useCallback(async () => {
        await apiLogout();
        setUser(null);
        setError(null);
    }, []);

    useEffect(() => {
        // setState 发生在 refresh 内部 await 之后，但规则无法跨异步边界分析
        // eslint-disable-next-line react-hooks/set-state-in-effect
        refresh();
    }, [refresh]);

    return (
        <SessionContext.Provider value={{ loading, user, error, refresh, signOut }}>
            {children}
        </SessionContext.Provider>
    );
}

/** 组件 hook — null 表示还没初始化或未包裹 SessionProvider */
export function useSession(): SessionState {
    const ctx = useContext(SessionContext);
    if (!ctx) {
        throw new Error('useSession 必须在 <SessionProvider> 内使用');
    }
    return ctx;
}
