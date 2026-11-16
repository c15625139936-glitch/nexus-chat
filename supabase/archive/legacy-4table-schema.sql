-- ============================================================
-- Nexus Chat · Supabase Database Schema
-- PostgreSQL 15+ / Supabase
-- 说明：
--   1. public.users 与 auth.users 一对一，由触发器自动同步
--   2. 所有业务表启用 RLS，策略通过 security definer 辅助函数判断成员关系
--      （避免 members 策略自引用导致的 infinite recursion）
--   3. 消息对客户端不可更新、不可删除，保证发出后内容不可篡改
-- ============================================================

-- ------------------------------------------------------------
-- 0. 扩展
-- ------------------------------------------------------------
create extension if not exists pgcrypto;

-- ------------------------------------------------------------
-- 1. 表结构
-- ------------------------------------------------------------

-- 用户资料表：id 与 auth.users 一一对应
create table if not exists public.users (
    id          uuid primary key default gen_random_uuid()
                    references auth.users (id) on delete cascade,
    name        text not null,
    email       text,
    avatar_url  text,
    created_at  timestamptz not null default now()
);

-- 邮箱唯一（忽略大小写，允许为空，兼容手机号注册用户）
create unique index if not exists users_email_unique_idx
    on public.users (lower(email))
    where email is not null;

-- 会话表
create table if not exists public.conversations (
    id          uuid primary key default gen_random_uuid(),
    name        text,
    type        text not null
                    check (type in ('private', 'group')),
    created_at  timestamptz not null default now(),
    constraint conversations_group_name_check
        check (type <> 'group' or name is not null)
);

-- 成员表：User 与 Conversation 的连接实体
create table if not exists public.members (
    user_id         uuid not null
                        references public.users (id) on delete cascade,
    conversation_id uuid not null
                        references public.conversations (id) on delete cascade,
    role            text not null default 'member'
                        check (role in ('admin', 'member')),
    created_at      timestamptz not null default now(),
    primary key (user_id, conversation_id)
);

create index if not exists members_conversation_id_idx
    on public.members (conversation_id);

-- 消息表
create table if not exists public.messages (
    id              uuid primary key default gen_random_uuid(),
    content         text not null
                        check (length(btrim(content)) > 0),
    user_id         uuid not null
                        references public.users (id) on delete cascade,
    conversation_id uuid not null
                        references public.conversations (id) on delete cascade,
    created_at      timestamptz not null default now()
);

-- 聊天记录查询的核心复合索引
create index if not exists messages_conversation_created_idx
    on public.messages (conversation_id, created_at);

-- ------------------------------------------------------------
-- 2. 辅助函数（security definer，绕过 RLS 以避免策略递归）
-- ------------------------------------------------------------

create or replace function public.is_conversation_member(p_conversation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select exists (
        select 1
        from public.members m
        where m.conversation_id = p_conversation_id
          and m.user_id = auth.uid()
    );
$$;

create or replace function public.is_conversation_admin(p_conversation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select exists (
        select 1
        from public.members m
        where m.conversation_id = p_conversation_id
          and m.user_id = auth.uid()
          and m.role = 'admin'
    );
$$;

create or replace function public.shares_conversation(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select p_user_id = auth.uid()
        or exists (
            select 1
            from public.members mine
            join public.members theirs
              on theirs.conversation_id = mine.conversation_id
            where mine.user_id = auth.uid()
              and theirs.user_id = p_user_id
        );
$$;

revoke all on function public.is_conversation_member(uuid) from public;
revoke all on function public.is_conversation_admin(uuid) from public;
revoke all on function public.shares_conversation(uuid) from public;
grant execute on function public.is_conversation_member(uuid) to authenticated;
grant execute on function public.is_conversation_admin(uuid) to authenticated;
grant execute on function public.shares_conversation(uuid) to authenticated;

-- ------------------------------------------------------------
-- 3. 触发器：auth.users -> public.users
-- ------------------------------------------------------------

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    insert into public.users (id, name, email, avatar_url)
    values (
        new.id,
        coalesce(
            new.raw_user_meta_data ->> 'name',
            new.raw_user_meta_data ->> 'full_name',
            split_part(coalesce(new.email, ''), '@', 1),
            'user'
        ),
        new.email,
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

-- ------------------------------------------------------------
-- 4. 触发器：创建会话时自动将当前用户写入 members（admin）
-- ------------------------------------------------------------

create or replace function public.handle_new_conversation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    if auth.uid() is null then
        return new;
    end if;

    insert into public.members (user_id, conversation_id, role)
    values (auth.uid(), new.id, 'admin')
    on conflict (user_id, conversation_id) do nothing;

    return new;
end;
$$;

drop trigger if exists on_conversation_created on public.conversations;
create trigger on_conversation_created
    after insert on public.conversations
    for each row
    execute function public.handle_new_conversation();

revoke all on function public.handle_new_conversation() from public;

-- ------------------------------------------------------------
-- 5. 行级安全（RLS）
-- ------------------------------------------------------------

alter table public.users         enable row level security;
alter table public.conversations enable row level security;
alter table public.members       enable row level security;
alter table public.messages      enable row level security;

-- users：只能读自己与同一会话内的其他成员，只能改自己
drop policy if exists users_select_self_or_peer on public.users;
create policy users_select_self_or_peer
    on public.users
    for select
    to authenticated
    using (id = auth.uid() or public.shares_conversation(id));

drop policy if exists users_update_self on public.users;
create policy users_update_self
    on public.users
    for update
    to authenticated
    using (id = auth.uid())
    with check (id = auth.uid());

-- conversations：只能读自己参与的会话；已登录用户可以创建会话
drop policy if exists conversations_select_member on public.conversations;
create policy conversations_select_member
    on public.conversations
    for select
    to authenticated
    using (public.is_conversation_member(id));

drop policy if exists conversations_insert_authenticated on public.conversations;
create policy conversations_insert_authenticated
    on public.conversations
    for insert
    to authenticated
    with check (true);

-- members：会话成员可读成员列表；仅管理员可增删改；成员可自行退出
drop policy if exists members_select_member on public.members;
create policy members_select_member
    on public.members
    for select
    to authenticated
    using (public.is_conversation_member(conversation_id));

drop policy if exists members_insert_admin on public.members;
create policy members_insert_admin
    on public.members
    for insert
    to authenticated
    with check (public.is_conversation_admin(conversation_id));

drop policy if exists members_update_admin on public.members;
create policy members_update_admin
    on public.members
    for update
    to authenticated
    using (public.is_conversation_admin(conversation_id))
    with check (public.is_conversation_admin(conversation_id));

drop policy if exists members_delete_admin_or_self on public.members;
create policy members_delete_admin_or_self
    on public.members
    for delete
    to authenticated
    using (
        public.is_conversation_admin(conversation_id)
        or user_id = auth.uid()
    );

-- messages：仅会话成员可读；只能以自己的身份向所在会话发送
-- 不提供 update / delete 策略，发出后内容对客户端不可变
drop policy if exists messages_select_member on public.messages;
create policy messages_select_member
    on public.messages
    for select
    to authenticated
    using (public.is_conversation_member(conversation_id));

drop policy if exists messages_insert_self on public.messages;
create policy messages_insert_self
    on public.messages
    for insert
    to authenticated
    with check (
        user_id = auth.uid()
        and public.is_conversation_member(conversation_id)
    );

-- ------------------------------------------------------------
-- 6. 实时推送：将 messages 加入 Supabase Realtime publication
-- ------------------------------------------------------------

do $$
begin
    if not exists (
        select 1
        from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = 'messages'
    ) then
        alter publication supabase_realtime add table public.messages;
    end if;
exception
    when undefined_object then null;
end;
$$;
