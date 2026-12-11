/* 八点车模 · 4 轮独立积分 + 4 上部点算重心 · 零依赖
   每帧（可多子步）：
     1 每个轮子单独算 X/Y/Z 加速度（重力只进 Y）、摩擦力、旋转偏转力，积分出下一帧位置
     2 四轮新位置取平均 -> 车身本帧位置
     3 用 4 个上部点算重心 -> 车身姿态与倾斜
     4 防穿模：不停下，按碰撞速度弹开（纵向沿法线 + 竖向弹起）
     5 应用最终位置与姿态
   坐标：x 右、y 上、z 前；heading=0 朝 +z，逆时针为正。质量归一（存的是加速度）。*/
'use strict';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lim = (v, m) => (Math.abs(v) > m ? (v < 0 ? -m : m) : v);
const hyp = (x, z) => Math.sqrt(x * x + z * z);

/* 局部 -> 世界（yaw + pitch + roll 的小角度近似） */
function toWorld(body, lx, ly, lz) {
  const c = Math.cos(body.yaw), s = Math.sin(body.yaw);
  const hz = lz * (1 - 0.5 * (body.roll * body.roll)) - ly * body.roll;
  const hy = lz * body.roll + ly + lx * body.pitch;
  const hx = lx + lz * body.yaw;
  return [
    body.pos[0] + hx * c + hz * s,
    body.pos[1] + hy - hx * body.pitch,
    body.pos[2] - hx * s + hz * c,
  ];
}

function mkWheel(key, lx, lz, r) {
  return {
    key, lx, lz, r,
    pos: [0, 0, 0], vel: [0, 0, 0], acc: [0, 0, 0],
    mu: 1, contact: false, groundY: 0, pen: 0, load: 0,
    deflect: 0, deflectForce: 0, slide: 0,
    spin: 0, odometer: 0,
  };
}

function create(cfg, init) {
  const C = Object.assign({
    wheelbase: 2.5, track: 1.7, wheelR: 0.34, rimDrop: 0.03,
    upperRise: 0.9, upperInset: 0.15,
    gravity: 9.81, springK: 120, dampC: 9, droopMax: 0.30, jounceMax: 0.16,
    engineA: 7.5, brakeA: 11, maxSteer: 0.62, steerRate: 3.0,
    driveRear: true, latGrip: 11.0, longGrip: 12.0, rollA: 2.6,
    deflectK: 9.0, deflectRelax: 0.35, airDrag: 0.35, contactEps: 0.03,
    tieK: 260, tieC: 16, tieCap: 90, subSteps: 4,
    bounceRest: 0.32, popV: 0.3, minPopV: 0.4, maxPopV: 5.5,
    bodyHalf: { x: 0.95, z: 1.85, yTop: 1.35 },
  }, cfg || {});
  const hw = C.track / 2, hb = C.wheelbase / 2;
  const L = [-hw, hw, -hw, hw], Lo = [hb, hb, -hb, -hb], K = ['FL', 'FR', 'RL', 'RR'];  /* +z 为车头 */
  const wheels = K.map((k, i) => mkWheel(k, L[i], Lo[i], C.wheelR));
  /* 上部 4 点：装在对应轮子上方偏内侧，只用来算重心与倾斜 */
  const tops = wheels.map((w) => ({
    of: w.key, lx: w.lx * (1 - C.upperInset / (hw || 1)) * 0.9, lz: w.lz,
    rise: C.upperRise, pos: [0, 0, 0],
  }));
  const yaw = (init && init.yaw) || 0;
  const body = {
    pos: [0, 0, 0], vel: [0, 0, 0], yaw, pitch: 0, roll: 0,
    omega: 0, steer: 0, speed: 0, heading: yaw,
  };
  const st = {
    cfg: C, wheels, tops, body,
    com: [0, 0, 0], tilt: [0, 0], airborne: 0, stats: { pops: 0, lastPop: 0, spread: 0 },
    t: 0,
  };
  /* 初始贴合地面 */
  const gy0 = init && init.groundY != null ? init.groundY : 0;
  for (const w of wheels) {
    const p = toWorld(body, w.lx, C.wheelR + C.rimDrop, w.lz);
    w.pos = [p[0], Math.max(p[1], gy0 + C.wheelR), p[2]];
    w.groundY = gy0;
  }
  recenter(st);
  return st;
}

/* 四轮取平均 -> 车身中心（离群值被摊薄） */
function recenter(st) {
  const ws = st.wheels;
  let x = 0, y = 0, z = 0;
  for (const w of ws) { x += w.pos[0]; y += w.pos[1]; z += w.pos[2]; }
  const n = ws.length;
  st.body.pos = [x / n, y / n, z / n];
  let mx = 0, mz = 0;
  for (const w of ws) { mx = Math.max(mx, Math.abs(w.pos[0] - st.body.pos[0])); mz = Math.max(mz, Math.abs(w.pos[2] - st.body.pos[2])); }
  st.stats.spread = Math.max(mx, mz);
}

/* 世界查询：ground(x,y,z,dir) -> {y,mu,stepped}；resolve -> 穿模结果 */
function defaultWorld() {
  return {
    ground() { return { y: 0, mu: 1.0 }; },
    speedLimit: 26,
    resolve() { return { hit: false }; },
  };
}
/* ---------------- 单帧推进 ---------------- */
/* cmd: { throttle: -1..1 (负=刹车), steer: -1..1, brake: bool }  world: {ground, resolve} */
function step(st, cmd, dt, world, subSteps) {
  const C = st.cfg, W = world || st.world || defaultWorld();
  st.world = W;
  const n = Math.max(1, subSteps || C.subSteps || Math.min(8, Math.ceil(dt / 0.008)));
  const h = dt / n;
  const ev = { hits: [], maxPen: 0, maxSlip: 0, grounded: 4, topSpeed: 0 };

  for (let s = 0; s < n; s++) {
    const b = st.body;
    /* 转向执行器：有限速率，松手回中 */
    const stTarget = clamp(cmd.steer || 0, -1, 1) * C.maxSteer;
    const ds = clamp(stTarget - b.steer, -C.steerRate * h, C.steerRate * h);
    b.steer += (cmd.steer ? ds : -b.steer * Math.min(1, h * 6));
    b.steer = clamp(b.steer, -C.maxSteer, C.maxSteer);
    const thr = clamp(cmd.throttle || 0, -1, 1);

    /* --- 第 1 步：每个轮子单独算 --- */
    let groundedCnt = 0, vLongSum = 0, muAvg = 0;
    for (const w of st.wheels) {
      const G = W.ground(w.pos[0], w.pos[1], w.pos[2], w.vel.slice());
      w.groundY = G.y; w.mu = (G.mu != null ? G.mu : 1) * (w.mulFix || 1);
      const front = w.lz > 0, driven = C.driveRear ? !front : front;

      /* 悬架锚点：由车身位置 + 姿态给出（上一步第 5 步应用的结果） */
      const anchor = toWorld(b, w.lx, C.rimDrop + C.wheelR, w.lz);
      const arm = anchor[1] - w.pos[1];              /* 当前悬架长度 */
      const rest = C.wheelR + C.rimDrop;             /* 自由长度 */
      /* e>0 被拉长（轮子垂过头）-> 弹簧把轮子往上收；e<0 被压缩 -> 把轮子往下顶 */
      const e = clamp(arm - rest, -C.droopMax, C.jounceMax);
      const relVy = w.vel[1] - (b.vel[1] || 0);
      const fSpr = clamp(C.springK * e - C.dampC * relVy, -90, 90);

      /* 前进 / 侧向单位向量 */
      const cy = Math.cos(b.yaw), sy = Math.sin(b.yaw);
      const fwd = [sy, 0, cy], rgt = [cy, 0, -sy];
      const vL = w.vel[0] * fwd[0] + w.vel[2] * fwd[2];
      const vS = w.vel[0] * rgt[0] + w.vel[2] * rgt[2];
      vLongSum += vL; muAvg += w.mu;

      /* X/Z 加速度分解 */
      let aLong = 0;
      if (thr > 0 && driven) aLong = thr * C.engineA * (C.driveRear ? 1 : 1);
      else if (thr > 0) aLong = thr * C.engineA * 0.25;                  /* 非驱动轮跟着被带的阻力补偿 */
      else if (thr < 0) aLong = -Math.sign(vL) * Math.min(Math.abs(vL) * 4 + C.brakeA * -thr, C.brakeA * 2.2);
      else aLong = -Math.sign(vL) * Math.min(Math.abs(vL), C.rollA);     /* 怠速滚阻 */

      /* 旋转偏转：车轮朝向与行进方向夹角 -> 侧向偏转力（受 mu 限制） */
      const slip = (Math.abs(vL) + Math.abs(vS)) < 0.15 ? 0
        : Math.atan2(vS, Math.abs(vL) + 0.001) - (front ? b.steer * 0.85 : 0);
      w.slide = slip;
      w.deflect += (clamp(slip, -0.5, 0.5) - w.deflect) * clamp(C.deflectRelax * h * 60, 0, 1);
      w.deflectForce = -clamp(w.deflect * C.deflectK, -C.latGrip, C.latGrip) * w.mu;

      const gripLong = C.longGrip * w.mu, gripLat = C.latGrip * w.mu;
      const aF = lim(aLong * w.mu, gripLong);
      const aR = lim(w.deflectForce, gripLat);
      /* 横向/纵向连杆：轮子的 X/Z 被悬架摆臂拴在车身挂点上（结构力，不受摩擦限制）
         没有这一条，"四轮各自积分"会让轮子横向飞走、车架散架 */
      const tieX = anchor[0] - w.pos[0], tieZ = anchor[2] - w.pos[2];
      const aTieX = clamp(C.tieK * tieX - C.tieC * (w.vel[0] - b.vel[0]), -C.tieCap, C.tieCap);
      const aTieZ = clamp(C.tieK * tieZ - C.tieC * (w.vel[2] - b.vel[2]), -C.tieCap, C.tieCap);

      /* Y：重力常开（悬空轮自然下落）+ 悬架弹振 + 阻尼 */
      w.acc = [
        aF * fwd[0] + aR * rgt[0] + aTieX,
        -C.gravity + fSpr,
        aF * fwd[2] + aR * rgt[2] + aTieZ,
      ];
      /* 轮子自己的下一帧位置：半隐式，先速度后位置 */
      w.vel[0] += w.acc[0] * h; w.vel[1] += w.acc[1] * h; w.vel[2] += w.acc[2] * h;
      const kd = Math.exp(-h * C.airDrag * (w.contact ? 1.4 : 0.5));
      w.vel[0] *= kd; w.vel[2] *= kd;
      let vH = hyp(w.vel[0], w.vel[2]);
      if (vH > W.speedLimit) { w.vel[0] *= W.speedLimit / vH; w.vel[2] *= W.speedLimit / vH; vH = W.speedLimit; }
      w.pos[0] += w.vel[0] * h; w.pos[1] += w.vel[1] * h; w.pos[2] += w.vel[2] * h;
      /* 接地约束：位置钳到轮心贴地、吃掉向下速度 —— 不陷地、不悬空、不抖动 */
      const surf = w.groundY + C.wheelR;
      if (w.pos[1] < surf) {
        w.pen = surf - w.pos[1]; w.pos[1] = surf;
        if (w.vel[1] < 0) w.vel[1] = 0;
        w.contact = true;
      } else {
        w.pen = 0; w.contact = (surf - w.pos[1]) <= C.contactEps;
      }
      groundedCnt += w.contact ? 1 : 0;
      w.load = w.contact ? Math.max(0.25, C.springK * Math.max(0, -e) / C.gravity) : 0;
      w.odometer += vH * h;
      const vSurf = w.vel[0] * fwd[0] + w.vel[2] * fwd[2];
      w.spin += (vSurf / C.wheelR) * h;
      ev.maxSlip = Math.max(ev.maxSlip, Math.abs(slip));
      ev.topSpeed = Math.max(ev.topSpeed, vH);
    }
    ev.grounded = groundedCnt;

    /* --- 第 2 步：四轮新位置取平均 -> 车身本帧位置 --- */
    recenter(st);
    /* 车身速度 = 四轮速度平均（同样为了摊薄单轮异常） */
    let vx = 0, vy = 0, vz = 0;
    for (const w of st.wheels) { vx += w.vel[0]; vy += w.vel[1]; vz += w.vel[2]; }
    b.vel = [vx / 4, vy / 4, vz / 4];
    b.speed = hyp(b.vel[0], b.vel[2]) * Math.sign(b.vel[0] * Math.sin(b.yaw) + b.vel[2] * Math.cos(b.yaw) || 1);

    /* --- 第 3 步：4 个上部点算重心 -> 姿态与倾斜 --- */
    for (const t of st.tops) {
      const w = st.wheels.find((x) => x.key === t.of);
      t.pos = [w.pos[0], w.pos[1] + t.rise, w.pos[2]];
    }
    let cx = 0, cy = 0, cz = 0;
    for (const t of st.tops) { cx += t.pos[0]; cy += t.pos[1]; cz += t.pos[2]; }
    const q = st.tops.length;
    st.com = [cx / q, cy / q, cz / q];
    /* 俯仰由前轮组 / 后轮组高度差决定，侧倾由左右决定；重心与轮面共同定倾角 */
    const fL = st.wheels[0], fR = st.wheels[1], rL = st.wheels[2], rR = st.wheels[3];
    const frontH = (fL.pos[1] + fR.pos[1]) / 2, rearH = (rL.pos[1] + rR.pos[1]) / 2;
    const leftH = (fL.pos[1] + rL.pos[1]) / 2, rightH = (fR.pos[1] + rR.pos[1]) / 2;
    const kAtt = Math.min(1, h * 14);
    b.pitch += (clamp((rearH - frontH) / C.wheelbase, -0.45, 0.45) - b.pitch) * kAtt;
    b.roll += (clamp((leftH - rightH) / C.track, -0.45, 0.45) - b.roll) * kAtt;
    st.tilt = [b.pitch, b.roll];
    /* 航向：自行车模型 + 抓地力衰减（打滑时转不动） */
    const gripF = clamp(0.25 + 0.75 * (muAvg / 4), 0, 1);
    const omega = (vLongSum / 4 / Math.max(0.6, C.wheelbase)) * Math.tan(b.steer) * gripF;
    b.omega = b.omega + (omega - b.omega) * Math.min(1, h * 12);
    b.yaw += b.omega * h;
    b.heading = b.yaw;

    /* --- 第 4 步：防穿模，不停下、按碰撞速度弹开 --- */
    const R = W.resolve ? W.resolve(b.pos, st) : { hit: false };
    if (R && R.hit) {
      const nx = R.nx || 0, nz = R.nz || 0;
      const sep = Math.max(0, R.penetration || 0);
      /* 位置立刻退出体积：绝不停留在墙里 */
      for (const w of st.wheels) { w.pos[0] += nx * sep * 0.25; w.pos[2] += nz * sep * 0.25; }
      const vn = b.vel[0] * nx + b.vel[2] * nz;           /* <0 = 正在撞进去 */
      const closing = vn < 0 ? -vn : 0;
      /* 弹起量：零减去一个负数 -> 正数；撞得越快弹得越高，贴墙滑行时不再叠加 */
      const pop = closing > 0.15 ? clamp(0 - (-(closing + sep * 2) * C.popV), C.minPopV, C.maxPopV) : 0;
      const jn = (1 + C.bounceRest) * closing;            /* 法向冲量：翻掉接近速度并留一点回弹 */
      for (const w of st.wheels) {
        if (jn) { w.vel[0] += nx * jn * 0.25; w.vel[2] += nz * jn * 0.25; }
        if (R.up !== false && pop) w.vel[1] += pop * 0.25;
      }
      ev.hits.push({ t: st.t + s * h, closing, pop, sep, nx, nz });
      st.stats.pops++; st.stats.lastPop = pop;
      ev.maxPen = Math.max(ev.maxPen, sep);
    }

    /* --- 第 5 步：应用最终位置与姿态（写回车身，供下一帧轮子锚点使用） --- */
    recenter(st);
    st.t += h;
  }
  ev.speed = hyp(st.body.vel[0], st.body.vel[2]);
  ev.slip = ev.maxSlip;
  return ev;
}

function defaultWorld() {
  return { speedLimit: 26, ground: () => ({ y: 0, mu: 1 }), resolve: () => ({ hit: false }) };
}

/* 世界构造助手：起伏地形 + 一堆 AABB 障碍 + 摩擦区 */
function makeWorld(opt) {
  const o = opt || {};
  const boxes = o.boxes || [];
  const hills = o.hills || [];
  const zones = o.zones || [];
  const W = {
    speedLimit: o.speedLimit || 26,
    boxes, hills, zones,
    ground(x, y, z) {
      let gy = o.base != null ? o.base : 0;
      for (const H of hills) {
        const d = hyp(x - H.x, z - H.z);
        if (d < H.r) gy += H.h * Math.cos((d / H.r) * Math.PI / 2);
      }
      if (o.groundFn) gy += o.groundFn(x, z);
      let mu = 1;
      for (const Zn of zones) if (Math.abs(x - Zn.x) < Zn.w / 2 && Math.abs(z - Zn.z) < Zn.d / 2) mu = Zn.mu;
      /* 可开上去的平台/坡顶才算地面；挡墙(block)不算，否则车会「爬上墙」 */
      for (const B of boxes) {
        if (B.block === true || B.walk === false) continue;
        const top = B.top != null ? B.top : B.y + B.hy;
        if (x > B.x - B.hx && x < B.x + B.hx && z > B.z - B.hz && z < B.z + B.hz && y >= top - (B.step != null ? B.step : 0.12)) gy = Math.max(gy, top);
      }
      return { y: gy, mu };
    },
    resolve(p, st) {
      const half = st.cfg.bodyHalf;
      let best = null;
      for (const B of boxes) {
        if (B.passThrough || B.block === false) continue;
        const top = B.top != null ? B.top : B.y + B.hy;
        const bot = B.y - B.hy;
        /* 车已站上顶面 -> 侧面不再算墙（可以开上平台） */
        if (B.block !== true && p[1] >= top - 0.05) continue;
        const dy = Math.min(p[1] + half.yTop, top) - Math.max(p[1] - half.yTop, bot);
        if (dy <= 0) continue;
        const ox = half.x + B.hx - Math.abs(p[0] - B.x);
        const oz = half.z + B.hz - Math.abs(p[2] - B.z);
        if (ox <= 0 || oz <= 0) continue;
        let nx = 0, nz = 0; const pen = Math.min(ox, oz);
        if (ox < oz) nx = Math.sign(p[0] - B.x) || 1; else nz = Math.sign(p[2] - B.z) || 1;
        const cand = { hit: true, nx, nz, penetration: pen, box: B };
        if (!best || pen > best.penetration) best = cand;
      }
      return best || { hit: false };
    },
  };
  return W;
}

const api = { create, step, makeWorld, defaultWorld, toWorld };
if (typeof window !== 'undefined') window.__VEH8__ = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;

