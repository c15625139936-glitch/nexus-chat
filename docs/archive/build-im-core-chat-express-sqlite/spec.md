# 单聊 IM 核心链路 Spec（v0.3.0）

> **状态：FROZEN（2026-11-16）**
> 本文件已冻结，暂停作为开发、继续维护及验收依据，仅保留用于历史审查。等待唯一业务与技术基线确定后再归档或重写；在此之前，禁止依据本文件新增或修改代码。

> 版本记录：
> - v0.1.0（2026-11-14）初版，铁腕审计后的 MVP 范围。
> - v0.2.0（2026-11-14）范围不变，补齐接口契约、WS 事件协议、页面结构、错误码、边界条件与验收口径。
> - v0.3.0（2026-11-14）对新增诉求（原图/4K/朋友圈/多人通话/红包/小游戏）执行二次审计：仅「高清原图」以限量方式纳入（图片上限 10MB → 20MB），其余驳回并冻结。交付形态：移动端 H5。

## Why

用户需要一个能在手机浏览器里直接使用的 IM 工具，完成「登录 → 选人 → 发消息」的最小闭环。原始需求中混入的支付（红包）、内容社区（朋友圈）与视觉装饰（华丽转场）不属于 V1 通信链路，会造成资金合规、独立 Feed 系统与工程质量熵增，全部驳回。

## What Changes

- 新增手机号 + 验证码登录（开发环境固定验证码，不接短信服务商）。
- 新增 1v1 会话列表与聊天页。
- 新增文本消息收发（WebSocket 实时投递 + 游标分页历史）。
- 新增图片消息（单文件直传，≤20MB，原图存储不压缩）。
- 新增视频消息（≤100MB，2MB 分片顺序上传后合并），不做转码。
- 新增消息状态机与失败重试（`sending → sent → delivered → read / failed`）。
- **BREAKING**：无（全新工程）。

## Impact

- Affected specs：账号会话、单聊消息、媒体上传。
- Affected code：`server/`（Express + ws + better-sqlite3 + 本地 uploads）、`web/`（React + Vite + TypeScript，移动端 H5）。
- 外部依赖：无第三方短信、无对象存储、无支付 SDK、无动画库。

---

## 需求审计记录（v0.3.0）

本轮新增 6 项诉求的裁决。**唯一进入本版本的是第 1 项，且仅为上限参数调整；其余全部冻结，不产生任何代码。**

| 需求 | 结论 | 判定依据 | 处置 |
|---|---|---|---|
| 1. 发送高清原图 | 部分保留（限量） | 图片链路本就直传原文件，不压缩、不转码，无需新增架构；仅需放宽体积上限以覆盖手机原图 | 图片上限 10MB → **20MB**，原文件存储与查看 |
| 2. 发送 4K 视频 | 驳回 | 4K 原始文件常见 1–5GB/分钟，纯本地磁盘 + 无转码 + H5 播放器无法稳定承载，必须引入对象存储、转码集群与 CDN，属架构级变更 | 视频维持 ≤100MB；进入 V2 需求池 |
| 3. 动态社区（朋友圈） | 驳回 | 需 Feed 时间线、发布器、点赞评论、可见性规则与内容审核体系，是独立产品线，直接稀释「消息可靠抵达」这一核心价值 | 不进 V1；进入 V2 需求池 |
| 4. 多人语音/视频通话 | 驳回 | 需 WebRTC SFU、TURN、信令、房间状态机、回声消除与带宽治理，工程量高于本版本 IM 全链路 | 不进 V1；进入 V2 需求池 |
| 5. 第三方支付发红包 | 驳回（永久） | 涉及商户资质、资金托管、对账、退款与风控合规，无资质前提下技术与业务均不可交付 | 严禁开发，不进入任何版本 |
| 6. 小游戏中心 | 驳回 | 需游戏容器、资源分发、排行榜、道具体系与审核流程，属平台级工程 | 不进 V1；进入 V2 需求池 |

结论：**范围自本版本起冻结**。实现阶段仅允许落地本 spec 的 Feature Spec，不得以「顺手加一点」的方式扩展；被驳回项已全部写入 Not-To-Do List。

---

## # Project DNA

一个手机浏览器即可使用的 1v1 即时通讯工具，价值锚点是**消息在 3 秒内可靠抵达对方并落库可追溯**。

## # First Action Path

输入手机号 → 输入验证码 → 进入会话列表 → 选中一个联系人 → 发送一条文字/图片/视频消息 → 对方实时收到。

## # Technical Constraints

### Data Model

```
User        { id, phone UNIQUE, nickname, createdAt }
AuthSession { token PK, userId, expiresAt }
LoginAttempt{ phone PK, failCount, lockedUntil }
Conversation{ id, userAId, userBId, lastMessageId, updatedAt, UNIQUE(userAId,userBId) }
Message     { id, conversationId, senderId, type: text|image|video,
              content?, attachmentId?, status, clientMsgId, createdAt,
              UNIQUE(senderId, clientMsgId) }
Attachment  { id, ownerId, type: image|video, fileName, mimeType, size,
              storagePath, uploadStatus: pending|uploading|uploaded|bound|failed,
              totalChunks?, receivedChunks?, createdAt }
```

- 统一时间戳为毫秒级 Unix 整数（`INTEGER`），消息游标使用 `(createdAt, id)` 复合游标。
- 所有主键使用 `crypto.randomUUID()` 生成的字符串。

### State Machine

- `Message`：`sending → sent → delivered → read`；任一阶段异常 → `failed`；`failed → sending`（重试，复用 `clientMsgId` 保证幂等）。
- `Attachment`：`pending → uploading → uploaded → bound`；中断 → `failed`；`failed → uploading` 可重传。
- `Conversation.updatedAt` 在该会话任一新消息落库或已读上报时刷新，用于列表排序。

### 硬约束

- 文本 ≤ 2000 字符（按 `Array.from(str).length` 计）。
- 图片 ≤ 20MB，MIME ∈ `image/jpeg, image/png, image/webp`，原文件落盘，不做压缩与缩略图生成。
- 视频 ≤ 100MB，MIME ∈ `video/mp4, video/quicktime`，分片固定 2MB（最后一片可小于 2MB）。
- 历史分页 `limit` 默认 20，最大 50。
- 登录失败限流：同一手机号 10 分钟内失败 ≥ 5 次，锁定 10 分钟（进程内 Map 记录）。
- 上传目录 `server/uploads/`、数据库 `server/data/im.db`，均由 `.gitignore` 排除。

### 目录结构

```
server/
  src/index.ts          启动 HTTP + WS，监听 0.0.0.0:3001
  src/db.ts             better-sqlite3 连接与建表
  src/auth.ts           token 签发/校验中间件
  src/routes/auth.ts    验证码、登录
  src/routes/conversations.ts
  src/routes/messages.ts
  src/routes/uploads.ts
  src/ws.ts             在线连接表、事件分发
  data/im.db  uploads/
web/
  src/main.tsx  src/App.tsx
  src/api/client.ts     统一 fetch 封装 + 401 处理
  src/api/types.ts      与后端共享的类型与错误码常量
  src/pages/Login.tsx  Conversations.tsx  Chat.tsx
  src/hooks/useAuth.ts  useSocket.ts
vite.config.ts          dev 代理 /api、/ws → http://localhost:3001
```

---

## 接口契约

统一响应包（所有 HTTP 接口）：`{ code: number, message: string, data: T | null }`，HTTP 状态码与 `code` 语义保持一致；成功时 `code = 0`。

### 账号

| 方法 | 路径 | 鉴权 | 请求 | 成功 data | 主要错误 |
|---|---|---|---|---|---|
| POST | `/api/auth/code` | 否 | `{ phone: string }` | `{ expiresIn: 300 }` | 1001、1003 |
| POST | `/api/auth/login` | 否 | `{ phone, code }` | `{ token, user: { id, phone, nickname } }` | 1001、1002、1003 |
| GET | `/api/me` | 是 | — | `{ id, phone, nickname }` | 2001、2002 |

- 手机号格式：`^1[3-9]\d{9}$`。
- 开发环境验证码固定 `123456`，仍写入 `LoginAttempt` 用于限流；登录成功后清零。
- token 为随机 32 字节 hex，落 `AuthSession`，TTL 7 天。

### 会话

| 方法 | 路径 | 鉴权 | 请求 | 成功 data |
|---|---|---|---|---|
| GET | `/api/conversations` | 是 | — | `Conversation[]`：`{ id, peer:{id,nickname}, lastMessage:{type,preview,createdAt}\|null, unreadCount, updatedAt }` |
| POST | `/api/conversations` | 是 | `{ peerPhone }` | `{ id }`（已存在则复用） |

- 创建规则：`userAId = min(me, peer)`，`userBId = max(me, peer)`；`peerPhone === me.phone` 返回 3003；对方不存在返回 3002。
- `preview`：文本取前 30 字符；图片为 `[图片]`；视频为 `[视频]`。
- `unreadCount`：该会话中 `senderId != me` 且 `status != 'read'` 的消息数。

### 消息

| 方法 | 路径 | 鉴权 | 请求 | 成功 data |
|---|---|---|---|---|
| POST | `/api/messages` | 是 | `{ conversationId, type, content?, attachmentId?, clientMsgId }` | `Message` |
| GET | `/api/messages` | 是 | `?conversationId=&cursor=&limit=20` | `{ items: Message[], nextCursor: string \| null }` |
| POST | `/api/conversations/:id/read` | 是 | `{ lastMessageId }` | `{ updated: number }` |

- `Message` 出参：`{ id, conversationId, senderId, type, content, attachmentId, status, clientMsgId, createdAt, attachment?: { url, mimeType, size, width?, height?, durationMs? } }`。
- 重复 `(senderId, clientMsgId)`：直接返回已存在消息，HTTP 200，不新增记录。
- `type=text` 时 `content` 必填且 ≤2000；`type∈{image,video}` 时 `attachmentId` 必须存在且 `ownerId=me`、`uploadStatus=uploaded`，否则 4001/4003。
- 非会话成员访问返回 3004（403）。
- 游标编码：`base64("<createdAt>_<id>")`，服务端解析后按 `(createdAt, id) < cursor` 倒序取 `limit` 条，返回时按 `createdAt` 升序给前端渲染。

### 上传

| 方法 | 路径 | 鉴权 | 请求 | 成功 data |
|---|---|---|---|---|
| POST | `/api/uploads/image` | 是 | multipart `file` | `{ attachmentId, url, size, mimeType }` |
| POST | `/api/uploads/video/init` | 是 | `{ fileName, size, mimeType }` | `{ uploadId, chunkSize: 2097152, totalChunks }` |
| PUT | `/api/uploads/video/:uploadId/chunk?index=n` | 是 | 原始二进制 body | `{ index, receivedChunks }` |
| GET | `/api/uploads/video/:uploadId` | 是 | — | `{ uploadStatus, totalChunks, receivedChunks: number[] }` |
| POST | `/api/uploads/video/:uploadId/complete` | 是 | — | `{ attachmentId, url }` |
| GET | `/uploads/:attachmentId` | 否 | — | 文件流（`Content-Type` 取 `mimeType`，支持 Range） |

- 分片落盘 `server/uploads/tmp/<uploadId>/<index>.part`；`complete` 校验片数齐全（否则 5003）、合并后大小等于 `size`（否则 5003），产物 `server/uploads/<attachmentId>.<ext>`。
- 分片上传幂等：重复上传同一 `index` 覆盖写入并返回当前进度。
- 非 owner 访问他人 `uploadId` 返回 3004。

---

## WebSocket 事件协议

连接：`ws://<host>/ws?token=<token>`，握手校验失败直接关闭（close code `4001`）。

客户端 → 服务端：

```json
{ "type": "message.delivered", "messageId": "..." }
{ "type": "message.read", "conversationId": "...", "lastMessageId": "..." }
{ "type": "ping" }
```

服务端 → 客户端：

```json
{ "type": "message.new", "message": { ... } }
{ "type": "message.status", "messageId": "...", "status": "delivered|read" }
{ "type": "conversation.updated", "conversation": { ... } }
{ "type": "pong" }
```

- 在线表：`Map<userId, Set<WebSocket>>`，同一账号多端在线全量推送。
- 投递语义：消息落库后立即推送 `message.new`；接收端在消息进入可视区域后回 `message.delivered`；打开会话或滚动到底部回 `message.read`。
- 重连：指数退避 1s/2s/4s/8s，上限 30s；重连成功后重新拉取会话列表与当前会话最新 50 条消息，按 `id` 去重。
- 心跳：客户端每 25s 发 `ping`，45s 未收到 `pong` 主动断开重连。

---

## 页面与状态

### `/login`（未鉴权）
- 单列布局：手机号输入（11 位，数字键盘 `inputMode=numeric`）→「获取验证码」（60s 倒计时）→ 验证码 6 位输入 →「登录」。
- 提交中按钮 loading 且禁用；错误以行内文案展示，不清空已填手机号。
- 已持有效 token 访问 `/login` 自动跳 `/conversations`。

### `/conversations`（鉴权）
- 顶部：当前用户昵称 + 退出登录。
- 列表项：字母/首字头像占位、对方昵称、`preview`、`HH:mm | 昨天 | MM-DD`、未读数红点（>99 显示 `99+`）。
- 空态：「暂无会话」+「发起聊天」按钮；点击弹出输入对方手机号的底部弹层，成功后进入该会话。
- 收到 `message.new` / `conversation.updated` 时更新对应项并置顶，不整页刷新。

### `/chat/:conversationId`（鉴权）
- 顶部：返回、对方昵称；加载失败展示「会话不存在」并回列表。
- 消息区：按 `createdAt` 升序渲染；自己右对齐、对方左对齐；每条消息下方展示状态（仅自己可见，`sending` 转圈、`failed` 红色感叹号可点击重试、`read` 显示「已读」）。
- 分页：滚动到距顶部 < 100px 触发加载，插入后保持可视区域锚定（记录 `scrollHeight` 差值回填 `scrollTop`）。
- 输入栏：文本 textarea（自适应 1–4 行，`Enter` 发送，`Shift+Enter` 换行，移动端隐藏该快捷键说明）、图片按钮、视频按钮、发送按钮。
- 图片：`<img>` 渲染原图并由 CSS 限制最大 240px 宽（不生成缩略图文件），点击全屏查看。
- 视频：`<video controls playsinline>`，发送中显示进度百分比与「取消」。
- 布局：`100dvh` + `env(safe-area-inset-bottom)`；输入框聚焦使用 `visualViewport` 校正底部偏移，避免被键盘遮挡。
- 状态管理：React Context + `useReducer`，不引入 Redux/MobX。

---

## 错误码

| code | HTTP | 含义 |
|---|---|---|
| 0 | 200 | 成功 |
| 1001 | 400 | 手机号格式非法 |
| 1002 | 401 | 验证码错误或已过期 |
| 1003 | 429 | 登录失败次数过多，已锁定 |
| 2001 | 401 | 未携带 token |
| 2002 | 401 | token 失效或过期 |
| 3001 | 404 | 会话不存在 |
| 3002 | 404 | 对方账号不存在 |
| 3003 | 400 | 不能与自己建立会话 |
| 3004 | 403 | 无权限访问该资源 |
| 4001 | 400 | 消息内容非法（超长/类型不符） |
| 4002 | 404 | 会话不存在或无权限 |
| 4003 | 400 | 附件不可用（未上传完成或非本人） |
| 5001 | 413 | 文件超过体积上限 |
| 5002 | 415 | 文件类型不允许 |
| 5003 | 409 | 分片缺失或合并后大小不一致 |
| 5004 | 404 | 上传任务不存在 |
| 9001 | 500 | 服务端内部错误 |

前端约定：收到 2001/2002 时清空本地 token 并跳转 `/login`；其余错误以 toast 展示 `message`。

---

## 边界条件与失败处理

- **重复点击发送**：发送入口 300ms 内只接受一次；`clientMsgId` 在消息创建时生成一次，重试复用。
- **乐观消息与回包合并**：以 `clientMsgId` 匹配本地占位消息，回包后替换为服务端 `id` 与 `createdAt`，不产生重复气泡。
- **同毫秒消息排序**：排序键为 `(createdAt, id)`，避免同一毫秒内顺序抖动。
- **发送时离线**：WS 未连接则消息直接置 `failed`，恢复连接后用户手动重试（不做自动重发，避免重复）。
- **上传中离开页面**：组件卸载时中止 fetch（AbortController），未完成附件保持 `uploading`，下次进入会话不自动续传。
- **视频重试**：先 `GET /api/uploads/video/:uploadId` 取 `receivedChunks`，从第一个缺失分片继续，已传分片不重传。
- **服务端二次校验**：所有体积、MIME、归属校验在服务端重复执行，前端拦截仅作为体验优化。
- **并发建会话**：依赖 `UNIQUE(userAId,userBId)`，捕获唯一约束冲突后查询返回已有记录。
- **token 过期**：任意接口 401 → 清理本地状态 → `/login`；WS close code 4001 同处理。
- **上传文件访问**：`GET /uploads/:attachmentId` 不做鉴权（V1 以 UUID 不可猜测为界），路径拼接前校验 `attachmentId` 匹配 `^[0-9a-f-]{36}$`，防目录穿越。

---

## 验收口径

- 环境：`server` 监听 `0.0.0.0:3001`，`web` 监听 `0.0.0.0:5173`；手机与电脑同一局域网即可访问。
- 双端验证：两个浏览器（其一为移动端模拟器/真机）分别用 `13800000001` / `13800000002` 登录。
- 接口验证示例：

```bash
curl -s -X POST localhost:3001/api/auth/login -H 'Content-Type: application/json' \
  -d '{"phone":"13800000001","code":"123456"}'
curl -s localhost:3001/api/conversations -H 'Authorization: Bearer <token>'
curl -s -X POST localhost:3001/api/auth/login -H 'Content-Type: application/json' \
  -d '{"phone":"123","code":"123456"}'   # 期望 code=1001
```

- 实时性：以对方消息在聊天页出现为准，客户端记录 `Date.now()` 差值，要求 < 3000ms。
- 大视频：使用系统 `mkfile 100m` 或 `ffmpeg` 生成 100MB mp4，端到端发送并在对方可播放。
- 分页：脚本灌入 45 条消息，逐页拉取校验无重复无遗漏、`nextCursor` 最终为 `null`。

---

## ADDED Requirements

### Requirement: 手机号验证码登录
系统 SHALL 支持手机号 + 6 位数字验证码登录，首次登录自动创建账号并签发 7 天 token。

#### Scenario: 首次登录自动注册
- **WHEN** 用户输入未注册的合法手机号并提交开发环境固定验证码 `123456`
- **THEN** 系统创建 `User` 记录，返回 `token`，前端跳转会话列表

#### Scenario: 验证码错误
- **WHEN** 用户提交错误验证码
- **THEN** 返回 `code=1002`，停留在验证码页并展示行内错误

#### Scenario: 连续失败锁定
- **WHEN** 同一手机号 10 分钟内登录失败 5 次
- **THEN** 后续请求返回 `code=1003`（HTTP 429）

#### Scenario: 未登录访问
- **WHEN** 无 token 或 token 过期访问会话列表/消息接口
- **THEN** 返回 `code=2001/2002`，前端清空 token 并跳转登录页

### Requirement: 会话列表
系统 SHALL 展示当前用户参与的所有 1v1 会话，按 `updatedAt` 倒序，含对方昵称、最后消息摘要、时间与未读数。

#### Scenario: 有新消息时列表更新
- **WHEN** 对方发来消息且本端在会话列表页
- **THEN** 对应会话项置顶并更新摘要、时间与未读数，无需刷新页面

#### Scenario: 空会话列表
- **WHEN** 用户尚无任何会话
- **THEN** 展示「暂无会话」空态与「发起聊天」入口

#### Scenario: 重复建会话
- **WHEN** 对同一手机号重复调用创建会话
- **THEN** 返回同一 `id`，数据库不新增记录

### Requirement: 文本消息
系统 SHALL 支持发送与接收文本消息，发送后立即乐观渲染（`sending`），收到服务端回执后转 `sent`。

#### Scenario: 在线实时接收
- **WHEN** 双方均在线，A 向 B 发送文本
- **THEN** B 的聊天页 3 秒内追加该消息，A 端状态变为 `delivered`

#### Scenario: 超长文本被拒
- **WHEN** 用户输入超过 2000 字符
- **THEN** 发送按钮禁用并提示字数上限，不产生请求

#### Scenario: 幂等重试
- **WHEN** 前端以相同 `clientMsgId` 重复提交
- **THEN** 服务端返回同一条消息，仅一条落库

### Requirement: 图片消息
系统 SHALL 支持选择图片以原文件上传（不压缩、不生成缩略图），在聊天页限宽展示，点击可查看原图。

#### Scenario: 原图发送成功
- **WHEN** 用户选择 ≤20MB 的 jpg/png/webp 图片
- **THEN** 原文件直传（不压缩），展示上传进度；完成后消息状态为 `sent`，对方可见缩略展示并可点击查看原图

#### Scenario: 非法图片被拒
- **WHEN** 用户选择超过 20MB 或非白名单 MIME 的文件
- **THEN** 前端拦截提示，且直接调用接口时服务端返回 `5001/5002`

### Requirement: 视频消息（≤100MB）
系统 SHALL 支持发送 ≤100MB 的 mp4/mov 视频，采用 2MB 分片顺序直传，服务端合并后生成 `storagePath`，消息体仅携带 `attachmentId`。

#### Scenario: 分片上传后合并
- **WHEN** 用户选择 100MB 视频并发送
- **THEN** 前端按 2MB 切分逐片上传，全部成功后调用 `complete`，消息状态变为 `sent`

#### Scenario: 分片上传失败
- **WHEN** 任一分片返回非 2xx
- **THEN** 上传中止，消息转 `failed`；点击重试时先查询已收分片并从缺失分片继续

#### Scenario: 分片缺失即合并
- **WHEN** 未上传全部分片直接调用 `complete`
- **THEN** 返回 `code=5003`，不生成附件

#### Scenario: 超出体积上限
- **WHEN** 用户选择超过 100MB 的视频
- **THEN** 前端拦截，服务端 `init` 返回 `5001`

### Requirement: 消息状态与历史分页
系统 SHALL 维护消息状态机并支持游标分页拉取历史消息。

#### Scenario: 上滑加载历史
- **WHEN** 用户在聊天页顶部上滑
- **THEN** 按游标拉取更早的 20 条消息插入顶部，可视内容位置不跳动

#### Scenario: 已读回执
- **WHEN** 接收方打开会话且消息可见
- **THEN** 前端上报已读，发送方对应消息状态更新为 `read`

---

## # Feature Spec（仅审计通过项）

1. **账号会话**：手机号 + 固定验证码登录，token 鉴权中间件，7 天有效期，失败限流。
2. **单聊会话**：1v1 唯一约束（`userAId < userBId`），列表按 `updatedAt` 排序，含空态与发起聊天。
3. **文本消息**：≤2000 字符，乐观渲染，`clientMsgId` 幂等。
4. **图片消息**：单文件直传 ≤20MB，原图落盘不压缩，MIME 白名单，限宽展示 + 点击查看原图。
5. **视频消息**：≤100MB，2MB 分片顺序上传 + 合并校验，从缺失分片重试。
6. **实时与状态**：WebSocket 在线投递、心跳重连，`sending/sent/delivered/read/failed` 状态机，已读上报。
7. **历史记录**：`(createdAt, id)` 复合游标分页，每页 20 条。

## # Not-To-Do List

- ❌ 严禁开发红包 / 转账 / 任何支付、资金、对账、风控逻辑（涉及支付资质与合规，非 IM 核心链路）。
- ❌ 严禁开发朋友圈 / 动态 Feed / 点赞评论 / 关注关系（独立社区产品线，需内容审核体系）。
- ❌ 严禁开发群聊、一对一/多人语音通话、一对一/多人视频通话，严禁引入 WebRTC / TURN / SFU 相关依赖。
- ❌ 严禁开发消息撤回、消息编辑、表情商店、消息搜索、已读回执之外的任何会话辅助功能。
- ❌ 严禁开发小游戏中心、游戏容器、排行榜、道具与虚拟资产体系。
- ❌ 严禁支持 4K 视频或超过 100MB 的视频上传，严禁视频转码、封面截帧、码率压制（已移入 V2 需求池）。
- ❌ 严禁对图片做压缩、转码或缩略图生成；只存原文件，页面仅做展示尺寸限制。
- ❌ 严禁引入自定义转场动画库、粒子特效、主题皮肤等视觉装饰；仅使用浏览器默认滚动与系统级过渡。
- ❌ 严禁接入第三方短信服务商、对象存储、CDN、消息推送厂商；验证码固定 + 本地文件存储。
- ❌ 严禁 AI 内容审核与消息端到端加密。
- ❌ 严禁引入 Redux/MobX 等状态库与 UI 组件库主题系统；样式用原生 CSS。
