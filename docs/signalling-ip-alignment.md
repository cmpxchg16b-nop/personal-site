# 信令模型与 IP 网络模型对齐设计

日期：2026-12-20。状态：已实现并完成正常构建/回归与 MCP 验收；race 范围和媒体时序盲区见 session 96。

## 1. 目标与范围

本文把私有信令协议进一步对齐到分组交换网络：完整二层地址、显式泛洪、
二层直转、Router 转发时的二层重写、TTL，以及 TTL 超限时由三层端点返回的
ICMP 错误。实现同步升级浏览器、Go UA、bot、Provider、独立 wire 测试和配置；
**不保留旧报文或旧配置的兼容分支**。

基础三层职责仍见 [信令定址设计](signalling-addressing-design.md)：WS/Port 是一层，
`EPAddr` 是二层，`(channelId,subscriberId)` 是三层。本文只加强边界，不把
Switch 变成 Router，也不把业务 SIP 搬回主进程。

## 2. 权威资料与调查结论

以下资料是设计时实际查阅的依据；私有协议借用其语义，不声称实现完整 IP、
Ethernet 或 ICMP 协议。

1. [RFC 826：Address Resolution Protocol](https://www.rfc-editor.org/rfc/rfc826.html)
   - Packet Generation：先由路由选择下一跳三层地址，再由 ARP 把下一跳解析为
     二层地址；未知目标硬件地址的 ARP 请求广播。
   - Packet Reception：接收方先合并发送方三层/二层映射；ARP reply 直接发回
     请求方的硬件地址，不再发起一次 ARP 查询。
2. [RFC 1122 §2.3.2：ARP Cache](https://www.rfc-editor.org/rfc/rfc1122.html#section-2.3.2)
   与 §3.2.2：三层到同链路二层的地址转换由 ARP 管理；二层向上传递帧的
   单播/广播分类等信息。
3. [RFC 1812 §1.1、§3.2](https://www.rfc-editor.org/rfc/rfc1812.html#section-3.2)：
   Router 检查网络层头部，去掉收到的二层头部，修改网络层头部，再换上新的
   二层头部；二层应提供源物理地址。由此对应到本协议的“转发时改写 `from`”。
4. [RFC 1812 §5.3.1](https://www.rfc-editor.org/rfc/rfc1812.html#section-5.3.1)
   与 [§5.2.7.3](https://www.rfc-editor.org/rfc/rfc1812.html#section-5.2.7.3)：
   每次路由转发至少把 TTL 减一；因 TTL 到期而丢弃时产生 Time Exceeded
   （type 11、code 0，in transit）。
5. [RFC 1812 §4.3.2.2、§4.3.2.3、§4.3.2.7](https://www.rfc-editor.org/rfc/rfc1812.html#section-4.3.2)：
   新 ICMP 响应使用新的 TTL，不沿用触发报文的 TTL；错误引用原报文头；
   不对另一个 ICMP 错误或二层广播继续生成 ICMP 错误。
6. [RFC 2131 §1.5、§1.6、§3.2、§4.3.2](https://www.rfc-editor.org/rfc/rfc2131.html)：
   DHCP binding 把网络地址与 client 关联；client identifier 在子网内唯一；
   重启/续租应尽可能复用原地址；动态、自动和手工分配都是 DHCP 支持的分配方式。
7. [Cisco：DHCP Snooping、Dynamic ARP Inspection 与 IP Source Guard](https://www.cisco.com/c/en/us/support/docs/switches/lan-switch-software/222274-troubleshoot-dynamic-arp-inspection-dai.html)：
   - DHCP snooping 位于非可信主机与可信 DHCP Server 之间，建立并维护绑定表；
     非可信端口不能提供 DHCP Server 应答。
   - DAI 在非可信端口检查 ARP 请求/应答的 MAC–IP 绑定，不合法就丢弃；
     可信上行端口不执行这项主机检查。
   - IPSG 用 DHCP snooping 或手工静态绑定过滤二层接口上的 IP 源；绑定还关联
     端口，源 MAC+IP 可一起校验。静态主机应配置静态绑定或使用受信策略。

本实现按第 7 项的 Cisco 风格划分功能；如果私有协议类比与具体产品机制有差异，
以“可信端口、绑定表、DAI、IPSG”的职责拆分为准，而不是让终端自行猜测绑定。

### 2.1 Router 回复的二层目的地址（第 6 点结论）

Provider 对收到的请求作本地回复时，直接使用该报文外层的 `from`，**不再发
ARP**。这个地址是刚刚实际收到帧的直接二层来源，已经具备同链路可达性证据；
这与 RFC 826 的“回复请求方硬件地址”算法一致。额外查询既增加延迟，也让一次
本地回复无谓依赖另一轮解析。

必须区分两种情形：

- **本地回复**：`reply.To = input.From`，例如注册应答、查询应答和 ICMP 错误。
- **继续转发**：根据三层目的和路由选定下一跳，再查 ARP 缓存/发起 ARP；不能
  把原始发送者二层地址机械地当成最终目的地。

当前 Provider 的回复路径本来就用 `input.From`，所以此条保留并补强测试与文档。

## 3. 二层地址与 CAM

### 3.1 地址形状

```text
零地址 / 未知     EPAddr{}                                JSON {}
用户会话链路单播  EPAddr{userId,userSessionId,linkId}      三个字段都必须非空
服务链路单播      EPAddr{serviceId,linkId}                 两个字段都必须非空
二层泛洪          EPAddr{serviceId:"ff:ff:ff:ff:ff:ff",linkId:"ff:ff:ff:ff:ff:ff"}
```

`ff:ff:ff:ff:ff:ff` 是保留值，不能注册为真实服务或链路。空地址、缺 linkId、
半空 user/session、user/session 与 service 混填都不是可学习的单播地址。CAM key
是**完整四元组** `(userId,userSessionId,serviceId,linkId)`。

`linkId` 是全局唯一、不透明的链路标识。`Port` 接口必须返回自己的 linkId；
WebSocket/ChannelPort 适配器支持创建时注入，缺省时生成 UUID。WebSocket Handler 为
每条 raw WebSocket 生成新的 linkId；user/session 相同的两个标签页或新旧重连连接仍
有不同 EPAddr。**一个完整 EPAddr 只映射一个 Port，不允许多个 Port 共享 EPAddr 或
DHCP 租约。** CAM 遇到重复完整地址不得把第二个 Port 加入别名集合。

这是一项源头设计修正，取代此前“一个 EPAddr 对应 Port 集合、绑定保存授权 Ports”
的过渡方案。会话/React 生命周期可以继续用 user/session 判断漫游，但那绝不是线上
二层地址或 CAM key。新 linkId 的注册刷新必须使旧 ARP 解析失效并重新学习。

### 3.2 Switch 转发决定

| 外层 `to` | 行为 |
| --- | --- |
| 零地址、非法单播、CAM 未学习的单播 | 丢弃 |
| CAM 已学习的单播 | 直接发往该完整地址的唯一 Port，不绕道 Provider |
| 显式泛洪地址，设备支持且 `allowFlood=true` | 泛洪到除入端口外的全部 Port |
| 显式泛洪地址，但不支持或未允许 | 丢弃 |

Provider 的 `ChannelPort` 也作为普通 Port 附着，并按自己的服务 EPAddr 学习进
CAM。于是 `to=Provider` 只是 CAM 命中的一次普通单播；`to=其他已知终端` 则直接
出对应 WS Port。Switch 不参与地址分配、不代答 ARP、不读取 TTL，但可以像主流
接入交换机一样嗅探三层注册/ARP 字段执行安全过滤（见 §3.4）。

泛洪不再依据“ARP request”载荷猜测，也不再因未知单播地址触发。ARP request 的
发送者必须显式使用二层泛洪地址。旧根配置 `unknownMessageFlood` 删除；新配置：

```xml
<serverConfig allowFlood="true">...</serverConfig>
```

缺省 `allowFlood=true`，因为当前 ARP 依赖它；设为 `false` 会同时禁用 ARP 请求
泛洪，是显式的诊断/封闭网络策略。Switch 构造时声明支持泛洪；不支持泛洪的
未来 Port/Switch 实现可在能力层关闭。

### 3.3 空地址与默认下一跳不是一回事

浏览器和 Go 客户端内部构造报文时，空 `to` 是“选择 hello 学到的 Provider 作为
下一跳”的本地简写；transport 在上线前填成 Provider 的完整服务地址。这与主机
把远程 IP 报文发给默认网关相同，不代表线上目的地址未知。

直接交给 Switch 的原始报文若仍为空 `to`，就是未知二层目的，必须丢弃。调用方
若已经知道另一个终端的完整 EPAddr，可显式填 `to`，Switch 不会强制经过 Router。

### 3.4 Register 作为 DHCP，以及 Switch 的绑定与防伪造

`register` / `registerResult` 对应 DHCP 地址分配与 ACK：

- `subscriberId=""` 是动态分配；Provider 在 1000–1999 中选择可用地址。
- 非空 subscriber id 是客户端请求续租，或 Provider 接受的手工分配。它覆盖固定
  bot 等静态主机，因此开启检查时不会把合法固定地址误当成“未走 DHCP 所以无绑定”。
- 成功 `registerResult` 是可信 Provider 的 ACK；失败 `err` 不建立绑定。
- 开启 Provider 的 DHCP binding 后，动态租约按 `(channelId,完整 EPAddr)` 记录；
  同一二层地址在同一三层 prefix 内续租/重新申请时复用同一 subscriber id，直到
  注册租约失效。不同 channel 相当于不同三层子网，同一个 UA 在 main 与 sip 的地址
  不冲突。

Switch 默认把终端 WS Port 视为非可信，把 Provider `ChannelPort` 视为可信。
`dhcpSnooping=true` 时，Switch 用 `msgId/inReplyTo` 关联注册请求与可信 Provider
的成功应答，记录：

```text
(channelId, 完整 EPAddr)
  → subscriberId、ingress Port、expiresAt
```

租约时间取 Provider 的 subscriber aging。完整 EPAddr 中 linkId 已唯一标识一个
Port，所以绑定只保存一个 ingress Port；Port 断开就删除该地址的绑定。可信的新注册
ACK 会撤销冲突旧租约，即使原请求 Port 已离开、pending 已不存在。

keepalive 续租是一个 actor 事务：入口检查和下一跳选择通过后只暂存 pending，不能先改
现有 expiry；Provider `Send` 成功才 commit，失败只 cancel。commit 后关联在租约期内保留，
使源 Port 断开后的迟到 Provider 错误仍能撤销同 subscriber 的租约。新注册 ACK 使旧
续租代际失效，旧错误不能撤销新租约。pending 有过期时间和硬上限，不能随周期 keepalive
无限增长。Switch 不据此改写注册结果，也不代替 Provider 分配地址。

另有两个独立开关，均要求先开启 DHCP snooping：

| 功能 | 非可信端口行为 |
| --- | --- |
| `antiARPSpoof`（DAI） | ARP request/reply 的 sender L3、sender L2、ingress Port 必须匹配有效绑定；Router 上行可信 |
| `sourceGuard`（IPSG） | 直转或发往 Router 的 c2c，其 `(channelId,fromSubscriber)`、外层 `from` 和 ingress Port 必须匹配有效绑定 |

这使已知二层地址的普通 c2c 可以真正直转，而不把三层源绑定留给浏览器/bot 猜测。
关闭 source guard 是显式信任策略，不代表它仍提供防伪。DAI/IPSG 的拒绝都是二层
静默丢弃，不产生 ICMP；只有三层端点的 TTL 处理产生 ICMP。

为让 DAI 能检查请求和应答，`broadcast.arp` 增加 `senderChannelId`、
`senderSubscriberId`，并让 `epAddr` 始终表示 ARP 发送方的二层地址。Provider 发出的
请求走可信 Port，允许 sender L3 为空；终端应答交换目标/发送方三层字段，Provider
用 reply 的 sender 三元组学习目标映射。外层 `from` 与 `epAddr` 仍由 WS 入口统一
盖章，DAI 再核对 DHCP 绑定。

### 3.5 Switch actor 与 I/O 边界

Switch 不使用互斥锁保护数据路径。一个 actor goroutine 独占 Port 集合、完整 CAM、
DHCP 绑定与 pending 关联；Attach/Detach/Learn/Route 都是 service channel 上的显式
请求/应答。actor 返回目标 Port 快照，不在 actor 内调用 `Port.Send` 或 WS 清理回调。

调用方在 actor 外执行非阻塞 WS 入队或有背压的 Provider channel 发送；失败再通过
Detach/RenewalResult 消息回报 actor。直转发现慢 WS 后，由 Handler 收到锁外通知并执行
幂等关闭。WebSocketPort 用独立 done channel 停止 writer，不关闭仍可能被快照发送者
选中的业务队列，避免 send-on-closed-channel。

## 4. Router 转发与 TTL

外层新增必填整数字段：

```json
{
  "from": {"userId":"u-a","userSessionId":"s-a","linkId":"link-a"},
  "to": {"serviceId":"253dc952-a55b-4d01-a885-c5e240e95fdb","linkId":"router-link"},
  "ttl": 64,
  "msgId": "m1",
  "c2CEv": {"channelId":"...","fromSubscriber":"1000","toSubscriber":"1001"}
}
```

- 合法范围是 0–255；本端新报文默认 TTL 64。
- 三层感知入口发现 `ttl=0`：不再处理业务、不刷新注册活性，按 §5 返回错误。
- Provider 每执行一次真正的三层转发：深拷贝、`from=自己的 EPAddr`、`ttl-=1`、
  按下一跳改写 `to`。身份通道向多个 link 复制时，每份是同一个转发动作的
  副本，因此 TTL 相同，不能每复制一份就多减一次。
- Provider 本地产生的 hello、应答、ARP 请求不是转发，TTL 从 64 开始；ARP 重传也
  是新报文，不递减旧请求。
- 已知二层地址的 Switch 直转不是三层路由：不改 `from`，不减 TTL。
- 三层源 `(channelId,fromSubscriber)` 在 Router 转发时保持不变，和内层 SDP、ICE、
  call、opaque 一样原样保留。

没有兼容模式：线上漏掉 `ttl` 会被 Go 解码成 0；浏览器收到缺失、非整数或越界
TTL 的报文按无效/到期输入处理，不进入业务流。

## 5. ICMP 错误报文

### 5.1 线级形状

`SignallingEvent` 新增与 c2s/s2c/c2c/broadcast 并列的 `icmp` 槽。本版只定义
Time Exceeded：

```json
{
  "from": {"serviceId":"253dc952-a55b-4d01-a885-c5e240e95fdb","linkId":"router-link"},
  "to": {"userId":"u-a","userSessionId":"s-a","linkId":"link-a"},
  "ttl": 64,
  "msgId": "new-error-id",
  "icmp": {
    "error": {
      "type": 11,
      "code": 0,
      "message": "time to live exceeded in transit",
      "original": {
        "msgId": "expired-message-id",
        "from": {"userId":"u-a","userSessionId":"s-a","linkId":"link-a"},
        "to": {"serviceId":"253dc952-a55b-4d01-a885-c5e240e95fdb","linkId":"router-link"},
        "ttl": 0
      }
    }
  }
}
```

`type=11`、`code=0` 与 ICMP Time Exceeded in transit 对齐。`original` 是本协议
对“引用原 IP 头”的最小等价物，只含关联和寻址所需的外层头，不复制 SDP、聊天、
凭据或 opaque 业务内容。外层 `inReplyTo` 提供现有请求/应答关联；`original.msgId`
使错误本身自描述。外层有意不使用 `inReplyTo`：ICMP 是异步网络层报告，不是
注册、查询或凭据 RPC 的成功/失败事务应答；这样现有 await/reply waiter 不会把
它误收成业务结果。需要关联时只读 `original.msgId`。

### 5.2 端点职责与抑制规则

- 浏览器 `SSProxy`、Go `HeadlessRTCClient`、sip 子命令、sip-bot bridge 和 Provider
  都在自己的三层入口执行一次 TTL 检查。组合 transport 不再重复执行。
- 错误报文的外层 `to` 直接取触发报文的当前二层 `from`，`from` 是检测者自己；
  这是一条新报文，TTL 64，不递减触发报文的 0。
- 触发报文已有 `icmp`、其目的为二层泛洪、或其源为零/泛洪/非法地址时，只丢弃，
  不回复。这避免 ICMP 错误循环和广播风暴。
- 纯二层 Switch 不检查 TTL，也不生成 ICMP。
- 本版没有把 ICMP 映射成 SIP/RTC 业务失败；终端路由层消费后，业务层不处理原
  到期报文。后续诊断 UI 可以订阅这些独立事件，但不能把远端文本当作认证凭据。

## 6. 原始用户认证与二层直转安全

Router 改写二层源后，外层 `from.userId` 不再代表最初用户。但 SIP 凭据 owner、
bot owner 委托和 RTC peer owner 仍必须指向经过认证的原用户，且 email 形式的
三层身份不能反推出 JWT subject。

因此 `c2CEv` 新增：

```json
{"fromUserId":"visitor:...","fromSubscriber":"1000","toSubscriber":"1001"}
```

`WebSocketPort.Normalize` 总是用当前认证 session 的 subject 覆盖 `fromUserId`。
它是**端到端授权元数据，不是第四层地址，也不是转发下一跳**。Router 转发时保留
它；Switch 直转时外层源仍是直连发送者，二者可独立核对。服务不得再拿当前外层
`from.userId` 当原始 owner。

完整 CAM 允许所有已知二层目的直接单播。普通通道的三层源伪造不在终端另造一套
规则，而由 §3.4 的 Switch source guard 基于 DHCP snooping 绑定表拦截；ARP 由同一
绑定表上的 DAI 拦截。这与 Cisco 的接入安全职责一致：Switch 虽转发二层帧，仍可
嗅探三层字段做安全过滤，但它不因此承担 Router 的路由和 TTL 职责。

固定身份命名空间另外检查认证 `fromUserId` 与固定服务/bot subscriber，作为应用
授权；它不是替代 DHCP/DAI/IPSG 的绑定机制。是否接受直转不再由“外层来源是不是
Provider”决定。

## 7. 不可变性、实现边界与验证

- `DeepCopy` 同步覆盖 `icmp.error.original`；Router 每个转发副本独立。
- WebSocket hello 也带 TTL 64，Provider 地址从 hello 的完整 `from` 学习。
- 入站 CAM 学习只接受认证后的合法单播 `from`；泛洪/零/非法源不进入 CAM。
- 已知目的地发送失败只移除慢 Port，不回退成泛洪。
- 测试覆盖完整 service CAM、直连不绕 Router、未知/半空丢弃、显式泛洪开关、
  回端口抑制、Router 源改写和单次减 TTL、identity 多副本同 TTL、TTL 0 的
  Provider/浏览器/Go/bot 入口、ICMP 形状与抑制、DHCP 动态/手工绑定与续租、
  非可信端口 ARP/c2c 伪造拒绝、合法直转、每连接唯一 linkId、重复完整地址不成
  CAM 别名、普通 roaming 旧 link 失效、identity 多 link 独立 ARP、SIP owner/bot 来源回归。
- 回归包括 Go focused/race、全仓 Go 测试、浏览器 Vitest、TypeScript/lint/build
  以及真实多进程信令/SIP e2e 和 MCP 浏览器呼叫；实际结果记录在 session 96。
