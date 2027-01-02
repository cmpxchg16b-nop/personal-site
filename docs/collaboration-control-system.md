# 会控与协作系统：设计与实现

日期：2027-01-02。状态：**第一、第二阶段均已实现并通过 k3.1-pro 验收**。本文长期演进，记录协作系统的控制面、传输边界、协议、进程模型和验证方式；各阶段完成状态以本文和实际代码为准。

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

`c2CEv.opaque` 是下列信封的 JSON 字符串。`v` 当前固定为 1；每个信封必须包含 `endpointId`，且 `request`、`response`、`event`、`notification` 恰好一个存在。未知字段在协议边界被拒绝，避免拼写错误静默改变语义。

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
| `chat.send` | `roomId`、`mimeType`、`text` | 该 endpoint 必须是此房间成员；MIME 仅 `text/plain`；返回 `{message}`，实体见 §10.2 |
| `room.chat.history.list` | `roomId`、可选 `cursor`、`limit` | 该 endpoint 必须是此房间成员；按 serialNo 倒序返回 `{messages,nextCursor?}`，见 §10.3 |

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

失败时 `ok=false`，以 `error: {code,message}` 替代 `result`。稳定错误码包括 `INVALID_REQUEST`、`ROOM_NOT_FOUND`、`FORBIDDEN`、`ALREADY_IN_ROOM`、`NOT_IN_ROOM`、`ENDPOINT_ID_CONFLICT`、`UNSUPPORTED_MIME_TYPE`、`PAYLOAD_TOO_LARGE`、`INVALID_CURSOR`、`ROOM_LIMIT_REACHED`、`ROOM_CHAT_LIMIT_REACHED`、`INTERNAL`。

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

对象列表按 `joinedAt`、`participantId` 稳定排序。`revision` 从 0 开始，成员加入、资料变化、主动离会或超时被移除时递增；单纯心跳和周期重发不递增。`lastHeartbeatAt` 可以因此在相同 revision 下更新。后续可在对象中增加 role、media capabilities、mediasoup transport 状态，而不把协议退化为字符串数组。

列表事件：

```json
{
  "v": 1,
  "endpointId": "接收者 endpointId",
  "event": {
    "type": "room.participants",
    "roomId": "room-uuid",
    "revision": 3,
    "reason": "join | leave | timeout | periodic",
    "participants": [{ "participantId": "…", "userId": "…", "displayName": "…", "joinedAt": "…", "lastHeartbeatAt": "…" }]
  }
}
```

新成员 join 后，会控向包括新成员在内的所有当前成员立即广播同一快照，使旧成员无需等待周期同步。主动离会或超时移除也立即广播；主动离会可携带 `leavingParticippant`，其值是移除前的 participant 对象。周期广播是最终一致性校正。join response 排在首次列表事件之前。

### 4.4 聊天与结束事件

聊天 `chat.message` 为 `{type,message}`，其中 `message` 是 §10.2 的完整实体；`chat.send` 成功 result 也为 `{message}`。会控为每个接收者生成独立 opaque 信封，发送者也在接收列表中；response 先于广播。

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
  maxRooms="1024"
  maxChatMessagesPerRoom="1000"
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
- 第一阶段只保留 heartbeat-timeout-only 的离会语义；主动离会、聊天历史与容量配置的当前协议以 §10 为准。

## 10. 第二阶段：主动离会、聊天历史与房间容量

### 10.1 主动离会通知

新增顶层 `notification` 信封，与 `request/response/event` 互斥：

```json
{
  "v": 1,
  "endpointId": "endpoint-uuid",
  "notification": { "id": "notification-uuid", "type": "room.leave", "roomId": "room-uuid" }
}
```

离会只是通知，没有 response，也不存在业务上的成功/失败。若 endpoint 在房间中，actor 在一个同步状态转移内移除它、递增 revision，并向剩余成员广播 `reason:"leave"` 的列表；该事件可选携带 `leavingParticippant`，值是移除前的完整 participant 对象。字段名按需求固定为 `leavingParticippant`，其它 reason 不携带它。若 endpoint 不在房间或房间不存在，通知静默视为已处理，不产生输出；重复通知自然幂等。最后一人离开时房间为空，没有广播接收者。

离会与 join/heartbeat/chat/end 一样进入会控串行路径，每次完整处理一个通知，并与请求共用“先 sweep、再处理”的前导：超时成员先以 `reason:"timeout"` 提交，随后才产生 `leave`，避免过期成员收到或出现在离会快照。headless client 的 `leaveRoom(roomId)` 只等待本地 WebSocket 写入完成，不等待结果；close 对当前房间做 best-effort leave，然后关闭。周期 `room.participants` 仍是必需要的兜底，因为标签页或主机可以直接消失。

### 10.2 正式聊天实体

实时事件与历史查询共用 `CollaborationChatMessage`：

```json
{
  "id": "message-uuid",
  "serialNo": 42,
  "roomId": "room-uuid",
  "senderId": "endpoint-uuid",
  "createdAt": "2027-01-02T12:00:00.000Z",
  "updatedAt": "2027-01-02T12:00:00.000Z",
  "content": { "mimeType": "text/plain", "text": "hello" }
}
```

`serialNo` 是 store 入库时确定的每房间序号，从 1 开始，每条相对上一条加 1，是分页和串行化顺序，不依赖 wall clock 或随机 UUID。`updatedAt` 初始等于 `createdAt`，为将来的编辑保留；排序始终使用 serialNo。实时 `chat.message` 改为 `{type,message}`，`chat.send` 成功 result 同样返回 `{message}`。

每个房间创建一个 `RoomChatStore` actor。store 独占消息数组、serialNo、ID 生成和 cursor，自己的同步队列逐条 append/query；它不调用房间 actor，不共享可变成员状态。房间 actor 仍只负责 membership、接收者快照和事件投递。房间销毁时关闭并清空该 store；主动离会只移除成员，不删除历史，重新加入后可读取。

### 10.3 cursor 历史分页

新增 `room.chat.history.list {roomId,cursor?,limit?}`，客户端对应 `listChatHistory(roomId,{cursor?,limit?})`。仅当前房间成员可查询，非成员得到 `NOT_IN_ROOM`。limit 默认 50，范围 1～100。

- 首页返回最新 limit 条，按 serialNo 从大到小；下一页取严格小于 cursor serialNo 的下一批更旧消息。
- result 为 `{messages:[...],nextCursor?}`；只有仍存在更旧消息时才返回 nextCursor。
- cursor 是 base64url JSON `{roomId,before}`。before 是本页最旧一条的 serialNo；格式错误或跨房间 cursor 返回 `INVALID_CURSOR`。
- append-only 且 serialNo 单调，因此翻页期间新到消息不会造成旧页 offset 漂移；未来编辑 updatedAt 也不改变顺序。

### 10.4 maxRooms

XML 新增 `maxRooms`，环境变量为 `COLLABORATION_MAX_ROOMS`，默认 1024。必须是大于 0 的安全整数，XML/Go、Node config 和 actor 三层都拒绝 0 或非法值。达到当前房间数后 `room.create` 返回 `ROOM_LIMIT_REACHED`；结束房间释放容量，成员离开不删除房间。

每房间另有 `maxChatMessagesPerRoom`，环境变量为 `COLLABORATION_MAX_CHAT_MESSAGES_PER_ROOM`，默认 1000。它同样必须是大于 0 的安全整数，由 XML/Go、Node config 和 RoomChatStore 校验。达到该房间的消息总量上限后，`chat.send` 返回 `ROOM_CHAT_LIMIT_REACHED`；这不是滚动窗口，不删除旧消息，历史查询仍可使用，也不会因为成员离会而释放消息数量。

### 10.5 第二阶段验证计划

- actor/store：离会幂等与串行、leavingParticippant、每房间 serialNo、多用户消息顺序、历史重入、首页/中间页/末页、跨房间/损坏 cursor、非成员权限、store 随房间销毁、maxRooms/maxChatMessagesPerRoom 及容量释放。
- client/adapter：notification 无 pending request、leave 后心跳停止、history API 和事件实体。
- 真实 E2E：并发发送后逐页读取、离会 reason/leavingParticippant、重入历史、非成员拒绝、maxRooms 生效；原两个场景保持通过。

### 10.6 第二阶段实际验证

- `npm run check`：Prettier、ESLint、strict tsc、7 个测试文件 57 个测试及 Nest build 全部通过。
- store 专项覆盖独立 serialNo、快照隔离、125 条消息多页读取、非法/跨房间 cursor、消息上限与关闭清空；actor 专项覆盖离会幂等、历史重入、稳定分页、容量和销毁。
- `npm run test:e2e`：4 个真实场景通过：基础会议、并发聊天三页历史与离会重入、maxRooms 容量释放、首次 heartbeat 丢失后的在线保持；聊天上限也按预期拒绝。
- `go test ./...` 通过，maxRooms/maxChatMessagesPerRoom 的 XML、Go 和子进程环境链路通过。
- k3.1-pro 第一阶段复审发现 notification 漏掉前导 sweep；修复后明确验证先 timeout 后 leave，超时成员不接收或出现在 leave 快照，第二轮验收通过。最终生产 Docker build 通过。
- 保留非阻塞风险：headless client event backlog 无上限，真实 Node 崩溃/SS 断线尚无端到端故障注入。

## 11. 核心流程时序图

以下图中，SS 始终只做身份盖章和 opaque 转发，不解释协作业务。实线箭头表示请求或同步状态转移，虚线箭头表示 response、广播或返回快照；具体错误仍以 §4 和 §10 的报文为准。

### 11.1 建会

```mermaid
sequenceDiagram
  autonumber
  actor U as 创建者端点
  participant SS as 信令交换机
  participant C as 会控 Actor
  participant S as 新房间 ChatStore
  U->>SS: opaque request(room.create)
  SS->>C: relay + 已认证 fromUserId/fromSubscriber
  C->>C: sweep + maxRooms 校验
  alt 已达到 maxRooms
    C-->>SS: response(ROOM_LIMIT_REACHED)
    SS-->>U: 创建失败
  else 创建成功
    C->>S: 创建空消息 store
    Note over C,S: 分配 roomId，历史为空，创建者不自动入会
    C-->>SS: response{roomId,createdAt}
    SS-->>U: roomId
  end
```

### 11.2 凭会议号入会（首次或中途）

首次入会和重新入会共用同一接口。重新入会保留原聊天历史；同房间重复 join 只刷新资料与心跳，加入另一个房间则返回 `ALREADY_IN_ROOM`。

```mermaid
sequenceDiagram
  autonumber
  actor U as 入会端点
  participant SS as 信令交换机
  participant C as 会控 Actor
  participant S as 房间 ChatStore
  U->>SS: request(room.join){roomId,displayName?}
  SS->>C: relay + 认证身份 + endpointId
  C->>C: sweep + 房间/单房间约束检查
  alt 房间不存在或已加入另一个房间
    C-->>SS: ROOM_NOT_FOUND 或 ALREADY_IN_ROOM
    SS-->>U: 入会被拒绝
  else 接受首次或重复入会
    C->>C: 新增或刷新 participant，必要时 revision+1
    C-->>SS: join response{participant,heartbeatIntervalMs,heartbeatTimeoutMs}
    SS-->>U: 返回 participant 与心跳参数
    C-->>SS: room.participants(reason=join)
    SS-->>U: 向全体成员广播最新对象列表
    opt 中途入会需要上下文
      U->>SS: request(room.chat.history.list)
      SS->>C: relay
      C->>S: 查询保留的最新历史
      S-->>C: messages + nextCursor?
      C-->>SS: history response
      SS-->>U: 返回历史实体及分页 cursor
    end
  end
```

### 11.3 离会（主动或心跳超时）

```mermaid
sequenceDiagram
  autonumber
  actor U as 离会端点
  actor M as 其他参会人
  participant SS as 信令交换机
  participant C as 会控 Actor
  alt 主动离会 notification(room.leave)
    U->>SS: notification{id,type:room.leave,roomId}
    SS->>C: relay + 认证身份 + endpointId
    C->>C: 先 sweep 已超时成员
    opt 存在超时移除
      C-->>SS: room.participants(reason=timeout)
      SS-->>M: 广播超时后的成员列表
    end
    C->>C: 移除离会端点，revision+1
    C-->>SS: room.participants(reason=leave,leavingParticippant?)
    SS-->>M: 广播不含离会端点的列表
    Note over U: 无 response；重复、未加入或房间不存在均静默
  else 心跳超时被动离会
    C->>C: 周期或业务前导 sweep，移除超时端点
    C-->>SS: room.participants(reason=timeout)
    SS-->>M: 广播最新成员列表
    Note over M: 无 leavingParticippant；无人剩余时无接收者
  end
  Note over U,M: 主动通知只是及时优化，周期列表与超时清理始终兜底
```

### 11.4 在会议室发送聊天消息

```mermaid
sequenceDiagram
  autonumber
  actor U as 发送者
  actor M as 其他参会人
  participant SS as 信令交换机
  participant C as 会控 Actor
  participant S as 房间 ChatStore
  U->>SS: request(chat.send){roomId,mimeType,text}
  SS->>C: relay + 认证身份 + endpointId
  C->>C: sweep + 成员/MIME/大小校验
  C->>S: append{senderId,content}
  S->>S: 串行分配 serialNo、id、createdAt/updatedAt
  alt 已达到 maxChatMessagesPerRoom
    S-->>C: ROOM_CHAT_LIMIT_REACHED
    C-->>SS: failure response
    SS-->>U: 拒绝新消息，不写 store，不发广播
  else 入库成功
    S-->>C: 返回完整 ChatMessage
    C-->>SS: chat.send response{message}
    SS-->>U: 先返回发送结果
    C-->>SS: chat.message{message}
    SS-->>U: 向发送者投递同一实体
    SS-->>M: 向其他当前成员投递同一实体
  end
```

### 11.5 查询会议室历史聊天消息

```mermaid
sequenceDiagram
  autonumber
  actor U as 查询端点
  participant SS as 信令交换机
  participant C as 会控 Actor
  participant S as 房间 ChatStore
  U->>SS: request(room.chat.history.list){roomId,cursor?,limit?}
  SS->>C: relay + 认证身份 + endpointId
  C->>C: sweep + 当前成员校验
  alt 非成员或房间不存在
    C-->>SS: NOT_IN_ROOM 或 ROOM_NOT_FOUND
    SS-->>U: 查询失败
  else 成员校验通过
    C->>S: query{cursor,limit}
    S->>S: 校验 cursor，取 serialNo 倒序的下一页
    alt cursor 非法或跨房间
      S-->>C: INVALID_CURSOR
      C-->>SS: failure response
      SS-->>U: 查询失败
    else 返回一页
      S-->>C: messages + nextCursor?
      C-->>SS: response{messages,nextCursor?}
      SS-->>U: 返回本页及可选下一页 cursor
    end
  end
  opt nextCursor 存在，继续读取更旧消息
    U->>SS: 携带 nextCursor 再次查询
    SS->>C: relay
    C->>S: query{cursor,limit}
    S-->>C: 更旧一页 + nextCursor?
    C-->>SS: response
    SS-->>U: 返回下一页
  end
```

### 11.6 邀请用户入会（占位）

邀请的权限模型、命令、通知格式和生命周期尚未实现。下图只保留扩展点，不定义新的线上协议；被邀请人最终仍复用 §11.2 的正常入会路径。

```mermaid
sequenceDiagram
  actor I as 邀请人
  actor V as 被邀请人
  participant SS as 信令交换机
  participant C as 会控 Actor
  rect rgb(245,245,245)
    Note over I,C: 占位：邀请命令、权限、状态机与通知格式均未实现
    I-->>SS: [占位] 发起邀请
    SS-->>C: [占位] relay
    V-->>SS: [占位] 接受后按 room.join 入会
    SS-->>C: [占位] 进入正常入会串行流程
  end
  Note over I,C: 当前没有 invite op，本图不表示功能已经存在
```
