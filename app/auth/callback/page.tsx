'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { verifyOtp } from '@/services/auth/client';
import { useSession } from '@/components/auth/SessionProvider';

/**
 * Supabase magiclink 点击后的 redirect 目标。
 * URL 形如: /auth/callback?token=xxx&type=signup&email=...
 * Client Component 解析 query → 调 /api/v1/auth/otp/verify → 成功后 HttpOnly cookie 已写入
 * → refresh session → 跳首页。
 */
export default function AuthCallbackPage() {
    const router = useRouter();
    const { refresh } = useSession();
    const [status, setStatus] = useState<'loading' | 'ok' | 'err'>('loading');
    const [msg, setMsg] = useState('正在验证登录...');

    useEffect(() => {
        async function run() {
            const params = new URLSearchParams(window.location.search);
            const tokenHash = params.get('token');
            const verificationType = params.get('type');

            if (!tokenHash || !verificationType) {
                setStatus('err');
                setMsg('URL 里缺 token 或 type 参数');
                return;
            }

            const r = await verifyOtp({ token_hash: tokenHash, verification_type: verificationType });
            if (!r.ok) {
                setStatus('err');
                setMsg(r.error?.message ?? '登录失败');
                return;
            }

            // HttpOnly cookie 由 BFF 在 verifyOtp 里 set-cookie 写好，现在 refresh 客户端状态
            await refresh();
            setStatus('ok');
            setMsg('登录成功，跳转首页...');
            setTimeout(() => {
                router.push('/');
            }, 500);
        }
        run();
    }, [router,refresh]);

    return (
        <main style={center}>
            <h1 style={h1}>{status === 'loading' ? '验证中...' : status === 'ok' ? '✅ 登录成功' : '❌ 登录失败'}</h1>
            <p style={{ color: status === 'err' ? '#dc2626' : '#71717a' }}>{msg}</p>
            {status === 'err' && (
                <Link href="/login" style={link}>
                    返回登录页
                </Link>
            )}
        </main>
    );
}

const center: React.CSSProperties = {
    minHeight: '100vh',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 8,
};
const h1: React.CSSProperties = { fontSize: 20, color: '#18181b', margin: 0 };
const link: React.CSSProperties = { color: '#52525b', fontSize: 14 };
