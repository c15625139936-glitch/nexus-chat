# Nexus Chat 领域实体 ER 图

> 本图对应 Next.js + Supabase 统一基线。完整字段与约束以 PRD v1.1 第 6 章为准。

```mermaid
erDiagram
    USER ||--|| USER_IDENTITY : "身份索引"
    USER ||--o{ MEMBER : "参与"
    CONVERSATION ||--|{ MEMBER : "恰好两名成员"
    USER ||--o{ MESSAGE : "发送"
    CONVERSATION ||--o{ MESSAGE : "包含"
    USER ||--o{ MEDIA_ASSET : "上传"
    MEDIA_ASSET |o--o| MESSAGE : "一对一绑定"

    USER {
        uuid id PK "Supabase Auth 用户 ID"
        text name "展示名"
        text avatar_url "可空头像"
        timestamptz created_at
        timestamptz updated_at
    }

    USER_IDENTITY {
        uuid user_id PK,FK "服务端专用"
        text phone_hash UK "HMAC 手机号索引"
        text phone_last4 "脱敏尾号"
        timestamptz created_at
        timestamptz updated_at
    }

    CONVERSATION {
        uuid id PK
        text pair_key UK "排序后的用户对"
        bigint last_seq "序号分配器"
        uuid last_message_id FK "可空"
        text last_message_preview "可空"
        timestamptz last_message_at "可空"
        timestamptz created_at
        timestamptz updated_at
    }

    MEMBER {
        uuid user_id PK,FK
        uuid conversation_id PK,FK
        timestamptz created_at
    }

    MESSAGE {
        uuid id PK
        uuid conversation_id FK
        uuid sender_id FK
        bigint seq "会话内单调递增"
        text client_msg_id "幂等键"
        text payload_hash "负载哈希"
        text type "text/image/voice"
        text content "媒体消息可空"
        uuid media_id FK "图片或语音必填"
        timestamptz created_at
    }

    MEDIA_ASSET {
        uuid id PK
        uuid owner_id FK
        text storage_key "私有对象键"
        text kind "image/voice"
        text mime_type
        bigint size_bytes
        integer width "可空"
        integer height "可空"
        integer duration_ms "可空"
        text status "uploading/processing/ready/failed"
        timestamptz created_at
        timestamptz updated_at
    }
```

## 关系与删除边界

- `MEMBER` 联合主键为 `(user_id, conversation_id)`，每个私聊必须恰好两条成员记录。
- `MESSAGE` 在 `(conversation_id, seq)` 与 `(conversation_id, sender_id, client_msg_id)` 上唯一。
- 一个 `MEDIA_ASSET` 最多关联一条 `MESSAGE`；未绑定资产才能执行 24 小时清理。
- 用户、会话、消息和媒体的删除策略必须单独评审，不得默认级联物理删除双方历史。
