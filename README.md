# Nexus Chat

一个基于 **Next.js + Supabase** 的移动端优先即时通讯应用（H5）。邮箱 OTP 免密登录、私有会话、消息事务发送、已读回执（水位线批量上报 + WebSocket 推送）、隐私设置。

> 设计基线见 [`docs/Nexus-Chat-PRD-v1.0.md`](docs/Nexus-Chat-PRD-v1.0.md)；技术基线：Next.js + Supabase，无第二个后端框架。

## 架构

```mermaid
graph LR
    H5["Next.js Client<br/>RSC + TanStack Query"] -->|REST /api/v1| BFF["Next.js Route Handlers<br/>BFF 层"]
    H5 -->|WebSocket :3102| WS["read-receipt-ws<br/>水位线批量上报"]
    H5 -->|Realtime 订阅| RT["Supabase Realtime<br/>public.messages"]
    BFF --> PG[("Supabase Postgres<br/>8 个迁移 + RLS")]
    WS --> PG
    RT --> PG
```

| 文档 | 内容 |
| --- | --- |
| [docs/nexus-im-architecture.md](docs/nexus-im-architecture.md) | 系统架构图与分层边界 |
| [docs/domain-model.md](docs/domain-model.md) | 领域模型与不变量 |
| [docs/nexus-er-diagram.md](docs/nexus-er-diagram.md) | ER 图 |
| [docs/send-message-sequence.md](docs/send-message-sequence.md) | 发消息时序（含 seq 分配） |
| [docs/message-state-machine.md](docs/message-state-machine.md) | 消息状态机 |
| [docs/mermaid-flow.md](docs/mermaid-flow.md) | 端到端流程图 |
| [docs/nexus-chat-schema-audit.html](docs/nexus-chat-schema-audit.html) | 库表审计报告（浏览器打开） |

## 演示

![双端已读回执：左侧发送，右侧打开会话，状态由「未读」变为「已读」](docs/assets/demo.gif)

上方为本地实录，未做剪辑：两个不共享 cookie 的浏览器会话分别登录两个邮箱，左侧 alice 发送消息，右侧 bob 打开同一会话后，左侧消息状态在 1 秒内从「未读」变为「已读」。这条链路走的是自建 WebSocket 服务（`:3102`），不是 Supabase Realtime——反向验证（停掉 WS 后已读不再更新）记录在 [docs/verification-local.md](docs/verification-local.md)。

### 三分钟本地复现

```bash
npm install
npx supabase start
npx supabase db reset
cp .env.example .env.local     # 把 npx supabase status 给出的两个 key 填进去
npm run dev                    # 同时启动 Next.js :3002 与回执 WS :3102
```

然后用两个不共享 cookie 的浏览器会话（普通窗口 + 无痕窗口）分别登录两个邮箱，打开同一会话即可复现上方效果。

无需真实收发邮件：非生产环境下 `POST /api/v1/auth/otp` 会直接把 `token_hash` 返回给前端，登录页自动填入并跳转到校验步骤。

### 验证记录

见 [docs/verification-local.md](docs/verification-local.md)，分三层记录：协议层 135 个测试、HTTP API 层 13 条断言、浏览器层正向与反向。

> 尚未部署在线 Demo。本项目为双进程架构（Next.js + 独立 WebSocket 服务），WebSocket 无法运行在 Serverless 平台上，需要一台常驻主机；在补齐部署与密钥管理之前，不放临时链接以免失效。

## 技术栈

- **框架**：Next.js 16（App Router）+ React 19，RSC + Client Component 混合
- **数据**：Supabase（Postgres + Auth + Realtime），8 个迁移、全表 RLS
- **服务端**：Route Handlers 作为 BFF，Service Role 仅存在于服务端
- **已读回执**：独立 Node WebSocket 服务（`ws`），水位线合并 + 批量 ACK
- **状态**：TanStack Query（服务端状态）+ TanStack Virtual（长列表）
- **校验**：Zod 4；**测试**：`node:test` + Playwright

## 目录

```
app/                    页面与 /api/v1 路由（BFF）
  api/v1/auth/*         发码 / 校验 / 登出
  api/v1/conversations/* 会话、消息、回执
  api/v1/users/me/*     身份与隐私设置
components/             聊天、会话、设置等 UI
server/read-receipt-ws.ts  已读回执 WebSocket 服务
services/               领域服务（auth / message / read-receipts / api）
db/                     客户端与 Repository / types
supabase/migrations/    0001 ~ 0008 迁移
tests/                  node:test 单测与集成测试
docs/                   PRD、架构、时序、状态机、ER 图
scripts/doctor.sh       环境自检
```

## 环境要求

| 依赖 | 版本 |
| --- | --- |
| Node.js | 26.x（见 `.nvmrc`） |
| npm | 随 Node 自带 |
| Supabase CLI | 3.x（已在 devDependencies，用 `npx supabase`） |
| Docker | Supabase 本地栈需要 |

## 本地启动

```bash
# 1. 依赖
npm install
npm run doctor        # 环境自检，先确保全绿

# 2. 起本地 Supabase（首次会拉镜像）
npx supabase start
npx supabase db reset  # 依次执行 0001~0008 迁移

# 3. 配置环境变量
cp .env.example .env.local
# 把 supabase status 里的 anon key / service_role key 填进 .env.local
npx supabase status

# 4. 同时启动 Next.js 与 WebSocket 服务
npm run dev
```

打开 <http://127.0.0.1:3002>。

### 端口约定

| 服务 | 端口 |
| --- | --- |
| Next.js (Web) | **3002** |
| 已读回执 WebSocket | **3102** |
| Supabase API | **44121** |
| Supabase Studio | **44123** |
| 本地邮件收件箱 | **44124** |

> 端口由 `supabase/config.toml` 与 `package.json` 固定，不是 Supabase 默认的 54321。

### 环境变量

| 变量 | 作用 | 示例 |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase API 地址 | `http://127.0.0.1:44121` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | 浏览器端密钥（受 RLS 约束） | `sb_publishable_...` |
| `SUPABASE_SERVICE_ROLE_KEY` | 仅服务端使用 | `sb_secret_...` |
| `PHONE_HASH_PEPPER` | 手机号哈希盐，不可更换 | `openssl rand -hex 32` |
| `NEXT_PUBLIC_READ_WS_URL` | 回执 WS 地址 | `ws://127.0.0.1:3102` |
| `READ_WS_PORT` | 回执 WS 监听端口 | `3102` |
| `NEXUS_ALLOWED_ORIGINS` | CORS/CSRF 白名单，**逗号分隔** | `https://your-app.vercel.app` |

> `NEXUS_ALLOWED_ORIGINS` 缺省只允许 `http://localhost:3002,http://127.0.0.1:3002`。**部署到线上必须显式设置**，否则写接口会返回 `CSRF_MISMATCH`。

## 登录（邮箱 OTP，免密）

1. `/login` 输入邮箱，`POST /api/v1/auth/otp` 发码。
2. 本地 `NODE_ENV !== 'production'` 时，该接口直接把 `token_hash` 和 `action_link` 返回在响应体里，不依赖真实邮件。
3. 生产环境走 Magic Link 邮件，回调落到 `/auth/callback` 并写入 HttpOnly refresh cookie。

## 测试与质量

```bash
npm run lint           # ESLint
npm run format         # Prettier 检查
npm run typecheck      # tsc --noEmit
npm test               # node:test（单测 + DB + WS 集成）
npm run test:e2e       # Playwright（需 Web 已启动）
npm run db:test        # pgTAP（如已配置）
```

## 验证记录

本地链路已按 [docs/verification-local.md](docs/verification-local.md) 分层验证：协议层 135 个测试、API 层 13 条断言、浏览器层正向与反向。

## 部署

本项目是**两个进程**，不能只丢一个 Next.js 上去：

1. **Web**（Next.js）→ Vercel / 任意 Node 主机
2. **回执 WS**（`server/read-receipt-ws.ts`）→ 需要常驻长连接的主机（Railway / Fly / Render / 自建 VPS），WebSocket 在 Vercel 函数上不可用
3. **数据库** → Supabase 云项目，`npx supabase link` + `npx supabase db push`

Web 侧环境变量：`NEXT_PUBLIC_SUPABASE_URL`、`NEXT_PUBLIC_SUPABASE_ANON_KEY`、`SUPABASE_SERVICE_ROLE_KEY`、`PHONE_HASH_PEPPER`、`NEXT_PUBLIC_READ_WS_URL=wss://<ws-host>`、`NEXUS_ALLOWED_ORIGINS=https://<web-host>`。

WS 侧环境变量：`READ_WS_PORT`、`NEXT_PUBLIC_SUPABASE_URL`、`SUPABASE_SERVICE_ROLE_KEY`、`NEXUS_ALLOWED_ORIGINS`。

部署后到 Supabase Auth 设置里把 **Site URL** 改为线上域名，并把 `https://<web-host>/auth/callback` 加入 Redirect URLs。

## 已知限制

- 单实例 WS 服务，多副本需要外部广播（Redis pub/sub）才能跨实例推送。
- 未实现图片/文件消息、群聊里的 @ 提醒。
- `PHONE_HASH_PEPPER` 一旦更换，历史手机号哈希全部失效。

## License

MIT