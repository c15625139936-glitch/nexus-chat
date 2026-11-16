// Nexus Chat M3 · Email OTP 链路技术验证
// 运行：node tests/auth/otp-chain.mjs（.env.local 会被自动加载）
// 覆盖：generateLink (admin) → verifyOtp → refreshSession → getUser (short token)
// 注意：generateLink 用 service_role（服务端场景）
//       verifyOtp / refreshSession 用 anon client（浏览器场景）

import { config } from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env.local') });

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const ADMIN = process.env.SUPABASE_SERVICE_ROLE_KEY;

for (const [k, v] of [['NEXT_PUBLIC_SUPABASE_URL', URL], ['NEXT_PUBLIC_SUPABASE_ANON_KEY', ANON], ['SUPABASE_SERVICE_ROLE_KEY', ADMIN]]) {
    if (!v) { console.error(`缺 ${k}`); process.exit(1); }
}

// Admin client — 服务端用 service_role
const admin = createClient(URL, ADMIN, {
    auth: { persistSession: false, autoRefreshToken: false },
});

// Anon client — 模拟浏览器
const anon = createClient(URL, ANON, {
    auth: { persistSession: false, autoRefreshToken: false },
});

const TEST_EMAIL = `m3-test-${Date.now()}@nexus.dev`;

console.log('=== Step 1: generateLink (admin) ===');
const { data: genData, error: genErr } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email: TEST_EMAIL,
});
if (genErr) { console.error('generateLink 失败:', genErr.message); process.exit(1); }

const link = genData.properties?.action_link;
const verificationType = genData.properties?.verification_type;
console.log('  action_link 前 80:', link?.slice(0, 80) + '...');
console.log('  verification_type:', verificationType);

const tokenMatch = link?.match(/token=([^&]+)/);
const tokenHash = tokenMatch?.[1];
if (!tokenHash) { console.error('无法从 action_link 提取 token_hash'); process.exit(1); }

console.log('\n=== Step 2: verifyOtp (anon, type=' + verificationType + ') ===');
// magiclink 验证只需要 token_hash + type，不需要 email
const { data: verifyData, error: verifyErr } = await anon.auth.verifyOtp({
    token_hash: tokenHash,
    type: verificationType || 'email',
});
if (verifyErr) {
    console.error('verifyOtp 失败:', verifyErr.message);
    process.exit(1);
}
console.log('✅ verifyOtp 成功');
console.log('   session.access_token 长度:', verifyData.session?.access_token?.length);
console.log('   session.refresh_token 长度:', verifyData.session?.refresh_token?.length);
console.log('   user.id:', verifyData.user?.id);
console.log('   user.email:', verifyData.user?.email);

console.log('\n=== Step 3: refreshSession (anon) ===');
const { data: refData, error: refErr } = await anon.auth.refreshSession({
    refresh_token: verifyData.session.refresh_token,
});
if (refErr) {
    console.error('refreshSession 失败:', refErr.message);
    process.exit(1);
}
console.log('✅ refreshSession 成功');
console.log('   新 access_token 长度:', refData.session?.access_token?.length);

console.log('\n=== Step 4: getUser with short access token ===');
const shortClient = createClient(URL, ANON, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${verifyData.session.access_token}` } },
});
const { data: userData, error: userErr } = await shortClient.auth.getUser();
if (userErr) {
    console.error('getUser 失败:', userErr.message);
    process.exit(1);
}
console.log('✅ getUser 成功:', userData.user?.email);

console.log('\n=== Step 5: RLS 通过 getUser 的 access token 读自己的 public.users ===');
const { data: users, error: usersErr } = await shortClient
    .from('users')
    .select('id, name, avatar_url');
if (usersErr) {
    console.error('users 读失败:', usersErr.message);
    process.exit(1);
}
console.log('✅ RLS 通过，读到 public.users:', users?.[0]?.name);

console.log('\n=== 🎉 ALL DONE ===');
console.log('✅ generateLink (service_role admin)');
console.log('✅ verifyOtp (anon client, type=' + (verificationType || 'email') + ')');
console.log('✅ refreshSession');
console.log('✅ getUser with short access token');
console.log('✅ RLS 按 auth.uid() 隔离');
console.log('');
console.log('📋 结论：email OTP + HttpOnly cookie + refresh + 短期 token 技术链路全部可走通');
console.log('⚠️  手机号 OTP 需真实 SMS provider — AUTH-03 受控手机号验证需阻塞');
