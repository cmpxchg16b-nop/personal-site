# 评论系统设计与接口

## 1. 目标与结构

评论按 `channelId` 组织；频道可以对应文章、页面或聊天线程。系统提供：

- 匿名读取频道内未删除评论；
- 登录用户追加评论；
- 管理员软删除评论；
- MongoDB 持久化；
- 创建与删除审计，审计数据不进入公开 API；
- 基于链尾评论 ID 的乐观并发控制。

调用链：

```text
HTTP request
  → JWT / Session middleware
  → comments.CommentsHandler
  → comment.CommentServiceProvider
  → MongoCommentProvider（配置 MONGODB_URI）
     或 OnMemoryCommentProvider（本地/测试回退）
```

用户身份仍以验证后的 JWT claims 为事实来源。系统没有用户表，也不把用户档案写入 MongoDB；评论文档仅保存作者标识和审计所需的操作者标识。

## 2. 身份与角色

`pkg/auth` 定义：

```go
type Role string

const (
    RoleAdmin Role = "admin"
    RoleUser  Role = "user"
)
```

`role` 是自定义 JWT claim，依次映射到：

```text
CustomClaimType.Role
  → Context CtxKeyRole（auth.Role）
  → Session.Role()
  → ProfileResponse / TicketIdentity
```

规则：

- Visitor、GitHub、Google 和通用 OIDC 登录固定签发 `RoleUser`；
- `sign --role=admin` 可签发管理员会话，缺省为 `RoleUser`；
- 缺少 role 的旧 JWT 按 `RoleUser` 处理；
- 未定义的 role 会被拒绝；
- 追加评论允许 `admin` 和 `user`；
- 删除只接受 `RoleAdmin`，鉴权在 HTTP Handler 中执行，Provider 不信任客户端传入的角色。

## 3. HTTP API

### 3.1 读取评论

```http
GET /api/comments/channel/{channelId}
```

无需认证。成功返回 `200 application/json`：

```json
{
  "comments": [
    {
      "id": "comment-uuid",
      "channel_id": "post-1",
      "user_id": "display-name",
      "serial_number": 0,
      "last_comment_id": "",
      "content": "plain text",
      "mime_type": "text/plain",
      "creation_time": 1782316800,
      "last_modified": 1782316800
    }
  ],
  "last_comment_id": "actual-chain-tail-uuid"
}
```

- `comments` 仅包含未删除评论，按 `serial_number` 从旧到新排序。
- 删除中间评论会留下序号缺口；后续评论的 `last_comment_id` 仍可能指向被过滤的节点。
- 顶层 `last_comment_id` 是实际链尾，包含已软删除的尾节点。
- 全部评论删除后，`comments` 为 `[]`，顶层 `last_comment_id` 仍指向已删除链尾。
- 频道从未有评论时，`comments` 为 `[]`，顶层 `last_comment_id` 为 `""`。
- 响应不包含删除标记、富文本、IP、User-Agent 或创建/删除审计。

列表与链尾分别读取。并发追加时，链尾可能新于当前列表；客户端仍使用该链尾追加，若链尾再次前进则按 `409` 流程重读。

### 3.2 追加评论

```http
PUT /api/comments/channel/{channelId}
Content-Type: application/json
Cookie: jwt=<session-token>
```

请求：

```json
{
  "content": "new comment",
  "mime_type": "text/plain",
  "last_comment_id": "actual-chain-tail-uuid"
}
```

- `content` 必填且不能是空字符串；请求体最大 1 MiB。
- `mime_type` 缺省为 `text/plain`，其他类型返回 `415`。
- 第一条评论的 `last_comment_id` 为 `""`。
- 后续必须使用最近一次 GET 的顶层 `last_comment_id`，不能从最后一条可见评论推导。
- PUT 成功后，响应评论的 `id` 成为新链尾。
- 作者由 Session 决定：优先 username，为空时使用 subject；请求体不能指定作者。

成功返回 `201` 和单条评论对象。常见错误：

| 状态 | 条件 |
| --- | --- |
| `400` | JSON 无效、请求体超限、content 为空、父评论不存在或跨频道 |
| `401` | 无有效会话或会话没有身份 |
| `409` | 父节点已有后继，调用者的链尾已过期 |
| `415` | 不支持的 MIME 类型 |
| `500` | 数据库或其他内部错误 |

`409` 的处理流程是重新 GET，保留用户草稿，再使用新链尾重试。

### 3.3 软删除评论

```http
DELETE /api/comments/channel/{channelId}/{commentId}
Cookie: jwt=<admin-session-token>
```

成功返回 `204`，无响应体。删除是幂等操作：重复删除仍返回 `204`，第一次删除审计不会被覆盖。

| 状态 | 条件 |
| --- | --- |
| `204` | 删除成功，或评论此前已删除 |
| `400` | 评论属于其他频道 |
| `401` | 未登录或会话没有身份 |
| `403` | role 不是 `admin` |
| `404` | 评论不存在 |
| `500` | 数据库或其他内部错误 |

软删除不会：

- 清空或修改 `content`；
- 删除 MongoDB 文档；
- 修改 `LastCommentId`、`SerialNumber`、`RichContent`；
- 修改 `LastModified`；
- 释放父链接或允许从旧父节点建立新分支。

## 4. 评论链与并发协议

每个频道是一条线性链：

```text
root(serial=0,last="")
  → comment(serial=1,last=root.id)
  → comment(serial=2,last=previous.id)
```

`CommentServiceProvider` 提供：

```go
GetCommentsByChannelId(ctx, requestingUser, channelId)
GetLastCommentId(ctx, channelId)
PutComment(ctx, newComment, lastCommentId, requestingUser, channelId, metadata)
DeleteComment(ctx, channelId, commentId, metadata)
```

MongoDB 使用每评论一文档，并依赖两个索引：

```text
{channel_id: 1, last_comment_id: 1}  unique, non-partial, one_successor
{channel_id: 1, serial_number: 1}    non-unique, channel_serial_order
```

### 追加

`one_successor` 保证同一频道内每个父节点最多一个后继，根节点也受约束：

- 两个请求同时追加到同一父节点，只有一个 `InsertOne` 成功；另一个得到 `ErrStaleLastComment`，HTTP 为 `409`。
- 在非空频道使用空父 ID 会与既有根节点冲突，同样得到 `409`。
- 软删除节点仍占据父链接，因此删除不会释放追加位置。
- 每次插入都是单文档原子操作，不需要频道头文档、多文档事务或副本集。
- 唯一键冲突先查询是否已有后继；若没有，则视为随机 UUID `_id` 冲突，换 UUID 有界重试。

### 删除

删除使用单文档条件更新：

```text
filter: _id、channel_id、deletion_audit 不存在
update: $set deletion_audit
```

并发重复删除只有一个请求写入审计，其余请求按幂等成功返回。读取父节点和链尾不过滤删除节点，因此删除后仍可继续追加。

## 5. 私有审计模型

MongoDB `comments` 文档包含公开评论字段和两个私有审计子文档：

```json
{
  "_id": "comment-uuid",
  "channel_id": "post-1",
  "content": "original content remains stored",
  "serial_number": 1,
  "last_comment_id": "parent-uuid",
  "creation_audit": {
    "at": 1782316800,
    "operator_id": "provider:user-subject",
    "real_ip": "192.0.2.10",
    "remote_addr": "192.0.2.10:51234",
    "user_agent": "client-agent"
  },
  "deletion_audit": {
    "at": 1782316900,
    "operator_id": "admin-subject",
    "real_ip": "192.0.2.20",
    "remote_addr": "192.0.2.20:51235",
    "user_agent": "admin-agent"
  }
}
```

- `creation_audit.at` 与 `CreationTime` 使用同一时间。
- `operator_id` 优先使用 Session SubjectId，缺失时回退到当前评论用户标识。
- `real_ip` 依次来自 `Cf-Connecting-Ip`、`X-Forwarded-For`、`X-Real-IP` 和 `RemoteAddr`，属于尽力而为的请求证据。边缘代理应覆盖客户端伪造的同名头，以提高取证可靠性。
- `remote_addr` 额外保存应用看到的 socket 对端地址和端口，即使转发头配置错误也保留该证据。样例 Nginx 直接承接公网流量，因此用 `$remote_addr` 覆盖 XFF，并清除客户端提供的 CF/X-Real-IP；接入 CDN 时应在受信边界清洗和解析实际代理链。
- `user_agent` 来自 HTTP `User-Agent`。
- 删除审计只在第一次软删除时写入。
- 内存 Provider 也将审计保存在独立私有映射中；公开 `Comment` 始终保持不可变且不包含审计字段。

## 6. 持久化与配置

主服务配置：

| 环境变量 / 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `MONGODB_URI` / `--mongodb-uri` | 空 | 非空时使用 MongoDB；空时使用进程内存 |
| `MONGODB_DATABASE` / `--mongodb-database` | `personal-site` | 评论数据库名 |

MongoDB Provider 启动时 Ping 数据库并创建所需索引；失败会阻止服务启动。关闭时只断开客户端，不删除数据。

根 Compose 样例包含 `mongodb` 服务：

- 使用 `mongodb-data` 命名卷挂载 `/data/db`；
- 不发布宿主机端口，只在 Compose 内网访问；
- 主服务等待 MongoDB 健康检查通过后启动；
- 默认 URI 为 `mongodb://mongodb:27017`，数据库为 `personal-site`。

重建或重启应用容器不会删除命名卷。需要销毁评论数据时，必须显式删除该卷。

## 7. 错误与测试边界

领域错误通过 `errors.Is` 分类：

- `ErrUnsupportedMIMEType`；
- `ErrStaleLastComment`；
- `ErrCommentNotFound`；
- `ErrCommentChannelMismatch`。

HTTP 错误统一为：

```json
{"err":"message"}
```

测试分为：

- 内存模型测试：链、序号、并发追加、删首/中/尾、重复删除、删除后追加和审计保留；
- Handler 测试：角色鉴权、状态码、IP/UA/Subject 采集、审计不泄漏和顶层链尾；
- MongoDB 集成测试：真实单节点数据库、唯一索引并发竞争、重连持久化和原始审计文档；
- 端到端测试：匿名/user/admin JWT、真实 DELETE 和删除后继续追加。

MongoDB 集成测试通过 `MONGODB_TEST_URI` 指定测试数据库实例；未设置时跳过。
