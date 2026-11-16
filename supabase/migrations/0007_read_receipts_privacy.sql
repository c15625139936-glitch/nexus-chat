-- ============================================================
-- Nexus Chat · 已读回执：隐私开关 + 批量高水位 + 聚合计数
-- 版本：0007_read_receipts_privacy.sql
-- 前置：0006_read_receipts.sql
--
-- 整合说明：
--   * 数据表沿用 0006 的 public.read_receipts（会话级高水位，先到先得不可回退）；
--   * 「隐私开关」来自 V3：user_privacy_settings + 对等规则（关闭后也看不到）；
--   * 「批量高水位」来自 V1：mark_read_batch / sync_read_batch，
--     分别服务 WebSocket 的写入与首屏/重连对账；
--   * 「RLS 焊死」来自 V3：水位表对客户端完全不可见，
--     只能走 SECURITY DEFINER RPC，杜绝"查出谁读过"的越权路径。
--
-- 隐私原则（与 V3 一致）：
--   1. 默认开启，用户可关闭；
--   2. 对等：关闭者既不再发布已读，也看不到他人的已读；
--   3. 群聊（本版本不启用）只给计数，永不返回阅读者身份；
--   4. 不引入 presence：不返回 last_read_at，不通过 Realtime 广播水位。
-- ============================================================

-- ------------------------------------------------------------
-- 1. user_privacy_settings：用户级隐私开关（缺失行 = 默认开启）
-- ------------------------------------------------------------
create table if not exists public.user_privacy_settings (
    user_id                uuid primary key
                             references public.users (id) on delete cascade,
    read_receipts_enabled  boolean not null default true,
    created_at             timestamptz not null default now(),
    updated_at             timestamptz not null default now()
);

create or replace function public.set_privacy_settings_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

revoke all on function public.set_privacy_settings_updated_at() from public;

drop trigger if exists trg_privacy_settings_set_updated_at
    on public.user_privacy_settings;
create trigger trg_privacy_settings_set_updated_at
    before update on public.user_privacy_settings
    for each row
    execute function public.set_privacy_settings_updated_at();

alter table public.user_privacy_settings enable row level security;

revoke all on public.user_privacy_settings from public;
revoke all on public.user_privacy_settings from anon;
revoke insert, update, delete on public.user_privacy_settings from authenticated;
grant select on public.user_privacy_settings to authenticated;

drop policy if exists privacy_settings_select_own on public.user_privacy_settings;
create policy privacy_settings_select_own on public.user_privacy_settings
    for select to authenticated
    using (user_id = auth.uid());

-- ------------------------------------------------------------
-- 2. 水位表 RLS 焊死：撤销 0006 的成员读权限
--    客户端不能再 SELECT / INSERT / UPDATE / DELETE，
--    读写一律通过下面的 SECURITY DEFINER RPC。
-- ------------------------------------------------------------
revoke all on public.read_receipts from public;
revoke all on public.read_receipts from anon;
revoke all on public.read_receipts from authenticated;

drop policy if exists read_receipts_select_policy on public.read_receipts;
drop policy if exists read_receipts_no_direct_access on public.read_receipts;
create policy read_receipts_no_direct_access on public.read_receipts
    for all to authenticated
    using (false);

create index if not exists read_receipts_conv_seq_idx
    on public.read_receipts (conversation_id, last_read_seq desc);

-- ------------------------------------------------------------
-- 3. set_read_receipts_enabled：更新隐私开关
--    关闭时删除已有水位，避免重新开启后追溯披露历史阅读。
-- ------------------------------------------------------------
create or replace function public.set_read_receipts_enabled(p_enabled boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
    v_uid uuid := auth.uid();
begin
    if v_uid is null then
        raise exception 'NOT_AUTHENTICATED';
    end if;

    if p_enabled is null then
        raise exception 'INVALID_SETTING';
    end if;

    insert into public.user_privacy_settings (user_id, read_receipts_enabled)
    values (v_uid, p_enabled)
    on conflict (user_id) do update
        set read_receipts_enabled = excluded.read_receipts_enabled,
            updated_at            = now();

    if not p_enabled then
        delete from public.read_receipts where user_id = v_uid;
    end if;

    return p_enabled;
end;
$$;

revoke all on function public.set_read_receipts_enabled(boolean) from public;
grant execute on function public.set_read_receipts_enabled(boolean) to authenticated;

-- ------------------------------------------------------------
-- 4. mark_conversation_read：单条上报（HTTP 兜底路径）
--    - 只接受会话成员
--    - 水位单调不回退，且被钳制在会话 last_seq 之内
--    - 关闭回执的用户：不写入任何数据（no-op）
--    返回列新增 receipts_enabled，供客户端决定是否展示已读态。
--    返回列变化，create or replace 会报错，先 drop。
-- ------------------------------------------------------------
drop function if exists public.mark_conversation_read(uuid, bigint);

create or replace function public.mark_conversation_read(
    p_conversation_id uuid,
    p_last_read_seq   bigint
)
returns table (
    conversation_id  uuid,
    user_id           uuid,
    last_read_seq     bigint,
    updated_at        timestamptz,
    receipts_enabled  boolean
)
language plpgsql
security definer
set search_path = public
as $$
-- RETURNS TABLE 的输出变量与目标列同名，显式按列解析。
#variable_conflict use_column
declare
    v_uid      uuid := auth.uid();
    v_enabled  boolean;
    v_max_seq  bigint;
    v_target   bigint;
begin
    if v_uid is null then
        raise exception 'NOT_AUTHENTICATED';
    end if;

    if p_last_read_seq is null or p_last_read_seq < 0 then
        raise exception 'INVALID_READ_SEQ';
    end if;

    if not public.is_conversation_participant(p_conversation_id, v_uid) then
        -- 与既有约定一致：非成员一律伪装成 404
        raise exception 'CONVERSATION_NOT_FOUND';
    end if;

    select coalesce(
        (select ps.read_receipts_enabled
           from public.user_privacy_settings ps
          where ps.user_id = v_uid),
        true
    ) into v_enabled;

    if not v_enabled then
        -- 隐私最小化：opt-out 用户不采集已读水位
        return query
        select p_conversation_id, v_uid, 0::bigint, now(), false;
        return;
    end if;

    select c.last_seq into v_max_seq
      from public.conversations c
     where c.id = p_conversation_id;

    v_target := least(p_last_read_seq, coalesce(v_max_seq, 0));

    insert into public.read_receipts as rr (
        conversation_id, user_id, last_read_seq, updated_at
    )
    values (
        p_conversation_id, v_uid, v_target, now()
    )
    on conflict (conversation_id, user_id) do update
        set last_read_seq = greatest(rr.last_read_seq, excluded.last_read_seq),
            updated_at = case
                when excluded.last_read_seq > rr.last_read_seq then now()
                else rr.updated_at
            end;

    return query
    select rr.conversation_id, rr.user_id, rr.last_read_seq, rr.updated_at, true
      from public.read_receipts rr
     where rr.conversation_id = p_conversation_id
       and rr.user_id = v_uid;
end;
$$;

revoke all on function public.mark_conversation_read(uuid, bigint) from public;
grant execute on function public.mark_conversation_read(uuid, bigint) to authenticated;

-- ------------------------------------------------------------
-- 5. mark_read_batch：WebSocket 批量推进当前用户的高水位
--    changed=false 表示数据库已有相同或更高序号，调用方不应广播。
--    关闭回执的用户：整批 no-op，返回 changed=false。
-- ------------------------------------------------------------
create or replace function public.mark_read_batch(p_items jsonb)
returns table (
    conversation_id uuid,
    reader_id       uuid,
    last_read_seq   bigint,
    read_at         timestamptz,
    changed         boolean,
    member_ids      uuid[]
)
language plpgsql
security definer
set search_path = public
as $$
-- OUT 参数与表列同名（conversation_id 等），显式按列解析。
#variable_conflict use_column
declare
    v_reader_id uuid := auth.uid();
    v_enabled   boolean;
begin
    if v_reader_id is null then
        raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
    end if;

    if p_items is null
       or jsonb_typeof(p_items) <> 'array'
       or jsonb_array_length(p_items) not between 1 and 50 then
        raise exception 'READ_BATCH_SIZE_INVALID' using errcode = '22023';
    end if;

    if exists (
        select 1
        from jsonb_to_recordset(p_items)
            as item(conversation_id uuid, last_read_seq bigint)
        where item.conversation_id is null
           or item.last_read_seq is null
           or item.last_read_seq < 0
    ) then
        raise exception 'READ_BATCH_ITEM_INVALID' using errcode = '22023';
    end if;

    -- 任一非成员、会话不存在或未来 seq 都会回滚整批。
    if exists (
        with parsed as (
            select item.conversation_id, max(item.last_read_seq) as last_read_seq
            from jsonb_to_recordset(p_items)
                as item(conversation_id uuid, last_read_seq bigint)
            group by item.conversation_id
        )
        select 1
        from parsed p
        left join public.conversations c on c.id = p.conversation_id
        left join public.members m
          on m.conversation_id = p.conversation_id
         and m.user_id = v_reader_id
        where c.id is null
           or m.user_id is null
           or p.last_read_seq > c.last_seq
    ) then
        raise exception 'READ_BATCH_DENIED' using errcode = '42501';
    end if;

    select coalesce(
        (select ps.read_receipts_enabled
           from public.user_privacy_settings ps
          where ps.user_id = v_reader_id),
        true
    ) into v_enabled;

    return query
    with parsed as (
        select item.conversation_id, max(item.last_read_seq) as last_read_seq
        from jsonb_to_recordset(p_items)
            as item(conversation_id uuid, last_read_seq bigint)
        group by item.conversation_id
    ),
    upserted as (
        insert into public.read_receipts as rr (
            conversation_id, user_id, last_read_seq, updated_at
        )
        select p.conversation_id, v_reader_id, p.last_read_seq, now()
        from parsed p
        where v_enabled
          and p.last_read_seq > 0
          and not exists (
              select 1
              from public.read_receipts existing
              where existing.conversation_id = p.conversation_id
                and existing.user_id = v_reader_id
                and existing.last_read_seq >= p.last_read_seq
          )
        on conflict (conversation_id, user_id) do update
            set last_read_seq = excluded.last_read_seq,
                updated_at    = now()
            where rr.last_read_seq < excluded.last_read_seq
        returning
            rr.conversation_id,
            rr.last_read_seq,
            rr.updated_at
    )
    select
        p.conversation_id,
        v_reader_id,
        coalesce(u.last_read_seq, s.last_read_seq, 0),
        coalesce(u.updated_at, s.updated_at),
        (u.conversation_id is not null),
        array(
            select m.user_id
            from public.members m
            where m.conversation_id = p.conversation_id
            order by m.user_id
        )
    from parsed p
    left join upserted u on u.conversation_id = p.conversation_id
    left join public.read_receipts s
      on s.conversation_id = p.conversation_id
     and s.user_id = v_reader_id
    order by p.conversation_id;
end;
$$;

revoke all on function public.mark_read_batch(jsonb) from public;
grant execute on function public.mark_read_batch(jsonb) to authenticated;

-- ------------------------------------------------------------
-- 6. sync_read_batch：首屏 / 重连一次对账，不产生写入
--    对等规则：
--      - 调用者关闭回执 → 双方都返回 0；
--      - 对方关闭回执 → 对方返回 0（不泄露"关闭期间的阅读"）。
-- ------------------------------------------------------------
create or replace function public.sync_read_batch(p_conversation_ids uuid[])
returns table (
    conversation_id    uuid,
    own_last_read_seq  bigint,
    peer_last_read_seq bigint,
    own_read_at        timestamptz,
    peer_read_at       timestamptz,
    member_ids         uuid[]
)
language plpgsql
security definer
set search_path = public
as $$
-- OUT 参数与表列同名（conversation_id 等），显式按列解析。
#variable_conflict use_column
declare
    v_reader_id uuid := auth.uid();
    v_enabled   boolean;
begin
    if v_reader_id is null then
        raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
    end if;

    if p_conversation_ids is null
       or cardinality(p_conversation_ids) not between 1 and 50 then
        raise exception 'READ_SYNC_SIZE_INVALID' using errcode = '22023';
    end if;

    if exists (
        select 1
        from unnest(p_conversation_ids) as requested(conversation_id)
        left join public.members m
          on m.conversation_id = requested.conversation_id
         and m.user_id = v_reader_id
        where requested.conversation_id is null
           or m.user_id is null
    ) then
        raise exception 'READ_SYNC_DENIED' using errcode = '42501';
    end if;

    select coalesce(
        (select ps.read_receipts_enabled
           from public.user_privacy_settings ps
          where ps.user_id = v_reader_id),
        true
    ) into v_enabled;

    return query
    with requested as (
        select distinct id as conversation_id
        from unnest(p_conversation_ids) as input(id)
    )
    select
        r.conversation_id,
        coalesce(case when v_enabled then own.last_read_seq else 0 end, 0),
        coalesce(case when v_enabled then peer.last_read_seq else 0 end, 0),
        case when v_enabled then own.updated_at end,
        case when v_enabled then peer.updated_at end,
        array(
            select m.user_id
            from public.members m
            where m.conversation_id = r.conversation_id
            order by m.user_id
        )
    from requested r
    left join public.read_receipts own
      on own.conversation_id = r.conversation_id
     and own.user_id = v_reader_id
    left join lateral (
        -- 仅取已开启回执的对端最高水位；群聊（>1 人）时取最大值。
        select rs.last_read_seq, rs.updated_at
        from public.read_receipts rs
        left join public.user_privacy_settings ps on ps.user_id = rs.user_id
        where rs.conversation_id = r.conversation_id
          and rs.user_id <> v_reader_id
          and coalesce(ps.read_receipts_enabled, true)
        order by rs.last_read_seq desc
        limit 1
    ) peer on true
    order by r.conversation_id;
end;
$$;

revoke all on function public.sync_read_batch(uuid[]) from public;
grant execute on function public.sync_read_batch(uuid[]) to authenticated;

-- ------------------------------------------------------------
-- 7. get_message_receipts：只返回调用者自己消息的聚合回执
--    - 调用者关闭回执 → 返回空集（对等性）
--    - 只统计"开启回执"的读者，且排除发送者本人
--    - member_count 用于区分 1:1（1）与群聊（>1）
--    - 不返回任何 user_id / last_read_at
-- ------------------------------------------------------------
drop function if exists public.get_message_receipts(uuid, bigint, integer);

create or replace function public.get_message_receipts(
    p_conversation_id uuid,
    p_after_seq       bigint default 0,
    p_limit           integer default 100
)
returns table (
    message_id   uuid,
    message_seq  bigint,
    read_count   integer,
    member_count integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    v_uid     uuid := auth.uid();
    v_enabled boolean;
    v_limit   integer;
begin
    if v_uid is null then
        raise exception 'NOT_AUTHENTICATED';
    end if;

    if not public.is_conversation_participant(p_conversation_id, v_uid) then
        raise exception 'CONVERSATION_NOT_FOUND';
    end if;

    select coalesce(
        (select ps.read_receipts_enabled
           from public.user_privacy_settings ps
          where ps.user_id = v_uid),
        true
    ) into v_enabled;

    if not v_enabled then
        return;
    end if;

    v_limit := least(greatest(coalesce(p_limit, 100), 1), 200);

    return query
    select
        m.id as message_id,
        m.seq as message_seq,
        (
            select count(*)::integer
              from public.members mem
              join public.read_receipts rs
                on rs.conversation_id = mem.conversation_id
               and rs.user_id = mem.user_id
              left join public.user_privacy_settings ps
                on ps.user_id = mem.user_id
             where mem.conversation_id = m.conversation_id
               and mem.user_id <> m.sender_id
               and coalesce(ps.read_receipts_enabled, true)
               and rs.last_read_seq >= m.seq
        ) as read_count,
        (
            select count(*)::integer
              from public.members mem
             where mem.conversation_id = m.conversation_id
               and mem.user_id <> m.sender_id
        ) as member_count
      from public.messages m
     where m.conversation_id = p_conversation_id
       -- 数据最小化：只允许查询自己发出的消息
       and m.sender_id = v_uid
       and m.seq > coalesce(p_after_seq, 0)
     order by m.seq desc
     limit v_limit;
end;
$$;

revoke all on function public.get_message_receipts(uuid, bigint, integer) from public;
grant execute on function public.get_message_receipts(uuid, bigint, integer) to authenticated;
