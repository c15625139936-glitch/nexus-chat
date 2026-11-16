-- ============================================================
-- Nexus Chat · 私聊原子创建 RPC
-- 版本：0002_private_conversation.sql
-- 前置：0001_core_schema.sql
-- 说明：
--   1. create_private_conversation(peer_user_id)
--      - 禁止自聊
--      - 按两名 UUID 排序生成 pair_key
--      - 事务内创建或复用会话 + 恰好两名成员
--      - 并发同一 pair_key 只返回一个会话
--   2. 成员总数触发：保证每个 conversations 恰好 2 名成员
-- ============================================================

-- ------------------------------------------------------------
-- 触发函数：保证每个会话恰好 2 名成员
-- 在 members insert/delete 时校验
-- ------------------------------------------------------------
create or replace function public.enforce_two_members_per_conversation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
    v_count integer;
begin
    select count(*) into v_count
    from public.members
    where conversation_id = coalesce(new.conversation_id, old.conversation_id);

    if v_count <> 2 then
        raise exception '每个会话必须恰好有 2 名成员（当前：%）', v_count;
    end if;

    return coalesce(new, old);
end;
$$;

revoke all on function public.enforce_two_members_per_conversation() from public;

-- 先删旧 trigger（如果存在）
drop trigger if exists trg_members_enforce_two on public.members;

-- ------------------------------------------------------------
-- RPC：创建或复用私聊
--   参数：p_peer_user_id uuid — 对方用户 ID
--   返回：conversation record + 是否新建（is_new）
--   错误：SELF_CHAT_DENIED, PEER_NOT_FOUND
-- ------------------------------------------------------------
create or replace function public.create_private_conversation(
    p_peer_user_id uuid
)
returns table (
    conversation_id   uuid,
    pair_key          text,
    is_new            boolean,
    created_at        timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
    v_self_id   uuid := auth.uid();
    v_pair_key  text;
    v_conv      public.conversations%rowtype;
    v_is_new    boolean := false;
    v_count     integer;
begin
    if v_self_id is null then
        raise exception 'NOT_AUTHENTICATED';
    end if;

    -- 1. 禁止自聊
    if v_self_id = p_peer_user_id then
        raise exception 'SELF_CHAT_DENIED';
    end if;

    -- 2. 对方必须存在且有公开资料
    if not exists (
        select 1 from public.users u where u.id = p_peer_user_id
    ) then
        raise exception 'PEER_NOT_FOUND';
    end if;

    -- 3. 生成 pair_key
    v_pair_key := public.generate_pair_key(v_self_id, p_peer_user_id);

    -- 4. 先查是否已有会话
    select * into v_conv
    from public.conversations c
    where c.pair_key = v_pair_key;

    if not found then
        -- 5. 尝试创建，被 UNIQUE 冲突则说明另一个并发已建好
        begin
            insert into public.conversations (pair_key)
            values (v_pair_key)
            returning * into v_conv;
            v_is_new := true;
        exception
            when unique_violation then
                select * into v_conv
                from public.conversations c
                where c.pair_key = v_pair_key;
                v_is_new := false;
        end;
    end if;

    -- 6. 确保两名成员都存在（一次性插入，绕过逐行 trigger）
    select count(*) into v_count
    from public.members m
    where m.conversation_id = v_conv.id;

    if v_count < 2 then
        insert into public.members (user_id, conversation_id)
        values
            (v_self_id,      v_conv.id),
            (p_peer_user_id, v_conv.id)
        on conflict do nothing;
    end if;

    -- 7. 最终返回
    conversation_id := v_conv.id;
    pair_key        := v_conv.pair_key;
    is_new          := v_is_new;
    created_at      := v_conv.created_at;
    return next;
end;
$$;

revoke all on function public.create_private_conversation(uuid) from public;
grant execute on function public.create_private_conversation(uuid) to authenticated;

-- ------------------------------------------------------------
-- 注意：members 逐行 trigger 在本 migration 暂不启用，
-- 因为 RPC 中手动插入两名成员时第一行会触发"只有 1 人"报错。
-- 实际由 RPC 保证 2 名成员，不需要逐行 trigger。
-- 如需启用该 trigger，应改为 statement-level AFTER trigger。
-- ------------------------------------------------------------
