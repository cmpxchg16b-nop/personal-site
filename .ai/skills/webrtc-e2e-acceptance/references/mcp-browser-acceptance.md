# 通过 MCP/Playwright 的真实浏览器验收

本模式验证真实浏览器里的用户操作、WebRTC API、权限、UI 和展示。测试可以由 MCP 驱动，
但拨号、SDP、ICE、媒体采集、状态变化和挂断必须来自页面自身实现。

## 1. 启动当前代码的真实拓扑

以本仓库的 sip-bot/user-sip fixture 为例。先读当前测试，因为环境变量和组件会随实现演进。

### 1.1 前端开发服务器

需要调试当前前端时使用 dev server，不要每次修改都静态重建：

```sh
cd web/site
npm run dev -- --hostname 127.0.0.1 --port 3000
```

用受管理的 background job 启动并记录 job id。项目既有 rewrites 默认把 `/api/*` 代理到
`http://localhost:8080`；因此 fixture 主进程也必须监听该地址，或者使用当前项目支持的代理
配置。**代理目标和 fixture 地址不一致时，先修拓扑，不进入业务验收。**

### 1.2 主进程、user-sip、sip-bot 和 PBX

```sh
mkdir -p /tmp/personal-site-webrtc-acceptance
PERSONAL_SITE_BROWSER_FIXTURE=/tmp/personal-site-webrtc-acceptance \
PERSONAL_SITE_BROWSER_FIXTURE_ADDR=127.0.0.1:8080 \
PERSONAL_SITE_BROWSER_FIXTURE_ALLOWED_ORIGIN=http://127.0.0.1:3000 \
PERSONAL_SITE_BROWSER_FIXTURE_SIP_BOT=1 \
PERSONAL_SITE_BROWSER_FIXTURE_PUBLIC_IP=127.0.0.1 \
go test -v ./e2e -run TestUserSipBrowserFixture -count=1
```

该测试是长驻 fixture，不是一次性断言。等日志出现 `browser fixture ready`，再读取
`/tmp/personal-site-webrtc-acceptance/fixture.json`，获取：

- `baseURL`：主进程实际地址；
- `control`：loopback PBX 的控制/观察 API；
- `pbxServer`：注册命令要使用的 host:port；
- `publicIP`：user-sip 当前发布的媒体地址。

若浏览器不在同一网络命名空间，`PUBLIC_IP` 必须改成浏览器实际可达地址；不能为了通过而把
媒体 candidate 指向一个错误地址。生产配置只从 live 来源获取，不能从本地历史 XML 猜。

## 2. 用 MCP 驱动实际页面

工具名以当前 Playwright MCP 会话为准。标准顺序：

1. `browser_navigate` 打开 `http://127.0.0.1:3000/chat`。
2. `browser_snapshot` 读取真实可访问性树；后续点击使用最新 snapshot 的 ref。
3. 若尚未登录且配置了登录选项，通过实际登录 UI 操作。测试 fixture 没有配置登录选项时，
   可使用当前 visitor 登录端点：
   `/api/login/visitor?redirect_if_succeed=/chat`。这是建立测试会话，不是绕过产品权限检查。
4. 等成员列表出现 sipbot，选中与 bot 的会话，等聊天 peer 状态为 Connected。
5. 使用真实消息输入框发送命令；等待实际新回复，不调用 React 内部方法。

示例：

```text
/register 1001@<fixture.pbxServer> secret
/list-registrations
/call 2002
```

- 注册回复应是“已保存/当前状态”，随后用列表或 PBX 观察确认 registered。
- `/call` 应自动打开/更新当前外部呼叫，不需要用户再手动打开拨号对话框。
- 若命令有 caller 选择，分别覆盖默认和 `--from` 精确选择；从列表读取真实 registration ID/AOR。
- 检查 ringing/answering/accepted 以及最终 terminal；空状态、重复状态或错误提示也是产品问题。

## 3. 权限与媒体来源

### 3.1 优先使用浏览器已有能力

先尝试正常权限和 fake media device。授予权限只解决授权，不会创造不存在的设备。若日志显示
`0 audio input devices` 或 `NotFoundError`，记录这是宿主设备条件，再选择下面的合成媒体方案。

### 3.2 合成音频轨道

无音频设备时，可以在**测试页面内**注入合成 MediaStream。它使用浏览器自己的
AudioContext/oscillator 产生真实 WebRTC 音频轨，不修改产品代码：

```js
await page.evaluate(() => {
  const media = navigator.mediaDevices;
  media.enumerateDevices = async () => [{
    deviceId: "synthetic-mic",
    groupId: "synthetic",
    kind: "audioinput",
    label: "Synthetic microphone",
    toJSON() { return {}; },
  }];
  media.getUserMedia = async (constraints) => {
    if (!constraints || !constraints.audio) {
      throw new Error("This fixture provides audio only");
    }
    const context = new AudioContext();
    await context.resume();
    const oscillator = context.createOscillator();
    const destination = context.createMediaStreamDestination();
    oscillator.frequency.value = 440;
    oscillator.connect(destination);
    oscillator.start();
    const stream = destination.stream;
    window.__sipTestAudio = { context, oscillator, stream };
    return stream;
  };
});
```

可通过 MCP 的受控代码执行工具注入。它只在当前测试页面使用，不写入仓库。结果必须记为
“**合成音频轨道 + 真实浏览器 WebRTC**”，不得声称验证了物理麦克风或 OS 设备栈。

视频测试同理可使用浏览器 fake device/合成 canvas track；需要单独记录权限、轨道和画面帧证据。
不要为了消除权限错误而删除产品的媒体启动检查。

## 4. 媒体和 SIP 证据必须闭环

通话到 accepted 后继续等待一段有界时间，然后同时检查：

1. **页面**：仍处于 In call，媒体区域/拨号盘按能力可用，无新增产品控制台错误。
2. **PBX**：`/state` 中该 outbound call 的 `rtpIn`、`rtpOut` 均持续增长，且未提前 ended。
3. **呼叫状态**：user-sip/页面/聊天中的 callId 一致；没有 ringing 后无原因消失。
4. **浏览器日志**：没有 ICE/DTLS、SDP、权限或 DataChannel 的新错误。区分此前已修复拓扑产生的旧日志。
5. **必要时**：通过页面评估或调试接口观察当前 RTCPeerConnection 的 connectionState、ICE selected
   pair 和 track/RTP 统计；不要读取或记录 SDP 密钥、认证凭据、SDES key。

一次实际记录的格式：

```text
callId=…; UI=In call; PBX outbound ended=false; rtpIn=719; rtpOut=719; new console errors=0
```

媒体断言使用“数量达到阈值并继续增长”或前后样本差，不能仅凭一个静态计数截图。

## 5. DTMF、MESSAGE 与来电

按本次范围选择：

- **DTMF**：通过真实 DialPad 点击一个键；bot 呼叫应走 browser→bot→user-sip 一次。PBX 必须实际
  观察到对应 event code/END，不能只看到按钮变色。
- **出站 MESSAGE**：在外部 SIP 会话中发送正文；检查 PBX 实际收到、页面真实 sent、ID 关联。
- **入站 MESSAGE**：通过 PBX control 发送，检查浏览器历史与 bot 聊天（若订阅）各自收到。
- **入站呼叫**：通过 PBX control 向注册 Contact 发 INVITE；浏览器实际振铃，接听/拒接/多 tab 竞争
  按产品要求验证；sip-bot 不应生成另一通内部电话。

## 6. 正常挂断与清理

1. 在 Phone/当前通话界面选择目标 call。
2. 通过真实 `End the call`/拒接按钮操作。
3. 检查 UI 变为 Call ended、PBX BYE/ended、双方 RTP 停止、媒体轨道和拨号盘清理。
4. 若测试注销，执行精确 `/unregister <registration>`，并在 PBX 观察该 Contact 的 de-REGISTER；
   其余注册不受影响。
5. 保存需要的截图、控制台和 PBX 状态后，调用 `browser_close`。
6. 停止 fixture job、dev server 和本次额外进程；读取它们的最终输出。没有管理到 job id 的进程
   不得通过模糊 pkill 清理。

## 7. 失败归因示例

| 现象 | 先检查 | 动作 |
| --- | --- | --- |
| WS handshake 失败 | dev 代理目标、fixture 地址、Origin | 对齐真实拓扑后重新打开页面 |
| No viable login options | fixture 的登录配置/当前会话 | 配置 UI 登录项，或使用明确的 visitor fixture 端点 |
| accepted 后立即 ended | 控制台设备/ICE/媒体错误 | 区分宿主无设备与产品状态机；需要时注入合成轨道重跑 |
| accepted 但无 RTP | selected candidate、publicIP、PT、relay | 查实际媒体和路由，不延长 accepted 等待 |
| 很多空白聊天状态 | 事件是否只有 ICE 而无 state | 修产品事件过滤，并加 ICE-only 回归 |
| 第一次命令无回复 | DataChannel/peer 初始握手 | 用 `/help` 做有界探通；持久丢帧再查产品 |

每次修复后重跑同一浏览器场景，并补可自动化的最小回归。真实浏览器结果与 Go UA e2e 分别记录，
不把任何一个冒充另一个。
