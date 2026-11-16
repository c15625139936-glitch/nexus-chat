# Tasks（v0.3.0）

> **状态：FROZEN（2026-11-16）**
> 本文件已冻结，暂停作为开发、继续维护及验收依据，仅保留用于历史审查。等待唯一业务与技术基线确定后再归档或重写；在此之前，禁止依据本文件新增或修改代码。

> 目标：移动端 H5 单人可跑的 1v1 IM。技术栈：`server/`（Node.js + Express + ws + better-sqlite3 + 本地 uploads）、`web/`（React + Vite + TypeScript）。

- [ ] Task 1: 搭建工程骨架、数据层与契约常量
  - [ ] SubTask 1.1: 初始化 `server/`（Express、ws、better-sqlite3），`GET /health` 返回 200，监听 `0.0.0.0:3001`
  - [ ] SubTask 1.2: 建 `users / auth_sessions / login_attempts / conversations / messages / attachments` 六张表与唯一约束（`phone`、`conversations(userAId,userBId)`、`messages(senderId,clientMsgId)`）
  - [ ] SubTask 1.3: 实现统一响应包 `{ code, message, data }` 与错误码常量表（见 spec.md 错误码章节）
  - [ ] SubTask 1.4: 初始化 `web/`（React + Vite + TS），移动端 viewport，路由 `/login`、`/conversations`、`/chat/:conversationId`，Vite 代理 `/api`、`/ws`、`/uploads`
  - [ ] SubTask 1.5: `web/src/api/types.ts` 共享类型与错误码，`api/client.ts` 统一 fetch 封装（401/2001/2002 自动登出）
  - [ ] SubTask 1.6: 验证：`/health` 返回 200；`web` 打开 `/login` 正常渲染

- [ ] Task 2: 手机号验证码登录、限流与鉴权
  - [ ] SubTask 2.1: `POST /api/auth/code` 校验收手机号并返回 `expiresIn: 300`（开发固定 `123456`）；`POST /api/auth/login` 校验后签发 7 天 token，首次登录自动建 `User`
  - [ ] SubTask 2.2: 登录失败计数与锁定（10 分钟 ≥5 次 → `1003`），成功后清零
  - [ ] SubTask 2.3: token 鉴权中间件（`2001/2002`）与 `GET /api/me`
  - [ ] SubTask 2.4: 登录页两步流程（获取验证码 60s 倒计时 + 6 位验证码），token 存 localStorage
  - [ ] SubTask 2.5: 验证：curl 登录拿到 token；`phone=123` 返回 `1001`；连续错码 5 次返回 `1003`

- [ ] Task 3: 会话列表与发起会话
  - [ ] SubTask 3.1: `GET /api/conversations` 按 `updatedAt` 倒序返回 `peer`、`lastMessage.preview`、`unreadCount`、`updatedAt`
  - [ ] SubTask 3.2: `POST /api/conversations { peerPhone }` 按 `min/max` 规则创建或复用，处理唯一约束并发冲突；`3002/3003` 错误
  - [ ] SubTask 3.3: 会话列表页：头像占位、摘要、时间格式（`HH:mm/昨天/MM-DD`）、未读红点、空态、发起聊天底部弹层
  - [ ] SubTask 3.4: 验证：新账号空态；重复创建返回同一 `id`；别人发消息后未读数与置顶正确

- [ ] Task 4: 文本消息与 WebSocket 实时投递
  - [ ] SubTask 4.1: `WS /ws?token=` 握手校验（失败 close `4001`），`Map<userId, Set<WS>>` 多端在线，`ping/pong` 心跳
  - [ ] SubTask 4.2: `POST /api/messages` 落库并返回，`(senderId, clientMsgId)` 幂等，非成员 `3004`
  - [ ] SubTask 4.3: 推送 `message.new`；处理 `message.delivered` 并回推 `message.status`
  - [ ] SubTask 4.4: 聊天页乐观渲染与 `clientMsgId` 合并回包，`sending/sent/delivered/failed` 展示与失败重试（复用 `clientMsgId`）
  - [ ] SubTask 4.5: `useSocket` 指数退避重连（1/2/4/8s，上限 30s），重连后拉会话列表与当前会话最新 50 条并按 `id` 去重
  - [ ] SubTask 4.6: 验证：双浏览器 3 秒内互通；相同 `clientMsgId` 重复提交仅一条；杀进程重启 WS 后自动恢复

- [ ] Task 5: 历史消息分页与已读回执
  - [ ] SubTask 5.1: `GET /api/messages?conversationId&cursor&limit=20`，`(createdAt,id)` 复合游标，返回升序 `items` 与 `nextCursor`
  - [ ] SubTask 5.2: `POST /api/conversations/:id/read { lastMessageId }` 批量置已读并推送 `message.status=read`
  - [ ] SubTask 5.3: 聊天页顶部上滑分页，插入后回填 `scrollTop` 保持位置不跳动；进入会话/滚到底部触发已读
  - [ ] SubTask 5.4: 验证：灌 45 条消息，3 页取完，无重复无遗漏，末页 `nextCursor=null`；对端显示「已读」

- [ ] Task 6: 图片消息
  - [ ] SubTask 6.1: `POST /api/uploads/image`（multipart，≤20MB，MIME 白名单），原文件落盘（不压缩、不生成缩略图）并生成 `Attachment(uploaded)`
  - [ ] SubTask 6.2: `GET /uploads/:attachmentId` 文件流（正确 `Content-Type`，支持 Range，校验 UUID 防穿越）
  - [ ] SubTask 6.3: 聊天页选图、上传进度、原图限宽展示、点击全屏查看原图；超限/非法类型前端拦截
  - [ ] SubTask 6.4: 验证：图片双端可见且为原图；21MB 或非白名单文件前端拦截且服务端返回 `5001/5002`

- [ ] Task 7: 视频分片上传（≤100MB）
  - [ ] SubTask 7.1: `POST /api/uploads/video/init`（返回 `uploadId/chunkSize/totalChunks`）、`PUT .../chunk?index=`、`GET .../:uploadId` 查进度、`POST .../complete` 合并
  - [ ] SubTask 7.2: 服务端强校验 ≤100MB、mp4/mov、片数齐全与合并后大小一致（`5001/5002/5003`），分片重复上传覆盖幂等
  - [ ] SubTask 7.3: 前端 2MB 顺序切片、进度条、取消（AbortController）、失败从缺失分片重试
  - [ ] SubTask 7.4: 验证：`mkfile 100m` 生成视频端到端发送且对方可播放；中断后重试不重传已传分片；>100MB 被拦截

- [ ] Task 8: 端到端回归验收
  - [ ] SubTask 8.1: 按 spec.md「验收口径」跑 curl 用例与 45 条消息分页脚本
  - [ ] SubTask 8.2: 双端走查全部 Scenario（登录/锁定、空态、实时、幂等重试、分页锚定、已读、媒体上限、WS 重连）
  - [ ] SubTask 8.3: 修复未通过项，并确认代码中不存在 4K/超 100MB 视频、朋友圈、语音视频通话、红包支付、小游戏中心相关实现，确保 checklist.md 全部可勾选

# Task Dependencies

- Task 2 依赖 Task 1
- Task 3 依赖 Task 2
- Task 4 依赖 Task 3
- Task 5 依赖 Task 4
- Task 6、Task 7 依赖 Task 4（彼此可并行）
- Task 8 依赖 Task 1–7
