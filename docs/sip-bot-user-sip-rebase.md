# sip-bot 嫁接到 user-sip：适配层与消息协议

日期：2026-12-20。状态：**已实现并验证**。

本文定义 sip-bot 从独立 SIP/SBC 变成 user-sip 聊天前置适配层的改造。相关长期文档是
[sip-bot.md](sip-bot.md)、[user-sip-subsystem.md](user-sip-subsystem.md) 和
[user-sip-tunnel-design.md](user-sip-tunnel-design.md)；寻址仍以
[signalling-addressing-design.md](signalling-addressing-design.md) 为准。

## 1. 目标与最终边界

- user-sip 独占 SIP 凭据、REGISTER、AOR 路由、INVITE、SDP/ICE、WebRTC answerer、
  RTP/RTCP、SIP MESSAGE 和 SIP 侧 DTMF 写入。
- sip-bot 只解析聊天命令、调用能力接口、发送/接收薄控制消息、格式化文本，以及维护
  认证用户与当前聊天 peer 的映射。
- sip-bot 不导入 diago/sipgo，不保存 SIP 密码或注册，不创建 SDP/媒体 track，不做 RTP
  relay，也不处理 SIP 来电。
- `/call` 的关键路径是：**用户 → sip-bot → 发起命令的浏览器 → 既有 user-sip 拨号流程**。
  sip-bot 直接给浏览器发控制信令；浏览器执行原本拨号对话框调用的同一段代码，生成真实
  offer 后调用 user-sip。user-sip 不替 sip-bot 实现另一套“无浏览器 offer 的拨号”。
- 主进程不理解 SIP 或 bot 业务，只做身份盖章、注册、ARP 和 `c2CEv.opaque` 原样 relay。

旧 SIP 实现、账号池、yellow page、独立 MESSAGE/CPIM/DTMF/RTP 代码和旧测试全部删除，
不保留新旧双栈。

## 2. 调研确认的事实与设计约束

1. user-sip 的 owner 是 WebSocket 入口盖章、Router 保留的 `c2CEv.fromUserId`（JWT subject），不是当前每跳外层 `from.userId`、email 形态的
   三层 subscriberId。sip-bot 若直接用机器连接调用它，所有账号会错误地归到 bot 名下。
2. 聊天命令里的 `ChatMessage.from` 只是 main-channel subscriber，不是登录用户，也会随页面
   incarnation 改变。需要把合法信令中的 peer owner 送入适配层。
3. main channel 旧 relay 只检查源 subscriber 存在，不检查它属于外层认证 session。这个
   漏洞在引入 SIP 委托前必须修复。
4. user-sip 的 `dial` 必须携带真实浏览器 SDP offer；旧 sip-bot 的 `/call` 没有 offer。
   正确补法是让浏览器自动执行现有 `ExternalSIPClient.dial`，不是让 bot 造 SDP，也不是
   让 user-sip 新增另一套呼叫状态机。
5. 当前 DTMF 只有浏览器 `RTCDTMFSender` → RTP telephone-event，没有现成信令事件。新增
   的 bot 浏览器控制通道同时承载 bot 呼叫的抽象 DTMF 事件，避免 sip-bot 再读 RTP。
6. user-sip 当前在 relay 安装前发布 accepted；bot 事件驱动的即时 DTMF 会遇到竞态。
   应先安装 relay，再发布 accepted。
7. bot 不注册成浏览器 tunnel delivery，避免只读 RPC 也变成永不接听的可振铃 leg。

## 3. 两条控制路径与三层地址

```mermaid
graph TD
    U["发起命令的浏览器聊天页"] <-->|"main channel: dcmsg + c2C.opaque 控制"| B["sip-bot\n纯适配器"]
    B <-->|"sip-bot identity channel: c2C.opaque"| A["user-sip bot API"]
    U <-->|"既有 sip channel: offer/answer/ICE/MESSAGE"| S["user-sip Service + Manager"]
    A --> S
    S <--> P["SIP registrar / PBX / UA"]
    S <-->|"WebRTC / RTP relay"| U
```

### 3.1 浏览器 ↔ sip-bot

复用发起命令时已有的 main channel 和 peer subscriber 地址。控制报文放在
`c2CEv.opaque`，不是 dcmsg 聊天正文，也不是外部 SIP。

sip-bot 在主聊天命名空间的固定地址为 `sipbot`，其 token subject 为 `bot:sip`。
浏览器只接受同时满足以下条件的控制事件：

- main channel；
- 目的 subscriber 等于本页面当前 main incarnation；
- `fromSubscriber == "sipbot"`；
- 盖章的 `c2CEv.fromUserId == "bot:sip"`；直连时外层完整用户地址的 user 也必须匹配；
- 严格合法的 `sip-bot/v1` 报文。

main channel 新增源 subscriber ↔ 认证 session 校验后，这个来源才可作为控制面信任
依据。每个 raw connection 都有唯一 linkId 和完整 EPAddr；多个 tab 不再共享二层
地址，并仍按各自当前 subscriberId 过滤，不会接别人的命令。

### 3.2 sip-bot ↔ user-sip

新增永久常量：

```go
ss.WellKnownChIdSIPBot = "1485d26b-f122-481e-ad62-2dd30c71764b" // invisible, name sip-bot
sipbridge.AdapterUserID = "bot:sip"
```

它与既有 `sip` 都是 invisible identity namespace。user-sip 用同一个 service token
分别注册：

| 用途 | 完整三层地址 |
| --- | --- |
| 浏览器 ↔ user-sip | `(WellKnownChIdSIP, siptunnel.ServiceSubscriberID)` |
| sip-bot ↔ user-sip | `(WellKnownChIdSIPBot, siptunnel.ServiceSubscriberID)` |

第二个注册是独立的完整三层身份。channelId 不是二层域；所有三层到二层解析仍走 ARP。
同 token 代表同一服务，无需新增 service secret。

user-sip 只接受新 channel 中盖章的 `fromUserId == bot:sip` 的请求，并以盖章的
`fromSubscriber` 回址。sip-bot 只接受该 channel 中来自
`ServiceUserID/ServiceSubscriberID` 的应答和事件。两侧注册结果都必须等于预期地址。
主进程仍没有 bot 协议类型，不代答 ARP，不解析 opaque。

## 4. 认证 owner 与委托安全

### 4.1 main 源绑定和 peer-owner resolver

普通 channel 的 c2c 入站必须满足：源 subscriber 存在，其注册绑定与主进程盖章的外层
完整 EPAddr（含 linkId）相同。identity channel 按 link 保留多连接独立强校验。

`HeadlessRTCClient` 只从通过这种校验的 c2c 学习盖章的 `fromUserId`，并提供只读、
unknown-aware 的 resolver。成员列表先创建、尚无合法 c2c 的 peer 是 unknown；不能用空
owner、聊天 subscriberId 或旧 run 的 owner 代替。命令取得一个不可变 owner snapshot；
事件展示前重新核对当前 peer-owner。

### 4.2 bot 后端委托

sip-bot 发往 user-sip 的请求显式携带 `owner=<已验证 JWT subject>`。只有盖章的
`fromUserId` 为 `bot:sip` 时 user-sip 才接受该字段；普通浏览器协议没有委托能力。Manager/Service 后续
只使用真实 owner，不使用 bot 作为账号 owner，也不根据 owner 猜任何回址。

`bot:sip` 是高权限机器身份，token 只能部署给 sip-bot。bot 启动时校验 subject、expiry
和新 channel 注册结果，避免配置错误后静默越权或失联。

## 5. 新聊天 CLI

`registration` 可用 `/list-registrations` 返回的完整 ID，或完整 AOR
（`sip:user@host` / `user@host`）。解析只由 user-sip 做，sip-bot 不保留本地注册表。

| 命令 | 行为 |
| --- | --- |
| `/help` | 显示命令、注册选择规则和 user-sip 所有权说明 |
| `/register [--transport udp\|tcp\|tls\|ws] <user@host> <password>` | 创建或按 AOR 更新注册；默认 UDP；回复“已保存/当前状态”，不把异步 REGISTER 谎报为成功 |
| `/unregister <registration>` | 精确删除指定注册并完成既有 de-REGISTER；无参数是用法错误 |
| `/list-registrations` | 显示全部 ID、AOR、transport、enabled、实时状态、租约和错误 |
| `/call [--from <registration>] <target>` | 选择注册并直接通知当前浏览器执行语音拨号 |
| `/video-call [--from <registration>] <target>` | 同上，执行音视频拨号 |
| `/send [--from <registration>] <target> <message>` | 通过 user-sip 发送 SIP MESSAGE，保留正文内部空白 |

删除 `/my-number`、`/yellow-page`、`/test-call`、`/hangup`。不另加 `/dtmf`：拨号盘产生
的抽象事件经浏览器→bot 控制报文进入同一后端操作。

默认注册是 user-sip `Manager.List` 顺序中第一个 enabled 且注册租约尚未过期的项。显式
选择离线项会报错，不静默换身份。浏览器真正 dial 时 user-sip 再核对 owner、credential ID
和 lease。

## 6. `sip-bot/v1` 报文

两条控制路径复用同一套严格 JSON 信封，但按 channel 开放不同操作。主进程只看到字符串。

### 6.1 三类互斥载荷

```json
{
  "protocol":"sip-bot/v1",
  "request":{"requestId":"…","op":"registrations.list","owner":"visitor:…"}
}
```

```json
{
  "protocol":"sip-bot/v1",
  "response":{"requestId":"…","ok":true,"registrations":[]}
}
```

```json
{
  "protocol":"sip-bot/v1",
  "event":{"eventId":"…","owner":"visitor:…","call":{"callId":"…","state":"accepted"}}
}
```

规则：

- `protocol` 必须精确等于 `sip-bot/v1`；`request` / `response` / `event` 恰好一个。
- requestId 是 UUID，只关联一次 RPC；callId/messageId 是独立资源 UUID。eventId 去重。
- response 含 `ok`，失败为 `{code,message}`；代码区分 `invalid`、`unauthorized`、
  `not_found`、`conflict`、`offline`、`quota`、`busy`、`unavailable`、`timeout`、`internal`。
- event 含 owner 及恰好一个 call/message。call/message 复用 `siptunnel` 的既有 DTO，
  不引入另一套 SIP 状态机。
- 严格拒绝未知字段、尾随 JSON、非法 UUID、控制字符、超操作字段和多个互斥槽。
- 单个 opaque 最大 32 KiB；MESSAGE 正文继续由 user-sip 限制为 16 KiB。
- 密码只出现在 register upsert 请求，不出现在 response/event/log。
- 非幂等请求不自动重试；超时结果未知，先按 ID 查询，不盲目重复呼叫/发信/按键。
  browser.dial 超时后仍保留 pending/call route，直到迟到响应、terminal 或 peer end；
  不以删除本地路由的方式让一通真实呼叫失去状态和 DTMF。

### 6.2 后端操作：sip-bot ↔ user-sip

| `op` | 共享实现 | 成功含义 |
| --- | --- | --- |
| `events.subscribe` / `events.unsubscribe` | owner 事件路由器 | 幂等建立/删除 bot 订阅 |
| `registrations.list` | CredentialAuthority → Manager.List | 返回完整快照 |
| `registrations.resolve` | Manager + 当前 lease | 返回默认或 selector 指定的可用注册 |
| `registrations.upsert` | 同 AOR update，否则 create | 配置已保存，状态另列 |
| `registrations.delete` | 精确解析 → Manager.Delete | 指定项删除及 de-REGISTER 完成 |
| `messages.send` | Service 共享 MESSAGE 操作 | 返回实际 SIP sent/failed 结果 |
| `calls.dtmf` | Service.SendDTMF → 既有 relay writer | 一个按键已进入有界队列，不代表 IVR 已读 |

### 6.3 浏览器操作：sip-bot ↔ 当前聊天页

| 方向与操作 | 行为 |
| --- | --- |
| bot → browser：`browser.dial` | 携带 requestId、callId、已解析 credentialId、target、kind；浏览器调用既有拨号实现，保留指定 callId |
| browser → bot：对应 response | offer 已完成本地写入并发往 user-sip，或返回明确错误；不表示 SIP 对端已接听 |
| browser → bot：`browser.dtmf` | 对 bot 发起的 accepted 呼叫发送 `{requestId,callId,digit}`；bot 转成后端 `calls.dtmf` |

浏览器协议不接受 owner 委托字段，来源认证使用 main 地址规则。后端协议不接受
`browser.*` 操作。

## 7. `/call` 的完整流程

```mermaid
sequenceDiagram
    participant U as 用户/浏览器
    participant B as sip-bot
    participant A as user-sip bot API
    participant S as user-sip Service
    participant P as SIP/PBX

    U->>B: dcmsg /call [--from R] target
    B->>A: registrations.resolve {owner,selector}
    A-->>B: 可用 credential
    B->>U: main c2C.opaque browser.dial {callId,credentialId,target,kind}
    U->>U: ExternalSIPClient 既有 dial：建 PC、createOffer、setLocalDescription
    U->>S: 既有 sip c2C.opaque action:dial + 同 callId + offer
    U-->>B: browser.dial response（offer 已发或失败）
    S->>P: INVITE / ACK / BYE
    S-->>U: ringing / answering+answer / accepted / terminal
    S-->>A: owner 对应的呼叫状态事件
    A-->>B: sip-bot/v1 event {owner,call}
    B-->>U: 聊天状态文本，thread 到原 /call
```

约束：

- 只通知发起命令的那个 main subscriber，不由 user-sip 选其他 delivery，不多 tab 重拨。
- `ExternalSIPClient.dial` 拆出可传 callId 的内部入口；普通 UI 仍自行生成 UUID。
- 在 createOffer 前不采集麦克风/摄像头；仍在 user-sip accepted 后启动采集。
- 重复 browser.dial、已 terminal 的 callId、已有 runtime 不重复 offer/INVITE。
- 普通 browser→user-sip `dial` 和 `processDial/runOutbound` 不变，没有 pending bot SIP
  call、第二次 INVITE 或 bot 媒体。
- relay 安装完成后才发布 accepted，使随后的 bot DTMF 有确定 readiness。

立即回复只表示浏览器已接受并发出拨号请求。后续状态以 user-sip 事件为准；`/hangup`
删除后仍由浏览器电话 UI 直接 cancel/hangup user-sip。

## 8. 来电、MESSAGE、事件与 DTMF

### 来电

SIP INVITE 只走 user-sip 既有的浏览器并行振铃。sip-bot 不接收、不应答、不创建另一通
内部 P2P 电话，也不注册成 browser delivery。

### 入站 MESSAGE

user-sip 统一校验 plain text、UTF-8、16 KiB，并构造唯一入站事件，同时尝试既有浏览器
owner fan-out 和该 owner 的 bot 订阅。至少一个有界队列接受才 SIP 200，否则 480。

bot 对当前属于该 owner 的每个聊天 peer 展示：

```text
Message from <remoteUri> to <localUri>:

<text>
```

200 表示队列接受，不表示已读。CPIM、附件、加密消息不再由 sip-bot 另行支持；限制由
user-sip 统一拥有。

### 订阅生命周期

sip-bot 按 owner 维护当前 peer 集合，首个 peer 建立幂等订阅，最后一个离开取消；owner
unknown 不订阅，获得合法映射后补齐。后端 channel 重连后重放当前 owner 集合。

实现采用两层防旧状态：user-sip 的每次 BotServer Run 都建立新 connection
generation、清空旧订阅并拒绝旧 generation 的修改；sip-bot 的订阅 reconciler 串行执行
subscribe/unsubscribe，并在每次操作后重新读取最新 owner 集合。leave→rejoin 的乱序
完成不能覆盖新状态，断线后的旧 owner 也不能制造无接收者的 SIP 200。

user-sip 只保存 owner→bot 三层回址，不保存聊天 subscriber、EPAddr 或 browser delivery。
bot 自己把事件映射到当前 peer，并在展示前核对 owner。订阅不存在时不排队，也不计入
SIP 200。所有状态事件带 eventId；迟到、重复和 terminal 后事件不复活旧映射。

### DTMF

- 普通 GUI 呼叫保持浏览器 RFC 4733 RTP → user-sip 的现有路径。
- **bot 发起的呼叫**：DialPad 仍按协商出的 telephone-event 和 `canInsertDTMF` 做能力/
  运行时闸门，但按键不直接 `insertDTMF`，而是发 `browser.dtmf` 给 sip-bot；bot 再调
  `calls.dtmf`。因此不会双发。
- user-sip 校验 owner、callId、accepted/relay-ready、方向和已协商能力，将单键
  `0-9/A-D/*/#` 投入既有有界 `dtmfCh`，由同一个 writer 负责动态 PT、去重后的时序和
  RTP timestamp。
- sip-bot 不读 RTP、不解析 END、不维护 PT/时间戳。队列满、错 owner、未知/结束呼叫和
  未协商 DTMF 都返回错误。

## 9. 代码、配置与删除范围

| 位置 | 改造 |
| --- | --- |
| `pkg/models/ss` | 新 sip-bot identity channel；main c2c 源/session 强校验；ARP/防伪测试 |
| `pkg/rtc` | peer-owner resolver；通用 `c2C.opaque` handler/send；删除只服务旧 sip-bot 的专用媒体扩展 |
| `pkg/sipbridge` | sip-bot/v1 线型/严格解码、机器 peer 注册/ARP/keepalive、有界 RPC/event 传输 |
| `pkg/sipregistration` | registrations.resolve、共享 MESSAGE 调用、DTMF 输入、owner 事件路由；复用 Manager/Service |
| `pkg/siptunnel` | 既有浏览器 tunnel 保持；Service 状态可镜像到 bot router |
| `pkg/rtc/sipbot` | 删除 account/pool/session/DNS/codec/video/call/inbound/message 及旧测试；只留 CLI、格式化和路由 |
| `cmd/server` | sip-bot 同时运行聊天客户端与后端 RPC；user-sip 同时注册 sip 与 sip-bot 两个完整三层身份 |
| 浏览器 | 新增 main-channel bot 控制适配；ExternalSIPClient 支持指定 callId 与 bot DTMF；普通 UI 不变 |
| XML | `<sipBot/>` 退化为普通 botClient；固定/校验聊天 subscriber `sipbot`；删除旧私有属性、pool/yellow 类型和 schema |

`third_party/diago` 仍被 user-sip 使用，不能整棵删除。仅为旧 DNS 代理存在的依赖确认无
引用后移除。echo/music/P2P 的通用 call/media 能力不属于本次清理。

sip-bot 仍需要自己的 UDPMux 来承载聊天 WebRTC DataChannel，但该端口不再承载 SIP
音频/视频或 RTP relay；外部 SIP 电话媒体只经过 user-sip 的 UDPMux。

## 10. 安全与迁移

- main 源/session 校验是委托与浏览器控制面的共同前置条件，必须有伪造源测试。
- `bot:sip` 是高权限身份；service/bot token 不下发给浏览器、不写日志。
- `/register` 密码仍会出现在聊天历史，这是既有 UX 风险；适配器不保存、不回显、不记录。
- 主进程 wire model 不增加 SIP/bot 类型；opaque 仍是字符串。
- serve、sip、bot sip、浏览器需原子升级；旧命令、账号池和 CPIM 不做双栈兼容。
- 旧 sip-bot 内存账号不迁移；user-sip 仍是既有内存生命周期。
- v1 未知版本/操作一律拒绝，不猜测向前兼容。

## 11. 验收计划

1. **信令安全**：新 channel 注册/盖章/ARP/relay；main 冒填 subscriber 被拒；错误 token、
   channel、机器身份、目的 incarnation 和 owner 全部 fail closed。
2. **协议**：严格解码、大小/字段限制、RPC 关联/超时、event 去重、队列上限、重连、订阅
   幂等、跨 owner 隔离。
3. **CLI**：全部新命令、精确 unregister、完整列表、默认/显式选择、旧命令消失、附件和
   直接内部 INVITE 的适配策略。
4. **浏览器拨号**：bot browser.dial 使用指定 callId 调既有 offer 流程；普通 UI 不变；重复、
   迟到、terminal、断线和 createOffer/write 失败均有测试；accepted 前不采集媒体。
5. **真实 SIP 能力**：多注册、upsert/delete、真实 INVITE/ACK/BYE、双向语音/视频、MESSAGE
   结果、入站 MESSAGE 双投递、来电仍由浏览器接听。
6. **DTMF**：bot 呼叫按键只走 browser→bot→user-sip 一次；普通呼叫仍走 RTP；非法 digit、
   错 owner、未 accepted、relay 未 ready、未协商、queue full 均有覆盖；accepted 即时按键
   不竞态。
7. **集成**：真实 serve + sip + bot sip + loopback PBX，完成聊天命令、main 控制、真实
   offer/INVITE/RTP、MESSAGE 回聊天和 DTMF；证明 sip-bot 无 SIP/媒体实现。
8. **回归与审查**：相关 Go `-race`、全仓 Go、前端 Vitest/TypeScript/ESLint、schema/构建、
   `git diff --check`。宿主 Go 用 `/usr/local/go/bin/go`。最后以同模型
   `kimi-coding/k3.1-pro` subagent 全量审查并修复确认的问题。

完成标准：旧 sip-bot SIP/媒体代码与测试已经删除；user-sip 独占业务；sip-bot 只剩命令、
薄控制和文本路由；注释、文档、配置、测试与实现一致。
