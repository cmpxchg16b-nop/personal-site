# 横向切片 Glitch 转场设计

## 1. 核心原理：移动源图像，而不是覆盖彩色条纹

这个效果的基本单元是**横向切片（horizontal slice）**。把源图像中某一矩形区域的像素沿 X 轴移动一段距离，其他区域保持不动，就得到一条错位切片。大量高度、宽度、位置和位移方向不同的切片组合起来，形成数字故障感。

关键区别在于：

- 正确的主体是**源图像自身的像素**。切片内仍保留文字、地球轮廓和颜色，只是位置发生变化。
- 半透明色块和扫描线只能作为辅助纹理，不能代替切片。否则效果会变成“在页面上盖条纹”，而不是“页面本身发生故障”。

实现分布在三个文件：翻页状态机与布局位于 `web/site/src/components/HomeScrollScene.tsx`，glitch 特效（位移贴图、SVG filter、keyframes）位于 `web/site/src/components/homeGlitch.tsx`；时间到视觉状态的映射位于 `web/site/src/components/homeTransition.ts`。调参和当前转场状态由 `web/site/src/components/homeTransitionProvider.tsx` 持有，scene 发布状态、glitch 订阅状态，两者互不引用；目标类名常量位于 `web/site/src/components/homeGlitchTarget.ts`。

## 2. 横向位移贴图

位移贴图（displacement map）描述每个位置应该如何移动。每张贴图是一张 SVG：中性灰背景上放置多组黑色、白色和中间灰矩形。

`feDisplacementMap` 按下面的规则使用通道值：

```text
位移量 = scale × (通道值 − 0.5)
```

因此：

| 通道值 | 含义 |
| --- | --- |
| `0` | 向负方向移动，幅度为 `0.5 × scale` |
| `0.5` | 不移动 |
| `1` | 向正方向移动，幅度为 `0.5 × scale` |

贴图用 R 通道驱动 X 位移，并显式把 G 通道设为 `0.5` 后驱动 Y 位移。这样 X 方向随贴图变化，Y 方向严格保持不动：

```text
dx = scale × (R − 0.5)
dy = scale × (0.5 − 0.5) = 0
```

**不能简单把 alpha 当作“无位移”通道。** alpha 为 1 时会产生 `+0.5 × scale` 的位移，alpha 为 0 时会产生 `−0.5 × scale` 的位移；只有 0.5 才是中性值。

## 3. 切片贴图的生成

贴图按**视口的真实像素尺寸**绘制（`window.innerWidth × window.innerHeight`），所以切片的坐标和宽高都是 px，不存在与屏幕无关的虚拟网格。

- 每张贴图的切片数 = `sliceDensity × 宽 × 高 ÷ 10⁶`，即按屏幕面积换算，窗口变大不会让条纹变稀。
- 每个切片的位置在贴图上均匀随机；高度在 `sliceHeight` 范围内均匀随机，宽度在 `sliceWidth` 范围内均匀随机。
- 填充色从黑、白和两种四分之一灰中均匀随机，分别对应 ±½ 和 ±¼ 的位移幅度。
- 同一尺寸总是生成相同的三张贴图（确定性随机，种子为贴图序号），尺寸不变时贴图内容稳定。

贴图只在浏览器里生成：首次挂载时生成一次，视口尺寸或参数变化时重建，不在滚动或动画帧中生成。切片按填充色合并成四条 `<path>`，贴图再以 data URL 交给 `feImage`；`preserveAspectRatio="none"` 让贴图铺满被滤镜处理的元素。

## 4. SVG filter 管线

滤镜链路如下：

```text
feImage（矩形贴图）
  ├─→ displacementSlices → feDisplacementMap → displaced ─┐
  │                                                       ├─→ feBlend(screen) → glitched ─┐
  └─→ grainColor → feComponentTransfer → grain ───────────┘                               ├─→ feMerge
  SourceGraphic（未位移的源图像）──────────────────────────────────────────────────────────┘
```

位移采样点落到元素边界之外时，`displaced` 在那里是透明的；`feMerge` 把未位移的源图像垫在下面，
这些位置显示的是元素自身未位移的画面，而不是元素后面的页面。

### 4.1 准备位移通道

```xml
<feColorMatrix
  in="slices"
  result="displacementSlices"
  values="1 0 0 0 0  0 0 0 0 0.5  0 0 0 0 0  0 0 0 0 1"
/>
```

这个矩阵保留 R，固定 G 为 0.5，并保留不透明 alpha。随后：

```xml
<feDisplacementMap
  in="SourceGraphic"
  in2="displacementSlices"
  xChannelSelector="R"
  yChannelSelector="G"
  scale="..."
  result="displaced"
/>
```

`in="SourceGraphic"` 表示被处理的是滤镜目标本身的像素。当前目标是卫星背景和 Hero 容器，所以条带内部仍然是真实页面内容。目标规则是全局的：任何带 `home-glitch-target` 类的元素都是滤镜目标，与它在文档里的位置无关，所以背景只需在页面顶层渲染一次。

### 4.2 补充低对比切片纹理

纯黑区域经过水平位移后仍然是黑色，无法呈现切片边界。为此，同一贴图还产生一个很弱的辅助纹理：

1. `feColorMatrix` 把 R 写入 alpha，RGB 固定为中灰。
2. `feFuncA type="linear" slope="2 × grainOpacity" intercept="−grainOpacity"` 将中性灰映射为透明，只让较亮的切片留下低透明度纹理。
3. `feBlend mode="screen"` 把该纹理与位移后的源图像合成。

这一步只是让黑场上的切片可被感知；主要视觉仍来自 `feDisplacementMap`。

## 5. 三组贴图的切换

三个 filter 分别为 `home-glitch-0`、`home-glitch-1`、`home-glitch-2`。CSS keyframes 使用 `steps(1, end)` 切换它们：

```css
@keyframes home-scroll-displace {
  0%, 100% { filter: url(#home-glitch-0); }
  33.33%   { filter: url(#home-glitch-1); }
  66.67%   { filter: url(#home-glitch-2); }
}
```

这里的变化是离散的，不做 filter 插值。这样可以得到清晰的“图案 A → 图案 B → 图案 C”跳变，而不是模糊或水波式连续变形。

参考实现在一次转场里切换 36 次图案。三张贴图轮播，所以一轮的时长是 `durationMs × 3 ÷ 36`。

## 6. `feTurbulence` 与显式矩形贴图的选择

`feTurbulence` 是另一种常见的位移贴图来源。它通过程序化噪声生成连续变化的通道值，再接 `feDisplacementMap`：

```xml
<feTurbulence
  type="turbulence"
  baseFrequency="0.008 0.55"
  numOctaves="1"
  result="noise"
/>
<feDisplacementMap in="SourceGraphic" in2="noise" ... />
```

也可以通过 `feComponentTransfer` 对噪声量化，尝试形成有限的切片级别。但它有三个控制难点：

- `baseFrequency` 偏低时容易形成大块有机扭曲，像水波而不是矩形切片。
- 频率偏高时容易产生大量亚像素细纹，视觉上接近发丝或扫描噪声。
- 噪声边界的形状、切片数量、宽高和分布耦合在一起，难以独立控制。

显式矩形贴图用更多的声明换取明确的美术控制：每个切片的 X/Y、宽度、高度和通道值都可直接指定。当前效果需要清晰的横向矩形条带，因此采用 `feImage + 矩形贴图`，而不是让 `feTurbulence` 直接承担最终纹理。

## 7. 时间驱动的自动翻页

转场由**时间**驱动，不由滚动位置驱动：轻滚一下只是触发信号，之后页面自己翻到下一页，停止滚动也不会停在中间。

### 7.1 状态机

```text
hero ──轻滚 ≥ 8px──▶ forward ──停留时间到──▶ content
  ▲                                            │
  └──── backward ◀──从正文起点上滚 ≥ 8px────────┘
```

- `pageDistance` 是正文页“就位”的滚动位置：正文容器的文档顶部减去 Hero 的 sticky 偏移。
- 触发时滚动位置留在用户离开的地方；两页交叉淡入淡出的那 576ms 里，滚动位置滑到另一页的位置：正向从触发位置滑到 `pageDistance`，反向滑回顶部。Hero 保持 sticky 固定在原处。
- 滑动进度 `slide` 是转场状态的一个字段（0 = 当前页，1 = 下一页就位），与淡入淡出共用同一个时间窗；曲线是 `easeInOutCubic`，位移集中在半透明的时刻，起止没有顿挫。
- 跳过边界的跳转不播放转场：滚到 `pageDistance − 8px` 之后直接显示正文（锚点、拖动滚动条、恢复的滚动位置）；滚回顶部 8px 以内直接显示 Hero。翻转过程中 hash 变化（锚点跳转）直接显示正文。

### 7.2 翻转期间的滚动锁定

翻转期间滚动位置归翻转所有：

- `wheel`、`touchmove` 和滚动相关的 `keydown`（方向键、PageUp/PageDown、Home/End、空格）被 `preventDefault`；监听器只在翻转期间存在。
- 其他原因造成的滚动（拖动滚动条、不可取消的触摸惯性）在 scroll 事件里被拉回锁定位置。
- 根节点在整个虚拟分页期间设置 `overflow-anchor: none`：滚动位置只由用户和翻转改变。否则翻到正文页之后才加载的内容会被浏览器滚动锚定顶走，正文起点不再对齐 Hero 的位置。

### 7.3 时间包络

视觉状态是已用时间的纯函数；反向翻转是同一条时间线倒着播放。参考实现的转场长 800ms，其中：

| 阶段 | 参考实现 | 当前实现 |
| --- | --- | --- |
| 条纹淡入 | 前 12%（96ms） | 96ms |
| 条纹衰减 | 后 28%（224ms） | 最后 224ms |
| 下一页显现 | 后 72%（576ms） | 最后 576ms |
| 页面滑动 | — | 与下一页显现同一段 576ms，`easeInOutCubic` |

三个长度保持参考实现的绝对时长，更长的停留时间只延长中间的保持段。默认停留 1.5 秒时，条纹在 0.1 秒内到满，Hero 完整显示并保持故障效果到 0.9 秒左右，最后 0.6 秒翻到下一页。

## 8. 可调参数

参数集中在 `homeTransition.ts` 的 `DEFAULT_HOME_GLITCH`，通过 `HomeTransitionProvider` 的 `glitch` prop 覆盖；scene 和 glitch 都只读取配置。

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `durationMs` | `1500` | 转场停留时间 |
| `sliceDensity` | `750` | 每百万像素的切片数，条纹多少 |
| `sliceHeight` | `[1, 3]` | 条纹粗细范围（px） |
| `sliceWidth` | `[24, 244]` | 条纹长度范围（px） |
| `displacementPx` | `72` | 满强度时 `feDisplacementMap` 的 scale，条纹最多偏移一半 |
| `grainOpacity` | `0.16` | 暗部辅助纹理的不透明度 |

## 9. 性能与降级约束

- 位移贴图按视口尺寸生成一次，滚动和动画过程中不重建。
- filter 只在转场期间启用，离开后动画名为 `none`、`scale` 为 0。
- filter region 向外扩展 5%，避免位移后的像素被原边界过早裁切。
- `prefers-reduced-motion: reduce` 下不启用 sticky 转场、滚动锁定和故障滤镜，页面退化为普通文档流。
- 不支持 SVG filter 的浏览器仍保留基本的内容显隐和原生滚动；滤镜属于视觉增强，不是导航依赖。
