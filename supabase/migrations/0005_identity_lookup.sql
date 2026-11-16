-- ============================================================
-- Nexus Chat · 身份查找 SECURITY DEFINER 函数
-- 版本：0005_identity_lookup.sql
-- 依赖：0001_core_schema.sql（user_identities 表已 RLS 全拒绝）
-- 说明：
--   user_identities 表 RLS 默认拒绝所有 authenticated 读写，
--   仅允许通过 SECURITY DEFINER 窄职责函数访问。
--   本文件提供一个：phone_hash → user_id + public.users.name
--   用于新建会话时按手机号查找目标用户。
-- ============================================================

/**
 * HMAC-SHA256 规范化手机号 → 查找 user_identities
 * 入参 phone 必须是 E.164 格式（+CN-xxxxxxxxx）；由应用层预先规范化。
 * 返回 public.users 的 id + name（JOIN 出来给调用方完整资料）。
 */
create or replace function public.find_user_by_phone_hash(
    p_phone_hash text
)
returns table (
    user_id uuid,
    name text,
    avatar_url text,
    phone_last4 text
)
language sql
stable
security definer
set search_path = public
as $$
    select
        ui.user_id,
        u.name,
        u.avatar_url,
        ui.phone_last4
    from public.user_identities ui
    join public.users u on u.id = ui.user_id
    where ui.phone_hash = p_phone_hash;
$$;

revoke all on function public.find_user_by_phone_hash(text) from public;
grant execute on function public.find_user_by_phone_hash(text) to authenticated;

/**
 * 简单的 email → user_id 查找（通过 auth.users + handle_new_user trigger）。
 * 用于本地开发阶段 — 手机号通道未打通前先用 email 目标创建会话。
 * 生产上走 phone_hash 查找，但这个函数保留方便运营/调试。
 */
create or replace function public.find_user_by_email(
    p_email text
)
returns table (
    user_id uuid,
    name text,
    avatar_url text
)
language sql
stable
security definer
set search_path = public, auth
as $$
    select
        u.id,
        u.name,
        u.avatar_url
    from public.users u
    join auth.users au on au.id = u.id
    where au.email = lower(p_email);
$$;

revoke all on function public.find_user_by_email(text) from public;
grant execute on function public.find_user_by_email(text) to authenticated;
