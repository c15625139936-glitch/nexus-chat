'use client';

import { useEffect } from 'react';
import { useSession } from '@/components/auth/SessionProvider';

export default function Home() {
    const { user, loading } = useSession();

    useEffect(() => {
        if (loading) return;
        // 已登录 → 会话列表；未登录 → 登录页
        window.location.href = user ? '/conversations' : '/login';
    }, [loading, user]);

    return (
        <main style={wrap}>
            <p>跳转中...</p>
        </main>
    );
}

const wrap: React.CSSProperties = {
    minHeight: '100dvh',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: '#71717a',
};
