# 卡拉OK歌词效果设计与实现

桌面播放器式的悬浮歌词：一到两行，贴在视口底部，文字随歌曲进度**连续**着色（一个字符可以停在任意比例，比如 37%，而不是按整字跳变）。本文说明数据模型、模块划分、时间同步、渲染方式、交互与测试验收。

代码位置：

- 数据、音频、链路、演示会话：`web/site/src/api/karaoke/`
- 组件与 hooks：`web/site/src/components/karaoke/`
- 演示页：`web/site/src/app/karaoke-demo/page.tsx`（`?lyrics=<url>` 可加载私用歌词文件）

## 1. 总体架构

```mermaid
graph LR
    subgraph SENDER["发送端（模拟音乐源）"]
        AS["audio/AudioSource<br/>播放音轨数据，给出精确位置"]
        PUB["data/LyricsPublisher<br/>记录、分批、时钟"]
    end

    subgraph LINK["link / KaraokePeer（WebRTC）"]
        TRACK["音轨（Opus）"]
        DC["DataChannel karaoke-lyrics<br/>有序、可靠"]
    end

    subgraph RECEIVER["接收端"]
        SINK["audio/AudioSink<br/>AudioContext 播放、分析器"]
        CLOCK["audio/PlaybackClock<br/>发送端位置 − 音频延迟"]
        SUB["data/LyricsSubscriber → KaraokeStore<br/>校验、记录、时钟同步"]
        SINK -->|"now()"| CLOCK
        SUB -->|"play / pause / sync"| CLOCK
        CLOCK -->|"time()"| SUB
    end

    subgraph UI["components/karaoke"]
        PLAYER["KaraokeLyricsPlayer"]
        LYRICS["KaraokeLyrics<br/>lines + time"]
        PLAYER --> LYRICS
    end

    AS -->|"MediaStreamTrack"| TRACK
    TRACK --> SINK
    PUB -->|"NDJSON 文本"| DC
    DC --> SUB
    SUB -->|"KaraokeSource：snapshot + time"| PLAYER
```

### 1.1 模块与端口

| 模块 | 目录 | 职责 | 对外端口 |
| --- | --- | --- | --- |
| 数据 | `api/karaoke/data` | 歌词记录模型、NDJSON 帧化与校验、进度/提示点/舞台的纯函数、发布与订阅、接收端存储 | `LyricsChannel`（与传输层之间）、`PlaybackClock`（与音频模块之间）、`KaraokeSource`（与 UI 之间） |
| 音频 | `api/karaoke/audio` | 发送端把音轨数据播进 `MediaStreamTrack`；接收端用 `AudioContext` 播放收到的音轨；**播放时钟** | `AudioSource`、`AudioSink`、`PlaybackClock`（实现数据模块的端口） |
| 链路 | `api/karaoke/link` | `RTCPeerConnection` 的信令、DataChannel、音轨收发与入站统计 | `KaraokeSignal`、`lyricsChannelOf`、`addAudioSender`、`onAudioTrack`、`inboundAudioStats` |
| 演示 | `api/karaoke/demo` | 把两端接在一起：模拟发送端、接收端、回环会话、演示歌曲 | `LoopbackKaraokeSession`、`DemoSong` |
| 组件 | `components/karaoke` | 纯渲染组件、跟随数据源的播放器、位置/锁定、演示面板 | `KaraokeLyrics`、`KaraokeLyricsPlayer`、`useKaraokeTime`、`useKaraokePosition`、`useLoopbackKaraoke` |

三个端口把模块隔开，数据模块不知道 WebRTC、AudioContext 或 React 的存在，组件不知道数据从哪来：

- `LyricsChannel`：`isOpen`、`send(text)`、`onOpen/onClose/onMessage`。实现可以是 DataChannel、测试替身、WebSocket 或文件读取。
- `PlaybackClock`：`time()`、`play(at)`、`pause(at)`、`stop()`、`sync(at, delay)`、`setLatency(seconds)`。数据模块只调用它。
- `KaraokeSource`：`subscribe`、`getSnapshot`、`time()`。组件只读它。

### 1.2 接收端存储与渲染的分工

`KaraokeStore` 的快照（`status`、`song`、`lines`）只在结构变化时换新对象；**播放时间不在快照里**，它每帧都在变，通过 `time()` 读取。`useSyncExternalStore` 订阅快照，帧循环只读时间。

## 2. 歌词数据模型

歌词以 NDJSON 流动：一行一条记录，一个 DataChannel 消息可以装多条。帧化器按流处理，一条记录被拆在两个消息里也能拼回来；超过 64 KiB 还没结束的残片会被丢弃并计数。

### 2.1 记录类型

| `type` | 字段 | 含义 |
| --- | --- | --- |
| `song` | `id`, `title?`, `duration?` | 开始一首新歌，接收端丢弃之前缓存的歌词 |
| `line` | `id`, `start`, `text`, `anchors[{t,p}]`（至少一个）, `cue?` | 一行歌词及其时间锚点 |
| `transport` | `state: playing\|paused\|stopped`, `at` | 传输状态变化及媒体位置 |
| `clock` | `at` | 发送端当前位置（播放中每 0.5 s 一条） |
| `ping` | `id`, `t` | 接收端发给发送端，请它立刻回声；`t` 是接收端自己的单调时间 |
| `pong` | `id`, `t`, `at` | 回声，带回发送端的媒体位置 |

时间（`t`、`start`、`at`、`out`）是歌曲媒体时钟上的秒；位置 `p` 是从行首数起的字素簇序号，**浮点**：2 表示两个字唱完，2.5 表示第三个字唱了一半，2.37 表示第三个字唱了 37%。

### 2.2 着色进度

一条线的着色进度 `lineProgress(line, time)` 是分段线性的：经过 `(start, 0)` 和各个锚点 `(t, p)`；`start` 之前为 0，最后一个锚点之后停在它的位置（所以最后一个锚点没覆盖到的尾部标点不会被着色）。锚点可以在任意字素位置，一个字内部可以有多个锚点。函数夹在 `[0, 字素数]` 内。

`text` 按字素簇拆分（`Intl.Segmenter`，不支持时退回码点），模型和渲染共用同一套拆分，所以"位置 2.5"在两端是同一件事。

### 2.3 起始提示（三个点）

`cue: { at, out: [t3, t2] }` 描述行首左侧的三个点：

- `at`：三个点出现。
- `out[0]`：最右边的点（紧贴文字）消失；`out[1]`：中间的点消失。两者各自在消失时刻前 0.18 s 开始淡出，**正好在 `out` 时刻到 0**。
- 剩下的最左边的点从 `out[1]` 起在实心与空心之间呼吸（周期 0.6 s：实心 → 半个周期后空心 → 一个周期后实心），并在最后半个周期内淡出，**正好在 `start`（第一个字开始着色）时消失**。
- 点消失后仍占位，文字不会跳动。

以参考时间线为例（`at = t0`，`out = [t0+1, t0+2]`，`start = t0+3.2`）：

```mermaid
timeline
    title 起始提示的参考时间线
    t0 : 三个实心点出现
    t0 + 1s : 最右点消失
    t0 + 2s : 中间点消失 : 末点开始呼吸
    t0 + 2.3s : 空心
    t0 + 2.6s : 实心
    t0 + 2.9s : 空心 : 开始淡出
    t0 + 3.2s : 末点消失 : 首字开始着色
```

### 2.4 校验

到达的每条记录都是不可信输入，`parseRecord` 逐字段校验并返回拒绝原因，不合格的记录不进入模型：

- 时间必须是非负有限数；`line.anchors` 非空，`t`、`p` 都不回退，`p` 在 `[0, 字素数]` 内。
- `cue` 必须满足 `at < start`、`at ≤ out[0] ≤ out[1] ≤ start`。
- 未知类型、非法 JSON、过长记录一律拒绝。

### 2.5 分批与歌词文件

`createLyricsDocument` 把行按 2、1、3、3… 条分批；发送端在某一批的第一行进入"还有 8 秒开唱"的范围时发出该批，所以接收端总是提前拿到即将上场的行。带 `cue` 的行同时成为可跳转的标记（前奏、副歌），跳转点比点出现早 1 秒，方便从头看提示。

演示页的 `?lyrics=<url>` 加载一个 JSON 文件（`{id?, title?, lines: [{id?, text, start, cue?, anchors}]}`，上限 2 MiB，只允许 http(s) 或相对地址）。每一行都走与线上记录相同的校验；文件里的行随后变成 `line` 记录，和其他记录一样经 NDJSON 到达接收端。

**版权歌词不入库。** 有版权的歌词只放在本机的 `web/site/public/karaoke-private/`（已被 `.gitignore` 忽略），通过 URL 加载；仓库、文档和会话记录里不出现歌词文本或歌名。验收用了两份私用样本：中文样本 39 行、每段副歌前有起始提示；英文样本 32 行、按词锚定（长词着色更久）。没有样本时页面使用内置的原创演示曲（6 行，占位歌词）。

## 3. 音频模块与精确时间

### 3.1 播放

- 发送端 `AudioSource`：把 `AudioTrackData`（22.05 kHz 单声道采样）放进 `AudioBuffer`，经 `MediaStreamAudioDestinationNode` 变成 `MediaStreamTrack`，用 `replaceTrack` 接到已协商好的 sendonly 收发器上（不重新协商）。位置 = 缓冲偏移 + `AudioContext.currentTime` 的推进。
- 接收端 `AudioSink`：把收到的音轨接进 `AudioContext`（`latencyHint: "interactive"`），分析器在增益之前（静音时电平表仍显示收到的信号）。`AudioContext` 延迟创建：首次用户手势时，或音轨到达时页面已经有过交互。Chrome 只有 Web Audio 拉流时不会解码 WebRTC 音频（chromium issue 40094084），所以另有一个静音的 `<audio>` 元素拉着同一条流。
- 演示歌曲的音轨由 `createSong` 生成：按歌词锚点生成确定性的五声音阶旋律（每行一个低音，每个提示四个铃声），用分片的纯 JavaScript 合成（`OfflineAudioContext` 渲染五分钟的曲子要近一分钟，被实测否决）。

### 3.2 播放时钟

`PlaybackClock` 是"歌曲现在在哪"的唯一来源，接收端用它画歌词：

- 运行中：`senderTime = base + (now() − anchor)`，其中 `now()` 是接收端 `AudioSink` 的单调时间——`AudioContext` 在跑时用它的时钟（声音就是在它上面渲染的），否则用系统时钟，切换时连续。
- 绘制位置 = `senderTime − 音频延迟`。延迟 = 入站统计里的抖动缓冲延迟 + `AudioContext` 的输出延迟，每秒更新一次。减掉它，着色才能和**听到的**声音对齐，而不是抢在声音前面。

### 3.3 与发送端同步

发送端是权威：每次传输变化和每 0.5 s 的 `clock` 记录都告诉接收端歌曲在哪；两次记录之间接收端自己外推，从不等待网络。

```mermaid
sequenceDiagram
    participant S as 发送端 LyricsPublisher
    participant R as 接收端 LyricsSubscriber + PlaybackClock
    S->>R: transport playing @ at
    Note over R: 时钟锚在 at（此时单向延迟估计为 0）
    R->>S: ping (id, t)
    S-->>R: pong (id, t, at)
    Note over R: 往返 = now − t；第 3 次回声起，单向延迟 = 最短往返的一半
    loop 播放中，每 0.5 s
        S-->>R: clock @ at
        Note over R: 取最近 2 s 里最不迟到的一条<br/>偏差 > 5 ms 追赶 35%，≥ 50 ms 直接对齐
    end
    loop 播放中，每 1 s
        R->>S: ping (id, t)
        S-->>R: pong (id, t, at)
    end
    Note over R: 每秒读入站统计：绘制位置 = 发送端位置 −（抖动缓冲 + 输出延迟）
```

一条记录可能因为与时钟无关的原因迟到（主线程忙、重传），而迟到的记录总是让接收端显得"更靠前"。所以 `sync(at, delay)` 这样做：

1. 把这条记录折算成"它认为 `base` 应该是多少"：`mark = at − (now − anchor)`（不含延迟估计）。
2. 在最近 2 秒的记录里取**最大的 mark**——也就是**最不迟到**的那条，受干扰最少。
3. 误差 = 最大 mark + 延迟估计 − 当前 `base`。误差超过 5 ms 死区就按 35% 的比例平滑追赶（不跳变）；误差达到 50 ms 说明不是抖动，直接对齐并清空窗口。
4. 传输状态变化（播放/暂停/停止）会清空窗口。

延迟估计来自 ping/pong：接收端每秒发一个 `ping`，发送端立刻回 `pong`；单向延迟 = 最近 16 次往返里最短一次的一半。前 3 次回声不采信（启动阶段的回声偏慢）。`transport: playing` 到达时，接收端把时钟锚在 `at + 单向延迟`。

实测（回环、页面同时在渲染）：启动瞬间接收端落后几十毫秒（第一条传输记录本身的送达延迟），约 1 秒后收敛；此后每秒的平均偏差在几毫秒以内（本机多数在 ±3 ms 内，最大约 7.5 ms）。持续渲染时，接收端会比发送端"落后"若干毫秒——这是主线程排队造成的记录送达延迟中没有被最短往返覆盖的部分，属于已知偏差，远小于可察觉的阈值。

### 3.4 演示里的跳转

演示页的"跳到某时刻"以**接收端时钟**（也就是着色所依据的时间）为准：会话把目标时间加上当前音频延迟后交给发送端，这样暂停后歌词时钟正好停在所填的时间上。播放条显示的也是接收端时钟。

## 4. 渲染

### 4.1 受控纯组件

`KaraokeLyrics` 是 `(lines, time)` 的纯函数：没有 store、没有时钟、没有网络、没有 state、没有 effect、没有动画帧。给它任何时间，它就画出那一刻的歌。这也是"精确控制时间"的方式：页面或测试决定 `time`，组件只负责画。

渲染时由三个纯函数推导：

- `karaokeStage(lines, time, maxLines)`：台上有哪些行——当前行、它后面的预览行，以及刚被换下、正在淡出的那一行。每行带 `since`（它在当前角色里待了多久）。
- `lineProgress(line, time)`：这一行着色到哪。
- `cueDotStates(line, time)`：三个点的不透明度与实心程度。

### 4.2 连续着色

每个字素是一个 `inline-block`，带一个 CSS 变量 `--karaoke-p`：这个字**自身宽度**的百分之多少已着色（`clamp(progress − i, 0, 1)`）。字由两层组成：

- 元素本身是描边层：透明填充 + 居中的文字描边，`paint-order: stroke fill` 让描边先画，填充后画。
- `::after` 是填充层：同一个字形，`background-clip: text` 的渐变在 `--karaoke-p` 处硬切——左边是已唱颜色，右边是未唱颜色。切点可以落在字内任何位置。

每帧的工作只是改几个自定义属性，不触发布局。

两个坑（都是在浏览器验收里发现的）：

- `-webkit-text-stroke` **会被 `::after` 继承**。填充层如果带着描边，就把自己的填充盖掉了。填充层必须显式写 `text-stroke: 0 transparent`。
- 描边默认画在填充**之上**，粗体字上 3 px 的描边足以把填充完全遮住。`paint-order: stroke fill` 解决这一点。

### 4.3 换行与退场

所有行都按完整尺寸排在同一个网格单元里，角色只做变换，所以预览行升为当前行时不会重排。入场、退场、预览出现都是 `since` 的函数：动画用 `animation-delay: calc(var(--karaoke-since) * -1s)` 从"已经过了多久"的位置开始播。于是同一个时刻的画面，无论它是播出来的还是跳过去的，都一样；中途挂载的行也直接画在半途。

```mermaid
stateDiagram-v2
    [*] --> next: 上一行登场
    next --> current: 它的 activateAt 到了
    current --> previous: 下一行登场
    previous --> [*]: since ≥ 退场时长
```

`prefers-reduced-motion` 下不做位移与淡入淡出。

### 4.4 跟随数据源

`KaraokeLyricsPlayer` 把活的 `KaraokeSource` 接到受控组件上：快照给行与开关状态，`useKaraokeTime` 给时间。后者是一个外部 store：值是"最近一帧读到的时钟"，帧循环放在 `subscribe` 里，所以只在有订阅者时运行，退订即取消；暂停和停止时没有循环，时钟读一次，并在快照变化时（暂停中跳转）再读。

## 5. 位置、拖动、锁定

- 默认位置是常见播放器的样子：水平居中，距底边 7vh；`positioning` 可选 `fixed`（默认，相对视口）或 `absolute`（相对包含块）。
- 除文字外整块透明且不接收指针：`pointer-events: none`，没有背景，页面在它下面照常可点。
- 未锁定时文字本身是拖动把手（指针捕获，拖出文字范围也跟手），方向键微调 10 px（Shift 为 1 px），越界会被拉回视口内。
- 锁定后文字也不接收指针，整块完全穿透。
- 右上角的"复位""锁定"按钮只在指针悬停在歌词上（或键盘聚焦）时出现；锁定时按钮仍在 Tab 顺序里，可以用键盘解锁。
- 位置偏移和锁定状态记在 `localStorage` 的 `karaoke-lyrics:placement`（`{x, y, locked}`），下次打开从原处开始；窗口变小后会拉回可见范围。`storageKey: null` 可关闭记忆。

`useKaraokePosition` 是唯一有自己状态的 hook；`KaraokeLyrics` 只接收 `offset` 和一组事件处理函数。

## 6. 演示页

`/karaoke-demo`：一个页面里的回环 WebRTC 对。

- 传输控制：播放、暂停、停止、进度条、跳转（前奏/副歌标记、输入秒数）、静音、挂载/卸载歌词、一行/两行、锁定。
- 诊断面板：连接/通道/传输/音频状态、歌词时钟与发送端时钟、时钟偏差、延迟估计、电平与音高（与旋律期望值比对）、收发包与记录计数。
- 记录日志：最近 60 条穿过 DataChannel 的 NDJSON 记录及被拒绝的原因。
- 状态由 `useLoopbackKaraoke` 持有：会话在第一个订阅者到来时创建并启动，最后一个订阅者离开时销毁。

## 7. React 实践与 Strict Mode

- 资源跟着订阅走：回环会话、帧循环、轮询定时器、ResizeObserver、事件监听都在订阅/ effect 里创建，在退订/清理里释放。Strict Mode 的"挂载 → 卸载 → 再挂载"因此会销毁第一个会话再建第二个；反复挂载/卸载也不会留下连接、AudioContext 或定时器。
- 没有"在 effect 里 setState"：需要从外部世界同步状态的地方都用 `useSyncExternalStore`（会话快照、帧时间、轮询值、位置 hook 的根节点）。
- 异步续延都重新检查"是否已销毁"（信令、协商、音轨渲染、统计轮询）。
- 演示面板里与位置无关的部分用 `memo` 分开，位置轮询只重渲染位置与进度条。

## 8. 测试与验收

### 8.1 自动化测试（vitest）

`npx vitest run`：50 个文件、543 个用例全部通过；`tsc --noEmit` 与 `eslint` 无错误。覆盖：

- 纯函数：进度、提示点、舞台、NDJSON 帧化与校验、文档分批、歌词文件。
- 时钟：追赶、死区、对齐、最不迟到样本、窗口过期、延迟扣除。
- 发布/订阅/存储：记录顺序、ping/pong、重发、暂停中跳转、通道关闭。
- 音频与链路：发送端播放与定位、接收端播放与分析器读数、信令顺序、DataChannel。
- 回环会话：协商、传输、跳转（落到接收端时钟）、销毁。
- 组件：受控组件在任意时间的 DOM、播放器、位置/锁定/持久化、Strict Mode 下会话的创建与销毁。
- 浮点比较一律用容差（`toBeCloseTo` 或 `expect.closeTo`），不做精确相等。

构建：`docker build --target web-build .`（Node 22，`npm ci` + `next build` + 静态导出）通过，`/karaoke-demo` 作为静态页面导出。

### 8.2 浏览器验收（MCP 浏览器 + 注入脚本）

脚本在页面加载前注入，读取 WebRTC / AudioContext / 定时器的实例，并在页面内读取会话状态与 DOM。验收脚本未入库，本次会话的副本在 `web/site/node_modules/.cache/karaoke-acceptance/`（该目录被 git 忽略，`npm ci` 会清掉它）。

1. **静态逐帧**（暂停后跳到指定时刻）：中文样本 22 帧、英文样本 23 帧全部通过。每帧把 DOM 里的 `--karaoke-p` 和提示点状态，与"按数据模型定义独立重写"的期望值比较；另在 4 倍像素密度下逐像素量了首字在 0%、25%、37%、50%、75%、100% 时的黄/白分界，与期望位置相差不超过 1 个设备像素。
2. **实时播放**：用 CDP screencast 抓下浏览器呈现的每一帧及其交换时间戳，量出每帧里正在着色的字的像素分界，与"该帧之前最近几个动画帧所画的内容"比较。
   - 372 帧中 348 帧进入比较，2560 项字符检查全部通过，276 项提示点检查全部通过。
   - 像素与模型的分界差：中位数 −0.04 px，95 分位 +0.76 px。
   - 画面内容比其交换时刻早：动画帧开始后中位数 13.7 ms 呈现（95 分位 31 ms）；内容比最新的动画帧旧中位数 5.6 ms（95 分位 22 ms）。
   - DOM 里的填充值与模型的最大偏差 0.13%；帧末 DOM 时间落后时钟中位数 9 ms（95 分位 21 ms）。
   - 时钟：启动约 1 秒后偏差收敛到几毫秒以内；音高 158/158 与旋律期望一致。
3. **传输**：16 项全部通过（空闲、播放、暂停保持、继续、播放中跳转、停止、重播、暂停中跳转、停止后跳转、歌曲自然结束）。
4. **交互**：30 项全部通过（默认位置、悬停才出现的按钮、拖动、键盘、越界拉回、复位、刷新后保持、锁定及其保持、锁定时点击穿透、键盘解锁、一行/两行、卸载/重新挂载）。
5. **生命周期**：14 项全部通过。Strict Mode 下页面建立两个会话，第一个的连接全部关闭；歌词层反复卸载/挂载 5 次、连续快速切换 10 次，会话不受影响，帧循环数量回到原值；离开页面后连接、AudioContext、通道全部关闭，本页的轮询与帧循环全部清除（只剩开发服务器自己的心跳定时器）；返回后建立新会话，旧的不复活。
6. **控制台**：卡拉OK页面上只有与本功能无关的 `/api/*` 500 错误（站点自身接口）。

### 8.3 验收中发现并修掉的问题

| 现象 | 原因 |
| --- | --- |
| 文字只有黑色描边、没有填充 | 描边被 `::after` 继承并盖住填充（见 4.2） |
| 换行瞬间上一句与当前句重叠 | 退场/入场依赖渲染历史；改为 `since` 的函数 |
| 暂停中跳转后画面不更新 | 存储在"状态未变但位置变了"时不通知订阅者 |
| 接收端时钟在发送端后面几十毫秒游走 | 逐条记录追赶会被迟到记录带偏；改为跟随最不迟到的样本 |
| 演示页播放时帧率掉到 20 多 | 位置轮询让整块面板重渲染；拆出 `memo` 子组件 |
| 跳到 3.3875 s 却显示 3.27 s 的画面 | 接收端时钟减去了音频延迟；跳转改为以接收端时钟为准 |
| 刷新后锁定丢失 | 页面自持锁定状态，没有从记住的位置初始化 |
| 停止/跳转后进度显示慢半拍 | 轮询值只在下一个节拍更新；改为随接收端状态变化立即重读 |
| Docker 构建 `npm ci` 失败 | 新 npm 生成的锁文件缺少可选依赖项；用 Dockerfile 里的 npm 重新生成 |

## 9. 已知限制

- 演示是同页回环，没有真实的远端；真实网络下的抖动、丢包与路径不对称只由时钟算法覆盖，没有实测。
- 音频延迟只计入了抖动缓冲与输出延迟，没有计入采集与编码端的延迟；Opus 编解码本身的延迟也未单独测量。
- `AudioContext.currentTime` 按音频回调成批推进（本机约 20 ms 一批），歌词时钟因此呈小阶梯；着色位置始终正确，但推进不是完全平滑。
- 实时验收在无 GPU 的无头浏览器里进行，帧率约 40 fps；没有在真实显示器上测 60 fps 下的观感，也没有在 Firefox、Safari 上验证。
- 字体回退、行内换行（过长的行会在字之间折行）只做了基本处理。
- 演示面板（诊断、日志）在开发模式下开销不小；生产构建未单独做性能测量。
