# 信令定址系统拨乱反正：三层地址、ARP 与组件边界

## 1. 目的

本文统一私有信令系统的定址模型，纠正把不同层次混为一谈的实现和描述。

核心结论：

1. **WS 是一层，EPAddr 是二层，`(channelId, subscriberId)` 是三层。**
2. `channelId` 只是三层地址的 prefix，不划分二层域。
3. `Switch` 是二层交换机，负责 Port、CAM 转发和 ARP 查询泛洪，绝不代答 ARP；`WebSocketSSHandler` 只负责 WS 接入与身份规范化。
4. `SimpleOnMemorySSProvider` 是三层路由器及信令业务组件，继续负责注册、成员关系、三层路由、ARP 缓存和 relay 恢复。
5. 只有持有目标三层地址的终端才能回复 ARP。

这些是类比边界，不要求私有协议复制标准网络协议的全部细节。

## 2. 三层模型

| 层次 | 私有信令对象 | 作用 |
| --- | --- | --- |
| 一层 | WS / `wsConn` | 实际连接及发送端口 |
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
| `WebSocketSSHandler` | HTTP upgrade；WS 读写；用 token 对应的真实身份规范化 `from` 和 ARP reply 的 `epAddr`；SIP 适配；把 WS Port 接到 Switch | 不管理 CAM，不执行通用交换，不管理 channel/subscriber 注册，不维护三层路由和 ARP 缓存，不生成 ARP 应答 |
| `Switch` | 附着/分离通用 Port；CAM 学习；按 `EPAddr` 单播；泛洪 ARP 查询；连接 Provider ChannelPort；移除慢端口 | 不懂 HTTP、JWT、username、SIP 或 subscriber 注册，不生成 ARP 应答 |
| `SimpleOnMemorySSProvider` | 注册身份及原有重注册/keepalive 规则；成员查询；三层路由；发起 ARP；学习三层到二层映射；释放挂起 relay；改写外层 `to` | 不直接读写 WS，不解析 JWT，不执行 CAM 查找 |
| 浏览器 / Go 终端 | 保存当前注册的三层地址；只回答匹配自己的 ARP 查询；提供自己的真实 `EPAddr` | 不回答其他 subscriber 的查询，不把非目标报文据为己有 |

Handler 的身份规范化只是二层输入清洗，不代表把 Provider 的注册业务搬到 Handler。Provider 收到的输入已经可信，因此继续依据该身份执行既有注册规则。

### 3.1 独立 Port Interface 与 Switch/Handler 拆分

`Port` 是独立公开接口，不是 Switch 内部私有类型。所有交换出站转发统一经过该接口，不分别硬编码“写入 WS”或“写入 Go channel”两套发送逻辑：

```text
Port.Send(ctx, event)
├── wsConn       → 每连接 queue，非阻塞；队列满时报告失败并移除慢端口
└── ChannelPort  → Provider 的 inMsg，保留 Go channel backpressure
```

`ChannelPort` 是一个双向端口：

```text
tx = Switch → Provider 的 inMsg
rx = Provider → Switch 的 outMsg
```

Handler 完成 HTTP upgrade、JSON 嗅探和身份改包后，把 WS 作为 `Port` 附着到 Switch。CAM 单播、ARP 泛洪和普通事件交给 Provider 都通过 Switch 使用同一出站抽象；Handler 的 SIP 适配不进入 Switch。

`Port` 只统一一层端口操作，不增加地址层，也不改变 Provider 的注册、路由和 ARP 职责。

## 4. 三张表不能混用

### 4.1 注册表

```text
(channelId, subscriberId)
    → subscriber profile、registration EPAddr、lastActive 等
```

其中 registration EPAddr 来自 Handler 已认证的注册报文 `from`，用于原有注册绑定、重注册和 keepalive 规则。它不自动充当 ARP 解析结果。

### 4.2 Provider ARP 缓存

```text
(channelId, subscriberId) → EPAddr
三层地址 → 二层地址
```

只有匹配当前挂起请求、通过身份及报文一致性检查的 ARP reply 才填充该映射。映射随三层注册失效而失效。

### 4.3 Switch CAM

```text
EPAddr → 0..N 个 Port（当前为 WS 连接）
二层地址 → 一层端口
```

CAM 不理解三层地址，也不回答 ARP。

## 5. Provider 自身地址

Provider 在构造时接受自己的 `EPAddr`：

```go
NewSimpleOnMemorySSProvider(addr)
NewSimpleOnMemorySSProviderWithAging(addr, aging)
```

非零 `addr` 原样成为该实例地址；零值只在构造函数中回退到 `WellKnownSvcId_MAIN_SS`。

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
      epAddr?: EPAddr;
    };
  };
}
```

ARP 查询：

```json
{
  "from": {"serviceId": "provider-service"},
  "to": {},
  "msgId": "arp-request-1",
  "broadcast": {
    "arp": {
      "operation": "request",
      "channelId": "channel-c",
      "subscriberId": "1001"
    }
  }
}
```

目标终端应答：

```json
{
  "from": {"userId": "user-b", "userSessionId": "session-b"},
  "to": {"serviceId": "provider-service"},
  "msgId": "arp-reply-1",
  "inReplyTo": "arp-request-1",
  "broadcast": {
    "arp": {
      "operation": "reply",
      "channelId": "channel-c",
      "subscriberId": "1001",
      "epAddr": {"userId": "user-b", "userSessionId": "session-b"}
    }
  }
}
```

请求和应答共用 `broadcast.arp` 数据形状，但投递行为不同：Provider 请求由 Handler 泛洪；终端应答送回 Provider，不向其他终端泛洪。

## 7. relay 与 ARP 流程

### 7.1 缓存命中

```text
c2c 三层目的地址
  → Provider 查注册表和 ARP 缓存
  → 外层 to = 目标 EPAddr
  → Switch 查 CAM
  → 目标 WS
```

### 7.2 缓存未命中

1. Provider 确认源、目的三层成员有效。
2. Provider 按原顺序挂起等待该目的地址的 c2c 事件。
3. Provider 发出 `broadcast.arp request`。
4. Handler 将请求泛洪到所有当前 WS；Handler 不回复。
5. 非目标终端忽略；目标终端返回带自身 `EPAddr` 的 reply。
6. Handler 规范化 reply 的身份字段并交给 Provider。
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

WS `readPump` 在收到 JSON 后立即执行：

```text
token/session identity → 覆盖 SignallingEvent.from
```

对 ARP 还执行：

```text
request → 清除客户端携带的 epAddr
reply   → 用同一个真实身份覆盖 epAddr
```

因此客户端即使提交伪造的 `epAddr`，也不会进入 Provider。Provider 仍检查：

- reply 是否对应当前挂起请求；
- `epAddr == from`；
- 应答身份是否符合该 subscriber 的既有注册绑定。

这属于纵深检查，不改变 Handler 与 Provider 的业务分工。

### 8.1 Go 封包不可变规则

Go 组件把收到的 `SignallingEvent` 视为不可变对象。任何身份规范化、地址填写或 relay 改写之前，必须调用 `DeepCopy()` 取得完整独立副本：

```text
WS readPump      → DeepCopy 后规范化 from / ARP epAddr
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
- 不引入额外的定址角色来重复描述已有的注册身份和 ARP 映射。

## 11. 兼容性与验证

旧终端不会响应 ARP，因此首次 relay 会一直挂起直至丢弃。浏览器、Go 终端和 SS 必须同步升级。

实现测试覆盖：

- Provider 使用构造时 `EPAddr`，全仓主 SS 常量引用受限；
- ARP wire JSON、请求泛洪、目标终端应答、挂起顺序和缓存复用；
- Handler 不代答，伪造 `epAddr` 被真实身份覆盖；
- 浏览器和 Go transport 学习自定义 Provider 地址；
- 浏览器和 Go 终端只回复匹配的三层地址；
- SDP、ICE、call、ping/pong 经 ARP 解析后继续 relay。
