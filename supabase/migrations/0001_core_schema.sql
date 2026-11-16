-- ============================================================
-- Nexus Chat · 六表核心 Schema + RLS
-- 版本：0001_core_schema.sql
-- 依赖：Supabase PostgreSQL 15+ / Supabase Auth
-- 说明：
--   1. users 与 auth.users 一对一，触发器自动同步
--   2. 所有业务表启用 RLS，默认 deny
--   3. 辅助函数使用 security definer 避免策略自引用递归
--   4. 不包含群聊、管理员、email、在线状态、已读等字段
--   5. 建表顺序按外键依赖：users → identities → conversations →
--      members → media_assets → messages → 再补交叉外键
-- ============================================================

create extension if not exists pgcrypto with schema extensions;

-- ------------------------------------------------------------
-- 1. users：公开用户资料（与 auth.users 一对一）
-- ------------------------------------------------------------
create table if not exists public.users (
    id           uuid primary key
                   references auth.users (id) on delete cascade,
    name         text not null check (length(btrim(name)) between 1 and 40),
    avatar_url   text,
    created_at   timestamptz not null default now(),
    updated_at   timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    insert into public.users (id, name, avatar_url)
    values (
        new.id,
        coalesce(
            new.raw_user_meta_data ->> 'name',
            new.raw_user_meta_data ->> 'full_name',
            split_part(coalesce(new.email, ''), '@', 1),
            '用户'
        ),
        new.raw_user_meta_data ->> 'avatar_url'
    )
    on conflict (id) do nothing;
    return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
    after insert on auth.users
    for each row
    execute function public.handle_new_user();

revoke all on function public.handle_new_user() from public;

create or replace function public.set_users_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists trg_users_set_updated_at on public.users;
create trigger trg_users_set_updated_at
    before update on public.users
    for each row
    execute function public.set_users_updated_at();

-- ------------------------------------------------------------
-- 2. user_identities：服务端手机号身份索引
-- ------------------------------------------------------------
create table if not exists public.user_identities (
    user_id         uuid primary key
                      references public.users (id) on delete cascade,
    phone_hash      text not null unique,
    phone_last4     text not null check (length(phone_last4) = 4),
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
);

create or replace function public.set_identities_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists trg_identities_set_updated_at on public.user_identities;
create trigger trg_identities_set_updated_at
    before update on public.user_identities
    for each row
    execute function public.set_identities_updated_at();

-- ------------------------------------------------------------
-- 3. conversations：唯一 1:1 私聊会话
--    last_message_id 暂不加 FK（messages 表还没建）
-- ------------------------------------------------------------
create table if not exists public.conversations (
    id                      uuid primary key default gen_random_uuid(),
    pair_key                text not null unique,
    last_seq                bigint not null default 0 check (last_seq >= 0),
    last_message_id         uuid,  -- 交叉 FK，messages 建好后 ALTER ADD
    last_message_preview    text,
    last_message_at         timestamptz,
    created_at              timestamptz not null default now(),
    updated_at              timestamptz not null default now()
);

create or replace function public.set_conversations_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists trg_conversations_set_updated_at on public.conversations;
create trigger trg_conversations_set_updated_at
    before update on public.conversations
    for each row
    execute function public.set_conversations_updated_at();

comment on column public.conversations.pair_key is
    '由两名成员 UUID 排序后拼接生成，保证同对用户只有一个会话';

comment on column public.conversations.last_seq is
    '会话内消息序号分配器；由 RPC 原子递增，客户端不得直接修改';

-- ------------------------------------------------------------
-- 4. members：私聊成员（恰好两名）
-- ------------------------------------------------------------
create table if not exists public.members (
    user_id         uuid not null
                      references public.users (id) on delete cascade,
    conversation_id uuid not null
                      references public.conversations (id) on delete cascade,
    created_at      timestamptz not null default now(),
    primary key (user_id, conversation_id)
);

create index if not exists members_conversation_id_idx
    on public.members (conversation_id);

-- ------------------------------------------------------------
-- 5. media_assets：私有媒体资产（在 messages 之前建，因为 messages.media_id 引用它）
-- ------------------------------------------------------------
create table if not exists public.media_assets (
    id              uuid primary key default gen_random_uuid(),
    owner_id        uuid not null
                      references public.users (id) on delete cascade,
    storage_key     text not null,
    kind            text not null check (kind in ('image', 'voice')),
    mime_type       text,
    size_bytes      bigint,
    width           integer,
    height          integer,
    duration_ms     integer,
    status          text not null default 'uploading'
                      check (status in ('uploading', 'processing', 'ready', 'failed')),
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now()
);

create or replace function public.set_media_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists trg_media_set_updated_at on public.media_assets;
create trigger trg_media_set_updated_at
    before update on public.media_assets
    for each row
    execute function public.set_media_updated_at();

-- ------------------------------------------------------------
-- 6. messages：持久化消息
--    media_id FK 引用 media_assets（已建好）
-- ------------------------------------------------------------
create table if not exists public.messages (
    id              uuid primary key default gen_random_uuid(),
    conversation_id uuid not null
                      references public.conversations (id) on delete cascade,
    sender_id       uuid not null
                      references public.users (id) on delete cascade,
    seq             bigint not null check (seq > 0),
    client_msg_id   text not null,
    payload_hash    text not null,
    type            text not null check (type in ('text', 'image', 'voice')),
    content         text,
    media_id        uuid references public.media_assets (id) on delete restrict,
    created_at      timestamptz not null default now(),
    constraint messages_seq_unique
        unique (conversation_id, seq),
    constraint messages_client_unique
        unique (conversation_id, sender_id, client_msg_id),
    constraint messages_content_text_check
        check (type <> 'text' or (content is not null and length(btrim(content)) between 1 and 4000)),
    constraint messages_media_required_check
        check (type not in ('image', 'voice') or media_id is not null)
);

create index if not exists messages_conversation_seq_idx
    on public.messages (conversation_id, seq desc);

create index if not exists messages_conversation_created_idx
    on public.messages (conversation_id, created_at desc);

-- 同一媒体最多绑定一条消息（唯一索引，partial）
create unique index if not exists messages_media_id_unique
    on public.messages (media_id)
    where media_id is not null;

-- ------------------------------------------------------------
-- 7. 补交叉外键：conversations.last_message_id → messages
-- ------------------------------------------------------------
do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conname = 'conversations_last_message_id_fkey'
          and conrelid = 'public.conversations'::regclass
    ) then
        alter table public.conversations
            add constraint conversations_last_message_id_fkey
            foreign key (last_message_id)
            references public.messages (id)
            on delete set null;
    end if;
end $$;

-- ------------------------------------------------------------
-- 8. messages 禁止 update 和 delete（trigger + RLS 双重保险）
-- ------------------------------------------------------------
create or replace function public.fn_messages_deny_update()
returns trigger
language plpgsql
as $$
begin
    raise exception 'messages are immutable after commit';
end;
$$;

drop trigger if exists trg_messages_deny_update on public.messages;
create trigger trg_messages_deny_update
    before update on public.messages
    for each row
    execute function public.fn_messages_deny_update();

drop trigger if exists trg_messages_deny_delete on public.messages;
create trigger trg_messages_deny_delete
    before delete on public.messages
    for each row
    execute function public.fn_messages_deny_update();

revoke all on function public.fn_messages_deny_update() from public;

-- ============================================================
-- 9. 辅助函数（SECURITY DEFINER）
-- ============================================================

create or replace function public.generate_pair_key(p_user_a uuid, p_user_b uuid)
returns text
language sql
immutable
as $$
    select case
        when p_user_a < p_user_b then p_user_a::text || '|' || p_user_b::text
        else p_user_b::text || '|' || p_user_a::text
    end;
$$;

revoke all on function public.generate_pair_key(uuid, uuid) from public;
grant execute on function public.generate_pair_key(uuid, uuid) to authenticated;

create or replace function public.is_conversation_member(p_conversation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select exists (
        select 1 from public.members
        where conversation_id = p_conversation_id
          and user_id = auth.uid()
    );
$$;

revoke all on function public.is_conversation_member(uuid) from public;
grant execute on function public.is_conversation_member(uuid) to authenticated;

create or replace function public.is_conversation_participant(
    p_conversation_id uuid,
    p_user_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select exists (
        select 1 from public.members
        where conversation_id = p_conversation_id
          and user_id = p_user_id
    );
$$;

revoke all on function public.is_conversation_participant(uuid, uuid) from public;
grant execute on function public.is_conversation_participant(uuid, uuid) to authenticated;

-- ============================================================
-- 10. RLS
-- ============================================================

alter table public.users             enable row level security;
alter table public.user_identities   enable row level security;
alter table public.conversations     enable row level security;
alter table public.members           enable row level security;
alter table public.messages          enable row level security;
alter table public.media_assets      enable row level security;

revoke all on public.users             from public;
revoke all on public.user_identities   from public;
revoke all on public.conversations     from public;
revoke all on public.members           from public;
revoke all on public.messages          from public;
revoke all on public.media_assets      from public;

grant usage on schema public to authenticated;

-- ---- users ----
grant select on public.users to authenticated;
grant update (name, avatar_url) on public.users to authenticated;

drop policy if exists users_select_policy on public.users;
create policy users_select_policy on public.users
    for select to authenticated
    using (
        id = auth.uid()
        or exists (
            select 1 from public.members mine
            join public.members theirs
              on theirs.conversation_id = mine.conversation_id
            where mine.user_id = auth.uid()
              and theirs.user_id = public.users.id
        )
    );

drop policy if exists users_update_policy on public.users;
create policy users_update_policy on public.users
    for update to authenticated
    using (id = auth.uid());

-- ---- user_identities ----
-- 全拒绝，仅 SECURITY DEFINER 函数访问
drop policy if exists identities_all_policy on public.user_identities;
create policy identities_all_policy on public.user_identities
    for all to authenticated
    using (false);

-- ---- conversations ----
grant select, update on public.conversations to authenticated;

drop policy if exists conversations_select_policy on public.conversations;
create policy conversations_select_policy on public.conversations
    for select to authenticated
    using (public.is_conversation_member(id));

drop policy if exists conversations_update_policy on public.conversations;
create policy conversations_update_policy on public.conversations
    for update to authenticated
    using (public.is_conversation_member(id))
    with check (
        -- 禁止修改 pair_key 和 last_seq（通过子查询保证等于原值）
        pair_key = (select c2.pair_key from public.conversations c2 where c2.id = public.conversations.id)
        and last_seq = (select c2.last_seq from public.conversations c2 where c2.id = public.conversations.id)
    );

-- ---- members ----
grant select on public.members to authenticated;

drop policy if exists members_select_policy on public.members;
create policy members_select_policy on public.members
    for select to authenticated
    using (user_id = auth.uid() or public.is_conversation_member(conversation_id));

-- ---- messages ----
grant select, insert on public.messages to authenticated;

drop policy if exists messages_select_policy on public.messages;
create policy messages_select_policy on public.messages
    for select to authenticated
    using (public.is_conversation_member(conversation_id));

-- 禁止直接 insert，只能通过 RPC（SECURITY DEFINER）
drop policy if exists messages_insert_policy on public.messages;
create policy messages_insert_policy on public.messages
    for insert to authenticated
    with check (false);

-- ---- media_assets ----
grant select, insert, update on public.media_assets to authenticated;

drop policy if exists media_select_policy on public.media_assets;
create policy media_select_policy on public.media_assets
    for select to authenticated
    using (
        owner_id = auth.uid()
        or exists (
            select 1 from public.messages m
            join public.members mem
              on mem.conversation_id = m.conversation_id
            where m.media_id = public.media_assets.id
              and mem.user_id = auth.uid()
        )
    );

drop policy if exists media_insert_policy on public.media_assets;
create policy media_insert_policy on public.media_assets
    for insert to authenticated
    with check (owner_id = auth.uid());

drop policy if exists media_update_policy on public.media_assets;
create policy media_update_policy on public.media_assets
    for update to authenticated
    using (owner_id = auth.uid());
