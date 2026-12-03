/* GTP（Guitar Pro Tab）导入导出（BS.gtp）
 *
 * 支持：
 *   · ASCII GTP（.gtp 文本，version 1.0/2.x 结构）—— 导入 + 导出
 *   · 二进制 GP3 / GP4 / GP5（.gp3/.gp4/.gp5 与未压缩的 .gtp）—— 导入
 *
 * 数据模型（与 MIDI 导入那边一致，便于复用写回编曲的流程）：
 *   {
 *     name, artist, album, author, bpm, timeSignature:[num,den], key, capo,
 *     tracks: [{ name, strings, tuning, notes:[{ beat, len, pitch, vel, string, fret }] }],
 *     chords: [{ bar, name }]
 *   }
 *
 * ⚠️ 二进制解析是「尽力而为」：各版本字段有出入，遇到不认识的结构就停下，
 *    已经解出来的部分照常返回（宁可少一点，也不要整份文件报错丢掉）。
 */
(function (global) {
  'use strict';
  var BS = global.BS;
  var U = BS.util;

  /* 标准调弦（低 → 高）：6 弦 EADGBE / 7 弦 BEADGBE */
  var TUNING_6 = [40, 45, 50, 55, 59, 64];       // E2 A2 D3 G3 B3 E4
  var TUNING_7 = [39, 44, 49, 54, 58, 63, 67];   // B1 E2 A2 D3 G3 B3 E4

  /* 调名 → GTP 的调号编号（GP 用 -7..7 的半音数） */
  var KEY_SEMI = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5,
    'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };

  function semiOfKey(name) {
    if (!name) return 0;
    var n = String(name).trim();
    if (/^-?\d+$/.test(n)) return U.clamp(parseInt(n, 10), -7, 7);
    var base = n.replace(/m$|maj$|min$/i, '');
    var m = KEY_SEMI[base] !== undefined ? KEY_SEMI[base] : KEY_SEMI[n];
    if (m === undefined) {
      var up = n.toUpperCase();
      var names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
      var i = names.indexOf(up);
      m = i >= 0 ? i : 0;
    }
    return U.clamp(m, -7, 7);
  }

  /* ================= ASCII GTP ================= */

  /** 是不是 ASCII GTP 文本 */
  function looksAscii(text) {
    if (!text) return false;
    var head = text.slice(0, 400);
    if (/^\s*TABS\b/i.test(head)) return true;
    if (/^\s*\{/.test(head) && /version\s+\d/i.test(head)) return true;
    return false;
  }

  /* GTP 文本的头部关键字（出现在文件开头那一段里） */
  var HEADER_KEYS = {
    title: 'name', subtitle: 'subtitle', artist: 'artist', album: 'album',
    author: 'author', writer: 'writer', tabwriter: 'tabwriter',
    copyright: 'copyright', instructions: 'instructions', date: 'date'
  };
  var HEADER_KEY_RE = /^(title|subtitle|artist|album|author|writer|tabwriter|copyright|instructions|date|tempo|key|capo|time|tunings|version)\b/i;

  /**
   * 解析 ASCII GTP。
   *
   * 文件结构：
   *   TABS
   *   {  ← 文件头（version/title/tempo/key/time…）
   *     …
   *   }
   *   {  ← 轨头（title/start）
   *     …
   *   }
   *   E|-------|----|  ← 谱面行：一行 = 一根弦，'|' 分隔小节
   *   B|--------|
   *   …
   *
   * 音符行的字符：`-` 空、`0`-`9` 品位（10 以上占两格）、`x` 闷音。
   * 一格 = 八分音符，所以 4/4 一小节 = 8 格。
   */
  function parseAscii(text) {
    var lines = String(text).split(/\r\n|\r|\n/);
    var out = {
      name: '', artist: '', album: '', author: '', bpm: 120,
      timeSignature: [4, 4], key: 'C', capo: 0,
      tracks: [], chords: []
    };
    var bpmSet = false;
    var depth = 0;
    var inHeader = true;
    var tracks = [];        // [{title, rows:[{label, segs:[]}]}]
    var cur = null;

    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i];
      var line = raw.trim();
      if (!line) continue;
      if (line === '{') { depth++; continue; }
      if (line === '}') {
        depth--;
        if (depth < 0) depth = 0;
        if (depth === 0) inHeader = false;
        continue;
      }
      /* --- 文件头 --- */
      if (depth === 1 && inHeader) {
        var m = /^([a-zA-Z_]+)\s*(.*)$/.exec(line);
        if (!m) continue;
        var k = m[1].toLowerCase(), v = m[2].trim();
        if (k === 'version') continue;
        if (HEADER_KEYS[k]) { out[HEADER_KEYS[k]] = v; continue; }
        if (k === 'tempo') {
          var tv = parseFloat(v);
          if (isFinite(tv) && tv > 0 && !bpmSet) { out.bpm = tv; bpmSet = true; }
          continue;
        }
        if (k === 'key') { out.key = v || 'C'; continue; }
        if (k === 'capo') { out.capo = parseInt(v, 10) || 0; continue; }
        if (k === 'time') {
          var tm = /^(\d+)\s*\/\s*(\d+)$/.exec(v);
          if (tm) out.timeSignature = [parseInt(tm[1], 10), parseInt(tm[2], 10)];
          continue;
        }
        continue;
      }
      /* --- 轨头（{ title … }）--- */
      if (depth >= 1) {
        var tm2 = /^title\s+(.+)$/i.exec(line);
        if (tm2) {
          cur = { title: tm2[1].trim(), rows: [] };
          tracks.push(cur);
        }
        continue;
      }
      /* --- 谱面行 --- */
      if (HEADER_KEY_RE.test(line) && raw.indexOf('|') < 0) continue;
      var body = raw;
      var label = null;
      var lm = /^\s*([A-Ga-g])\s*\|/.exec(raw);
      if (lm) { label = lm[1].toUpperCase(); body = raw.slice(lm[0].length); }
      var tabIdx = body.indexOf('\t');
      if (tabIdx >= 0) body = body.slice(0, tabIdx);
      body = body.replace(/\s+$/, '');
      if (!body) continue;
      if (!/[-0-9xX]/.test(body)) continue;
      var segs = body.split('|');
      if (label === null && segs.length && segs[0] === '') segs.shift();
      while (segs.length && segs[segs.length - 1] === '') segs.pop();
      if (!segs.length) continue;
      if (!cur) { cur = { title: out.name || 'GTP 导入', rows: [] }; tracks.push(cur); }
      cur.rows.push({ label: label, segs: segs });
    }

    var spb = 60 / Math.max(1, out.bpm);
    var tuning = TUNING_6.slice().reverse();      // 高 → 低

    tracks.forEach(function (tk, ti) {
      if (!tk.rows.length) return;
      /* 弦数：行数是 6 的倍数就按 6 根弦，否则一行一根弦 */
      var nStrings = (tk.rows.length % 6 === 0) ? 6 : tk.rows.length;
      var strings = [];
      for (var gi = 0; gi < nStrings; gi++) {
        var open = gi < tuning.length ? tuning[gi] : 40;
        /* 同一根弦可能被拆到多行（measure-major 排列），按行序轮转归并 */
        var segs = [];
        for (var ri = gi; ri < tk.rows.length; ri += nStrings) {
          segs = segs.concat(tk.rows[ri].segs);
        }
        var notes = [];
        var measureStart = 0;                      // 当前小节起始拍
        segs.forEach(function (seg) {
          var cells = seg.length;
          var segBeats = cells / 2;               // 一格 = 八分音符 = 半拍
          var toks = tokenizeSeg(seg);
          for (var k = 0; k < toks.length; k++) {
            var t = toks[k];
            var nextStart = (k + 1 < toks.length) ? toks[k + 1].start : cells;
            if (t.mute) continue;                  // 闷音没有明确音高
            notes.push({
              beat: measureStart + t.start / 2,
              len: Math.max(0.25, (nextStart - t.start) / 2),
              pitch: open + t.fret,
              vel: 0.85, string: gi + 1, fret: t.fret
            });
          }
          measureStart += segBeats;
        });
        strings.push({ open: open, notes: notes });
      }
      var rl = trackRoleOf(tk.title || '', { isDrum: false, tuning: tuning });
      out.tracks.push({
        name: tk.title || ('轨 ' + (ti + 1)),
        strings: nStrings,
        tuning: tuning.slice().reverse(),
        isDrum: false,
        role: rl.role,
        toneId: rl.toneId,
        notes: [].concat.apply([], strings.map(function (s) { return s.notes; }))
      });
      void spb;
    });

    /* 头部的 instructions 里可能带和弦表：chords 1:C 2:Am */
    if (out.instructions) {
      var cm = /chords?\s+(.+)$/i.exec(out.instructions);
      if (cm) {
        cm[1].split(/\s+/).forEach(function (tok) {
          var p = tok.split(':');
          if (p.length >= 2) {
            out.chords.push({ bar: Math.max(0, parseInt(p[0], 10) - 1 || 0), name: p[1] });
          }
        });
      }
    }
    return out;
  }

  /** 把一段谱面文字切成音符 token（10 以上品位占两格） */
  function tokenizeSeg(seg) {
    var toks = [];
    for (var c = 0; c < seg.length; c++) {
      var ch = seg.charAt(c);
      if (ch >= '0' && ch <= '9') {
        var num = ch, end = c + 1;
        while (end < seg.length && seg.charAt(end) >= '0' && seg.charAt(end) <= '9') {
          num += seg.charAt(end); end++;
        }
        toks.push({ start: c, fret: parseInt(num, 10) });
        c = end - 1;
      } else if (ch === 'x' || ch === 'X') {
        toks.push({ start: c, fret: 0, mute: true });
      }
    }
    return toks;
  }

  /**
   * 导出 ASCII GTP。
   * 编曲（arranger song）→ GTP 文本：
   *   · 每个有音符的轨 → 一个 { title … } 段 + 6 行谱面（高弦 → 低弦）
   *   · 音高 → (弦, 品位)：挑一根能弹的弦（优先品位 ≤ 9）
   *   · 和弦（编曲的 chords）→ 文件头的 instructions 里记一份
   */
  function buildAscii(song, opts) {
    opts = opts || {};
    song = song || {};
    var bpm = song.bpm || 120;
    var ts = song.timeSignature || [4, 4];
    var beatsPerBar = Math.max(1, ts[0]);          // 本项目以四分音符为一拍
    var posPerBar = beatsPerBar * 2;               // 一格 = 八分音符
    var openHighToLow = TUNING_6.slice().reverse(); // [64,59,55,50,45,40]
    var bars = Math.max(1, song.lengthBars || 1);

    var lines = [];
    lines.push('TABS');
    lines.push('{');
    lines.push('  version 1.0');
    lines.push('  title ' + (song.name || '未命名'));
    lines.push('  artist ' + (opts.artist || 'BandSynth'));
    lines.push('  album ' + (opts.album || ''));
    lines.push('  author ' + (opts.author || ''));
    lines.push('  date ' + (opts.date || ''));
    lines.push('  copyright ');
    lines.push('  writer ');
    lines.push('  tabwriter BandSynth');
    var chordTxt = '';
    if (song.chords && song.chords.length) {
      chordTxt = song.chords.map(function (c) {
        return (c.bar + 1) + ':' + (c.root || '') + (c.quality || '');
      }).join(' ');
    }
    lines.push('  instructions ' + (chordTxt ? ('chords ' + chordTxt) : '-'));
    lines.push('  tempo ' + Math.round(bpm));
    lines.push('  tempo 2 ' + Math.round(bpm));
    lines.push('  key ' + (song.key || 'C'));
    lines.push('  capo 0');
    lines.push('  time ' + ts[0] + '/' + ts[1]);
    lines.push('  tunings standard');
    lines.push('}');

    var stats = { tracks: 0, notes: 0, skipped: 0 };

    var tracks = (song.tracks || []).filter(function (t) {
      if (!t || !t.notes || !t.notes.length) return false;
      if (t.role === 'drum') return false;          // 鼓没有音高，GTP 表达不了
      if (t.muted) return false;
      return true;
    });

    tracks.forEach(function (t, ti) {
      /* 每个音符挑一根能弹的弦 */
      var cells = [];                                // cells[弦][小节][格] = 品位
      var gi, bar, p;
      for (gi = 0; gi < openHighToLow.length; gi++) {
        cells[gi] = [];
        for (bar = 0; bar < bars; bar++) cells[gi][bar] = new Array(posPerBar).fill(null);
      }
      var skipped = 0;
      t.notes.forEach(function (n) {
        var pitch = Math.round(n.pitch);
        if (!isFinite(pitch)) { skipped++; return; }
        /* beat 是四分音符 → 一拍 = 两个八分音符格 */
        var pos = Math.round(n.beat * 2);
        if (pos < 0) { skipped++; return; }
        var barIdx = Math.floor(pos / posPerBar);
        var cellIdx = pos % posPerBar;
        if (barIdx >= bars) { skipped++; return; }
        /* 挑弦：优先 fret ≤ 9，其次 fret 最小 */
        var best = -1, bestFret = 999, anyFret = -1, anyBest = 999;
        for (gi = 0; gi < openHighToLow.length; gi++) {
          var f = pitch - openHighToLow[gi];
          if (f < 0 || f > 24) continue;
          if (f < anyBest) { anyBest = f; anyFret = gi; }
          if (f <= 9 && f < bestFret) { bestFret = f; best = gi; }
        }
        if (best < 0) {
          if (anyFret >= 0) { best = anyFret; bestFret = anyBest; }
          else { skipped++; return; }                // 低音超出 6 弦范围
        }
        cells[best][barIdx][cellIdx] = bestFret;
      });
      stats.notes += t.notes.length - skipped;
      stats.skipped += skipped;

      lines.push('{');
      lines.push('  title ' + (t.name || ('轨 ' + (ti + 1))));
      lines.push('  start 1');
      lines.push('}');
      /* 一行一根弦（高 → 低），小节之间用 '|' 分隔 */
      for (gi = 0; gi < openHighToLow.length; gi++) {
        var row = '';
        for (bar = 0; bar < bars; bar++) {
          if (bar > 0) row += '|';
          for (p = 0; p < posPerBar; p++) {
            var f = cells[gi][bar][p];
            row += (f === null || f === undefined) ? '-' : String(f);
          }
        }
        lines.push(stringLabel(gi) + '|' + row);
      }
      stats.tracks++;
    });

    if (!stats.tracks) {
      /* 没有音符也写个空骨架，文件仍然合法 */
      for (var s = 0; s < openHighToLow.length; s++) {
        var empty = '';
        for (var b = 0; b < bars; b++) {
          if (b > 0) empty += '|';
          empty += new Array(posPerBar).join('-') + '-';
        }
        lines.push(stringLabel(s) + '|' + empty);
      }
    }

    lines.push('');
    return { text: lines.join('\n'), stats: stats };
  }

  /** 弦序号 → 弦名（GTP 里从最细的弦往下标：E B G D A E） */
  function stringLabel(idx) {
    var names = ['E', 'B', 'G', 'D', 'A', 'E', 'B'];
    return names[idx] || 'E';
  }

  /* ================= 二进制 GTP（GP3 / GP4 / GP5） =================
   *
   * Guitar Pro 的二进制谱是**顺序流**：没有任何同步标记，读错 1 字节后面全乱。
   * 所以这里严格按格式逐字段读（字段顺序与 pyGuitarPro 的读法一致）：
   *
   *   版本 → 歌曲信息 → 歌词 → 速度/调号 → 64 个 MIDI 通道 → 小节数/轨数
   *   → 小节头 → 轨 → 小节（GP5 每个小节 2 个声部，GP3/4 只有 1 个）
   *
   * 三个版本的小节头/音符/效果字段顺序**并不一样**，所以每处都按版本分支。
   */

  /* ---------- 文本解码：GP 里的中文是 GBK，西洋文是 cp1252 ---------- */
  var _gbkDec = null, _latinDec = null, _decReady = false;
  function textDecoders() {
    if (_decReady) return;
    _decReady = true;
    try {
      if (typeof TextDecoder === 'function') {
        try { _gbkDec = new TextDecoder('gbk'); } catch (e) { _gbkDec = null; }
        try { _latinDec = new TextDecoder('windows-1252'); } catch (e) { _latinDec = null; }
      }
    } catch (e) { /* 没有 TextDecoder 就退回 latin1 */ }
  }

  function latin1(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  /** 字节 → 文本：纯 ASCII 直接给；否则按 GBK 解，解不了回退 cp1252 */
  function decodeText(bytes) {
    var n = bytes.length;
    if (!n) return '';
    var ascii = 0;
    for (var i = 0; i < n; i++) if (bytes[i] < 0x80) ascii++;
    if (ascii === n) return latin1(bytes);
    textDecoders();
    if (_gbkDec) {
      try {
        var s = _gbkDec.decode(bytes);
        if (s.indexOf('\uFFFD') < 0) return s;
      } catch (e) { /* 继续回退 */ }
    }
    if (_latinDec) {
      try { return _latinDec.decode(bytes); } catch (e) { /* noop */ }
    }
    return latin1(bytes);
  }

  /* ---------- 二进制读取器 ---------- */
  function BinReader(buf) {
    this.dv = new DataView(buf);
    this.u8a = new Uint8Array(buf);
    this.p = 0;
    this.len = buf.byteLength;
  }
  BinReader.prototype.u8 = function () {
    if (this.p >= this.len) throw this.oob('u8', 1);
    return this.dv.getUint8(this.p++);
  };
  BinReader.prototype.i8 = function () {
    if (this.p >= this.len) throw this.oob('i8', 1);
    return this.dv.getInt8(this.p++);
  };
  BinReader.prototype.u16 = function () {
    if (this.p + 2 > this.len) throw this.oob('u16', 2);
    var v = this.dv.getUint16(this.p, true); this.p += 2; return v;
  };
  BinReader.prototype.i16 = function () {
    if (this.p + 2 > this.len) throw this.oob('i16', 2);
    var v = this.dv.getInt16(this.p, true); this.p += 2; return v;
  };
  BinReader.prototype.i32 = function () {
    if (this.p + 4 > this.len) throw this.oob('i32', 4);
    var v = this.dv.getInt32(this.p, true); this.p += 4; return v;
  };
  BinReader.prototype.f64 = function () {
    if (this.p + 8 > this.len) throw this.oob('f64', 8);
    var v = this.dv.getFloat64(this.p, true); this.p += 8; return v;
  };
  /** 越界时给出「读到哪了」的错误，方便定位格式没对齐的地方 */
  BinReader.prototype.oob = function (what, need) {
    var e = new Error('GTP 解析越界：offset ' + this.p + ' 读 ' + what +
      '（需要 ' + need + ' 字节，文件剩 ' + Math.max(0, this.len - this.p) + '）');
    e.code = 'OOB';
    e.offset = this.p;
    return e;
  };
  BinReader.prototype.bytes = function (n) {
    n = Math.max(0, n | 0);
    if (this.p + n > this.len) n = Math.max(0, this.len - this.p);
    var out = this.u8a.subarray(this.p, this.p + n);
    this.p += n;
    return out;
  };
  BinReader.prototype.skip = function (n) {
    this.p = Math.min(this.len, this.p + Math.max(0, n | 0));
  };
  BinReader.prototype.rest = function () { return this.len - this.p; };
  BinReader.prototype.eof = function () { return this.p >= this.len; };

  /* GP 的四种字符串编码，全部要按「固定长度」读（多出来的字节照吃） */
  BinReader.prototype.byteSizeString = function (count) {
    var size = this.u8();
    var raw = this.bytes(count);
    return decodeText(raw.subarray(0, Math.min(size, raw.length)));
  };
  BinReader.prototype.intSizeString = function () {
    var count = this.i32();
    if (!(count > 0)) return '';
    return decodeText(this.bytes(Math.min(count, this.rest)));
  };
  BinReader.prototype.intByteSizeString = function () {
    var count = this.i32();
    return this.byteSizeString(Math.max(0, count - 1));
  };

  /* ---------- 版本识别 ---------- */
  function detectVersion(s) {
    if (/v3\.00/i.test(s)) return { major: 3, minor: 0, patch: 0 };
    if (/v4\.00/i.test(s)) return { major: 4, minor: 0, patch: 0 };
    if (/v4\.06|L4\.06/i.test(s)) return { major: 4, minor: 0, patch: 6 };
    if (/v5\.00/i.test(s)) return { major: 5, minor: 0, patch: 0 };
    if (/v5\.10/i.test(s)) return { major: 5, minor: 1, patch: 0 };
    if (/v5\.2/i.test(s)) return { major: 5, minor: 2, patch: 0 };
    if (/v5\.1/i.test(s)) return { major: 5, minor: 1, patch: 0 };
    return null;
  }

  /* 三连音表：GP 用一个整数表示「几分之几」 */
  var TUPLETS = {
    3: [3, 2], 5: [5, 4], 6: [6, 4], 7: [7, 4],
    9: [9, 8], 10: [10, 8], 11: [11, 8], 12: [12, 8], 13: [13, 8]
  };

  /* 力度：GP 的动态值 → MIDI 力度（15 + 16*dyn - 16） */
  function unpackVelocity(dyn) {
    var v = 16 * dyn - 1;
    return Math.max(0, Math.min(127, v));
  }

  /* ---------- 各结构体的读取 ---------- */

  /** 混音表变化（GP3/4/5 的字段顺序不同） */
  function readMixTableChange(r, ver) {
    var ch = {
      instrument: -1, volume: -1, balance: -1, chorus: -1, reverb: -1,
      phaser: -1, tremolo: -1, tempo: -1
    };
    var isGP5 = ver.major >= 5;
    if (isGP5) {
      /* GP5：instrument 字节 → RSE 乐器 → 6 个效果字节 → 速度名 → 速度 */
      ch.instrument = r.i8();
      readRseInstrument(r, ver);
      ch.volume = r.i8();
      ch.balance = r.i8();
      ch.chorus = r.i8();
      ch.reverb = r.i8();
      ch.phaser = r.i8();
      ch.tremolo = r.i8();
      r.intByteSizeString();          // 速度名
      ch.tempo = r.i32();
    } else {
      ch.instrument = r.i8();
      ch.volume = r.i8();
      ch.balance = r.i8();
      ch.chorus = r.i8();
      ch.reverb = r.i8();
      ch.phaser = r.i8();
      ch.tremolo = r.i8();
      ch.tempo = r.i32();
    }
    /* 每个「变了」的参数后面跟一个时长字节 */
    if (ch.volume >= 0) r.i8();
    if (ch.balance >= 0) r.i8();
    if (ch.chorus >= 0) r.i8();
    if (ch.reverb >= 0) r.i8();
    if (ch.phaser >= 0) r.i8();
    if (ch.tremolo >= 0) r.i8();
    if (ch.tempo >= 0) {
      r.i8();
      if (isGP5 && ver.minor > 0) r.u8();   // 「隐藏速度」标记
    }
    if (ver.major >= 4) r.u8();             // 「影响所有轨」标志（GP4+）
    if (isGP5) {
      r.i8();                               // wah 效果
      if (ver.minor > 0) {
        r.intByteSizeString();              // RSE 效果名
        r.intByteSizeString();              // RSE 效果分类
      }
    }
    return ch;
  }

  /** RSE 乐器（GP5） */
  function readRseInstrument(r, ver) {
    r.i32();                                  // 乐器号
    r.i32();                                  // 保留
    r.i32();                                  // 音色库
    if (ver.major === 5 && ver.minor === 0) { r.i16(); r.skip(1); }
    else r.i32();                            // 效果号
  }

  /** 弯音效果 */
  function readBend(r) {
    r.i8();                                   // 类型
    r.i32();                                  // 值
    var count = r.i32();
    if (count > 0 && count < 100) {
      for (var i = 0; i < count; i++) { r.i32(); r.i32(); r.u8(); }
    }
  }

  /** 击弦方向（2 字节） */
  function readBeatStroke(r) { r.i8(); r.i8(); }

  /** 和弦图（只求跳过正确，名字取用） */
  function readChord(r, ver, stringCount) {
    var newFormat = r.u8() !== 0;
    var chord = { name: '', firstFret: 0, frets: [] };
    if (!newFormat) {
      chord.name = r.intByteSizeString();
      chord.firstFret = r.i32();
      if (chord.firstFret) {
        for (var i = 0; i < 6; i++) chord.frets.push(r.i32());
      }
      return chord;
    }
    var isGP5 = ver.major >= 5;
    r.u8();                                   // sharp/flat
    r.skip(3);
    r.u8();                                   // root
    r.u8();                                   // type
    r.u8();                                   // extension
    r.i32();                                  // bass
    r.i32();                                  // tonality
    r.u8();                                   // add
    chord.name = r.byteSizeString(22);
    r.u8(); r.u8(); r.u8();                   // fifth / ninth / eleventh
    chord.firstFret = r.i32();
    var fretCount = isGP5 ? 7 : 6;
    for (var j = 0; j < fretCount; j++) chord.frets.push(r.i32());
    var barres = r.u8();
    var barCount = isGP5 ? 5 : 2;
    for (var b = 0; b < barCount; b++) r.u8(); // barre 品位
    for (var c = 0; c < barCount; c++) r.u8(); // barre 起弦
    for (var d = 0; d < barCount; d++) r.u8(); // barre 止弦
    for (var o = 0; o < 7; o++) r.u8();         // 省略的弦
    r.skip(1);
    if (isGP5) {
      for (var f = 0; f < 7; f++) r.i8();      // 指法
      r.u8();                                 // 显示
    }
    return chord;
  }

  /** 节拍效果（GP3 与 GP4/5 的字段顺序不同） */
  function readBeatEffects(r, ver) {
    if (ver.major === 3) {
      var flags1 = r.u8();
      if (flags1 & 0x20) {
        var kind = r.u8();
        if (kind === 0) { r.i32(); }          // 推弦杆
        else { r.i32(); }                    // 敲/拍/勾弦
      }
      if (flags1 & 0x40) readBeatStroke(r);
      return;
    }
    var f1 = r.u8();
    var f2 = r.u8();
    if (f1 & 0x20) r.i8();                    // slap
    if (f2 & 0x04) readBend(r);               // 推弦杆
    if (f1 & 0x40) readBeatStroke(r);         // 拨弦方向
    if (f2 & 0x02) r.i8();                    // pick stroke
  }

  /** 音符效果（只求跳过正确） */
  function readNoteEffects(r, ver) {
    if (ver.major === 3) {
      var flags = r.u8();
      if (flags & 0x01) readBend(r);
      if (flags & 0x10) { r.i8(); r.u8(); r.u8(); r.i8(); r.u8(); }  // grace
      if (flags & 0x04) { /* GP3 的滑音没有数据 */ }
      return;
    }
    var f1 = r.u8();
    var f2 = r.u8();
    if (f1 & 0x01) readBend(r);
    if (f1 & 0x10) {                           // grace（GP4: 5 字节；GP5: 5 字节）
      if (ver.major >= 5) { r.u8(); r.u8(); r.u8(); r.u8(); r.u8(); }
      else { r.i8(); r.u8(); r.u8(); r.i8(); r.u8(); }
    }
    if (f2 & 0x04) r.i8();                     // 轮拨
    if (f2 & 0x08) { if (ver.major >= 5) r.u8(); }   // 滑音
    if (f2 & 0x10) {                           // 泛音
      if (ver.major >= 5) {
        var htype = r.i8();
        if (htype === 2) { r.u8(); r.i8(); r.u8(); }   // 人工泛音：3 个额外字节
        else if (htype === 3) { r.u8(); }              // 点弦泛音
      } else {
        r.i8();
      }
    }
    if (f2 & 0x20) { r.i8(); r.i8(); }         // 颤音（GP4/5 同）
  }

  /**
    * 一个音符（GP3/4 与 GP5 的字段不同）
    * @returns {object} {string, fret, velocity, type}
    */
  function readNote(r, ver, stringNo) {
    var flags = r.u8();
    var note = { string: stringNo, fret: 0, velocity: 95, type: 1 };
    if (flags & 0x20) note.type = r.u8();
    if (ver.major >= 5) {
      if (flags & 0x10) note.velocity = unpackVelocity(r.i8());
      if (flags & 0x20) note.fret = r.i8();
      if (flags & 0x80) { r.i8(); r.i8(); }
      if (flags & 0x01) r.f64();               // 时值百分比
      r.u8();                                  // flags2（始终存在）
      if (flags & 0x08) readNoteEffects(r, ver);
    } else {
      if (flags & 0x01) { r.i8(); r.i8(); }    // 时值 + 三连音
      if (flags & 0x10) note.velocity = unpackVelocity(r.i8());
      if (flags & 0x20) note.fret = r.i8();
      if (flags & 0x80) { r.i8(); r.i8(); }
      if (flags & 0x08) readNoteEffects(r, ver);
    }
    if (note.fret < 0) note.fret = 0;
    if (note.fret > 99) note.fret = 0;
    return note;
  }

  /**
    * GP 打击乐编号 → 应用鼓组支持的编号。
    * GP5 的鼓轨用的就是 GM 打击乐编号，但 GP 把「底鼓」放在 35（GM 里 35 是低音鼓、36 才是底鼓），
    * 另外应用只内置了常用几件（底鼓/军鼓/拍手/踩镲/嗵鼓/叮叮镲/吊镲/镲片/边击/沙锤）。
    */
  var DRUM_MAP = {
    35: 36,   // 底鼓 → 应用的底鼓
    41: 45,   // 低落地嗵 → 低嗵鼓
    43: 48,   // 高落地嗵 → 中嗵鼓
    47: 48,   // 中低嗵鼓 → 中嗵鼓
    57: 49,   // 镲片 2 → 镲片
    58: 49,
    64: 50    // 高嗵鼓
  };

  /** 鼓编号归一化（不在表里的保持原值） */
  function mapDrum(fret) {
    var v = DRUM_MAP[fret];
    return (v === undefined) ? fret : v;
  }

  /**
    * GTP 轨 → 应用里的角色/音色。
    * 先看名字里的关键词，再看弦数（4 弦按贝斯、6/7 弦按吉他、鼓轨按鼓组）。
    */
  function trackRoleOf(name, track) {
    var n = (name || '').toLowerCase();
    if (track.isDrum || /drum|perc|鼓|打击/.test(n)) {
      return { role: 'drum', toneId: 'drumkit' };
    }
    if (/bass|贝斯|低音/.test(n)) return { role: 'bass', toneId: 'bass' };
    if (/piano|keys?|钢琴|键/.test(n)) return { role: 'synth', toneId: 'piano' };
    if (/guitar|吉他|gt[0-9]/.test(n)) return { role: 'synth', toneId: 'acousticGuitar' };
    if (/voice|vocal|人声|唱/.test(n)) return { role: 'synth', toneId: 'vocalAh' };
    var strings = (track.tuning && track.tuning.length) || 0;
    if (strings && strings <= 4) return { role: 'bass', toneId: 'bass' };
    return { role: 'synth', toneId: 'acousticGuitar' };
  }

  function parseBinary(buf) {
    var r = new BinReader(buf);
    /* BCFZ 是 Guitar Pro 5+ 的压缩封装：文件头就是 "BCFZ" 四个字节，
       不是「长度 + 版本串」，所以要单独认。 */
    var magic = r.bytes(4);
    r.p = 0;
    if (magic.length >= 4 && magic[0] === 0x42 && magic[1] === 0x43 &&
      magic[2] === 0x46 && magic[3] === 0x5a) {
      var err0 = new Error('这是 BCFZ 压缩封装的 GTP（Guitar Pro 5+ 默认格式），' +
        '请在 Guitar Pro 里另存为未压缩格式再导入');
      err0.code = 'BCFZ';
      throw err0;
    }
    var versionStr = r.byteSizeString(30);
    if (/^BCFZ/i.test(versionStr)) {
      var err = new Error('这是 BCFZ 压缩封装的 GTP（Guitar Pro 5+ 默认格式），' +
        '请在 Guitar Pro 里另存为未压缩格式再导入');
      err.code = 'BCFZ';
      throw err;
    }
    var ver = detectVersion(versionStr);
    if (!ver) {
      var e2 = new Error('不认识的 GTP 版本：' + versionStr);
      e2.code = 'VERSION';
      throw e2;
    }
    var isGP5 = ver.major >= 5;

    var out = {
      name: '', artist: '', album: '', author: '', bpm: 120,
      timeSignature: [4, 4], key: 'C', capo: 0, tracks: [], chords: []
    };

    /* ---------- 歌曲信息 ---------- */
    out.name = r.intByteSizeString();
    out.subtitle = r.intByteSizeString();
    out.artist = r.intByteSizeString();
    out.album = r.intByteSizeString();
    r.intByteSizeString();                     // words（作词）
    if (isGP5) r.intByteSizeString();          // music（作曲，GP4 及以下没有这一项）
    r.intByteSizeString();                     // copyright
    out.author = r.intByteSizeString();        // tabbed by（制谱人）
    r.intByteSizeString();                     // instructions
    var noticeCount = r.i32();
    if (noticeCount > 0 && noticeCount < 1000) {
      for (var ni = 0; ni < noticeCount; ni++) r.intByteSizeString();
    }

    /* ---------- 歌词（GP4 起才有） ---------- */
    if (!isGP5) r.u8();                        // 三连音感觉
    if (ver.major >= 4) {
      r.i32();                                 // 歌词绑定的轨
      for (var li = 0; li < 5; li++) { r.i32(); r.intSizeString(); }
    }

    /* ---------- GP5 专属：RSE 主效果 + 页面设置 ---------- */
    if (isGP5) {
      if (ver.minor > 0) { r.i32(); r.i32(); r.skip(11); }   // 音量 + 11 段均衡器
      r.skip(8);                               // 页面尺寸
      r.skip(16);                              // 页边距
      r.i32();                                 // 谱面比例
      r.i16();                                 // 页眉页脚
      for (var ps = 0; ps < 10; ps++) r.intByteSizeString();
      r.intByteSizeString();                   // 速度名
    }

    /* ---------- 速度 / 调号 / 八度 ---------- */
    var tempo = r.i32();
    if (isGP5 && ver.minor > 0) r.u8();        // 「隐藏速度」标记
    var keyRoot = isGP5 ? r.i8() : r.i32();
    if (isGP5) r.i32(); else r.i8();           // 八度
    out.bpm = (tempo > 0 && tempo < 1000) ? tempo : 120;
    out.key = keyName(keyRoot);

    /* ---------- 64 个 MIDI 通道 ---------- */
    for (var ci = 0; ci < 64; ci++) {
      r.i32(); r.skip(6); r.skip(2);
    }
    if (isGP5) {
      for (var di = 0; di < 19; di++) r.i16();   // 反复记号指向的小节
      r.i32();                                   // 混响
    }

    var measureCount = r.i32();
    var trackCount = r.i32();
    if (!(measureCount > 0 && measureCount < 20000)) measureCount = 0;
    if (!(trackCount > 0 && trackCount < 200)) trackCount = 0;

    /* ---------- 小节头 ---------- */
    var headers = [];
    var prevHeader = null;
    for (var mn = 1; mn <= measureCount; mn++) {
      if (isGP5 && prevHeader) r.skip(1);       // 每个小节头前有 1 个空字节
      var hflags = r.u8();
      var h = {
        number: mn,
        num: prevHeader ? prevHeader.num : 4,
        den: prevHeader ? prevHeader.den : 4,
        keyRoot: prevHeader ? prevHeader.keyRoot : keyRoot,
        repeatOpen: false, marker: null
      };
      if (hflags & 0x01) h.num = r.i8();
      if (hflags & 0x02) h.den = r.i8();
      h.repeatOpen = !!(hflags & 0x04);
      if (hflags & 0x08) r.i8();               // 反复记号结束
      if (isGP5) {
        if (hflags & 0x20) {                   // 段落标记
          h.marker = r.intByteSizeString();
          r.skip(4);                           // 颜色
        }
        if (hflags & 0x40) { h.keyRoot = r.i8(); r.i8(); }
        if (hflags & 0x10) r.u8();             // 反复记号备选
        if (hflags & 0x03) r.skip(4);          // 符尾
        if (!(hflags & 0x10)) r.skip(1);
        r.u8();                                // 三连音感觉
      } else {
        if (hflags & 0x10) r.u8();
        if (hflags & 0x20) { h.marker = r.intByteSizeString(); r.skip(4); }
        if (hflags & 0x40) { h.keyRoot = r.i8(); r.i8(); }
      }
      headers.push(h);
      prevHeader = h;
    }
    out.timeSignature = [headers.length ? headers[0].num : 4,
      headers.length ? headers[0].den : 4];

    /* ---------- 轨 ---------- */
    var tracks = [];
    for (var tn = 1; tn <= trackCount; tn++) {
      if (isGP5 && (tn === 1 || (ver.major === 5 && ver.minor === 0))) r.skip(1);
      var tflags = r.u8();
      var track = {
        number: tn, name: '', tuning: [], isDrum: !!(tflags & 0x01),
        capo: 0, notes: []
      };
      track.name = r.byteSizeString(40);
      var stringCount = r.i32();
      if (!(stringCount >= 0 && stringCount <= 7)) stringCount = 0;
      for (var ti = 0; ti < 7; ti++) {
        var tv = r.i32();
        if (ti < stringCount) track.tuning.push(tv);
      }
      r.i32();                                 // 端口
      var chanIdx = r.i32() - 1;
      r.i32();                                 // 效果通道
      if (chanIdx === 9) track.isDrum = true;  // 第 10 通道 = 鼓
      r.i32();                                 // 品位数
      track.capo = r.i32();
      r.skip(4);                               // 颜色
      if (isGP5) {
        r.i16();                               // 显示设置
        r.u8();                                // 自动重音
        r.u8();                                // 音色库
        r.u8();                                // 人性化
        r.i32(); r.i32(); r.i32();             // 五线谱移调等
        r.skip(12);
        readRseInstrument(r, ver);
        if (ver.minor > 0) {
          r.skip(4);                           // 均衡器
          r.intByteSizeString();              // RSE 效果名
          r.intByteSizeString();              // RSE 效果分类
        }
      }
      tracks.push(track);
    }
    if (isGP5) r.skip(ver.minor === 0 ? 2 : 1);

    /* ---------- 小节（每个小节里每条轨各一份） ---------- */
    var measureStart = 960;                    // 一拍 = 960 tick
    var curTempo = out.bpm;
    for (var hi = 0; hi < headers.length; hi++) {
      var hd = headers[hi];
      for (var ti2 = 0; ti2 < tracks.length; ti2++) {
        readMeasure(r, tracks[ti2], hd, ver, measureStart, curTempo);
      }
      /* 小节长度（tick）= 拍数 × 每拍的 tick */
      var lenTicks = hd.num * (3840 / Math.max(1, hd.den));
      measureStart += lenTicks;
    }

    /* ---------- 整理成轨 ---------- */
    for (var k = 0; k < tracks.length; k++) {
      var tk = tracks[k];
      var rl = trackRoleOf(tk.name, tk);
      var tnotes = tk.notes;
      if (tk.isDrum) {
        tnotes = tnotes.map(function (n) {
          return {
            pitch: mapDrum(n.fret), fret: n.fret, string: n.string,
            vel: n.vel, isDrum: true, beat: n.beat, len: n.len, bar: n.bar
          };
        });
      }
      out.tracks.push({
        name: tk.name || ('轨 ' + (k + 1)),
        strings: tk.tuning.length,
        tuning: tk.tuning.slice(),
        isDrum: tk.isDrum,
        capo: tk.capo,
        role: rl.role,
        toneId: rl.toneId,
        notes: tnotes
      });
    }
    out.capo = tracks.length ? (tracks[0].capo || 0) : 0;
    return out;
  }

  /** 一个小节（GP5 有 2 个声部，GP3/4 只有 1 个） */
  function readMeasure(r, track, header, ver, measureStart, curTempo) {
    var voices = ver.major >= 5 ? 2 : 1;
    for (var v = 0; v < voices; v++) {
      var beatCount = r.i32();
      if (!(beatCount >= 0 && beatCount < 4096)) beatCount = 0;
      var start = measureStart;
      for (var b = 0; b < beatCount; b++) {
        start += readBeat(r, track, header, ver, start, curTempo);
      }
    }
    if (ver.major >= 5 && !r.eof()) r.u8();    // 换行标记（文件末尾可能没有）
  }

  /**
    * 一个节拍：返回它在下一拍之前占多少 tick
    */
  function readBeat(r, track, header, ver, start, curTempo) {
    var flags = r.u8();
    var status = -1;
    if (flags & 0x40) status = r.u8();        // 0 = 空拍（不占时值），2 = 休止
    /* 时值：字节 b → 1<<(b+2) （1=全音符 2=二分 4=四分 8=八分 16=十六分） */
    var durByte = r.i8();
    var durValue = Math.pow(2, durByte + 2);
    var dotted = !!(flags & 0x01);
    var tupletFactor = 1;
    if (flags & 0x20) {
      var tp = TUPLETS[r.i32()];
      if (tp) tupletFactor = tp[1] / tp[0];
    }
    if (flags & 0x02) readChord(r, ver, track.tuning.length);
    if (flags & 0x04) r.intByteSizeString();   // 歌词/文字
    if (flags & 0x08) readBeatEffects(r, ver);
    if (flags & 0x10) {
      var mix = readMixTableChange(r, ver);
      if (mix.tempo > 0) curTempo = mix.tempo;
    }

    /* 音符 */
    var stringFlags = r.u8();
    var notes = [];
    for (var si = 0; si < track.tuning.length; si++) {
      if (!(stringFlags & (1 << (7 - (si + 1))))) continue;
      var note = readNote(r, ver, si + 1);
      if (note.type === 2) {
        /* 延音线：品位沿用同弦上一个音 */
        var prev = lastFretOf(track, si + 1);
        note.fret = prev >= 0 ? prev : note.fret;
      }
      var open = track.tuning[si];
      /* 鼓轨没有固定音高：品位就是「鼓件编号」（GP 用的是 GM 打击乐编号） */
      var pitch = open + note.fret;
      notes.push({
        pitch: pitch,
        fret: note.fret, string: note.string,
        vel: Math.max(0, Math.min(1, note.velocity / 127)),
        isDrum: track.isDrum
      });
    }
    /* GP5：音符之后还有一组「显示用」标志（谱表/括线/八度…） */
    if (ver.major >= 5) {
      var beatFlags2 = r.i16();
      if (beatFlags2 & 0x0800) r.u8();          // 断开次级符尾
    }

    /* 位置与长度（以四分音符为 1） */
    var durTicks = 960 * 4 / durValue;
    if (dotted) durTicks *= 1.5;
    durTicks *= tupletFactor;
    /* 空拍（status = 0）不占时值：后面的拍位置不往后推 */
    if (status === 0) durTicks = 0;
    for (var ni = 0; ni < notes.length; ni++) {
      /* GP 的第 0 个小节从 tick 960 开始（960 tick = 1 拍），
         这里换算成「相对全曲开头」的拍位，让第一个音落在第 0 拍。 */
      notes[ni].beat = (start - 960) / 960;
      notes[ni].len = durTicks / 960;
      notes[ni].bar = header.number;
    }
    for (var k = 0; k < notes.length; k++) track.notes.push(notes[k]);
    track._lastFret = track._lastFret || {};
    for (var k2 = 0; k2 < notes.length; k2++) {
      track._lastFret[notes[k2].string] = notes[k2].fret;
    }
    return durTicks;
  }

  /** 同弦上一个音的品位（延音线用） */
  function lastFretOf(track, stringNo) {
    if (!track._lastFret) return -1;
    var v = track._lastFret[stringNo];
    return (v === undefined) ? -1 : v;
  }



  function keyName(semi) {
    var names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    var i = ((semi % 12) + 12) % 12;
    return names[i];
  }

  /**
   * 解析 GTP（自动判断 ASCII / 二进制）。
   * @param {ArrayBuffer|string} input
   */
  function parse(input, opts) {
    if (typeof input === 'string') {
      if (!looksAscii(input)) throw new Error('不是可识别的 GTP 文本');
      return parseAscii(input);
    }
    var buf = input;
    /* 先按文本试一次（ASCII GTP 是纯文本） */
    try {
      var bytes = new Uint8Array(buf);
      var headTxt = '';
      for (var i = 0; i < Math.min(64, bytes.length); i++) {
        headTxt += String.fromCharCode(bytes[i]);
      }
      if (looksAscii(headTxt)) {
        var full = '';
        for (var j = 0; j < bytes.length; j++) full += String.fromCharCode(bytes[j]);
        return parseAscii(full);
      }
    } catch (e) { /* 继续按二进制解析 */ }
    return parseBinary(buf);
  }

  BS.gtp = {
    parse: parse,
    parseAscii: parseAscii,
    parseBinary: parseBinary,
    buildAscii: buildAscii,
    looksAscii: looksAscii,
    _tokenizeSeg: tokenizeSeg,
    _detectVersion: detectVersion,
    _decodeText: decodeText,
    TUNING_6: TUNING_6,
    TUNING_7: TUNING_7
  };
})(window);
