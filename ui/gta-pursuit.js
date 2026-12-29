/* gta-pursuit.js —— GTA 警车追击系统（挂在 window.__GTA__ 开关下）
   复用游戏追击系统的通缉状态机（1 星警戒 / 2 星警告 / 3 星出动）与导航，
   把原「监控人/音响人」的地面追捕替换为警车追击：

     1 星（守法）：地面警车在玩家周边道路巡逻，不主动追击
     2 星（激进）：地面警车沿导航路径尾随追击；玩家飞高时飞行警车升空
     3 星（狂暴）：两辆地面警车全速冲撞；飞行警车朝玩家（预测位置）追击

   生成：在摄像机视锥之外、玩家背后/侧后方生成，复用 nav 寻路保证可达。
   纯函数挂在 __GTA_PURSUIT__.map 下，便于 node 单测。 */
(function () {
  'use strict';

  var bridge = null;
  var V3 = null;
  var cars = [];            // [{car, kind:'ground'|'air', mode, path, repath, patrol, patrolAt, lastPlayer}]
  var hud = null;
  var lastHudMsg = '';
  var flashMsg = '';
  var flashUntil = 0;

  /* ================= 纯映射（可单测） ================= */
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  // 最短角差，结果 [-PI, PI]
  function angDiff(a, b) {
    var d = (b - a) % (Math.PI * 2);
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    return d;
  }

  function lerpAngle(a, b, t) { return a + angDiff(a, b) * clamp(t, 0, 1); }

  // 通缉等级 → 地面警车数量
  function groundCount(level, phase) {
    if (phase === 'cooldown') return 0;
    if (level <= 0) return 0;
    if (level === 1) return 1;
    if (level === 2) return 1;
    return 2; // level 3
  }

  // 是否出动飞行警车
  function airWanted(level, phase, playerY) {
    if (phase === 'cooldown' || level < 2) return false;
    if (level >= 3) return true;
    return playerY > 3; // level 2：玩家飞高才升空
  }

  // 目标速度（m/s）
  function cruiseSpeed(mode) {
    if (mode === 'patrol') return 6.5;
    if (mode === 'pursue') return 17;
    return 26; // ram
  }

  // 生成距离（米）
  function spawnDist(level) { return level >= 3 ? 44 : 38; }

  // 视锥外判定阈值（弧度）：半 fov + 余量
  function outOfViewThreshold(fovDeg) { return (fovDeg * Math.PI / 180) / 2 + 0.42; }

  var MAP = {
    clamp: clamp, angDiff: angDiff, lerpAngle: lerpAngle,
    groundCount: groundCount, airWanted: airWanted, cruiseSpeed: cruiseSpeed,
    spawnDist: spawnDist, outOfViewThreshold: outOfViewThreshold
  };

  /* ================= 运行时状态 ================= */
  function now() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }

  function camForward() {
    var cam = bridge.getCamera();
    if (!cam) return { x: 0, z: -1 };
    var fwd = new V3(0, 0, -1).applyQuaternion(cam.quaternion);
    var l = Math.hypot(fwd.x, fwd.z);
    if (l < 1e-6) return { x: 0, z: -1 };
    return { x: fwd.x / l, z: fwd.z / l };
  }

  function overlaps(x, z) {
    for (var i = 0; i < cars.length; i++) {
      var c = cars[i].car;
      if (c && Math.hypot(c.position.x - x, c.position.z - z) < 9) return true;
    }
    return false;
  }

  // 视锥外 + 背后优先的生成点
  function findSpawn(player, camFwd, level) {
    var dist = spawnDist(level);
    var cosThr = Math.cos(outOfViewThreshold(66));
    var angles = [Math.PI];
    for (var k = 1; k <= 8; k++) {
      angles.push(Math.PI + k * 0.45);
      angles.push(Math.PI - k * 0.45);
    }
    for (var a = 0; a < angles.length; a++) {
      var ang = angles[a];
      var sx = player.x + Math.sin(ang) * dist;
      var sz = player.z + Math.cos(ang) * dist;
      var dx = sx - player.x, dz = sz - player.z;
      var dl = Math.hypot(dx, dz) || 1;
      var dot = (dx / dl) * camFwd.x + (dz / dl) * camFwd.z;
      if (dot > cosThr) continue; // 落在视锥内，跳过
      var p = bridge.nav.nearest({ x: sx, z: sz });
      if (!p) continue;
      var d2 = Math.hypot(p.x - player.x, p.z - player.z);
      if (d2 < 26 || d2 > 75) continue;
      if (overlaps(p.x, p.z)) continue;
      return { x: p.x, z: p.z };
    }
    return null;
  }

  function spawnGround(level) {
    var player = bridge.getPlayer();
    var pos = findSpawn(player, camForward(), level);
    if (!pos) return null;
    var yaw = Math.atan2(-(player.x - pos.x), -(player.z - pos.z));
    var car = bridge.makePolice(pos.x, pos.z, yaw);
    if (!car) return null;
    var pc = { car: car, kind: 'ground', mode: 'patrol', path: null, repath: 0, patrol: null, patrolAt: 0, lastPlayer: null };
    cars.push(pc);
    return pc;
  }

  function spawnAir(level) {
    var player = bridge.getPlayer();
    var pos = findSpawn(player, camForward(), level);
    if (!pos) return null;
    var yaw = Math.atan2(-(player.x - pos.x), -(player.z - pos.z));
    var car = bridge.makePolice(pos.x, pos.z, yaw);
    if (!car) return null;
    var pc = { car: car, kind: 'air', mode: 'pursue', path: null, repath: 0, patrol: null, patrolAt: 0, lastPlayer: null };
    cars.push(pc);
    return pc;
  }

  function removeCar(pc) {
    var idx = cars.indexOf(pc);
    if (idx >= 0) cars.splice(idx, 1);
    if (pc.car && bridge.dropCar) bridge.dropCar(pc.car);
  }

  function routeTo(car, tx, tz) {
    var path = bridge.nav.route({ x: car.position.x, z: car.position.z }, { x: tx, z: tz });
    if (!path || !path.length) return [];
    while (path.length > 1 && Math.hypot(path[0].x - car.position.x, path[0].z - car.position.z) < 2) {
      path.shift();
    }
    return path;
  }

  function pickPatrolPoint(player) {
    for (var t = 0; t < 12; t++) {
      var ang = Math.random() * Math.PI * 2;
      var d = 30 + Math.random() * 25;
      var p = bridge.nav.nearest({ x: player.x + Math.sin(ang) * d, z: player.z + Math.cos(ang) * d });
      if (p) return { x: p.x, z: p.z };
    }
    return { x: player.x + 35, z: player.z + 35 };
  }

  function stepGround(pc, dt) {
    var car = pc.car;
    var player = bridge.getPlayer();
    var mode = pc.mode;
    var tx, tz;

    if (mode === 'patrol') {
      if (!pc.patrol || pc.patrolAt <= 0) {
        pc.patrol = pickPatrolPoint(player);
        pc.patrolAt = 6 + Math.random() * 6;
      }
      pc.patrolAt -= dt;
      tx = pc.patrol.x; tz = pc.patrol.z;
    } else {
      tx = player.x; tz = player.z;
    }

    pc.repath -= dt;
    if (pc.repath <= 0 || !pc.path || !pc.path.length) {
      pc.path = routeTo(car, tx, tz);
      pc.repath = mode === 'ram' ? 0.25 : 0.8;
    }

    var targetSpeed = cruiseSpeed(mode);
    if (mode === 'pursue') {
      var dp = Math.hypot(player.x - car.position.x, player.z - car.position.z);
      if (dp < 9) targetSpeed = Math.max(3, dp - 3);
    }

    var goal = null;
    if (pc.path && pc.path.length) goal = pc.path[0];
    if (!goal) goal = mode === 'patrol' ? (pc.patrol || { x: tx, z: tz }) : { x: tx, z: tz };

    // 狂暴直线冲撞：直线通畅则直取玩家
    if (mode === 'ram' && bridge.nav.clearLine(
      { x: car.position.x, z: car.position.z },
      { x: player.x, z: player.z })) {
      goal = { x: player.x, z: player.z };
    }

    var dx = goal.x - car.position.x;
    var dz = goal.z - car.position.z;
    var dist = Math.hypot(dx, dz);
    if (dist < 1.6 && pc.path && pc.path.length) {
      pc.path.shift();
      if (pc.path.length) {
        goal = pc.path[0];
        dx = goal.x - car.position.x; dz = goal.z - car.position.z; dist = Math.hypot(dx, dz);
      }
    }

    var desiredYaw = Math.atan2(-dx, -dz);
    var dyaw = angDiff(car.yaw, desiredYaw);
    car.yaw += clamp(dyaw, -(mode === 'ram' ? 3.2 : 2.0) * dt, (mode === 'ram' ? 3.2 : 2.0) * dt);

    var accel = (mode === 'ram' ? 14 : 9) * dt;
    car.speed += clamp(targetSpeed - car.speed, -accel, accel);
    car.position.x += -Math.sin(car.yaw) * car.speed * dt;
    car.position.z += -Math.cos(car.yaw) * car.speed * dt;
    car.position.y = 0.038 - car.localBounds.min.y;
    car.steering = clamp(dyaw * 7, -0.48, 0.48);
    car.wheelRoll -= car.speed * dt / bridge.wheelRadius(car);
    bridge.h2(car);
  }

  function stepAir(pc, dt) {
    var car = pc.car;
    var player = bridge.getPlayer();
    var tx = player.x, tz = player.z;

    if (pc.mode === 'ram' && pc.lastPlayer) {
      var vx = (player.x - pc.lastPlayer.x) / Math.max(dt, 1e-3);
      var vz = (player.z - pc.lastPlayer.z) / Math.max(dt, 1e-3);
      var sp = Math.hypot(vx, vz);
      if (sp > 0.5) {
        var lead = clamp(sp * 0.5, 0, 9);
        tx += (vx / sp) * lead;
        tz += (vz / sp) * lead;
      }
    }
    pc.lastPlayer = { x: player.x, y: player.y, z: player.z };

    var dx = tx - car.position.x, dz = tz - car.position.z;
    var desiredYaw = Math.atan2(-dx, -dz);
    car.yaw = lerpAngle(car.yaw, desiredYaw, clamp(2.4 * dt, 0, 1));
    var targetSpeed = pc.mode === 'ram' ? 19 : 14;
    car.speed += clamp(targetSpeed - car.speed, -12 * dt, 12 * dt);
    car.position.x += -Math.sin(car.yaw) * car.speed * dt;
    car.position.z += -Math.cos(car.yaw) * car.speed * dt;
    var targetY = Math.max(player.y + 2.5, 4);
    car.position.y += clamp(targetY - car.position.y, -9 * dt, 9 * dt);
    car.steering = 0;
    car.wheelRoll -= car.speed * dt / bridge.wheelRadius(car);
    bridge.h2(car);
  }

  function flash(msg) {
    flashMsg = msg;
    flashUntil = now() + 1600;
  }

  function checkGroundHit(pc, player) {
    if (pc.mode !== 'ram') return;
    if (player.y > 3) return; // 玩家在空中，地面警车撞不到
    var car = pc.car;
    var d = Math.hypot(player.x - car.position.x, player.z - car.position.z);
    if (d < 2.8 && car.speed > 5) {
      car.speed *= 0.2;
      flash('警车撞上你了！');
    }
  }

  function checkAirHit(pc, player) {
    var car = pc.car;
    var d3 = Math.hypot(player.x - car.position.x, player.y - car.position.y, player.z - car.position.z);
    if (d3 < 4 && player.y > 2) flash('空中警车撞上了你 · PULL UP');
  }

  function updateHud(st, nGround, nAir) {
    if (!hud) return;
    var msg = '';
    if (now() < flashUntil && flashMsg) {
      msg = flashMsg;
    } else if (nGround + nAir > 0) {
      if (st.phase === 'chasing' || st.phase === 'pending') {
        msg = '警车出击 · ' + (nGround + nAir) + ' 辆在追你';
      } else if (st.level === 2) {
        msg = '警车注意 · 再破坏将出动';
      } else if (st.level === 1) {
        msg = '警车巡逻 · 停止破坏可消除';
      }
    }
    if (msg !== lastHudMsg) {
      lastHudMsg = msg;
      var el = hud.lastElementChild;
      if (el && msg) { el.textContent = msg; el.hidden = false; }
    }
  }

  function update(dt) {
    if (!bridge || !window.__GTA__) return;
    dt = clamp(dt, 0, 0.1);
    if (!V3) V3 = bridge.V3;
    var st = bridge.state();
    var level = st.level, phase = st.phase;
    var player = bridge.getPlayer();

    // 清掉已被撞碎/离场的警车
    for (var i = cars.length - 1; i >= 0; i--) {
      if (!cars[i].car || cars[i].car.prop.broken) { removeCar(cars[i]); }
    }

    var grounds = cars.filter(function (c) { return c.kind === 'ground'; });
    var airs = cars.filter(function (c) { return c.kind === 'air'; });
    var want = groundCount(level, phase);

    while (grounds.length > want) removeCar(grounds.pop());
    var guard = 0;
    while (grounds.length < want && guard++ < 3) {
      var g = spawnGround(level);
      if (g) grounds.push(g); else break;
    }

    var wantAir = airWanted(level, phase, player.y);
    if (wantAir && airs.length === 0) {
      var a = spawnAir(level);
      if (a) airs.push(a);
    } else if (!wantAir && airs.length > 0) {
      while (airs.length) removeCar(airs.pop());
    }

    for (var g2 = 0; g2 < grounds.length; g2++) {
      var pc = grounds[g2];
      pc.mode = level >= 3 ? 'ram' : level === 2 ? 'pursue' : 'patrol';
      stepGround(pc, dt);
      checkGroundHit(pc, player);
    }
    for (var a2 = 0; a2 < airs.length; a2++) {
      var apc = airs[a2];
      apc.mode = level >= 3 ? 'ram' : 'pursue';
      stepAir(apc, dt);
      checkAirHit(apc, player);
    }

    updateHud(st, grounds.length, airs.length);
  }

  function reset() {
    while (cars.length) removeCar(cars[0]);
    lastHudMsg = '';
    flashMsg = '';
    flashUntil = 0;
  }

  function init(b) {
    bridge = b;
    V3 = b.V3;
    hud = hud || document.getElementById('pursuit-status');
  }

  function debug() {
    return {
      ready: !!bridge, gta: !!window.__GTA__,
      cars: cars.map(function (c) {
        return { kind: c.kind, mode: c.mode, speed: c.car ? +c.car.speed.toFixed(2) : 0, x: c.car ? +c.car.position.x.toFixed(1) : 0, z: c.car ? +c.car.position.z.toFixed(1) : 0, y: c.car ? +c.car.position.y.toFixed(1) : 0 };
      }),
      hud: lastHudMsg
    };
  }

  window.__GTA_PURSUIT__ = {
    map: MAP, init: init, update: update, reset: reset, debug: debug
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = { map: MAP };
})();
