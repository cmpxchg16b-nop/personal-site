# 浏览器信令连接器 Worker 与 WebTransport 适配设计

日期：2026-12-21。状态：已实现、评审并完成自动化/e2e/真实浏览器验证；结果与限制见 session 97。

## 1. 目标、范围与既有约束

本次改造有五项目标：

1. 浏览器真实信令连接只能由 Dedicated Web Worker（下称“信令连接器”）持有，
   主线程通过显式方法使用它，不接触 WebSocket/WebTransport 的实现差异。
2. 主线程提交给连接器的信令再封装一层；每个被连接器接受的 submission 都必须以
   专用 ACK 或 NACK 结束。线上 `SignallingEvent` 字段、语义和 JSON 形状不变。
3. 优先使用 2026 年 WebTransport API；不支持或初次建连失败时回退 WebSocket。
4. Go 后端提供真正的 WebTransport over HTTP/3（QUIC/UDP）端点，并继续提供
   `/api/ss/ws`。
5. 主线程与连接器之间采用有界、有序、会过期的输出队列，不承诺任意时刻都能发送。

不改 SDP/ICE、呼叫、SIP tunnel、完整 EPAddr/linkId、TTL/ICMP、ARP、CAM、DHCP
snooping 或注册/roaming 协议。既有设计和术语见
[信令服务](signalling-server.md)、[传输矩阵](signalling-transports.md)、
[重连](webrtc-reconnect.md) 与 [IP 对齐](signalling-ip-alignment.md)。

## 2. 调查结论与决策过程

### 2.1 当前代码的事实

- `SSProxy` 是业务门面：验证首帧 hello，保存权威 endpoint/provider，执行收件过滤、
  TTL/ICMP、early-c2c 重放和读端 fan-out；主线程多个 `WritableStream` 汇入一个 socket。
- React `SSProxyProvider` 拥有断线后的替换和 2 秒失败重试；peer output 只有在 roaming
  注册成功后才迁移到新 proxy。若 Worker 也自动重连，就会绕开这个注册门禁。
- 旧 `sendNow()` 能同步捕获 `WebSocket.send()` 异常。跨 Worker 后只能同步完成
  `postMessage()`，真实结果必然异步，因此正常业务写必须等待 ACK/NACK；pagehide/bye
  等只能定义为 best-effort。
- 当前后端是明文 HTTP，Switch/Provider 与 WS 生命周期已有 actor 边界。WebTransport
  不是给现有 HTTP Handler 换一个路由即可：它需要 TLS 和 UDP 上的 HTTP/3 listener。

### 2.2 官方资料（实际查阅）

1. [MDN WebTransport API](https://developer.mozilla.org/en-US/docs/Web/API/WebTransport_API)
   与 [MDN 构造器](https://developer.mozilla.org/en-US/docs/Web/API/WebTransport/WebTransport)：
   2026 年 3 月起核心 API 为 Baseline newly available；只在安全上下文开放，并支持
   Web Worker。构造器使用 `https:` URL；工程上显式携带端口。`ready`/`closed` 分别覆盖
   建连和关闭；2026 字典还包括 `headers`、`protocols`、`responseHeaders`、
   `supportsReliableOnly` 等较新能力，不能把核心 Baseline 当成所有子能力都同版可用。
2. [W3C WebTransport Editor's Draft](https://w3c.github.io/webtransport/)：
   API 暴露到 Window/Worker；可靠 stream 是**无消息边界的字节序列**，多次 write 可以
   合并、一次 write 可以拆分。datagram 保留边界但可丢失、乱序、不重传。
   `serverCertificateHashes` 校验 leaf DER 的 SHA-256；证书总有效期不超过两周，
   互操作算法包含 ECDSA P-256，且不能与 pooling 同时使用。
3. [IETF WebTransport over HTTP/3 draft-17](https://datatracker.ietf.org/doc/html/draft-ietf-webtrans-http3/)：
   截至本次调查仍是 Internet-Draft，不是 RFC；浏览器通过带 Origin 的 Extended CONNECT
   建 session。服务端必须检查 Origin。draft-17 与实现所用 draft-16 的差异不能靠猜，
   必须做目标浏览器互操作测试。
4. [RFC 9114](https://www.rfc-editor.org/rfc/rfc9114.html)：HTTP/3 使用 QUIC/UDP，
   ALPN 为 `h3`；证书和 Origin 的 HTTP 安全语义仍然适用。
5. [quic-go：WebTransport 服务端](https://quic-go.net/docs/webtransport/server/) 与
   [HTTP/3 服务端](https://quic-go.net/docs/http3/server/)：官方入口是
   `webtransport.Server{H3:*http3.Server}`，在认证后的 HTTP Handler 中调用 `Upgrade`，
   由 WebTransport server 驱动 HTTP/3/QUIC，而不是只挂一个普通 HTTP 路由。
6. [webtransport-go v0.12.0](https://github.com/quic-go/webtransport-go/tree/v0.12.0)
   实现 draft-16，`go.mod` 要求 Go 1.25，选用 quic-go v0.61.0。调查时最新 v0.14.0
   要求 Go 1.26；本仓库和 CI 固定 Go 1.25，因此选择 **v0.12.0 是最新兼容版本**，
   不把宿主机升级到另一套 toolchain 作为本次改造前提。

### 2.3 被否决或暂缓的方案

- **datagram 传信令**：否决。SDP、注册和 call dialog 需要可靠有序投递。
- **每条消息一条 stream**：否决。跨 stream 没有应用顺序保证，且增加开流成本。
- **直接把每次 `write()` 当一帧**：否决。标准明确不保留这个边界。
- **Worker 自动重连并跨连接重放**：否决。它会绕开现有 roaming 注册门禁，并制造
  两套重连状态机及重复业务帧。
- **WebTransport over HTTP/2 作为唯一回退**：不采用。当前 Go 实现不提供该绑定，
  浏览器子能力也不一致；回退目标是既有独立 WebSocket。
- **主线程无 Worker 的进程内直连兜底**：否决。这样会让不支持 Worker 的环境悄悄绕过
  本次封装边界；失败应显式呈现。只有 WebTransport 可以回退 WebSocket。
- **长期 JWT 放 WT URL query**：否决，避免凭据进入 URL/日志。认证方案见第 7 节。

## 3. 分层与所有权

```text
React / negotiator / SIP adapters
              │  SignallingEvent（不识别的 Worker 协议）
              ▼
主线程 SSProxy
  provider/TTL 默认值、JSON.stringify、hello、过滤、TTL/ICMP、early-c2c、fan-out
              │  connector protocol：connect/send(frame)/close
              ▼
主线程 WorkerClient
  commandId、expiresAt、pending Promise、ACK/NACK 关联
              │  postMessage
              ▼
Dedicated Worker
  校验并解封 frame；单连接 FIFO；上限/过期；只拥有真实物理连接
       ┌──────┴──────┐
       ▼             ▼
WebTransport      WebSocket
一条可靠双向流    一个文本消息一个 frame
长度前缀 + JSON   原始 JSON
       └──────┬──────┘
              ▼
Go 认证/票据 → 每连接 Port → 同一个 Switch / Provider
```

每次 `connectSSProxy()` 尝试有独立 Worker 和独立 `connectionId`；singleton 与 standalone
连接不共享 Worker。Worker 只处理原始文本帧，不解析注册、SDP、opaque 或身份字段。
入站原始文本回主线程后，仍由 `SSProxy` 只解析一次；ACK/NACK 永不进入 SS read stream。

## 4. 主线程 ↔ Worker 协议

协议标识固定为 `personal-site.ss.connector/v1`。所有消息都带 `connectionId`，旧 Worker
或旧连接的迟到结果不能影响新连接。`commandId` 与业务 `msgId` 完全独立，因为同一业务事件
可以在替换连接上重试。

### 4.1 显式方法及消息

```text
WorkerClient.connect(url, options)
  → {protocol, op:"connect", connectionId, webSocketUrl, webTransport}
WorkerClient.send(frame, expiresAt)
  → {protocol, op:"send", connectionId, commandId, frame, expiresAt}
WorkerClient.close()
  → {protocol, op:"close", connectionId}
```

其中 `frame` 是主线程已经序列化好的原始 `SignallingEvent` JSON **字符串**。Worker 解封后
只把这个字符串交给 WS；WT 则把它编码为 UTF-8 后写入长度帧。绝不发送整个 submission。

Worker 通知：

```text
{op:"open",       connectionId, transport:"webtransport"|"websocket"}
{op:"frame",      connectionId, frame}
{op:"openError",  connectionId, message}
{op:"close",      connectionId, message}
{op:"ack",        connectionId, commandId, transport}
{op:"nack",       connectionId, commandId, code, message, permanent}
```

ACK 示例：

```json
{"protocol":"personal-site.ss.connector/v1","op":"ack",
 "connectionId":"connection-1","commandId":"command-9","transport":"webtransport"}
```

NACK 示例：

```json
{"protocol":"personal-site.ss.connector/v1","op":"nack",
 "connectionId":"connection-1","commandId":"command-10","code":"expired",
 "message":"submission expired before transport write","permanent":true}
```

`send()` 返回的 Promise 由 ACK resolve、NACK reject。重复、未知、错误 connectionId 的结果
只被忽略，不得 settle 其他 command。Worker error/messageerror/主动关闭必须清理全部 pending；
若 Worker 已崩溃，主线程 adapter 以等价的 `worker-lost` NACK 错误拒绝剩余 Promise。

### 4.2 ACK/NACK 的保证范围

- WebSocket ACK：`WebSocket.send(frame)` 已同步返回且未抛错。
- WebTransport ACK：该帧的 `WritableStreamDefaultWriter.write()` Promise 已 resolve。
- 两者都只表示**本地底层传输接受了写**，不表示 Go 已读取、Provider 已处理、对端已收到，
  更不是端到端 exactly-once。服务端业务应答仍使用原有 `inReplyTo`。
- NACK 表示该 submission 未获得上述 ACK；网络竞态下不能反推出“对端一定没收到”。跨连接
  是否重试继续由现有 peer/negotiator 语义决定。

NACK 分类：

| code | permanent | 含义与上层动作 |
| --- | --- | --- |
| `invalid` / `duplicate` | true | 本地协议或调用错误，本次提交不发送 |
| `queue-full` | true | 64 项硬上限，本次提交被拒绝 |
| `expired` | true | 到期永久丢弃，本次提交不得在 peer 队列继续重试 |
| `connecting-failed` / `closed` | false | 当前物理连接不可用，可由现有 reconnect/peer 队列重试 |
| `write-failed` | false | 当前写失败并关闭该物理连接 |
| `worker-lost` | false | Worker 无法回应时由主线程 adapter 清理 |

## 5. 有序队列、过期和关闭

- 每个 Worker 只有一个串行 pump；尤其 WT 写必须逐条 `await`，不能只写 async message
  handler 就假设不会 overtaking。
- 队列含等待连接和等待底层写的 submission，最多 **64** 项；新项在满员时立即 NACK，
  不覆盖旧 SDP/ICE。
- 主线程在 `postMessage` 前写入绝对 `expiresAt = Date.now()+5000`。Worker 在入队、出队及
  等待写时都检查它。过期项返回 permanent NACK；若队首写已阻塞到过期，关闭当前物理连接，
  不允许后续帧越过它。
- opener 接受 `AbortSignal`：超时或主动 close 会立即中止 ticket fetch、关闭已 ready 但仍在
  等待首条流的 WT session；不能只关闭未来 late-return 的 connection。被放弃 attempt 的
  frame/close handler 同时失效，迟到结果仍有一次幂等 close 兜底。
- 连接尚未 ready、WT 正在回退 WS 时，未过期项可以等待；两种初次建连都失败后统一 NACK。
  Worker 不在断线后自行自动重连，也不跨 connectionId 保存业务帧。
- 正常 `close` 在消息顺序上位于此前 send 之后，并给已入队写最多 **250ms** 的收尾机会；
  超时或物理错误则 NACK 剩余项。主线程的逻辑 destroyed/ondisconnect 仍立即执行，不能
  在 close 后立刻 `terminate()` 而吞掉已提交结果。
- `sendNow()` 保留“当前 task 内同步 postMessage”的 best-effort 用途；其结果仍异步。
  `SipTunnel.send/request` 等正常业务路径改为等待 ACK/NACK，不能把 post 成功当成发送成功。
- 空帧或超过 1 MiB 的 WT 输入是 permanent `invalid`，不发送也不关闭健康 session；真正写
  失败才关闭物理连接。这样可重试分类不会把同一超大帧带到新连接永久堵头。
- peer output 遇到 permanent NACK 时移除并拒绝该 submission；遇到可重试 NACK 时维持原有
  FIFO/roaming 重试策略。此处不重试 permanent NACK 是对“到期即永久丢失”的明确实现。
  但底层 `WritableStream` 的 write rejection 会把整条流永久置为 errored：因此 direct
  `output.write`（call/重传）仍收到 NACK，而 negotiator 的长期 stream 只记录最终丢弃并
  保持可写，防止一个过期 candidate 毒化所有后续 SDP/ICE。

## 6. WebTransport 帧与回退

### 6.1 应用协议和帧

端点为 `/api/ss/wt`，应用协议名为 `personal-site.signalling/v1`。支持 `protocols` 的
浏览器在构造器中提供它，Go server 同样声明；对不支持该新字典字段但可建立核心 WT 的
浏览器，不额外制造旧版兼容分支。服务端要求实际选中该应用协议，否则关闭 session，
由初次建连失败逻辑回退 WS。

每个 session 由客户端创建一条长生命周期双向 stream。双向使用同一格式：

```text
0               1               2               3
+---------------+---------------+---------------+---------------+
| JSON UTF-8 payload length, uint32 big-endian                   |
+---------------+---------------+---------------+---------------+
| exactly one original SignallingEvent JSON payload ...           |
```

 payload 上限 1 MiB。空帧、超限、截断头/体或非法 UTF-8 按帧协议错误关闭该 session；
合法帧但 JSON 无效仍沿用现有 WS 的“丢弃 malformed event”规则。writer 由单 goroutine/
单 pump 独占，Go 写带 deadline 并处理 short write。WebSocket 线上格式不变，不增加长度头。

### 6.2 选择与回退

1. 无 `WebTransport`、非安全上下文或没有可用 HTTPS WT URL：直接 WebSocket。
2. 默认同源 HTTPS/WSS 地址把 `/api/ss/ws` 映射到 `/api/ss/wt` 并显式写端口。
   `NEXT_PUBLIC_SS_WEBTRANSPORT_URL` 可覆盖为独立公开 HTTPS 地址。
3. WT 初次建连（ticket、ready、开第一条流）失败或有界超时：关闭失败 session，仅回退一次
   WebSocket。已进入 hello/业务阶段后发生 close，不并行建立 WS；交给现有 React reconnect，
   防止双连接同时写。
4. 回退 WebSocket 使用原 URL；HTTP 页面仍使用 `ws:`，HTTPS 页面使用 `wss:`。WT 的证书
   hash 不会被错误套用到 WSS。
5. `open.transport` 仅用于诊断/测试，React 和业务消费者不据此分支。

短期自签证书的 `NEXT_PUBLIC_SS_WEBTRANSPORT_CERTIFICATE_HASHES` 是 JSON 字符串数组，
每项为 leaf DER SHA-256 的 base64；Worker 解码为 `Uint8Array` 后使用
`serverCertificateHashes: [{algorithm:"sha-256",value}]`。生产正常路径应使用 Web PKI，
不设置 hash。hash 选项固定 `allowPooling:false`。

## 7. WT 握手认证与 Origin

当前 W3C 构造器的 credentials mode 为 `omit`，且 `Cookie` 属于 forbidden request header；
不能照搬 WS 的“浏览器自动带会话 Cookie”假设。2026 `headers` 可传 `Authorization`，但它是
比核心 API 更新的子能力。

因此新增：

```text
POST /api/ss/wt/ticket       现有 JWT/Cookie 中间件保护，Worker fetch 获取一次性 ticket
CONNECT /api/ss/wt           Authorization: Bearer <ticket>，成功后立即消费，不可重放
```

- ticket 是 256-bit 随机不透明值，**30 秒**有效、一次性、绑定 subject/session/username/email；
  不写 localStorage，不写 URL，不记录值。
- ticket 状态由单个 actor goroutine 独占；Issue/Redeem 是 request/reply，操作时在 actor 内
  清理过期项并设置全局 4096、每 session 8 项上限。Redeem 的原子校验和删除在同一 actor
  操作中完成。
- `/api/ss/wt` 在普通 JWT whitelist 中仅跳过长期 JWT 解析，并非公开匿名端点；它必须完成
  ticket 赎回和 Origin 检查后才 Upgrade。ticket 端点不在 whitelist。
- 不支持 `headers` 的浏览器会忽略该字典字段并收到 401，随后按第 6 节回退 WS；这是明确
  的能力回退，不增加 URL token 兼容方案。
- WS 与 WT 使用同一个 `CheckOriginAllowing(allowedOrigins)`。浏览器 Origin 必须验证；无
  Origin 仅保留给受认证的非浏览器 Go 测试/客户端。普通 CORS 响应头不能代替这项检查。

## 8. Go 服务端与部署

`WebTransportSSHandler` 复用 WS handler 内的通用 client hub、同一个 Switch 和 Provider。
每个 WT session 生成全新的 `linkId`，入站仍执行同样的身份/username/identity-channel/
`fromUserId` 盖章；hello 仍是该连接的第一帧。慢 Port 的关闭走同一通用 cleanup 接口，
不能只清理 WebSocket 类型。

新增 `serve` 参数：

| 参数 | 作用 |
| --- | --- |
| `--webtransport-addr` | 非空时监听该 UDP 地址并提供 WT/HTTP3；可与 `--addr` 同端口 |
| `--tls-cert-file` / `--tls-key-file` | WT 必需证书对，也可供 HTTPS TCP 使用 |
| `--https` | 让现有 `--addr` 的 TCP 服务使用 HTTPS；缺省仍兼容原明文 HTTP |

WT listener 用 `http3.ConfigureTLSConfig`、`webtransport.Server.Upgrade` 和独立 UDP socket。
HTTP 与 HTTP/3 任一 listener 失败都终止本次 serve；shutdown 同时关闭两者和 client hub。
HTTPS health probe 使用相同 scheme，并把配置的证书加入 probe 的信任池以支持回环自签测试。
证书文件由 `serve` 按文件元数据定期检查和热更新，HTTP/3 与可选 HTTPS 共用最新证书；
cert-manager Secret 挂载和续期语义见 [TLS 服务证书热更新](tls-certificate-hot-reload.md)。

共享日志中间件包装 `http.ResponseWriter` 时必须显式保留 http3 的
`Settingser`/`HTTPStreamer` 能力，否则 `Upgrade` 无法取得设置和 HTTP stream。本实现转发
这些接口并加真实进程回归，没有为 WT 绕过认证、日志或跟踪中间件。

部署必须开放/转发对应 **UDP** 端口。只支持 HTTP/1.1 或普通 WS 的反代不会自动获得
WebTransport；反向代理若不终止/转发 Extended CONNECT 和 HTTP/3，应让浏览器直连该端点。
独立公开地址由 `NEXT_PUBLIC_SS_WEBTRANSPORT_URL` 配置。核心 WT 与 Go draft 版本有互操作
边界，升级依赖或浏览器目标后必须重跑真实浏览器测试。

## 9. 验证计划与完成门槛

1. **前端单元/协议**：Worker 消息校验、解封后线上帧完全一致、ACK resolve、各类 NACK、
   duplicate/stale 隔离、FIFO、64 上限、5 秒过期、close 清理、WT 分片/合并/short read、
   无 WT/建连失败回退；现有 proxy/React/peer/SIP 测试不得靠删除断言变绿。
2. **Go 单元/集成**：ticket 认证/过期/一次性/上限、Origin、WT 首帧 hello、身份盖章、
   长度帧边界和超限、WS/WT 共用注册与 relay、慢 Port 和 shutdown；相关包跑 race。
3. **真实进程 e2e**：自签 P-256 回环证书，webtransport-go client 实际经 QUIC/HTTP3
   完成 ticket、CONNECT、注册、ARP/c2c 和断开；同测试检查线上没有 connector envelope。
4. **模拟 WebRTC UA**：运行现有真实多进程 Go UA，执行真实 SDP/ICE/DTLS-SRTP/RTP，
   并重复关键信令/呼叫用例；不能用一个布尔值伪造媒体成功。
5. **浏览器 MCP**：真实页面和真实打包 Worker。一次以回环短期自签证书实际连接
   `webtransport`，完成注册、成员发现、DataChannel、呼叫/媒体和挂断；另一次禁用/阻断
   WT 验证 WebSocket 回退。保存 console/network/UI/RTP 证据并清理 fixture/dev server/browser。
6. **全量**：`go test ./...`、Go vet/build、前端 ESLint/TypeScript/Vitest/Next build、
   `git diff --check`。实际结果、偶发失败、环境限制和未覆盖项写入 session 97；不以较早
   快照的绿色结果替代最终结果。
