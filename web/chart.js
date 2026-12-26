// 周の重ね合わせのグラフ（自前の canvas。外のライブラリは使わない）
// 上から「基準の周とのタイムの差」（2周以上のとき）と、選んだチャンネルを1段ずつ。横軸は距離か時間で、全段で共通。
// ホイールで横に拡大・縮小、ドラッグで横に動かす、ダブルクリックで全体に戻す。マウスの位置の値を各段の見出しに出す。
// 見出しの値は、周ごとに同じ幅の列を右にそろえ、全部の段で縦に並べる（数字の形と、列の入れ方は web/graphcalc.js。SP-10-70）。
'use strict';

const Chart = (() => {
  const PAD_L = 52, PAD_R = 10, PAD_T = 22, PAD_T2 = 36, PAD_B = 4, AXIS_H = 22;   // PAD_T2：見出しが2行の段（拡大しているときの差の段）
  const FONT = '11px "Yu Gothic UI", "Segoe UI", sans-serif';
  let root = null, data = null, opts = null, view = null, viewX = null, cursorX = null, pinned = null, panels = [], drag = null;
  let marks = [];             // 区間の線の位置 [{x, label, sel}]（SP-10-37）
  let zero = false;           // 区間の頭で差を0にする（SP-10-38）
  let sel = null;             // Shift を押しながら引いている範囲 [始め, いま]
  let meas = null;            // 測っている2点 {a, b}（横軸の値。Shift＋ドラッグでなぞった範囲の両端。SP-10-72）
  const GRAB = 5;             // 測っている端をつかめる近さ（px）

  let late = false;           // つかんでいる間に枠の大きさが変わった（段を作り直すと、つかんでいる canvas が消えるので、離してから作り直す）
  window.addEventListener('mouseup', () => { drag = null; if (late) { late = false; if (data && root) { layout(); draw(); } } });

  function css(name) { return getComputedStyle(document.body).getPropertyValue(name).trim(); }

  // 周の横軸（距離か時間）の配列
  // 時間の横軸で区間の頭にそろえているときは、区間ごとにずらした時刻（opts.shift。SP-10-16）
  function xs(lap) {
    if (opts.x === 'dist') return lap.s;
    if (!opts.shift || !lap.t) return lap.t;
    if (!lap._tx || lap._txFor !== opts.shift) { lap._tx = lap.t.map((t) => (t === null ? null : opts.shift(lap, t))); lap._txFor = opts.shift; }
    return lap._tx;
  }

  function fullRange() {
    let hi = 0;
    for (const lap of data.laps) { const a = xs(lap); if (a && a.length) hi = Math.max(hi, a[a.length - 1] ?? 0); }
    return [0, hi || 1];
  }

  // 増える一方の配列で、x の値を補って読む（範囲の外・空欄は null）
  function valueAt(xa, ya, x) {
    if (!xa || !ya || !xa.length || x < xa[0] || x > xa[xa.length - 1]) return null;
    let lo = 0, hi = xa.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xa[m] <= x) lo = m; else hi = m; }
    const a = ya[lo], b = ya[hi];
    if (a === null || b === null) return a ?? b;
    const dx = xa[hi] - xa[lo];
    return dx > 0 ? a + (b - a) * (x - xa[lo]) / dx : a;
  }

  // 区間の頭（区間の線の位置）ごとに、そこでの差を引いて0から始める
  function zeroed(xa, ya) {
    const heads = marks.map((m) => m.x).filter((v) => v !== null && v !== undefined).sort((a, b) => a - b);
    const out = new Array(ya.length);
    let k = -1, base = 0;
    for (let i = 0; i < ya.length; i++) {
      while (k + 1 < heads.length && xa[i] !== null && xa[i] >= heads[k + 1]) { k++; base = valueAt(xa, ya, heads[k]) ?? base; }
      out[i] = ya[i] === null ? null : ya[i] - (k < 0 ? 0 : base);
    }
    return out;
  }

  function tickStep(lo, hi, n) {
    const raw = (hi - lo) / n, p = Math.pow(10, Math.floor(Math.log10(raw)));
    return [1, 2, 2.5, 5, 10].map((k) => k * p).find((k) => k >= raw) || 10 * p;
  }
  function niceTicks(lo, hi, n) {
    if (!(hi > lo)) return [lo];
    const step = tickStep(lo, hi, n);
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(10));
    return out;
  }
  // 目盛りの刻みを書き分けられる小数の桁（0.1 刻みなら1桁、0.25 刻みなら2桁）。
  // 13.5〜13.8 V のように幅が狭い値でも、目盛りが全部「14」にならないように（2026-12-06）
  function stepDecimals(step) {
    for (let k = 0; k < 6; k++) { const v = step * Math.pow(10, k); if (Math.abs(v - Math.round(v)) < 1e-6 * Math.max(1, v)) return k; }
    return 6;
  }

  function series(panel, lap) {
    if (panel.kind === 'off') return lap.off ? { x: data.grid, y: lap.off } : null;
    if (panel.kind === 'delta') {
      if (!lap.delta) return null;
      const x = opts.x === 'dist' ? data.grid : data.ref_t;
      return { x, y: zero ? zeroed(x, lap.delta) : lap.delta };
    }
    const y = lap.channels[panel.name];
    return y ? { x: xs(lap), y } : null;
  }

  function buildPanels() {
    panels = [];
    const many = data.laps.filter((l) => l.delta).length >= 2;
    if (many) panels.push({ kind: 'delta', name: 'delta', label: '基準の周との差', unit: '秒', state: false });
    // 線のずれ（SP-10-15）：距離の横軸で、比べる周があるときだけ
    if (opts.offset && opts.x === 'dist' && data.distance && data.laps.filter((l) => l.off).length >= 2) {
      panels.push({ kind: 'off', name: 'off', label: '線のずれ（基準の線から右が＋）', unit: 'm', state: false });
    }
    for (const c of opts.channels) panels.push({ kind: 'chan', name: c.name, label: c.label || c.name, unit: c.unit, state: c.kind === 'state' });
    // 値の小数の桁と、列の幅に使ういちばん長い字。周の全部から決めるので、拡大しても変わらない
    for (const p of panels) {
      let lo = Infinity, hi = -Infinity;
      for (const lap of data.laps) {
        const ya = p.kind === 'chan' ? lap.channels[p.name] : lap[p.kind];
        if (ya) for (const y of ya) { if (y === null) continue; if (y < lo) lo = y; if (y > hi) hi = y; }
      }
      if (!(hi >= lo)) lo = hi = 0;
      p.dec = p.kind === 'delta' ? 3 : p.kind === 'off' ? 1 : p.state ? 0 : GraphCalc.decimals(p.unit, lo, hi);
      const big = p.kind === 'chan' ? 0 : Math.max(-lo, hi, hi - lo);
      p.wide = p.kind === 'delta' ? [GraphCalc.signed(big, 3)] : p.kind === 'off' ? [`右 ${big.toFixed(1)}`] : [GraphCalc.num(lo, p.dec), GraphCalc.num(hi, p.dec)];
      p.wideDiff = p.kind === 'chan' ? GraphCalc.signed(hi - lo, p.dec) : '';
    }
    cols = null;
  }

  // 見出しの列。幅は全部の段で同じ（段どうしで縦にそろえるため）
  let cols = null;
  function columns(g, w) {
    if (cols && cols.w === w) return cols;
    g.font = FONT;
    const wide = (t) => Math.ceil(g.measureText(t.replace(/[0-9]/g, '8')).width) + 1;
    const numW = Math.max(...panels.flatMap((p) => p.wide.map(wide)), wide('—'));
    const difW = Math.max(0, ...panels.map((p) => (p.wideDiff ? wide(p.wideDiff) : 0)));
    const name = Math.min(120, Math.max(...panels.map((p) => wide(nameOf(p)))) + 8);
    cols = { w, numW, difW, ...GraphCalc.fitColumns({ width: w - PAD_L - PAD_R, name, numW, difW, laps: data.laps.length }) };
    // 入りきらない周は終わりから省く（基準の周は残す）
    let over = data.laps.length - cols.show;
    cols.laps = data.laps.slice();
    for (let i = cols.laps.length - 1; i >= 0 && over > 0; i--) if (!cols.laps[i].ref) { cols.laps.splice(i, 1); over--; }
    return cols;
  }
  const nameOf = (p) => (p.unit ? `${p.label}（${p.unit}）` : p.label);
  const zoomed = () => { const [lo, hi] = fullRange(); return view[0] > lo + 1e-6 || view[1] < hi - 1e-6; };

  // 横軸の目盛り。字どうしが重ならない数にする
  function xticks(g, w) {
    g.font = FONT;
    const each = g.measureText(GraphCalc.axisX(view[1], opts.x, 0)).width + 14;
    const n = Math.max(2, Math.min(8, Math.floor((w - PAD_L - PAD_R) / each)));
    return { at: niceTicks(view[0], view[1], n), dec: Math.min(2, stepDecimals(tickStep(view[0], view[1], n))) };
  }

  function layout() {
    root.textContent = '';
    const h = root.clientHeight || 400;
    const n = Math.max(1, panels.length);
    const each = Math.max(90, Math.floor((h - AXIS_H) / n));
    for (const p of panels) {
      const wrap = document.createElement('div');
      wrap.className = 'plot';
      const head = document.createElement('div');
      head.className = 'plothead';
      const cv = document.createElement('canvas');
      cv.style.height = each + 'px';
      wrap.append(head, cv);
      root.append(wrap);
      p.canvas = cv; p.head = head; p.h = each; p.headKey = null;      // 見出しの中身も作り直す
    }
    const axis = document.createElement('canvas');
    axis.className = 'xaxis';
    axis.style.height = AXIS_H + 'px';
    root.append(axis);
    root.axis = axis;
    for (const cv of root.querySelectorAll('canvas')) bind(cv);
  }

  function sizeCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return [g, w, h];
  }

  function px(x, w) { return PAD_L + (x - view[0]) / (view[1] - view[0]) * (w - PAD_L - PAD_R); }
  function xval(p, w) { return view[0] + (p - PAD_L) / (w - PAD_L - PAD_R) * (view[1] - view[0]); }

  function drawPanel(p) {
    const [g, w, h] = sizeCanvas(p.canvas);
    g.clearRect(0, 0, w, h);
    columns(g, w);
    const top = p.kind === 'delta' && zoomed() ? PAD_T2 : PAD_T;
    // 見える範囲の縦の幅
    let lo = Infinity, hi = -Infinity;
    for (const lap of data.laps) {
      const s = series(p, lap);
      if (!s || !s.x) continue;
      for (let i = 0; i < s.x.length; i++) {
        const x = s.x[i], y = s.y[i];
        if (x === null || y === null || x < view[0] || x > view[1]) continue;
        if (y < lo) lo = y; if (y > hi) hi = y;
      }
    }
    if (!isFinite(lo)) { lo = 0; hi = 1; }
    if (p.kind === 'delta' || p.kind === 'off') { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
    const padY = (hi - lo) * 0.08; lo -= padY; hi += padY;
    const py = (y) => top + (hi - y) / (hi - lo) * (h - top - PAD_B);
    // 目盛りと格子（控えめに）
    g.font = FONT;
    g.fillStyle = css('--muted'); g.strokeStyle = css('--grid'); g.lineWidth = 1;
    g.textAlign = 'right'; g.textBaseline = 'middle';
    const ystep = tickStep(lo, hi, 3), ydec = stepDecimals(ystep);
    for (const v of niceTicks(lo, hi, 3)) {
      const y = Math.round(py(v)) + 0.5;
      g.beginPath(); g.moveTo(PAD_L, y); g.lineTo(w - PAD_R, y); g.stroke();
      g.fillText(GraphCalc.num(v, ydec), PAD_L - 6, y);
    }
    for (const v of xticks(g, w).at) {
      const x = Math.round(px(v, w)) + 0.5;
      g.beginPath(); g.moveTo(x, top); g.lineTo(x, h - PAD_B); g.stroke();
    }
    if (p.kind === 'off') {       // 測位の誤差の内（±1 m）を薄く塗る
      const a = py(Math.min(1, hi)), b = py(Math.max(-1, lo));
      if (b > a) { g.fillStyle = css('--muted'); g.globalAlpha = 0.12; g.fillRect(PAD_L, a, w - PAD_L - PAD_R, b - a); g.globalAlpha = 1; }
    }
    if (p.kind === 'delta' || p.kind === 'off') {     // 0 の線（基準の周）
      g.strokeStyle = css('--muted'); const y = Math.round(py(0)) + 0.5;
      g.beginPath(); g.moveTo(PAD_L, y); g.lineTo(w - PAD_R, y); g.stroke();
    }
    // 線（基準の周を最後に描いて上に出す）
    g.save();
    g.beginPath(); g.rect(PAD_L, 0, w - PAD_L - PAD_R, h); g.clip();
    const order = data.laps.map((l, i) => i).sort((a, b) => (data.laps[a].ref ? 1 : 0) - (data.laps[b].ref ? 1 : 0));
    for (const i of order) {
      const lap = data.laps[i], s = series(p, lap);
      if (!s || !s.x) continue;
      g.strokeStyle = opts.color(lap.key); g.lineWidth = lap.ref ? 2 : 1.5; g.lineJoin = 'round';
      g.beginPath();
      let pen = false, lastY = null, lastXv = -Infinity;
      for (let k = 0; k < s.x.length; k++) {
        const x = s.x[k], y = s.y[k];
        if (x === null || y === null) { pen = false; continue; }
        if (x < lastXv) pen = false;            // 区間の頭でずらして時刻が戻った所はつながない
        lastXv = x;
        const X = px(x, w), Y = py(y);
        if (X < PAD_L - 50 || X > w + 50) { pen = false; lastY = Y; continue; }
        if (!pen) { g.moveTo(X, Y); pen = true; }
        else if (p.state) { g.lineTo(X, lastY); g.lineTo(X, Y); }
        else g.lineTo(X, Y);
        lastY = Y;
      }
      g.stroke();
    }
    if (sel) {                    // Shift を押しながら引いている範囲
      const a = px(Math.min(sel[0], sel[1]), w), b = px(Math.max(sel[0], sel[1]), w);
      g.fillStyle = css('--accent'); g.globalAlpha = 0.15; g.fillRect(a, top, b - a, h - top - PAD_B); g.globalAlpha = 1;
      g.strokeStyle = css('--accent'); g.lineWidth = 1;
      for (const x of [a, b]) { const at = Math.round(x) + 0.5; g.beginPath(); g.moveTo(at, top); g.lineTo(at, h - PAD_B); g.stroke(); }
    }
    if (meas) {                   // 測っている2点のあいだ
      const X = [px(meas.a, w), px(meas.b, w)];
      g.fillStyle = css('--accent'); g.globalAlpha = 0.1; g.fillRect(Math.min(...X), top, Math.abs(X[1] - X[0]), h - top - PAD_B); g.globalAlpha = 1;
      g.strokeStyle = css('--accent'); g.lineWidth = 1;
      for (const x of X) {
        const at = Math.round(x) + 0.5;
        g.beginPath(); g.moveTo(at, top); g.lineTo(at, h - PAD_B); g.stroke();
        g.fillRect(at - 2.5, top, 5, 9);       // つかむ所
      }
    }
    // 区間の線（縦の破線。札はいちばん上の段だけ）
    g.font = '10px "Yu Gothic UI", "Segoe UI", sans-serif'; g.textAlign = 'left'; g.textBaseline = 'top';
    for (const m of marks) {
      if (m.x === null || m.x === undefined || m.x < view[0] || m.x > view[1]) continue;
      const x = Math.round(px(m.x, w)) + 0.5, c = m.sel ? css('--accent') : css('--sbest');
      g.strokeStyle = c; g.lineWidth = m.sel ? 2 : 1; g.setLineDash([4, 3]);
      g.beginPath(); g.moveTo(x, top); g.lineTo(x, h - PAD_B); g.stroke(); g.setLineDash([]);
      if (p === panels[0] && m.label) { g.fillStyle = c; g.fillText(m.label, x + 3, top + 1); }
    }
    g.restore();
    // カーソル
    if (cursorX !== null && cursorX >= view[0] && cursorX <= view[1]) {
      const x = Math.round(px(cursorX, w)) + 0.5;
      g.strokeStyle = css('--text'); g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, top - 4); g.lineTo(x, h - PAD_B); g.stroke();
    }
    drawHead(p);
  }

  // 段の見出し：左に名前と単位、右に周ごとの値（基準の周のほかは、値の右に基準の周との差）。拡大しているときの差の段は、
  // 2行目に見えている範囲の差を同じ列で出す。箱は使い回し、カーソルを動かしたときは字だけを替える
  function drawHead(p) {
    const c = cols, two = p.kind === 'delta' && zoomed();
    const key = [two, c.w, c.diff, c.gap, ...c.laps.map((l) => l.key + opts.color(l.key))].join('|');
    if (p.headKey !== key) buildHead(p, c, two), p.headKey = key;
    const v = cursorX === null ? null : c.laps.map((lap) => readAt(p, lap));
    const ri = c.laps.findIndex((l) => l.ref), base = v && ri >= 0 ? v[ri] : null;
    p.cells.forEach((cell, i) => {
      cell.root.style.visibility = v ? '' : 'hidden';
      if (!v) return;
      const x = v[i];
      cell.num.textContent = x === null ? '—' : p.kind === 'delta' ? GraphCalc.signed(x, 3)
        : p.kind === 'off' ? (Math.abs(x) < 0.05 ? '0.0' : `${x > 0 ? '右' : '左'} ${Math.abs(x).toFixed(1)}`) : GraphCalc.num(x, p.dec);
      if (cell.dif) cell.dif.textContent = p.kind !== 'chan' || p.state || x === null || base === null ? '' : GraphCalc.signed(x - base, p.dec);
    });
    if (two) {
      const f = (t) => GraphCalc.axisX(t, opts.x);
      p.range.textContent = `範囲 ${f(view[0])}〜${f(view[1])}`;
      const r = rangeDiff();
      p.rcells.forEach((cell, i) => {
        const e = r.find((q) => q.lap === c.laps[i]);
        if (c.laps[i].ref) cell.root.style.visibility = 'hidden';      // 基準の周は、いつも0なので出さない
        cell.num.textContent = !e || e.lap.ref ? '' : e.d === null ? '—' : GraphCalc.signed(e.d, 3);
      });
    }
  }
  function buildHead(p, c, two) {
    const mk = (tag, cls, parent) => { const e = document.createElement(tag); e.className = cls; if (parent) parent.append(e); return e; };
    const row = (cls) => {
      const box = mk('div', cls, p.head), left = mk('span', 'pleft', box);
      const cells = c.laps.map((lap) => {
        const root = mk('span', 'pval', box), sw = mk('i', '', root), num = mk('span', 'pnum', root);
        root.style.marginLeft = c.gap + 'px';
        sw.style.background = opts.color(lap.key);
        num.style.width = c.numW + 'px';
        let dif = null;
        if (c.diff && !lap.ref) { dif = mk('span', 'pdif', root); dif.style.width = c.difW + 'px'; }
        return { root, num, dif };
      });
      return [left, cells];
    };
    p.head.textContent = '';
    const [left, cells] = row('prow');
    const name = mk('span', 'pname', left);
    name.textContent = nameOf(p);
    if (p === panels[0] && c.laps.length < data.laps.length) mk('span', 'pnote', left).textContent = `ほか${data.laps.length - c.laps.length}周は幅が足りない`;
    if (p.kind === 'off') mk('span', 'pnote', left).textContent = '1 m より小さいずれは読まない（実車の測位は同じ線でも2周の間で 1 m 前後ずれる。薄い帯が ±1 m）';
    p.cells = cells;
    if (two) [p.range, p.rcells] = row('prow prange');      // 見えている範囲の頭から終わりまでに、基準の周より何秒遅れたか（＋は遅れた。区間の頭で0にしていても、0にしない差で）
  }
  // カーソルの所の値（無ければ null）
  function readAt(p, lap) {
    const s = series(p, lap);
    if (!s) return null;
    if (p.kind === 'chan' && opts.shift && opts.lapTime) {    // ずらして描いているときは、その周の時刻で読む
      const t = opts.lapTime(lap, cursorX);
      return t === null ? null : valueAt(lap.t, s.y, t);
    }
    return valueAt(s.x, s.y, cursorX);
  }

  // 拡大して見ている範囲の頭から終わりまでのタイムの差（周ごと。0にしていない差で）
  function rangeDiff() {
    const x = opts.x === 'dist' ? data.grid : data.ref_t;
    return data.laps.filter((l) => l.delta).map((l) => {
      const a = valueAt(x, l.delta, view[0]), b = valueAt(x, l.delta, view[1]);
      return { lap: l, d: a === null || b === null ? null : b - a };
    });
  }

  function drawAxis() {
    const cv = root.axis;
    const [g, w, h] = sizeCanvas(cv);
    g.clearRect(0, 0, w, h);
    const { at, dec } = xticks(g, w);
    g.textAlign = 'center'; g.textBaseline = 'top';
    // 字は枠からはみ出さない所へ寄せる
    const place = (v, t) => { const half = g.measureText(t).width / 2; return [Math.min(w - half - 1, Math.max(half + 1, px(v, w))), half]; };
    let cur = null;
    const held = sel || (drag && drag.edge && drag.moved ? [meas.a, meas.b] : null);
    if (held) {                   // なぞっている・端を動かしている間は、離すとどこからどこまでになるかを出す
      const [a, b] = held.slice().sort((p, q) => p - q);
      const t = `${GraphCalc.axisX(a, opts.x)}〜${GraphCalc.axisX(b, opts.x)}（${opts.x === 'dist' ? GraphCalc.axisX(b - a, 'dist') : `${(b - a).toFixed(1)} 秒`}）`;
      cur = { t, at: place((a + b) / 2, t) };
    } else if (cursorX !== null && cursorX >= view[0] && cursorX <= view[1]) {
      const t = GraphCalc.axisX(cursorX, opts.x);
      cur = { t, at: place(cursorX, t) };
    }
    g.fillStyle = css('--muted');
    for (const v of at) {
      const t = GraphCalc.axisX(v, opts.x, dec), [x, half] = place(v, t);
      if (cur && Math.abs(x - cur.at[0]) < half + cur.at[1] + 6) continue;      // カーソルの所の字と重なる目盛りの字は出さない
      g.fillText(t, x, 4);
    }
    if (cur) { g.fillStyle = css('--text'); g.fillText(cur.t, cur.at[0], 4); }
  }

  function draw() { if (!data) return; for (const p of panels) drawPanel(p); drawAxis(); }

  // 測っている端のうち、画面の横の位置 X がつかめるもの（'a'・'b'・無ければ null）。近い方
  function edgeAt(X, w) {
    if (!meas) return null;
    const d = (k) => Math.abs(px(meas[k], w) - X), k = d('a') < d('b') ? 'a' : 'b';
    return d(k) <= GRAB ? k : null;
  }

  function bind(cv) {
    // 範囲をなぞる・端を動かすあいだは、枠や段の外へ出ても続ける（段は1つずつ別の canvas なので、つかんでおかないと、はみ出したところで取り消される）
    cv.addEventListener('pointerdown', (e) => {
      const r = cv.getBoundingClientRect();
      if (e.button === 0 && (e.shiftKey || edgeAt(e.clientX - r.left, r.width))) cv.setPointerCapture(e.pointerId);
    });
    cv.addEventListener('mousemove', (e) => {
      const r = cv.getBoundingClientRect(), x = xval(e.clientX - r.left, r.width);
      if (drag && drag.sel) {           // なぞっている端に、カーソルの線（動画・コース図も）が付いていく
        cursorX = Math.min(view[1], Math.max(view[0], x));
        sel = [drag.x0, cursorX];
        draw();
        if (opts.onCursor) opts.onCursor(cursorX, 'hover');
        return;
      }
      if (drag && drag.edge) {          // 測っている端を動かす。カーソルも端に付いていく
        if (!drag.moved && Math.abs(e.clientX - drag.px) < 3) return;
        const [lo, hi] = fullRange();
        drag.moved = true;
        cursorX = meas[drag.edge] = Math.min(hi, Math.max(lo, x));
        draw();
        if (opts.onCursor) opts.onCursor(cursorX, 'hover');
        if (opts.onMeasure) opts.onMeasure();
        return;
      }
      if (drag) {
        if (Math.abs(e.clientX - drag.px) < 3) return;
      const dx = (e.clientX - drag.px) / (r.width - PAD_L - PAD_R) * (drag.view[1] - drag.view[0]);
        setView(drag.view[0] - dx, drag.view[1] - dx);
        return;
      }
      cv.style.cursor = edgeAt(e.clientX - r.left, r.width) ? 'ew-resize' : '';
      cursorX = x; draw();
      if (opts.onCursor) opts.onCursor(cursorX, 'hover');
    });
    cv.addEventListener('mouseleave', () => { drag = null; sel = null; cursorX = pinned; draw(); if (opts.onCursor) opts.onCursor(cursorX, 'leave'); });
    cv.addEventListener('mousedown', (e) => {
      const r = cv.getBoundingClientRect();
      drag = { px: e.clientX, view: view.slice(), sel: e.shiftKey, edge: e.shiftKey ? null : edgeAt(e.clientX - r.left, r.width), x0: Math.min(view[1], Math.max(view[0], xval(e.clientX - r.left, r.width))) };
      e.preventDefault();
    });
    cv.addEventListener('mouseup', (e) => {     // 動かさずに離したら、その所にカーソルを留める。Shift で引いたら、その範囲を測る（SP-10-72。寄せない：離したとたんに枠いっぱいに広がると、選んだ所が変わったように見える）
      if (drag && drag.sel && sel && Math.abs(e.clientX - drag.px) >= 3) {
        const [lo, hi] = fullRange(), [a, b] = sel.map((v) => Math.min(hi, Math.max(lo, v))).sort((p, q) => p - q);
        drag = null; sel = null;
        if (!(b > a)) { draw(); return; }
        meas = { a, b };
        draw();
        if (opts.onMeasure) opts.onMeasure(true);
        return;
      }
      sel = null;
      if (drag && !drag.moved && Math.abs(e.clientX - drag.px) < 3) {
        const r = cv.getBoundingClientRect();
        pinned = cursorX = xval(e.clientX - r.left, r.width); draw();
        if (opts.onCursor) opts.onCursor(cursorX, 'pin');
      }
    });
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = cv.getBoundingClientRect(), x = xval(e.clientX - r.left, r.width);
      const k = WheelZoom.factor(e);   // 回した量に合わせて（タッチパッドで寄りすぎないように。SP-10-60）
      if (k === 1) return;
      setView(x - (x - view[0]) * k, x + (view[1] - x) * k);
    }, { passive: false });
    cv.addEventListener('dblclick', () => { view = fullRange(); draw(); });
  }

  function setView(a, b) {
    const [lo, hi] = fullRange();
    const span = Math.min(hi - lo, Math.max(b - a, (hi - lo) / 2000));
    a = Math.max(lo, Math.min(a, hi - span));
    view = [a, a + span];
    draw();
  }

  return {
    // data：/api/overlay の返事。o：{x: 'dist'|'time', channels: [{name,label,unit,kind}], color(key), onCursor(x, 'hover'|'leave'|'pin'), offset 線のずれの段を出すか,
    //   onMeasure(新しくなぞったか) 測る範囲が変わった, shift(lap, t) 時間の横軸でずらして描く時刻（無ければ周の頭からの秒のまま）, lapTime(lap, x) カーソルのときのその周の時刻}
    show(el, d, o, keepView) {
      root = el; data = d; opts = o;
      buildPanels(); layout();
      const full = fullRange();
      view = keepView && view && viewX === o.x && view[1] <= full[1] * 1.001 ? view : full;
      if (viewX !== o.x) cursorX = pinned = meas = null;
      if (meas && Math.max(meas.a, meas.b) > full[1]) meas = null;      // 短いコースの周に替わった
      viewX = o.x;
      draw();
    },
    redraw() { if (!data || !root) return; if (drag) { late = true; draw(); return; } layout(); draw(); },
    // 外（コース図）からカーソルを留める。見えている範囲の外なら、そこが真ん中に来るように動かす
    pin(x) {
      if (!data) return;
      pinned = cursorX = x;
      if (x < view[0] || x > view[1]) { const span = view[1] - view[0]; setView(x - span / 2, x + span / 2); } else draw();
    },
    cursor() { return cursorX; },
    // 見えている横の範囲 [頭, 終わり]（AI に見せる。SP-10-65）。何も出していなければ null
    range() { return data && view ? view.slice() : null; },
    // カーソルを送れる範囲 [頭, 終わり]：基準の周の横軸の頭から終わりまで（キーで送るとき。SP-10-59）。何も出していなければ null
    span() {
      if (!data) return null;
      const r = data.laps.find((l) => l.ref), a = r && xs(r);
      const ok = a && a.filter((v) => v !== null && v !== undefined);
      return ok && ok.length ? [ok[0], ok[ok.length - 1]] : fullRange();
    },
    // 区間の線の位置（横軸の値）を描く
    setMarks(list) { marks = list || []; if (data && root) draw(); },
    // 区間の頭で差を0にするか
    setZero(on) { zero = !!on; if (data && root) draw(); },
    // 横の範囲を a〜b にする（区間の表から寄るとき）。前後に少し余らせる
    zoom(a, b) {
      if (!data) return;
      const m = Math.max((b - a) * 0.08, opts.x === 'dist' ? 10 : 0.5);
      setView(a - m, b + m);
    },
    // k 倍に縮める・広げる（1より小さいと拡大）。カーソルが見えていればその所を、見えていなければ真ん中を動かさない（キーとボタン。SP-10-71）
    zoomBy(k) {
      if (!data) return;
      const x = cursorX !== null && cursorX >= view[0] && cursorX <= view[1] ? cursorX : (view[0] + view[1]) / 2;
      setView(x - (x - view[0]) * k, x + (view[1] - x) * k);
    },
    // 全体に戻す（ダブルクリックと同じ）
    full() { if (data) { view = fullRange(); draw(); } },
    // 測っている範囲 {a, b}（小さい方が a。SP-10-72）。測っていなければ null
    measure() { return !data || !meas ? null : { a: Math.min(meas.a, meas.b), b: Math.max(meas.a, meas.b) }; },
    measureClear() { meas = null; if (data && root) draw(); },
    // 周の i 番目の点の横軸の値（分からなければ null）
    xAt(lap, i) { const a = data && xs(lap); return a ? a[i] ?? null : null; },
    // 出しているチャンネルの段 [{name, label（単位つき）, dec 小数の桁, state}]
    channels() { return panels.filter((p) => p.kind === 'chan').map((p) => ({ name: p.name, label: nameOf(p), dec: p.dec, state: p.state })); },
    // カーソルだけを留める（動画には知らせない。区間の表から2周の動画を別の瞬間に並べるとき）
    pinOnly(x) { if (!data) return; pinned = cursorX = x; draw(); },
    clear() { data = null; meas = null; panels = []; if (root) root.textContent = ''; },
  };
})();
