# Nexus Chat 领域模型

> 字段级数据字典以 `Nexus-Chat-PRD-v1.0.md` v1.1 第 6 章为唯一事实来源；本文定义统一语言与领域不变量。

## 1. 统一语言

| 术语 | 定义 |
|---|---|
| **User** | Supabase Auth 认证主体；公开资料仅存展示信息，不含在线状态。 |
| **UserIdentity** | 服务端手机号身份索引；与公开资料分离，不向浏览器开放。 |
| **Conversation** | 唯一 1:1 私聊容器；V1 不存在群聊类型或管理员。 |
| **Member** | 用户与会话的参与关系；每个私聊恰好两名成员。 |
| **Message** | 会话内持久化消息；按 `seq` 排序，通过 `client_msg_id` 幂等。 |
| **MediaAsset** | 私有图片或语音资产；只有 `ready` 状态可绑定消息。 |

## 2. 核心对象

### User / UserIdentity

- `users.id` 与 `auth.users.id` 一致。
- `users` 仅包含 `name/avatar_url` 等公开资料。
- 明文手机号不得进入公开业务表；身份索引只允许受控服务端流程访问。
- V1 不定义 `online/offline` 或设备管理属性。

### Conversation / Member

- `pair_key` 由服务端按两名用户 UUID 排序生成并唯一约束。
- 禁止自聊；同一对用户只能存在一个会话。
- 会话与两名成员必须原子创建；V1 禁止成员增删改。
- `last_seq` 是消息序号分配器，不允许客户端修改。

### Message

- 类型仅为 `text/image/voice`。
- `sender_id` 必须属于 `conversation_id` 对应的两名成员之一。
- `(conversation_id, seq)` 唯一；`(conversation_id, sender_id, client_msg_id)` 唯一。
- 同一幂等键必须匹配相同 `payload_hash`，否则返回 `409 IDEMPOTENCY_CONFLICT`。
- 文本为 1–4000 Unicode 码点；媒体消息必须绑定上传者本人的 `ready` 资产。
- 服务端不保存 `status/delivered/read`，不提供消息撤回、编辑或删除。

### MediaAsset

- 仅支持 `image/voice`，存放于 Supabase Storage 私有桶。
- 状态为 `uploading/processing/ready/failed`。
- 同一资产最多绑定一条消息；未绑定资产 24 小时后清理。
- 对象键不公开，只有上传者或所在会话成员可获取短期签名 URL。

## 3. 关系图

```mermaid
erDiagram
    USER ||--|| USER_IDENTITY : "服务端身份索引"
    USER ||--o{ MEMBER : "参与"
    CONVERSATION ||--|{ MEMBER : "恰好两名成员"
    USER ||--o{ MESSAGE : "发送"
    CONVERSATION ||--o{ MESSAGE : "包含"
    MEDIA_ASSET |o--o| MESSAGE : "最多绑定一条"
    USER ||--o{ MEDIA_ASSET : "上传"
```

## 4. 核心业务不变量

1. PostgreSQL 是消息真源，Realtime 只是增量通知。
2. 消息、序号和会话摘要必须在同一事务中提交。
3. 只有事务提交成功，发送方客户端才可进入 `sent`。
4. 超时或断网不能证明未落库；重试复用原幂等键并允许增量对账。
5. 所有消息查询必须校验会话成员并携带 `conversation_id`，按 `seq` 分页。
6. V1 不进入 Delivered/Read，不维护已读、未读、在线或多端同步状态。
