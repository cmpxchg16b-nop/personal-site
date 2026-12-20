# SIP 与 WebRTC 端口分配调研

日期：2026-12-19

> 后续变更（2026-12-20）：用户级 SIP 子系统已拆成独立的 `sip` 子命令进程
> （见 [用户级 SIP 隧道化设计](user-sip-tunnel-design.md)）。下表中主 `serve`
> 进程的 `18976/udp` 随之迁移到 `sip` 工作负载，主进程不再需要 WebRTC UDP
> 端口；本文其余内容是变更当时的部署事实。

> 再次变更（2026-12-20，sip-bot 嫁接）：sip-bot 不再是第二套 SIP/SBC。`18975`
> 仍可用于它的聊天 WebRTC DataChannel，但不再承载外部通话 RTP；`18976` 所属的
> user-sip 是唯一外部 SIP 浏览器媒体入口。下文关于“两条平行 SIP 路径”、旧 bot
> REGISTER/codec 和分别验收的内容仅为历史记录，当前设计见
> [sip-bot-user-sip-rebase.md](sip-bot-user-sip-rebase.md)。部署以 kubectl 的 live
> 配置为准，不以本地历史 XML 为准。

## 调研问题

项目同时包含内置用户 SIP 子系统和独立 `sip-bot`，二者都作为 UA 注册到外部 registrar。本文决定三个部署问题：

1. SIP 相关 Pod 现有的 `containerPort` / `hostPort` 是否仍有必要；
2. 删除这些端口后，浏览器到 Pion answerer 或 WebRTC-SIP SBC 的 WebRTC-Leg 使用什么连接入口；
3. 是否需要为外部 SIP 信令和 RTP 另外增加固定端口。

## 决策

- **保留 `18975/udp`**：独立 `sip-bot` 的浏览器 WebRTC-Leg。
- **保留 `18976/udp`**：主 `serve` 进程内置用户 SIP 子系统的浏览器 WebRTC answerer。
- **保留 `18973/udp`、`18974/udp`**：分别服务 echo、music bot。
- **暂不新增统一 SIP 5060 `hostPort`**：REGISTER 响应复用每账号 UDP socket 和 NAT 映射；SIP RTP 另有独立 socket，固定 SIP 信令端口覆盖不了媒体。
- **给 `sip-bot` 增加 REGISTER 续期与 NAT 保活**，具体要求见[后续整改](#后续整改sip-bot-的-register-续期与-nat-保活)。

删除 `18975` 或 `18976` 的 `hostPort`，对应浏览器 WebRTC 媒体会失去生产入口。当前浏览器和 Pion 都使用空 ICE server 列表，部署中没有 coturn、STUN/TURN、ICE Gateway UDP proxy 或 WebSocket 媒体通道。

## 当前部署

2026-12-19 通过本机 `kubectl` 读取 live Deployment、Pod、Service、ConfigMap 和 Gateway：

| Deployment | 命令 | UDP `containerPort` = `hostPort` | 承载流量 |
| --- | --- | ---: | --- |
| `personal-site` | `serve` | `18976` | 内置用户 SIP 的 ICE + DTLS-SRTP |
| `personal-site-sip-bot` | `bot sip` | `18975` | sip-bot 的 ICE + DTLS-SRTP |
| `personal-site-echo-bot` | `bot echo` | `18973` | echo bot 的 ICE + DTLS-SRTP |
| `personal-site-music-bot` | `bot music` | `18974` | music bot 的 ICE + DTLS-SRTP |

四个工作负载均为普通 Pod 网络、`hostNetwork=false`、单 Pod、固定在同一节点。两个 SIP 相关端口都命名为 `webrtc-udp`，启动参数为 `--webrtc-udp-mux-listen-address`。集群只通过主服务 HTTP `18972/TCP` Service 提供站点和信令；bot 与 SIP 没有额外 Service/Gateway 发布。

配置事实来自集群：主服务和 sip-bot Pod 的配置 checksum 与对应 live ConfigMap 原始字节一致。live sip-bot ConfigMap 未设置 `transport`、`bindHost`、`bindPort`、`externalHost`，所以采用下述代码默认值。本项目目录中的 `*Config.xml` 和示例文件已退出生产配置链路。

相关提交：

- 应用 `2440f1e`：拆分三个 bot，给每个 bot 和主进程用户 SIP answerer 配置独立 UDPMux。
- IaC `905763a`：拆分为主服务和三个 bot Deployment，配置固定端口，删除 coturn。
- `~/ansible` HEAD `0a8e7ce` 更新另一工作负载；personal-site 的部署仍以 `905763a` 为最新相关变更。

## 两条 SIP 路径

| 项目 | 内置用户 SIP 子系统 | 独立 `sip-bot` |
| --- | --- | --- |
| 代码 | [`pkg/sipregistration`](../pkg/sipregistration) | [`pkg/rtc/sipbot`](../pkg/rtc/sipbot) |
| 运行位置 | 主 `serve` 进程 | `personal-site-sip-bot` Pod |
| 外部 SIP 身份 | 每用户、每凭据一个 UA | 每聊天账号一个 UA |
| 功能 | REGISTER、出站/入站呼叫、MESSAGE、RTP relay | REGISTER、出站/入站呼叫、MESSAGE、RTP relay |
| SIP listener | 每凭据独立，`BindPort: 0` | 每账号独立，默认 `BindPort: 0` |
| SIP 地址 | 到 registrar 的路由源地址 | 到 registrar 的路由源地址 |
| REGISTER | 默认请求五分钟租约，按实际租约的 75% 刷新 | 首次 REGISTER；结束时 de-REGISTER；无 refresh |
| SIP RTP/RTCP | 每媒体会话独立随机端口，对称 RTP 学习远端源地址 | 每媒体会话独立随机端口 |
| 浏览器媒体 | Pion answerer 使用主进程 `18976` UDPMux | WebRTC-Leg 使用 sip-bot `18975` UDPMux |

实现入口：[内置 SIP 架构](user-sip-subsystem.md)、[sip-bot 架构](sip-bot.md)、[主进程 UDPMux 注入](../cmd/server/main.go)、[bot UDPMux 启动](../cmd/server/bot.go)。

## 三类端口各自解决的问题

### 1. 浏览器 WebRTC：固定公网入口

[`UDPMux`](../pkg/rtc/udpmux.go) 让进程内所有 Pion PeerConnection 共享一个固定双栈 UDP socket，并发布配置的公网 host candidate：

1. 浏览器向公网 candidate 的固定端口发送 ICE connectivity check。
2. 同端口 `hostPort` 把报文转给对应 Pod 的 UDPMux。
3. 服务端学习浏览器的 prflx 地址，完成 ICE、DTLS 和 SRTP。

浏览器主动发包建立的是浏览器侧 NAT 映射；服务端仍需可达的 candidate。生产环境的等价入口可以是一对一 DNAT，当前 live 配置使用 `hostPort`。

### 2. SIP 信令：响应与后续请求使用不同路由

UDP 模式下，两条路径都为每个账号监听独立 socket。REGISTER 从该 socket 发出后，事务响应沿 NAT 映射返回；`rport`/`received` 让响应使用 registrar 观察到的源 IP 和端口。依据：[RFC 3261 §4](https://datatracker.ietf.org/doc/html/rfc3261#section-4)、[RFC 3581 §3–4](https://datatracker.ietf.org/doc/html/rfc3581#section-3)。

项目 vendored diago 启用 client NAT，并在 [`register_transaction.go`](../third_party/diago/register_transaction.go) 中根据 UDP REGISTER 响应的 Via 更新后续请求使用的 Contact。

新的入站 INVITE、MESSAGE 和对端 BYE 使用 Contact 或对话路由。稳定接收这些请求需要：

- registrar 保存的 Contact 能从 PBX 路由到当前 UA；
- NAT 映射在注册租约和呼叫期间保持有效；
- PBX 的发送地址/端口符合 NAT 映射和防火墙策略。

RFC 3581 [§9.3](https://datatracker.ietf.org/doc/html/rfc3581#section-9.3) 列出了映射超时、对称 NAT 和 registrar 集群对 Contact 地址学习的影响。对应的现网验收和配置分支见[变更前的验收顺序](#变更前的验收顺序)。

### 3. SIP RTP：独立媒体端口

diago 为每路媒体创建独立 RTP/RTCP socket，端口与 SIP listener、WebRTC UDPMux 均不同。固定发布外部 SIP 媒体时，需要同步设计 SDP 外部地址、RTP/RTCP 端口范围、一对一映射、对称 RTP 和防火墙；统一 SIP 5060 映射只覆盖信令。

## 后续整改：sip-bot 的 REGISTER 续期与 NAT 保活

[`sip-bot` 的 `account.go`](../pkg/rtc/sipbot/account.go) 当前只在账号建立时 REGISTER、结束时 de-REGISTER。给它增加租约感知刷新和 NAT 保活，并保持每账号独立 UA/socket/Contact。

内置用户 SIP 已在 [`manager.go`](../pkg/sipregistration/manager.go) 中按实际租约的 75% 刷新；五分钟租约对应 225 秒。若实测 NAT UDP 映射寿命短于刷新间隔，缩短保活间隔。

实现后的验收标准：

- registrar 在摘要认证后的 REGISTER 中保存正确 Contact 和到期时间。
- 刷新间隔小于 registrar 租约和实测 NAT 映射寿命。
- 空闲超过原 NAT 超时后，入站 INVITE、MESSAGE 仍到达原账号。
- 刷新期间既有呼叫和对端 BYE 保持正常。
- 刷新失败按退避重试；重建 UA 后重新注册新 listener 的 Contact。
- 多账号刷新不共享端口，不串用 Contact 或凭据。
- 内置 SIP 与 sip-bot 分别跑同一组验收。

## 变更前的验收顺序

对内置 SIP 和 sip-bot 各执行一遍：

1. **检查浏览器 selected candidate pair。** 目标应是 sip-bot `18975` 或内置 SIP `18976`。若未连接，修复公网 candidate、`hostPort` 和节点防火墙。
2. **在 registrar 侧抓取 REGISTER。** 记录认证后 Contact、Via `received`/`rport` 和租约。若 Contact 是 PBX 无法路由的 Pod 地址，配置可路由地址或显式 SIP 外部映射。
3. **跨过 NAT 空闲超时后发起入站 INVITE 和 MESSAGE。** 若首次注册后能收、空闲后失败，先修复刷新/保活；若首次注册后即失败，先修复 Contact 和路由。
4. **从本站发起出站呼叫，再由对端发送 BYE。** 若 BYE 丢失，检查对话 Contact 和 NAT 映射。
5. **检查双向 RTP/RTCP。** 若 SIP 已建立而媒体异常，修复 SDP 地址、RTP/RTCP 映射和对称 RTP 配置。
6. **重建 Pod 后重复第 2–5 步。** 若 registrar 仍指向旧 listener，修复重注册和外部地址发布。

若 PBX 要求固定 Contact，或完成续期后随机端口映射仍无法承接 PBX 入站请求，则新增独立的 SIP 信令与 RTP 配置和端口名称；现有 `webrtc-udp` 继续专供浏览器 WebRTC。
