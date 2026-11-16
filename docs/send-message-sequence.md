# 用户 A 发送消息给用户 B · 统一时序图

```mermaid
sequenceDiagram
    autonumber
    participant A as UserA<br/>Next.js Client
    participant API as Route Handler<br/>/api/v1
    participant SVC as Service
    participant REPO as db/RPC
    participant DB as Supabase PostgreSQL
    participant RT as Supabase Realtime
    participant B as UserB<br/>Next.js Client

    A->>A: 生成 client_msg_id，本地 sending
    A->>API: POST /api/v1/conversations/{id}/messages
    API->>API: 校验用户会话、Origin 与参数
    API->>SVC: sendMessage(command)
    SVC->>SVC: 规范化负载并计算 payload_hash
    SVC->>REPO: 以用户上下文调用发送消息 RPC
    REPO->>DB: BEGIN
    DB->>DB: 校验两名成员中的发送者身份
    DB->>DB: 校验文本或 ready 媒体归属与类型
    DB->>DB: 检查 conversation_id + sender_id + client_msg_id
    alt 相同幂等键、相同 payload_hash
        DB-->>REPO: 返回原消息
    else 相同幂等键、不同 payload_hash
        DB-->>REPO: 409 IDEMPOTENCY_CONFLICT
    else 新消息
        DB->>DB: 锁定会话并递增 last_seq
        DB->>DB: 插入消息并更新会话摘要
        DB->>DB: COMMIT
        DB-->>REPO: 返回完整消息
    end
    REPO-->>SVC: 持久化结果
    SVC-->>API: 结构化结果
    API-->>A: 200 {ok:true,data:{message}}
    A->>A: 按 client_msg_id 合并并转为 sent

    DB-->>RT: 事务提交后的 messages 变更
    RT-->>B: 增量变更通知
    B->>API: GET messages?after_seq={local_max_seq}
    API-->>B: 按 seq ASC 返回增量，has_more 时续拉
    B->>B: 按 id/client_msg_id 去重，按 seq 插入
```

## 可靠性与失败语义

- 事务提交是 `sent` 的唯一条件，Realtime 通知不是持久化条件。
- 超时、断网或 5xx 不等于未落库；重试必须复用原 `client_msg_id`。
- 重试可返回原消息；也可通过 `after_seq` 对账后转为 `sent`。
- Realtime 重复、乱序或丢失时，以数据库和 `seq` 为准，不触发全量刷新。
- 媒体未达 `ready`、发送者非成员或负载不合法时，不得分配新的 `seq`。
