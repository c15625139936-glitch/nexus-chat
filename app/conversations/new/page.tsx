'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { createConversation } from '@/services/auth/client';
import { useSession } from '@/components/auth/SessionProvider';

export default function NewConversationPage() {
    const router = useRouter();
    const { user } = useSession();
    const [identifier, setIdentifier] = useState('');
    const [mode, setMode] = useState<'email' | 'phone'>('email');
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState<string | null>(null);

    async function handleSubmit(e: React.FormEvent) {
        e.preventDefault();
        setBusy(true);
        setErr(null);
        const r = await createConversation(identifier.trim(), mode);
        setBusy(false);
        if (!r.ok) {
            setErr(r.error?.message ?? '创建失败');
            return;
        }
        // 成功 → 跳会话详情
        router.push(`/conversations/${r.data!.conversation.id}/messages`);
    }

    return (
        <main style={styles.shell}>
            <header style={styles.header}>
                <button onClick={() => router.back()} style={styles.backBtn}>‹</button>
                <h1 style={styles.title}>发起会话</h1>
                <div style={{ width: 36 }} />
            </header>
            <form onSubmit={handleSubmit} style={styles.form}>
                <div style={styles.tabs}>
                    <button
                        type="button"
                        onClick={() => setMode('email')}
                        style={{ ...styles.tab, ...(mode === 'email' ? styles.tabActive : {}) }}
                    >
                        邮箱
                    </button>
                    <button
                        type="button"
                        onClick={() => setMode('phone')}
                        style={{ ...styles.tab, ...(mode === 'phone' ? styles.tabActive : {}) }}
                    >
                        手机号
                    </button>
                </div>

                {mode === 'email' && (
                    <>
                        <label style={styles.label}>对方邮箱</label>
                        <input
                            type="email"
                            autoFocus
                            value={identifier}
                            onChange={(e) => setIdentifier(e.target.value)}
                            placeholder="b@test.local"
                            style={styles.input}
                            required
                        />
                    </>
                )}
                {mode === 'phone' && (
                    <>
                        <label style={styles.label}>对方手机号（E.164）</label>
                        <input
                            type="tel"
                            autoFocus
                            value={identifier}
                            onChange={(e) => setIdentifier(e.target.value)}
                            placeholder="+86 13800138000"
                            style={styles.input}
                        />
                        <p style={styles.hint}>手机号查找通道待 AUTH-03 解锁，当前请用邮箱</p>
                    </>
                )}

                {err && <p style={styles.err}>{err}</p>}
                <button type="submit" disabled={busy} style={styles.btn}>
                    {busy ? '创建中...' : '发起会话'}
                </button>
            </form>

            {user && (
                <p style={styles.selftip}>当前账号：{user.name}（{user.id.slice(0, 8)}）</p>
            )}
        </main>
    );
}

const styles: Record<string, React.CSSProperties> = {
    shell: {
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--bg, #f4f4f5)',
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
    },
    header: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '12px 16px',
        background: '#fff',
        borderBottom: '1px solid #e4e4e7',
    },
    backBtn: { background: 'none', border: 'none', fontSize: 28, color: '#18181b', cursor: 'pointer' },
    title: { fontSize: 17, fontWeight: 600, margin: 0, color: '#18181b' },
    form: { padding: 20, display: 'flex', flexDirection: 'column', gap: 12 },
    tabs: { display: 'flex', gap: 8, marginBottom: 8 },
    tab: {
        flex: 1, padding: '10px', background: '#fff', border: '1px solid #d4d4d8',
        borderRadius: 8, fontSize: 14, cursor: 'pointer', color: '#52525b',
    },
    tabActive: { background: '#18181b', color: '#fff', borderColor: '#18181b' },
    label: { fontSize: 13, color: '#52525b', marginTop: 4 },
    input: {
        padding: '12px 14px', border: '1px solid #d4d4d8', borderRadius: 8,
        fontSize: 14, outline: 'none', background: '#fff',
    },
    btn: {
        padding: '12px 16px', background: '#18181b', color: '#fff',
        border: 'none', borderRadius: 8, fontSize: 14, cursor: 'pointer', marginTop: 8,
    },
    err: { color: '#dc2626', fontSize: 13, margin: 0 },
    hint: { color: '#71717a', fontSize: 12, margin: 0 },
    selftip: {
        textAlign: 'center', color: '#a1a1aa', fontSize: 12,
        marginTop: 'auto', padding: 16,
    },
};
