> 当前实现的三层定址、ARP、Port 和 Switch/Handler 职责以
> [信令定址系统拨乱反正专题设计](signalling-addressing-design.md) 为准。

## User

你给我讲一下这个项目的 WebRTC 子系统的 "subscriber" 和 "channel" 这两个概念

## Assistant


一句话概括：

> **Channel 是信令系统里的“成员空间”；Subscriber 是某个客户端在这个空间里的注册身份。**  
> 它们首先属于这个项目的 **Signalling Server（SS，信令服务器）**，不是 WebRTC 本身的标准概念。

地址结构是：

- **ChannelId**：信令系统内层地址的 prefix
- **SubscriberId**：该 prefix 下的成员标识
- 完整地址不是单独的 `subscriberId`，而是 **`(channelId, subscriberId)`**

## 1. Subscriber 是什么？

`Subscriber` 表示一个客户端在某个 channel 中的注册项。客户端通过下面这个信令事件加入 channel：

```ts
register: {
  subscriberId: "",
  channelId: WELLKNOWN_CH_ID_MAIN,
  visible: true,
  username: "",
}
```

如果 `subscriberId` 为空，服务器会从 `1000–1999` 中分配一个；注册结果返回最终的 `(channelId, subscriberId)`。`visible` 缺省为 `true`；同一 subscriber 的后续注册可以切换它。Web 端会把“在线/隐身”的选择保存在 localStorage，刷新后沿用。相关定义在 `web/site/src/api/ss/types.ts:44`，注册逻辑在 `pkg/models/ss/ss.go:536`。

服务器为每个 subscriber 保存的信息大致是：

```go
type subscriberState struct {
    id         SubscriberId
    username   string
    visible    bool
    addr       EPAddr
    arpAddr    EPAddr
    lastActive time.Time
}
```

见 `pkg/models/ss/ss.go:830`。

### 它不等于登录用户

这里有三层身份需要区分：

| 概念            | 含义                                        |
| --------------- | ------------------------------------------- |
| `UserId`        | 登录用户，全局身份                          |
| `UserSessionId` | 用户的一次登录会话                          |
| `SubscriberId`  | 该会话中的客户端在某个 channel 里的信令身份 |

Subscriber 注册会绑定到：

```text
(userId, userSessionId, channelId)
```

因此，**subscriber 更接近“一个客户端实例在信令系统里的化身”**，而不是用户账号。

例如：

- 页面重新加载：通常创建一个全新的 subscriber。
- 同一个页面只是 WebSocket 断线重连：沿用原 subscriber ID，保留原注册和现有 WebRTC peer sessions。
- Bot 也可以是一个 subscriber；它不必是真人用户。

### 它也不等于 RTCPeerConnection

Subscriber 是信令层身份；`RTCPeerConnection` 是两个 subscriber 之间建立的 WebRTC 连接。

同一个 subscriber 可以同时和多个其他 subscriber 通信，因此它可以对应多个 peer connection：

```text
subscriber A
├── 与 B 的 RTCPeerConnection
├── 与 C 的 RTCPeerConnection
└── 与 music bot 的 RTCPeerConnection
```

另外，subscriber 注册会过期。默认 30 秒没有活动就会失效，客户端通过 `channelKeepAlive` 等活动续期；当前协议没有显式的 `unregister/leave`，见 `docs/signalling-server.md:593`。

## 2. Channel 是什么？

Channel 是信令服务器维护的一个**成员集合和寻址命名空间**。服务器内部结构大致是：

```go
type channelState struct {
    name          string
    visible       bool
    subscribers   map[SubscriberId]*subscriberState
    idsByUsername map[string]SubscriberId
    nextAutoId    int
}
```

见 `pkg/models/ss/ss.go:850`。

它主要负责两件事：

### 成员发现

客户端可以查询：

- 有哪些 channel：`listChannels`
- channel 的资料：`channelProfileQuery`
- channel 里有哪些 subscriber：`listChannelMembers`
- 某个 subscriber 的资料：`userProfileQuery`

公共列举会排除 `visible=false` 的 channel 和 subscriber；但已知 `(channelId, subscriberId)` 后，直接资料查询和信令 relay 仍然可用。main channel 当前固定为可见。

前端发现同 channel 的其他成员后，会自动为每个成员建立 peer session，见 `web/site/src/api/ss/peersessions.tsx:776`。

### 限定信令寻址范围

两个客户端交换 SDP、ICE candidate 等信令时，消息地址包含：

```ts
{
  channelId,
  fromSubscriber,
  toSubscriber,
}
```

信令服务器会在**同一个 channel** 中解析发送方和接收方：

```text
(channelId, toSubscriber)
           ↓
ARP 解析得到接收方的 EPAddr
           ↓
Switch 查 CAM，得到对应的 WebSocket 连接
```

所以 subscriber ID 只需要在 channel 内唯一。`channelId` 在这里只是信令系统内层地址的 prefix：不同 prefix 下，即使 subscriber ID 相同，组成的完整地址也不同。

目前服务器是原型实现：除了固定的 `main` channel，还有 invisible 的 `sip` 与
`sip-bot` identity channel（三层地址由 `WebSocketPort` 按会话认证身份盖章，见
[用户级 SIP 隧道化设计](user-sip-tunnel-design.md)）。后者只承载 sip-bot ↔ user-sip
后端协议。状态只保存在内存里。

## 3. 它们在一次 WebRTC 建连中怎么配合？

假设 A 和 B 都进入 `main`：

```text
1. A 注册为 (main, 1000)
2. B 注册为 (main, 1001)

3. A 查询 main 的成员，发现 B
4. A 为 B 创建 RTCPeerConnection

5. A/B 通过 SS 交换 SDP offer/answer 和 ICE candidates
   消息使用 (main, fromSubscriber, toSubscriber) 寻址

6. WebRTC 建连成功
7. 聊天、文件和音视频走 A ↔ B 的 P2P 连接
```

关键点是：

> **Channel 用来发现成员和转发信令；Subscriber 用来标识信令端点；RTCPeerConnection 才承载真正的数据与媒体。**

这是一个 P2P mesh 模型，不是“加入 channel 后服务器把媒体广播给所有 subscriber”的 SFU/发布订阅模型。

## 4. 特别注意：这里的 channel 不是 RTCDataChannel

项目里 “channel” 有几种不同含义：

| 名称                             | 含义                                                    |
| -------------------------------- | ------------------------------------------------------- |
| `ChannelId` / signalling channel | 上面说的信令成员空间，例如 `main`                       |
| `RTCDataChannel`                 | 两个 peer 之间的 WebRTC 数据通道，例如 `dcmsg`、`dcbin` |
| Go `chan`                        | Go 的并发通信原语                                       |

尤其 `PeerSession` 里的：

```ts
channels: Map<string, RTCDataChannel>;
```

指的是 **RTCDataChannel 集合**，和 `ChannelId` 所表示的信令 channel 完全不是一回事。每对 subscriber 之间只有一个 `RTCPeerConnection`，上面可以再复用多个 RTCDataChannel 和媒体轨道，见 `web/site/src/api/ss/peersessions.tsx:354`。

## User

那 EPAddr 又是什么？

## Assistant


`EPAddr` 是 **`SignallingEvent` 信封上的二层端点地址**，Switch 用它查 CAM，把消息送到正确的一层 Port。

它和你刚问的 `SubscriberId` 是两层不同的地址：

> **`(channelId, subscriberId)` 是三层地址；`EPAddr` 是二层地址；WS 是一层连接。**

## EPAddr 长什么样？

定义在 `web/site/src/api/ss/types.ts:32`：

```ts
interface EPAddr {
  userId?: UserId;
  userSessionId?: UserSessionId;
  serviceId?: ServiceId;
}
```

它通常表示两类端点。

### 1. 一个用户会话

```ts
{
  userId: "user-123",
  userSessionId: "session-456",
}
```

也就是“某个用户的某次登录会话”，而不是单纯的“这个用户”。

### 2. 一个服务

例如信令服务器自己：

```ts
{
  serviceId: WELLKNOWN_SVC_ID_SS,
}
```

所以浏览器向 SS 注册时，消息大致是：

```ts
{
  from: {},                              // 由服务器根据 JWT 填写
  to: { serviceId: WELLKNOWN_SVC_ID_SS },
  c2SEv: {
    register: {
      subscriberId: "",
      channelId: WELLKNOWN_CH_ID_MAIN,
      visible: true,
      username: "",
    },
  },
}
```

服务器不会信任浏览器提交的 `from`，而是根据当前连接的登录 session 覆盖它，防止客户端冒充其他用户，见 `docs/signalling-server.md:636`。

## 它和 Subscriber 是怎么关联的？

客户端注册 subscriber 时，SS 会根据 `WebSocketPort` 用真实身份规范化后的外层 `from` 保存注册绑定：

```text
(channelId, subscriberId) → registration EPAddr（用于注册规则）
```

例如：

```text
(main, "1000") → { userId: "alice", userSessionId: "session-A" }
(main, "1001") → { userId: "bob",   userSessionId: "session-B" }
```

这个 registration EPAddr 不直接充当 relay 的 ARP 解析结果。subscriber 状态分别保存注册地址和 ARP 学到的地址：

```go
type subscriberState struct {
    id         SubscriberId
    username   string
    visible    bool
    addr       EPAddr
    arpAddr    EPAddr
    lastActive time.Time
}
```

见 `pkg/models/ss/ss.go:830`。

## 为什么一条消息里会有两套地址？

客户端之间发送 WebRTC 信令时，结构同时包含外层 `EPAddr` 和内层 subscriber 地址：

```ts
{
  // 外层：当前消息先交给谁处理
  from: { userId: "...", userSessionId: "..." },
  to: { serviceId: WELLKNOWN_SVC_ID_SS },

  // 内层：最终要和哪个 peer 通信
  c2CEv: {
    channelId: "main-channel-id",
    fromSubscriber: "1000",
    toSubscriber: "1001",
    sessionDesc: { /* SDP */ },
  },
}
```

处理过程是：

```text
发送方
  │
  │ 外层 to = SS
  ▼
Signalling Server
  │ 根据 c2CEv 中的 (channelId, toSubscriber)
  │ 查 ARP 缓存；未命中则广播查询，由接收方终端应答
  │
  │ 把外层 to 改写成接收方的 EPAddr
  ▼
Switch
  │ 根据 EPAddr 找到对应 WebSocket 连接
  ▼
接收方
```

对应实现是 `pkg/models/ss/ss.go:766`。

这样分层的好处是：

- **SS provider** 理解 channel 和 subscriber，负责解析业务地址。
- **Switch** 不需要理解 subscriber，只根据 `EPAddr` 查 CAM；ARP 请求则泛洪。
- WebRTC negotiator 只关心自己与对方的 `(channelId, subscriberId)`。

## EPAddr 也不是 IP 地址或 WebSocket 连接

它不保存 IP、端口或 socket，而是保存逻辑身份。Switch 另外维护：

```text
EPAddr → 当前学到的一个或多个 WebSocket 连接
```

因此：

- 同一用户会话打开两个 tab，可能对应多个连接。
- WebSocket 重连后，新连接可以重新关联到同一个 `EPAddr`。
- Subscriber 注册可以短暂地比某次 WebSocket 连接活得更久。

所以完整关系可以概括为：

```text
(channelId, subscriberId)
          │
          │ Provider ARP 解析
          ▼
        EPAddr
          │
          │ Switch 查 CAM
          ▼
   当前的一个或多个 WebSocket 连接
```

最简短地说：**Subscriber 回答“在这个 channel 里你是谁”，EPAddr 回答“这条信令消息应该路由给哪个用户会话或服务”。**

## User

描述 c2CEV 和 c2SEV ，另外对于 c2CEV，如果一个 client 不知道另一个 client 的 EPAddr 它怎么把信令消息（通过 WebSocket）送到对方（不管出于何种理由）？

## Assistant


这两个字段都是 `SignallingEvent` 信封里的 **payload 类型**，区别在于：**这条消息最终由 SS 自己处理，还是由 SS 转发给另一个 client。**

它们不是两种不同的网络连接，都运行在同一套 WebSocket 信令通道上。

## 1. `c2SEv`：Client → Signalling Server

`c2SEv` 表示客户端**直接请求信令服务器做一些事情**，例如：

```ts
interface ClientToSSEv {
  register?: ClientToSSRegEv;
  channelKeepAlive?: ClientToSSChannelKeepAlive;
  userProfileQuery?: ClientToSSUserProfileQuery;
  channelProfileQuery?: ClientToSSChannelProfileQuery;
  listChannelMembers?: ClientToSSListChannelMembers;
  listChannels?: ClientToSSListChannels;
  ping?: PingPongMsg;
}
```

见 `web/site/src/api/ss/types.ts:100`。

典型用途包括：

- `register`：把自己注册成某个 channel 的 subscriber。
- `channelKeepAlive`：续期 subscriber 注册。
- `listChannels`：发现 channel。
- `listChannelMembers`：发现 channel 中的其他 subscriber。
- `userProfileQuery`：查询某个 subscriber 的显示名等资料。
- `ping`：检测客户端到 SS 的信令连接是否存活。

例如，A 查询 main channel 的成员：

```text
A ── c2SEv.listChannelMembers ──> SS
A <── s2CEv.channelMbsListResult ── SS
```

SS 处理请求后，通常用 `s2CEv` 回复，携带：

- 查询结果；
- `registerResult`；
- `pong`；
- 或者 `err`。

所以可以把 `c2SEv` 理解为：**客户端对信令服务器本身的控制面请求。**

## 2. `c2CEv`：Client → Client，经 SS 中转

`c2CEv` 表示逻辑上的**客户端到客户端消息**：

```ts
interface ClientToClientEv {
  fromSubscriber: SubscriberId;
  toSubscriber: SubscriberId;
  channelId: ChannelId;

  sessionDesc?: RTCSessionDescriptionInit;
  rtcICECandidate?: RTCIceCandidateInit;
  iceRestartRequest?: boolean;
  call?: ClientToClientCallEv;
  ping?: PingPongMsg;
  pong?: PingPongMsg;
}
```

见 `web/site/src/api/ss/types.ts:272`。

主要承载：

- `sessionDesc`：WebRTC SDP offer/answer；
- `rtcICECandidate`：ICE candidate；
- `iceRestartRequest`：请求对端发起 ICE restart；
- `call`：通话的 SIP 子集信令；
- `ping/pong`：client 之间的带外探测。

它的路径不是：

```text
A ═══════ WebSocket ═══════> B
```

而是：

```text
A ── WebSocket ──> SS ── WebSocket ──> B
```

SS 对 SDP、ICE 等业务 payload 基本不做处理，主要负责**验证地址所指的 channel/subscriber 存在，并转发消息**。

---

## 不知道对方的 `EPAddr`，怎么发送 `c2CEv`？

答案是：

> **Client 本来就不需要知道对方的 `EPAddr`。它只需要知道对方的 `(channelId, subscriberId)`。**

这正是两套地址同时存在的原因。

假设 A 是 subscriber `1000`，B 是 subscriber `1001`，两者都在 main channel。A 可以通过 `listChannelMembers` 发现 B 的 subscriber ID。

A 发出的消息大致是：

```ts
{
  // 外层地址：这条消息先交给 SS
  from: {},
  to: {
    serviceId: WELLKNOWN_SVC_ID_SS,
  },

  msgId: "message-123",

  // 内层地址：最终接收者是 B
  c2CEv: {
    channelId: WELLKNOWN_CH_ID_MAIN,
    fromSubscriber: "1000",
    toSubscriber: "1001",

    sessionDesc: {
      type: "offer",
      sdp: "...",
    },
  },
}
```

这里有两个目的地，作用不同：

- 外层 `to.serviceId`：**先把消息交给 SS**；
- 内层 `c2CEv.toSubscriber`：**告诉 SS 最终要转给谁**。

### 完整转发过程

```text
A
│
│ 1. 外层 to = SS
│    内层 toSubscriber = B
▼
WebSocketPort（Handler 创建时注入 A 的真实身份）
│
│ 2. 根据 A 的登录 session，覆盖外层 from
│    from = A 的 EPAddr
▼
Switch（通过该连接独立的 Port 接收，再经 ChannelPort 交给 Provider）
│
▼
SimpleOnMemorySSProvider
│
│ 3. 根据 c2CEv.channelId 找到 channel
│ 4. 根据 c2CEv.toSubscriber 找到 B 的注册项
│ 5. 查 ARP 缓存；未命中则发 broadcast.arp，由 B 应答 EPAddr
│ 6. 学习映射，把外层 ev.To 改成 B 的 EPAddr
▼
Switch
│
│ 7. Switch 根据 B 的 EPAddr 查 CAM，找到 B 当前的 WebSocket 连接
│ 8. 将消息写入该连接
▼
B
```

核心代码就是 `pkg/models/ss/ss.go:766` 中的：

```go
to := ch.live(c2c.ToSubscriber, now, p.aging)
// ...
ev.To = to.arpAddr
```

因此，A 不需要、也不应该自己填写 B 的 `EPAddr`：

```text
A 知道：
(channelId, B 的 subscriberId)
              │
              │ Provider 查询 ARP 缓存或广播解析
              ▼
       B 的 EPAddr
              │
              │ Switch 查询 CAM
              ▼
       B 的 WebSocket 连接
```

## 需要注意：能寻址不等于保证送达

这套机制只负责解析和路由，不是离线消息队列：

- channel 不存在：SS 给 A 返回 `ChannelNotFound`。
- B 没注册或注册已过期：返回 `SubscriberNotFound`。
- B 的注册仍有效，但当前没有可用的 WebSocket 连接：消息可能被丢弃，不会保存到离线队列。
- 同一个 `EPAddr` 当前关联多个连接时，Switch 会把出站事件发到它学到的这些 Port。

所以，**client 不知道对方 `EPAddr` 完全不影响正常寻址；真正需要的是对方有效的 `(channelId, subscriberId)`、完成 ARP 解析，以及对方当前有可路由的 Port。**
