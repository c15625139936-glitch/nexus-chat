# 本地链路验证记录

> 目的：把「已读回执到底通不通」从口头结论变成可复现的证据。
> 单层验证都不够——协议层过了不代表浏览器连得上，API 层过了不代表推送到了，所以分三层记录。

## 环境

| 项 | 值 |
| --- | --- |
| 日期 | 2026-12-10 |
| 系统 | macOS arm64 |
| Node | v26.13.1（`.nvmrc`） |
| Supabase CLI | 3.1.0 |
| 端口 | Web 3002 / 回执 WS 3102 / Supabase API 44121 |

## 第 1 层：静态检查与单元/集成测试

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 环境自检 | `npm run doctor` | exit=0，8 项全部 OK |
| 类型检查 | `npx tsc --noEmit` | exit=0 |
| Lint | `npm run lint` | exit=0 |
| 测试 | `npm test` | 135 通过 / 0 失败 / 36 套件 |
| 构建 | `npm run build` | exit=0，8 页面 + 12 API 路由 |

其中 `已读回执 WS 协议` 一组覆盖 6 个场景：首包鉴权失败即断开、单次 RPC 后才 ACK 并双向广播、重复高水位只 ACK 不重复广播、重连 sync 恢复、非法批次不进 RPC、过多 in-flight 触发背压关闭。

## 第 2 层：HTTP API 链路（curl）

脚本：`verify-local.sh`（不入库，可随时重跑）

| 环节 | 断言 |
| --- | --- |
| OTP 发码 | 返回 `token_hash`，`verification_type` 动态（新用户 `signup`，老用户 `magiclink`） |
| OTP 校验 | 200，且写入 `HttpOnly` 会话 cookie |
| 建会话 | 200，返回 conversation id |
| 发消息 ×3 | 200，`seq` 单调递增 1→2→3 |
| 上报已读 | bob 上报 `last_read_seq=3` |
| 读回执（alice 视角） | `peer_last_read_seq=3` |
| 读回执（bob 视角） | `my_last_read_seq=3` |

结果：`PASS=13 FAIL=0`。

补充：连续两次运行返回**同一个 conversation id**，证明「1:1 会话按 peer 唯一复用」生效。

## 第 3 层：浏览器端 WS 推送（人工）

两个不共享 cookie 的会话（普通窗口 + 无痕窗口）分别登录 `alice@example.com` / `bob@example.com`。

| 用例 | 预期 | 结果 |
| --- | --- | --- |
| alice 发消息 | bob 侧实时出现 | 通过 |
| bob 停留会话页 | alice 侧 1~2s 内「已送达」→「已读」 | 通过 |
| DevTools → Network → WS | 连接为 `ws://127.0.0.1:3102/`，101 Switching Protocols，可见 `mark_read` / `ack` 帧 | 通过 |
| 反向：停 WS 只起 Web | alice 侧**不再**变「已读」 | 通过 |

反向用例是决定性的：`components/chat/useReadReceipts.ts` 没有轮询兜底，只有 WebSocket 指数退避重连。所以 WS 一停已读就断，不存在 HTTP 偷偷补上的可能——这证明回执确实走自建 WS，而不是 Supabase Realtime。

## 未覆盖

- 生产环境的 Magic Link 真实邮件投递（本地走 BFF 直接返回 `token_hash`）。
- HTTPS / `wss://` 下的跨域与 Origin 白名单（依赖 `NEXUS_ALLOWED_ORIGINS`）。
- 多副本 WS 的跨实例广播（当前单实例，无 Redis pub/sub）。