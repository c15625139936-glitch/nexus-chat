'use client';

// Nexus Chat — 隐私设置 / 已读回执开关
// 交互与文案参考：
//   - Signal：Settings → Privacy → Read Receipts
//   - WhatsApp：Privacy → Read receipts
// 两者都采用"对等关闭"：关掉后也看不到别人的已读。

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { getReadReceiptSetting, setReadReceiptsEnabled } from '@/services/auth/client';

export default function PrivacySettingsPage() {
    const router = useRouter();

    const [enabled, setEnabled] = useState<boolean | null>(null);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            const r = await getReadReceiptSetting();
            if (cancelled) return;
            if (!r.ok) {
                setError(r.error?.message ?? '加载隐私设置失败');
                return;
            }
            setEnabled(r.data!.read_receipts_enabled);
        })();
        return () => { cancelled = true; };
    }, []);

    async function onToggle(next: boolean) {
        if (saving || enabled === null) return;
        setSaving(true);
        setError(null);
        setNotice(null);

        const r = await setReadReceiptsEnabled(next);
        setSaving(false);

        if (!r.ok) {
            setError(r.error?.message ?? '保存失败，请重试');
            return;
        }
        setEnabled(r.data!.read_receipts_enabled);
        setNotice(next ? '已开启已读回执' : '已关闭，并清除历史已读记录');
    }

    const checked = enabled === true;

    return (
        <main style={styles.shell}>
            <header style={styles.header}>
                <button onClick={() => router.back()} style={styles.backBtn} aria-label="返回">‹</button>
                <h1 style={styles.title}>隐私</h1>
                <div style={{ width: 36 }} />
            </header>

            <section style={styles.body}>
                {enabled === null && !error && (
                    <div style={styles.center}>加载中...</div>
                )}

                {error && (
                    <div style={styles.errorBox}>
                        <p style={{ margin: 0 }}>{error}</p>
                        <button onClick={() => window.location.reload()} style={styles.btn}>重试</button>
                    </div>
                )}

                {enabled !== null && (
                    <>
                        <div style={styles.card}>
                            <div style={styles.cardTop}>
                                <div style={{ minWidth: 0 }}>
                                    <div style={styles.cardTitle}>已读回执</div>
                                    <div style={styles.cardDesc}>
                                        开启后，对方能看到你已读消息；关闭后将不再发送。
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={checked}
                                    aria-label="已读回执"
                                    disabled={saving}
                                    onClick={() => onToggle(!checked)}
                                    style={{
                                        ...styles.switch,
                                        background: checked ? '#18181b' : '#e4e4e7',
                                        opacity: saving ? 0.6 : 1,
                                    }}
                                >
                                    <span style={{
                                        ...styles.knob,
                                        transform: checked ? 'translateX(20px)' : 'translateX(0)',
                                    }} />
                                </button>
                            </div>
                        </div>

                        {notice && <div style={styles.notice}>{notice}</div>}

                        <div style={styles.noteCard}>
                            <p style={styles.noteTitle}>关于隐私</p>
                            <ul style={styles.noteList}>
                                <li>
                                    对等规则：关闭回执后，你也看不到对方的已读状态
                                    （与 Signal、WhatsApp 一致）。
                                </li>
                                <li>
                                    已读状态只用于 1:1 会话的「已读 / 未读」，
                                    不会展示具体的阅读时间。
                                </li>
                                <li>
                                    已读回执与在线状态无关：我们不会记录或展示你的
                                    「最后在线时间」。
                                </li>
                                <li>
                                    关闭时会清除历史已读记录，重新开启不会追溯披露
                                    关闭期间的阅读行为。
                                </li>
                            </ul>
                        </div>
                    </>
                )}
            </section>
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
        flexShrink: 0,
    },
    backBtn: { background: 'none', border: 'none', fontSize: 28, color: '#18181b', cursor: 'pointer' },
    title: { fontSize: 17, fontWeight: 600, margin: 0, color: '#18181b' },
    body: { flex: 1, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 },
    center: { textAlign: 'center', color: '#71717a', fontSize: 14, padding: 24 },
    errorBox: {
        background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c',
        borderRadius: 12, padding: 14, display: 'flex', flexDirection: 'column', gap: 10,
    },
    card: {
        background: '#fff',
        border: '1px solid #e4e4e7',
        borderRadius: 14,
        padding: '14px 16px',
    },
    cardTop: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
    },
    cardTitle: { fontSize: 15, fontWeight: 600, color: '#18181b' },
    cardDesc: { fontSize: 12, color: '#71717a', marginTop: 4, lineHeight: 1.5 },
    switch: {
        width: 46,
        height: 26,
        borderRadius: 13,
        border: 'none',
        padding: 2,
        flexShrink: 0,
        cursor: 'pointer',
        transition: 'background 160ms ease',
        display: 'flex',
        alignItems: 'center',
    },
    knob: {
        width: 22,
        height: 22,
        borderRadius: 11,
        background: '#fff',
        boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
        transition: 'transform 160ms ease',
        display: 'block',
    },
    notice: {
        fontSize: 13,
        color: '#166534',
        background: '#f0fdf4',
        border: '1px solid #bbf7d0',
        borderRadius: 10,
        padding: '10px 12px',
    },
    noteCard: {
        background: '#fafafa',
        border: '1px solid #e4e4e7',
        borderRadius: 14,
        padding: '14px 16px',
    },
    noteTitle: { fontSize: 13, fontWeight: 600, color: '#3f3f46', margin: '0 0 8px' },
    noteList: {
        margin: 0,
        paddingLeft: 18,
        color: '#52525b',
        fontSize: 12.5,
        lineHeight: 1.7,
    },
    btn: {
        alignSelf: 'flex-start',
        padding: '8px 14px',
        background: '#18181b',
        color: '#fff',
        border: 'none',
        borderRadius: 8,
        fontSize: 13,
        cursor: 'pointer',
    },
};
