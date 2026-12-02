/* 音色烘焙（BS.bake）
 *
 * 把「加载进来的采样」做成「适合演奏的音色」。
 *
 * 短采样（打击乐、咔哒、噪声、一次性音效）直接拿来弹旋律很别扭：
 *   · 一响就没 —— 长音节接不上，弹出来全是断的
 *   · 动态很大 —— 轻按重按响度差太多，没法当乐器控制
 *   · 首尾有咔哒 —— 循环点一听就是断的
 *
 * 烘焙做三件事（一次搞定）：
 *   1. 裁掉首尾静音（复用 loader.trimSilence）
 *   2. 找一段能无缝循环的区间 + 交叉淡化 → 真正的 loop 音色
 *      （交叉淡化：把尾巴和脑袋交叉混合，接缝听不出来）
 *   3. 软压缩动态 → 每个音的响度接近，力度可控
 *
 * ⚠️ 烘焙不改变采样本身的内容语义：它只是把同一段音频整理成
 *    「可以循环、可以轻一点重一点」的演奏音色。
 */
(function (global) {
  'use strict';
  var BS = global.BS;
  var U = BS.util;

  /* ---------------- 工具 ---------------- */

  /** 取混合单声道（各声道平均），用于分析与找循环点 */
  function monoOf(buffer) {
    var ch = buffer.numberOfChannels;
    var n = buffer.length;
    var out = new Float32Array(n);
    if (ch === 1) {
      out.set(buffer.getChannelData(0));
      return out;
    }
    var acc = new Float32Array(n);
    for (var c = 0; c < ch; c++) {
      var d = buffer.getChannelData(c);
      for (var i = 0; i < n; i++) acc[i] += d[i];
    }
    var inv = 1 / ch;
    for (var j = 0; j < n; j++) out[j] = acc[j] * inv;
    return out;
  }

  /** 峰值 */
  function peakOf(d) {
    var p = 0;
    for (var i = 0; i < d.length; i++) {
      var a = d[i] < 0 ? -d[i] : d[i];
      if (a > p) p = a;
    }
    return p;
  }

  /** RMS */
  function rmsOf(d, from, to) {
    var a = from || 0, b = to === undefined ? d.length : to;
    if (b <= a) return 0;
    var s = 0;
    for (var i = a; i < b; i++) s += d[i] * d[i];
    return Math.sqrt(s / (b - a));
  }

  /**
   * 找一对「波形最像」的起止点 → 循环区。
   * 做法（时域互相关，降采样加速）：
   *   · 起点：跳过起音，在能量稳定的地方取
   *   · 终点：在一段范围里扫，取与起点片段相关性最高的
   * 相关性高 = 首尾接得上 = 循环无缝。
   */
  function findLoop(d, sr, opts) {
    opts = opts || {};
    var n = d.length;
    var minLoop = Math.max(0.08, (opts.minLoopSec || 0.12) * sr);
    var maxLoop = Math.min(n - 2, (opts.maxLoopSec || 2.5) * sr);
    if (maxLoop <= minLoop) return null;

    /* 降采样到 ~1.5kHz 做相关分析（循环点用不着高频细节） */
    var ds = Math.max(1, Math.floor(sr / 1500));
    var m = Math.floor(n / ds);
    var small = new Float32Array(m);
    for (var i = 0; i < m; i++) {
      var s = 0;
      var base = i * ds;
      for (var k = 0; k < ds && base + k < n; k++) s += d[base + k];
      small[i] = s / ds;
    }
    /* 起点片段长度：约 60ms */
    var segLen = Math.max(8, Math.floor(0.06 * sr / ds));
    var smallSeg = Math.max(4, Math.floor(0.06 * sr / ds));

    /* 起点候选：在 [5%, 45%] 里找能量最大的窗口起点（跳过起音与尾音） */
    var win = Math.max(1, Math.floor(smallSeg * 1.5));
    var bestStart = -1, bestEnergy = -1;
    var fromS = Math.floor(m * 0.03), toS = Math.floor(m * 0.45);
    for (var p = fromS; p + win < toS; p++) {
      var e = rmsOf(small, p, p + win);
      if (e > bestEnergy) { bestEnergy = e; bestStart = p; }
    }
    if (bestStart < 0 || bestEnergy < 1e-5) return null;

    /* 终点候选：在 [start+minLoop, start+maxLoop] 里扫 */
    var minE = Math.floor(minLoop / ds), maxE = Math.floor(maxLoop / ds);
    var s0 = bestStart;
    /* 起点片段的均值（去直流后再相关，否则直流会让所有位置都"像"） */
    var mean = 0;
    for (var a = 0; a < smallSeg; a++) mean += small[s0 + a];
    mean /= smallSeg;
    var seg = new Float32Array(smallSeg);
    for (var b = 0; b < smallSeg; b++) seg[b] = small[s0 + b] - mean;
    var segNorm = 0;
    for (var c = 0; c < smallSeg; c++) segNorm += seg[c] * seg[c];
    if (segNorm < 1e-12) return null;

    var bestEnd = -1, bestScore = -2;
    for (var q = s0 + minE; q + smallSeg < m && q < s0 + maxE; q++) {
      var m2 = 0;
      for (var d2 = 0; d2 < smallSeg; d2++) m2 += small[q + d2];
      m2 /= smallSeg;
      var num = 0, den = 0;
      for (var t = 0; t < smallSeg; t++) {
        var y = small[q + t] - m2;
        num += seg[t] * y;
        den += y * y;
      }
      var score = (den > 1e-12) ? num / Math.sqrt(segNorm * den) : -1;
      if (score > bestScore) { bestScore = score; bestEnd = q; }
    }
    if (bestEnd < 0 || bestScore < 0.2) return null;   // 找不到足够像的位置就别硬来

    return {
      startSec: (s0 * ds) / sr,
      endSec: (bestEnd * ds) / sr,
      score: bestScore
    };
  }

  /**
   * 交叉淡化：把 [start, end] 做成无缝循环段。
   * 输出长度 = 原段长 - 淡化长；尾部那截已混入头部 → 循环跳回时听不出接缝。
   * @param fadeSamples 淡化长度（**样本数**，各声道共用同一个值 → 长度一致）
   */
  function crossfadeLoop(d, sr, startSec, endSec, fadeSamples) {
    var s = Math.max(0, Math.floor(startSec * sr));
    var e = Math.min(d.length, Math.floor(endSec * sr));
    if (e - s < 64) return null;
    var fade = Math.floor(fadeSamples || Math.floor(0.02 * sr));
    fade = Math.min(fade, Math.floor((e - s) / 4));
    if (fade < 8) fade = 8;
    var len = e - s;
    var out = new Float32Array(len - fade);
    out.set(d.subarray(s, e - fade));
    /* 尾部 fade 个样本：原始尾巴淡出 + 头部淡入（等功率） */
    for (var i = 0; i < fade; i++) {
      var x = i / fade;
      var gOut = Math.cos(x * Math.PI * 0.5);   // 1 → 0
      var gIn = Math.sin(x * Math.PI * 0.5);    // 0 → 1
      out[len - fade + i] = d[e - fade + i] * gOut + d[s + i] * gIn;
    }
    return out;
  }

  /**
   * 软压缩动态：按短时包络算增益曲线，让安静的段落抬起来、响的段落压下去。
   * 目标：动态范围缩小，但不至于变成一片糊（压缩比 2.5:1 左右）。
   *
   * ⚠️ 返回的是**增益曲线**而不是改好的数据 —— 这样多声道能各自套用同一条曲线
   *    （保持立体声相位关系），不用把声道混成单声道再拆回去。
   */
  function dynGain(d, sr, opts) {
    opts = opts || {};
    var n = d.length;
    if (!n) return { gain: null, before: 0, after: 0 };
    var win = Math.max(16, Math.floor(0.01 * sr));      // 10ms
    var hop = Math.max(1, Math.floor(win / 2));
    var frames = Math.max(1, Math.floor(n / hop) + 1);
    var env = new Float32Array(frames);
    var peakEnv = 0;
    for (var f = 0; f < frames; f++) {
      var a = f * hop;
      var b = Math.min(n, a + win);
      var r = rmsOf(d, a, b);
      env[f] = r;
      if (r > peakEnv) peakEnv = r;
    }
    if (peakEnv < 1e-6) return { gain: null, before: 0, after: 0 };

    /* 目标包络：整体峰值不变，中等响度抬到峰值的 0.45 */
    var target = peakEnv * (opts.target === undefined ? 0.45 : opts.target);
    var ratio = opts.ratio === undefined ? 0.45 : opts.ratio;   // 0 = 不压, 1 = 全压
    var gain = new Float32Array(frames);
    var maxBoost = 3, maxCut = 0.35;
    for (var g = 0; g < frames; g++) {
      var e2 = env[g];
      var want = e2 > 1e-7 ? target / e2 : 1;
      want = Math.pow(want, ratio);          // ratio 越大压得越狠
      if (want > maxBoost) want = maxBoost;
      if (want < maxCut) want = maxCut;
      gain[g] = want;
    }
    /* 包络平滑，避免增益抖动产生颤音 */
    var sm = new Float32Array(frames);
    for (var s2 = 0; s2 < frames; s2++) {
      var g1 = gain[Math.max(0, s2 - 1)], g2 = gain[s2], g3 = gain[Math.min(frames - 1, s2 + 1)];
      sm[s2] = (g1 + 2 * g2 + g3) / 4;
    }
    /* 动态范围（dB）前后对比：用包络的 95 分位与 10 分位之差 */
    var sorted = Array.from(env).sort(function (x, y) { return x - y; });
    var hi = sorted[Math.floor(sorted.length * 0.95)] || 1e-9;
    var lo = sorted[Math.floor(sorted.length * 0.1)] || 1e-9;
    var beforeDb = 20 * Math.log10(hi / lo);
    var sorted2 = Array.from(sm).sort(function (x, y) { return x - y; });
    var hi2 = sorted2[Math.floor(sorted2.length * 0.95)] || 1e-9;
    var lo2 = sorted2[Math.floor(sorted2.length * 0.1)] || 1e-9;
    var afterDb = 20 * Math.log10(hi2 / lo2);
    return { gain: sm, hop: hop, frames: frames, before: beforeDb, after: afterDb };
  }

  /* ---------------- 对外 API ---------------- */

  /**
   * 分析采样（不改动数据）：找出可循环区间。
   * @returns {object|null} { startSec, endSec, durSec, score }
   */
  function analyze(buffer, opts) {
    if (!buffer || !buffer.length) return null;
    var sr = buffer.sampleRate;
    var d = monoOf(buffer);
    var lp = findLoop(d, sr, opts);
    if (!lp) return null;
    return {
      startSec: lp.startSec,
      endSec: lp.endSec,
      durSec: Math.max(0, lp.endSec - lp.startSec),
      score: lp.score
    };
  }

  /**
   * 烘焙：裁静音 → 无缝循环 → 软压缩动态。
   * @param {AudioContext} ctx
   * @param {AudioBuffer} buffer
   * @param {object} opts { trimSilence, compress, loopSec, fadeSec, sampleRate }
   * @returns {object} { buffer, loop, trimmed, dyn, notes[] }
   */
  function bake(ctx, buffer, opts) {
    opts = opts || {};
    if (!buffer || !buffer.length) return null;
    var sr = buffer.sampleRate;
    var notes = [];

    /* ① 裁首尾静音 */
    var work = buffer;
    var trimmed = null;
    if (opts.trimSilence !== false && BS.loader && BS.loader.trimSilence) {
      try {
        var tr = BS.loader.trimSilence(ctx, buffer, opts.thresholdDb, { keepFade: true });
        if (tr && tr.buffer && tr.buffer.duration > 0.05 &&
            tr.buffer.duration < buffer.duration * 0.98) {
          work = tr.buffer;
          trimmed = { startSec: tr.startSec, endSec: tr.endSec, peak: tr.peak };
          notes.push('裁掉首尾静音 ' + (tr.startSec * 1000).toFixed(0) + 'ms / ' +
            ((buffer.duration - tr.endSec) * 1000).toFixed(0) + 'ms');
        }
      } catch (e) { /* 裁不动就算了，不影响烘焙 */ }
    }

    /* ② 找循环点 + 交叉淡化 */
    var d = monoOf(work);
    var lp = findLoop(d, sr, opts);
    var loopInfo = null;
    var fadeSamples = 0;
    if (lp) {
      var segLen = Math.floor(lp.endSec * sr) - Math.floor(lp.startSec * sr);
      fadeSamples = Math.floor((opts.fadeSec || 0.02) * sr);
      fadeSamples = Math.min(fadeSamples, Math.floor(segLen / 4));
      if (fadeSamples < 8) fadeSamples = 8;
      var monoLoop = crossfadeLoop(d, sr, lp.startSec, lp.endSec, fadeSamples);
      if (monoLoop) {
        loopInfo = { start: lp.startSec, end: lp.endSec, fade: fadeSamples, len: monoLoop.length };
        notes.push('找到可循环区间 ' + (lp.endSec - lp.startSec).toFixed(2) + 's（相似度 ' +
          (lp.score * 100).toFixed(0) + '%），已交叉淡化做无缝');
      }
    }
    if (!loopInfo) {
      /* 找不到循环点就不硬来：仍然做动态压缩，循环交给「循环模式」自己用整段 */
      notes.push('没找到合适的循环点（保留整段，仍做了动态压缩）');
    }

    /* ③ 动态压缩：在（循环后的）单声道上算增益曲线，各声道套用同一条 */
    var base = loopInfo ? crossfadeLoop(d, sr, lp.startSec, lp.endSec, loopInfo.fade) : d;
    var dg = opts.compress !== false ? dynGain(base, sr, opts) : { gain: null, before: 0, after: 0 };
    var dyn = dg.gain ? { before: dg.before, after: dg.after } : null;
    if (dyn) notes.push('动态范围 ' + dyn.before.toFixed(1) + 'dB → ' + dyn.after.toFixed(1) + 'dB');

    /* ④ 生成新 AudioBuffer：各声道独立做同样的交叉淡化，再乘同一条增益曲线 */
    var outLen = loopInfo ? loopInfo.len : d.length;
    var nb = ctx.createBuffer(buffer.numberOfChannels, Math.max(1, outLen), sr);
    var peakOut = 0;
    for (var c = 0; c < buffer.numberOfChannels; c++) {
      var ch = work.getChannelData(c);
      var dst = nb.getChannelData(c);
      var seg = loopInfo ? crossfadeLoop(ch, sr, lp.startSec, lp.endSec, loopInfo.fade) : null;
      var src = seg || (ch.length === d.length ? ch : null);
      for (var i = 0; i < outLen; i++) {
        var v = src ? (src[i] !== undefined ? src[i] : 0) : (d[i] !== undefined ? d[i] : 0);
        if (dg.gain) {
          /* 增益曲线按采样位置插值 */
          var fr = i / dg.hop;
          var i0 = Math.floor(fr);
          var frac = fr - i0;
          var i1 = Math.min(dg.frames - 1, i0 + 1);
          var gg = dg.gain[i0] * (1 - frac) + dg.gain[i1] * frac;
          v *= gg;
        }
        dst[i] = v;
        var av = v < 0 ? -v : v;
        if (av > peakOut) peakOut = av;
      }
    }
    /* 峰值保护：压完不许过 0.95 */
    if (peakOut > 0.95) {
      var norm = 0.95 / peakOut;
      for (var c2 = 0; c2 < nb.numberOfChannels; c2++) {
        var dc = nb.getChannelData(c2);
        for (var z = 0; z < dc.length; z++) dc[z] *= norm;
      }
    }

    return {
      buffer: nb,
      loop: loopInfo ? { startSec: 0, endSec: nb.duration, durSec: nb.duration } : null,
      trimmed: trimmed,
      dyn: dyn,
      notes: notes
    };
  }

  BS.bake = {
    analyze: analyze,
    bake: bake,
    /* 内部算法也导出去，方便测试 */
    _monoOf: monoOf,
    _findLoop: findLoop,
    _crossfadeLoop: crossfadeLoop,
    _dynGain: dynGain
  };
})(window);
