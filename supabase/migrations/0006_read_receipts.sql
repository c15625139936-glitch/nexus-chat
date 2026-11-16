-- ============================================================
-- Nexus Chat · 消息已读回执
-- 版本：0006_read_receipts.sql
-- 前置：0001_core_schema.sql + 0002_private_conversation.sql + 0003_message_transaction.sql
--
-- 设计：1:1 私聊使用「已读水位线」（last_read_seq），而不是逐条消息记录。
--   - 每个成员在每个会话中只有一行；
--   - last_read_seq 及之前的所有消息都视为已读；
--   - 写入只能通过 mark_conversation_read RPC（SECURITY DEFINER）；
--   - 读取走 RLS：会话双方都能读到彼此的水位线，
--     发送方据此判断自己的消息是否已被对方阅读。
-- ============================================================

create table if not exists public.read_receipts (
    conversation_id uuid not null
                      references public.conversations (id) on delete cascade,
    user_id         uuid not null
                      references public.users (id) on delete cascade,
    last_read_seq   bigint not null default 0 check (last_read_seq >= 0),
    updated_at      timestamptz not null default now(),
    primary key (conversation_id, user_id)
);

comment on table public.read_receipts is
    '会话级已读水位线：last_read_seq 及之前的消息均视为已读';
comment on column public.read_receipts.last_read_seq is
    '单调递增；写入时不会回退，也不会超过 conversations.last_seq';

-- ------------------------------------------------------------
-- RLS：双方成员可读，写入只允许 RPC
-- ------------------------------------------------------------
alter table public.read_receipts enable row level security;

revoke all on public.read_receipts from public;
grant select on public.read_receipts to authenticated;
-- 显式回收 Supabase 默认授予 authenticated/anon 的写权限：
-- 所有写入必须经过 mark_conversation_read（SECURITY DEFINER）
revoke all on public.read_receipts from anon;
revoke insert, update, delete on public.read_receipts from authenticated;

drop policy if exists read_receipts_select_policy on public.read_receipts;
create policy read_receipts_select_policy on public.read_receipts
    for select to authenticated
    using (public.is_conversation_member(conversation_id));

-- ------------------------------------------------------------
-- RPC：标记已读到 p_last_read_seq
--   1. 校验登录身份与会话成员身份
--   2. 水位线夹紧到 conversations.last_seq，防止「读到未来消息」
--   3. upsert + greatest() 保证单调不回退
-- ------------------------------------------------------------
create or replace function public.mark_conversation_read(
    p_conversation_id uuid,
    p_last_read_seq   bigint
)
returns table (
    conversation_id uuid,
    user_id         uuid,
    last_read_seq   bigint,
    updated_at      timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
-- RETURNS TABLE 会创建同名输出变量（conversation_id 等），
-- 与 INSERT 的目标列名冲突；显式指示优先按列解析。
#variable_conflict use_column
declare
    v_user_id         uuid := auth.uid();
    v_conv_last_seq   bigint;
    v_effective_seq   bigint;
begin
    if v_user_id is null then
        raise exception 'NOT_AUTHENTICATED';
    end if;

    if p_last_read_seq is null or p_last_read_seq < 0 then
        raise exception 'INVALID_READ_SEQ';
    end if;

    select c.last_seq into v_conv_last_seq
    from public.conversations c
    where c.id = p_conversation_id
      and public.is_conversation_participant(p_conversation_id, v_user_id);

    if not found then
        raise exception 'CONVERSATION_NOT_FOUND';
    end if;

    v_effective_seq := least(p_last_read_seq, v_conv_last_seq);

    insert into public.read_receipts as rr (
        conversation_id, user_id, last_read_seq, updated_at
    )
    values (
        p_conversation_id, v_user_id, v_effective_seq, now()
    )
    on conflict (conversation_id, user_id) do update
        set last_read_seq = greatest(rr.last_read_seq, excluded.last_read_seq),
            updated_at = case
                when excluded.last_read_seq > rr.last_read_seq then now()
                else rr.updated_at
            end
    returning rr.conversation_id, rr.user_id, rr.last_read_seq, rr.updated_at
    into conversation_id, user_id, last_read_seq, updated_at;

    return next;
end;
$$;

revoke all on function public.mark_conversation_read(uuid, bigint) from public;
grant execute on function public.mark_conversation_read(uuid, bigint) to authenticated;

-- ------------------------------------------------------------
-- Realtime：发送方需要实时看到对方水位线更新
--   replica identity full 保证 UPDATE 事件携带完整行
-- ------------------------------------------------------------
alter table public.read_receipts replica identity full;

do $$
begin
    if not exists (
        select 1 from pg_publication where pubname = 'supabase_realtime'
    ) then
        create publication supabase_realtime;
    end if;

    if not exists (
        select 1
        from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = 'read_receipts'
    ) then
        execute format(
            'alter publication supabase_realtime add table %I.%I',
            'public', 'read_receipts'
        );
    end if;
end $$;
