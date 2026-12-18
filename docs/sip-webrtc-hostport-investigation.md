# SIP 与 WebRTC 端口分配调研

日期：2026-12-19
状态：调研完成；未修改应用、IaC 或集群资源
范围：分别评估**项目内置的用户级 SIP 子系统**与**独立 `sip-bot`**。两者功能有重叠，不能互相替代分析。

## 1. 结论

1. **当前生产配置中的 `18975/udp` 和 `18976/udp` 都需要保留。它们不是 SIP registrar 面向外部的 5060 类监听端口，而是浏览器到服务端 Pion answerer 的 WebRTC 媒体入口。**
   - `18975` 属于独立 `personal-site-sip-bot` Pod 的 WebRTC-Leg。
   - `18976` 属于主 `personal-site` / `serve` 进程内置用户 SIP 子系统的 WebRTC answerer。
2. **如果删除这些 `hostPort` 映射，当前架构没有可靠的 WebRTC 媒体兜底。** coturn、STUN/TURN 配置和 `/api/iceServers` 已移除，浏览器与 Pion 使用空 ICE server 列表。WebSocket 仍可交换 SDP/candidate，不等于媒体仍能连通；SIP REGISTER 建立的另一组 socket/NAT 映射也不能替 WebRTC 使用。
3. **不需要仅为了“向 registrar 注册并接收 REGISTER 响应”再增加一个固定 SIP `hostPort`。** 两条路径的 SIP UA 都使用每账号 listener；出站 UDP 请求及其响应可以复用同一 socket 和 NAT 映射，并借助 Via `received`/`rport`。
4. **但这不等于所有 SIP 入站功能已经可靠。** 后续新的 INVITE、MESSAGE、对端 BYE 等请求使用 Contact/对话路由，不只是沿 REGISTER 响应原路返回。它们依赖 Contact 是否可达、registrar 行为、NAT 映射寿命、发送端地址和防火墙。
5. **尤其不能笼统地说“两条路径都靠 REGISTER 自动保活 NAT”：**
   - 内置用户 SIP 子系统会刷新 REGISTER；
   - `sip-bot` 当前只有首次 REGISTER 和结束时 de-REGISTER，**没有 refresh 定时器**。
   这是本文明确记录的后续整改事项，见第 7 节。
6. 本次建议是：**保留现有四个 WebRTC UDPMux 端口；暂不新增 SIP 信令或 SIP RTP `hostPort`。先分别对两条 SIP 路径做真实 registrar/NAT 入站测试，再决定是否需要固定映射、可路由地址或其他 NAT 设计。** 随意增加一个 SIP `hostPort` 既不能覆盖每账号随机端口，也不能覆盖独立的 RTP/RTCP 端口。

### 按路径汇总结论

| 路径 | 外部 SIP 身份 | 现有固定端口 | 删除该固定端口的后果 | 是否应另加统一 SIP 5060 hostPort |
| --- | --- | --- | --- | --- |
| 内置用户 SIP：`pkg/sipregistration` | 每用户、每凭据一个 UA，向外部 registrar 注册；支持出站和入站呼叫/MESSAGE | 主进程 `18976/udp`，供浏览器 WebRTC answerer 使用 | 内置 SIP 的浏览器 WebRTC-Leg 失去当前唯一生产媒体入口；sip-bot 不受影响 | **不因 REGISTER 响应而需要**；入站可靠性需另测 |
| 独立 SIP bot：`pkg/rtc/sipbot` | 每聊天账号一个 UA，向外部 registrar 注册；支持出站和入站呼叫/MESSAGE | sip-bot Pod `18975/udp`，供浏览器 WebRTC-Leg 使用 | 浏览器到 WebRTC-SIP SBC 的媒体腿失去当前唯一生产媒体入口；内置 SIP 不受影响 | **不因 REGISTER 响应而需要**；无 refresh 是额外风险 |

## 2. 两条并行 SIP 路径及其媒体边界

“项目不是 SIP server”在部署角色上是正确的：这里没有对公网提供 registrar 服务，两个子系统都以软电话/UA 的方式注册到外部 registrar。不过它们都包含 UAS 能力，用来接收外部网络发来的 INVITE 或 MESSAGE；“不是 registrar”不等于“从不接收任何 SIP 请求”。

### 2.1 项目内置的用户级 SIP 子系统

```text
浏览器 ── 站点 HTTP/WebSocket 控制 ── 主 serve / pkg/sipregistration
   │                                      │
   └── ICE + DTLS-SRTP，18976/udp ── Pion answerer
                                          │
                                          ├── SIP：每凭据独立 listener，随机端口
                                          └── RTP/RTCP：每媒体会话独立随机端口
                                                     │
                                              外部 registrar / PBX
```

- 浏览器不是外部 PBX 的 SIP client；Go 主服务持有 SIP 凭据、REGISTER、dialog 和 MESSAGE。
- 每次外部通话由主服务创建 Pion answerer，并在浏览器 WebRTC 与外部 RTP 之间转发编码后的媒体。
- 架构和实现见 [user-sip-subsystem.md](user-sip-subsystem.md)、[diago_runtime.go](../pkg/sipregistration/diago_runtime.go)、[media.go](../pkg/sipregistration/media.go)。

### 2.2 独立 `sip-bot`

```text
浏览器 ── 站点 WebSocket 信令 ── 主 serve
   │
   └── ICE + DTLS-SRTP，18975/udp ── 独立 sip-bot Pod
                                          │
                                          ├── SIP：每聊天账号独立 listener，随机端口
                                          └── RTP/RTCP：每媒体会话独立随机端口
                                                     │
                                              外部 registrar / PBX
```

- sip-bot 是 WebRTC 网络与外部 SIP 网络之间的 SBC/B2BUA；它不是内置用户 SIP API 的同义名称。
- 它主动通过集群内 WebSocket 连接主服务，同时作为服务端 WebRTC peer 接受浏览器的 ICE/DTLS 媒体连接。
- 架构和实现见 [sip-bot.md](sip-bot.md)、[sipbot.go](../pkg/rtc/sipbot/sipbot.go)、[account.go](../pkg/rtc/sipbot/account.go)。

### 2.3 三条网络流不能合并判断

| 网络流 | 当前端口策略 | 主要问题 |
| --- | --- | --- |
| 浏览器 ↔ Pion 的 ICE/DTLS-SRTP | 每进程固定 UDPMux，当前同端口 `containerPort`/`hostPort` | 浏览器必须能主动连到公布的公网 host candidate |
| 服务端 UA ↔ registrar/PBX 的 SIP | 每账号 listener，默认/硬编码随机端口 | 响应路由、Contact、后续新请求和 NAT 映射寿命 |
| 服务端 UA ↔ PBX 的 RTP/RTCP | 每媒体会话独立随机端口，与 SIP 和 WebRTC UDPMux 都分开 | SDP 地址、对称 RTP、双向媒体及 NAT/防火墙 |

因此，“SIP 不需要固定端口”不能推出“sip-bot 不需要 `18975`”；“浏览器主动发起 WebRTC”也不能推出“浏览器不需要可连接的服务端入口”。

## 3. 提交历史与现网证据

### 3.1 证据优先级

本次采用以下顺序，避免把遗留文件误当成生产配置：

1. **运行事实**：本机 `kubectl` 读取的 live Deployment、Pod、Service、ConfigMap。
2. **部署意图和历史**：`~/ansible` 的提交与 Chart。
3. **应用默认行为**：当前 Go 代码，用来解释 live 配置未显式填写的字段。
4. 本项目目录下的 `*Config.xml`、示例或遗留本地配置**不作为生效配置依据**。

live sip-bot ConfigMap 只检查了网络相关属性，没有输出凭据或完整配置。其 `transport`、`bindHost`、`bindPort`、`externalHost` 均未显式设置，所以采用第 4.2 节所述代码默认值。主服务和 sip-bot Pod 上的配置 checksum 均与对应 live ConfigMap 的原始字节一致，确认运行 Pod 使用的就是所检查的 ConfigMap 版本。

### 3.2 最近提交回答了什么

| 仓库/提交 | 与本问题的关系 |
| --- | --- |
| `personal-site` `2440f1e`，2026-12-16，`feat: split WebRTC bots and use dual-stack UDPMux` | 三个 bot 拆成独立进程；每个 bot 强制要求固定 UDPMux；主 `serve` 另为用户 SIP answerer 创建 UDPMux；移除旧 ICE server 配置路径 |
| `~/ansible` `905763a`，2026-12-16，`deploy: split personal-site bots and remove coturn` | 新增独立 bot Deployment 和固定同端口 `containerPort`/`hostPort`；主服务也增加 `18976/udp`；删除 coturn |
| `~/ansible` HEAD `0a8e7ce`，2026-12-16 | 是另一工作负载的镜像更新，没有改变 personal-site 端口决策；personal-site 目录最新变更仍是 `905763a` |

历史记录还说明了为什么主服务“也有 SIP 端口”：实现过程中发现内置 `pkg/sipregistration` 会创建自己的 Pion answerer，不能把三个 bot 的 UDPMux 当作全部 WebRTC 服务端，于是给主进程增加独立 `18976`。详见 [session 83](../.ai/memory/sessions/83.md)。

### 3.3 2026-12-19 的 live 集群

| Deployment | 命令 | live UDP containerPort = hostPort | 用途 |
| --- | --- | ---: | --- |
| `personal-site` | `serve` | `18976` | 内置用户 SIP 的浏览器 WebRTC answerer |
| `personal-site-echo-bot` | `bot echo` | `18973` | echo bot WebRTC |
| `personal-site-music-bot` | `bot music` | `18974` | music bot WebRTC |
| `personal-site-sip-bot` | `bot sip` | `18975` | sip-bot WebRTC-Leg |

现网还确认：

- 四个工作负载均为一个 Running Pod、普通 Pod 网络、`hostNetwork=false`，固定在同一节点。
- 两个 SIP 相关容器的端口名都是 `webrtc-udp`，启动参数都是 `--webrtc-udp-mux-listen-address`，不是 SIP 5060 参数。
- namespace 内唯一相关 Service 是主服务 HTTP `18972/TCP`；没有 bot Service、SIP Service、SIP Gateway listener 或额外 5060 映射。
- live 主 ConfigMap 不含 `sipBot` 配置，符合 bot 已拆出主进程的结构；也没有旧 `iceServer` 配置。
- live Gateway listeners 只有既有 HTTP/HTTPS 和另一工作负载的 QUIC/UDP，没有 SIP 或本文 WebRTC UDPMux listener。
- 本次只读检查，没有 apply、delete、scale、rollout 或修改 ConfigMap。
- 本次没有做真实 registrar 的 REGISTER、INVITE、MESSAGE、RTP 或 NAT 超时实验；入站可靠性只给代码与协议层面的条件性结论，不冒充现网呼叫验收。

## 4. 代码中的实际端口和注册行为

### 4.1 内置用户 SIP 子系统

- [diago_runtime.go](../pkg/sipregistration/diago_runtime.go) 明确让每个凭据持有独立 UA/listener，并设置 `BindPort: 0`；没有全局固定 5060/5061。
- listener 的 bind host 由到 registrar 的路由源地址选择；同一 runtime 接收 REGISTER 响应以及入站 INVITE/MESSAGE。
- 默认请求五分钟注册租约，[manager.go](../pkg/sipregistration/manager.go) 在 registrar 实际授予租约的 75% 时刻刷新。若授予完整五分钟，名义刷新间隔是 225 秒，而不是任何 NAT 都保证接受的固定安全值。
- SIP 媒体与 SIP listener 分离。diago 的媒体会话使用随机 RTP/RTCP 端口；内置子系统启用对称 RTP 学习实际远端源地址。
- 浏览器侧则是另一条媒体腿：[main.go](../cmd/server/main.go) 把主进程 UDPMux 通过 `WithUDPMux` 注入服务，[media.go](../pkg/sipregistration/media.go) 用空 ICE server 列表创建 Pion answerer。因此 `18976` 的用途有直接代码依据。

### 4.2 独立 `sip-bot`

- [sipbot.go](../pkg/rtc/sipbot/sipbot.go) 为每个注册聊天账号创建独立 diago UA 和 socket，避免不同用户身份混在同一 Contact 上。
- 代码默认 UDP、路由选择的 bind host、`BindPort=0`。注释还明确建议保持随机端口：多个账号共用一个固定 SIP 端口会发生冲突。
- live ConfigMap 没有覆盖这些网络默认值，也没有配置显式 `externalHost`。
- [account.go](../pkg/rtc/sipbot/account.go) 明确写明：账号建立时 REGISTER，账号结束时 de-REGISTER，**没有 expiry refresh loop**。这既是 registrar 租约风险，也是 NAT 映射保活风险。
- SIP RTP/RTCP 同样由每媒体会话的独立 socket 承载，不使用 `18975`。`18975` 由 [bot.go](../cmd/server/bot.go) 在进程启动时创建为 WebRTC UDPMux，再注入 bot 的 Pion PeerConnection。

## 5. 为什么 SIP 响应不需要固定 hostPort，而入站请求不能想当然

### 5.1 响应路由与后续请求是两张路由表

[RFC 3261 §4](https://datatracker.ietf.org/doc/html/rfc3261#section-4) 对两个头部的概括非常直接：Via 告诉对端把**响应**发到哪里，Contact 告诉对端把**未来的请求**发到哪里。

对 UDP NAT，[RFC 3581 §3–4](https://datatracker.ietf.org/doc/html/rfc3581#section-3) 定义了对称响应路由：client 请求 `rport`，server 在响应 Via 中填回观察到的源 IP/端口，并把响应发往该地址。出站 REGISTER 创建或刷新 NAT 映射后，通常无需预分配 hostPort 就能收到该事务的响应。

项目 vendored diago 还启用了 client NAT 支持，并在 [register_transaction.go](../third_party/diago/register_transaction.go) 中按 UDP REGISTER 响应的 Via `received`/`rport` 更新后续请求使用的 Contact。这解释了为什么当前 UA 模型不是天然要求一个固定 5060。

但 registrar 后续主动发来的新 INVITE/MESSAGE，以及已建立对话中的对端 BYE，并不是 REGISTER 的“响应”。它们需要到达注册的 Contact 或对话目标，因此至少依赖：

1. registrar 实际保存的 Contact 是可达地址，而不是无法路由的 Pod 私网地址；
2. NAT 映射仍然存在，且外部新请求匹配该映射；
3. 对端从 NAT 允许的地址/端口发送；对称 NAT 和多节点 registrar 可能改变这一条件；
4. 节点、防火墙和 CNI 允许该流量到对应 Pod/socket。

RFC 3581 自己也提醒：把 `rport`/`received` 学到的地址用于注册 Contact 存在映射过期、刷新频率、对称 NAT 和服务器集群等脆弱性，见其 [§9.3](https://datatracker.ietf.org/doc/html/rfc3581#section-9.3)。所以“ REGISTER 能成功”和“过一段时间后仍能收到来电”必须分别验证。

### 5.2 “SIP 信令会自动保活 NAT”不是无条件事实

- 只有实际周期发送且间隔小于路径上最短 NAT 映射寿命，才能形成经验上的保活。
- 内置用户 SIP 子系统有刷新，但默认情况下可能在 225 秒才刷新一次；这比某些 UDP NAT 超时更长。
- sip-bot 当前根本没有 REGISTER refresh，不能享受上述推断。即使首次注册成功，NAT 映射或 registrar 租约之后仍可能失效。
- 对 reliable transport（TCP/TLS/WS），连接复用、listener Contact 和 NAT 的规则又不同，不能直接套用 UDP 结论；这些传输的外部互操作也不是本次已验证范围。

### 5.3 SIP 信令保活不等于 RTP 保活

diago 在独立随机端口上创建 RTP 和 RTCP socket；SIP REGISTER 的 UDP 五元组与它们不同。即使 SIP 映射一直存在，也不能据此证明 RTP 入站可达。

如果以后确实需要固定发布 SIP 媒体，必须同时设计：

- SDP 中公布的外部 IP/端口；
- 每路并发媒体的 RTP/RTCP 端口范围和一对一映射；
- 对称 RTP/远端源地址策略；
- 防火墙、超时、重启和多账号/多通话行为。

只增加一个 SIP 信令 `hostPort` 不会自动解决这些问题。

## 6. 为什么现有 WebRTC hostPort 有必要

[udpmux.go](../pkg/rtc/udpmux.go) 在一个固定双栈 UDP socket 上复用进程内所有 Pion PeerConnection，并把配置的公网地址作为 host candidate 发布。代码要求固定非零端口，部署必须提供同端口一对一映射，且不能用会隐藏客户端源地址的 ICE 代理。

在当前没有 STUN/TURN 的模型里：

1. 浏览器拿到服务端公网 host candidate 后主动向它发送 ICE connectivity check；
2. 节点的同端口 hostPort 把报文送到正确 Pod 的 UDPMux；
3. 服务端从认证过的连通性检查学习浏览器实际 prflx 地址并回包；
4. 随后完成 DTLS 和 SRTP。

“浏览器主动发包”只解决浏览器一侧的 NAT；它不能让一个未映射的节点端口自动转发到 Pod。删除 hostPort 后，公布的主机地址和固定端口仍可能出现在 SDP/candidate 中，但报到节点后没有对应 Pod 转发规则。

当前不存在以下隐藏兜底：

- 没有 coturn/TURN relay；
- 没有 STUN 辅助的另一套公网 candidate；
- 没有 ICE Gateway UDP proxy；
- 没有通过 WebSocket 传输媒体的替代实现；
- SIP REGISTER 的 socket 与 WebRTC UDPMux 不共享端口或 NAT 状态。

等价的独立 DNAT 可以在另一种部署设计中替代 hostPort，但现网没有配置这种替代。因此这是“**当前 hostPort 必需**”，不是“任何架构都只能用 hostPort”。

## 7. 明确的后续事项

### 7.1 必须记住：sip-bot 没有 REGISTER refresh

这是用户明确要求记录、后续会处理的事项：

> 不得再把内置 SIP 与 sip-bot 一并描述成“REGISTER 会自动保活 NAT”。内置 SIP 有租约刷新；sip-bot 没有。后续应单独设计并实现 sip-bot 的注册续期/NAT 保活，并同时复核内置 SIP 的刷新间隔是否满足真实路径，而不是仅把旧实现照搬过去。

后续设计至少要验证：

- registrar 授予的 Contact/Expires 租约及摘要认证后的续期；
- NAT 映射寿命与刷新间隔，而非只验证首次 200 OK；
- refresh 失败、重试、重建 UA、进程退出 de-REGISTER；
- refresh 期间入站 INVITE/MESSAGE 和既有 dialog 不中断；
- 多账号仍保持独立 socket/Contact，不能为固定端口把所有账号挤到一个 UA；
- 内置 SIP 与 sip-bot 分别测试，不能用其中一条的通过结果代替另一条。

本次只写调研，不实现该整改。

### 7.2 在考虑新增 SIP hostPort 之前，先取得两类证据

对**内置 SIP**和**sip-bot**分别执行：

1. 在 registrar 侧读取实际注册 Contact，以及 REGISTER 响应 Via 的 `received`/`rport`。
2. 首次注册成功后，等待超过疑似 NAT 超时，再发起入站 INVITE 和 MESSAGE。
3. 对出站呼叫验证对端 BYE 能回来，避免只验证 INVITE 的 200/ACK。
4. 验证双向 RTP/RTCP，而不只看 SIP 呼叫状态。
5. 经过一次 Pod/进程重建后重复测试，观察随机 listener、Contact 和旧 NAT 映射变化。
6. 同时检查浏览器 WebRTC selected candidate pair，确认它仍走对应的 `18975` 或 `18976`，没有把 SIP 成功误当 WebRTC 成功。

如果测试证明入站 Contact/RTP 不可达，再在“可路由 Pod/overlay 地址、明确的一对一 SIP/RTP 映射、专用 SBC/连接复用方案”等方向中做完整设计。届时若决定使用固定端口，就必须明确它属于 SIP 信令还是 RTP，并新增不同名称的端口和配置；**不要改写现有 `webrtc-udp` 的语义，也不要删除它以‘换成 SIP 端口’。**

## 8. 最终决策

- **需要保留：** `18975` 给独立 sip-bot 的 WebRTC-Leg，`18976` 给主进程内置用户 SIP 的 WebRTC answerer；另外 `18973/18974` 继续分别属于 echo/music bot。
- **暂不需要新增：** 面向外部 registrar 的统一 SIP 5060 hostPort，或一个未同时规划 RTP 的孤立 SIP 映射。
- **不能宣称：** 当前两条路径在所有 NAT/registrar 下都拥有可靠入站来电，或都有 REGISTER 自动保活。
- **下一步优先级：** 先处理并验证 sip-bot 的 REGISTER 续期/NAT 保活差异，再基于两条路径各自的真实入站与双向媒体测试决定是否需要新的 SIP 网络入口。
