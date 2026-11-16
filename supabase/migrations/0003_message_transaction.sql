-- ============================================================
-- Nexus Chat · 事务性消息发送 RPC
-- 版本：0003_message_transaction.sql
-- 前置：0001_core_schema.sql + 0002_private_conversation.sql
-- 说明：
--   send_message(...) 在单一事务中完成：
--     1. 校验 sender 是会话成员
--     2. 校验消息类型合法性（文本码点/媒体 ready 归属）
--     3. 幂等键查重：同键同负载返回原消息，同键不同负载抛 409
--     4. 新消息：行锁会话 → last_seq+1 → INSERT → UPDATE 摘要
--   客户端直接 messages.insert 被 RLS 拒绝，只能通过此 RPC
--   所有内部查询表列用别名限定，避免 RETURNS TABLE 列名隐式变量歧义
-- ============================================================

create or replace function public.send_message(
    p_conversation_id   uuid,
    p_client_msg_id     text,
    p_payload_hash      text,
    p_type              text,
    p_content           text,
    p_media_id          uuid default null
)
returns table (
    id              uuid,
    conversation_id uuid,
    sender_id       uuid,
    seq             bigint,
    client_msg_id   text,
    payload_hash    text,
    type            text,
    content         text,
    media_id        uuid,
    created_at      timestamptz,
    is_new          boolean
)
language plpgsql
security definer
set search_path = public
as $$
declare
    v_sender_id   uuid := auth.uid();
    v_conv        public.conversations%rowtype;
    v_existing    public.messages%rowtype;
    v_media       public.media_assets%rowtype;
    v_new_seq     bigint;
    v_preview     text;
begin
    if v_sender_id is null then
        raise exception 'NOT_AUTHENTICATED';
    end if;

    -- 1. 拉取会话并加行锁
    select * into v_conv
    from public.conversations c
    where c.id = p_conversation_id
    for update;

    if not found then
        raise exception 'CONVERSATION_NOT_FOUND';
    end if;

    -- 2. 校验 sender 是否为会话成员
    if not public.is_conversation_participant(p_conversation_id, v_sender_id) then
        raise exception 'CONVERSATION_NOT_FOUND';
    end if;

    -- 3. 幂等键查重
    select * into v_existing
    from public.messages m
    where m.conversation_id = p_conversation_id
      and m.sender_id = v_sender_id
      and m.client_msg_id = p_client_msg_id;

    if found then
        if v_existing.payload_hash = p_payload_hash then
            id              := v_existing.id;
            conversation_id := v_existing.conversation_id;
            sender_id       := v_existing.sender_id;
            seq             := v_existing.seq;
            client_msg_id   := v_existing.client_msg_id;
            payload_hash    := v_existing.payload_hash;
            type            := v_existing.type;
            content         := v_existing.content;
            media_id        := v_existing.media_id;
            created_at      := v_existing.created_at;
            is_new          := false;
            return next;
            return;
        else
            raise exception 'IDEMPOTENCY_CONFLICT';
        end if;
    end if;

    -- 4. 校验消息类型与媒体
    if p_type not in ('text', 'image', 'voice') then
        raise exception 'INVALID_MESSAGE_TYPE';
    end if;

    if p_type = 'text' then
        if p_content is null or length(btrim(p_content)) = 0 then
            raise exception 'INVALID_MESSAGE_TYPE';
        end if;
        if length(p_content) > 4000 then
            raise exception 'TEXT_TOO_LONG';
        end if;
        if p_media_id is not null then
            raise exception 'INVALID_MESSAGE_TYPE';
        end if;
        v_preview := left(p_content, 80);
    else
        if p_media_id is null then
            raise exception 'INVALID_MESSAGE_TYPE';
        end if;

        select * into v_media
        from public.media_assets ma
        where ma.id = p_media_id;

        if not found then
            raise exception 'MEDIA_NOT_READY';
        end if;

        if v_media.owner_id <> v_sender_id then
            raise exception 'MEDIA_NOT_OWNER';
        end if;

        if v_media.kind <> p_type then
            raise exception 'MEDIA_KIND_MISMATCH';
        end if;

        if v_media.status <> 'ready' then
            raise exception 'MEDIA_NOT_READY';
        end if;

        v_preview := case p_type
            when 'image' then '[图片]'
            when 'voice' then '[语音]'
        end;
    end if;

    -- 5. 分配 seq
    v_new_seq := v_conv.last_seq + 1;

    -- 6. 插入消息 + 更新会话摘要（同事务）
    insert into public.messages (
        conversation_id, sender_id, seq,
        client_msg_id, payload_hash,
        type, content, media_id
    )
    values (
        p_conversation_id, v_sender_id, v_new_seq,
        p_client_msg_id, p_payload_hash,
        p_type, p_content, p_media_id
    )
    returning * into v_existing;

    update public.conversations c
    set
        last_seq                = v_new_seq,
        last_message_id         = v_existing.id,
        last_message_preview    = v_preview,
        last_message_at         = now(),
        updated_at              = now()
    where c.id = p_conversation_id;

    -- 7. 返回
    id              := v_existing.id;
    conversation_id := v_existing.conversation_id;
    sender_id       := v_existing.sender_id;
    seq             := v_existing.seq;
    client_msg_id   := v_existing.client_msg_id;
    payload_hash    := v_existing.payload_hash;
    type            := v_existing.type;
    content         := v_existing.content;
    media_id        := v_existing.media_id;
    created_at      := v_existing.created_at;
    is_new          := true;
    return next;
end;
$$;

revoke all on function public.send_message(uuid, text, text, text, text, uuid) from public;
grant execute on function public.send_message(uuid, text, text, text, text, uuid) to authenticated;
