/* wheel8.js —— 八点轮模接到「城市车辆」的适配层
   依赖 veh8.js（window.__VEH8__）。游戏侧只需 3 个锚点：
     m() 开头接管步进 / rA() 记住档位 / h2 无需改（车身倾斜走 feedback.state）
   坐标对齐：游戏城市车 forward = (-sin yaw, -cos yaw)，本模型 forward = (sin h, cos h)
             => h = yaw + PI，写回时 yaw = h + PI（自反）
   海拔：城市车的 position.y 由游戏道路决定、不由本模型改；模型的腾空走 feedback.state.heave（h2 已支持） */
(function () {
  var V = window.__VEH8__;
  if (!V) { window.__WHEEL8__ = null; return; }

  var on = false;
  var PI = Math.PI;
  /* 路感抖动 0..1，存 roadster-w8-jitter。
     低配只在「用户从没设过」时给一个更小的默认值——写回磁盘后不能再叠加缩放，
     否则每次刷新都被乘一遍 0.6，档位会一路衰减到 0。 */
  var jitter = window.__DEVICE_PROFILE__ === 'low' ? 0.15 : 0.25, sjv = NaN;
  try { sjv = parseFloat(localStorage.getItem('roadster-w8-jitter')); } catch (e) { }
  if (isFinite(sjv)) jitter = Math.max(0, Math.min(1, sjv / 100));
  function setJitter(v) {
    jitter = Math.max(0, Math.min(1, v));
    for (var i = 0; i < sims.length; i++) sims[i].sim.cfg.roadNoise = jitter, sims[i].cfg.roadNoise = jitter;
    /* 不在这里写 localStorage：滑块 input 一秒能触发几十次，同步写盘会卡主线程，
       持久化交给设置面板里那个 250ms 去抖的监听 */
  }

  function enabled() { return on && !!V; }
  function setMode(v) { on = !!v; if (!on) sims.length = 0; }

  var sims = [];      // { car, sim, baseY, last:[x,y,z] }
  function find(car) {
    for (var i = 0; i < sims.length; i++) if (sims[i].car === car) return sims[i];
    return null;
  }

  /* 由车型参数表推导模型 cfg */
  function cfgFor(E) {
    var wb = E.wheelbase || 2.6, r = E.wheelRadius || 0.36;
    return {
      wheelbase: wb,
      track: Math.max(1.35, Math.min(2.1, wb * 0.66)),
      wheelR: r,
      upperRise: (E.playerHeight || 1.25) * 0.55 + 0.25,
      engineA: Math.max(4, (E.acceleration || 9) * 1.15),
      brakeA: Math.max(8, (E.acceleration || 9) * 1.6),
      maxSteer: E.steerLimit || 0.5,
      rollA: 2.2,
      bounceRest: 0.32, popV: 0.3, minPopV: 0.4, maxPopV: 5.5,
      subSteps: 4,
    };
  }

  function build(car, E, canOccupy, helper) {
    var cfg = cfgFor(E);
    cfg.roadNoise = cfg.roadNoise || jitter;
    /* 位置钳制式接地：车体在 y=baseY 的平面上跑，地形高度归游戏管 */
    var h0 = car.yaw + PI;                       /* 模型朝向 h = 游戏 yaw + 180° */
    var sim = V.create(cfg, { groundY: 0, yaw: h0 });
    var iv = [Math.sin(h0) * (car.speed || 0), 0, Math.cos(h0) * (car.speed || 0)];
    /* 把轮子瞬移到车当前位置（模型的 create 只放在原点） */
    for (var i = 0; i < sim.wheels.length; i++) {
      var w = sim.wheels[i];
      w.pos = [car.position.x + w.lx, cfg.wheelR, car.position.z + w.lz];
      w.vel = [iv[0], 0, iv[2]];
    }
    sim.body.vel = [iv[0], 0, iv[2]];
    recenterInto(sim);
    var S = { car: car, sim: sim, cfg: cfg, baseY: car.position.y, canOccupy: canOccupy, helper: helper,
      down: helper && helper.V3 ? new helper.V3(0, -1, 0) : null, cache: new Map(), bad: 0,
      last: [car.position.x, car.position.y, car.position.z], restY: cfg.wheelR, gRef: car.position.y };
    if (helper && typeof helper.ray === 'function') {
      var y0 = probeY(S, car.position.x, car.position.z, cfg.wheelR);          /* 出生点路面作为 0 参考 */
      if (y0 !== null) S.gRef = y0;
    }
    sims.push(S);
    return S;
  }

  function recenterInto(sim) {
    var x = 0, y = 0, z = 0;
    for (var i = 0; i < sim.wheels.length; i++) { x += sim.wheels[i].pos[0]; y += sim.wheels[i].pos[1]; z += sim.wheels[i].pos[2]; }
    sim.body.pos = [x / 4, y / 4, z / 4];
  }

  /* 用游戏的 canOccupy 布尔查询反推轴对齐法线（城市的障碍基本是 AABB） */
  function freeAt(S, x, y, z, yaw) {
    if (!S.canOccupy) return true;
    var p = S.car.position.clone();
    p.x = x; p.y = y + 0.02; p.z = z;
    try { return !!S.canOccupy(S.car, p, yaw + PI); } catch (e) { return true; }
  }

  function makeResolver(S) {
    return function (p) {
      var yawModel = S.sim.body.yaw;
      if (freeAt(S, p[0], S.baseY, p[2], yawModel)) return { hit: false };
      var v = S.sim.body.vel, sp = Math.sqrt(v[0] * v[0] + v[2] * v[2]) || 1;
      var wantX = -v[0] / sp, wantZ = -v[2] / sp;
      var dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]], D = 0.22;
      var bn = null, best = -2;
      for (var i = 0; i < 4; i++) {
        var d = dirs[i];
        if (!freeAt(S, p[0] + d[0] * D, S.baseY, p[2] + d[1] * D, yawModel)) continue;
        var dot = d[0] * wantX + d[1] * wantZ;
        if (dot > best) { best = dot; bn = d; }
      }
      if (!bn) bn = [wantX, wantZ];
      /* 试探退到边界的距离当穿透深度 */
      var pen = D;
      for (var t = 0.06; t <= 0.6; t += 0.09) {
        if (freeAt(S, p[0] + bn[0] * t, S.baseY, p[2] + bn[1] * t, yawModel)) { pen = t; break; }
        pen = t;
      }
      return { hit: true, nx: bn[0], nz: bn[1], up: true, penetration: Math.min(0.6, pen) };
    };
  }

  /* 地面高度：优先用游戏的射线 U2（路面/隧道面/道具都算），返回相对本车出生路面的高度。
     射线拿不到或异常就退回理想平面（与旧版行为一致）。
     缓存必须挂在各车身上：共享缓存 + 每车自增计数会让后建的车读到前车留下的 0。 */
  function probeY(S, x, z, y) {
    var H = S.helper;
    if (!H || typeof H.ray !== 'function') return null;
    var key = (Math.round(x * 0.6667) + 8192) * 16384 + (Math.round(z * 0.6667) + 8192);
    var refY = S.gRef + (typeof y === 'number' ? y : 0.4);
    var c = S.cache.get(key);
    if (c !== undefined) return c;
    var y;
    try {
      var oy = S.gRef + (typeof y === 'number' ? y : 0.4) + 1.6;   /* 起点跟着轮子当前高度，爬坡后才不会探空 */
      var r = H.ray(new H.V3(x, oy, z), S.down, 7, true, true, 0, null);
      if (!r || !r.point) return null;
      y = r.point.y;
    } catch (e) {
      S.bad = (S.bad || 0) + 1;
      if (S.bad > 30) S.helper = null;        /* 射线不可用就彻底退回平面 */
      return null;
    }
    if (typeof y !== 'number' || !isFinite(y) || Math.abs(y - refY) > 4.5) return null;
    S.cache.set(key, y);
    if (S.cache.size > 6000) S.cache.clear();
    return y;
  }

  function makeGround(S) {
    return function (x, y, z) {
      var yr = probeY(S, x, z, y);
      if (yr === null) return { y: 0, mu: 1 };
      var rel = yr - S.gRef;
      rel = clampV(rel, -9, 9);
      /* 坡度：从同一次缓存里取相邻格点，不再额外发射线 */
      var e = 0.9;
      var ax = probeY(S, x + e, z, y), bx = probeY(S, x - e, z, y);
      var az = probeY(S, x, z + e, y), bz = probeY(S, x, z - e, y);
      return {
        y: rel, mu: 1,
        gx: ax !== null && bx !== null ? (ax - bx) / (2 * e) : 0,
        gz: az !== null && bz !== null ? (az - bz) / (2 * e) : 0
      };
    };
  }

  var clampV = function (v, a, b) { return v < a ? a : v > b ? b : v; };

  /* 每帧：模型推进 -> 写回 position/yaw/speed/steering/feedback */
  function step(car, dt, throttle, steer, brake, E, canOccupy, helper) {
    if (!(dt > 0)) return;
    var S = find(car);
    if (S && S.cfg.wheelbase !== (E.wheelbase || 2.6)) { sims.splice(sims.indexOf(S), 1); S = null; }
    if (S && helper && !S.helper) { S.helper = helper; if (!S.down) S.down = new helper.V3(0, -1, 0); }
    if (S) {
      var dx = car.position.x - S.last[0], dz = car.position.z - S.last[2], dy = car.position.y - S.last[1];
      if (dx * dx + dz * dz > 9 || Math.abs(dy) > 1.8) { sims.splice(sims.indexOf(S), 1); S = null; }   /* 被传送/重置 -> 重建 */
    }
    if (!S) S = build(car, E, canOccupy, helper);
    S.canOccupy = canOccupy;
    S.sim.world = { ground: makeGround(S), resolve: makeResolver(S), speedLimit: Math.max(8, (E.maxSpeed || 20) * 1.25) };

    /* 模型自己持有朝向：只在重建时对齐，绝不每帧覆盖（否则转不了向） */
    /* 游戏侧约定：p=油门 0..1，w=刹车踏板布尔；停住再踩刹车=倒车（分配在模型内部） */
    var cmd = {
      throttle: throttle > 0.02 ? throttle : (brake ? -1 : 0),
      steer: steer,
      brake: throttle > 0.02 && !!brake,
      handbrake: !!car.w8Handbrake
    };
    var ev = V.step(S.sim, cmd, dt, S.sim.world, S.cfg.subSteps);

    var b = S.sim.body;
    var px = clampV(b.pos[0], car.position.x - 1.2, car.position.x + 1.2);
    var pz = clampV(b.pos[2], car.position.z - 1.2, car.position.z + 1.2);
    car.position.x = px; car.position.z = pz;
    /* 腾空走 position.y（h2 里 wheels 与 body 一起抬起）；h2 的 heave 只抬车身、不抬轮子，留 0 */
    /* 海拔 = 地形爬升（四轮地面均值）+ 弹跳/悬架（车身相对地面的起伏），分开限幅 */
    var climb = 0; for (var ci = 0; ci < 4; ci++) climb += S.sim.wheels[ci].groundY;
    climb = clampV(climb * 0.25, -8, 8);
    var hop = clampV(b.pos[1] - S.restY - climb, 0, 1.6);
    car.climb = climb; car.hop = hop;
    car.position.y = S.baseY + climb + hop;
    car.yaw = norm(b.yaw + PI);
    var fx = -Math.sin(car.yaw), fz = -Math.cos(car.yaw);
    car.speed = b.vel[0] * fx + b.vel[2] * fz;
    car.steering = b.steer;

    /* 腾空/倾斜：走 h2 已有的 feedback.state 通道（不碰 position.y，保持贴地） */
    var f = car.feedback;
    if (!f) f = car.feedback = { state: { heave: 0, pitch: 0, roll: 0 }, update: function () { }, reset: function () { } };
    if (!f.state) f.state = { heave: 0, pitch: 0, roll: 0 };
    f.state.heave = 0;
    f.state.pitch = clampV(-b.pitch, -0.28, 0.28);
    f.state.roll = clampV(-b.roll, -0.28, 0.28);

    /* 四轮独立滚转 + 里程：给 h2 的 per-wheel 通道（见 §anchor-3） */
    var w = S.sim.wheels, roll = 0, tv = 0, i;
    for (i = 0; i < 4; i++) { roll -= w[i].spin; tv += w[i].travel; }
    car.wheelRoll = roll / 4;
    car.wheelRolls = [-w[0].spin, -w[1].spin, -w[2].spin, -w[3].spin];
    /* 四轮各自的悬架行程（去掉均值，均值已经进 position.y）-> h2 里逐个轮件抬高 */
    tv *= 0.25;
    car.wheelLifts = [clampV(w[0].travel - tv, -0.11, 0.11), clampV(w[1].travel - tv, -0.11, 0.11),
                     clampV(w[2].travel - tv, -0.11, 0.11), clampV(w[3].travel - tv, -0.11, 0.11)];
    car.wheelSlip = [w[0].slide, w[1].slide, w[2].slide, w[3].slide];
    car.wheelLoad = [w[0].load, w[1].load, w[2].load, w[3].load];
    car.wheelGroundY = [w[0].groundY, w[1].groundY, w[2].groundY, w[3].groundY];
    car.wheelCirc = [w[0].circ, w[1].circ, w[2].circ, w[3].circ];
    car.beta = (function () {
      var lon = w[0].vel[2] * 0; /* 占位，避免未用告警 */
      var bv = S.sim.body.vel, yaw = S.sim.body.yaw;
      var L = bv[0] * Math.sin(yaw) + bv[2] * Math.cos(yaw);
      var T = bv[0] * Math.cos(yaw) - bv[2] * Math.sin(yaw);
      return Math.abs(L) > 0.5 ? Math.atan2(T, L) : 0;
    })();
    S.last = [px, car.position.y, pz];
    return ev;
  }

  function norm(a) { a = (a + PI) % (2 * PI); if (a < 0) a += 2 * PI; return a - PI; }

  window.__WHEEL8__ = {
    enabled: enabled, setMode: setMode, step: step, cfgFor: cfgFor,
    setJitter: setJitter, getJitter: function () { return jitter; },
    clear: function () { sims.length = 0; },
    info: function () { return sims.map(function (S) { return { speed: S.sim.body.vel, hop: S.sim.body.pos[1] - S.restY, wheels: S.sim.wheels.map(function (w) { return [w.contact, +w.pos[1].toFixed(3), +Math.hypot(w.vel[0], w.vel[2]).toFixed(2)]; }) }; }); },
  };
})();
