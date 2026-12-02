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
      out.tracks.push({
        name: tk.title || ('轨 ' + (ti + 1)),
        strings: nStrings,
        tuning: tuning.slice().reverse(),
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

  /* ================= 二进制 GTP（GP3 / GP4 / GP5） ================= */

  /** 整数编码字符串：1 字节长度 + 每字节 4bit 编码 1 个字符 */
  function readIntString(r) {
    var len = r.u8();
    if (!len) return '';
    var bytes = r.bytes(len);
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      out += String.fromCharCode(b & 0x0f);
      var hi = (b >> 4) & 0x0f;
      if (hi) out += String.fromCharCode(hi);
    }
    return out;
  }

  /** 写整数编码字符串 */
  function writeIntString(str) {
    str = str || '';
    var chars = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i) & 0x0f;
      chars.push(c);
    }
    if (chars.length % 2) chars.push(0);
    var bytes = [];
    for (var j = 0; j < chars.length; j += 2) {
      bytes.push((chars[j] & 0x0f) | ((chars[j + 1] & 0x0f) << 4));
    }
    return [bytes.length].concat(bytes);
  }

  /** 二进制读取器 */
  function BinReader(buf) {
    this.dv = new DataView(buf);
    this.p = 0;
    this.buf = buf;
  }
  BinReader.prototype.u8 = function () { return this.dv.getUint8(this.p++); };
  BinReader.prototype.i8 = function () { return this.dv.getInt8(this.p++); };
  BinReader.prototype.u16 = function () {
    var v = this.dv.getUint16(this.p, true); this.p += 2; return v;
  };
  BinReader.prototype.i16 = function () {
    var v = this.dv.getInt16(this.p, true); this.p += 2; return v;
  };
  BinReader.prototype.u32 = function () {
    var v = this.dv.getUint32(this.p, true); this.p += 4; return v;
  };
  BinReader.prototype.i32 = function () {
    var v = this.dv.getInt32(this.p, true); this.p += 4; return v;
  };
  BinReader.prototype.bytes = function (n) {
    var out = [];
    for (var i = 0; i < n; i++) out.push(this.dv.getUint8(this.p++));
    return out;
  };
  BinReader.prototype.skip = function (n) { this.p += n; };
  BinReader.prototype.rest = function () { return this.buf.byteLength - this.p; };
  BinReader.prototype.eof = function () { return this.p >= this.buf.byteLength; };

  /* GP3/4/5 每个小节每弦的槽位数（八分音符粒度） */
  function slotsPerBar(version) {
    return version >= 5 ? 16 : 8;
  }

  /**
   * 解析二进制 GTP。
   * @returns {object} 与 parseAscii 相同结构
   */
  function parseBinary(buf) {
    var r = new BinReader(buf);
    /* 版本字符串：到第一个 \n 或 \r 为止（也可能是 "BCFZ" 压缩容器） */
    var head = [];
    while (!r.eof() && head.length < 64) {
      var c = r.u8();
      if (c === 0x0a || c === 0x0d) break;
      head.push(c);
    }
    var versionStr = String.fromCharCode.apply(null, head);
    var ver = 3;
    var vm = /v(\d+)\.(\d+)/i.exec(versionStr);
    if (vm) ver = parseInt(vm[1], 10);
    if (/^BCFZ/i.test(versionStr)) {
      var err = new Error('这是 BCFZ 压缩封装的 GTP（Guitar Pro 5+ 默认格式），' +
        '请在 Guitar Pro 里另存为未压缩格式再导入');
      err.code = 'BCFZ';
      throw err;
    }
    if (ver < 3 || ver > 7) {
      var e2 = new Error('不认识的 GTP 版本：' + versionStr);
      e2.code = 'VERSION';
      throw e2;
    }

    var out = {
      name: '', artist: '', album: '', author: '', bpm: 120,
      timeSignature: [4, 4], key: 'C', capo: 0, tracks: [], chords: []
    };
    out.name = readIntString(r);
    out.artist = readIntString(r);
    out.album = readIntString(r);
    out.author = readIntString(r);
    readIntString(r);           // wordsAndMusic
    readIntString(r);           // copyright
    readIntString(r);           // tabwriter
    readIntString(r);           // instructions

    if (ver >= 5) {
      /* GP5：多了一堆歌词/页面设置字段 → 逐个跳过 */
      var lyrics = readIntString(r);          // 歌词
      r.skip(4);                                // flags?
      r.skip(1); r.skip(1); r.skip(1); r.skip(1); // ?
    }
    var flags = r.i32();
    out.bpm = 120;
    var tsNum = r.u8(), tsDen = r.u8();
    out.timeSignature = [tsNum || 4, tsDen || 4];
    out.bpm = r.i32() || 120;
    var key = r.i32();
    out.key = keyName(key);
    if (ver >= 5) {
      /* GP5 的 flags 里塞了 capo 等 */
      out.capo = (flags >> 24) & 0x0f;
    }

    /* 轨（channel） */
    var channels = 1;
    if (ver >= 5) {
      var mixTable = r.i32();     // 混合表条目数
      r.skip(mixTable * 2);
      channels = r.u8();
    } else {
      channels = r.i32();
    }
    if (!channels || channels > 64) channels = 1;

    var chans = [];
    for (var ci = 0; ci < channels; ci++) {
      var cname = readIntString(r);
      var stringCount = r.u8();
      var fretCount = r.u8();
      var volume = r.u8();
      var balance = r.u8();
      var chorus = r.u8();
      var reverb = r.u8();
      var phaser = r.u8();
      var tremolo = r.u8();
      r.skip(2);
      var capo = r.u8();
      var color = r.u8();
      var matrix = r.bytes(stringCount * fretCount);
      chans.push({
        name: cname, stringCount: stringCount, fretCount: fretCount,
        volume: volume, balance: balance, chorus: chorus, reverb: reverb,
        phaser: phaser, tremolo: tremolo, capo: capo, color: color, matrix: matrix
      });
    }

    /* 小节 */
    var barCount = r.i32();
    if (!isFinite(barCount) || barCount < 0 || barCount > 100000) barCount = 0;
    var slots = slotsPerBar(ver);
    var beatPerBar = out.timeSignature[0] * (4 / Math.max(1, out.timeSignature[1]));
    var secPerSlot = (60 / out.bpm) / 2;         // 一个槽位 = 八分音符

    var perChan = chans.map(function () { return []; });
    for (var b = 0; b < barCount; b++) {
      for (var cj = 0; cj < chans.length; cj++) {
        var chan = chans[cj];
        for (var st = 0; st < chan.stringCount; st++) {
          for (var sl = 0; sl < slots; sl++) {
            if (r.eof()) break;
            var flags2 = r.u8();
            var fret = r.u8();
            var vel = r.u8();
            if (!(flags2 & 0x40)) continue;        // 没有音
            var beat = (b * beatPerBar + sl * 0.5);
            var pitch = stringPitch(chan, st, fret);
            if (pitch === null) continue;
            perChan[cj].push({
              beat: beat, len: 0.5, pitch: pitch,
              vel: vel > 127 ? 1 : vel / 127,
              string: st + 1, fret: fret
            });
          }
        }
      }
    }

    /* 整理成轨 */
    var tuning6 = TUNING_6;
    perChan.forEach(function (list, i) {
      var chan = chans[i];
      out.tracks.push({
        name: chan.name || ('轨 ' + (i + 1)),
        strings: chan.stringCount,
        tuning: tuning6.slice(),
        notes: list
      });
    });
    return out;
  }

  /** 弦的音高：GP 的 channel 矩阵第 0 列是最高弦 */
  function stringPitch(chan, stringIdx, fret) {
    /* GP 里 string 0 = 最细的弦（最高音） */
    var order = [4, 3, 2, 1, 0];   // EADGBE 从高到低
    var base = TUNING_6;
    if (chan.stringCount >= 7) base = TUNING_7;
    var oi = stringIdx < order.length ? order[stringIdx] : stringIdx;
    if (oi < 0 || oi >= base.length) return null;
    var open = base[base.length - 1 - oi];
    return open + fret;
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
    _readIntString: readIntString,
    _writeIntString: writeIntString,
    _tokenizeSeg: tokenizeSeg,
    TUNING_6: TUNING_6,
    TUNING_7: TUNING_7
  };
})(window);
