-- ============================================================
-- Nexus Chat · 角色归一化触发器
-- 版本：0008_normalize_auth_user_role.sql
--
-- 背景：
--   少量本地环境里 auth.users.role 会被写成空串，
--   GoTrue/PostgREST 解析该用户时报 `role "" does not exist`，
--   表现为 GET /api/v1/users/me 500、会话列表一直「加载中」。
--   触发器把空 role 归一化为 authenticated，保证本地栈行为与线上一致。
--
-- 说明：
--   - 触发器挂在 auth.users（GoTrue 管理的表）上，需要迁移以超级用户身份执行；
--   - 全部语句幂等，可被 supabase db reset / migration up 反复执行。
-- ============================================================

create or replace function public.normalize_auth_user_role()
returns trigger
language plpgsql
security definer
set search_path = 'auth'
as $$
begin
    if new.role is null or new.role = '' then
        new.role := 'authenticated';
    end if;
    return new;
end;
$$;

drop trigger if exists trg_normalize_auth_user_role on auth.users;

create trigger trg_normalize_auth_user_role
    before insert or update on auth.users
    for each row
    execute function public.normalize_auth_user_role();

-- 修复存量脏数据（新库无用户时为空操作）
update auth.users
set role = 'authenticated'
where role is null or role = '';
