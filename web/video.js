// 動画（2周を上下に並べる）。動画の秒は、書き出しの sync（[動画の秒, 周の頭からの秒]）から補って出す。手で合わせる所は無い。
// 止まっているとき：グラフ・コース図のカーソルに合わせて、2本ともその所（距離か時間）へ動かす。
// 再生するとき：上の動画が先に立ち、その秒からカーソルを動かす。下の動画は同じ所（距離なら同じ地点）を追う。
// 下の帯（SP-10-54）：上の動画の周の中の位置をシークバーで動かせる。⏮で周の頭へ、周の終わりで ▶ を押すと頭から、
// 「繰り返す」なら周（区間を再生しているときは区間）の終わりで頭へ戻って続ける。
// 見出しの ⛶ で1本だけを画面いっぱいに、⤓ で保存（SP-10-62。どちらも呼ぶ側の opts.onSolo・onSave がする）。
// 1本の枠には <video> を2つ持つ。見えない方（spare）に隣の動画ファイル（10分ごとの章の次、無ければ周の頭のファイル）を
// 開いてその所で待たせておき、切れ目に来たら見える方と入れ替える。src を差し替えると読み込み直す間に絵が消えていた（SP-10-67）。
// 理論ベストのつないだ周（SP-10-68）は、区間の境目で別の周の所へ飛ぶ。同じ動画ファイルの別の秒へ飛ぶことも多いので、
// 待たせる方には「次の切れ目の先」を、ファイルが同じでも秒が離れていれば開いておく（見える方を動かすと、動かし終えるまで絵が止まる）。
'use strict';

const VideoPane = (() => {
  const DRIFT_S = 0.3, FPS = 15, TAIL_S = 0.3;      // TAIL_S：入れ替えるとき、前の方の残りがこれより短ければ鳴らし切る
  const JUMP_S = 0.15;        // 次の切れ目の先が、同じファイルでもこれより離れた秒なら、待たせる方に開いておく（つないだ周の境目）
  let opts = null, laps = [], slots = [], playing = false, raf = 0, lastTick = 0, lastX = null;
  let until = null;           // ここ（横軸の値）まで来たら止める（区間を再生するとき。SP-10-16）
  let rangeFrom = null;       // 区間を再生しているときの区間の頭（繰り返すときに戻る所）
  let dragging = false;       // シークバーをつかんでいる間は、再生でつまみを動かさない
  let box = null, soloIdx = null, soundBefore = null;   // 1本だけを大きく出しているときの何本目と、その前の音の入り切り

  // 増える一方の xa で x のときの ya（範囲の外は null）
  function interp(xa, ya, x) {
    const n = xa.length;
    if (!n || x === null || x < xa[0] || x > xa[n - 1]) return null;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xa[m] <= x) lo = m; else hi = m; }
    const d = xa[hi] - xa[lo];
    return d > 0 ? ya[lo] + (ya[hi] - ya[lo]) * (x - xa[lo]) / d : ya[lo];
  }
  // null の点を抜いた [xa, ya]（xa は増える一方にそろえる）
  function pairs(xa, ya) {
    const a = [], b = [];
    for (let i = 0; i < xa.length; i++) {
      if (xa[i] === null || ya[i] === null) continue;
      if (a.length && xa[i] <= a[a.length - 1]) continue;
      a.push(xa[i]); b.push(ya[i]);
    }
    return [a, b];
  }

  // 横軸の値 x → その周の頭からの秒。距離なら、その周の走った線で同じ地点を通った時刻。
  // 時間の横軸で区間の頭にそろえているときは、区間の頭からの経過時間が同じ時刻（sync.js。SP-10-16）
  function lapTimeAt(lap, x) {
    if (x === null || x === undefined) return null;
    if (typeof Sync !== 'undefined') return Sync.lapTime(lap, x, 'axis');
    if (opts.x() !== 'dist') return x >= 0 && x <= lap.time_s ? x : null;
    return lap._s2t ? interp(lap._s2t[0], lap._s2t[1], x) : null;
  }
  function xAt(lap, t) {
    if (typeof Sync !== 'undefined') return Sync.xOf(lap, t);
    if (opts.x() !== 'dist') return t;
    return lap._t2s ? interp(lap._t2s[0], lap._t2s[1], t) : null;
  }
  function segAt(lap, t) {
    if (t === null) return null;
    return (lap.video || []).find((v) => t >= v.from - 1e-3 && t <= v.to + 1e-3) || null;
  }
  function videoSec(seg, t) { return interp(seg._t, seg._v, t); }
  // 見出しの位置：「周の頭から 12.34秒」。つないだ周なら、その所をどの周から取ったかも
  function posText(lap, t) {
    const seg = segAt(lap, t), src = seg && seg.src;
    return `周の頭から ${t.toFixed(2)}秒${src && src.label ? `（${src.label}）` : ''}`;
  }
  function lapSec(seg, v) { return interp(seg._v, seg._t, v); }

  // ---------------------------------------------------------------- 1本ぶん
  function makeSlot(name, sound, idx) {
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', `${name}の動画の周`);
    const snd = document.createElement('label');
    snd.className = 'vsound';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = sound;
    snd.append(cb, ' 音');
    const sw = document.createElement('i');
    sw.className = 'vsw';
    const pos = document.createElement('span');
    pos.className = 'vpos';
    const big = document.createElement('button');
    big.type = 'button'; big.className = 'pbtn vbig';
    const save = document.createElement('button');
    save.type = 'button'; save.className = 'pbtn vsave'; save.textContent = '⤓';
    save.title = 'この動画を保存する（この周だけか、動画ファイルまるごと）。いつもの再生ソフトで大きく見られます';
    save.setAttribute('aria-label', `${name}の動画を保存`);
    for (const b of [big, save]) b.onmousedown = (e) => e.preventDefault();   // 押してもボタンに居残らない（Space が再生に効くように）
    big.onclick = () => opts.onSolo && opts.onSolo(soloIdx === idx ? null : idx);
    save.onclick = () => opts.onSave && opts.onSave(idx);
    const head = document.createElement('div');
    head.className = 'vhead';
    head.append(sw, sel, pos, snd, save, big);
    const video = document.createElement('video');
    video.preload = 'auto'; video.playsInline = true; video.muted = !sound;
    const spare = document.createElement('video');
    spare.preload = 'auto'; spare.playsInline = true; spare.muted = true;
    spare.style.visibility = 'hidden';
    const miss = document.createElement('div');
    miss.className = 'vmiss'; miss.hidden = true;
    const frame = document.createElement('div');
    frame.className = 'vframe';
    frame.append(video, spare, miss);
    const wrap = document.createElement('div');
    wrap.className = 'vslot';
    wrap.append(head, frame);
    frame.ondblclick = () => { if (lapOf(slot)) big.click(); };
    const slot = { name, sel, cb, sw, pos, video, miss, wrap, big, save, key: null, url: null, seg: null, busy: false, want: null,
                   spare, spareUrl: null, spareBusy: false, spareWant: null, draining: null };
    cb.onchange = () => { slot.video.muted = !cb.checked; };
    sel.onchange = () => { slot.key = sel.value || null; slot.url = null; refresh(); seekAll(lastX); };
    // 2つの <video> は入れ替わるので、そのとき見えている方か待たせている方かで分ける
    for (const el of [video, spare]) {
      const done = () => { if (el === slot.video) { slot.busy = false; applyWant(slot); } else spareDone(slot); };
      el.addEventListener('loadedmetadata', done);
      el.addEventListener('seeked', done);
      el.addEventListener('error', () => {
        if (el === slot.video) { slot.busy = false; showMiss(slot, '動画を読めません'); }
        else { slot.spareUrl = null; slot.spareBusy = false; slot.spareWant = null; }
      });
    }
    return slot;
  }

  function lapOf(slot) { return laps.find((l) => l.key === slot.key) || null; }

  // ⛶ の見た目（大きく出している本は ⤡）
  function markSolo() {
    slots.forEach((s, k) => {
      const me = soloIdx === k;
      s.wrap.classList.toggle('solo-me', me);
      s.big.textContent = me ? '⤡' : '⛶';
      s.big.title = me ? '元の並びに戻す（Esc・ダブルクリックでも）' : 'この動画だけを画面いっぱいに出す（もう一度押すか Esc で戻す。動画のダブルクリックでも）';
      s.big.setAttribute('aria-label', me ? '元の並びに戻す' : `${s.name}の動画だけを画面いっぱいに出す`);
    });
    if (box) box.classList.toggle('solo', soloIdx !== null);
  }
  // 1本だけを出す（i：0・1、null で戻す）。音は、どちらかで出していたなら出す本で出し、隠す本は消す。戻すときに元へ
  function solo(i) {
    if (i === soloIdx) return;
    if (soloIdx !== null && soundBefore) slots.forEach((s, k) => { s.cb.checked = soundBefore[k]; s.video.muted = !soundBefore[k]; });
    soundBefore = null;
    soloIdx = i;
    if (i !== null) {
      soundBefore = slots.map((s) => s.cb.checked);
      const any = soundBefore.some(Boolean);
      slots.forEach((s, k) => { s.cb.checked = k === i && any; s.video.muted = !s.cb.checked; });
    }
    markSolo();
  }

  // text：文字か、ボタンを含む要素（動画の無い周の知らせ）
  function showMiss(slot, text) {
    slot.miss.hidden = !text;
    slot.miss.textContent = '';
    if (text) slot.miss.append(text);
    slot.video.style.visibility = text ? 'hidden' : 'visible';
  }

  // 動画の秒へ動かす。読み込み中・動かしている途中なら、最後の頼みだけを覚えておき、終わったら動かす。
  // 別のファイルへ移るときは、待たせている方がそのファイルを読み終えていれば入れ替える（読み込み直さない）
  function setTime(slot, seg, sec) {
    const spareOk = slot.spareUrl === seg.url && !slot.spareBusy && !slot.draining && slot.spare.readyState >= 2;
    let swapped = false;
    if (spareOk && slot.url !== seg.url) { swap(slot); swapped = true; }
    // 同じファイルの離れた秒へ飛ぶ（つないだ周の境目）：待たせている方がそこで待っていれば入れ替える
    else if (spareOk && !slot.busy && Math.abs(slot.video.currentTime - sec) > JUMP_S && Math.abs(slot.spare.currentTime - sec) < JUMP_S) { swap(slot); swapped = true; }
    if (slot.url !== seg.url) {
      slot.url = seg.url; slot.seg = seg; slot.busy = true; slot.want = sec;
      slot.video.src = seg.url;
      prefetch(slot);
      return;
    }
    slot.seg = seg;
    prefetch(slot);
    if (slot.busy) { slot.want = sec; return; }
    // 入れ替えた直後は、待たせていた所とのわずかな差では動かし直さない（動かすと、その間だけ絵が止まる）
    if (Math.abs(slot.video.currentTime - sec) < (swapped ? 0.06 : 0.02)) return;
    slot.busy = true; slot.want = null;
    slot.video.currentTime = sec;
  }
  // 待たせている方を見える方にする。流れていたら流れたまま、音・速さ・見え方も引き継ぐ。
  // ファイルの終わりで移るときは、前の方を隠したまま終わりまで鳴らしてから止める。カメラの章の頭は 25 ms ほど音が無く、
  // すぐ止めると、切る所（終わりの 50 ms 手前）からの音の途切れになっていた（SP-10-67。富士 12/19 の 06.mp4 の頭）
  function swap(slot) {
    const old = slot.video, nu = slot.spare, was = !old.paused, url = slot.spareUrl;
    nu.muted = old.muted; nu.playbackRate = old.playbackRate;
    nu.style.visibility = old.style.visibility || 'visible';
    old.style.visibility = 'hidden';
    if (was && old.duration - old.currentTime < TAIL_S) {
      slot.draining = old;
      const end = () => drained(slot, old);
      old.addEventListener('ended', end, { once: true });
      setTimeout(end, (TAIL_S + 0.2) * 1000);
    } else quiet(old);
    slot.video = nu; slot.spare = old;
    slot.spareUrl = slot.busy ? null : slot.url;      // 動かしている途中だった方は、どこで止まるか分からないので使わない
    slot.spareBusy = false; slot.spareWant = null;
    slot.url = url; slot.busy = false; slot.want = null;
    if (was) nu.play().catch(() => {});
  }
  function quiet(el) { el.pause(); el.muted = true; el.playbackRate = 1; }
  // 終わりまで鳴らしていた前の方を止め、待たせる方に戻す
  function drained(slot, el) {
    if (slot.draining !== el) return;
    slot.draining = null;
    quiet(el);
    prefetch(slot);
  }
  // seg から nb へ移るとき、見える方を動かすだけでは済まない（別のファイルか、同じファイルの離れた秒）か
  function jumpsTo(seg, nb) {
    if (nb.url !== seg.url) return true;
    const a = videoSec(seg, seg.to), b = videoSec(nb, nb.from);
    return a === null || b === null || Math.abs(a - b) > JUMP_S;
  }
  // 待たせる方に、いま見ている動画の次の切れ目の先（周の中の次のファイル・つないだ周の次の区間、無ければ周の頭）を開いてその所へ動かしておく
  function prefetch(slot) {
    const lap = lapOf(slot), seg = slot.seg;
    if (!lap || !seg || slot.draining) return;       // 前の方を鳴らし終えたら呼び直す
    const list = lap.video || [];
    const next = list.find((v) => v.from > seg.from + 1e-6);
    const nb = next ? (jumpsTo(seg, next) ? next : null) : (list[0] && list[0].from < seg.from && jumpsTo(seg, list[0]) ? list[0] : null);
    if (!nb) return;
    const sec = videoSec(nb, nb.from);
    if (sec === null) return;
    if (slot.spareUrl !== nb.url) {
      slot.spareUrl = nb.url; slot.spareBusy = true; slot.spareWant = sec;
      slot.spare.src = nb.url;
      return;
    }
    if (slot.spareBusy) { slot.spareWant = sec; return; }
    if (Math.abs(slot.spare.currentTime - sec) < 0.02) return;
    slot.spareBusy = true; slot.spareWant = null;
    slot.spare.currentTime = sec;
  }
  function spareDone(slot) {
    slot.spareBusy = false;
    const s = slot.spareWant; slot.spareWant = null;
    if (s === null || Math.abs(slot.spare.currentTime - s) < 0.02) return;
    slot.spareBusy = true;
    slot.spare.currentTime = s;
  }
  function applyWant(slot) {
    if (slot.want === null || slot.busy) return;
    const s = slot.want; slot.want = null;
    if (Math.abs(slot.video.currentTime - s) < 0.02) return;
    slot.busy = true;
    slot.video.currentTime = s;
  }

  // 横軸の値 x の所へ1本を動かす。動画が無ければ「無い」と出す
  function seekSlot(slot, x) {
    const lap = lapOf(slot);
    if (!lap) return null;
    // カーソルがまだ無ければ、その周の動画の頭を出しておく
    const t = x === null ? ((lap.video || [])[0] || { from: null }).from : lapTimeAt(lap, x);
    slot.pos.textContent = t === null ? '' : posText(lap, t);
    if (slot === slots[0]) bar(t);
    if (t === null) { showMiss(slot, opts.x() === 'dist' ? 'この地点はこの周の測位から外れています' : 'この周の外です'); return null; }
    const seg = segAt(lap, t);
    if (!seg) { showMiss(slot, 'この所の動画はありません'); return null; }
    const sec = videoSec(seg, t);
    if (sec === null) { showMiss(slot, 'この所の動画はありません'); return null; }
    showMiss(slot, null);
    setTime(slot, seg, sec);
    return sec;
  }

  function seekAll(x) {
    lastX = x;
    for (const s of slots) seekSlot(s, x);
  }

  // ---------------------------------------------------------------- 再生
  function tick(now) {
    raf = 0;
    if (!playing) return;
    const [a, b] = slots;
    const lapA = lapOf(a);
    // 動画の切れ目（sync の最後の点）まで来たら、次の動画へ移って続ける。動画がまだ流れていても移る
    // （sync がファイルの終わりより手前で終わっていると、流れたまま周の秒が出せなくなり、周の終わりと取り違えて止まっていた。SP-10-63）
    if (lapA && a.seg && !a.busy && (a.video.ended || a.video.currentTime >= a.seg._v[a.seg._v.length - 1] - 0.05)) {
      const next = (lapA.video || []).find((v) => v.from > a.seg.from);
      if (next) { setTime(a, next, videoSec(next, next.from)); a.video.play().catch(() => {}); raf = requestAnimationFrame(tick); return; }
    }
    if (!lapA || !a.seg || a.video.paused || a.video.ended) {
      if (!a.video.paused || a.busy) { raf = requestAnimationFrame(tick); return; }
      stop(); return;
    }
    const t = lapSec(a.seg, a.video.currentTime);
    if (t === null || t >= lapA.time_s) {
      if (t !== null && opts.loop() && until === null && jump(startX(lapA))) { raf = requestAnimationFrame(tick); return; }
      const xe = xAt(lapA, lapA.time_s);         // 周の終わりで止める。カーソルも終わりへ
      if (t !== null && xe !== null) { lastX = xe; opts.onTime(xe); bar(lapA.time_s); }
      stop(); return;
    }
    const x = xAt(lapA, t);
    if (until !== null && x !== null && x >= until) {
      if (opts.loop() && rangeFrom !== null && jump(rangeFrom)) { raf = requestAnimationFrame(tick); return; }
      lastX = until; opts.onTime(until); stop(); return;
    }
    a.pos.textContent = posText(lapA, t);
    if (!dragging) bar(t);
    if (x !== null && now - lastTick >= 1000 / FPS) {
      lastTick = now; lastX = x;
      opts.onTime(x);
    }
    follow(b, x, a.video.playbackRate);
    raf = requestAnimationFrame(tick);
  }

  // 下の動画を、上の動画の所 x に合わせ続ける。小さなずれは速さで詰め、大きなずれは動かす
  function follow(slot, x, rate) {
    const lap = lapOf(slot);
    if (!lap) return;
    const t = lapTimeAt(lap, x);
    const seg = segAt(lap, t);
    const sec = seg ? videoSec(seg, t) : null;
    if (sec === null) {
      if (!slot.video.paused) slot.video.pause();
      showMiss(slot, 'この所の動画はありません');
      return;
    }
    showMiss(slot, null);
    slot.pos.textContent = posText(lap, t);
    if (slot.url !== seg.url || slot.busy) { setTime(slot, seg, sec); return; }
    const diff = sec - slot.video.currentTime;
    if (Math.abs(diff) > DRIFT_S) { setTime(slot, seg, sec); slot.video.playbackRate = rate; }
    else slot.video.playbackRate = rate * (1 + Math.max(-0.5, Math.min(0.5, diff * 2)));
    if (slot.video.paused) slot.video.play().catch(() => {});
  }

  function play() {
    const [a] = slots;
    if (!lapOf(a)) return;
    let x = lastX;
    const lapA = lapOf(a);
    // カーソルが無い・周の外・動画の無い所・周の終わり（前の再生が止まった所）なら、周の頭（動画のある最初の所）から
    const tx = x === null ? null : lapTimeAt(lapA, x);
    if (x === null || segAt(lapA, tx) === null || tx >= lapA.time_s - 0.05) {
      x = startX(lapA);
      if (x === null) return;
      opts.onTime(x);
    }
    seekAll(x);
    a.video.playbackRate = opts.rate();
    playing = true;
    a.video.play().catch(() => { stop(); });
    opts.onPlayState(true);
    if (!raf) raf = requestAnimationFrame(tick);
  }

  // その周の頭（動画のある最初の所）の横軸の値
  function startX(lap) {
    const first = (lap.video || [])[0];
    return first ? xAt(lap, Math.max(0, first.from)) : null;
  }
  // 再生したまま、上の動画を横軸の値 x の所へ飛ばす（下の動画は tick が追う）。x の所に動画が無ければ false
  function jump(x) {
    const a = slots[0], lap = lapOf(a);
    if (!lap || x === null) return false;
    const t = lapTimeAt(lap, x), seg = segAt(lap, t);
    if (!seg) return false;
    lastX = x;
    setTime(a, seg, videoSec(seg, t));
    a.video.play().catch(() => {});
    opts.onTime(x); bar(t);
    return true;
  }
  // 上の動画の周の中の秒 t へ動かす（シークバー・⏮）。再生中なら再生したまま
  function seekLap(t) {
    const lap = lapOf(slots[0]);
    if (!lap) return;
    t = Math.max(0, Math.min(lap.time_s, t));
    const x = xAt(lap, t);
    if (x === null) return;
    if (playing) { if (!jump(x)) { lastX = x; opts.onTime(x); seekSlot(slots[0], x); } return; }
    opts.onTime(x);
    seekAll(x);
  }
  // 下の帯：シークバーのつまみと時刻（t は上の動画の周の頭からの秒。null なら周の頭）
  function bar(t) {
    const c = opts.bar;
    if (!c) return;
    const lap = lapOf(slots[0]), T = lap ? lap.time_s : 0;
    c.seek.disabled = c.head.disabled = !lap;
    c.seek.max = T ? T.toFixed(2) : '1';
    if (!dragging) c.seek.value = t === null || t === undefined ? 0 : Math.max(0, Math.min(T, t));
    const v = +c.seek.value;
    c.time.textContent = lap ? `${fmtT(v)} / ${fmtT(T)}` : '';
  }
  function fmtT(s) { const m = Math.floor(s / 60), r = s - m * 60; return `${m}:${r < 10 ? '0' : ''}${r.toFixed(2)}`; }
  function bindBar() {
    const c = opts.bar;
    if (!c) return;
    c.seek.addEventListener('pointerdown', () => { dragging = true; });
    const up = () => { dragging = false; };
    c.seek.addEventListener('pointerup', up); c.seek.addEventListener('pointercancel', up);
    c.seek.addEventListener('change', up);
    c.seek.addEventListener('input', () => { seekLap(+c.seek.value); });
    // ← → は1秒、Shift を押しながらなら5秒
    c.seek.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: -1, ArrowUp: 1 }[e.key];
      if (!d) return;
      e.preventDefault(); e.stopPropagation();
      seekLap(+c.seek.value + d * (e.shiftKey ? 5 : 1));
    });
    c.head.addEventListener('click', () => {
      const lap = lapOf(slots[0]), x = lap ? (rangeFrom !== null && playing ? rangeFrom : startX(lap)) : null;
      if (x === null) return;
      if (playing) { jump(x); return; }
      opts.onTime(x); seekAll(x);
    });
  }

  function stop() {
    playing = false;
    until = null; rangeFrom = null;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    for (const s of slots) { s.video.pause(); s.video.playbackRate = 1; if (s.draining) drained(s, s.draining); }
    opts.onPlayState(false);
    seekAll(lastX);         // 下の動画のずれを詰めて止める
  }

  // ---------------------------------------------------------------- 選ぶ周
  function refresh() {
    // 選んだのに動画の無い周があれば、空いた欄にそれを出す（なぜ1本だけなのか分かるように。SP-10-55）
    const without = laps.filter((l) => !(l.video && l.video.length)).map((l) => l.key);
    let told = false;
    for (const s of slots) {
      const lap = lapOf(s);
      s.sw.style.background = lap ? opts.color(lap.key) : 'transparent';
      s.wrap.classList.toggle('none', !lap);
      s.big.disabled = s.save.disabled = !lap;
      if (!lap) {
        s.video.removeAttribute('src'); s.video.load(); s.url = null; s.seg = null; s.pos.textContent = '';
        if (s.draining) drained(s, s.draining);
        if (s.spareUrl !== null) { s.spare.removeAttribute('src'); s.spare.load(); s.spareUrl = null; s.spareBusy = false; s.spareWant = null; }
        const note = !told && without.length && opts.missing ? opts.missing(without) : null;
        told = told || !!note;
        showMiss(s, note || '周を選んでください');
      }
    }
    if (!lapOf(slots[0])) bar(null);
    if (soloIdx !== null && !lapOf(slots[soloIdx]) && opts.onSolo) opts.onSolo(null);   // 大きく出していた本の周が外れた
  }

  function fillSelects() {
    const withVideo = laps.filter((l) => l.video && l.video.length);
    const keys = withVideo.map((l) => l.key);
    const [a, b] = slots;
    const ref = withVideo.find((l) => l.ref);
    if (!keys.includes(a.key)) a.key = (ref || withVideo[0] || {}).key || null;
    if (b.key !== null && !keys.includes(b.key)) b.key = null;
    if (b.key === null) b.key = (withVideo.find((l) => l.key !== a.key) || {}).key || null;
    for (const s of slots) {
      s.sel.textContent = '';
      const none = document.createElement('option');
      none.value = ''; none.textContent = '（出さない）';
      s.sel.append(none);
      for (const l of withVideo) {
        const o = document.createElement('option');
        o.value = l.key; o.textContent = l.label + (l.ref ? '（基準）' : '');
        s.sel.append(o);
      }
      s.sel.value = s.key || '';
    }
    return withVideo.length;
  }

  return {
    // o：{x() 'dist'|'time', color(key), rate() 再生の速さ, onTime(x) 再生中にカーソルを動かす, onPlayState(bool),
    //     loop() 繰り返すか, bar {seek シークバー, time 時刻, head ⏮}, missing(keys) 動画の無い周の知らせ（要素か null）,
    //     onSolo(i|null) ⛶ を押した（i 本目だけを大きく・null で戻す。呼ぶ側が solo() を呼ぶ）, onSave(i) ⤓ を押した}
    init(b, o) {
      opts = o; box = b;
      slots = [makeSlot('上', true, 0), makeSlot('下', false, 1)];
      for (const s of slots) box.append(s.wrap);
      markSolo();
      bindBar();
    },
    solo,
    soloIndex() { return soloIdx; },
    // i 本目の周の動画を保存するための中身 {label, time_s, parts: [{url, a, b, bytes, secs}]}（a・b は動画の秒）。周が無ければ null
    clipOf(i) {
      const lap = slots[i] ? lapOf(slots[i]) : null;
      if (!lap) return null;
      const parts = [];
      for (const seg of lap.video || []) {
        const a = videoSec(seg, seg.from), b = videoSec(seg, seg.to);
        if (a !== null && b !== null && b > a) parts.push({ url: seg.url, a, b, bytes: seg.bytes, secs: seg.secs });
      }
      return parts.length ? { label: lap.label, time_s: lap.time_s, parts } : null;
    },
    // 重ね合わせの返事を受ける。動画のある周の数を返す
    show(data) {
      laps = (data && data.laps) || [];
      for (const l of laps) {
        l._s2t = l.track ? pairs(l.track.s, l.track.t) : null;
        l._t2s = l.track ? pairs(l.track.t, l.track.s) : null;
        for (const v of l.video || []) { v._v = v.sync.map((p) => p[0]); v._t = v.sync.map((p) => p[1]); }
      }
      const n = fillSelects();
      if (playing && !lapOf(slots[0])) stop();
      refresh();
      // どこを出すかは、呼ぶ側が続けて cursor() で渡す
      return n;
    },
    // カーソルが動いた。kind：'hover'（なぞった）・'pin'（押して留めた）・'leave'（外れて留めた所へ戻った）
    cursor(x, kind) {
      if (playing) {
        if (kind !== 'pin' || x === null) return;
        lastX = x;
        const a = slots[0], lap = lapOf(a), t = lap ? lapTimeAt(lap, x) : null, seg = lap ? segAt(lap, t) : null;
        if (seg) setTime(a, seg, videoSec(seg, t));
        return;
      }
      if (x === null && kind === 'leave') return;
      seekAll(x);
    },
    // 2周を、それぞれの周の頭からの秒 t の瞬間で止めて並べる [{key, t}]（区間の表のブレーキの欄から。SP-10-38）。
    // 次にカーソルが動けば、ふだんの「同じ所」に戻る
    moments(list) {
      if (playing) stop();
      list.slice(0, slots.length).forEach((m, i) => {
        const slot = slots[i], lap = laps.find((l) => l.key === m.key);
        if (!lap) return;
        slot.key = m.key; slot.sel.value = m.key;
      });
      refresh();
      list.slice(0, slots.length).forEach((m, i) => {
        const slot = slots[i], lap = lapOf(slot), seg = lap ? segAt(lap, m.t) : null;
        slot.pos.textContent = lap ? posText(lap, m.t) : '';
        if (i === 0) bar(m.t);
        if (!seg) { showMiss(slot, 'この瞬間の動画がありません'); return; }
        showMiss(slot, null);
        setTime(slot, seg, videoSec(seg, m.t));
      });
    },
    toggle() { if (playing) stop(); else play(); },
    // 横軸の値 x から再生し、end まで来たら止める（区間を再生する）。上の動画の周に x の所の動画が無ければ false
    playRange(x, end) {
      if (playing) stop();
      const lapA = lapOf(slots[0]);
      if (!lapA || segAt(lapA, lapTimeAt(lapA, x)) === null) return false;
      lastX = x;
      play();
      until = end; rangeFrom = x;
      return playing;
    },
    stop() { if (playing) stop(); },
    setRate(r) { if (playing) slots[0].video.playbackRate = r; },
    playing() { return playing; },
    clear() { if (playing) stop(); laps = []; lastX = null; fillSelects(); refresh(); },
  };
})();
