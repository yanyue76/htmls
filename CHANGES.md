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

## 6. 真正的瓶颈仍是合批粒度


低配默认 631 / 帧里，约 496 是普通 Mesh、111 是 InstancedMesh，且与区块半径几乎线性相关。
`y4()` 只在 `isMeshLambertMaterial` 时跨颜色合批（key 用 `["lambert",map.uuid,side,…]`，颜色烘进顶点色）；
其余材质按 `material.uuid` 分组 → 每种颜色一个 draw。街边道具用的是 `MeshStandardMaterial` 系（`c1(color)` 按颜色缓存），所以合不起来。
**下一步收益最大的改动**：把 `y4()` 的分组合并条件放宽到「同 map / 同 side / 同透明态的 Standard 材质也按颜色烘顶点合并」，预计低配帧提交能从 ~500 降到 ~120。这属于改写打包产物里的合批函数，需要单独验证，没有放进本次补丁。
