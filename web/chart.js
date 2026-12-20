// 周の重ね合わせのグラフ（自前の canvas。外のライブラリは使わない）
// 上から「基準の周とのタイムの差」（2周以上のとき）と、選んだチャンネルを1段ずつ。横軸は距離か時間で、全段で共通。
// ホイールで横に拡大・縮小、ドラッグで横に動かす、ダブルクリックで全体に戻す。マウスの位置の値を各段の見出しに出す。
'use strict';

const Chart = (() => {
  const PAD_L = 52, PAD_R = 10, PAD_T = 22, PAD_B = 4, AXIS_H = 22;
  let root = null, data = null, opts = null, view = null, viewX = null, cursorX = null, pinned = null, panels = [], drag = null;
  let marks = [];             // 区間の線の位置 [{x, label, sel}]（SP-10-37）
  let zero = false;           // 区間の頭で差を0にする（SP-10-38）
  let sel = null;             // Shift を押しながら引いている範囲 [始め, いま]

  window.addEventListener('mouseup', () => { drag = null; });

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

  function fmtX(v) {
    if (opts.x === 'dist') return v >= 1000 ? (v / 1000).toFixed(v % 1000 === 0 ? 0 : 1) + 'km' : Math.round(v) + 'm';
    const m = Math.floor(v / 60), s = v - m * 60;
    return m ? `${m}:${String(Math.round(s)).padStart(2, '0')}` : `${Math.round(s)}s`;
  }
  // 縦の値。dec はその枠の目盛りの桁。カーソルの読みは刻みより2桁下まで（刻み1なら2桁、0.2なら3桁、100以上なら整数。描いたときに覚える）
  function fmtY(v, dec) {
    if (dec === undefined) { const a = Math.abs(v); return a >= 1000 ? v.toFixed(0) : a >= 10 ? v.toFixed(0) : a >= 1 ? v.toFixed(1) : v.toFixed(2); }
    return v.toFixed(dec);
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
      p.canvas = cv; p.head = head; p.h = each;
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
    const py = (y) => PAD_T + (hi - y) / (hi - lo) * (h - PAD_T - PAD_B);
    // 目盛りと格子（控えめに）
    g.font = '11px "Yu Gothic UI", "Segoe UI", sans-serif';
    g.fillStyle = css('--muted'); g.strokeStyle = css('--grid'); g.lineWidth = 1;
    g.textAlign = 'right'; g.textBaseline = 'middle';
    const ystep = tickStep(lo, hi, 3), ydec = stepDecimals(ystep);
    p.readDec = Math.min(4, Math.max(0, 2 - Math.floor(Math.log10(ystep) + 1e-9)));
    for (const v of niceTicks(lo, hi, 3)) {
      const y = Math.round(py(v)) + 0.5;
      g.beginPath(); g.moveTo(PAD_L, y); g.lineTo(w - PAD_R, y); g.stroke();
      g.fillText(fmtY(v, ydec), PAD_L - 6, y);
    }
    for (const v of niceTicks(view[0], view[1], 8)) {
      const x = Math.round(px(v, w)) + 0.5;
      g.beginPath(); g.moveTo(x, PAD_T); g.lineTo(x, h - PAD_B); g.stroke();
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
      g.fillStyle = css('--accent'); g.globalAlpha = 0.15; g.fillRect(a, PAD_T, b - a, h - PAD_T - PAD_B); g.globalAlpha = 1;
    }
    // 区間の線（縦の破線。札はいちばん上の段だけ）
    g.font = '10px "Yu Gothic UI", "Segoe UI", sans-serif'; g.textAlign = 'left'; g.textBaseline = 'top';
    for (const m of marks) {
      if (m.x === null || m.x === undefined || m.x < view[0] || m.x > view[1]) continue;
      const x = Math.round(px(m.x, w)) + 0.5, c = m.sel ? css('--accent') : css('--sbest');
      g.strokeStyle = c; g.lineWidth = m.sel ? 2 : 1; g.setLineDash([4, 3]);
      g.beginPath(); g.moveTo(x, PAD_T); g.lineTo(x, h - PAD_B); g.stroke(); g.setLineDash([]);
      if (p === panels[0] && m.label) { g.fillStyle = c; g.fillText(m.label, x + 3, PAD_T + 1); }
    }
    g.restore();
    // カーソル
    if (cursorX !== null && cursorX >= view[0] && cursorX <= view[1]) {
      const x = Math.round(px(cursorX, w)) + 0.5;
      g.strokeStyle = css('--text'); g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, PAD_T - 4); g.lineTo(x, h - PAD_B); g.stroke();
    }
    drawHead(p);
  }

  function drawHead(p) {
    p.head.textContent = '';
    const name = document.createElement('span');
    name.className = 'pname';
    name.textContent = p.unit ? `${p.label}（${p.unit}）` : p.label;
    p.head.append(name);
    if (p.kind === 'delta') rangeHead(p);
    if (p.kind === 'off') {
      const n = document.createElement('span');
      n.className = 'pnote';
      n.textContent = '1 m より小さいずれは読まない（実車の測位は同じ線でも2周の間で 1 m 前後ずれる。薄い帯が ±1 m）';
      p.head.append(n);
    }
    if (cursorX === null) return;
    for (const lap of data.laps) {
      const s = series(p, lap);
      let v;
      if (p.kind === 'chan' && opts.shift && opts.lapTime && s) {    // ずらして描いているときは、その周の時刻で読む
        const t = opts.lapTime(lap, cursorX);
        v = t === null ? null : valueAt(lap.t, s.y, t);
      } else v = s ? valueAt(s.x, s.y, cursorX) : null;
      const item = document.createElement('span');
      item.className = 'pval';
      const sw = document.createElement('i');
      sw.style.background = opts.color(lap.key);
      item.append(sw, v === null ? '—' : p.kind === 'delta' ? (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(3)
        : p.kind === 'off' ? (Math.abs(v) < 0.05 ? '0.0' : `${v > 0 ? '右' : '左'} ${Math.abs(v).toFixed(1)}`) : fmtY(v, p.readDec));
      p.head.append(item);
    }
  }

  // 拡大して見ている範囲の頭から終わりまでのタイムの差（周ごと。0にしていない差で）
  function rangeDiff() {
    const [lo, hi] = fullRange();
    if (!(view[0] > lo + 1e-6 || view[1] < hi - 1e-6)) return null;
    const x = opts.x === 'dist' ? data.grid : data.ref_t;
    return data.laps.filter((l) => l.delta).map((l) => {
      const a = valueAt(x, l.delta, view[0]), b = valueAt(x, l.delta, view[1]);
      return { lap: l, d: a === null || b === null ? null : b - a };
    });
  }
  function rangeHead(p) {
    const r = rangeDiff();
    if (!r) return;
    const box = document.createElement('span');
    box.className = 'prange';
    box.title = '拡大して見ている範囲の頭から終わりまでに、基準の周より何秒遅れたか（＋は遅れた）。区間の頭で0にしていても、この数は0にしない差で出す';
    const at = (v) => (opts.x === 'dist' ? `${Math.round(v)}` : v.toFixed(1));
    box.append(`範囲 ${at(view[0])}〜${at(view[1])} ${opts.x === 'dist' ? 'm' : '秒'}：`);
    for (const { lap, d } of r) {
      if (lap.ref) continue;
      const item = document.createElement('span');
      item.className = 'pval';
      const sw = document.createElement('i');
      sw.style.background = opts.color(lap.key);
      item.append(sw, d === null ? '—' : (d >= 0 ? '+' : '−') + Math.abs(d).toFixed(3));
      box.append(item);
    }
    p.head.append(box);
  }

  function drawAxis() {
    const cv = root.axis;
    const [g, w, h] = sizeCanvas(cv);
    g.clearRect(0, 0, w, h);
    g.font = '11px "Yu Gothic UI", "Segoe UI", sans-serif';
    g.fillStyle = css('--muted'); g.textAlign = 'center'; g.textBaseline = 'top';
    for (const v of niceTicks(view[0], view[1], 8)) g.fillText(fmtX(v), px(v, w), 4);
    if (cursorX !== null && cursorX >= view[0] && cursorX <= view[1]) {
      const x = px(cursorX, w), t = fmtX(cursorX);
      const tw = g.measureText(t).width + 8;
      g.fillStyle = css('--panel'); g.fillRect(x - tw / 2, 2, tw, 16);
      g.fillStyle = css('--text'); g.fillText(t, x, 4);
    }
  }

  function draw() { if (!data) return; for (const p of panels) drawPanel(p); drawAxis(); }

  function bind(cv) {
    cv.addEventListener('mousemove', (e) => {
      const r = cv.getBoundingClientRect(), x = xval(e.clientX - r.left, r.width);
      if (drag && drag.sel) { sel = [drag.x0, x]; draw(); return; }
      if (drag) {
        if (Math.abs(e.clientX - drag.px) < 3) return;
      const dx = (e.clientX - drag.px) / (r.width - PAD_L - PAD_R) * (drag.view[1] - drag.view[0]);
        setView(drag.view[0] - dx, drag.view[1] - dx);
        return;
      }
      cursorX = x; draw();
      if (opts.onCursor) opts.onCursor(cursorX, 'hover');
    });
    cv.addEventListener('mouseleave', () => { drag = null; sel = null; cursorX = pinned; draw(); if (opts.onCursor) opts.onCursor(cursorX, 'leave'); });
    cv.addEventListener('mousedown', (e) => {
      const r = cv.getBoundingClientRect();
      drag = { px: e.clientX, view: view.slice(), sel: e.shiftKey, x0: xval(e.clientX - r.left, r.width) };
      e.preventDefault();
    });
    cv.addEventListener('mouseup', (e) => {     // 動かさずに離したら、その所にカーソルを留める。Shift で引いたらその範囲に寄る
      if (drag && drag.sel && sel && Math.abs(e.clientX - drag.px) >= 3) {
        const a = Math.min(sel[0], sel[1]), b = Math.max(sel[0], sel[1]);
        drag = null; sel = null; setView(a, b);
        return;
      }
      sel = null;
      if (drag && Math.abs(e.clientX - drag.px) < 3) {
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
    //   shift(lap, t) 時間の横軸でずらして描く時刻（無ければ周の頭からの秒のまま）, lapTime(lap, x) カーソルのときのその周の時刻}
    show(el, d, o, keepView) {
      root = el; data = d; opts = o;
      buildPanels(); layout();
      const full = fullRange();
      view = keepView && view && viewX === o.x && view[1] <= full[1] * 1.001 ? view : full;
      if (viewX !== o.x) cursorX = pinned = null;
      viewX = o.x;
      draw();
    },
    redraw() { if (data && root) { layout(); draw(); } },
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
    // カーソルだけを留める（動画には知らせない。区間の表から2周の動画を別の瞬間に並べるとき）
    pinOnly(x) { if (!data) return; pinned = cursorX = x; draw(); },
    clear() { data = null; panels = []; if (root) root.textContent = ''; },
  };
})();
