# 消息生命周期状态机

> V1 仅定义发送方客户端状态。服务端不持久化消息状态，不进入 Delivered/Read。

```mermaid
stateDiagram-v2
    [*] --> Sending : 点击发送并生成 client_msg_id

    state "Sending（发送中/结果确认中）" as Sending
    state "Failed（失败或结果未知，可重试）" as Failed
    state "Sent（服务端已提交）" as Sent

    Sending --> Sent : 成功响应或 after_seq 对账命中
    Sending --> Failed : 明确拒绝 / 网络超时 / 断网 / 5xx
    Failed --> Sending : 重试并复用原 client_msg_id
    Sent --> [*]

    note right of Sending : 本地乐观渲染，尚未确认事务结果
    note right of Failed : 不代表一定未落库，禁止换新幂等键
    note right of Sent : 可持久回溯，不表示对方已送达或已读
```

## 关键约束

- `sent` 的唯一依据是服务端事务提交结果，或增量同步中找到同一幂等键的持久化消息。
- 超时、断网和 5xx 属于结果未知；UI 可展示失败与重试，但必须复用原 `client_msg_id`。
- 相同幂等键与相同负载返回原消息；相同幂等键与不同负载返回 `409 IDEMPOTENCY_CONFLICT`。
- 客户端按消息 `id` 与 `(sender_id, client_msg_id)` 去重，按 `seq` 排序。
- Realtime 通知、接收方拉取或页面打开均不得推进到 Delivered/Read。
- V1 不定义撤回、编辑、删除、已读、未读或多端状态迁移。
