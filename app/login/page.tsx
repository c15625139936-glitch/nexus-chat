'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { requestOtp, verifyOtp } from '@/services/auth/client';
import { useSession } from '@/components/auth/SessionProvider';

type Step = 'email' | 'sent' | 'verify' | 'success';

export default function LoginPage() {
    const router = useRouter();
    const { refresh } = useSession();
    const [step, setStep] = useState<Step>('email');
    const [email, setEmail] = useState('');
    const [tokenHash, setTokenHash] = useState('');
    const [verificationType, setVerificationType] = useState('');
    const [actionLink, setActionLink] = useState('');
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState<string | null>(null);

    async function handleRequestOtp(e: React.FormEvent) {
        e.preventDefault();
        setBusy(true);
        setErr(null);
        const r = await requestOtp({ email });
        setBusy(false);

        if (!r.ok || !r.data) {
            setErr(r.error?.message ?? '发送失败');
            return;
        }
        setVerificationType(r.data.verification_type);
        setActionLink(r.data.action_link ?? '');
        // 本地 dev BFF 会暴露 token_hash；如果有直接填进表单省手动复制
        if (r.data.token_hash) {
            setTokenHash(r.data.token_hash);
            setStep('verify');
        } else {
            setStep('sent');
        }
    }

    async function handleVerify(e: React.FormEvent) {
        e.preventDefault();
        setBusy(true);
        setErr(null);
        const r = await verifyOtp({ token_hash: tokenHash, verification_type: verificationType });
        setBusy(false);

        if (!r.ok) {
            setErr(r.error?.message ?? '校验失败');
            return;
        }
        setStep('success');
        await refresh();
    }

    return (
        <main style={styles.page}>
            <section style={styles.card}>
                <p style={styles.eyebrow}>Nexus Chat</p>
                <h1 style={styles.h1}>登录</h1>

                {step === 'email' && (
                    <form onSubmit={handleRequestOtp} style={styles.form}>
                        <label style={styles.label}>邮箱地址</label>
                        <input
                            type="email"
                            autoFocus
                            autoComplete="email"
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            placeholder="you@example.com"
                            style={styles.input}
                            required
                        />
                        {err && <p style={styles.err}>{err}</p>}
                        <button type="submit" disabled={busy} style={styles.btn}>
                            {busy ? '发送中...' : '发送登录链接'}
                        </button>
                        <p style={styles.hint}>
                            本地开发请用 Mailpit：{' '}
                            <a href="http://127.0.0.1:54324/" target="_blank" rel="noreferrer">
                                http://127.0.0.1:54324/
                            </a>
                        </p>
                    </form>
                )}

                {step === 'sent' && (
                    <div style={styles.form}>
                        <p>登录链接已发送到 <strong>{email}</strong></p>
                        <p style={styles.hint}>
                            本地 Mailpit 打开{' '}
                            <a href="http://127.0.0.1:54324/" target="_blank" rel="noreferrer">
                                http://127.0.0.1:54324/
                            </a>{' '}
                            点击邮件里的 magiclink，或从邮件里复制 token 回来：
                        </p>
                        {actionLink && (
                            <p style={styles.hint}>
                                直接手动点：{' '}
                                <a href={actionLink} target="_blank" rel="noreferrer">
                                    magiclink
                                </a>
                            </p>
                        )}
                        <button type="button" onClick={() => setStep('verify')} style={styles.btn}>
                            我已拿到 token →
                        </button>
                    </div>
                )}

                {step === 'verify' && (
                    <form onSubmit={handleVerify} style={styles.form}>
                        <label style={styles.label}>token_hash</label>
                        <input
                            type="text"
                            value={tokenHash}
                            onChange={(e) => setTokenHash(e.target.value)}
                            placeholder="从 magiclink URL 里复制 token= 后面那串"
                            style={styles.input}
                            required
                        />
                        <label style={styles.label}>verification_type</label>
                        <input
                            type="text"
                            value={verificationType}
                            onChange={(e) => setVerificationType(e.target.value)}
                            placeholder="signup 或 magiclink"
                            style={styles.input}
                            required
                        />
                        {err && <p style={styles.err}>{err}</p>}
                        <button type="submit" disabled={busy} style={styles.btn}>
                            {busy ? '校验中...' : '完成登录'}
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setStep('email');
                                setErr(null);
                            }}
                            style={styles.link}
                        >
                            ← 重新输入邮箱
                        </button>
                    </form>
                )}

                {step === 'success' && <SuccessRedirect router={router} />}
            </section>
        </main>
    );
}

/** 登录成功后自动跳转（useEffect + 兜底手动按钮） */
function SuccessRedirect({ router }: { router: ReturnType<typeof useRouter> }) {
    useEffect(() => {
        const t = setTimeout(() => router.push('/conversations'), 800);
        return () => clearTimeout(t);
    }, [router]);

    return (
        <div style={styles.form}>
            <p style={{ ...styles.h1, fontSize: 20 }}>✅ 登录成功</p>
            <p>正在跳转首页...</p>
            <button type="button" onClick={() => router.push('/conversations')} style={styles.btn}>
                手动跳转
            </button>
        </div>
    );
}

// 内联样式 — V1 简单够用；后续迁移 CSS Modules / Tailwind
const styles: Record<string, React.CSSProperties> = {
    page: {
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        background: 'var(--bg, #f4f4f5)',
    },
    card: {
        background: '#fff',
        padding: 32,
        borderRadius: 16,
        boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
        width: '100%',
        maxWidth: 360,
    },
    eyebrow: {
        fontSize: 12,
        letterSpacing: 2,
        color: '#71717a',
        margin: 0,
        textTransform: 'uppercase',
    },
    h1: { fontSize: 24, margin: '8px 0 24px', color: '#18181b' },
    form: { display: 'flex', flexDirection: 'column', gap: 12 },
    label: { fontSize: 13, color: '#52525b', marginTop: 4 },
    input: {
        padding: '10px 12px',
        border: '1px solid #d4d4d8',
        borderRadius: 8,
        fontSize: 14,
        outline: 'none',
    },
    btn: {
        padding: '12px 16px',
        background: '#18181b',
        color: '#fff',
        border: 'none',
        borderRadius: 8,
        fontSize: 14,
        cursor: 'pointer',
        marginTop: 8,
    },
    link: {
        background: 'transparent',
        border: 'none',
        color: '#52525b',
        cursor: 'pointer',
        padding: 0,
        fontSize: 13,
        textAlign: 'left',
        marginTop: 4,
    },
    err: { color: '#dc2626', fontSize: 13, margin: 0 },
    hint: { color: '#71717a', fontSize: 12, margin: 0 },
};
