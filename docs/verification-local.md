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
## 两个实时性缺陷（已修复）

首次在浏览器里做双窗口验证时，已读状态表现为「必须手动刷新才更新」。服务端持久化是正确的，问题在客户端。定位过程记录在这里，因为它是一个「单元测试全绿、接线却是断的」的典型案例。

### 缺陷 1：乐观更新污染了「服务端已确认」水位线

`useReadReceipts` 里有两个本该分开的水位线，实际共用了同一个变量 `confirmedRef`：

```js
// markRead：为了让 UI 立刻显示已读，先推进本地水位
candidateRef.current = Math.max(candidateRef.current, seq);
advanceOwn(seq);          // confirmedRef = seq
scheduleFlush();          // 走 WebSocket

// flush：发包前又用 confirmedRef 判断是否需要上报
const seq = candidateRef.current;
if (seq <= confirmedRef.current) return;   // 恒成立，永远 return
```

`advanceOwn` 是乐观更新，代表「UI 认为自己已读」；`flush` 需要的是「服务端已确认」。两者混用后，`flush` 永远认为已经确认过，**WebSocket 那条路一次都没有真正发过包**。函数名与注释都写得没错，错在复用了一个变量的两种语义。

修复：新增 `ackedRef`，只在收到 `read.ack`、`read.sync.result` 或 HTTP 上报成功后推进；`flush` 改比对 `ackedRef`。

### 缺陷 2：HTTP 兜底路径不触发广播

`markRead` 在 WS 未就绪时会退化到 `markReadViaHttp`，走 `POST /api/v1/conversations/[id]/read-receipts`。这条路由直接调用数据库 RPC，**不经过 3102 上的回执服务**，因此 `broadcastChanged()` 不会被调用，对端收不到 `read.receipt.batch` 推送，只能靠自己刷新时 `GET` 拉到新值。

这解释了一个容易误判的现象：数据是对的、刷新就能看到，但实时推送缺失。当时的日志特征是 `POST .../read-receipts` 多次、`ws:mark_read` 零次。

修复：页面加载瞬间的首次上报不再抢跑，改为在连接建立中先排队，`auth.ok` 后的 `sync.result` 触发补发；并加 2 秒兜底计时器，超过则退回 HTTP，避免把水位线丢在队列里。

**遗留**：HTTP 兜底本身仍不广播（属于架构取舍）。修复后它只在 WS 完全不可用时触发，正常情况下所有上报都走 WS。若后续要彻底消除这个分支，需要让 HTTP 写路径回调回执服务的内部接口，或让回执服务订阅数据库变更。

### 为什么 135 个测试没拦住

`tests/ws/read-receipts.test.ts` 直接对服务端发送 `read.mark.batch` 帧，验证的是协议契约：鉴权、ACK、双向广播、重复高水位不重复广播、重连 sync 恢复。这层确实是正确的。断掉的是 React hook 到 WebSocket 之间的接线，测试覆盖不到那里。

教训：协议层测试通过，不等于端到端链路的写入真的发生。浏览器里的双窗口验证不可省，而且要验证的是「不刷新就看到」，不是「刷新后能看到」——后者会被 HTTP 兜底掩盖。

### 反向验证（修复后才成立）

停掉 3102 端口上的回执服务，保留 Next：发消息后对端已读不再更新，且等待无恢复。重启服务并刷新，实时更新恢复。

修复前这个测试是无效的——当时写操作走 HTTP，停不停 WS 结果一样，容易得出「WS 起作用了」的错误结论。