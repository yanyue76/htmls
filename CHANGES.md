# 低配设备优化补丁说明

基线：仓库 `htmls-main`（`index.html` 577 行 / `main.js` 7.29 MB / `style.css`）
本目录是**补丁后的完整可替换版本**，`index.html`、`main.js`、`style.css`、`ui/`、`audio/` 直接覆盖原文件即可，玩法逻辑未改动。

`main.js` 是打包产物（单行 729 万字符），补丁全部用**唯一锚点字符串替换**，共 8 处，逐条列在 §2，便于将来重新生成 bundle 后再打一遍。

---

## 1. 实测对比

测量环境：headless Chromium 145 + ANGLE/SwiftShader（软件光栅），1280×720，本地静态服务器。
统计方式：hook `WebGLRenderingContext`/`WebGL2RenderingContext` 的 4 个 draw 入口，按 rAF 边界切帧取平均；`calls` 取游戏内 HUD（`renderer.info.render.calls`）。
因此**帧率数值不可参考**（软件渲染），下面三项是可信的结构性指标。

| 指标 | 基线 | 低配补丁 | 变化 |
|---|---|---|---|
| draw call / 帧 | 820 | 631 | **−23%** |
| HUD CALLS | 831 | 631 | −24% |
| 渲染分辨率（canvas） | 1280×720 | 1049×590 | **−33% 像素** |
| MSAA | on | **off** | 光栅负担再降 |
| 全屏速度线层 | block | none | 省一次全屏合成 |
| 小地图重绘 | 10 Hz | 5 Hz | −50% 2D 合成 |
| 区块扫描 `apply()` | 180 ms | 380 ms | −53% 定时唤醒 |
| 加载方式 | fetch+Blob 常驻内存 | 低配走 `<script src>` | 少约 15 MB 峰值 |
| JS heap | 149 MB | 136 MB | −9% |
| 启动长任务总和 | 18.9 s | 18.6 s | 无回归 |
| 控制台报错 | 0 | 0 | — |

## 2. `main.js` 锚点补丁

| 编号 | 锚点（唯一） | 改动 | 作用 |
|---|---|---|---|
| M1 | `A.dataset.lowEnd=String(!!(n&&Number(n[1])<80)||navigator.deviceMemory>0&&navigator.deviceMemory<=2)` | 末尾并入 `\|\|window.__DEVICE_PROFILE__==="low"` | 原判定只认 Chrome<80 或内存≤2 GB，实际几乎不触发；改成信任 §3 的探测结果 |
| M2 | `function Bc({model:A="",touch:e=!1,memory:t=0,cores:n=0,low:i=!1}={}){return i\|\|t>0&&t<=2\|\|n>0&&n<=2?` | 加 `\|\|window.__DEVICE_PROFILE__==="low"\|\|t>0&&t<=3\|\|e&&n>0&&n<=4` | 弱机直接落「流畅」档（像素预算 921600、碎片/行人减半） |
| M3 | `r={low:1,balanced:1.35,high:1.75,ultra:2.25}` | `low: window.__DEVICE_PROFILE__==="low"?.82:1` | 低配下「流畅」档渲染倍率再降到 0.82× |
| M4 | `t=new u7({canvas:e,antialias:document.documentElement.dataset.lowEnd!=="true",powerPreference:"default"})` | antialias 追加 `&&window.__DEVICE_PROFILE__!=="low"`；`powerPreference` 改 `"high-performance"` | 弱 GPU 关 MSAA；请求独显/高性能上下文 |
| M5 | `far=Math.max(500,Math.min(1150,rm+220))` | 低配下下限 500→300 | 远裁剪面收紧 → 更多物体被视锥剔除 |
| M6 | `setInterval(apply,180);` | 低配 380 ms | 降低区块扫描频率（玩家位移 128 m/块，肉眼无感） |
| M7 | `A("impact").style.opacity=…,A("flash").style.opacity=…,A("speed-lines").style.opacity=…` | 换成 `window.__hudFade(id,v)` | 缓存元素引用 + 值未变不写样式，避免每帧 3 次重排触发 |
| M8 | `z.draw({position:H?c.position:u0.position,` | 前置 `(!window.__mmDraw\|\|window.__mmDraw())&&` | 低配下小地图 10 Hz→5 Hz |

## 3. `index.html` 改动

- **`<head>` 顶部新增两段内联脚本**：第一段定义 `__hudFade` / `__mmDraw`；第二段做设备探测，产出 `window.__DEVICE_PROFILE__`、`window.__DEVICE_INFO__`、`document.documentElement.dataset.deviceProfile|lowEnd`。
  探测信号（优先级从高到低）：软件渲染器名（SwiftShader/llvmpipe）→ GPU 型号黑名单（Mali-T/G3x/G5x/G6x、Adreno 3xx–5xx/6xx 低阶、PowerVR、GeForce GT/MX、Radeon HD/R4-6、Intel HD/UHD 4xx–6xx）→ `MAX_TEXTURE_SIZE < 4096` → Android 且 `deviceMemory ≤ 3` → iOS ≤ 13 → 触屏且 `hardwareConcurrency ≤ 4`。
  桌面强机（非触屏且内存>4 且核心>8）**跳过 WebGL 探针**，不白建上下文。
- **`roadster-lowend-v1`**（`on`/`off`）在探测阶段就被读取，因此 `__CHUNK_TUNING__` 默认值（低配 2/2，标准 4/3）与渲染器参数始终一致。
- **`roadster-chunk-tuning` 多存一个 `prof` 字段**：档位与存储值不符时按当前档位重置，避免「低配存过 2/2 → 手动关低配后视野仍然只有 2 区块」。
- **设置面板新增「低端设备」一节**：一个 `强制低配模式` 复选框 + 状态行（显示判定依据、GPU 名、纹理上限、当前渲染档位）。开关写 `roadster-lowend-v1`，同时立刻收区块、切画质。
- **低配走普通 `<script src>` 加载**，不再 fetch+Blob（省一次 7 MB 内存副本与一次 HEAD 请求）。
- 新增 `<style id="lowend-perf">`：`#flash/#speed-lines/#impact` 提升为合成层；低配或「流畅」档下隐藏 `#speed-lines`。

## 4. 未采纳的两条（实测无效，记录以免重复踩坑）

- 把区块剪裁从「仅 `bb.max.y>2.2`」放开到全部道具（`it.tall||cullAll`）：同帧距离下 draw call 494 → 496，**−0.3%**。剩余提交量主要来自 `y4(D0,128,true)` 合批后的分组本身，不是低矮道具没被剔。
- 用 `cores<=4` 之类的粗筛代替 GPU 探测：会把大量中端机误判降档，故只作为最后一条兜底信号（且要求触屏）。

## 5. 八点轮模已接进游戏（城市车辆）

新增两个脚本 + `#driving-mode` 第三个选项，`main.js` 只改了 7 个单行锚点：

| 位置 | 锚点 | 改动 |
|---|---|---|
| `main.js@~4679739` | `function m(v,p,g,w=!1){...let E=H1(o);if(r()){` | 在 `r()`(城市驾驶) 之前插入 `if(window.__WHEEL8__&&window.__WHEEL8__.enabled())return window.__WHEEL8__.step(o,v,p,g,w,E,e),h2(o);` |
| `@~2083600` | 读档 / 回填 / 状态文案 / change 白名单 / 写档 | 同一 `roadster-driving-v41` 键多接受一个值 `wheel8`；面板文案变「八点轮模：四轮各自积分、轮心取平均、碰撞不停留、按碰撞速度弹开。」 |
| `@~4678101` | `h2` 里 `setFromAxisAngle(at,A.wheelRoll)` | 改成 `A.wheelRolls?A.wheelRolls[(n.frontWheel?0:2)+(n.localPosition.x<0?0:1)]:A.wheelRoll` → 四轮独立滚转，其它模式走原值 |
| `index.html` | `#driving-mode` / loader 之前 | 加 `<option value="wheel8">`、`<script src="./veh8.js">`、`<script src="./wheel8.js">` |

适配层做了什么：
- **坐标对齐**：城市车前向是 `(-sin yaw, -cos yaw)`，模型前向是 `(sin h, cos h)` → `h = yaw + 180°`（自反，写回再 `+180°`）。初速度、朝向、`speed` 都按这个换算，`speed` 取车身速度在车头方向的投影（倒车为负）。
- **海拔**：模型的 `ground()` 返回平面，城市车贴地仍由游戏道路决定；碰撞弹跳写进 `car.position.y`（`h2` 里轮子和车身一起抬），`feedback.state.heave` 留 0，只填 `pitch/roll`（这两个只转车身，是原设计既有行为）。
- **法线反推**：`canOccupy` 只给布尔，所以用 4 个轴向探针（±0.22 m）挑出「可退且最接近 -速度」的方向当法线，再沿线步进找穿透深度。测得撞墙 113 次事件里只有 1 帧仍有重叠，最远推进到墙面之前，从不穿到另一侧，弹跳离地 0.33 m 后回位。
- **失效重建**：车被传送/重置（位移 >3 m 或高度 >1.8 m）或换车型时自动重建仿真，避免脏状态。

回归：`veh8-demo/test.js` 29 项（纯物理）+ 适配层 14 项（假 canOccupy）全绿；在真实游戏页面里跑适配层 180 帧无 NaN、无控制台报错；`classic`/`city` 两档行为与文字未变。切档存 `roadster-driving-v41`，删掉这个 key 或选回原版即完全回到旧物理（两个 script 标签也可留着，不选就不生效）。

还没做的两件：① 车轮高度仍走原 `wheelLocal`，四轮各自的上下跳动没有单独映射（需要改 `h2` 里 `localPosition`）；② 冰面/湿地的 μ 分区没接（需要游戏的材质分区查询）。

## 5b. 物理补全（本次）

模型侧修了 4 个真 bug / 缺项，另补 4 项物理能力（`veh8.js`）：

| 项 | 问题 | 修法 | 验证 |
|---|---|---|---|
| 挂点变换 | `toWorld` 把 yaw 当成小坡角用（`hx = lx + lz*yaw`），车头一转挂点就飞到几米外，连杆把轮子拽散、车体自旋 | 改成真正的 yaw+pitch+roll 旋转变换 | 直线/转向/900 帧极限输入的 spread 从 20.6 m 降到 1.5 m |
| 偏航力矩 | 叉积符号写反（`rx*Fz - rz*Fx`） | 改为 `M_y = rz*Fx - rx*Fz` | 转向方向与理论一致，不再发散 |
| 摩擦圆缩放 | 饱和时 `fX/dem*gripLong` 把力放大了 | 只除以 dem 缩回椭圆内 | 四轮利用率恒 ≤1（实测 max=1.0000） |
| 连杆改变整车动量 | 结构力是内力却净改变车体速度，coast 出现约 12× 的假阻力 | 先算连杆再扣掉四轮均值（只在轮间重新分配） | coast 单帧减速 0.169（滚阻+空阻解析值 0.16）✓ |
| 倒车 | `sign(0)=0`，停住踩刹车推不动 | 制动分支只对前进速度生效，停稳后转倒车并限 `reverseSpeed` | 2.5 s 内到 −6.33 m/s，上限 ≤7 ✓ |
| 轴荷转移 | 抓地上限只看 μ | 按实测体加速度算 tl/ts，四轮 share 重分配，抓地上限 ∝ share | 制动时前轴对 0.420 / 后轴对 0.080，Σshare=1.0000 ✓ |
| 制动分配 + 手刹 | 无前后分配、无手刹 | `brakeBias=0.62`；`handbrake` 只锁后轴并把后轮侧向抓地按 `hbLatCut=0.16` 砍掉 | 20 m/s 制动距离 13.1 m；同舵角下侧偏角 1.23°→16.59°（甩尾）✓ |
| 坡道与高速转向 | 坡上重力分量缺失；转向不随速衰减 | world 返回 `gx/gz`（中心差分）→ 轮上加 `-g·∂h`；`maxSteer/(1+v·0.03)` | 空挡下滑 2.53 m、全油门爬升 Δz +6.81、小油门爬不动、峰值 pitch 22.9° ✓ |
| 侧偏刚度标定 | `deflectK=9` 太软，侧向力永远碰不到摩擦圆上限（手刹因此无效） | 提到 38 m/s²/rad（≈0.1 rad 滑角到 1 g） | 稳态横摆增益 0.048 vs 刚性理论 0.056（合理不足转向）✓ |

回归：`test.js` 29/29、`test2.js` 25/25、`test3.js`（适配层）14/14。
浏览器端在游戏页面内跑 400 帧（刹车→倒车→转向→手刹→撞墙）：hits=7、NaN=0、倒车 −6.92 m/s、横摆累计 76°、零控制台报错；`classic` 档仍 enabled=false 且行为不变。

### 仍需你在真机上定调的两点
1. **手刹与甩尾强度**：`hbLatCut=0.16 / handbrakeA=3.2 / deflectK=38` 是按真实量级取的值，没玩过实车手感，可能太灵或太钝；改这三个数即可，不用动结构。
2. **游戏侧 per-wheel 行程在平路上恒为 0**：适配层把地面当成平面（`makeGround` 返回常数），所以四轮上下差只在有起伏时才出现——实测过坡时去均值差达 0.207 m（被 `wheelLift` 夹到 ±0.11 内），城市平路上是 0，属正常。要看到过坎时单个轮子先起后落，得把游戏的道路/坡面高度函数接进 `makeGround`（目前只接了 `canOccupy` 做碰撞）。

## 5c. 地形跟随 + 可调路感抖动（本次）

1. **地面高度接的是游戏现成的射线 `U2(origin, dir, dist, ground?, surfaces?, expand?, filter)`**
   - `main.js` 的 m() 锚点多传一个 helper：`{ray:U2, V3:o.position.constructor}`（用实例构造函数，不依赖压缩名 `T`）。
   - 轮下高度 = 从轮子当前高度上方 1.6 m 向下打 7 m；结果相对**出生路面**归一化，所以城市车自己的 y 基准不会被顶飞。
   - 每车一个 `Map` 缓存（约 1.5 m 网格），坡度用缓存里的邻格做中心差分，**不额外发射线**；射线抛异常 30 次即永久退回平面。
   - 之前踩的坑：① 探针起点固定在出生高度，车爬坡 1.6 m 后就再也探不到地面 → 静默退回平面（现象是「坡度完全没生效」）；② 我写的相对高度自检 `clampV(rel, ±1.6)` 把爬升也夹死了（现象是车只能爬 1.2 m）；③ 缓存挂在模块上、年龄计数挂在车上，后建的车会读到前车留下的 0。
2. **海拔拆成两段**：`car.climb`（四轮地面均值）+ `car.hop`（相对地面弹跳，限 0~1.6 m）→ `position.y = baseY + climb + hop`；爬升与回弹不再互相顶掉。
3. **路感抖动做在位置域**：`roadNoise(0..1) × roadNoiseA(0.055 m)` 作为路面起伏直接加在接地面上。力域抖动会被接地钳制全部吃掉——实测加 4.2 m/s² 的垂直力，轮子位移是 0.0000 m。
4. **设置面板新增「轮模路感」滑块**（0–100%，默认低配 15%/标准 25%），存 `roadster-w8-jitter`：
   - `setJitter` 只改内存里各仿真的 cfg，不在滑块 input 里写盘（一秒几十次的同步 `setItem` 正是我在评审里点名的反模式）；落盘交给面板的 250 ms 去抖。
   - 低配缩减只作用在「用户从没设过」的默认值上——原来的写法每次刷新都再乘 0.6，档位会从 25% 衰减到 15%→9%→…（实测复现过，已修）。

验证（`test3.js` 22 项，含这批新增）：
- 坡率 0.16 的斜坡跑 5 s：车抬升 3.96 m，解析值 4.02 m（误差 1.5%）；前后轮地面差 0.481 m；pitch 8.8°（= atan 0.16）；`wheelLifts` 峰值触到 0.11 m 上限。
- 抖动 0% 时四轮高度差 = 0.0e+0（无噪声泄漏）；70% 时轮间偏差均 0.0131 m、峰值 0.0181 m，车身 0.0274 m，均在设定幅值内。
- 浏览器端三次刷新：抖动值 0.15 → 拖到 60%（即刻生效、700 ms 后才落盘）→ 连续两次刷新都保持 0.6（衰减 bug 已消失）；射线恒抛异常的 helper 跑 200 帧：逃逸异常 0、数值全有限、零控制台报错。


## 5d. 标签页封面换成 Roadster
- 新文件由 `ui/vehicles/roadster2.png`（512×288 横构图、透明底）用 Pillow 生成：
  `ui/favicon-32.png`（纯剪影、亮灰 #e8f2f6、250 B）、`ui/favicon.png`（细节版 64×64、2.6 KB）、`ui/apple-touch-icon.png`（180×180）。
  原图直接当 favicon 会被塞进方形框里压扁，所以统一裁进圆角徽标并按尺寸换风格——16px 下细节版实测是模糊斑块，剪影版才认得出车形。
- `index.html` 的 `<link rel="icon">` 从 `speedometer.svg` 换成上述两个 png，另加 `apple-touch-icon`。
- 顺带：`ui/roadster-load.png` 与 `ui/vehicles/roadster2.png` 是同一文件的两个副本（md5 一致），启动页本来就是 Roadster，无需改动。

## 5e. 重复贴图去重
- `ui/roadster-load.png` 与 `ui/vehicles/roadster2.png` md5 相同（`7a855f4e…`，各 78 726 B）。删除前者，启动页 `<img>` 直接指向 `./ui/vehicles/roadster2.png`。
- 效果：仓库资源少 78 726 B；冷访问少一次同字节请求（启动页 + 车库卡片共用同一 URL 缓存）。实测图片请求清单里 `roadster2.png` 出现 1 次、`roadster-load.png` 0 次，无 4xx、无控制台报错，启动图 `naturalWidth=512×288` 渲染正常。
- 另一处更大的重复（**未改，待决定**）：`main.js` 里 `var Wi={taxi:{high,low},suv:{high,low},van:{high,low}}`，三张 `low` 的 1024×256 PNG 实测就是三张 `high` 的 2048×512 的等比缩放副本（BOX 缩放后通道均值差 0.02–0.03）。这 3 张占 bundle **319 438 B（4.38%）**、gzip 传输约 94 KB，且启动时多解码 3 张 PNG。可改成运行时由 `high` 降采样生成 `low`（保留低端机内存优势），或让 `low` 直接复用 `high`（省得多但低端显存翻倍，不推荐）。

## 5f. 电机/喷气改为实时合成（可切回采样）
- 新文件 `ui/sfx-synth.js`：纯 WebAudio，9 个节点。
  - 电机：3 段振荡器（锯齿 1× / 方波 2.02× / 锯齿 4.07×）+ 带通电流噪声底 + 5.7 Hz LFO 微抖，经低通（截止≈基频×4.2）输出。
  - 喷气：共享噪声 → 带通（中心 240→1824 Hz 随强度上升）+ 低频隆隆支路，`playbackRate` 跟 `jetRate`。
  - 全部参数走 `setTargetAtTime`（时间常数 0.03~0.09 s），不产生咔哒/拉链噪声；静音 4 s 后自动 `suspend()` 上下文省电。
- **驱动量**：直接复用游戏里已有的 `Vc(state, input)` 输出 `motorGain / motorRate / jetGain / jetRate`。
  查证：`Vc` 中 `n = mode==="air" ? hypot(velocity.x,velocity.z) : |A.speed|`，再 `motorRate=.7+i^0.65*1.9+(boosting?.15)`；函数体里**没有 `wheelRoll`** —— 即音高跟电机/车速走，不受轮胎滚转（打滑、空转）影响，正是要求。油门额外给 16% 转速 flare。
- `main.js` 只加 3 处守卫：
  1. `function s(){…}` 开头 → 合成模式下直接返回（否则 `s()` 会先于我的守卫启动 `<Audio>`，把 wav 下载并播起来——实测就是这样泄漏了 295 KB，已修）；
  2. `update()` 里 `let m=Vc(f,d);` 之后 → 走合成就 `return`，不再改 element.volume/playbackRate；
  3. `function c(){…}` 静音里 → 同步 `__SFX__.silence()`；
  另外把 `new Audio(url)` 改成 `new Audio()` + 首次播放时才赋 src（懒加载），所以选合成时两个 wav **一次都不下载**。
- 设置 → 声音 → 新增「音源」下拉：`实时合成`（默认）/ `采样音频`，存 `roadster-sound-source`；状态行实时显示当前基频。原有的「行驶与喷气音效」开关与音量滑块对两种模式都生效（音量/静音判定在 `Hr()` 内部，先于我的分支）。

实测：
- 纯映射 11 项（`veh8-demo/sfx-map.test.js`）：基频单调 57→562 Hz、怠速 72 Hz（手机外放可闻）、给油 flare 195→242 Hz、喷气中心 240→1824 Hz、越界输入 0 异常。
- 时域声学（`sfx-browser-probe.js`，AnalyserNode，`--autoplay-policy=no-user-gesture-required`）：怠速 −25.1 / 巡航 −19.9 / 高转 −16.4 dBFS，加喷气峰值 0.492（+36%）；音量 0 与空载均为 −180 dBFS 数字静音。
- 游戏主循环自测（真实手势解锁后）：`__SFX__.state()` 显示 built、ctx running、playing=true、基频随加速从 71→128 Hz 变化；**synth 模式整场 0 个 wav 请求，切 sample 模式后两个 wav 正常加载播放**；两种模式都无控制台报错。
- 节省：默认路径下每次访问少下载 295 464 B（gzip 收益接近 0，因为 WAV 几乎不可压缩）。

## 6. 真正的瓶颈仍是合批粒度


低配默认 631 / 帧里，约 496 是普通 Mesh、111 是 InstancedMesh，且与区块半径几乎线性相关。
`y4()` 只在 `isMeshLambertMaterial` 时跨颜色合批（key 用 `["lambert",map.uuid,side,…]`，颜色烘进顶点色）；
其余材质按 `material.uuid` 分组 → 每种颜色一个 draw。街边道具用的是 `MeshStandardMaterial` 系（`c1(color)` 按颜色缓存），所以合不起来。
**下一步收益最大的改动**：把 `y4()` 的分组合并条件放宽到「同 map / 同 side / 同透明态的 Standard 材质也按颜色烘顶点合并」，预计低配帧提交能从 ~500 降到 ~120。这属于改写打包产物里的合批函数，需要单独验证，没有放进本次补丁。

## 5g. GTA 警车追击系统（通缉分级 + 视锥外生成）

把 GTA 模式下原有的「监控人/音响人」地面追捕替换为警车追击，复用现有追击系统的**通缉状态机**（`fA()`，1 星警戒 / 2 星警告 / 3 星出动）与**导航**（`uA().route/clearLine/nearest`），不改动破坏检测（`report`）与状态机本身。

新增 `ui/gta-pursuit.js`（纯函数可单测），`main.js` 只注入 4 个单行锚点：

| 位置 | 锚点 | 改动 |
|---|---|---|
| `dA()` 内 `function w(x){...}` | `function w(x){let M=i(),B=[];for(let D of[40,48,56])` | 前置 `if(window.__GTA__)return!1` —— GTA 下不再生成人形追捕者 |
| `C=dA({...})` 之后 | `return!v2.some(...)}}),B=IA({scene:i,...` | 构建 `window.__GTA_BRIDGE__`（V3 / nav / makePolice / h2 / wheelRadius / getPlayer / getCamera / dropCar / state）并 `__p.init()` |
| 主循环 `C.update(N)` | `(C==null||C.update(N)),i5.update(N,{camera:o` | 逗号表达式追加 `window.__GTA_PURSUIT__&&window.__GTA_PURSUIT__.update(N)`（人机赛短路不触发） |
| 城市复位 `C.reset()` | `K0=74321,w2.clear(),C==null||C.reset(),m0=0` | 追加 `window.__GTA_PURSUIT__&&...reset()` |

行为映射（通缉等级 → 警车）：

| 等级 | 地面警车 | 飞行警车 | 行为 |
|---|---|---|---|
| 1 星（idle） | 1 辆 | 0 | 守法：在玩家周边道路随机巡航（6.5 m/s），不追击 |
| 2 星（warning） | 1 辆 | 玩家 y>3 时 1 辆 | 激进：沿 `nav.route` 尾随，到 9 m 内减速保持（17 m/s）；飞行警车升到玩家上方 |
| 3 星（pending/chasing） | 2 辆 | 1 辆 | 狂暴：地面全速冲撞（26 m/s），`clearLine` 通畅时直线直取玩家；飞行警车按玩家水平速度预测提前量（19 m/s） |

生成：在摄像机视锥外、玩家背后/侧后方（候选角从 180° 向两侧 25.8° 步进展开），`nav.nearest` 落点须距玩家 26–75 m、不与其他警车重叠。`makePolice` 复用 `b2(..., "police")`（与刷车池同参数 `o0=true`，跳过占用检测）。

碰撞与清理：
- 地面警车距玩家 <2.8 m 且速度 >5 → 撞上提示（`pursuit-status` 文案覆盖 1.6 s），警车刹车；
- 飞行警车距玩家 <4 m 且玩家 y>2 → 「PULL UP」提示（当前只提示，不把玩家拉落）；
- 玩家撞碎警车（走原 `k4` 破坏）→ 该警车 `prop.broken` 自动移出追击队列；追击结束/冷却/城市复位 → `dropCar` 把警车移到 (0,−2000,0) 并 `broken` 标记。

验证（沙盒无 GPU，`node` mock 桥接 35 项全绿）：纯映射（等级→数量/速度/角度）＋完整 300 帧循环（2 地面+1 飞行生成、狂暴直冲逼近玩家<15 m、撞击提示、飞行升空 y=4、level2 玩家飞高才升空、冷却/reset 清空、dropCar 计数）；所有位置/速度数值有限无 NaN。

未做（按需求清单留待后续）：地面/空中警车**撞破薄弱墙与围栏**、可破坏建筑标记、玩家被空中撞击后的真实跌落与「pull up」强制拉杆（当前为提示）。

## 5h. 3D 引擎离线化（去除 CDN 依赖）

把 `police-viewer.html` 的 Three.js 从 jsDelivr CDN 改为本地文件，使整个项目不再依赖外网加载三维引擎。

- 新增 `lib/three.min.js`（three@0.128.0，约 589 KB）与 `lib/OrbitControls.js`（约 26 KB），下载自 jsDelivr 的固定版本。
- `police-viewer.html` 的 `<script src>` 由 `https://cdn.jsdelivr.net/npm/three@0.128.0/...` 改为 `./lib/three.min.js` / `./lib/OrbitControls.js`；载入失败提示同步去掉「检查网络」措辞。

说明：主游戏 `main.js` 已内置 Three.js r162（`revision:"162"`，WebGLRenderer 等核心类均在文件内，无 `import/require("three")` 外部模块），本就离线；本次仅统一了独立查看页。`main.js` 中仍有一处 `toy-sdk.js`（B 站平台统计 SDK）动态加载，属平台集成而非三维引擎，未在本次范围。

## 5i. GitHub + LittleSkin 账号登录（OAuth 设备代码流）

新增登录功能，支持 **GitHub** 与 **LittleSkin** 两种方式，均走 OAuth **设备代码流**（Device Flow）：点登录 → 弹窗显示验证码 → 打开授权页输入验证码并授权 → 前端轮询自动登录。登录后设置面板显示头像/昵称，提交建议时自动附带登录身份。

**为何用设备流 + 中继**：本项目是纯静态 GitHub Pages，无后端。设备流不需要 `client_secret`（两平台均如此），天然适合公开客户端；但两个平台的令牌端点都**不返回 CORS 头**（GitHub 的 `github.com/login/*` 与 LittleSkin 的 `open.littleskin.cn/*` 均实测无 `Access-Control-Allow-Origin`），浏览器无法直连，因此新增一个极简 **Cloudflare Worker** 做纯转发中继。

| 文件 | 说明 |
|---|---|
| `cf-worker.js`（新） | Cloudflare Worker 中继，路由 `/gh/device/code`、`/gh/access_token`、`/ls/device_code`、`/ls/token`；仅转发请求体、不存任何密钥 |
| `ui/auth.js`（新） | 登录模块：设备流 + 验证码弹窗 + 轮询 + 用户信息（直连 `api.github.com/user` / `littleskin.cn/api/user`，均支持 CORS）+ 登录态 localStorage（**只存身份展示信息，不存 access_token**）+ `window.__AUTH__` 身份接口 |
| `index.html` | 设置面板新增「账号」区块（登录按钮 / 登录态 / 退出），新增登录弹窗，加载 `ui/auth.js` |
| `ui/feedback.js` | 提交建议时自动附带登录身份（`account` 字段，如 `GitHub · xxx`） |

**部署前必填（见 `ui/auth.js` 顶部 CONFIG）**：
- `github.clientId`、`littleskin.clientId`、`workerUrl`（Cloudflare Worker 地址）

**平台侧准备**：
- GitHub：注册 OAuth App 并**勾选 Enable Device Flow**，取 Client ID（不需要 Client Secret）
- LittleSkin：创建 OAuth2 应用，回调 URL 设为 `https://open.littleskin.cn/oauth/callback`，并**发邮件工单申请「设备代码流白名单」**（官方一周内审核，首次进测试模式仅允许创建者本人授权）

验证：`node --check` 语法全过；纯函数单测（workerPath / buildDeviceBody / buildPollBody / interpretPoll / normalizeUser）全绿；`index.html` 无重复 id。

### 5i 补记：中继后端落地为 Railway（替代 Cloudflare Worker）

原方案用 Cloudflare Worker 做 OAuth 中继，最终落地改为 **Railway 后端**（国内访问更稳、与用户已有 Railway 账号一致）：

- 后端代码放独立**私有仓库** `yanyue76/roaster`（闭源），零第三方依赖的 Node 服务 `server.js`，路由与前端 `workerPath()` 一一对应（`/gh/device/code`、`/gh/access_token`、`/ls/device_code`、`/ls/token`，另加 `/health` 健康检查）。
- `ui/auth.js` 的 `CONFIG.workerUrl` 已填 Railway 公网地址 `https://roaster-production-bf6f6496.up.railway.app`，前端无需改路径。
- 后端已实测：`/health` 返回 `{"ok":true,...}`；转发 GitHub 返回上游真实 `{"error":"Not Found"}`、LittleSkin 返回 `invalid_client`；CORS 预检 204。
- 仍待填：`CONFIG.github.clientId` 与 `CONFIG.littleskin.clientId`（OAuth 应用申请后填入即可生效）。

### 5i 补记 2：填入 GitHub Client ID

`CONFIG.github.clientId` 已填 `Ov23liThsFrPYcSYTYPB`（用户申请的 GitHub OAuth App）。后端实测该 client_id 有效，但 GitHub 侧尚未勾选 **Enable Device Flow**（返回 `device_flow_disabled`），待用户在 OAuth App 设置里勾选后即可完整登录。LittleSkin client_id 仍待申请。

### 5i 补记 3：填入 LittleSkin Client ID

`CONFIG.littleskin.clientId` 已填（用户申请的 LittleSkin OAuth2 应用）。后端实测当前返回 `invalid_client: Client was not found or not whitelisted`——client_id 格式合法，判断为**设备流白名单尚未生效**（LittleSkin 设备流需邮件申请白名单，官方约一周审核）。待白名单生效后即可完整登录，前端无需再改。

### 5i 补记 4：更正 —— 误将 Client Secret 当作 Client ID

上一补记误把 LittleSkin 的 **Client Secret** 填进了 `littleskin.clientId`（用户澄清 `aJ8bKmvzUdAxNPDlOb6yQhmqF4vab5bbUJbw0M0M` 实为 Secret）。已从前端移除该值并回滚为空，等待用户提供真正的「客户端 ID」。设备流不需要 client_secret，前端也不应存放任何 Secret。

### 5i 补记 5：重建应用后更新 LittleSkin Client ID（1848 → 1853）

用户删除并重建了 LittleSkin OAuth2 应用（名称仍为「特斯拉」），新客户端 ID 为 **1853**（旧 1848 作废，旧 Secret 也随之作废）。已更新 `CONFIG.littleskin.clientId`。设备流白名单仍需邮件申请（实测仍返回 `not whitelisted`）。

## 5j. 登录改为 OAuth 授权代码流（直接跳转授权页，去掉验证码）

把原先的「设备代码流」（弹验证码）换成「**授权代码流**」：点登录直接跳转平台授权页，授权后跳回站点自动登录，全程无需手输验证码。

原因：授权代码流需要 `client_secret` 兑换 token，而 secret 不能放公开前端；现已有了 Railway 后端（`roaster`），secret 可安全放在后端环境变量里，条件成熟。

| 文件 | 改动 |
|---|---|
| `ui/auth.js`（重写） | 设备流 → 授权代码流：`buildAuthorizeUrl` 跳转、`handleCallback` 检测回调 `?code=`、`exchangeCode` 走后端 `/gh/exchange` `/ls/exchange` 换 token；`state` 防 CSRF（GitHub）；`sessionStorage` 存 pending 识别平台；登录态仍只存身份展示信息不存 token |
| `index.html` | `auth-dialog` 移除验证码 / 复制 / 打开授权页元素，只留状态文字 + 关闭 |

后端 `roaster`（私有仓库）同步新增 `/gh/exchange`（→ `github.com/login/oauth/access_token`）与 `/ls/exchange`（→ `littleskin.cn/oauth/token`）两条兑换路由，从环境变量 `GITHUB_CLIENT_SECRET` / `LITTLESKIN_CLIENT_SECRET` 注入 secret，不落代码、不进日志。

验证：`node --check` 语法通过；纯函数单测 30 项全绿（配置 / state 生成 / 授权 URL / 兑换体 / 结果解析 / 用户归一化）；后端本地实测 `/gh/exchange` 转发到 GitHub 返回 `incorrect_client_credentials`（secret 注入生效、链路通）、`/ls/exchange` 返回 `authentication failed`；`index.html` 无重复 id。

部署前需配置：Railway 环境变量 `GITHUB_CLIENT_SECRET`、`LITTLESKIN_CLIENT_SECRET`；LittleSkin OAuth 应用回调 URL 需由 `https://open.littleskin.cn/oauth/callback` 改为 `https://yanyue76.github.io/htmls/`。
