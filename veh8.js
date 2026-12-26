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

/* 局部 -> 世界。约定：yaw 绕 +y（前向 = (sin,0,cos)），pitch 抬头为正，roll 左侧抬高为正。
   注意：这里必须做真正的旋转，早期版本把 yaw 当成小斜坡角度用（hx = lx + lz*yaw），
   车头一转挂点就飞到几米外，连杆把轮子拽散、车体自旋，所有稳定性测试都被它带崩。 */
function toWorld(body, lx, ly, lz) {
  const c = Math.cos(body.yaw), s = Math.sin(body.yaw);
  const pit = clamp(body.pitch || 0, -0.6, 0.6), rol = clamp(body.roll || 0, -0.6, 0.6);
  const y = ly + lz * pit - lx * rol;
  return [body.pos[0] + lx * c + lz * s, body.pos[1] + y, body.pos[2] - lx * s + lz * c];
}

function mkWheel(key, lx, lz, r) {
  return {
    key, lx, lz, r,
    pos: [0, 0, 0], vel: [0, 0, 0], acc: [0, 0, 0],
    mu: 1, contact: false, groundY: 0, pen: 0, load: 0, share: 0.25,
    travel: 0, gx: 0, gz: 0, circ: 1, hb: false,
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
    deflectK: 38.0,            /* 侧偏刚度 m/s² per rad（太小则永远碰不到摩擦圆上限，手刹就没意义） */
    deflectRelax: 0.35, airDrag: 0.35, contactEps: 0.03,
    tieK: 260, tieC: 16, tieCap: 90, tieMax: 0.45, subSteps: 4,
    slipGate: 1.6,             /* 低于此速度滑移角不产生侧向力（静止不会凭空打转） */
    /* —— 以下为补全的物理学参数 —— */
    hcg: 0.45,                 /* 质心高度 m：决定轴荷转移量 */
    reverseSpeed: 7,           /* 倒车上限 m/s */
    brakeBias: 0.62,           /* 制动前轴占比（>0.5 前重，防后轮先抱死） */
    handbrakeA: 3.2,           /* 手刹作用于后轴的减速度（≈0.16g，真实手刹量级） */
    hbLatCut: 0.16,            /* 后轮抱死后侧向抓地只剩 16% -> 车尾甩出 */
    circle: true,              /* 摩擦圆：纵向+侧向合成不超 μ·载荷 */
    loadGain: 1.0,             /* 轴荷转移强度（0 = 关掉，兼容旧行为） */
    steerFalloff: 0.030,       /* 高速转向角度衰减 */
    yawMode: 'forces',         /* 'forces'：航向由四轮轮胎力矩积分；'kinematic'：旧自行车式 */
    Izz: 2.2, yawDamp: 2.2,    /* 偏转动惯量（单位质量）与阻尼 */
    slopeK: 1.0,               /* 坡道重力分量系数 */
    roadNoise: 0, roadNoiseA: 0.055, /* 路感抖动 0..1 与路面起伏幅值（米） */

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
    /* 实测加速度（车体系）用于轴荷转移；pvel = 上一子步车身速度 */
    gAcc: { long: 0, lat: 0 }, pvel: null, axle: { tl: 0, ts: 0 }, moment: 0,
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
/* 确定性路面起伏：输入轮子里程与轮位，输出 [-1,1]；四轮相位不同 -> 均值会互相抵消 */
function roadRough(st, C, w) {
  const o = w.odometer * 2.4, p = w.lx * 4.1 + w.lz * 2.7;
  return 0.62 * Math.sin(o + p) + 0.38 * Math.sin(o * 2.3 - p * 1.7);
}

/* ---------------- 单帧推进 ---------------- */
/* cmd: { throttle: -1..1 (负=刹车), steer: -1..1, brake: bool }  world: {ground, resolve} */
function step(st, cmd, dt, world, subSteps) {
  const C = st.cfg, W = world || st.world || defaultWorld();
  st.world = W;
  const n = Math.max(1, subSteps || C.subSteps || Math.min(8, Math.ceil(dt / 0.008)));
  const h = dt / n;
  /* 自愈：外部可能直接改轮子速度（重生、传送、AI 接管），先按四轮同步一次车身速度 */
  let sx = 0, sy = 0, sz = 0;
  for (const w of st.wheels) { sx += w.vel[0]; sy += w.vel[1]; sz += w.vel[2]; }
  const bv = [sx * 0.25, sy * 0.25, sz * 0.25];
  if (Math.hypot(bv[0] - st.body.vel[0], bv[2] - st.body.vel[2]) > 0.5) {
    st.body.vel = bv; st.pvel = null; st.gAcc.long = 0; st.gAcc.lat = 0;
  }
  const ev = { hits: [], maxPen: 0, maxSlip: 0, grounded: 4, topSpeed: 0 };

  for (let s = 0; s < n; s++) {
    const b = st.body;
    /* 上一子步实测的体加速度 -> 本轮轴荷转移量（制动前压、转弯外侧压） */
    const tl = clamp(-st.gAcc.long * C.hcg / C.wheelbase * C.loadGain, -0.34, 0.34);
    const ts = clamp(st.gAcc.lat * C.hcg / C.track * C.loadGain, -0.40, 0.40);
    st.axle.tl = tl; st.axle.ts = ts;
    /* 转向执行器：有限速率、松手回中、高速时角度衰减 */
    const spdNow = hyp(b.vel[0], b.vel[2]);
    const maxSteerEff = C.maxSteer / (1 + spdNow * C.steerFalloff);
    const stTarget = clamp(cmd.steer || 0, -1, 1) * maxSteerEff;
    const ds = clamp(stTarget - b.steer, -C.steerRate * h, C.steerRate * h);
    b.steer += (cmd.steer ? ds : -b.steer * Math.min(1, h * 6));
    b.steer = clamp(b.steer, -maxSteerEff, maxSteerEff);
    const thr = clamp(cmd.throttle || 0, -1, 1);
    const hb = !!cmd.handbrake;

    /* --- 第 1 步：每个轮子单独算 --- */
    let groundedCnt = 0, vLongSum = 0, muAvg = 0, momAcc = 0;
    for (const w of st.wheels) {
      const G = W.ground(w.pos[0], w.pos[1], w.pos[2], w.vel.slice());
      w.groundY = G.y; w.mu = (G.mu != null ? G.mu : 1) * (w.mulFix || 1);
      w.gx = G.gx || 0; w.gz = G.gz || 0;
      const front = w.lz > 0, driven = C.driveRear ? !front : front;
      const left = w.lx < 0;      /* 轮序 0=FL 1=FR 2=RL 3=RR */
      /* 轴荷分配：静态 0.25，制动前轴加压、转弯外侧加压 */
      w.share = clamp(0.25 + (front ? tl : -tl) * 0.5 + (left ? ts : -ts) * 0.5, 0.05, 0.70);
      w.hb = hb && !front;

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
      const rx = w.pos[0] - b.pos[0], rz = w.pos[2] - b.pos[2];
      /* 轮触地点的运动学速度 = 车身平移 + 绕质心旋转。
         滑移角必须用它：四轮各自积分出的速度不含车体旋转，用它会静态打转、失控 */
      const kvx = b.vel[0] + b.omega * rz, kvz = b.vel[2] - b.omega * rx;
      const vL = kvx * fwd[0] + kvz * fwd[2];
      const vS = kvx * rgt[0] + kvz * rgt[2];
      const wvL = w.vel[0] * fwd[0] + w.vel[2] * fwd[2];   /* 轮子自身速度：只用于滚转/里程 */
      vLongSum += vL; muAvg += w.mu;

      /* X/Z：脚刹（前后分配、只 Oppose 前进）/ 停住后继续踩=倒车 / 驱动 / 手刹锁后轴 / 滚阻 */
      let aLong = 0;
      if (thr < 0 && vL > 0.55) {                                  /* 还在往前走 -> 制动 */
        const bias = front ? C.brakeBias * 2 : (1 - C.brakeBias) * 2;
        aLong = -Math.sign(vL) * C.brakeA * -thr * bias;
      } else if (cmd.brake && vL > 0.55) {                          /* 独立制动踏板 */
        const bias = front ? C.brakeBias * 2 : (1 - C.brakeBias) * 2;
        aLong = -Math.sign(vL) * C.brakeA * bias;
      } else if (thr < 0) {                                         /* 已停住/在倒 -> 倒车 */
        aLong = thr * C.engineA * 0.6;
      } else if (thr > 0 && driven) {
        aLong = thr * C.engineA * (1 - 0.7 * Math.min(1, Math.abs(vL) / Math.max(1, W.speedLimit)));
      } else if (thr > 0) {
        aLong = thr * C.engineA * 0.25;                             /* 非驱动轮被车身带着走的补偿 */
      } else {
        aLong = -Math.sign(vL) * Math.min(Math.abs(vL), C.rollA);
      }
      if (hb && !front) aLong -= Math.sign(vL || 1) * C.handbrakeA;
      if (aLong < 0 && vL < -C.reverseSpeed) aLong = 0;             /* 倒车有上限 */

      /* 旋转偏转：用车体运动学算出的滑移角 -> 侧向偏转力（低速时不该凭空产生横摆） */
      const spdK = hyp(kvx, kvz);
      const gate = Math.min(1, spdK / C.slipGate);
      const slip = spdK < 0.18 ? 0
        : Math.atan2(vS, Math.abs(vL) + 0.001) - (front ? b.steer * 0.85 : 0);
      w.slide = slip;
      w.deflect += (clamp(slip, -0.5, 0.5) - w.deflect) * clamp(C.deflectRelax * h * 60, 0, 1);
      w.deflectForce = -clamp(w.deflect * C.deflectK, -C.latGrip, C.latGrip) * w.mu * gate;

      /* 抓地上限随轮荷走（轴荷转移），并按摩擦圆合成纵向/侧向，不再各自独立限幅 */
      const capK = clamp(w.share / 0.25, 0.35, 1.75) * C.loadGain + (1 - C.loadGain);
      const gripLong = C.longGrip * w.mu * capK;
      const gripLat = C.latGrip * w.mu * capK * (w.hb ? C.hbLatCut : 1);
      let aF = aLong, aR = w.deflectForce;
      const dem = Math.hypot(aF / gripLong, aR / gripLat);      /* 需求/可用，>1 = 打滑 */
      if (C.circle) { if (dem > 1) { aF /= dem; aR /= dem; } }   /* 沿椭圆缩回，不是再乘上限 */
      else { aF = lim(aF, gripLong); aR = lim(aR, gripLat); }
      w.gl = gripLong; w.gp = gripLat; w.dem = dem;
      w.circ = Math.hypot(aF / gripLong, aR / gripLat);          /* 实际利用率，恒 <= 1 */
      w.aF = aF; w.aR = aR;
      /* 悬架连杆：把轮子的 X/Z 拴在车身挂点上（结构力，不受摩擦限制） */
      w.tie = [clamp(C.tieK * (anchor[0] - w.pos[0]) - C.tieC * (w.vel[0] - b.vel[0]), -C.tieCap, C.tieCap),
               clamp(C.tieK * (anchor[2] - w.pos[2]) - C.tieC * (w.vel[2] - b.vel[2]), -C.tieCap, C.tieCap)];
      const slK = (w.contact ? 1 : 0.25) * C.slopeK;
      w.rough = C.roadNoise ? roadRough(st, C, w) * C.roadNoiseA * C.roadNoise : 0;
      w.travel = -e;
      w.fT = [aF * fwd[0] + aR * rgt[0] - C.gravity * w.gx * slK,
              aF * fwd[2] + aR * rgt[2] - C.gravity * w.gz * slK];
      /* 路感抖动：按各轮自身里程做确定性噪声，四轮相位不同，
         取均值后车身比轮子平稳（这正好检验"四轮平均摊薄"是否真的在工作） */
      w.fY = -C.gravity + fSpr;
      w.anchor = anchor; w.rx = rx; w.rz = rz; w.wvL = wvL; w.vLk = vL;
      /* 绕 +y 的力矩 M_y = rz*Fx - rx*Fz（写反会得到反向且发散的横摆） */
      momAcc += rz * w.fT[0] - rx * w.fT[1];
    }
    /* 连杆是内力：去掉均值后只在各轮之间重新分配，不能凭空改变整车动量
       （否则驱动/制动会被结构力放大，实测出现过 12 倍假阻力） */
    let tmx = 0, tmz = 0;
    for (const w of st.wheels) { tmx += w.tie[0]; tmz += w.tie[1]; }
    tmx *= 0.25; tmz *= 0.25;

    /* --- 每个轮子积分出自己的下一帧位置（半隐式：先速度后位置） --- */
    for (const w of st.wheels) {
      const tx = w.tie[0] - tmx, tz = w.tie[1] - tmz;
      w.acc = [w.fT[0] + tx, w.fY, w.fT[1] + tz];
      w.vel[0] += w.acc[0] * h; w.vel[1] += w.acc[1] * h; w.vel[2] += w.acc[2] * h;
      const kd = Math.exp(-h * C.airDrag * (w.contact ? 1.4 : 0.5));
      w.vel[0] *= kd; w.vel[2] *= kd;
      let vH = hyp(w.vel[0], w.vel[2]);
      if (vH > W.speedLimit) { w.vel[0] *= W.speedLimit / vH; w.vel[2] *= W.speedLimit / vH; vH = W.speedLimit; }
      w.pos[0] += w.vel[0] * h; w.pos[1] += w.vel[1] * h; w.pos[2] += w.vel[2] * h;
      /* 几何保底：单步跨得太大就把轮子拉回挂点附近（大 dt 保险丝） */
      const anc = w.anchor;
      const gdx = w.pos[0] - anc[0], gdz = w.pos[2] - anc[2], gdd = hyp(gdx, gdz);
      if (gdd > C.tieMax) {
        const kk = C.tieMax / gdd;
        w.pos[0] = anc[0] + gdx * kk; w.pos[2] = anc[2] + gdz * kk;
        w.vel[0] = b.vel[0] + b.omega * w.rz; w.vel[2] = b.vel[2] - b.omega * w.rx;
      }
      /* 接地约束：位置钳到轮心贴地、吃掉向下速度 —— 不陷地、不悬空、不抖动 */
      const surf = w.groundY + C.wheelR + w.rough;   /* 路面起伏（位置域）：力域抖动会被接地约束直接吃掉 */
      if (w.pos[1] < surf) {
        w.pen = surf - w.pos[1]; w.pos[1] = surf;
        if (w.vel[1] < 0) w.vel[1] = 0;
        w.contact = true;
      } else {
        w.pen = 0; w.contact = (surf - w.pos[1]) <= C.contactEps;
      }
      groundedCnt += w.contact ? 1 : 0;
      w.load = w.contact ? w.share : 0;
      w.odometer += vH * h;
      w.spin += (w.wvL / C.wheelR) * h;                        /* 滚转用轮子自身速度 */
      w.slipLong = (w.wvL - w.vLk) / Math.max(0.6, Math.abs(w.vLk));
      ev.maxSlip = Math.max(ev.maxSlip, Math.abs(w.slide));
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
    b.pitch += (clamp((frontH - rearH) / C.wheelbase, -0.45, 0.45) - b.pitch) * kAtt;   /* 抬头为正 */
    b.roll += (clamp((leftH - rightH) / C.track, -0.45, 0.45) - b.roll) * kAtt;
    st.tilt = [b.pitch, b.roll];
    /* 实测体加速度（车体系）：驱动下一子步的轴荷转移 */
    const cy2 = Math.cos(b.yaw), sy2 = Math.sin(b.yaw);
    if (st.pvel) {
      const ax = (b.vel[0] - st.pvel[0]) / h, az = (b.vel[2] - st.pvel[2]) / h;
      const al = ax * sy2 + az * cy2, as = ax * cy2 - az * sy2;
      const kk = Math.min(1, h * 22);
      st.gAcc.long += (clamp(al, -22, 22) - st.gAcc.long) * kk;
      st.gAcc.lat += (clamp(as, -22, 22) - st.gAcc.lat) * kk;
    }
    st.pvel = [b.vel[0], b.vel[1], b.vel[2]];
    st.moment = momAcc;
    /* --- 航向 ---
       forces：四轮轮胎力的偏航力矩积分（转向靠抓地，冰面转不动、甩尾都会自然出现）
       kinematic：旧的自行车式，给一个稳态横摆角速度目标 */
    if (C.yawMode === 'forces') {
      b.omega += (momAcc / C.Izz) * h;
      b.omega *= Math.exp(-h * C.yawDamp);
      b.omega = clamp(b.omega, -3.4, 3.4);
    } else {
      const gripF = clamp(0.25 + 0.75 * (muAvg / 4), 0, 1);
      const target = (vLongSum / 4 / Math.max(0.6, C.wheelbase)) * Math.tan(b.steer) * gripF;
      b.omega += (target - b.omega) * Math.min(1, h * 12);
    }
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
  function surface(x, y, z) {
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
  }
  const W = {
    speedLimit: o.speedLimit || 26,
    boxes, hills, zones, surface,
    ground(x, y, z) {
      const g = surface(x, y, z);
      const E = 0.45;                       /* 中心差分求坡度，供坡道重力分量用 */
      const a = surface(x + E, y, z).y, b = surface(x - E, y, z).y;
      const c = surface(x, y, z + E).y, d = surface(x, y, z - E).y;
      return { y: g.y, mu: g.mu, gx: (a - b) / (2 * E), gz: (c - d) / (2 * E) };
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

