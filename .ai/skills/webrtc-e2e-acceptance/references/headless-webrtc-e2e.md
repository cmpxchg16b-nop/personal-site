# 不开浏览器的真实 WebRTC UA e2e

本参考把“模拟浏览器 UA”规范为：**用 Go 实现真实终端协议，而不是模拟产品结果**。
测试中的 UA 是真实 WebRTC/SIP 拓扑里的一个端点，必须让生产代码处理真实信令、SDP、ICE
和媒体。

## 1. 标准拓扑

以 sip-bot/user-sip 为例，推荐三进程加 loopback PBX：

```text
┌────────────────────── 测试进程 ──────────────────────┐
│ Go WebRTC UA                                        │
│  1. main-channel HeadlessRTCClient                  │
│     注册/ARP/dcmsg + c2C.opaque                     │
│  2. 浏览器 SIP tunnel client                        │
│     hello/ping/pong + 真实 Pion PC/offer/ICE/RTP    │
└───────────────┬───────────────────┬─────────────────┘
                │                   │
             main WS             sip identity channel
                │                   │
        ┌───────┴───────┐           │
        │ serve 主进程   │           │
        │ 盖章/ARP/relay │           │
        └───┬───────┬───┘           │
            │       │               │
     bot sip 进程   └──── sip/user-sip 进程
       纯适配器              唯一 SIP/媒体实现
                │                   │
                └──── c2C.opaque ───┘
                              │
                       loopback registrar/PBX/UAS
                       REGISTER/INVITE/MESSAGE/RTP/DTMF
```

关键不是进程名字，而是以下边界真实存在：

- 主进程只做身份规范化、注册、ARP 和 relay；测试应能证明 bot 不能直接调用进程内 Service。
- bot 只接收命令、发送控制、展示事件；测试不能通过直接调用其内部方法伪造浏览器动作。
- user-sip 独占 registrar、dialog、SDP 网关和 RTP relay。
- PBX 只通过真实 SIP/RTP socket 观察和响应。它可简化认证和终端逻辑，但不可替产品返回预设结果。

## 2. Go UA 的两个协议面

### 2.1 聊天与 bot 控制面

复用生产 `HeadlessRTCClient`：

1. 使用真实用户 token 连主进程 `/api/ss/ws`。
2. 在 main channel 注册，响应 ARP，发现 bot subscriber，建立实际 dcmsg DataChannel。
3. 按线级格式发送文本命令，不调用 bot handler 的内部函数。
4. 注册 opaque handler，接收 bot 的 browser.dial/DTMF 等控制消息。
5. 发送响应时仍走 `SendOpaque`/Provider/ARP，不能拿 client 对象直接回调 bot。

聊天帧需要当前 channel、from/to subscriber、msgId、mimeType、plaintext、creationTimestamp。
接收端区分协议 echo 与 bot 的新回复；命令结果按 inReplyTo 关联。

### 2.2 user-sip 浏览器媒体面

复用浏览器 tunnel 的真实线型和已有 `tunnelClient` 风格夹具：

1. 在 sip identity channel 注册并完成 hello、ping/pong。
2. 收到 browser.dial 后，使用其中的 credentialId、target、kind、callId。
3. 新建 Pion PeerConnection，添加实际音频（以及视频用例的视频）track。
4. `CreateOffer → SetLocalDescription → action:dial + sessionDesc`，保留 bot 指定的 callId。
5. 处理 answer 和双向 trickle ICE；offer 写完后释放之前暂存的本地 candidate。
6. accepted 后启动真实 RTP 读写，记录入站/出站包数。
7. 用既有 cancel/hangup 事件结束，而不是直接关闭 PC 冒充 SIP 挂断。

一个 UA 可以有聊天 PC 与外部通话 PC；重要的是它们各自执行真实协议，不共享一个伪造的
“媒体已成功”标志。

## 3. PBX 夹具必须具备的观察能力

| 能力 | 必须记录/执行的内容 |
| --- | --- |
| REGISTER | 摘要挑战与重试、From、Contact、源地址、租约、register/unregister 次数 |
| INVITE | Request-URI、From/To、SDP offer、180、200、ACK、CANCEL/BYE |
| MESSAGE | From、目标、Content-Type、原始正文、事务响应 |
| RTP | 实际收发计数、payload、PT、必要时 SSRC/序列号/时间戳 |
| DTMF | telephone-event 的 PT、event code、END/duration、每键包序列 |
| 入站能力 | 根据注册 Contact 主动 INVITE/MESSAGE，以验证反向路径 |

夹具只通过真实网络行为驱动产品。若需要固定响应，应由 SIP handler 真实发送，不得由测试直接
修改 Service 内部 call 状态。

### telephone-event 的常见夹具陷阱

- Pion 默认 codec 表通常不含 telephone-event。模拟浏览器时必须显式注册，否则产品正确地协商不出
  DTMF；这是夹具修复，不是产品放宽。
- 浏览器可使用动态 PT（例如 126），而 PBX 默认表可能固定 101。PBX 应按 offer 回应实际 PT，
  或通过自身的标准协商支持它。不要把“PBX 没回应”误判成 bot 转发失败。
- DTMF 仍须满足 SDP 交集、方向、accepted/relay-ready 和 writer 队列约束。不得为了通过测试绕过
  owner 或能力检查。

## 4. 确定性的就绪与关联

### 启动顺序

1. 启动 PBX 并等真实 listener 可用。
2. 启动 serve；用 healthz 和 WebSocket hello 验证。
3. 启动 user-sip；用信令层 c2c ping/pong 验证，而不是仅看进程存活。
4. 启动 bot；等其 main 注册、后端注册和成员发现。
5. 启动 UA；等 registerResult、bot peer、DataChannel open 和 SIP hello。
6. 首条业务命令前，用 `/help` 做一次有界握手；若初始帧丢失，重试握手而不是直接给业务测试加
   长 sleep。

### 关联规则

- RPC：requestId 唯一；response 必须同 ID，重复/迟到响应有明确处理。
- 聊天命令：发送时保留 msgId，回复必须 inReplyTo 等于它。
- 呼叫：callId 从 bot 到浏览器、浏览器到 user-sip、事件中保持不变。
- MESSAGE：出站 messageId 与 sent/failed 关联；入站由服务生成新 messageId。
- DTMF：一个抽象按键有唯一 requestId/eventId；重试不能变成双发。
- 所有异步等待都既扫描已有历史又等待新事件，避免“事件在断言开始之前到达”的竞态。

## 5. 标准功能矩阵

按需求裁剪，但涉及的能力不能省略：

| 功能 | 正向证据 | 至少一个反向/边界 |
| --- | --- | --- |
| 多注册 | 两个账号实际 REGISTER，list 同时显示 ID/AOR/状态 | 跨 owner 不可见；无可用注册时报错 |
| 默认选择 | 不传 `--from` 时使用第一个当前可用注册 | disabled/过期项被跳过 |
| 精确选择 | `--from` 的 ID/AOR 与实际 INVITE From 一致 | 错 owner、未知 ID、离线项拒绝 |
| `/call` | browser.dial → 真实 offer → INVITE → accepted → 双向 RTP | 无浏览器、offer 失败、迟到/重复响应 |
| 视频 | 音频必需、视频可选，真实双向轨道 | 无共同视频 codec、拒视频、terminal 不复活 |
| MESSAGE 出站 | PBX 收到原始正文，聊天收到真实 sent/failed | 空/超限/非法 UTF-8、跨 owner |
| MESSAGE 入站 | PBX→user-sip→bot 聊天，格式与 sender/recipient 正确 | 无 browser/无 bot 订阅时 480；退订后不投 |
| DTMF | browser→bot→user-sip→PBX 实际事件，每键一次 | 未 accepted、未协商、错 owner、重复事件、queue full |
| 挂断 | 页面/UA 动作产生真实 BYE/terminal，双方资源清理 | 对端先挂、断线、重复挂断 |
| 注销 | 仅目标注册 de-REGISTER，其余保留 | 无参数、错 owner、删除期间活动呼叫清理 |
| 重连 | 权威 owner 快照重建，当前命令/事件继续关联 | 旧代次 owner/handler/迟到事件不得复活 |

## 6. 自动化运行与验收

先跑聚焦测试，再重复，再扩大：

```sh
go test ./e2e -run TestSipBotRebaseEndToEnd -count=1
go test ./e2e -run TestSipBotRebaseEndToEnd -count=2
go test -race ./pkg/sipbridge ./pkg/rtc/sipbot ./pkg/sipregistration ./pkg/siptunnel -count=1
go test ./... -count=1
```

按改动范围加入 models/ss、websocket_ss、rtc、前端或其它包。记录实际运行结果；若某次失败，
保留完整失败输出、测试名和是否能在基线复现。修复后不能引用较早快照的绿色结果。

### 清理

- 测试用 `t.Cleanup` 统一停止 UA、PBX、bot、服务和主进程。
- 进程先 SIGTERM，超时后才 Kill；读取并保存失败时的各组件日志。
- 监听器、UDP socket、PC、track、goroutine、定时器和 channel 都要有明确所有权。
- 外部启动的 fixture 必须收集 background job 输出并停止；不能只让测试进程退出而把子进程留下。

## 7. 当前实现索引

- `e2e/sip_bot_rebase_test.go`：完整三进程示例、dcmsg 命令、直接控制、DTMF 和清理。
- `e2e/user_sip_client_test.go`：真实 Pion 浏览器媒体夹具与固定 callId。
- `e2e/user_sip_pbx_test.go`：loopback PBX、SIP/MESSAGE/RTP/DTMF 观察。
- `e2e/user_sip_tunnel_test.go`：既有用户级 SIP 的出站、入站并行振铃、防伪和服务不可用用例。
