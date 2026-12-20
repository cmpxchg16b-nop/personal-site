# 用户级 SIP 隧道化设计：sip 子命令与 c2C.opaque

日期：2026-12-20。状态：**已实现并验证**。

本文是“把用户级 SIP 能力从主进程拆出去”的专题设计。长期业务设计仍见
[user-sip-subsystem.md](user-sip-subsystem.md)；信令三层定址模型见
[signalling-addressing-design.md](signalling-addressing-design.md)。

## 1. 目标与约束

1. 用户级 SIP（凭据与 REGISTER、出入站呼叫、并行振铃、MESSAGE、RTP relay）
   从主 `serve` 进程**彻底**移除，落到独立的 `personal-site sip` 子命令。
2. `sip` 与 `bot`、`serve`、`sign` 平级，是 `alecthomas/kong` 的一级子命令。
3. 主进程不再提供 `/api/sip/ws`，也不再提供 `/api/sip/credentials`。浏览器与
   sip 子命令之间的一切 SIP 报文都走主进程已有的 `/api/ss/ws`，封装在
   `c2CEv.opaque` 里，**主进程不解析、不理解、不记录**它们——主进程在这条
   路径上只是一个管道。
4. sip 子命令是一个**普通 UA**：用自己的静态 session token 连 `/api/ss/ws`，
   在专用的信令命名空间里注册一个三层地址。
5. 重构后原有 SIP 能力必须全部保留：凭据 CRUD 与注册状态机、出站呼叫、入站
   并行振铃（跨 session、跨标签页）、MESSAGE、Pion answerer + 无转码 RTP relay。
6. 任何信令命名空间都不假定三层地址等于二层地址的 `userId`；三层到二层的
   解析一律走 ARP，注册地址只是注册状态。

## 2. 拆分前的现状

| 面 | 拆分前 | 位置 |
| --- | --- | --- |
| 凭据管理 | `GET/POST/PUT/DELETE /api/sip/credentials` | 主进程 `pkg/api/sipcredentials` → `sipregistration.Manager` |
| 浏览器信令 | 专用 WebSocket `/api/sip/ws`，`c2SEv.sipCall/sipMessage` 上行、`s2CEv.sipCall/sipMessage` 下行 | 主进程 `pkg/api/websocket_sip.SIPProxyHandler` |
| SIP 信令与媒体 | REGISTER/INVITE/BYE/MESSAGE、Pion answerer、RTP relay | 主进程 `pkg/sipregistration` |
| delivery | `SIPProxyHandler` 为每条 socket 分配不透明 deliveryID，`FanoutSIP`/`SendSIP` 投递 | 同上 |

`SIPProxyHandler` 是 2026-12-19 的 `55352dd` 刚从 `/api/ss/ws` 里拆出来的；
本设计把它连同整个子系统再拆一层，搬到独立进程。

## 3. 总体架构

```mermaid
graph TD
    B1["Browser tab A: SipTunnel + ExternalSIPClient"]
    B2["Browser tab B / 另一 session"]

    subgraph MAIN["主进程 serve：纯管道"]
        WS["/api/ss/ws: WebSocketPort 盖章 + Switch + Provider"]
    end

    subgraph SIPP["sip 子命令（独立进程）"]
        TUN["siptunnel.Client: 注册、ARP 应答、delivery 表、liveness"]
        SVC["sipregistration.Service: 呼叫状态机 + MESSAGE"]
        MGR["sipregistration.Manager: 凭据 + REGISTER worker"]
        RTC["Pion answerer + RTP relay（自有 UDPMux）"]
        TUN <-->|"Bridge: FanoutSIP / SendSIP"| SVC
        TUN <-->|"凭据 RPC"| MGR
        SVC --> RTC
    end

    PBX["第三方 registrar / PBX / SIP UA"]

    B1 <-->|"c2CEv.opaque（JSON 信封字符串）"| WS
    B2 <-->|"c2CEv.opaque"| WS
    WS <-->|"c2CEv.opaque 原样 relay"| TUN
    MGR <-->|"REGISTER / INVITE / CANCEL / BYE / MESSAGE"| PBX
    B1 <-->|"WebRTC ICE + DTLS-SRTP"| RTC
    RTC <-->|"RTP/AVP 或 SDES-SRTP"| PBX
```

关键边界：

- 主进程只认识 `c2CEv` 的三层地址和 `opaque` 这个不透明字符串槽；`opaque`
  的内容由浏览器和 sip 子命令解释。
- sip 子命令只通过一条到 `/api/ss/ws` 的 WebSocket 与外界通信；它没有任何
  对外 HTTP 端口。
- 媒体不经过主进程：浏览器直连 sip 子命令自己的 UDPMux。

## 4. 信令命名空间与定址

### 4.1 sip channel

主进程新增一个 invisible channel：

```go
WellKnownChIdSIP ChannelId = "9d9c3749-01bb-4028-aaf7-f3497c5b112d"
```

- 名字 `sip`，`visible=false`：`listChannels` 不返回它，`listChannelMembers`
  对它返回空页；已知 `(channelId, subscriberId)` 的 `userProfileQuery` 和 c2c
  relay 仍然可用（与既有 invisible 语义一致）。
- 这个 UUID 是一次性生成、永久使用的常量（`uuidgen` 于 2026-12-20 生成）。
- 它是一个 **identity namespace**（见 4.2）。

### 4.2 subscriber id = 认证身份

sip 命名空间里的三层地址不是客户端自选的 subscriber id，而是会话的认证身份：

1. JWT 带 email（GitHub / OIDC 登录）→ `lower(trim(email))`；
2. 否则 → JWT 的 `sub`（访客是 `visitor:<uuid>`）。

主进程已经验证过 JWT，所以由主进程派生：

```go
func IdentitySubscriberID(email, subjectID string) SubscriberId
```

- 浏览器不派生、也不需要知道规则：它用空 subscriber id 注册，从
  `registerResult` 拿到被盖章后的 id。
- sip 子命令的地址是 well-known 常量：

```go
// pkg/siptunnel
ServiceSubscriberID ss.SubscriberId = "72a47f35-462e-4dc9-9096-3014a89ec54b"
ServiceUserID       ss.UserId       = "72a47f35-462e-4dc9-9096-3014a89ec54b"
```

  两个常量数值相同但类型与含义不同：前者是三层地址，后者是 token 的 `sub`
  （二层 user id）。代码里没有任何地方由一个推导另一个。运营方用
  `personal-site sign --sub 72a47f35-… --username sip` 签发 token；前端硬编码
  同一个三层地址来验证服务来源。

### 4.3 主进程盖章

**盖章（`WebSocketPort.Normalize`）**——沿用它已经对 `from`、ARP `epAddr`、
`register.username` 做的事，在 identity namespace 上再盖两处：

- `c2SEv.register` 且 `channelId == WellKnownChIdSIP` → `subscriberId` 覆盖为
  会话的身份 id；
- `c2CEv` 且 `channelId == WellKnownChIdSIP` → `fromSubscriber` 覆盖为会话的
  身份 id。

因此在 sip 命名空间里，`fromSubscriber` 不可伪造：任何登录用户只能以自己的
身份发出。浏览器凭 `fromSubscriber == ServiceSubscriberID` 认证服务来源；sip
子命令凭 `fromSubscriber` 回址。

### 4.4 identity channel 的 Provider 规则

| 规则 | main channel | identity channel（sip） |
| --- | --- | --- |
| subscriber id 来源 | 客户端自选或自动分配 | 被盖章的认证身份；空 id 视为无效 |
| 绑定 | 一个 id 绑定零或一个 (user, session) | 一个 id 绑定一个 user，可有多个独立 link |
| 同 tuple 换新 id | 旧 id 立即被驱逐（incarnation 替换） | 不适用：同 id 按 link 独立刷新 |
| username 唯一性 | 强制（`UsernameTaken`） | 不强制：id 已经是身份 |
| L3 → L2 解析 | ARP（注册地址不充当解析结果） | **ARP，完全相同** |
| relay 投递 | 投递给 ARP 学到的一个 EPAddr | 投递给该身份每个已解析 link 的 EPAddr，各一份独立副本 |
| relay 源校验 | 只校验 from subscriber 存在 | from subscriber 必须属于发送方被盖章的完整 link 地址 |
| ARP 应答校验 | 应答者必须是目标 subscriber 的注册 link | 相同：应答者必须是该身份某个已注册的 link |

### 4.5 ARP 不走捷径

注册表里的 `registration EPAddr` 仍然只是注册状态。identity channel 的 relay
第一次需要某个身份时同样发 ARP 请求（`broadcast.arp`），由**持有该三层地址的
终端**应答，主进程只泛洪不代答；已经应答过的 link 立即收到各自的一份，
事件同时挂起在 `pendingARP` 里等尚未解析的 link，直到它应答或超时。区别
只有两点：

- 一个身份有多个 link，所以 ARP 缓存是“每个 linkId 一个 EPAddr”的集合，
  挂起事件在每个 link 应答时各投递一份；
- 一个 link 加入已解析的身份后，下一次 relay 会发现“已解析数 < 已注册
  link 数”，于是为它再发一次 ARP；注册动作本身不触发解析。

终端侧：

- 浏览器 `SipTunnel` 对 `(WellKnownChIdSIP, 自己的身份 id)` 的 ARP 请求应答，
  对其它地址一律不应答；
- sip 子命令 `siptunnel.Client` 只应答 `(WellKnownChIdSIP, 自己注册结果里的
  subscriber id)` 的请求。

### 4.6 身份与地址的对应关系

```text
浏览器 tab 的三层地址   = (WellKnownChIdSIP, 该会话的身份 id)
sip 子命令的三层地址    = (WellKnownChIdSIP, ServiceSubscriberID)
tab 粒度的寻址          = opaque 信封里的 deliveryId（见 §6）
凭据归属 / 并行振铃的键 = 盖章的 c2CEv.fromUserId（JWT sub），不是三层地址
```

`WebSocketPort` 把认证 subject 盖章到 `c2CEv.fromUserId`；Router 转发把外层
`from` 改成自己的每跳二层地址时保留该字段。sip 子命令从 `fromUserId` 取凭据
owner 和 fan-out 键；被盖章的 `fromSubscriber` 只用来回址。直连时还要求外层
用户与 `fromUserId` 一致。各者不相等是正常情况（例如 email 身份与 `sub`
不同，或外层来源已经是 Provider）。完整规则见
[信令/IP 对齐设计](signalling-ip-alignment.md)。

## 5. c2C.opaque 报文

### 5.1 外层

`ClientToClientEv` 新增一个可选字段，类型是**字符串**：

```go
// Go（pkg/models/ss）
Opaque string `json:"opaque,omitempty"`
```

```ts
// TS（web/site/src/api/ss/types.ts）
opaque?: string;
```

- 字符串的内容是隧道信封（§5.2）的 JSON 文本；wire 上因此多一层转义。
- 用 `string` 而不是 `json.RawMessage`，是为了让主进程在类型层面就拿不到
  结构：它只做 JSON 解析和原样转发，不检查 `opaque` 的内容，也不把它和
  任何其它字段关联。
- `c2SEv.sipCall/sipMessage`、`s2CEv.sipCall/sipMessage`、
  `WellKnownSvcIdSIP` 以及 `pkg/models/ss` 里的 `SIPCallEvent` /
  `SIPMessageEvent` 全部删除：主进程的 wire model 里不再有 SIP 类型。

### 5.2 隧道信封

`opaque` 的内容是一个 JSON 信封，类型定义在 `pkg/siptunnel`（Go）和
`web/site/src/api/ss/siptunnel.ts`（TS），两端对称：

```json
{
  "deliveryId": "3f1c…",
  "sipCall":    { "callId": "…", "action": "dial", "…": "…" }
}
```

| 字段 | 方向 | 含义 |
| --- | --- | --- |
| `deliveryId` | 双向 | 标签页粒度的投递身份（见 §6），每个信封必带 |
| `sipCall` | 双向 | 原 `c2SEv.sipCall` / `s2CEv.sipCall` 的完整内容 |
| `sipMessage` | 双向 | 原 `c2SEv.sipMessage` / `s2CEv.sipMessage` 的完整内容 |
| `hello` | B→S | 宣告 delivery；`hello.replaces` 指定被取代的旧 deliveryId |
| `helloAck` | S→B | 服务确认 delivery 已登记 |
| `bye` | B→S | 标签页主动离开 |
| `ping` / `pong` | S→B / B→S | 服务发起的 delivery 存活探测 |
| `credentials` | B→S | 凭据 RPC 请求 |
| `credentialsResult` | S→B | 凭据 RPC 应答 |

`sipCall` 与 `sipMessage` 在一个信封里互斥；控制报文同理。

### 5.3 生命周期

- 浏览器在 sip channel 注册成功后发 `hello`，服务回 `helloAck`。未收到 ack
  时每 2 秒重发 `hello`。
- 服务对每个已知 delivery 每 5 秒发一次 `ping`（同一 delivery 同时只有一个
  在途），浏览器收到后立即回 `pong`（`ackSequenceNumber = seq + 1`）。15 秒
  内没有 pong 的 delivery 被服务丢弃并触发 `SIPDisconnected`。
- 探测由服务发起、浏览器事件驱动应答，因此后台标签页的定时器节流不会误杀
  通话。
- 标签页关闭（`pagehide`）、登出（`closeSSProxy` 之前）、组件卸载时发 `bye`。
  这些是尽力而为；`ping` 超时是兜底。
- 浏览器 SS socket 重连后，`SipTunnelProvider` 创建新 `SipTunnel`，用新的
  deliveryId 发 `hello{replaces: 旧 id}`，服务立即结束旧 delivery。

### 5.4 凭据 RPC

凭据管理也走隧道，主进程不再有 `/api/sip/*`：

```json
{ "deliveryId": "…",
  "credentials": { "requestId": "…", "op": "list" } }

{ "deliveryId": "…",
  "credentialsResult": { "requestId": "…", "status": 200,
                         "credentials": [ … ] } }
```

| `op` | 参数 | 成功应答 |
| --- | --- | --- |
| `list` | — | `200` + `credentials` |
| `get` | `id` | `200` + `credential` |
| `create` | `input` | `201` + `credential` |
| `update` | `id` + `input` | `200` + `credential` |
| `delete` | `id` | `204` |

- `input` 是 `{server, username, password, transport, enabled?}`，严格解码
  （未知字段、尾随内容拒绝）；`update` 的空 password 保留旧值，省略 `enabled`
  保留旧值（与原 REST 语义一致）。
- 失败应答是 `status` + `err`，状态码沿用原 HTTP 映射：400 / 401 / 404 / 409 /
  429 / 503 / 500。
- 应答永不包含 password。owner 是 WS 入口盖章、Router 保留的 `fromUserId`。
- CSRF 面：隧道复用 `/api/ss/ws` 的 upgrade Origin 校验；cookie 认证的
  WebSocket 不接受跨站页面发起的握手。

## 6. delivery 模型

- 每个浏览器标签页的 `SipTunnel` 实例对应一个 delivery，其 `deliveryId` 是
  标签页自己生成的 UUID（每个 SS proxy 实例一个）。
- sip 子命令维护 `deliveryId → {userId, 当前 link 的 EPAddr, subscriber, lastPong}`
  和 `userId → {deliveryId…}`。
- `FanoutSIP(userID, …)`：给该 user 的每个 delivery 各排一条独立副本的 c2c，
  返回排入成功的 deliveryId 列表。
- `SendSIP(deliveryId, …)`：只给这一个 delivery 排一条。
- 收件人寻址是 `(WellKnownChIdSIP, delivery 的 subscriber)`：主进程 ARP 解析
  后投递给该身份所有已解析 link 的端口，所以同身份的其它标签页也会收到；
  每个标签页按 `deliveryId` 过滤，只处理自己的信封。
- 每个 delivery 的控制顺序是 FIFO：服务侧所有出站事件进同一个有界队列，由
  单个写协程按序写入 WebSocket。队列满时丢弃该 delivery，不阻塞其它
  delivery（与原 `SIPProxyHandler` 的背压策略一致）。
- deliveryId 由客户端生成，因此同一 user 的另一个标签页可以冒充它的
  deliveryId——影响范围仅限该 user 自己的呼叫。跨用户冒充不可能：owner 取
  被盖章的外层 `from`。
- 服务自己发出的 c2c 若收到 `SubscriberNotFound` / `ChannelNotFound`，立即
  丢弃对应 delivery（它已不可寻址）。

## 7. 存在性探测与“SIP 能力不可用”

浏览器需要知道 sip 子命令是否注册在信令层、是否有响应。这里复用信令层的
**c2c ping**：浏览器向 `(WellKnownChIdSIP, ServiceSubscriberID)` 发
`c2CEv.ping`，主进程照常 relay，服务端 `siptunnel.Client` 直接回 `c2CEv.pong`
（不需要任何 delivery）。

| 观察 | 判定 | 前端状态 |
| --- | --- | --- |
| 收到 `pong` | 服务已注册且有响应 | `available` |
| 主进程回 `SubscriberNotFound` / `ChannelNotFound` | 服务没注册上 | `unavailable: not-registered` |
| 3 秒内没有 `pong` | 服务无响应 | `unavailable: no-response` |
| 浏览器自己在 sip channel 注册失败 | 能力不可用 | `unavailable: registration-failed` |

- 探测每 5 秒一次，同一时刻只有一个在途；任一失败都把状态置为不可用，随后
  继续探测；`helloAck` 或 `pong` 让它恢复。
- `not-registered` / `registration-failed` 时 `SipTunnel.send` 与凭据请求直接
  以 `SipServiceUnavailableError` 失败，不让呼叫挂住；`no-response` 时仍允许
  发送，避免一次丢包拆掉进行中的呼叫。
- UI：SIP 注册设置页和拨号对话框都渲染 `SipUnavailableAlert`
  （“SIP capability is unavailable…”），并禁用 Add / Call / 编辑 / 删除 /
  enabled 开关；凭据列表停止轮询（保留最后一次已知内容）。
- 传输层仍有独立的 socket 活性检测（SSProxy 的 ping/pong），二者互不替代。

## 8. sip 子命令

### 8.1 命令与配置

```text
personal-site sip \
  --config-xml=/rendered/userSip.xml \
  --webrtc-udp-mux-listen-address=:18976 \
  --webrtc-public-ip=203.0.113.10 [--webrtc-public-ip=2001:db8::10]
```

独立配置文档只含一个 `<userSip/>` 元素（共享 `serverConfig.xsd`）：

```xml
<serverConfig>
  <userSip url="ws://personal-site:18972/api/ss/ws"
           jwt="<sign --sub 72a47f35-… --username sip>"
           keepAliveInterval="5s" replyTimeout="5s"
           reconnectInterval="5s" pingInterval="5s" pongTimeout="15s" />
</serverConfig>
```

启动时校验 token 的 `sub` 等于 `ServiceUserID`（只解码 payload，不验签——
验签是主进程的事）；不等或已过期则以明确的错误退出，避免“浏览器静默丢弃
所有服务事件”。注册应答里的 `subscriberId` 必须等于 `ServiceSubscriberID`，
否则同样拒绝服务。

### 8.2 进程装配

```text
UDPMux(flags)
Manager(logger)                        // 凭据、REGISTER worker
Service(manager, logger, WithUDPMux)   // 呼叫/MESSAGE 状态机
siptunnel.Client(url, token)           // 注册、ARP、delivery、liveness、Bridge
service.SetBridge(client)
client.SetHandler(service + 凭据适配器)
重连循环：Run 失败 → 等 reconnectInterval → 再 Run
SIGINT/SIGTERM → 取消 context → Manager.Close（de-REGISTER）
```

### 8.3 隧道客户端（`pkg/siptunnel.Client`）

- 传输用 `rtc.WebSocketSignallingTransport`（bearer token、hello 校验、目的
  地址过滤），主进程学到的 Provider 地址由它填进 `to`。
- 注册：请求 `ServiceSubscriberID`，`visible=false`，之后一律使用注册结果里
  的 id。
- SS keepalive：`channelKeepAlive`，5 秒；收到与之相关的
  `SubscriberNotFound` / `ChannelNotFound` 视为连接失效并重连。
- 入站：只处理 sip channel、发给自己的 c2c 与 ARP 请求。`from` 是被盖章的
  二层地址（owner），`fromSubscriber` 是被盖章的三层地址（回址）。
- 出站：有界队列 + 单写协程；未连接期间队列保留，重连后按序冲刷；溢出时
  丢弃对应 delivery。
- 与主进程断开超过 `pongTimeout` 仍未重连成功时，清空全部 delivery（结束
  相关呼叫），避免幽灵通话。

### 8.4 凭据适配器

`sipregistration.CredentialAuthority` 把 `CredentialRequest` 映射到
`Manager.List/Get/Create/Update/Delete`，并把错误映射为状态码；请求在有界
worker 里执行，不阻塞隧道读循环。

## 9. 浏览器侧

| 文件 | 变化 |
| --- | --- |
| `api/ss/types.ts` | 删 `c2SEv/s2CEv` 的 `sipCall/sipMessage` 与 `WELLKNOWN_SVC_ID_SIP`；加 `WELLKNOWN_CH_ID_SIP`、`WELLKNOWN_SIP_USER_ID`、`c2CEv.opaque: string` |
| `api/ss/siptunnel.ts` | 新增：wire 类型 + `SipTunnel`（注册、ARP 应答、hello 重试、探测、ping 应答、凭据 RPC、可用性状态） |
| `api/ss/siptunnelProvider.tsx` | 新增：`SipTunnelProvider` + `useSipTunnel` + `useSipServiceStatus`；删除 `sipProxy.tsx` |
| `api/ss/sip.ts` | `ExternalSIPClient` 的 transport 从 SS 事件流换成隧道信封流；按 `deliveryId` 过滤由隧道完成 |
| `hooks/useSipCredentials.ts` | 从 REST 改为 `tunnel.request(...)`，hook 名称与返回形状不变；能力不可用时停止轮询 |
| `components/chat/SipUnavailableAlert.tsx` | 新增：能力不可用提示 |
| `app/chat/layout.tsx` | `SIPProxyProvider` 换成 `SipTunnelProvider` |
| `components/ProfileMenu.tsx`、`api/ss/react.tsx` | 去掉 `closeSIPProxy`；登出时由隧道订阅 shutdown 回调发 `bye` |

## 10. 主进程改动清单

| 位置 | 改动 |
| --- | --- |
| `pkg/models/ss/ss.go` | `c2CEv.opaque`；`WellKnownChIdSIP` 与 identity channel；`IdentitySubscriberID`；删 SIP 类型与 `WellKnownSvcIdSIP`；identity channel 的注册/relay/ARP/touch/keepalive/aging |
| `pkg/api/websocket_ss` | `WebSocketPort` 注入身份 id；`Normalize` 在 identity channel 上盖章 |
| `cmd/server/main.go` | 删 `sipregistration`、`sipcredentials`、`websocket_sip` 的 import 与装配，删 `/api/sip/*` 路由；新增一级子命令 `sip`（`cmd/server/sip.go`） |
| `pkg/api/websocket_sip` | 整个包删除 |
| `pkg/api/sipcredentials` | 整个包删除（逻辑移到 `pkg/sipregistration` 的凭据适配器） |
| `serverConfig.xsd` / `serverConfig.xml.example` / `pkg/models/serverconfig` | 新增 `<userSip/>` |
| `ServeCmd` 的 `--webrtc-udp-mux-*` | 主进程不再有任何 WebRTC；两个 flag 保留为已废弃、忽略并打警告，待 IaC 同步后删除 |

## 11. 安全分析

| 威胁 | 结果 |
| --- | --- |
| 任意登录用户伪造 sip 服务事件给受害者 | 不可行：`fromSubscriber` 被主进程盖章为发送方自己的身份，浏览器只接受 `ServiceSubscriberID` |
| 冒充其他用户向 sip 子命令发指令 | 不可行：owner 取 WS 入口盖章、Router 保留的 `fromUserId` |
| 伪造外层 `from` | 不可行：`WebSocketPort` 覆盖（既有） |
| 知道某人 email 后向其身份发垃圾 `opaque` | 可行但无害：Provider 会 relay，浏览器按 `fromSubscriber` 丢弃。与 main channel 里已知 subscriber id 可被直接寻址是同一性质 |
| 抢注 sip 子命令的 subscriber id（DoS） | 可行：任何登录用户先注册 `ServiceSubscriberID` 会让服务注册失败（`SubscriberIdIsRegistered`）。服务循环重试；这是“固定 well-known 地址”固有的限制，与 bot 的固定 subscriber id 相同 |
| 两个不同 subject 拥有同一 email | 后注册者在 sip channel 得到 `SubscriberIdIsRegistered`，没有 SIP |
| 同 user 的另一标签页冒充 deliveryId | 可行，仅影响该 user 自己的呼叫 |
| 第三方替某人应答 ARP | 不可行：Provider 要求应答来自该身份已注册的 session，且 `epAddr` 被 `WebSocketPort` 覆盖 |
| 主进程泄露 opaque 内容 | 不记录事件内容；日志中间件只记录 HTTP 层 |

凭据面不再有独立的 Origin / JSON Content-Type 写保护：WebSocket 握手的 Origin
校验是唯一门槛，与 `/api/ss/ws` 上既有的注册、c2c 能力同级。

## 12. 兼容性与迁移

- 浏览器、sip 子命令、主进程必须同时升级：旧浏览器仍会连 `/api/sip/ws`（404）
  和调用 `/api/sip/credentials`（404）。
- 部署拓扑：新增一个 `personal-site sip` 工作负载（自己的 ConfigMap、Secret、
  固定 UDP hostPort，从主进程迁过来）；主 `serve` 不再需要 WebRTC UDP 端口。
  生产 IaC 在 `~/projects/ansible`，不在本仓库内，需要单独同步。
- 开发：前端 dev server 把 `/api/*` 代理到 `localhost:8080`；被代理的 Go 服务
  的 `<allowedOrigin/>` 必须包含 dev server 的 origin，否则 WebSocket 握手
  403。

## 13. 测试与验证

| 层 | 内容 | 结果 |
| --- | --- | --- |
| `pkg/models/ss` | identity channel 注册（同 user 多 session、跨 user 冲突、空 id）、ARP 解析与逐 session 投递、伪造 ARP 应答被拒、relay 源校验、session 粒度 aging、invisible 列表、`opaque` JSON 形状与深拷贝 | 通过（`-race`） |
| `pkg/api/websocket_ss` | identity channel 上 `fromSubscriber` / `register.subscriberId` 被盖章（含伪造输入）、ARP 后 relay 到两个 session | 通过（`-race`） |
| `pkg/siptunnel` | 注册与 id 校验、ARP 应答、hello/ack、fan-out 与定向投递顺序、ping/pong 超时、bye、队列溢出丢弃、凭据 RPC、断线重连冲刷、信令层 ping 应答 | 通过（`-race`） |
| `pkg/sipregistration` | 类型迁移后的既有套件；凭据适配器（状态码映射、严格解码、owner 隔离、配额） | 通过 |
| `cmd/server` | `sip` 子命令解析、配置缺失/错误 section、token subject 校验 | 通过 |
| `e2e` | 真实 `serve` + `sip` 双进程 + loopback registrar/UAS：凭据创建并 REGISTER、出站呼叫（真实 Pion offer/answer/ICE + 双向 RTP）、入站并行振铃（三个 delivery，先应答者胜出）、MESSAGE 双向、de-REGISTER、盖章防伪、服务未注册时的 `SubscriberNotFound`、主进程 `/api/sip/*` 返回 404 | 通过 |
| 浏览器 | Chromium（fake media device）经 dev server：设置页添加凭据 → Registered；拨号到模拟 SIP 终端 → In call，双向 RTP；模拟终端呼入 → 响铃 → 接听 → In call；对端挂断；停止 sip 子命令 → 设置页与拨号对话框显示“SIP capability is unavailable”并禁用操作；重新启动 → 自动恢复 | 通过 |

浏览器验证用的 fixture 是 `e2e` 包里的 `TestUserSipBrowserFixture`：设置
`PERSONAL_SITE_BROWSER_FIXTURE=<dir>` 后启动整套拓扑并提供控制 API
（`/state`、`/call`、`/hangup`、`/message`、`/service/stop`、
`/service/start`），把连接信息写入 `<dir>/fixture.json`。

## 14. 已知限制与后续

- 标签页崩溃或断网时，服务侧最长约 15–20 秒后才发现（`ping` 超时），比原来
  socket 关闭即知要慢。
- 服务与主进程断线期间，出站事件排队；断线超过 `pongTimeout` 仍未恢复则结束
  全部 delivery。
- 身份 id 取自 JWT email：IdP 侧改 email 会换身份，进程内存里的凭据随之丢失
  （与既有“重启即丢”同级）。
- 抢注 well-known subscriber id 的 DoS 没有在协议层解决。
- 后续 sip-bot 嫁接已把普通 channel 的源 subscriber 与外层认证 session 绑定校验
  补齐；这是 bot owner 委托和 main-channel 浏览器控制的共同安全前提。
- `serve` 仍接受已废弃的 `--webrtc-udp-mux-*` flag，仅为兼容现有部署参数。

## 15. 决策记录

| 决策 | 结论 | 来源 |
| --- | --- | --- |
| 凭据面怎么拆 | 也走 `c2C.opaque` 隧道；主进程不再有 `/api/sip/*` | 用户拍板 |
| sip 命名空间的 subscriber id | 认证身份：JWT email，否则 JWT `sub` | 用户拍板 |
| `fromSubscriber` 防伪 | 主进程在 sip 命名空间按会话身份盖章（沿用 `WebSocketPort` 对 `from` 的做法） | 用户指出参考 `WebSocketPort` |
| 是否改 main channel 的 relay 规则 | 不改 | 用户未授权扩大范围 |
| 三层到二层解析 | 任何命名空间都走 ARP；不因“身份即地址”省略，注册地址不充当解析结果 | 用户指出 |
| `opaque` 的类型 | `string`，让主进程在类型层面拿不到结构 | 用户指出 |
| sip channel id | `9d9c3749-01bb-4028-aaf7-f3497c5b112d`（`uuidgen` 现场生成） | 用户要求 |
| sip 服务地址 | well-known 三层地址 `72a47f35-462e-4dc9-9096-3014a89ec54b`；token 的 `sub` 用同一个值 | 本设计 |
| 能力可用性检测 | 信令层 c2c ping + 主进程错误码；不可用时 UI 提示并禁用操作 | 用户要求 |

## 16. sip-bot 嫁接附加协议（2026-12-20）

user-sip 现以同一 service token 在另一个 invisible identity channel
`WellKnownChIdSIPBot` 再注册一次；其完整三层地址与浏览器 sip 地址不同。该通道只接受
`bot:sip` 机器身份的 `sip-bot/v1` 请求，并允许它显式委托已经验证的用户 subject。
普通浏览器协议没有 owner 委托字段。

这与浏览器拨号控制是两条路径：`/call` 由 sip-bot 直接通过 main-channel
`c2CEv.opaque` 通知发起命令的浏览器，浏览器调用现有 ExternalSIPClient 生成真实 offer，
再使用本文的 sip channel。user-sip 不为 bot 实现另一套无-offer 拨号状态机。后端协议
负责注册管理、MESSAGE、owner 订阅事件和 DTMF。完整设计见
[sip-bot-user-sip-rebase.md](sip-bot-user-sip-rebase.md)。
