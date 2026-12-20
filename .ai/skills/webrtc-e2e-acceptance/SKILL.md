---
name: webrtc-e2e-acceptance
description: >-
  规范执行 WebRTC/SIP 功能的分层验收：不开浏览器时，用真实 Go WebRTC UA、真实信令进程和
  loopback PBX 做自动化 e2e；涉及浏览器/UI、权限、拨号盘或真实 Chrome 行为时，通过 MCP
  驱动浏览器完成操作并收集 RTP/UI/控制台证据。用户要求验收、真实通话测试、模拟 WebRTC UA、
  headless WebRTC e2e、MCP/Playwright 浏览器测试、SIP 呼叫/MESSAGE/DTMF 回归，或要求证明
  bot/浏览器/服务端整条链路而不是只测单元函数时使用。
---

# WebRTC 分层验收：Go UA e2e + MCP 浏览器

## 1. 先定义“要证明什么”

把需求写成可观察的端到端命题，而不是“测试能跑”。例如：

> 用户在 sip-bot 聊天中输入 `/call` 后，当前浏览器自动执行既有拨号流程；真实 offer 经
> user-sip 转成 SIP INVITE；PBX 接听后，浏览器与 PBX 之间有双向媒体；用户能从页面正常挂断。

拆出每层必须具备的证据：

| 层 | 至少观察什么 |
| --- | --- |
| 用户意图 | 命令/按钮实际被接受，响应与 requestId/callId 对得上 |
| 信令 | 注册、ARP、opaque relay、offer/answer、ICE、INVITE/ACK/BYE 的实际路径 |
| 状态机 | dialing/ringing/answering/accepted/terminal 顺序及失败原因 |
| 媒体 | 双向 RTP 包、实际 codec/PT、DTMF 事件，而非仅 `accepted` |
| 生命周期 | 挂断、注销、断线、重连、迟到事件和资源清理 |
| 展示 | 浏览器 UI、聊天回复、错误提示、控制台和可访问性状态 |

每个命题必须标明需要的模式：

- **Go UA e2e**：验证真实后端、信令、SDP/ICE/RTP、命令适配与自动化回归，不开浏览器。
- **MCP 浏览器**：验证真实浏览器 API、UI、权限、设备、用户操作和展示。
- 修改浏览器拨号/媒体逻辑时，两种模式都做；Go UA 的结果不回答 UI 问题，浏览器的结果也不替代
  可重复的后端回归。

## 2. 先读实现，再建立拓扑

1. 阅读当前设计、实现和已有测试，画出真实组件、地址和所有权。不要根据测试 helper 的名称猜链路。
2. 找到已有可复用夹具：主进程、独立服务、bot、loopback PBX、浏览器 tunnel、WebRTC UA。
   优先扩展现有夹具，不复制一套测试专用业务实现。
3. 写清哪些组件是真实生产代码，哪些是测试替身。loopback PBX 可以模拟 SIP 对端，但不能由
   测试直接伪造“INVITE 成功”“RTP 已到达”等结果。
4. 先运行未修改代码的相关基线。记录工具链、配置来源、已有失败和已有 flaky；不把基线问题误算成
   新回归。
5. 建立 session note，记录验收范围、拓扑、计划、实际结果和未覆盖项。每个长任务都受管理的
   background job 启动，记录 job id 并在结束时收集/停止。

## 3. 模式 A：模拟 WebRTC UA 的自动化 e2e

详细夹具结构、实现步骤和测试矩阵见 [headless-webrtc-e2e.md](references/headless-webrtc-e2e.md)。

### 必守边界

- 使用真实信令 WebSocket、注册、ARP、dcmsg/c2C.opaque 和实际进程边界；不把多个业务组件直接
  在测试里合成一个假的“成功服务”。
- Go UA 必须执行真实 WebRTC：创建 Pion PeerConnection、真实 offer/answer、ICE、DTLS-SRTP、
  track 和 RTP。需要模拟的是浏览器端点，不是 SDP/RTP 结果。
- 命令回复按 `inReplyTo`，呼叫按 callId，MESSAGE 按 messageId，RPC 按 requestId 关联；
  不以“下一帧恰好是期望帧”为断言。
- 就绪靠 registerResult、成员发现、DataChannel open、hello/pong、事件 handshake 和实际 listener
  状态。不要用固定 sleep 猜启动完成。
- 测试至少覆盖正常、异常、取消/挂断、重复/迟到、owner 隔离和资源清理；涉及重连时要有代次或
  权威快照语义。

### 最小命令形态

按当前仓库工具链执行，Go 不在非登录 PATH 时使用已安装的绝对路径：

```sh
go test ./e2e -run TestSipBotRebaseEndToEnd -count=1
go test ./e2e -run TestSipBotRebaseEndToEnd -count=2
go test ./... -count=1
```

不要把这里当作无需阅读的固定脚本：新功能需要自己的测试名、实际拓扑和断言。重复次数按本次风险
增加，并在 note 写清每次结果。

## 4. 模式 B：通过 MCP 驱动真实浏览器

完整的环境启动、权限/设备处理、操作顺序和清理见
[mcp-browser-acceptance.md](references/mcp-browser-acceptance.md)。

### 必守边界

- 使用 MCP 打开真实页面、点击/输入/等待实际 UI 元素；不要只调用内部函数或读取一个预设成功状态。
- 前端 dev server 的 `/api` 代理目标必须与 fixture 的主进程地址一致；WebSocket 的 Origin 必须被
  live 配置接受。主进程、服务和 bot 都由当前代码构建。
- 明确本次使用的是真实设备、浏览器 fake device，还是注入的合成 MediaStream。宿主没有音频设备时，
  可以用 AudioContext 生成真实浏览器媒体轨道，但结果必须标明“合成音频、真实 WebRTC”。
- 同时观察页面状态、控制台、PBX/SIP 状态和实际 RTP 计数。`accepted` 不能替代媒体证据。
- 通过 UI 挂断/注销，检查终态和资源释放。关闭浏览器，并停止本次启动的 fixture、bot、服务和 dev
  server；不要让临时进程留在后台。

## 5. 失败时先归因，再修正确的一层

使用 [acceptance-evidence.md](references/acceptance-evidence.md) 的模板记录。失败至少分为：

| 类别 | 证据与处理 |
| --- | --- |
| 产品缺陷 | 从真实报文/UI/状态定位最先违反不变量的位置，修复并补回归 |
| 测试夹具缺陷 | 例如 Pion 默认未注册 telephone-event、PBX 未回应动态 PT；修夹具，不放宽产品校验 |
| 拓扑/配置错误 | 例如 dev 代理到 8080 而 fixture 在随机端口；修 live 拓扑后重跑 |
| 测试时序错误 | 用握手和事件替代 sleep；若初始命令可丢失，先 `/help` 探通再进入业务 |
| 既有/flaky 问题 | 保存失败输出、运行次数和基线对比；单次通过不能覆盖已观察失败 |

禁止通过延长时间、吞掉错误、降低真实媒体要求或让测试直接伪造成功来消除失败。修改产品后，
重跑聚焦、相关包、e2e 和适当全量检查；修改夹具后还要确认它能发现原先失败。

## 6. 完成门槛

- [ ] 本次需求对应的端到端命题和每层证据均已列出。
- [ ] Go UA 使用真实信令、SDP/ICE、DTLS-SRTP 和 RTP；没有测试专用业务捷径。
- [ ] 浏览器相关部分已由 MCP 实际操作；设备类型与媒体来源已明确。
- [ ] 正常、失败、取消/挂断、重复/迟到、owner/来源隔离和清理已按风险覆盖。
- [ ] 无 sleep 猜测、无线程顺序假设、无只检查内部布尔值的假阳性。
- [ ] 所有启动的 job 都有 id；结束时已收集结果并停止相关进程/浏览器。
- [ ] note 记录实际命令、通过/失败、间歇问题、修复、review 和未覆盖项。
- [ ] 文档与当前实现一致；没有将某一层结果冒充为另一层证据。

## 7. 当前范例与配套技能

- [sip-bot 真实三进程 Go UA e2e](../../../e2e/sip_bot_rebase_test.go)：双注册、列表、直接
  browser.dial、真实 offer/ICE/RTP、DTMF、MESSAGE、挂断与精确注销。
- [可复用浏览器/PBX 客户端夹具](../../../e2e/user_sip_client_test.go)：真实 Pion offer/answer、
  ICE、轨道、媒体计数、固定 callId 和事件关联。
- [MCP 浏览器 fixture](../../../e2e/user_sip_fixture_test.go)：主进程、user-sip、可选 bot、PBX
  控制 API 和地址/Origin 配置。
- [本次完整验收记录](../../memory/sessions/94.md)：实际失败、修复、浏览器媒体证据和 review。
- [SIP 协议排障](../sip-protocol-troubleshooting/SKILL.md)：SIP/RTP/SDP/NAT 语义或 wire 证据不足时
  使用。
- [actor 异步排障](../actor-async-refactor/SKILL.md)：失败集中在代次、重连、乱序、Close 或
  数据竞态时使用。
