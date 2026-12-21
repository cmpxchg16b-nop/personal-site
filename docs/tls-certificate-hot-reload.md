# TLS 服务证书热更新设计

日期：2026-12-21。状态：已实现并通过聚焦、race、e2e、全量测试和独立审查。

## 1. 目标与范围

`serve` 使用 cert-manager 等外部控制器维护的 PEM 证书时，证书续期不应要求重启
Pod。热更新必须同时覆盖：

- `--webtransport-addr` 开启的 WebTransport / HTTP/3 / QUIC UDP listener；
- `--https` 开启的 TCP HTTPS listener。

不改变 WebTransport 应用协议、认证、Origin、路由或 UDP 部署方式。证书仍然由
WebTransport Pod 终结；该功能不把 QUIC/TLS 终结转移到 Gateway。纯 HTTP 模式不需要
证书，也不启动更新循环。

客户端信任不在本次范围内：生产环境仍应让 ACME 证书包含公开 WT 域名并由浏览器信任。
使用短期自签证书 hash 的开发配置仍需自行同步 hash；续期不会改变已有 QUIC 连接的
信任状态。

## 2. 当前问题

原实现启动时调用一次 `tls.LoadX509KeyPair`，把结果写入
`tls.Config.Certificates`。HTTP 和 HTTP/3 后续只是 Clone 这个配置。cert-manager 更新
Secret、kubelet 更新 projected volume 后，进程内的证书仍旧不变。

因此需要区分两个自动化阶段：

1. cert-manager 自动续期并更新 Secret；
2. 服务进程加载新证书并用于后续握手。

本设计补齐第二阶段，同时保留“初始证书无效则拒绝启动”的现有行为。

## 3. 方案

### 3.1 不可变快照与无锁握手

新增进程内 certificate reloader。每次从配置的 cert/key 路径读取完整的证书对，使用
`tls.LoadX509KeyPair` 完成解析和公私钥匹配校验，然后把不可变快照存入
`atomic.Pointer`。是否读取 PEM 由跨平台的 `os.Stat` 元数据判断：记录证书和私钥
各自的 `ModTime` 与大小，二者都未变化时不读取文件内容。初始加载也保存这份元数据。

`tls.Config` 不再保存静态 `Certificates`，而是通过 `GetCertificate` 返回当前快照。
Go HTTP、HTTP/2、HTTP/3 和 QUIC 都经过这一标准 TLS 回调；Clone 会保留回调，因此两个
listener 使用同一个证书来源。握手路径没有互斥锁，也不执行文件 I/O。

元数据在读取前取得。若文件在读取后被替换，下一次 stat 会看到不同的元数据并再次加载，
不会把尚未读取的新版本误记为已知版本。发布前先完成全部读取和校验，所以握手只能看到
旧快照或新快照，不会看到半次更新。元数据相同但内容被原地替换且刻意保留时间戳和大小的
情况不属于可检测更新；cert-manager 和 Kubernetes Secret 的正常续期会生成新的元数据。

### 3.2 定期读取而非依赖 leaf 文件通知

默认每 30 秒检查一次。该间隔远小于 ACME 证书通常预留的续期窗口，且两个小型 PEM
文件的读取成本可忽略。

Kubernetes Secret volume 通过版本目录、符号链接和原子 rename 切换 `..data`。监听
`tls.crt` leaf 文件容易绑定旧 inode，监听父目录又需要处理 watcher 重建和溢出。定期
重新解析权威路径不依赖特定事件序列，也兼容普通文件、符号链接、direct write 和网络
文件系统。

如果写入方不是原子的，某次读取可能看到不匹配或截断的证书对。本次更新失败并保留
旧快照，下一周期会自然重试，不需要额外修复逻辑。

### 3.3 生命周期和错误策略

- 启动时同步加载第一张证书；缺失、损坏或 key 不匹配仍返回启动错误。
- 后台循环由 `serveCtx` 控制。`ServeCmd.Run` 退出时取消并等待循环结束，不遗留 watcher
  或后台更新工作。
- 后续更新失败不终止 listener，不改变当前证书。相同错误不重复刷日志；新错误或恢复
  时记录，成功换证也记录。日志只包含路径和解析错误，不包含 PEM 或私钥内容。
- 已建立的 TLS/QUIC 连接不重新握手，继续运行；新握手使用新证书。换证本身不断开
  WebTransport 或 HTTPS 连接。

不引入动态多证书/SNI 选择、ACME 客户端或 Secret 跨 namespace 复制。这些继续由部署层
负责。

## 4. 部署

cert-manager 的 `Certificate.spec.secretName` 指向包含 `tls.crt`/`tls.key` 的 Secret。
Pod 与该 Secret 必须同 namespace；Gateway 的 `ReferenceGrant` 不改变 Pod 的 Secret
挂载规则。可直接复用现有 Secret，也可用同一个 ACME issuer 在应用 namespace 创建新的
Certificate。

```yaml
containers:
  - name: server
    args:
      - serve
      - --addr=:8080
      - --webtransport-addr=:9443
      - --tls-cert-file=/etc/webtransport-tls/tls.crt
      - --tls-key-file=/etc/webtransport-tls/tls.key
    volumeMounts:
      - name: webtransport-tls
        mountPath: /etc/webtransport-tls
        readOnly: true
volumes:
  - name: webtransport-tls
    secret:
      secretName: webtransport-tls
```

证书 SAN 必须匹配 `NEXT_PUBLIC_SS_WEBTRANSPORT_URL` 的公开主机名。只部署 WT 时不需要
`--https`；TCP 可继续由 Gateway 终结。若同时设置 `--https`，同一张热更新证书也用于
TCP 服务。

端到端生效延迟包括 cert-manager 更新 Secret、kubelet 同步 projected volume，以及最多
30 秒的进程轮询间隔。热更新只保证无需重启，不承诺 Secret 写入同一瞬间完成换证。

## 5. 验证计划

1. 单元测试初始元数据记录、未变化时跳过、合法替换、损坏 PEM、mismatched key 和失败
   后的旧证书保留；用证书序列号区分版本，并显式设置跨平台可比较的修改时间。
2. 确认后台循环无需重启即可根据元数据发布新证书，取消 context 后退出；实现和测试均不
   依赖平台特有 inode、文件通知或 symlink API。
3. 建立真实 TCP HTTPS 握手，续期前后的新连接分别看到旧、新证书。
4. 建立真实 HTTP/3/QUIC 握手，续期前后的新 QUIC 连接分别看到旧、新证书，并确认已有
   QUIC 连接不被换证关闭。
5. 在 race 下并发执行握手和替换，运行 `cmd/server` 聚焦测试、相关 WebTransport e2e、
   全量 Go 测试和静态检查；实际结果与未覆盖项写回 session 98。

## 6. 实现与验证结果

- 实现位于 `cmd/server/certificate_reload.go`，由 `configureServeTLS` 和 `ServeCmd.Run`
  接入；没有新增第三方依赖或命令行参数。
- 测试位于 `cmd/server/certificate_reload_test.go`，覆盖初始元数据、两个路径的
  metadata-only 更新、损坏/不匹配 PEM、恢复、HTTPS/QUIC 新握手、已有 QUIC 连接和
  context 退出。
- `go test -race ./cmd/server -count=1`、真实进程 WebTransport e2e、
  `go test ./... -count=1`、`go vet ./...` 和 `go build ./cmd/server` 均实际通过。
  最终全量验证在专门创建、启用 IPv6 的临时 user-defined Docker bridge 中完成，网络已删除。
- 默认 Docker bridge 曾因没有可用 IPv6 候选而使既有 RTC UDP mux 双栈测试失败；该失败
  在未改 RTC 代码的情况下重复出现，并在 IPv6 可用网络中通过，不是本次 TLS 回归。
- 独立审查没有发现可确认缺陷，并额外通过 Windows/amd64、Darwin/amd64 测试交叉编译。

未运行非 Linux 平台的运行时测试、真实 cert-manager 集群续期或真实 projected-Secret
符号链接切换。文件系统竞态由“读取前记录元数据”的算法保证，但没有注入调度点的专门
交错测试。相同 mtime 和大小的人工内容替换仍按设计无法检测。
