# Nexus IM 系统架构图

> 唯一技术基线：Next.js + Supabase。业务约束以 `Nexus-Chat-PRD-v1.0.md` v1.1 为准。

```mermaid
graph TD
    subgraph FE["前端边界"]
        C["Next.js Client<br/>移动端 H5 · TanStack Query"]
        RT["Realtime Client<br/>短期用户令牌 · 单会话订阅"]
    end

    subgraph BE["Next.js 服务端边界"]
        API["app/api/v1<br/>Route Handlers<br/>鉴权 · 校验 · 统一响应"]
        SVC["services<br/>会话 · 消息 · 媒体 · 同步"]
        DB["db<br/>Supabase 查询 · RPC · 事务"]
        API --> SVC
        SVC --> DB
    end

    subgraph SB["Supabase"]
        AUTH["Auth<br/>手机号 OTP"]
        PG["PostgreSQL<br/>RLS · 消息真源"]
        REALTIME["Realtime Postgres Changes<br/>增量通知"]
        STORAGE["Storage 私有桶<br/>签名 URL"]
    end

    WORKER["独立 media worker<br/>图片处理 · 语音转码"]

    C -->|"HTTPS /api/v1"| API
    API -->|"手机号 OTP / 会话管理"| AUTH
    DB -->|"用户上下文 / RLS"| PG
    SVC -->|"私有对象与签名 URL"| STORAGE
    STORAGE --> WORKER
    WORKER -->|"更新 ready/failed"| PG
    PG -.->|"提交后的变更通知"| REALTIME
    REALTIME -.->|"提示 after_seq 增量补拉"| RT
    API -->|"短期 Realtime 用户令牌"| RT
```

## 边界约束

- 页面与组件不得直接编写复杂查询或业务判断，必须经过 `services/` 与 `db/`。
- 浏览器业务 CRUD 统一经过 Route Handlers；前端不得出现 `service_role`。
- PostgreSQL 是消息唯一真源；Realtime 只通知变更，不保证完整性。
- 消息事务提交后才能返回 `sent`；接收端通过 `after_seq` 补齐。
- 媒体处理不占用 Route Handler 请求进程；只有 `ready` 媒体可绑定消息。
- V1 不包含独立自研 API 服务、自研长连接服务或第二套对象存储。
