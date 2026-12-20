---
name: sip-protocol-troubleshooting
description: >-
  调查并修复因 SIP/RTP/SDP/NAT 语义理解偏差产生的逻辑错误，而不是只处理表面报错。
  适用于 REGISTER 续期、Contact 与 Via、de-REGISTER、INVITE/CANCEL/ACK/BYE、dialog 与
  transaction 混淆、重定向、NAT 入站不可达、SIP listener 与 RTP/ WebRTC 端口混淆、
  SDP offer/answer、动态 payload type、DTMF、早期/晚期媒体，以及用户指出旧实现违背 SIP
  协议或需要 wire 证据、真实 PBX/UAS 回归时使用。
---

# SIP 协议逻辑错误调查与处置

## 先把“理解错误”变成可验证假设

不要围绕作者归因，也不要把报错文字直接当成根因。将旧实现背后的假设写成一句可证伪的话，
例如“REGISTER 成功就代表之后能收到 INVITE”或“收到 2xx 后调用方取消上下文就可以不 ACK”。
然后画协议模型、抓 wire 证据、确定最先违背模型的位置。

始终分开以下对象：

- **SIP transaction**：一次请求及响应，有分支、事务 ID、重传和独立终止规则。
- **SIP dialog**：通常由 INVITE 建立的持续关系，由 Call-ID 与两侧 tag 标识，后续请求走 dialog route。
- **注册绑定**：AOR 到一个或多个 Contact 的映射；REGISTER 成功不等于 dialog 建立。
- **SIP 信令 socket**、**SIP RTP/RTCP socket**、**浏览器 ICE/DTLS-SRTP 通道**：三套地址和生命周期，
  端口、NAT 映射和可达性不能互相证明。

## 调查流程

### 1. 还原状态机和地址路径

先记录请求从何处发出、经过哪些 NAT/PBX/代理、响应和后续请求分别回到哪里。至少标出：

- Request-URI、From、To（含 tag）、Call-ID、CSeq、Via 分支；
- Contact、Record-Route/Route、源地址与目的地址；
- 当前 transaction 和 dialog 各自处于什么状态；
- SDP offer/answer、媒体地址、PT、方向、ICE candidate 和实际选中路径。

用真实 registrar/PBX/UAS 的观察日志或抓包验证，不从函数名猜测协议行为。生产配置以实际生效
来源为准，示例 XML、注释和本地默认值不能代替 live 配置。

### 2. 先查高频协议误区

#### REGISTER、Via、Contact 与 NAT

- Via 的 `rport`/`received` 主要解决当前事务响应的回程；Contact/对话路由影响之后的 INVITE、
  MESSAGE、BYE。不能用 REGISTER 成功推导 NAT 超时后的入站可达。
- UDP 可依据响应 Via 学习 NAT 地址；TCP/TLS/WS 等可靠传输的 outbound 临时源端口不是 UA 的
  入站 listener Contact，不能照抄 UDP 的 rport 改写。
- de-REGISTER 只给自己的 Contact 加 `expires=0`，不能用 `Contact: *` 误删同账号其他设备绑定。
- 每个 REGISTER transaction 串行使用；尝试时生成新 Via，并终止旧事务定时器。共享 origin 的库
  不是天然并发安全。
- 读取租约优先匹配自己的 `Contact;expires=`，不要误用其他绑定或只看顶层 Expires。刷新可安排在
  实际租约 75% 处；刷新失败期间，旧绑定在实际过期前仍可用。
- 替换账号时先取消操作、完成旧 de-REGISTER，再关闭 listener 并启动新 REGISTER。首个请求还要等
  listener 进入实际可复用状态，bind 成功本身不够。

#### INVITE、CANCEL、ACK、BYE 与重定向

- 匹配中的 CANCEL 通常由 transaction layer 回 200，并让原 INVITE 以 487 结束；无匹配事务的
  CANCEL 才是 481。业务 handler 再补一个 200 可能重复响应。
- 最终 2xx 已经可能建立 dialog，即使调用方 context 同时取消。完成 SDP 处理后仍需 ACK；后续
  协商或清理失败要用独立、有界 context 尝试 BYE，不能复用已取消 context，也不能误发第二次 ACK。
- 预应答取消、200 到达但 ACK 未完成、ACK 后挂断是不同状态，不能统一走一个“close”分支。
- 重定向要限制次数、检测循环，并只销毁失败 SIP leg；需要复用原 offer/媒体 socket 时，不能连媒体
  一起关闭。每个新 leg 仍要满足事务和 dialog 的清理规则。
- `ACK missed`、481、transaction canceled 是证据起点，不是自动重试或屏蔽日志的理由。

#### 入站路由与代次

- 入站请求要同时核对实际接收 runtime/listener、当前凭据代次、owner、注册绑定和 To 用户。
- PBX 可能按注册 Contact 改写 To host；合法请求不能简单要求 To host 等于配置 registrar host。
- 旧 listener 即使知道相同 AOR，也不能借新代次的凭据或租约继续投递。

#### SDP、RTP 与 DTMF

- offer/answer 的 codec 交集、媒体方向、setup role、BUNDLE/rtcp-mux 和 ICE 是不同问题；SIP 已建立
  不代表媒体可用。
- 动态 PT 按媒体和各自声明解释；同一数值在 audio 与 video m-line 中可以表示不同 codec。级联
  B2BUA 时要逐段映射，不能只按数值透传。
- G.722 的 RTP 时钟是 8000 Hz，尽管采样率是 16 kHz；Opus 常用 48000 Hz，而 telephone-event
  通常仍是 8000 Hz。
- RFC 4733 事件与语音共享 RTP 会话/SSRC/序列号空间，以独立 PT 区分。事件时间戳锁定起点，
  duration 用时间戳单位增长，结束包重传；不要把 duration 直接当毫秒或另起一套音频包语义。
- Pion 没有浏览器式高层 DTMF 接收 API 时，要注册协商后的 telephone-event codec，再从 RTP 包
  解析事件，而不是等待不存在的回调。
- SIP listener 的 NAT 映射不覆盖独立 RTP socket，也不覆盖浏览器 WebRTC UDPMux。修复入站信令后
  仍要单独验证双向 RTP/RTCP 和浏览器 selected candidate pair。

### 3. 选择最小协议正确修复

修复必须落到最先违反协议的不变量，而不是增加无条件重试、延长超时、吞掉错误或重复响应。
典型处置：

- 为缺失的 REGISTER refresh/NAT 保活补状态机，而不是声称所有 SIP 路径都会自动续期。
- 将“先关 listener 再注销”改为“取消操作 → de-REGISTER → 关 listener”，并保留清理超时。
- 将“取消后不再做任何事”改为按 dialog 状态完成必要 ACK/BYE，使用独立有界 context。
- 将“handler 收到 CANCEL 就回 200”改为尊重 transaction layer 的匹配与响应所有权。
- 将“socket 已 bind 就发首个事务”改为等待实际连接池/路由状态可复用。
- 将“按 payload type 数字识别 codec”改为按当前 m-line 的 SDP 映射解析。

依赖库本身违背生命周期或路由语义时，用最小 vendored patch/backport 或经过验证的版本升级，
并记录补丁原因；不要在上层重复实现一套相互冲突的协议。

### 4. 用 wire 测试固定行为

至少建立真实 loopback registrar/PBX/UAS，并观察请求而不只检查内部布尔值。按故障选择回归：

- REGISTER → 摘要挑战 → 认证 REGISTER → refresh → de-REGISTER，核对 Contact、CSeq、Via、
  租约、源地址和消息次数。
- INVITE/180 → 匹配 CANCEL/200 → INVITE/487；另测未知 CANCEL/481，确保没有重复响应。
- 最终 2xx 到达时取消调用方，再注入 SDP 处理失败，核对一次 ACK 和随后 BYE 都实际发出。
- 连续重定向，核对原媒体地址/端口复用、失败 leg 清理、最终 ACK/Close。
- NAT 空闲超过原映射超时后重新发起 INVITE/MESSAGE；没有 refresh 的路径要单独验证，不能拿
  另一条 SIP 子系统的续期结果替代。
- 校验双向 RTP/RTCP、DTMF 包序列/PT/duration，以及音频与视频 PT 数字碰撞时的 SDP 映射。

测试夹具要等真实 listener 就绪；异步断言用事件/channel，不用 sleep 猜测。失败时保留观察记录，
区分协议 bug、测试时序和依赖库行为，再决定修改哪一层。

## 完成前复核

- [ ] transaction、dialog、注册绑定和三条媒体/信令通道没有混用。
- [ ] Via、Contact、Record-Route、NAT 与端口结论有 wire 或 live 证据。
- [ ] CANCEL/ACK/BYE/de-REGISTER 的状态和响应所有权正确，且清理 context 没被提前取消。
- [ ] 重定向、旧 listener、旧 worker、旧代次都不能污染新会话。
- [ ] SDP 方向、codec/PT、时钟、DTMF 和实际选中媒体路径分别验证。
- [ ] 回归覆盖正常路径、取消路径、异常路径和真实 wire 次数，不只是最终返回 nil。
- [ ] 文档写明修复的协议不变量、依赖补丁、验证范围及未实测的传输类型。

## 案例索引

- [SIP 与 WebRTC 端口边界调查](../../../docs/sip-webrtc-hostport-investigation.md)：Via/Contact/NAT、
  三类端口和两条 SIP 路径不能互相替代。
- [diago 本地补丁说明](../../../third_party/diago/PATCHES.md)：串行 REGISTER、Contact 特定注销、
  最终 2xx 后 ACK/BYE、CANCEL 所有权和 SDP 边界。
- [用户级 SIP 子系统](../../../docs/user-sip-subsystem.md)：注册代次、入站路由、并行振铃、MESSAGE
  与媒体生命周期。
- [actor 异步重构 skill](../actor-async-refactor/SKILL.md)：当协议正确但并发所有权复杂时，继续按
  actor/service channel 和完成协议处理。
- [WebRTC 分层验收 skill](../webrtc-e2e-acceptance/SKILL.md)：用真实 Go WebRTC UA 做不开浏览器的
  多进程 e2e，并通过 MCP 驱动真实浏览器完成 UI、权限、媒体和挂断验收。
