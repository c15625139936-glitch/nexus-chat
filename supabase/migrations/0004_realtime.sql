-- ============================================================
-- Nexus Chat · Realtime publication
-- 版本：0004_realtime.sql
-- 前置：0001_core_schema.sql + 0002_private_conversation.sql + 0003_message_transaction.sql
-- 说明：
--   Supabase 3.x 使用原生 pg_publication，默认 publication 名 = supabase_realtime
--   把 public.messages 加入该 publication；RLS 对 Realtime 订阅者仍生效。
--   可重复执行：先检查 publication 是否存在，再检查表是否已在 publication 中。
-- ============================================================

do $$
begin
    -- 1. 确保 publication 存在
    if not exists (
        select 1 from pg_publication where pubname = 'supabase_realtime'
    ) then
        create publication supabase_realtime;
    end if;

    -- 2. 确保 public.messages 已加入
    if not exists (
        select 1
        from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = 'messages'
    ) then
        execute format(
            'alter publication supabase_realtime add table %I.%I',
            'public', 'messages'
        );
    end if;
end $$;
