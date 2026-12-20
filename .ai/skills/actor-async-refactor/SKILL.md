---
name: actor-async-refactor
description: >-
  用 actor/service channel 重构复杂异步状态与锁协议，并系统排查 data race、偶发超时、
  启动/关闭竞态和资源生命周期问题。遇到 mutex 过多、锁顺序复杂、worker 回调重入、
  flaky race 测试、actor goroutine、AOR/代次预留、Close 卡死、取消后资源过早关闭、
  listener 已绑定但尚不可用、延迟 completion 丢失响应，或用户要求减少锁、单线程持有状态、
  多轮 race 稳定通过时使用。
---

# Actor 异步重构与排障

## 核心认识

重构的目标不是减少 `Lock()` 的数量，而是让每份可变状态只有一个明确所有者。
actor 是唯一写入者，service channel 是唯一操作入口；网络 I/O、外部回调和等待
必须在 actor 外执行。把锁换成 channel 但仍让多个 goroutine 直接改共享字段，不算完成。

排障时把问题分开：生产状态机错误、异步资源尚未就绪、测试时序错误、端口/候选资源竞争、
测试环境自身的数据竞态。`-race` 没有报告 data race，不代表异步逻辑正确；它只能证明
本次执行没有检测到特定内存访问冲突。

## 执行顺序

### 1. 先保存可复现基线

1. 阅读 CI 日志和最近提交，记录准确的测试名、断言、堆栈和运行参数。
2. 用聚焦用例加 `-race` 和 `-count=N` 复现，保存修复前结果；单次通过不能推翻已有失败。
3. 扩大复现前先看完整输出：data-race 堆栈、断言超时、重复 bind、提前关闭、事件顺序错误
   要分别处理，不能统一当成“flaky”。
4. 检查测试夹具是否也在读写共享状态。测试日志 buffer、内部 map、监听器和 channel 的
   并发访问同样会触发 race。

### 2. 画出所有权，而不是锁层级

列出每张 map、每个指针、代次/版本号、取消函数、完成 channel 和关闭标志，标明：

- 谁创建、读取、修改和销毁；
- 哪些回调会重入；
- 哪些操作会等待网络或另一个 goroutine；
- 哪些旧代次事件可能晚到。

将需要共同保持一致的状态放进同一个 actor。返回值使用不可变快照；运行时租约同时核对
对象身份和代次，避免旧 listener/旧 worker 获得新代次状态。

### 3. 定义 service-channel 协议

每个同步请求都有明确的 result 和容量为 1 的 reply channel。异步完成消息必须携带原始
reply（或等价 token）以及 current/revision 等代次信息；只携带“已完成”会丢失调用方或误清
新代次状态。

请求发送和响应接收都要处理 actor 已退出：输入 channel 不随意 close，避免 late sender panic。
actorDone 与最终回复可能同时就绪时，在 actorDone 分支再非阻塞读取一次 buffered reply。

至少区分这些消息：

- 查询与不可变快照；
- begin mutation / finish mutation；
- worker install / publish / clear；
- service install / detach；
- close begin / resources done / lifecycle done。

### 4. actor 内只做快速状态转移

禁止在 actor 内执行 REGISTER、INVITE、MESSAGE、DNS、bridge 调用、等待 worker、等待外部
锁或阻塞式 shutdown。生命周期 goroutine 在 actor 外取消并等待，然后通过 channel 回报完成。

冲突身份使用 actor 持有的 reservation 和 pending 队列，不再用哈希锁桶。begin 时原子预留，
finish 时按 key/token 条件释放并重新检查 closed/current/revision。等待后的第二次操作要基于
最新快照继承配置；已经删除的同 ID 操作按原语义立即返回 NotFound，不做无意义等待。

### 5. Close 是一个协议，不是一个布尔值

按以下顺序验证关闭路径：

1. 原子标记 closed，移除可见路由，使当前代次失效。
2. 回答或拒绝 pending；已开始的 Update/Delete 仍能向 actor 发送完成消息。
3. 在 actor 外关闭 service 和运行时，保持 detach/completion 消息可进入，避免自我等待。
4. 先取消所有 worker，再逐个等待；不能让第一个阻塞注销阻止后续 worker 收到取消。
5. 等 resource cleanup 与 active lifecycle 都结束，再回复 Close 并退出 actor。

并发/重复 Close 必须得到一致结果。不要直接在 `sync.Once.Do` 中调用会重入 actor 的阻塞逻辑。

### 6. 分离 setup 取消与运行期取消

factory 可以接收 setup context，但成功交付 runtime 前要解除联动。否则 Delete/Close 一取消
worker，listener 就会先于 de-REGISTER/BYE 等优雅清理被关闭。

`context.AfterFunc` 的 stop 函数要在每条返回路径释放，成功路径还要按所有权语义显式 detach；
不要只在成功路径解注册，失败重试会积累回调。

“已创建”不等于“可使用”。检查启动信号的准确含义：socket bind 成功、listener 加入连接池、
事务可以复用连接、WebRTC candidate 可用是不同阶段。首个事务必须等到其实际依赖就绪，
不能仅凭日志中的 `Listening` 或 `Network ready` 抢跑。

### 7. 用确定性测试代替 sleep

- 用 channel handshake 证明命令已进入 pending、worker 已开始注销、Close 已回答请求。
- 不在释放资源前假设另一个 goroutine 已经排队；测试 actor 时可直接按顺序注入命令。
- 短超时用例从公开事件取得 ID/状态，不依赖已被正常清理的内部对象。
- 端口测试要覆盖跨协议独立命名空间、部分绑定清理和冲突后的整对重试，避免只重试同一端口。
- 网络媒体测试固定候选范围；local-only 路径明确允许 loopback、排除其他接口并关闭 mDNS。

多轮验证按层次进行：聚焦失败路径、完整相关包、相关集成/e2e、CI 等价命令和 vet。
记录实际运行次数及每次失败，不能把较早代码快照的通过结果写成最终结果。

## 最小审查清单

完成后逐项确认：

- [ ] actor 外没有直接读写其 map、entry、closed、reservation 或 worker handles。
- [ ] actor 内没有网络 I/O、外部回调或等待。
- [ ] 每个调用恰好收到一次回复，异步 completion 带有原始 reply 和代次。
- [ ] pending 在成功、冲突、删除、关闭和 stale completion 下都不会泄漏。
- [ ] Close 先取消全部 worker，再等待，并允许 completion/detach 继续入队。
- [ ] setup 失败和成功都释放回调；运行期取消不会提前关闭优雅清理所需资源。
- [ ] listener 的实际依赖已就绪，不只是 socket 已 bind。
- [ ] 测试没有 sleep 推断、共享日志竞态或已清理对象依赖。
- [ ] 最终代码上重复 race、整包测试、CI 和 vet 均实际执行并通过。
- [ ] 设计文档写清所有权、消息、关闭、验证范围和剩余测试盲点。

## 本次案例提炼

- 丢失原始 reply 会让正常 Update/Delete 永久阻塞；channel 化后首先要验证响应路径，而不仅是状态路径。
- 多条目生命周期锁会让一个阻塞注销阻止其他 worker 被取消；关闭必须从全局快照取消全部 worker。
- setup context 直接作为 listener 生命周期会在注销前关 socket；交付前必须 detach。
- `ListenReady` 只表示 bind 完成，listener 尚未入池时首个 REGISTER/INVITE 会重复 bind；需要等待真实可复用状态。
- UDP 与 TCP 的相同端口号互不占位；DNS 成对绑定要清理失败的一半并重试新组合。
- 默认收集所有网卡与 mDNS 会把本地媒体测试拖入大量无效候选对；local-only 测试应固定 loopback。
- 测试 helper 的时序假设也会失败；修测试语义，不用延长 sleep 掩盖。

项目实现与验证记录见 [SIP registration actor 设计](../../../docs/sip-registration-actor-design.md)。
