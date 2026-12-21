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
- `out[0]`：最左边的点消失；`out[1]`：中间的点消失，即严格按从左到右的阅读顺序。两者各自在消失时刻前 0.18 s 开始淡出，**正好在 `out` 时刻到 0**。
- 剩下的最右边的点从 `out[1]` 起在实心与空心之间呼吸（周期 0.6 s：实心 → 半个周期后空心 → 一个周期后实心），并在最后半个周期内淡出，**正好在 `start`（第一个字开始着色）时消失**。减少动态效果模式下保持实心，仅保留定时消失。
- 点消失后仍占位，文字不会跳动。

以参考时间线为例（`at = t0`，`out = [t0+1, t0+2]`，`start = t0+3.2`）：

```mermaid
timeline
    title 起始提示的参考时间线
    t0 : 三个实心点出现
    t0 + 1s : 最左点消失
    t0 + 2s : 中间点消失 : 最右点开始呼吸
    t0 + 2.3s : 空心
    t0 + 2.6s : 实心
    t0 + 2.9s : 空心 : 最右点开始淡出
    t0 + 3.2s : 最右点消失 : 首字开始着色
```

### 2.4 校验

到达的每条记录都是不可信输入，`parseRecord` 逐字段校验并返回拒绝原因，不合格的记录不进入模型：

- 时间必须是非负有限数；`line.anchors` 非空，`t`、`p` 都不回退，`p` 在 `[0, 字素数]` 内。同一时刻的锚点必须保持同一位置，禁止用零时长锚点制造颜色阶跃。
- `cue` 必须满足 `at < start`、`at ≤ out[0] ≤ out[1] ≤ start`。
- 未知类型、非法 JSON、过长记录一律拒绝。

### 2.5 分批与歌词文件

`createLyricsDocument` 把行按 2、1、3、3… 条分批；发送端在某一批的第一行进入"还有 8 秒开唱"的范围时发出该批，所以接收端总是提前拿到即将上场的行。带 `cue` 的行同时成为可跳转的标记（前奏、副歌），跳转点比点出现早 1 秒，方便从头看提示。

演示页的 `?lyrics=<url>` 加载一个 JSON 文件（`{id?, title?, lines: [{id?, text, start, cue?, anchors}]}`，上限 2 MiB，只允许 http(s) 或相对地址）。每一行都走与线上记录相同的校验；文件里的行随后变成 `line` 记录，和其他记录一样经 NDJSON 到达接收端。

**版权歌词不入库。** 有版权的歌词只放在本机的 `web/site/public/karaoke-private/`（已被 `.gitignore` 忽略），通过 URL 加载；仓库、文档和会话记录里不出现歌词文本或歌名。验收用了两份私用样本：中文样本 39 行、每段副歌前有起始提示；英文样本 32 行、按词锚定（长词着色更久）。没有样本时页面使用内置的原创演示曲（6 行，占位歌词）。

## 3. 音频模块与精确时间

### 3.1 播放

- 发送端 `AudioSource`：把 `AudioTrackData`（22.05 kHz 单声道采样）放进 `AudioBuffer`，经 `MediaStreamAudioDestinationNode` 变成 `MediaStreamTrack`，用 `replaceTrack` 接到已协商好的 sendonly 收发器上（不重新协商）。位置 = 缓冲偏移 + `AudioContext.currentTime` 的推进。自然结束直接由音源的 `ended` 事件报告；暂停、跳转和停止后的旧 `ended` 只清理旧音源，不会误停新播放。250 ms 发布节拍不再决定自然结束时机。
- 接收端 `AudioSink`：把收到的音轨接进 `AudioContext`（`latencyHint: "interactive"`），分析器在增益之前（静音时电平表仍显示收到的信号）。`AudioContext` 延迟创建：首次用户手势时，或音轨到达时页面已经有过交互。Chrome 只有 Web Audio 拉流时不会解码 WebRTC 音频（chromium issue 40094084），所以另有一个静音的 `<audio>` 元素拉着同一条流。
- 演示歌曲的音轨由 `createSong` 生成：按歌词锚点生成确定性的五声音阶旋律（每行一个低音，每个提示四个铃声），用分片的纯 JavaScript 合成（`OfflineAudioContext` 渲染五分钟的曲子要近一分钟，被实测否决）。

### 3.2 播放时钟

`PlaybackClock` 是"歌曲现在在哪"的唯一来源，接收端用它画歌词：

- 运行中：`senderTime = base(now) + (now() − anchor)`，其中 `now()` 是接收端 `AudioSink` 的单调时间。支持 `getOutputTimestamp()` 时，用 `{contextTime, performanceTime}` 对齐音频轴和系统高精度轴，在音频回调之间连续插值；`outputLatency` 加回渲染时钟坐标，后续仍只扣一次。API 不可用或尚无有效时间戳时退回 `currentTime`。
- 绘制位置 = `senderTime − 当前音频延迟`。延迟 = 入站统计里的抖动缓冲延迟 + `AudioContext` 的输出延迟，每秒更新一次，并在 1 秒内平滑应用；这样着色与**听到的**声音对齐，又不会因一次统计更新而后退。暂停时保存精确的静止位置，后续延迟轮询不能移动暂停画面。

### 3.3 与发送端同步

发送端是权威：每次传输变化和每 0.5 s 的 `clock` 记录都告诉接收端歌曲在哪；两次记录之间接收端自己外推，从不等待网络。

```mermaid
sequenceDiagram
    participant S as 发送端 LyricsPublisher
    participant R as 接收端 LyricsSubscriber + PlaybackClock
    S->>R: transport playing @ at
    Note over R: 时钟锚在 at + 当前单向延迟<br/>首次启动尚无估计时为 0
    R->>S: ping (id, t)
    S-->>R: pong (id, t, at)
    Note over R: 往返 = now − t；第 3 次回声起，单向延迟 = 最短往返的一半
    loop 播放中，每 0.5 s
        S-->>R: clock @ at
        Note over R: 取最近 2 s 里最不迟到的一条<br/>偏差 > 5 ms 在 240 ms 内追赶 35%，≥ 50 ms 直接对齐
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
3. 误差 = 最大 mark + 延迟估计 − 当前连续校正后的 `base(now)`。误差超过 5 ms 死区就以 35% 为目标校正量，在 240 ms 内用 smoothstep 平滑追赶，**同步当帧不移动**；误差达到 50 ms 才直接对齐。硬对齐保留近期样本，以防下一条迟到记录把时钟拉回去。
4. 传输状态变化（播放/暂停/停止）会清空窗口。

延迟估计来自 ping/pong：接收端每秒发一个 `ping`，发送端立刻回 `pong`；单向延迟 = 最近 16 次往返里最短一次的一半。前 3 次回声不采信（启动阶段的回声偏慢）。`transport: playing` 到达时，接收端把时钟锚在 `at + 单向延迟`。

实测（回环、页面同时在渲染）：启动瞬间接收端落后几十毫秒（第一条传输记录本身的送达延迟），约 1 秒后收敛；此后每秒的平均偏差在几毫秒以内（本机多数在 ±3 ms 内，最大约 7.5 ms）。持续渲染时，接收端会比发送端"落后"若干毫秒——这是主线程排队造成的记录送达延迟中没有被最短往返覆盖的部分，属于已知偏差，远小于可察觉的阈值。

### 3.4 演示里的跳转

演示页的"跳到某时刻"以**接收端时钟**（也就是着色所依据的时间）为准：会话把目标时间加上当前音频延迟后交给发送端，这样暂停后歌词时钟正好停在所填的时间上。播放条显示的也是接收端时钟。

跳转和重连会重复发送同一个 `song` 头。存储按歌曲 id 幂等处理：相同 id 不清空现有歌词，后续修正行逐条替换，因此播放中跳转不会先闪出一帧空歌词；真正的新 id 仍会清空旧歌。

## 4. 渲染

### 4.1 受控纯组件

`KaraokeLyrics` 是 `(lines, time)` 的纯函数：没有 store、没有时钟、没有网络、没有 state、没有 effect、没有动画帧。给它任何时间，它就画出那一刻的歌。这也是"精确控制时间"的方式：页面或测试决定 `time`，组件只负责画。

渲染时由这些纯函数推导：

- `karaokeStage(lines, time, maxLines)`：台上有哪些行——当前行、它后面的预览行，以及刚被换下、正在淡出的那一行。每行带 `since`（它在当前角色里待了多久）。
- `lineProgress(line, time)`：这一行着色到哪。
- `cueDotStates(line, time)`：三个点的不透明度与实心程度。
- `karaokeLineStyle(role, since)`：当前行、退场行和预览行的精确位移与不透明度。

组件根部另有一个稳定的 `aria-live="polite"` 区域，只包含当前行；逐帧染色不改变它的文本。视觉上的上一行和预览行不重复提供给读屏。锁定/复位按钮也放在稳定的根部，而不是随当前行的 key 重建，因此跨行不会丢失键盘焦点。

### 4.2 连续着色

每个字素是一个 `inline-block`，带一个 CSS 变量 `--karaoke-p`：这个字**自身宽度**的百分之多少已着色（`clamp(progress − i, 0, 1)`）。字由两层组成：

- 元素本身是描边层：透明填充 + 居中的文字描边，`paint-order: stroke fill` 让描边先画，填充后画。
- `::after` 是填充层：同一个字形，`background-clip: text` 的渐变以 `--karaoke-p` 为中心——左边是已唱颜色，右边是未唱颜色。两色之间有默认各 1.25 CSS px 的窄羽化带（`fillSoftness` 可调），消除硬边而不模糊整个字形。只有部分着色的字启用羽化；0% 和 100% 时宽度强制为 0，未唱字不会漏出填色，唱完字也不会残留底色。

每个动画帧仍由 React 重算舞台并重渲染可见字素；最终 DOM 写入主要是填充自定义属性以及行 transform/opacity，着色进度本身不改变文字排版。这里不宣称“只有几次 DOM 写入”，性能以浏览器测量为准。

两个坑（都是在浏览器验收里发现的）：

- `-webkit-text-stroke` **会被 `::after` 继承**。填充层如果带着描边，就把自己的填充盖掉了。填充层必须显式写 `text-stroke: 0 transparent`。
- 描边默认画在填充**之上**，粗体字上 3 px 的描边足以把填充完全遮住。`paint-order: stroke fill` 解决这一点。

### 4.3 换行与退场

所有行都排在同一个网格单元里。默认两行模式占可用宽度的 88%，**按排序后的歌词序号奇偶永久分配槽位**：0/2/4… 在左上，1/3/5… 在右下。第二句从预览变成当前句时仍在右下，只放大并提高不透明度，第三句再进入左上；不会把 current 角色一律搬到另一槽位。三个提示点与紧邻歌词共享序号和槽位。转场时暂缓显示另一条预览，直到退场行离开其槽位。单行模式居中，显式左右对齐不强制错位。

当前行放大、上一行淡出都由 `since` 直接计算，**不再运行独立墙钟 CSS 动画**：避免墙钟相位与逐帧增大的负 `animation-delay` 叠加成两倍速，也保证暂停和 seek 后的同一媒体时刻有同一画面。两行舞台按两个完整行高预留空间，因此位于第二行的当前句放大后也不会越出底部。

歌词不再折行。根容器在居中模式使用 88vw（absolute 为 88%），侧对齐扣除安全边缘，始终不超过视口；`grid-template-columns: minmax(0, 1fr)` 防止网格被长文的 max-content 撑破。每行是 `nowrap + overflow:hidden` 的视窗，内部文字保持实际宽度。只有**当前句**按 `start → 最后一个锚点` 计算 0..1 的滚动比例，CSS 用 `100cqw`（容器宽）与 `100%`（文字宽）的差值平移实际溢出量，并扣除两侧描边。短句通过 `min(0, …)` 保持不动；预览恒为 0；退场句冻结在交接时刻；暂停时自然冻结。滚动到 1 时末字完整进入容器，不循环、不越过末端。减少动态效果模式仍保留这一阅读所需的横向跟随。

```mermaid
stateDiagram-v2
    [*] --> next: 上一行登场
    next --> current: 它的 activateAt 到了
    current --> previous: 下一行登场
    previous --> [*]: since ≥ 退场时长
```

`prefers-reduced-motion` 下不做位移与淡入淡出，提示点也不再呼吸。布局只支持当前行或当前行加一条预览；更大的 `maxLines` 会收束到 2，避免多个预览叠在一起。左右对齐的最大宽度会扣除 4% 边缘偏移，避免长行越过视口边缘。

### 4.4 跟随数据源

`KaraokeLyricsPlayer` 把活的 `KaraokeSource` 接到受控组件上：快照给行与开关状态，`useKaraokeTime` 给时间。后者是一个外部 store：值是"最近一帧读到的时钟"，帧循环放在 `subscribe` 里，所以只在有订阅者时运行，退订即取消；暂停和停止时没有循环，时钟读一次，并在快照变化时（暂停中跳转）再读。

## 5. 位置、拖动、锁定

- 默认位置是常见播放器的样子：水平居中，距底边 7vh；`positioning` 可选 `fixed`（默认，相对视口）或 `absolute`（相对包含块）。
- 除文字外整块透明且不接收指针：`pointer-events: none`，没有背景，页面在它下面照常可点。
- 未锁定时文字本身是拖动把手（指针捕获，拖出文字范围也跟手），方向键微调 10 px（Shift 为 1 px），越界会被拉回视口内。
- 锁定后文字也不接收指针，整块完全穿透。
- 右上角的"复位""锁定"按钮只在指针悬停在歌词上（或键盘聚焦）时出现；锁定时按钮仍在 Tab 顺序里，可以用键盘解锁。按钮属于稳定的覆盖层根部，跨行不重建 DOM。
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

`npx vitest run`：50 个文件、560 个用例全部通过；`tsc --noEmit` 与 `eslint` 无错误。覆盖：

- 纯函数：进度、提示点、舞台、NDJSON 帧化与校验、文档分批、歌词文件。
- 时钟：高精度时间戳插值、连续追赶、负偏差不倒退、死区、硬对齐、最不迟到样本、窗口过期、延迟平滑与暂停冻结。
- 发布/订阅/存储：记录顺序、ping/pong、重发、暂停中跳转、通道关闭。
- 音频与链路：发送端播放与定位、自然结束与旧音源隔离、接收端播放与分析器读数、信令顺序、DataChannel。
- 回环会话：协商、传输、跳转（落到接收端时钟）、销毁。
- 组件：受控组件在任意时间的 DOM、渐变端点、行变换、焦点跨行、单一当前行 live 区域、位置/锁定/持久化、Strict Mode 下会话的创建与销毁。
- 浮点比较一律用容差（`toBeCloseTo` 或 `expect.closeTo`），不做精确相等。

构建：`docker build --target web-build .`（Node 22，`npm ci` + `next build` + 静态导出）通过，`/karaoke-demo` 作为静态页面导出。

### 8.2 浏览器验收（MCP 浏览器 + 注入脚本）

本次重构通过 MCP 在真实 Chromium 页面中操作传输控件，并用注入脚本读取 DOM、CSS 和 `requestAnimationFrame`。这些一次性验收脚本未入库；以下是本次实际重跑结果，不沿用旧硬切渐变的像素结论：

1. **提示点**：1.0s 为 `[灭, 亮, 亮]`，2.3s 为 `[灭, 灭, 空心]`，3.2s 三个全部消失，顺序和开唱边界正确。
2. **渐变**：暂停跳到首字 37% 时，计算样式包含 `37% ± 1.25px` 两个不同色标；0% 与 100% 端点的羽化均为 0。截图检查了描边、填充和预览层次。
3. **确定性转场**：跳到第二行开始后的 100ms，上一行/当前行/预览行分别为 `0.378698 / 0.899045 / 0.62` 不透明度；暂停等待 350ms 后三者的 transform 与 opacity 完全不变。减少动态效果模式下当前行为 `opacity:1; transform:none`，退场行不可见。
4. **实时连续性**：正常播放约 665.7ms 内采样 32 个动画帧，着色总量每帧均前进，停滞 0 次、倒退 0 次；插值路径实际调用了 `getOutputTimestamp()`。无头软件渲染约 48fps，这不是实机刷新率保证。
5. **焦点与读屏**：真实播放跨过换行后，锁定按钮保持同一 DOM 焦点；live 区域只换成新当前行。
6. **控制台**：只有站点既有 `/api/profile`、`/api/dyn/menu` 代理 500，与本功能无关。
7. **稳定槽位与长句**：第二句从右下预览升级为当前句后 row 与右缘不变，第三句进入左上；提示点与歌词同 row。长预览可以越过中线且容器右缘对齐。长当前句在暂停 seek 的 0/0.5/1 相位分别显示开头/中段/完整末字；实时播放 500ms 采样 22 帧，21 次前进、0 次停滞、0 次倒退，暂停后不变。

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
| 字体颜色边界是硬切 | 同色双断点改为窄羽化，并在 0%/100% 收拢 |
| 音频时钟呈小阶梯 | 用 `getOutputTimestamp()` 与系统高精度时间插值 |
| 同步与延迟更新当帧跳变 | 分别用 240ms / 1s 的连续校正；暂停位置冻结 |
| 换行动画约两倍速、暂停仍动 | 移除墙钟关键帧，直接由媒体 `since` 采样 |
| 提示点从右往左消失 | 协议、纯函数、测试统一为从左往右，最右点呼吸 |
| 首次播放前 seek 后 stop 不回零 | 无音频时也清发送端备用位置 |
| 自然结束最多晚一个发布节拍 | 使用音源 `ended`，旧音源事件不影响新播放 |
| 跳转时闪现空歌词 | 相同歌曲 id 的重复头不再清空行缓存 |
| 换行丢失按钮焦点、读屏读到三行 | 稳定根部控件 + 只含当前行的 polite live 区域 |

## 9. 已知限制

- 演示是同页回环，没有真实的远端；真实网络下的抖动、丢包与路径不对称只由时钟算法覆盖，没有实测。
- 音频延迟只计入了抖动缓冲与输出延迟，没有计入采集与编码端的延迟；Opus 编解码本身的延迟也未单独测量。
- 不支持 `getOutputTimestamp()` 或它尚无有效样本的旧浏览器仍退回批量的 `currentTime`；本次只验证了 Chromium 的插值路径。
- 实时验收在无 GPU 的无头浏览器里进行，约 48fps；没有在真实显示器上测 60/120fps 下的观感，也没有在 Firefox、Safari 上验证。
- 超长行现在明确采用单行横向滚动而非折行；其计算依赖 CSS container query units、`min()` 和 calc 乘法。本次在 Chromium 验证，尚未验证旧浏览器或 Safari/Firefox 的对应支持路径。
- 首次音轨若仍在异步渲染，发送端 `AudioContext` 的创建可能跨过瞬时用户手势；浏览器拒绝自动播放时仍需要显式重试，不能把 preparing/playing 状态当作已经有声。
- 演示面板（诊断、日志）在开发模式下开销不小；生产构建未单独做性能测量。
