/* sfx-synth.js —— 电机/喷气的实时合成（WebAudio），与采样音源二选一
   输入沿用游戏里的 Vc() 归一化结果：motorRate（电机转速代理，来自车速/挡位，不是轮胎转速）、
   motorGain（负载）、jetGain（喷气强度）、jetRate（喷气节流），外加油门量做转速flare。
   纯映射函数单独导出，便于不启动音频设备也能做数值回归。 */
(function () {
  'use strict';

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  /* ---------- 纯映射（可单测） ---------- */
  // 转速代理 rate∈[0.6,2.9] -> 基频 Hz：怠速≈70Hz（手机外放也听得见）到红线≈570Hz
  function motorHz(rate, throttle) {
    var r = clamp(rate, 0.4, 3.2) * (1 + 0.16 * clamp(throttle || 0, 0, 1));   /* 踩油门先转速后车速 */
    return clamp(120 * Math.pow(r, 1.45), 50, 760);
  }
  // 电机谐波：基频 + 齿轮/开关频率边带
  function motorPartials(f0) { return [f0, f0 * 2.02, f0 * 4.07]; }
  // 喷气：强度 -> 带通中心频率与噪声电平
  function jetCenterHz(jetGain) { return clamp(240 + 1650 * clamp(jetGain / 0.5, 0, 1), 200, 2200); }
  function jetLevel(jetGain) { return clamp(jetGain / 0.48, 0, 1); }
  // 音门：负载 -> 电平，带底噪下限，避免完全静音时的"数字死寂"
  function motorLevel(motorGain) { return clamp(motorGain * 1.35, 0, 0.85); }
  function cutoffHz(f0) { return clamp(f0 * 4.2, 260, 5200); }

  var MAP = { motorHz: motorHz, motorPartials: motorPartials, jetCenterHz: jetCenterHz, jetLevel: jetLevel, motorLevel: motorLevel, cutoffHz: cutoffHz };

  /* ---------- 合成引擎 ---------- */
  var st = {
    source: 'synth', ctx: null, built: false, master: null,
    osc: [], gains: {}, filt: {}, noise: null, lfo: null, suspendTm: null,
    last: { motor: 0, jet: 0, f0: 0 }, startedAt: 0
  };

  function AC() {
    try { return st.ctx; } catch (e) { return null; }
  }

  function noiseBuffer(ctx, seconds) {
    var len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    var buf = ctx.createBuffer(1, len, ctx.sampleRate);
    var d = buf.getChannelData(0), l1 = 0;
    for (var i = 0; i < len; i++) {
      var w = Math.random() * 2 - 1;
      l1 = 0.86 * l1 + 0.14 * w;                       /* 略粉红，不至于太刺耳 */
      d[i] = (w * 0.55 + l1 * 0.8) * 0.6;
    }
    return buf;
  }

  function build() {
    if (st.built) return true;
    var Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return false;
    try {
      var ctx = st.ctx || new Ctor();
      st.ctx = ctx;
      var master = ctx.createGain(); master.gain.value = 0; master.connect(ctx.destination);
      st.master = master;

      /* --- 电机 --- */
      var mGain = ctx.createGain(); mGain.gain.value = 0;
      var mFilt = ctx.createBiquadFilter(); mFilt.type = 'lowpass'; mFilt.frequency.value = 600; mFilt.Q.value = 0.9;
      mGain.connect(mFilt); mFilt.connect(master);
      var f0 = motorHz(0.7, 0);
      var shapes = ['sawtooth', 'square', 'sawtooth'];
      var mix = [0.55, 0.2, 0.08];
      var parts = motorPartials(f0);
      for (var i = 0; i < 3; i++) {
        var o = ctx.createOscillator(); o.type = shapes[i]; o.frequency.value = parts[i];
        var g = ctx.createGain(); g.gain.value = mix[i];
        o.connect(g); g.connect(mGain); o.start();
        st.osc.push({ osc: o, gain: g, mul: parts[i] / f0 });
      }
      /* 电流啸叫底噪 */
      var ns = ctx.createBufferSource(); ns.buffer = noiseBuffer(ctx, 2); ns.loop = true;
      var nBp = ctx.createBiquadFilter(); nBp.type = 'bandpass'; nBp.frequency.value = f0 * 3; nBp.Q.value = 1.1;
      var nG = ctx.createGain(); nG.gain.value = 0.1;
      ns.connect(nBp); nBp.connect(nG); nG.connect(mGain); ns.start();
      st.noise = { src: ns, bp: nBp, g: nG };
      /* 轻微抖动，避免数字味 */
      var lfo = ctx.createOscillator(); lfo.type = 'sine'; lfo.frequency.value = 5.7;
      var lfoAmt = ctx.createGain(); lfoAmt.gain.value = f0 * 0.012;
      lfo.connect(lfoAmt); lfo.start();
      for (var k = 0; k < st.osc.length; k++) lfoAmt.connect(st.osc[k].osc.frequency);
      st.lfo = { osc: lfo, amt: lfoAmt };
      st.gains.motor = mGain; st.filt.motor = mFilt;

      /* --- 喷气 --- */
      var jGain = ctx.createGain(); jGain.gain.value = 0;
      var jBp = ctx.createBiquadFilter(); jBp.type = 'bandpass'; jBp.frequency.value = 500; jBp.Q.value = 0.7;
      var jLow = ctx.createGain(); jLow.gain.value = 0;
      var jLp = ctx.createBiquadFilter(); jLp.type = 'lowpass'; jLp.frequency.value = 240; jLp.Q.value = 0.5;
      var ns2 = ctx.createBufferSource(); ns2.buffer = st.noise ? null : noiseBuffer(ctx, 2);
      if (!ns2.buffer) { ns2 = ctx.createBufferSource(); ns2.buffer = noiseBuffer(ctx, 2); }
      ns2.loop = true;
      ns2.connect(jBp); jBp.connect(jGain); jGain.connect(master);
      ns2.connect(jLp); jLp.connect(jLow); jLow.connect(master);
      ns2.start();
      st.gains.jet = jGain; st.gains.jetLow = jLow; st.filt.jet = jBp; st.filt.jetLow = jLp; st.jetSrc = ns2;

      /* 测试用可抽头 */
      st.built = true; st.startedAt = ctx.currentTime;
      return true;
    } catch (e) { st.error = e && e.name; return false; }
  }

  function ramp(param, value, tc) {
    try { param.setTargetAtTime(value, st.ctx.currentTime, tc || 0.05); }
    catch (e) { param.value = value; }
  }

  function useSynth() { return st.source === 'synth'; }

  function setSource(src) {
    st.source = src === 'sample' ? 'sample' : 'synth';
    if (st.source === 'sample') silence();
    return st.source;
  }

  /* 主更新：u=dt, m=Vc()输出, vol=音量 0..1, d=输入（含 throttle） */
  function update(u, m, vol, d) {
    if (st.source !== 'synth') return false;
    if (!st.built && !build()) return false;
    var ctx = st.ctx;
    if (ctx.state === 'suspended' && ctx.resume) { try { ctx.resume(); } catch (e) { } }
    if (st.suspendTm) { clearTimeout(st.suspendTm); st.suspendTm = null; }

    var throttle = d && typeof d.throttle === 'number' ? clamp(d.throttle, 0, 1) : 0;
    var f0 = motorHz(m.motorRate, throttle);
    var ml = motorLevel(m.motorGain) * clamp(vol, 0, 1);
    var jl = jetLevel(m.jetGain) * clamp(vol, 0, 1);

    /* 频率连续过渡（避免档位跳变造成咔哒） */
    var smooth = 1 - Math.exp(-Math.min(u || 0.016, 0.1) * 9);
    st.last.f0 += (f0 - st.last.f0) * smooth;
    var cf = st.last.f0;
    var parts = motorPartials(cf);
    for (var i = 0; i < st.osc.length; i++) {
      var p = parts[i];
      if (Math.abs(st.osc[i].osc.frequency.value - p) > 0.5) ramp(st.osc[i].osc.frequency, p, 0.045);
    }
    ramp(st.filt.motor.frequency, cutoffHz(cf), 0.06);
    ramp(st.gains.motor.gain, ml, 0.05);
    if (st.noise) { ramp(st.noise.bp.frequency, clamp(cf * 3.2, 200, 6000), 0.08); ramp(st.noise.g.gain, 0.05 + 0.16 * ml, 0.08); }
    if (st.lfo) ramp(st.lfo.amt.gain, cf * 0.012, 0.2);

    ramp(st.filt.jet.frequency, jetCenterHz(m.jetGain), 0.07);
    ramp(st.gains.jet.gain, jl * 0.5, 0.06);
    ramp(st.gains.jetLow.gain, jl * jl * 0.42, 0.09);
    try { st.jetSrc.playbackRate.value = clamp(m.jetRate || 1, 0.6, 1.4); } catch (e) { }

    ramp(st.master.gain, clamp(vol, 0, 1), 0.03);
    st.last.motor = ml; st.last.jet = jl;
    return true;
  }

  function silence() {
    if (!st.built) return;
    try {
      var t = st.ctx.currentTime;
      st.master.gain.setTargetAtTime(0, t, 0.02);
      st.gains.motor.gain.setTargetAtTime(0, t, 0.02);
      st.gains.jet.gain.setTargetAtTime(0, t, 0.02);
      st.gains.jetLow.gain.setTargetAtTime(0, t, 0.02);
    } catch (e) { }
    if (st.ctx.state === 'running' && !st.suspendTm) {
      st.suspendTm = setTimeout(function () {         /* 静音 4s 后挂起上下文，弱机省电省线程 */
        st.suspendTm = null;
        try { if (st.master && st.master.gain.value < 0.002 && st.ctx.state === 'running') st.ctx.suspend(); } catch (e) { }
      }, 4000);
    }
  }

  function playing() { return !!(st.built && st.master && st.master.gain.value > 0.002 && st.ctx && st.ctx.state === 'running'); }

  function state() {
    return {
      built: st.built, source: st.source, error: st.error || null,
      ctxState: st.ctx ? st.ctx.state : null, sampleRate: st.ctx ? st.ctx.sampleRate : 0,
      f0: +st.last.f0.toFixed(1), motor: +st.last.motor.toFixed(4), jet: +st.last.jet.toFixed(4),
      oscHz: st.osc.map(function (o) { return +o.osc.frequency.value.toFixed(1); }),
      jetHz: st.filt.jet ? +st.filt.jet.frequency.value.toFixed(1) : 0,
      master: st.master ? +st.master.gain.value.toFixed(4) : 0, playing: playing(),
      nodeCount: st.built ? 4 + st.osc.length + 2 : 0
    };
  }

  /* 供自动化测试挂分析节点 */
  function tap(type) {
    if (!st.built && !build()) return null;
    var a = st.ctx.createAnalyser();
    a.fftSize = 2048; a.smoothingTimeConstant = 0.7;
    st.master.connect(a);
    st.tap = a; return a;
  }

  window.__SFX__ = {
    map: MAP, useSynth: useSynth, setSource: setSource, update: update, silence: silence,
    playing: playing, state: state, tap: tap,
    getSource: function () { return st.source; }
  };
})();
