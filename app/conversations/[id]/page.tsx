// 旧详情页的兜底 redirect — 所有 /conversations/[id] 自动跳转到 messages 页
import { redirect } from 'next/navigation';

export default async function LegacyConversationDetailPage({
    params,
}: {
    params: Promise<{ id: string }>;
}) {
    const { id } = await params;
    redirect(`/conversations/${encodeURIComponent(id)}/messages`);
}
