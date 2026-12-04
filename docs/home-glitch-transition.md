# 横向切片 Glitch 转场设计

## 1. 核心原理：移动源图像，而不是覆盖彩色条纹

这个效果的基本单元是**横向切片（horizontal slice）**。把源图像中某一矩形区域的像素沿 X 轴移动一段距离，其他区域保持不动，就得到一条错位切片。大量高度、宽度、位置和位移方向不同的切片组合起来，形成数字故障感。

关键区别在于：

- 正确的主体是**源图像自身的像素**。切片内仍保留文字、地球轮廓和颜色，只是位置发生变化。
- 半透明色块、扫描线和代码文字只能作为辅助纹理，不能代替切片。否则效果会变成“在页面上盖条纹”，而不是“页面本身发生故障”。

实现位于 `web/site/src/components/HomeScrollScene.tsx`，滚动进度计算位于 `web/site/src/components/homeScroll.ts`。

## 2. 横向位移贴图

位移贴图（displacement map）描述每个位置应该如何移动。当前实现把贴图绘制成一张 SVG：中性灰背景上放置多组黑白及中间灰矩形。

```svg
<svg width="1440" height="620" viewBox="0 0 1440 620">
  <rect width="1440" height="620" fill="#808080" />
  <rect x="40" y="120" width="180" height="5" fill="#ffffff" />
  <rect x="510" y="280" width="90" height="3" fill="#000000" />
</svg>
```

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

当前实现使用 R 通道驱动 X 位移，并显式把 G 通道设为 `0.5` 后驱动 Y 位移。这样 X 方向随贴图变化，Y 方向严格保持不动：

```text
dx = scale × (R − 0.5)
dy = scale × (0.5 − 0.5) = 0
```

**不能简单把 alpha 当作“无位移”通道。** alpha 为 1 时会产生 `+0.5 × scale` 的位移，alpha 为 0 时会产生 `−0.5 × scale` 的位移；只有 0.5 才是中性值。

## 3. 切片贴图的生成

`makeGlitchMap()` 在模块加载时生成三张确定性贴图，seed 分别为 7、20、33。确定性随机有两个作用：不同贴图具有不同分布，同时服务端渲染和客户端 hydration 得到相同内容。

每张图包含 140 个矩形：

- 多数高度为 2–9px，少量为 9–16px，避免退化成发丝状噪声。
- 宽度主要为几十到约 300px，并允许部分矩形被视口边缘裁切。
- X/Y 位置随机分布，形成不规则簇集，而不是等距扫描线。
- 黑、白和中间灰提供不同方向与幅度的位移。

贴图通过 data URL 交给 `feImage`，`preserveAspectRatio="none"` 让其跟随滤镜目标尺寸拉伸。生成只发生一次，不在滚动或动画帧中重建 SVG。

## 4. SVG filter 管线

当前滤镜链路如下：

```text
feImage（矩形贴图）
  ├─→ displacementSlices → feDisplacementMap → displaced ─┐
  │                                                       ├─→ feBlend(screen)
  └─→ grainColor → feComponentTransfer → grain ───────────┘
```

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

`in="SourceGraphic"` 表示被处理的是滤镜目标本身的像素。当前目标是卫星背景和 Hero 容器，所以条带内部仍然是真实页面内容。

### 4.2 补充低对比切片纹理

纯黑区域经过水平位移后仍然是黑色，无法呈现切片边界。为此，同一贴图还产生一个很弱的辅助纹理：

1. `feColorMatrix` 把 R 写入 alpha，RGB 固定为中灰。
2. `feFuncA type="linear" slope="0.32" intercept="-0.16"` 将中性灰映射为透明，只让较亮的切片留下低透明度纹理。
3. `feBlend mode="screen"` 把该纹理与位移后的源图像合成。

这一步只是让黑场上的切片可被感知；主要视觉仍来自 `feDisplacementMap`。

## 5. 三组贴图的切换

三个 filter 分别为 `home-glitch-a`、`home-glitch-b`、`home-glitch-c`。CSS keyframes 在 600ms 内使用 `steps(1, end)` 切换它们，每张贴图保持约 200ms：

```css
@keyframes home-scroll-displace {
  0%, 100% { filter: url(#home-glitch-a); }
  33%      { filter: url(#home-glitch-b); }
  66%      { filter: url(#home-glitch-c); }
}
```

这里的变化是离散的，不做 filter 插值。这样可以得到清晰的“图案 A → 图案 B → 图案 C”跳变，而不是模糊或水波式连续变形。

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

## 7. 滚动驱动与 JavaScript 边界

滚动只负责提供进度，不负责生成动画帧：

```ts
progress = clamp(scrollY / (0.85 * viewportHeight), 0, 1)
heroOpacity = 1 - progress
contentOpacity = progress
glitchOpacity = sin(progress * PI)
```

`HomeScrollScene` 使用 passive scroll listener 和一次 `requestAnimationFrame` 合并更新，将结果写入 CSS 变量，并同步更新三个 `feDisplacementMap` 的 `scale`：

- `progress = 0`：滤镜关闭，正文透明。
- `0 < progress < 1`：启用三组 filter 的 CSS 跳变，位移幅度随 `sin(progress × π)` 先升后降。
- `progress = 1`：滤镜关闭，Hero 隐藏，正文完全显示。

没有 wheel 事件拦截、滚动定时器、逐帧 React state 或强制跳页。滚轮、触屏、键盘、锚点和反向滚动因此共用同一状态函数。CSS/SVG 负责图案与动画，JavaScript 只负责原生滚动位置到参数的映射。

## 8. 性能与降级约束

- 三张位移贴图在模块加载时生成一次，滚动过程中不重建。
- filter 只在转场区间启用，离开后动画名为 `none`、`scale` 为 0。
- filter region 向外扩展 5%，避免位移后的像素被原边界过早裁切。
- 代码碎片层使用 `aria-hidden` 和 `pointer-events: none`，不进入无障碍树，也不拦截输入。
- `prefers-reduced-motion: reduce` 下不启用 sticky 转场、故障滤镜和代码碎片层，页面退化为普通文档流。
- 不支持 SVG filter 的浏览器仍保留基本的内容显隐和原生滚动；滤镜属于视觉增强，不是导航依赖。
