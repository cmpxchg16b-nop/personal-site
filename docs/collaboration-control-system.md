# 会控与协作系统：设计与实现

日期：2027-01-02。状态：**第一阶段已实现并通过 k3.1-pro 验收**。本文长期演进，记录协作系统的控制面、传输边界、协议、进程模型和验证方式；各阶段完成状态以本文和实际代码为准。

## 1. 目标与阶段边界

协作系统最终承载音视频会议、会中聊天、邀请和参会人管理，并接入 mediasoup SFU。第一阶段只实现无 UI 的文本会议控制面：

- 创建房间，由会控生成 `room_id`；创建者不自动入会。
- 房间所有者结束并删除房间。
- endpoint 加入房间；同一 endpoint 同时加入零个或一个房间。
- endpoint 定期心跳；超时由会控自动移除，不提供显式离会操作。
- 按 `room_id` 查询在线参会人对象列表。
- 成员变化和周期定时都广播同一种参会人列表。
- 房间成员广播 `text/plain` 聊天。

第一阶段不包括：UI、指定 room_id、显式 leave、房间自动过期、持久化、邀请/角色系统、音频/视频、mediasoup transport、聊天历史、离线消息或多种 MIME。空房间只会被所有者显式结束或服务进程重启删除。

## 2. 总体架构

```mermaid
graph LR
    UA1["Endpoint A / headless UA"] <-->|"c2CEv.opaque"| SS["主 Go serve：SS Switch + Provider"]
    UA2["Endpoint B / 将来的浏览器"] <-->|"c2CEv.opaque"| SS
    SS <-->|"c2CEv.opaque"| CTRL["Node 子进程：NestJS 会控 actor"]
    SFU["同一 Node 进程中的未来 mediasoup SFU 模块"] -.-> CTRL
```

主进程只理解 SS 的地址和 `opaque` 字符串，不解析协作业务。第一阶段没有任何房间 RTP；将来 SFU 媒体也不经过主 Go 进程。

`components/collaboration` 是独立 Node.js package。NestJS 用于模块、依赖注入和生命周期，不启动 HTTP 服务。会控与将来的 SFU 位于同一 Node 进程，但会控 actor 独占房间状态，SFU 只能通过明确的消息/快照接口与其协作。

## 3. 信令身份与定址

### 3.1 永久常量

| 名称 | 值 | 含义 |
| --- | --- | --- |
| `channelId` | `4df9c076-bff9-436a-ace6-fecf701caaed` | 隐藏 collaboration identity channel |
| 会控 `subscriberId` | `e7bcfed3-0163-4746-8523-d688109c61ef` | 会控固定 L3 地址 |
| 会控 token `sub` / `userId` | `e7bcfed3-0163-4746-8523-d688109c61ef` | 会控 L2 用户身份；与 subscriberId 是不同类型，只是按 identity channel 规则得到相同字符串 |

这些 UUID 于 2027-01-02 一次性生成，之后不得更改。channel 名为 `collaboration`，`visible=false`，不出现在公开频道或成员列表中。

### 3.2 EPAddr

会控的完整 outer EPAddr 是：

```json
{
  "userId": "e7bcfed3-0163-4746-8523-d688109c61ef",
  "userSessionId": "主进程本次启动生成的 UUID",
  "linkId": "SS 为本次 WebSocket 连接生成的 UUID"
}
```

只有 `userId` 固定。`userSessionId` 和 `linkId` 都由会控从首帧 endpoint hello 学习，不能写死。业务端点只用 `(channelId, 会控 subscriberId)` 寻址，不直接依赖会控 EPAddr。

用户 endpoint 的 subscriberId 沿用 identity channel 规则：有 email 时为规范化 email，否则为 JWT `sub`。主进程盖章 registration、`fromSubscriber` 和 `fromUserId`，客户端伪造值无效。L3 到 L2 仍通过 ARP，注册地址不代替 ARP。

### 3.3 endpointId

同一用户的多个 session/标签页会共享 subscriberId，identity relay 也可能 fan-out 到多个 link。因此 opaque 内必带 `endpointId`：

- 由 endpoint 生成的 UUID，在同一 endpoint incarnation 的重连中保持不变。
- 第一阶段的 participant 就是 endpoint，不是自然人；同一人的两个 endpoint 可以成为两个参会人。
- 会控在首次 join 时把 endpointId 绑定到认证 `fromUserId`；其他用户冒用同一 endpointId 得到 `ENDPOINT_ID_CONFLICT`。
- 定向 response/event 同时带 SS `toSubscriber` 和 opaque `endpointId`，不属于该 endpoint 的 fan-out 副本由接收端丢弃。

## 4. opaque 协议 collaboration/v1

`c2CEv.opaque` 是下列信封的 JSON 字符串。`v` 当前固定为 1；每个信封必须包含 `endpointId`，且 `request`、`response`、`event` 恰好一个存在。未知字段在协议边界被拒绝，避免拼写错误静默改变语义。

### 4.1 请求

```json
{
  "v": 1,
  "endpointId": "endpoint-uuid",
  "request": { "id": "request-uuid", "op": "room.create" }
}
```

| op | 附加字段 | 权限与成功 result |
| --- | --- | --- |
| `room.create` | 无 | 任意已认证 endpoint；返回 `roomId`、`createdAt`。创建者不自动入会，可创建多个房间 |
| `room.end` | `roomId` | 仅创建者的认证 `fromUserId`；返回 `roomId`，随后向全部成员发 `room.ended` |
| `room.join` | `roomId`、可选 `displayName` | 房间存在且 endpoint 未加入其他房间；返回 `participant`、`heartbeatIntervalMs`、`heartbeatTimeoutMs` |
| `room.participants.list` | `roomId` | 任意已认证 endpoint；返回 `revision`、`participants` |
| `participant.heartbeat` | `roomId` | 该 endpoint 必须是此房间成员；刷新心跳，返回 `serverTime` |
| `chat.send` | `roomId`、`mimeType`、`text` | 该 endpoint 必须是此房间成员；MIME 仅 `text/plain`；返回 `messageId`、`sentAt` |

`request.id` 用于关联响应，第一阶段不提供跨重放的业务去重。endpoint 不应自动重放 create/end/chat；同房间 join 和 heartbeat 可安全重复。

`displayName` 最长 128 个 Unicode code point，只是展示资料，不是认证事实；缺省为 endpointId。`text` 不做 trim，UTF-8 长度为 1～65536 字节。

### 4.2 响应

成功：

```json
{
  "v": 1,
  "endpointId": "endpoint-uuid",
  "response": {
    "id": "request-uuid",
    "op": "room.create",
    "ok": true,
    "result": { "roomId": "room-uuid", "createdAt": "2027-01-02T11:00:00.000Z" }
  }
}
```

失败时 `ok=false`，以 `error: {code,message}` 替代 `result`。稳定错误码包括 `INVALID_REQUEST`、`ROOM_NOT_FOUND`、`FORBIDDEN`、`ALREADY_IN_ROOM`、`NOT_IN_ROOM`、`ENDPOINT_ID_CONFLICT`、`UNSUPPORTED_MIME_TYPE`、`PAYLOAD_TOO_LARGE`、`INTERNAL`。

### 4.3 参会人对象与列表

```json
{
  "participantId": "endpoint-uuid",
  "userId": "认证 JWT sub",
  "displayName": "Alice",
  "joinedAt": "2027-01-02T11:00:00.000Z",
  "lastHeartbeatAt": "2027-01-02T11:00:05.000Z"
}
```

对象列表按 `joinedAt`、`participantId` 稳定排序。`revision` 从 0 开始，成员加入、资料变化或超时被移除时递增；单纯心跳和周期重发不递增。`lastHeartbeatAt` 可以因此在相同 revision 下更新。后续可在对象中增加 role、media capabilities、mediasoup transport 状态，而不把协议退化为字符串数组。

列表事件：

```json
{
  "v": 1,
  "endpointId": "接收者 endpointId",
  "event": {
    "type": "room.participants",
    "roomId": "room-uuid",
    "revision": 3,
    "reason": "join | timeout | periodic",
    "participants": [{ "participantId": "…", "userId": "…", "displayName": "…", "joinedAt": "…", "lastHeartbeatAt": "…" }]
  }
}
```

新成员 join 后，会控向包括新成员在内的所有当前成员立即广播同一快照，使旧成员无需等待周期同步。超时移除也立即广播。周期广播是最终一致性校正。join response 排在首次列表事件之前。

### 4.4 聊天与结束事件

聊天 `chat.message` 带 `messageId`、`roomId`、`sender:{participantId,userId,displayName}`、`mimeType`、`text`、`sentAt`。会控为每个接收者生成独立 opaque 信封，发送者也在接收列表中；`chat.send` response 先于广播。

结束 `room.ended` 带 `roomId` 和 `reason:"deleted"`，发给结束时的所有成员。此后请求得到 `ROOM_NOT_FOUND`。

## 5. actor、时序与资源 ownership

会控只有一个 `CollaborationActor` 能修改 rooms、memberships、revisions 和 endpoint→room 索引。WebSocket 回调与 timer 只向 actor 队列投递消息；actor 逐个取出并同步完成一次状态转移，不持有全局锁，也不在状态转移中等待网络 I/O。

输出是 `(toSubscriber, endpointId, envelope)` 指令，由信令 adapter 写 WebSocket。一次操作产生的 response/event 按固定顺序进入同一输出流。所有广播基于 actor 内的只读快照，不共享可变成员对象。

多个用户同时 join 的顺序由 actor 接收队列决定；每个 join 完整提交后才处理下一个，不存在检查房间后再并发写入的窗口。同房间重复 join 只刷新资料和 heartbeat，不制造第二个 participant；试图加入另一个房间返回 `ALREADY_IN_ROOM`，不自动迁移。

默认时间参数：

| 参数 | 默认值 | 语义 |
| --- | --- | --- |
| `heartbeatTimeout` | 15s | `now - lastHeartbeatAt >= timeout` 时移除 |
| `sweepInterval` | 1s | 检查超时的频率；每次业务操作前也先清理已超时成员 |
| `participantSyncInterval` | 10s | 每个非空房间周期广播列表 |
| `keepAliveInterval` | 5s | 会控自身在 SS identity channel 的注册保活 |
| `reconnectInterval` | 2s | 会控信令断线重连间隔 |

join response 返回建议 heartbeat interval，默认 `min(5s, floor(timeout/3))`，最小 1ms，保证任意合法整数 timeout 都能被 endpoint 的整数定时器接受。endpoint 应使用返回值而不是假定服务器默认值。超时判定以会控单调时钟域为准，对外时间戳只用于展示。

endpoint 最多允许两个独立心跳请求同时在途：一个请求或响应丢失时，下一次心跳仍会按 interval 发出，不会被通用 request timeout 抑制到离会 deadline；连续失败仍受在途上限约束，避免 pending timer 无界增长。

Node 进程和房间状态不因一次 WS 断开而销毁；无法收到心跳的成员仍按原截止时间超时。重连后会控重新注册固定服务身份，endpoint 用相同 endpointId 重发 join/heartbeat 恢复。

## 6. Go 主进程与配置

根配置新增可选 `<collaboration/>`。元素存在即启用子进程：

```xml
<collaboration
  url="ws://127.0.0.1:18972/api/ss/ws"
  heartbeatTimeout="15s"
  sweepInterval="1s"
  participantSyncInterval="10s"
  keepAliveInterval="5s"
  reconnectInterval="2s"
/>
```

主进程使用已有 JWT issuer 为固定服务 `sub` 签一个本次启动的内部 session token，通过环境变量传给 Node；XML 不保存协作 JWT。token 的 `jti` 是上述 `userSessionId`。Node 只从注册结果验证自己确实得到固定服务 subscriberId。

`serve` 新增 `--collaboration-node`（默认 `node`）和 `--collaboration-entry`（默认 `components/collaboration/dist/main.js`）。启用时启动前检查 executable/entry；子进程 stdout/stderr 接入主进程日志，异常退出按固定间隔重启。主进程停止时先发 SIGTERM，超过 grace period 再 kill，并等待子进程回收。

运行环境变量为 `COLLABORATION_SS_URL`、`COLLABORATION_JWT` 和各项毫秒数值。秘密不进 argv，不写日志。

## 7. Node package 与工具链

- Node.js 24（Nest 12 要求 >=20.11），NestJS common/core/CLI 12.x；TypeScript 使用与当前 Nest 工具链兼容的 5.9.x。
- `ws` 提供 WebSocket client，`zod` 严格解析不可信 wire 数据，Vitest 做单元/集成/E2E，ESLint/Prettier/tsc/Nest build 提供完整检查。
- `npm run dev`：watch 启动；`npm run build`：生成 `dist/main.js`。
- `npm test`：单元与传输集成；`npm run test:e2e`：真实 Go 主进程 + 真实 Node 子进程 + 多个 headless endpoint。
- `npm run check`：format、lint、typecheck、unit/integration、build。

生产 Docker 构建增加 collaboration deps/build stage。运行时不再能使用不含 Node 的 scratch，改为最小 Node runtime，并继续携带静态 Go binary、CA roots 和非 root 用户。

## 8. 验证策略

渐进顺序：

1. 协议解析与 actor：create/end、权限、串行/重复 join、单房间约束、列表 revision。
2. 虚拟时钟：心跳刷新、超时删除、周期快照、查询前同步清理。
3. 聊天：成员校验、MIME/大小、发送者及所有成员收到同一消息。
4. 信令 adapter：hello、注册、ARP、opaque、来源验证、重连。
5. Go：identity channel 盖章、XML、内部 token、子进程监督与关闭。
6. Headless E2E：实际启动主 Go 进程和 Node 会控，用三个以上真实 WS endpoint 完成建会、并发加入、查询、周期列表、聊天、心跳超时、越权结束和正式结束。

E2E 不启动浏览器或 UI，不 mock SS/会控业务；测试通过公开 wire protocol 断言用户体验。

### 8.1 第一阶段实际验证

- `npm run check`：Prettier、ESLint、strict tsc、32 个单元/聚焦测试和 Nest build 全部通过。
- `npm run test:e2e`：两个真实多进程场景通过，分别覆盖完整房间/聊天/超时流程，以及第一次 heartbeat 请求丢失后的在线保持。
- 心跳回归先确认旧实现失败，再确认最多两个在途心跳的修复通过；k3.1-pro 第一轮要求修复，第二轮明确验收通过。
- 全仓 `go test ./...` 和聚焦 Go race 检查通过，现有 WebRTC/SIP 链路未出现回归。
- 生产 Docker build 通过；容器内实际启动 Go 主进程和 Nest 子进程，固定服务身份注册成功，健康探针通过。

当前非阻塞风险：headless client 的 event backlog 尚无容量上限；真实 Node 崩溃和 SS 断线各有单元测试，但尚未做端到端故障注入。后续阶段应为积压设置上限/合并策略，并补充进程崩溃、SS 断线后的状态与重注册验证。

## 9. 后续演进约束

- 邀请、角色和参会人管理是 actor 上的新命令与房间策略，不绕开 actor 直接改 map。
- 音视频需要新增每 endpoint 的 mediasoup transport/producer/consumer 生命周期；参会人对象可扩展，但 SS opaque 仍只承载控制面。
- 持久化、多实例会控和跨进程房间所有权需要单独设计，不能把当前单 actor 内存模型误当成已具备分布式能力。
- 聊天历史和显式 leave 是后续协议新增项；第一阶段保持 heartbeat-timeout-only 的离会语义。
