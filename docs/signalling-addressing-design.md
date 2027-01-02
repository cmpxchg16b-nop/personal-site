# 信令定址系统拨乱反正：三层地址、ARP 与组件边界

## 1. 目的

本文统一私有信令系统的定址模型，纠正把不同层次混为一谈的实现和描述。

核心结论：

1. **WS 是一层，EPAddr 是二层，`(channelId, subscriberId)` 是三层。**
2. `channelId` 只是三层地址的 prefix，不划分二层域。
3. `Switch` 是二层交换机，负责 Port、CAM 转发和 ARP 查询泛洪，绝不代答 ARP；`WebSocketSSHandler` 创建并注入真实身份的 `WebSocketPort`，由后者完成 WS 读写与身份规范化。
4. `SimpleOnMemorySSProvider` 是三层路由器及信令业务组件，继续负责注册、成员关系、三层路由、ARP 缓存和 relay 恢复。
5. 只有持有目标三层地址的终端才能回复 ARP。

这些是类比边界，不要求私有协议复制标准网络协议的全部细节。

2026-12-20 的完整 IP 对齐扩展见
[信令模型与 IP 网络模型对齐设计](signalling-ip-alignment.md)：CAM 使用完整
`EPAddr`（用户与 service 都含 linkId），定义零地址与显式 flood，已知二层目的直接单播，
Router 转发改写二层源并递减 TTL，三层端点用 ICMP Time Exceeded 报告到期；
Switch 还可按 Cisco 风格嗅探注册 ACK，执行 DAI/IPSG。本文下面保留原始分层
推导，涉及这些扩展的旧线级示例以专题设计和当前 `types.ts` 为准。

## 2. 三层模型

| 层次 | 私有信令对象 | 作用 |
| --- | --- | --- |
| 一层 | WS / `WebSocketPort` | 实际连接、WS 适配及发送端口 |
| 二层 | `EPAddr` | Switch 的 CAM 查找键，决定报文从哪些 Port 发出 |
| 三层 | `(channelId, subscriberId)` | Provider 的逻辑路由地址；`channelId` 是 prefix |

三层地址的源和目的分别是：

```text
source      = (c2CEv.channelId, c2CEv.fromSubscriber)
destination = (c2CEv.channelId, c2CEv.toSubscriber)
```

二层地址位于外层信封：

```text
SignallingEvent.from
SignallingEvent.to
```

一层连接不在 JSON 地址字段中出现；它由 Switch 根据二层地址查 CAM 得到。

## 3. 组件职责

| 组件 | 负责 | 明确不负责 |
| --- | --- | --- |
| `WebSocketSSHandler` | HTTP upgrade；解析 session 真实身份；创建 `WebSocketPort` 并注入身份；生命周期通知 | 不在数据路径中汇总封包，不处理 SIP，不直接解析/修改 WS 封包，不管理 CAM、注册、三层路由或 ARP 缓存 |
| `WebSocketPort` | 包装 raw WS conn；实现 `Port.Send`；读取 JSON；`Normalize()` 深拷贝并覆盖身份字段；`RunInput()` 把事件直接交给 Switch | 不管理 CAM、Provider 注册、SIP 或三层路由，不生成 ARP 应答 |
| `Switch` | 并发安全地附着/分离通用 Port；完整 CAM 学习；已知 `EPAddr` 直接单播；显式 flood；可信 Provider 注册 ACK 嗅探；可选 DAI/IPSG；移除慢端口 | 不分配地址，不做路由/TTL，不懂 HTTP/JWT/SIP，不生成 ARP 应答或 ICMP |
| `SimpleOnMemorySSProvider` | DHCP 风格注册及动态租约复用；成员查询；三层路由；发起 ARP；学习映射；释放挂起 relay；转发时改写外层 `from/to` 并减 TTL | 不直接读写 WS，不解析 JWT，不执行 CAM 查找 |
| 浏览器 / Go 终端 | 保存当前注册的三层地址；只回答匹配自己的 ARP 查询；提供自己的真实 `EPAddr` | 不回答其他 subscriber 的查询，不把非目标报文据为己有 |

`WebSocketPort` 的身份规范化只是二层输入清洗，不代表把 Provider 的注册业务搬到 Handler 或 Port。Provider 收到的输入已经可信，因此继续依据该身份执行既有注册规则。

### 3.1 独立 Port Interface 与 Switch/Handler 拆分

`Port` 是独立公开接口，不是 Switch 内部私有类型。所有交换出站转发统一经过该接口，不分别硬编码“写入 WS”或“写入 Go channel”两套发送逻辑：

```text
Port.Send(ctx, event)
├── WebSocketPort → raw WS conn + 每连接 queue，非阻塞；队列满时报告失败并移除慢端口
└── ChannelPort  → Provider 的 inMsg，保留 Go channel backpressure
```

`ChannelPort` 是一个双向端口：

```text
tx = Switch → Provider 的 inMsg
rx = Provider → Switch 的 outMsg
```

Handler 完成 HTTP upgrade 和 session 身份解析后，用 raw conn、真实 `EPAddr`、username 构造 `WebSocketPort`。对 Handler 而言该包装类型是 opaque 的：Handler 只调用构造、生命周期和 Port 公开方法，不读取其内部字段，也不知道 JSON 嗅探和改包的实现细节。

每个 raw conn 都有自己的 `WebSocketPort` 并独立接入 Switch，不存在一条汇总所有 WS 流量的 Handler-to-Switch 单线：

```text
                         ┌─ WebSocketPort A ─┐
Handler ── 创建/注入身份 ──┼─ WebSocketPort B ──┼── Switch ── ChannelPort ── Provider
                         └─ WebSocketPort N ─┘
```

JSON 嗅探和身份改包全部在 `WebSocketPort.Normalize()` 内完成。CAM 单播、ARP 泛洪和普通事件交给 Provider 都通过 Switch 使用同一出站抽象；外部 SIP 不进入该 Handler 或 Switch。

`Port` 只统一一层端口操作，不增加地址层，也不改变 Provider 的注册、路由和 ARP 职责。

Provider 侧另有独立 `ProviderPort` 接口（`Send/Receive/EPAddr/Close`）。当前进程内实现是 `ChannelPort`；未来独立进程通过回环 WebSocket 接入时，可以实现同一 ProviderPort，而不改变 Switch 或客户端 WS Handler。

### 3.2 SIP 与协作服务使用 `c2C.opaque` 隧道

外部 user-level SIP 服务是独立的 `sip` 子命令进程，以普通 UA 身份注册到 `/api/ss/ws`；浏览器与它之间的 SIP 信令封装在 `c2CEv.opaque`（一个字符串）里，由主进程原样 relay，主进程不解析其内容。它走的是同一条 WebSocket、同一套 Switch/Provider/ARP，不存在旁路。详细设计见 [用户级 SIP 隧道化设计](user-sip-tunnel-design.md)。

它注册在专用的 invisible channel `sip`（`WellKnownChIdSIP`）。sip-bot 后端另有独立
identity channel `sip-bot`（`WellKnownChIdSIPBot`）。两者都是 **identity namespace**：
`WebSocketPort` 把会话的认证身份（JWT email，否则 `sub`）盖章到该 channel 的
`register.subscriberId` 和 `c2CEv.fromSubscriber` 上，客户端既不能自选地址，也不能冒用
他人身份作为 relay 源。这些 channel 仍走 ARP：注册地址只是注册状态，不充当三层到二层的
解析结果；一个身份可被同一 user 的多个 session 同时持有，每个应答过 ARP 的 session 各
收到一份独立副本。Router 改写二层源后，原始 JWT subject 由另行盖章的
`c2CEv.fromUserId` 保留；它不是新的路由地址。

sip-bot 的聊天仍在普通 channel，但 `/call` 直接通过 main `c2CEv.opaque` 通知当前浏览器
执行 user-sip 拨号；后端调用走 `(WellKnownChIdSIPBot, ServiceSubscriberID)`。普通 channel
的 relay 也校验源 subscriber 的注册绑定等于外层认证完整 EPAddr（含 linkId），防止伪造
peer-owner 或 bot 控制来源。详见 [sip-bot-user-sip-rebase.md](sip-bot-user-sip-rebase.md)。

协作会控复用完全相同的透明 relay 与 identity namespace 规则，注册到独立的
`collaboration` channel。其固定服务地址、动态 outer EPAddr 和 opaque 内的
`endpointId` 见 [会控与协作系统](collaboration-control-system.md)。房间、心跳、
参会人和聊天只属于会控及端点协议，主进程仍不理解这些业务字段。

## 4. 三张表不能混用

### 4.1 注册表

```text
(channelId, subscriberId)
    → subscriber profile、registration EPAddr、lastActive 等
```

其中 registration EPAddr 来自 `WebSocketPort` 规范化后的注册报文 `from`，用于原有注册绑定、重注册和 keepalive 规则。它不自动充当 ARP 解析结果。

### 4.2 Provider ARP 缓存

```text
(channelId, subscriberId) → EPAddr
三层地址 → 二层地址
```

只有匹配当前挂起请求、通过身份及报文一致性检查的 ARP reply 才填充该映射。映射随三层注册失效而失效。

### 4.3 Switch CAM

```text
完整 EPAddr（含 linkId） → 恰好一个 Port
二层地址 → 一层链路端口
```

CAM 不理解三层地址，也不回答 ARP。安全绑定表是另一张由 DHCP snooping 建立的
表，不能与 CAM 或 Provider ARP 缓存混用；DAI/IPSG 只消费它做入口检查。
每条 raw connection 注入或生成全局唯一 linkId，所以一个 EPAddr 不允许对应多个
Port；DHCP 绑定也只保存该 link 的一个 Port。重复完整地址不能建立 CAM 别名。

## 5. Provider 自身地址

Provider 在构造时接受自己的 `EPAddr`：

```go
NewSimpleOnMemorySSProvider(addr)
NewSimpleOnMemorySSProviderWithAging(addr, aging)
```

非零 `addr` 原样成为该实例地址；零值只在构造函数中回退到 `WellKnownSvcId_MAIN_SS`。

### 5.1 Handler 与 Provider 生命周期独立

`WebSocketSSHandler` 不调用 `provider.Run`，也不因 ProviderPort 关闭而退出。当前本地装配由 `cmd/server` 显式完成：

```text
main 创建 Provider、inMsg/outMsg 和 ChannelPort
main 创建 Switch(ChannelPort) 和 Handler(Switch)
main 独立启动 Provider.Run
```

Provider 停止时只关闭对应 ProviderPort，使后续输入失败；Handler 和 Switch 继续受自己的 context 管理。Handler 停止也不关闭 Provider 的 channel 或停止 Provider。未来 Provider 放入独立进程后，由外部适配器负责其连接和重连生命周期。

Provider 的普通回复使用实例地址作为外层 `from`。WebSocket hello 也从 Provider 获取该地址，不再自行引用主 SS 常量。

全仓 Go 代码中，`WellKnownSvcId_MAIN_SS` 只允许出现在：

- 常量声明；
- Provider 构造函数的零值默认分支。

## 6. 线级格式

`SignallingEvent` 新增与 `c2SEv`、`s2CEv`、`c2CEv` 并列的 `broadcast`：

```ts
interface SignallingEvent {
  from: EPAddr;
  to: EPAddr;
  ttl: number;
  msgId: string;
  inReplyTo?: string;
  c2SEv?: ClientToSSEv;
  s2CEv?: SSToClientEv;
  c2CEv?: ClientToClientEv;
  broadcast?: {
    arp?: {
      operation: "request" | "reply";
      channelId: ChannelId;
      subscriberId: SubscriberId;
      senderChannelId?: ChannelId;
      senderSubscriberId?: SubscriberId;
      epAddr?: EPAddr;
    };
  };
  icmp?: { error?: { type: 11; code: 0; message: string; original: object } };
}
```

ARP 查询：

```json
{
  "from": {"serviceId": "provider-service", "linkId": "provider-link"},
  "to": {"serviceId": "ff:ff:ff:ff:ff:ff", "linkId": "ff:ff:ff:ff:ff:ff"},
  "ttl": 64,
  "msgId": "arp-request-1",
  "broadcast": {
    "arp": {
      "operation": "request",
      "channelId": "channel-c",
      "subscriberId": "1001",
      "epAddr": {"serviceId": "provider-service", "linkId": "provider-link"}
    }
  }
}
```

目标终端应答：

```json
{
  "from": {"userId": "user-b", "userSessionId": "session-b", "linkId": "link-b"},
  "to": {"serviceId": "provider-service", "linkId": "provider-link"},
  "ttl": 64,
  "msgId": "arp-reply-1",
  "inReplyTo": "arp-request-1",
  "broadcast": {
    "arp": {
      "operation": "reply",
      "channelId": "",
      "subscriberId": "",
      "senderChannelId": "channel-c",
      "senderSubscriberId": "1001",
      "epAddr": {"userId": "user-b", "userSessionId": "session-b", "linkId": "link-b"}
    }
  }
}
```

请求和应答共用 `broadcast.arp` 数据形状，但投递行为不同：Provider 请求用显式
二层 flood；终端应答按请求的二层源直接单播回 Provider，不向其他终端泛洪。
应答交换 ARP sender/target 角色，使 DAI 能校验应答者的三层/二层/端口绑定。

## 7. relay 与 ARP 流程

### 7.1 缓存命中

```text
c2c 三层目的地址
  → Provider 查注册表和 ARP 缓存
  → 外层 from = Provider，to = 目标 EPAddr，ttl -= 1
  → Switch 查 CAM
  → 目标 WS
```

### 7.2 缓存未命中

1. Provider 确认源、目的三层成员有效。
2. Provider 按原顺序挂起等待该目的地址的 c2c 事件。
3. Provider 发出 `broadcast.arp request`。
4. Switch 按外层 flood 地址泛洪到除入端口外的 Port；Handler/Switch 不回复。
5. 非目标终端忽略；目标终端返回带自身 `EPAddr` 的 reply。
6. WebSocketPort 规范化 reply 的身份字段，Switch 直接单播给 Provider。
7. Provider 校验 reply，写入 ARP 缓存，按顺序释放挂起事件。
8. 后续 relay 直接使用缓存，不再重复查询。

当前实现的内部保护参数：

- 每个三层目的地址最多挂起 64 个事件，超出的新事件被丢弃；
- 未应答时每秒重传一次 ARP 请求；
- 首次请求 5 秒后仍未解析，丢弃该地址的挂起事件；
- 目的注册失效时立即清除挂起状态；
- 不新增信令错误码。

这些是挂起队列的实现参数，不增加地址层或组件角色。

## 8. 身份真实性与 ARP 防伪

`WebSocketPort.Normalize()` 在收到 JSON 后立即执行：

```text
token/session identity → 覆盖 SignallingEvent.from
```

对 ARP 请求和应答都执行：

```text
epAddr → 用同一个真实身份覆盖
```

因此客户端即使提交伪造的 `epAddr`，也不会进入 Provider。Provider 仍检查：

- reply 是否对应当前挂起请求；
- `epAddr == from`；
- 应答身份是否符合该 subscriber 的既有注册绑定。

这属于纵深检查，不改变 Handler 与 Provider 的业务分工。
开启 DHCP snooping/DAI 后，Switch 还在非可信入端口核对 sender L3、真实 L2
和 Port；Provider 仍保留上述应答相关性及注册校验。

### 8.1 Go 封包不可变规则

Go 组件把收到的 `SignallingEvent` 视为不可变对象。任何身份规范化、地址填写或 relay 改写之前，必须调用 `DeepCopy()` 取得完整独立副本：

```text
WebSocketPort    → DeepCopy 后规范化 from / fromUserId / ARP epAddr / username
Go WS transport  → DeepCopy 后填写 to / ARP epAddr
Provider Run     → 每个输入事件 DeepCopy 后才进入注册和 relay
call 发送        → DeepCopy call payload 后规范化三层地址
```

`DeepCopy()` 递归复制所有 payload、嵌套指针和成员/频道 slice，不允许只复制顶层后共享可变子对象。Switch 本身不修改事件，只把不可变事件引用交给 Port；各 WS writer 只做只读 JSON 编码。新增 wire 字段时必须同步更新深拷贝实现和测试。

## 9. Provider 地址的客户端学习

浏览器 SSProxy 和 Go WebSocket transport 从首帧 endpoint hello 的 `from` 学习 Provider 地址：

- hello 必须携带非空 `serviceId`，不再要求等于固定主 SS 常量；
- 普通 c2s/c2c 出站事件的空 `to` 由 transport/proxy 填成学习到的 Provider 地址；
- 显式非空 `to` 保留，避免覆盖 SIP 等其他服务地址；
- Go transport 还用 hello 确认的本连接终端地址填充 ARP reply 的 `epAddr`。

因此自定义 Provider 地址不需要重新硬编码客户端。

## 10. 明确排除的错误做法

- 不把 `channelId` 解释为二层域、隔离域或 WS 转发依据。
- 不把注册时看到的 `EPAddr` 直接当成已经完成的 ARP 解析。
- 不让 Handler 代答 ARP，也不让 Handler 接管 Provider 的注册和路由业务。
- 不用 CAM 代替 ARP 缓存，也不用 ARP 缓存代替 CAM。
- 不用终端自行猜测代替 Switch 的 DHCP-snooped DAI/IPSG 绑定检查。
- 不把未知单播或空地址当作 flood；不对 ICMP 错误或 flood 再生成 ICMP 错误。
- 不引入额外的定址角色来重复描述已有的注册身份和 ARP 映射。

## 11. 兼容性与验证

旧终端不会响应 ARP，因此首次 relay 会一直挂起直至丢弃。浏览器、Go 终端和 SS 必须同步升级。

实现测试覆盖：

- Provider 使用构造时 `EPAddr`，全仓主 SS 常量引用受限；
- ARP wire JSON、请求泛洪、目标终端应答、挂起顺序和缓存复用；
- Switch/Handler 不代答，伪造 `epAddr` 被 `WebSocketPort` 用真实身份覆盖；
- 浏览器和 Go transport 学习自定义 Provider 地址；
- 浏览器和 Go 终端只回复匹配的三层地址；
- SDP、ICE、call、ping/pong 经 ARP 解析后继续 relay。
