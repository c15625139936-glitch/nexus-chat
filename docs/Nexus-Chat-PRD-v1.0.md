# Nexus Chat（极速社交助手）产品需求文档

> 本文为 V1 唯一业务基线。未在功能规格中列出的能力，不得开发、不得预留入口、不得新增依赖。

## 1. 版本与状态

| 项目 | 内容 |
|---|---|
| 文档名称 | Nexus Chat 产品需求文档 |
| 文档版本 | v1.1（统一基线版） |
| 基线日期 | 2026-11-16 |
| 状态 | 已批准业务基线；技术基线为 Next.js + Supabase |
| 适用平台 | 移动端 H5 |
| 适用范围 | V1 受控内测 |
| 变更记录 | v1.0：初版；v1.1：统一技术栈、API、认证、分页、状态机与数据字典 |

文件名保留 `Nexus-Chat-PRD-v1.0.md` 仅用于兼容现有引用，文档内容以 v1.1 为准。

## 2. 项目 DNA

为两个已知彼此手机号的人，提供一条从打开 H5 到发出第一条消息不超过 5 步、且服务端可长期回溯的一对一即时通信链路。

## 3. First Action Path

1. 打开 H5。
2. 输入中国大陆手机号，获取并输入 6 位短信验证码；首次登录自动创建用户。
3. 在会话列表输入对方手机号，创建或进入唯一的 1:1 会话。
4. 输入文字并点击发送；消息在本地不超过 100ms 乐观回显。
5. 服务端事务提交后，发送方显示 `sent`；对方通过 Supabase Realtime 获得变更通知并按 `seq` 增量拉取，离线时下次打开补齐。

**价值兑现判定**：对方能读取消息；发送方清除浏览器数据后重新登录，仍能回溯该消息。

**最短恢复路径**：

- 验证码未到：按认证服务限制重发；通道故障时展示结构化错误，不伪造成功。
- 发送失败或结果未知：使用同一 `client_msg_id` 重试，或通过增量同步对账，不产生重复消息。
- Realtime 断线：指数退避重连；恢复后按 `after_seq` 拉取，不依赖本地缓存补齐。

## 4. V1 范围

### 4.1 V1 必须交付

| 能力 | 边界 |
|---|---|
| 手机号验证码登录 | Supabase Auth；首次登录创建公开用户资料 |
| 唯一 1:1 会话 | 通过对方已注册手机号创建或复用；禁止自聊；恰好两名成员 |
| 会话列表 | 对方资料、最后消息摘要、服务端时间；按最后消息排序 |
| 文本消息 | 1–4000 Unicode 码点；纯文本渲染 |
| 图片消息 | jpg/png/webp；原图不超过 10MB、5000 万像素；受控处理后发送 |
| 语音消息 | 输入 1–60 秒且不超过 2MB；输出 AAC-LC、32kbps、单声道、`.m4a`、不超过 512KB |
| 历史消息 | 首屏及向前分页默认 50 条、最大 50 条 |
| 断线恢复 | `after_seq` 增量拉取，每次最大 100 条，持续拉取至无更多数据 |
| 消息可靠性 | `client_msg_id` 幂等、会话内 `seq` 排序、至少一次通知、客户端去重 |
| 私有媒体 | Supabase Storage 私有桶；会话成员通过服务端获取 15 分钟签名 URL |

### 4.2 V1 明确不做

- 群聊、成员管理、管理员角色、消息转发、消息搜索。
- 视频消息、语音/视频通话、WebRTC。
- 已读回执、未读数、输入中状态、在线状态。
- 多端同步、设备列表、踢出设备；同时登录的同步体验不属于 V1 验收范围。
- 消息撤回、编辑、删除、表情商店、reaction。
- 端到端加密、阅后即焚。
- 离线推送、系统通知、Web Push。
- 朋友圈、红包、支付、小游戏。

## 5. 技术基线

| 层 | 统一选择 | 约束 |
|---|---|---|
| H5 | Next.js + React + TypeScript | 移动端单栏核心路径；TanStack Query 管理请求状态；长列表采用虚拟化 |
| 服务端 | Next.js Route Handlers（BFF） | 只负责鉴权、校验、编排与结构化响应，不堆叠复杂数据访问 |
| 业务层 | `services/` | 会话、消息、媒体、同步等业务规则 |
| 数据访问层 | `db/` | Supabase 查询、RPC 与事务封装 |
| 数据库 | Supabase PostgreSQL | 消息唯一真源；业务表启用 RLS；使用 UTC `TIMESTAMPTZ` |
| 认证 | Supabase Auth | 认证身份与公开资料分离；不另建自研验证码/会话表 |
| 实时 | Supabase Realtime Postgres Changes | 只提供增量变更通知；不作为消息完整性保证 |
| 媒体 | Supabase Storage 私有桶 | 对象键不得公开；下载使用短期签名 URL |
| 媒体处理 | 独立 media worker 边界 | Route Handler 不执行图片处理或语音转码；处理完成前媒体不可绑定消息 |

V1 不引入独立 API 服务、自研长连接服务或第二套对象存储。media worker 的具体部署和任务调度方案必须在实施前验证，但不改变本文 API 与消息模型。

## 6. 数据字典

通用约定：主键使用 UUID；所有时间为 UTC `TIMESTAMPTZ`；客户端不得自行生成 `seq` 或 `pair_key`。

### 6.1 `users`：公开用户资料

| 字段 | 类型 | 约束与含义 |
|---|---|---|
| `id` | UUID | PK；与 `auth.users.id` 一致 |
| `name` | TEXT | 非空展示名 |
| `avatar_url` | TEXT | 可空 |
| `created_at` | TIMESTAMPTZ | 创建时间 |
| `updated_at` | TIMESTAMPTZ | 更新时间 |

公开资料不保存明文手机号，不保存在线状态。

### 6.2 `user_identities`：服务端身份索引

| 字段 | 类型 | 约束与含义 |
|---|---|---|
| `user_id` | UUID | PK；关联 `users.id` |
| `phone_hash` | TEXT | UNIQUE；`HMAC-SHA256(E.164手机号, server_pepper)` |
| `phone_last4` | TEXT | 仅用于脱敏展示 |
| `created_at` | TIMESTAMPTZ | 创建时间 |
| `updated_at` | TIMESTAMPTZ | 更新时间 |

该表只允许服务端身份流程访问，不向浏览器开放查询。Supabase Auth 内部认证数据由其安全边界管理，业务公开表不得复制明文手机号。

### 6.3 `conversations`：唯一私聊会话

| 字段 | 类型 | 约束与含义 |
|---|---|---|
| `id` | UUID | PK |
| `pair_key` | TEXT | UNIQUE；由两名用户 UUID 排序后生成 |
| `last_seq` | BIGINT | NOT NULL DEFAULT 0；会话内序号分配器 |
| `last_message_id` | UUID | 可空；最后一条消息 |
| `last_message_preview` | TEXT | 可空；文本最多 80 码点，媒体使用固定摘要 |
| `last_message_at` | TIMESTAMPTZ | 可空 |
| `created_at` | TIMESTAMPTZ | 创建时间 |
| `updated_at` | TIMESTAMPTZ | 更新时间 |

V1 不设置群聊类型、群名称或会话管理员。

### 6.4 `members`：私聊成员

| 字段 | 类型 | 约束与含义 |
|---|---|---|
| `user_id` | UUID | PK、FK |
| `conversation_id` | UUID | PK、FK |
| `created_at` | TIMESTAMPTZ | 加入时间 |

联合主键为 `(user_id, conversation_id)`。每个会话必须恰好两名成员；创建会话与写入两名成员必须在同一事务中完成。V1 不提供成员增删改接口。

### 6.5 `messages`：持久化消息

| 字段 | 类型 | 约束与含义 |
|---|---|---|
| `id` | UUID | PK |
| `conversation_id` | UUID | FK |
| `sender_id` | UUID | FK；必须为会话成员 |
| `seq` | BIGINT | 会话内单调递增 |
| `client_msg_id` | TEXT | 客户端生成的幂等键 |
| `payload_hash` | TEXT | 规范化消息负载哈希，用于识别同键不同内容 |
| `type` | TEXT | `text / image / voice` |
| `content` | TEXT | 文本消息必填；媒体消息可空 |
| `media_id` | UUID | 图片/语音消息必填；关联已就绪媒体 |
| `created_at` | TIMESTAMPTZ | 服务端提交时间，仅用于展示 |

约束：

- `UNIQUE(conversation_id, seq)`。
- `UNIQUE(conversation_id, sender_id, client_msg_id)`。
- `INDEX(conversation_id, seq DESC)`。
- 同一媒体最多绑定一条消息。
- 服务端不保存 `status/delivered/read`。
- 已提交消息不提供客户端更新或删除能力。

### 6.6 `media_assets`：媒体资产

| 字段 | 类型 | 约束与含义 |
|---|---|---|
| `id` | UUID | PK |
| `owner_id` | UUID | 上传者 |
| `storage_key` | TEXT | 私有对象键，不出现在客户端响应中 |
| `kind` | TEXT | `image / voice` |
| `mime_type` | TEXT | 服务端校验后的 MIME |
| `size_bytes` | BIGINT | 文件大小 |
| `width` / `height` | INTEGER | 图片可空字段 |
| `duration_ms` | INTEGER | 语音时长 |
| `status` | TEXT | `uploading / processing / ready / failed` |
| `created_at` | TIMESTAMPTZ | 创建时间 |
| `updated_at` | TIMESTAMPTZ | 更新时间 |

媒体必须由上传者绑定，类型必须匹配且状态为 `ready`。未绑定媒体在 24 小时后清理；清理任务不得删除已绑定资产。

## 7. API 与认证契约

### 7.1 通用约定

- API 前缀统一为 `/api/v1`，由 Next.js Route Handlers 提供。
- 成功响应：`{ "ok": true, "data": ... }`。
- 失败响应：`{ "ok": false, "error": { "code": "...", "message": "...", "request_id": "..." } }`。
- 所有响应携带 `X-Request-Id`；错误体内的 `request_id` 必须与响应头一致。
- HTTP 状态码表达传输语义，`error.code` 表达稳定业务语义；不得用 200 包装所有错误。
- 服务函数与 API Route 不直接向 UI 抛出未结构化异常。

### 7.2 认证与浏览器凭据

- 使用 Supabase Auth 手机号 OTP，不自建 `auth_sessions/login_attempts` 数据表。
- 刷新凭据由服务端保存在 `HttpOnly; Secure; SameSite=Lax` Cookie 中；本地 HTTP 环境可仅关闭 `Secure`。
- 禁止把长期 token 或 refresh token 写入 localStorage。
- 浏览器业务 CRUD 必须经过 BFF；不得使用浏览器持有的高权限密钥直连业务表。
- Realtime 使用服务端签发的短期用户访问令牌，仅在内存中保存；过期或重连时重新获取。
- 写接口校验同源/Origin，并保留 CSRF 防护。
- `service_role` 只能存在于受控服务端身份流程；使用它的每个操作必须显式校验授权，因为它会绕过 RLS。
- V1 不承诺多端同步，不宣称 Supabase Auth 默认具备单账号单活能力。

### 7.3 核心接口

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/auth/otp` | 请求手机号验证码 |
| POST | `/api/v1/auth/otp/verify` | 校验验证码并建立会话 |
| POST | `/api/v1/auth/logout` | 注销当前会话 |
| GET | `/api/v1/users/me` | 当前用户资料 |
| POST | `/api/v1/realtime/session` | 获取短期 Realtime 用户访问令牌 |
| POST | `/api/v1/conversations` | 通过对方手机号创建或复用私聊 |
| GET | `/api/v1/conversations` | 会话列表，默认 50 条并使用稳定游标 |
| GET | `/api/v1/conversations/{id}` | 当前用户所在会话详情 |
| POST | `/api/v1/conversations/{id}/messages` | 发送文本/图片/语音消息 |
| GET | `/api/v1/conversations/{id}/messages` | 首屏、历史或断线增量消息 |
| POST | `/api/v1/media` | 创建媒体资产与上传意图 |
| POST | `/api/v1/media/{id}/complete` | 完成上传并进入处理流程 |
| GET | `/api/v1/media/{id}` | 获取处理状态或 15 分钟签名下载 URL |

非成员访问会话、消息或媒体时统一返回 `404 NOT_FOUND`，避免泄露资源是否存在。认证失败使用 `401 UNAUTHENTICATED`；明确已认证但操作不被允许时使用 `403 FORBIDDEN`。

## 8. 核心业务流程

### 8.1 创建或复用私聊

1. 客户端提交对方手机号。
2. BFF 规范化手机号，通过服务端身份索引查找目标用户。
3. 校验目标存在、账号可用且不是本人。
4. 服务端按两个用户 UUID 排序生成 `pair_key`。
5. 数据库事务创建或复用会话，并确保恰好两名成员。
6. 并发请求命中同一 `pair_key` 时返回同一会话，不产生重复成员。

### 8.2 发送消息

1. 客户端生成 `client_msg_id`，以 `sending` 状态乐观渲染。
2. BFF 校验会话成员、消息类型、文本长度、媒体归属与 `ready` 状态。
3. 服务端计算规范化 `payload_hash`。
4. 数据库事务锁定会话、递增 `last_seq`、写入消息并更新会话摘要。
5. 若命中相同幂等键：负载一致返回原消息；负载不同返回 `409 IDEMPOTENCY_CONFLICT`。
6. 只有事务提交成功才返回 `sent` 和完整消息。
7. Realtime 通知在提交后由数据库变更产生；客户端不得把通知成功当作持久化条件。

超时、断网或 5xx 不代表服务端未提交。客户端重试必须复用原 `client_msg_id`，也可通过 `after_seq` 找到该消息后转为 `sent`。

### 8.3 接收与断线恢复

- 每个活跃会话只创建一个 Realtime 订阅，卸载时取消。
- Realtime 事件只作为增量变更提示，不触发全量刷新。
- 客户端按消息 `id` 和 `(sender_id, client_msg_id)` 去重，展示排序只使用 `seq`。
- 发现序号缺口、订阅重连或应用恢复前台时，以本地最大 `seq` 调用 `after_seq`。
- `has_more=true` 时使用 `next_after_seq` 继续拉取，直到 `has_more=false`。
- 首屏由服务端获取最近 50 条，禁止仅等待订阅造成空白。

### 8.4 媒体

1. 创建资产并获得受控上传方式。
2. 上传完成后进入 `processing`，由独立 worker 校验魔数、类型和约束并生成最终资产。
3. 只有 `ready` 资产可以绑定消息。
4. 非会话成员不能获取下载 URL；签名 URL 过期后重新请求。
5. 媒体处理失败返回可重试状态，不得先发送一个无法播放或查看的消息。

## 9. 消息状态机

V1 状态仅存在于发送方客户端：

| 状态 | 含义 | 迁移 |
|---|---|---|
| `sending` | 本地乐观消息，尚未确认服务端结果 | 收到成功响应或增量对账成功 → `sent` |
| `failed` | 明确失败或结果未知，允许用户重试 | 复用同一 `client_msg_id` → `sending` |
| `sent` | 服务端事务已提交，可持久回溯 | 终态；不进入 Delivered/Read |

V1 不定义、不展示、不持久化 Delivered/Read，也不以 Realtime 通知或接收方拉取行为推断已读。

## 10. 分页契约

### 首屏与历史

- 必须携带 `conversation_id` 路径参数并校验成员关系。
- `limit` 默认 50、最大 50。
- 首屏返回最近消息；历史使用 `before_seq`，返回 `seq < before_seq` 的数据。
- 查询及响应按 `seq DESC`；客户端展示前统一规范化顺序。
- 返回 `next_before_seq` 与 `has_more`，禁止一次查询全部历史。

### 断线增量

- 使用 `after_seq`，返回 `seq > after_seq` 的数据，按 `seq ASC`。
- `limit` 默认及最大均为 100。
- 返回 `next_after_seq` 与 `has_more`；客户端必须持续拉取至 `has_more=false`。
- `before_seq` 与 `after_seq` 不得同时出现，否则返回 `400 INVALID_CURSOR`。

## 11. 非功能与安全要求

- 目标浏览器：iOS Safari 16+、Android Chrome 110+；微信内置浏览器不属于 V1 验收环境。
- 移动端使用 `100dvh`、安全区和软键盘适配；会话列表与聊天详情具有真实导航状态。
- 文本一律按纯文本渲染，不解析 HTML/Markdown。
- 所有业务表启用 RLS；默认仅本人或当前会话成员可访问。
- 私聊媒体不得通过无鉴权静态地址公开。
- 日志不得记录完整手机号、验证码、token、签名 URL 或消息正文。
- 不使用 E2EE 表述；消息在服务端可读，传输使用 TLS，隐私政策必须明确该边界。
- 单会话 10,000 条消息必须可通过分页到达第一条，列表无重复、无乱序。
- 历史单页 50 条接口目标 P95 不超过 300ms；Realtime 恢复后的增量同步目标 P95 不超过 5 秒。
- 语音处理性能目标须在独立 worker 方案确定后验收，未完成前不得承诺固定转码时延。

## 12. V1 验收门槛

1. 两个并发请求为同一对用户创建会话，只得到一个会话和两名成员。
2. 非成员无法读取会话、发送消息、查询历史或获得媒体 URL。
3. 相同幂等键和相同负载重复提交只落一条消息；相同幂等键不同负载返回 409。
4. 并发发送的消息具有唯一、连续的会话内 `seq`，客户端按 `seq` 展示。
5. 首屏与历史每页最多 50 条，无重复、无遗漏，分页锚定不跳动。
6. 断线期间发送超过 100 条消息，恢复后自动多轮增量拉取至完整。
7. Realtime 乱序、重复或短时断开不会造成消息重复、乱序或全量刷新。
8. 网络超时后复用原幂等键重试，不产生第二条消息。
9. 未处理完成的媒体不能发送；已绑定媒体不会被 24 小时清理任务删除。
10. iOS Safari 与 Android Chrome 可完成登录、创建私聊、发送、返回列表和软键盘输入。
11. 页面不出现群聊、通话、未读、已读、在线状态、视频消息或 E2EE 入口。
12. 浏览器构建产物中不存在 `service_role` 或长期认证 token 的 localStorage 持久化逻辑。

## 13. 上线前风险与依赖

| 风险/依赖 | 处理要求 |
|---|---|
| Supabase Auth 与 HttpOnly 会话、短期 Realtime 令牌集成 | 编码前完成最小技术验证；失败则暂停并重新评审，禁止静默退回 localStorage 长期 token |
| media worker 部署、失败重试和资源限额 | 未通过并发媒体压测前，语音能力不得上线 |
| UGC 举报、拉黑、审核和访问审计 | 真实用户内测前形成最小治理流程，不得无限延后 |
| 注销与数据删除 | 明确账号、消息和媒体的保留/删除策略；禁止未经评审的级联物理删除 |
| Supabase 配额与供应商依赖 | 核对 Auth、Realtime、Storage、数据库限额并配置预算告警 |
| 数据备份与恢复 | 明确 RPO/RTO，启用备份并在内测前完成一次恢复验证 |
| 微信内置浏览器和麦克风兼容性 | 不纳入 V1 可用性承诺，必要时提示在受支持浏览器打开 |

## 14. 变更控制

任何对 V1 范围、技术栈、认证、消息排序、幂等、分页、成员基数或安全边界的修改，都必须先停止实施并重新评审。归档目录中的文档不得作为开发或验收依据；后续实施任务与验收清单必须从本文及统一领域文档重新生成。
