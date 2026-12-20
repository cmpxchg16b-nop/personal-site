# SIP Bot — user-sip 的聊天适配层

状态：**当前实现**。2026-12-20 起，sip-bot 不再是 SBC/B2BUA，也不再拥有 SIP
注册、INVITE、MESSAGE、SDP、codec、RTP 或 DTMF 媒体实现。完整嫁接与协议设计见
[sip-bot-user-sip-rebase.md](sip-bot-user-sip-rebase.md)。

## 1. 职责

sip-bot 只负责：

- 在聊天中解析命令并回复结果；
- 通过独立后端 channel 调用 user-sip 的注册、MESSAGE、事件和 DTMF 能力；
- 直接通知发起命令的浏览器执行现有拨号代码；
- 把 user-sip 的呼叫状态和入站 SIP MESSAGE 映射回当前聊天 peer。

所有权是唯一的：

```text
聊天用户 ↔ sip-bot（文本/控制适配）
             ├── main channel c2C.opaque → 当前浏览器
             └── sip-bot identity channel c2C.opaque → user-sip
浏览器 ↔ user-sip（真实 offer/answer/ICE、SIP、WebRTC、RTP）
```

sip-bot 仍使用 `HeadlessRTCClient` 和 `msg_handler`，因为聊天正文走 WebRTC
DataChannel。这并不意味着它还有 SIP 音频/视频：外部通话的专用 PeerConnection 和
RTP relay 全部属于 user-sip。浏览器直接发给 bot 的内部 INVITE 仍会收到 603；外部
SIP 电话使用 user-sip 的电话界面。

## 2. 命令

`registration` 可以是 `/list-registrations` 返回的不透明 ID，也可以是
`sip:user@host` 或 `user@host`。选择、解析和权限检查都在 user-sip；bot 没有本地
注册副本。

| 命令 | 行为 |
| --- | --- |
| `/help` | 显示命令和所有权说明 |
| `/register [--transport udp\|tcp\|tls\|ws] <user@host> <password>` | 创建或按 AOR 更新一个注册；默认 UDP。回复表示配置已保存，不冒充远端 REGISTER 已成功 |
| `/unregister <registration>` | 精确删除该项，并执行 user-sip 的 de-REGISTER 生命周期；无参数不会删除任何东西 |
| `/list-registrations` | 显示当前用户的全部 ID、AOR、transport、enabled、状态、租约和错误 |
| `/call [--from <registration>] <target>` | 解析注册后，直接通知当前浏览器发起语音呼叫 |
| `/video-call [--from <registration>] <target>` | 同上，请求音频和视频 |
| `/send [--from <registration>] <target> <message>` | 通过 user-sip 发 SIP MESSAGE；正文内部空白保留，结果来自真实 SIP 事务 |

以下命令已经删除：`/my-number`、`/yellow-page`、`/test-call`、`/hangup`。它们和未知
命令一样只得到 `/help` 提示。挂断/取消在浏览器电话界面完成，直接走 user-sip。

默认 caller 是 user-sip 稳定列表顺序中第一个 enabled 且租约未过期的注册。显式选择
离线项会失败，不静默换成另一个身份。真正 dial/send 时 user-sip 再检查 owner、精确
credential ID 和当前 lease。

**密码警告：** `/register` 的密码是聊天正文，会进入聊天历史；现在还会进入受保护的
后端 opaque 请求。bot 不保存、不回显、不记录密码，但这不能消除聊天历史本身的敏感
性质。

## 3. `/call`：浏览器执行原拨号动作

1. 用户通过 dcmsg 发送 `/call` 或 `/video-call`。
2. sip-bot 从当前合法 peer session 得到认证 owner，调用 user-sip
   `registrations.resolve`。
3. sip-bot 生成独立 callId/requestId，向发起命令的 main-channel subscriber 发送
   `browser.dial`，其中含已解析 credentialId、target、kind。
4. 浏览器只接受来自 `(main, sipbot)` 且外层认证 user 为 `bot:sip`、目标为当前页面
   incarnation 的严格控制报文。
5. `ExternalSIPClient` 执行与拨号对话框相同的流程：创建专用 PeerConnection、真实
   offer、`setLocalDescription`，再通过既有 sip channel 把 `action:dial` 发给 user-sip。
6. user-sip 的既有 `processDial/runOutbound` 独占 INVITE、SIP answer、浏览器 answer、
   ICE、ACK、媒体 relay 和结束。没有 bot 专用 SIP 或 RTP 路径。
7. browser.dial 的 response 只表示 offer 已写入 user-sip或本地失败，不表示对端接听。
   后续 ringing/answering/accepted/ended/cancelled/rejected/failed 由 user-sip 事件镜像
   给 sip-bot，再作为原命令的 threaded chat reply 展示。

offer 创建前不采集麦克风/摄像头；媒体采集仍在 accepted 后开始。普通手动拨号仍自行
生成 callId；bot 拨号保留请求中的 callId，重复或 terminal ID 不会再次 offer/INVITE。

## 4. 来电、MESSAGE 与订阅

### 来电

user-sip 按注册 owner 向浏览器 delivery 并行振铃，仍由第一个有效 accept 胜出。
sip-bot 不参与、不回复、不创建另一通 P2P 电话，也不注册成 browser delivery。

### 入站 MESSAGE

user-sip 统一校验 `text/plain`、UTF-8 和 16 KiB，构造 server-stamped 入站事件，并同时
尝试浏览器 fan-out 与该 owner 的 bot 订阅。至少一个有界队列接受才 SIP 200，否则 480。

sip-bot 对当前仍属于该 owner 的每个聊天 peer 显示：

```text
Message from <remoteUri> to <localUri>:

<text>
```

200 表示队列接受，不表示用户已读。CPIM、附件、加密消息由 user-sip 统一拒绝；旧 bot 的
独立 CPIM 解析器已经删除。

### 订阅生命周期

- 首个当前 peer 为 owner 建立幂等 `events.subscribe`，最后一个离开时 unsubscribe；
- owner 尚未从合法信令学习时不订阅；后续命令/映射补齐；
- 后端重连后重放当前 owner 集合；
- user-sip 只保存 owner→bot 回址，不保存聊天 subscriber、EPAddr 或 browser delivery；
- 事件有 eventId 去重，terminal/迟到事件不会复活旧 call 映射，session end 后不会写到
  新 peer。

## 5. DTMF

普通 GUI 呼叫保持：

```text
DialPad → RTCDTMFSender → RFC 4733 RTP → user-sip relay → SIP
```

bot 发起的呼叫使用且只使用控制路径：

```text
DialPad → main c2C.opaque browser.dtmf → sip-bot
        → sip-bot channel c2C.opaque calls.dtmf → user-sip 既有 relay writer
```

浏览器仍用协商出的 telephone-event 与按键时 `canInsertDTMF` 作为能力/运行时闸门，但
受控呼叫不再同时调用 `insertDTMF`，所以不会双发。user-sip 核对 owner、callId、
accepted 和 relay-ready，并把一个 `0-9/A-D/*/#` 按键投入既有有界 DTMF writer。

relay 在安装完成后才发布 accepted，消除了“收到 accepted 立即按键但 relay 尚未建立”
的竞态。成功只表示入队，不表示 IVR 已读。sip-bot 不读 RTP、不去重 END 包、不维护
payload type 或时间戳。

## 6. 信令身份与安全

新增 `WellKnownChIdSIPBot = 1485d26b-f122-481e-ad62-2dd30c71764b`，是 invisible
identity namespace，profile 名称 `sip-bot`。user-sip 用同一 service token 分别注册：

- `(WellKnownChIdSIP, siptunnel.ServiceSubscriberID)`：浏览器；
- `(WellKnownChIdSIPBot, siptunnel.ServiceSubscriberID)`：sip-bot 后端。

两个完整三层地址相互独立。channelId 不是二层域；注册地址不替代 ARP，Provider 不代答
ARP，主进程只 relay opaque 字符串。

sip-bot 的机器 subject 是 `bot:sip`，后端 channel 的 stamped 地址也是 `bot:sip`；它在
main 聊天 channel 的固定 subscriber 是 `sipbot`。`bot:sip` 是具有显式 owner 委托权限的
高权限身份，token 只能部署给 bot。

### owner 来源

owner 是 WebSocket 入口盖章、Router 保留的 `c2CEv.fromUserId`（JWT subject），不是当前每跳外层 `from.userId`、聊天 subscriber、email
形态的三层地址或 opaque 自报字段。HeadlessRTCClient 只从合法入站 c2c 学习它；尚未
学习的 peer 为 unknown，命令 fail closed。

为避免冒填 peer，普通 channel 的 c2c relay 现在要求源 subscriber 的注册绑定与外层
完整 EPAddr（含 linkId）相同。identity channel 按 link 保留多连接独立强校验。这个约束同时
保护聊天 owner 委托和浏览器 bot 控制来源。

## 7. `sip-bot/v1` 协议摘要

两条路径复用严格 JSON 信封：

```json
{"protocol":"sip-bot/v1","request":{"requestId":"…","op":"…","owner":"…"}}
{"protocol":"sip-bot/v1","response":{"requestId":"…","ok":true}}
{"protocol":"sip-bot/v1","event":{"eventId":"…","owner":"…","call":{"callId":"…","state":"accepted"}}}
```

- request/response/event 恰好一个；版本、未知字段、UUID、操作字段、控制字符和大小都
  严格校验；单文档上限 32 KiB。
- requestId 只做 RPC 关联，callId/messageId 是独立资源 ID，eventId 去重。
- 后端操作：events.subscribe/unsubscribe、registrations.list/resolve/upsert/delete、
  messages.send、calls.dtmf。
- main 浏览器操作：browser.dial、browser.dtmf。浏览器协议不接受 owner 委托。
- 失败含稳定 code/message；密码只存在于 upsert 请求，绝不进入响应、事件或日志。
- 请求有界执行，队列有界；非幂等操作不自动重试，超时按未知结果处理。

完整 schema、操作语义和时序以
[sip-bot-user-sip-rebase.md](sip-bot-user-sip-rebase.md) 为准。

## 8. 配置与部署

`<sipBot/>` 现在只有普通 `botClientType` 属性：url、jwt、channelId、subscriberId、
visible 和既有 timing。当前浏览器控制要求 main channel、`subscriberId="sipbot"`，token
subject 为 `bot:sip`；错误配置在启动时明确失败。

旧 `testSIPContact`、codec、maxMessageBytes、ipPreference/upstreamDNSResolver、
`sipCredentialPool` 和 `yellowPage` 配置及模型/XSD 类型已删除。user-sip 的 `<userSip/>`
配置不变。

sip-bot 的 UDPMux 仍用于聊天 DataChannel，不承载外部通话媒体；user-sip 的 UDPMux 是
唯一的外部 SIP 浏览器媒体入口。部署以集群 live 配置为准，不以本地历史配置文件为准。

## 9. 测试与验收

- `pkg/sipbridge`：严格协议、版本/字段/大小、RPC 关联与事件形状。
- `pkg/rtc/sipbot`：命令、默认/显式注册、browser.dial、DTMF 转发、owner/peer 隔离、
  入站 MESSAGE、多 peer、删除命令和内部 INVITE 拒绝；不再需要 sip-bot 私有 fake PBX。
- `pkg/sipregistration`：注册解析/upsert/精确删除、真实 MESSAGE 结果、DTMF owner/
  readiness、accepted 顺序和 bot 订阅。
- `pkg/models/ss`、`pkg/api/websocket_ss`、`pkg/rtc`：新 identity channel、ARP、盖章、
  main 源绑定、owner 学习和无媒体 session 的 opaque 双向 relay。
- 前端：伪造来源/错 incarnation/坏报文、固定 callId、重复/terminal、offer 失败、普通
  DTMF 与 bot 控制 DTMF 单路径。
- `e2e/TestSipBotRebaseEndToEnd`：真实 `serve + sip + bot sip`、Go WebRTC UA 和
  loopback PBX，不开浏览器，覆盖双注册、列表、真实 `/call`、offer/ICE、双向 RTP、DTMF、
  双向 MESSAGE、挂断和精确 de-REGISTER。
- 另以 MCP 驱动真实浏览器验收 `/call` 的 UI、权限、媒体和挂断；该结果不能与 Go e2e
  互相替代。

验证结果和环境限制记录在 `.ai/memory/sessions/94.md`。任何未实际运行的检查都不写成
通过。可重复执行的分层流程已提炼为
[webrtc-e2e-acceptance skill](../.ai/skills/webrtc-e2e-acceptance/SKILL.md)，其中分别规范了
不开浏览器的真实 Go WebRTC UA e2e 和通过 MCP 驱动真实浏览器的验收。
