// 画面の入口。裏（Python）とは /api/ のHTTPだけでやりとりする（pywebview の独自の呼び出しは使わない）
'use strict';

const state = { sessions: [], mode: 'app', picked: new Set(), xaxis: 'dist', x: 'dist', channels: null, ref: '', colors: new Map(), req: 0,
                overlay: null, refSession: null, draft: null, outedit: null, formulas: [], help: null, editing: null, rev: null, notice: 0,
                shiftSid: null, shiftWant: null, sumScope: 'all', oppPartner: 'best', oppMap: true };
const MAX_PICK = 8;            // 線の色の数（見分けのつく色は8つまで）
const SEC_LAPS = 4;            // 区間の表に並べる周の数
const SLOW_PCT = 5;            // 平均の周で外す遅さ（裏の sections.SLOW_RATIO と同じ）
const DEFAULT_CHANNELS = ['Speed', 'Throttle', 'RPM', 'LongAccel', 'LatAccel'];
const VAL_SLOW_PCT = 7;        // 周の表の「値」で色を付けるのは、タイムが中央値からこれより遅くない周だけ（アウトラップ・ピットの周を外す）
const VAL_FLAT_PCT = 2;        // 列の良い端と悪い端の差が、そのチャンネルの動く幅（周の中の最大の最大〜最小の最小）のこれより小さければ色を付けない
const STAT_NAMES = ['最大', '最小', '平均'];
// 周の表の見せ方（SP-10-39）：lapView は 'time'（セクター）か 'val'（グラフのチャンネルの周ごとの値）、lapStat は 0 最大・1 最小・2 平均、
// statDir はチャンネルごとの良い向き（1 大きいほど良い・-1 小さいほど良い。無ければ名前で決める）
state.lapView = 'time'; state.lapStat = 0; state.statDir = {}; state.lapStats = new Map(); state.lapStatsWait = new Set();
try {
  if (localStorage.getItem('lapview') === 'val') state.lapView = 'val';
  const st = Number(localStorage.getItem('lapstat')); if ([0, 1, 2].includes(st)) state.lapStat = st;
  const d = JSON.parse(localStorage.getItem('statdir') || 'null'); if (d && typeof d === 'object') state.statDir = d;
} catch (e) { /* 覚えていなくてよい */ }
try { const c = JSON.parse(localStorage.getItem('channels') || 'null'); if (Array.isArray(c)) state.channels = c; } catch (e) { /* 覚えていなくてよい */ }
// コース図の塗り（SP-10-12）。ranges は塗り方・チャンネルごとに手で決めた段の範囲 [低, 高]（null は自動）
state.paint = { mode: 'lap', ch: 'Speed', dotted: false, acc: false, marks: false, markCh: 'Speed', ranges: {}, curinfo: true };
try { const p = JSON.parse(localStorage.getItem('mappaint') || 'null'); if (p && typeof p === 'object') Object.assign(state.paint, p); } catch (e) { /* 覚えていなくてよい */ }
const $ = (id) => document.getElementById(id);
// 摩擦円に描く G の出どころ（SP-10-14）：'imu'（ふだん）か 'gnss'（測位から計算）
state.gsrc = 'imu';
try { if (localStorage.getItem('gsrc') === 'gnss') state.gsrc = 'gnss'; } catch (e) { /* 覚えていなくてよい */ }
// 再生とそろえ方（SP-10-16）：align は時間の横軸・「同じ時間」の置き方でそろえる所（'lap' 周の頭・'section' 区間の頭）、
// place は地図の点の置き方（'axis' 横軸に合わせる・'space' 同じ場所・'time' 同じ時間）
state.align = 'lap'; state.place = 'axis';
try {
  if (localStorage.getItem('align') === 'section') state.align = 'section';
  const pl = localStorage.getItem('place'); if (pl === 'space' || pl === 'time') state.place = pl;
} catch (e) { /* 覚えていなくてよい */ }
// 区間の頭の位置（基準の周の距離 m）
function splitHeads() {
  const L = mapLines();
  return (L && L.splits || []).map((ln) => { const r = CourseMap.refAt(ln.lat, ln.lon); return r ? r.s : null; });
}
// カーソルを、コース図と摩擦円の両方へ
function setCursors(x) { CourseMap.setCursor(x); GCircle.setCursor(x); }

async function api(path, body) {
  const opt = { headers: { 'X-EcoAnalysis': '1' } };
  if (body !== undefined) {
    opt.method = 'POST';
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  const r = await fetch('/api/' + path, opt);
  return r.json();
}

function status(text, kind) {
  const e = $('status');
  e.textContent = text;
  e.className = 'status' + (kind ? ' ' + kind : '');
}

function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e[k] = v;
    else if (v !== null && v !== undefined) e.setAttribute(k, v);
  }
  for (const k of kids) if (k !== null && k !== undefined) e.append(k);
  return e;
}

function message(text, problems) {
  const box = $('message');
  box.textContent = '';
  box.hidden = !text;
  if (!text) return;
  box.append(el('p', {}, text));
  if (problems && problems.length) box.append(el('ul', {}, ...problems.map((x) => el('li', {}, x))));
  box.append(el('button', { type: 'button', onclick: () => message(null) }, '閉じる'));
}

// ---------------------------------------------------------------- 書き方
function lapTime(s) {
  if (s === null || s === undefined) return '—';
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return m ? m + ':' + r.toFixed(3).padStart(6, '0') : r.toFixed(3);
}
function gap(s) {
  if (s === null || s === undefined || !isFinite(s)) return '';
  if (Math.abs(s) < 0.0005) return '0.000';
  return (s > 0 ? '+' : '−') + Math.abs(s).toFixed(3);
}
function jstDate(iso) {
  const d = new Date(new Date(iso).getTime() + 9 * 3600e3);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

// ---------------------------------------------------------------- 周
function lapsOf(s) {
  return state.mode === 'app' && s.laps.app ? s.laps.app : s.laps.logger;
}

// コースごとのベスト（周とセクター）。同じコースの走行どうしで比べる。測位の抜けた周は除く
function bests() {
  const out = {};
  for (const s of state.sessions) {
    const key = s.course || s.id;
    const b = out[key] || (out[key] = { lap: Infinity, sectors: [] });
    for (const x of lapsOf(s)) {
      if (x.gap) continue;
      b.lap = Math.min(b.lap, x.time_s);
      (x.sectors || []).forEach((v, i) => { if (v !== null) b.sectors[i] = Math.min(b.sectors[i] ?? Infinity, v); });
    }
  }
  return out;
}

function render() {
  renderTable();
  renderPicked();
}

// 周の一覧（SP-10-52）：開いている走行の周を、コースごとに1つの表にまとめる（MoTeC i2 の周の一覧のように、別の日の走行も同じ表へ）。
// 並べ方は走った順（上が古い・下が新しい）か速い順。「スティント」を入れると、スティント（web/summary.js の stints）ごとに
// 見出しの行を入れ、その中で並べる（見出しを押すと畳む）。周の番号は走行のまま（ロガーの通し番号。グラフの凡例と同じ）
state.lapSort = 'time'; state.lapStint = true; state.stintFold = new Set();
try {
  if (localStorage.getItem('lapsort') === 'fast') state.lapSort = 'fast';
  if (localStorage.getItem('lapstint') === '0') state.lapStint = false;
} catch (e) { /* 覚えていなくてよい */ }

const shortWhen = (iso) => jstDate(iso).slice(5).replace('-', '/');      // 「12/05 12:19」

// コースごとの走行（走った順）。コースの分からない走行は1つずつ
function courseGroups() {
  const m = new Map();
  for (const s of state.sessions) {
    const k = s.course || s.id;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(s);
  }
  for (const list of m.values()) list.sort((a, b) => Date.parse(a.t0_utc) - Date.parse(b.t0_utc));
  return [...m.entries()].map(([key, sessions]) => ({ key, sessions }));
}

// 周の表だけを描き直す（グラフ・地図は取り直さない）
function renderTable() {
  const box = $('sessions');
  box.textContent = '';
  if (!state.sessions.length) {
    box.append(el('p', { class: 'empty' }, state.last && state.last.paths.length
      ? '「続きから」で、前回開いていた走行と選んでいた周をそのまま開きます。「別の走行…」で、ほかの走行のフォルダー（名前が .ecorun で終わるもの）を選びます。'
      : '「走行を開く…」で、走行のフォルダー（名前が .ecorun で終わるもの）を選びます。別の日の走行も続けて開けます。'));
  } else {
    const best = bests();
    const groups = courseGroups();
    for (const g of groups) box.append(groupBlock(g, best[g.key], groups.length > 1));
  }
  paintSwatches();
}

// 選んでいる周の行の左端に、グラフの線の色を付け、行をその色で薄く塗る。基準の周は ★、比べる周（↑↓で送る周）は字を太く
function paintSwatches() {
  const sel = pickSel(), b = LapPick.base(sel, lapTimeOf), f = LapPick.focus(sel, lapTimeOf);
  for (const tr of $('sessions').querySelectorAll('tr[data-key]')) {
    const k = tr.dataset.key, picked = state.picked.has(k), on = picked && state.colors.has(k);
    tr.firstChild.style.boxShadow = on ? `inset 3px 0 0 ${colorFor(k)}` : '';
    tr.style.background = on ? `color-mix(in srgb, ${colorFor(k)} 18%, var(--panel))` : '';
    tr.classList.toggle('picked', picked);
    tr.classList.toggle('isbase', k === b);
    tr.classList.toggle('isfocus', k === f);
    const cb = tr.querySelector('input[type=checkbox]');
    if (cb) cb.checked = picked;
    const star = tr.querySelector('button.star');
    if (star) {
      star.textContent = k === b ? '★' : '☆';
      star.title = k === b ? (state.ref ? '基準の周' : '基準の周（決めていないので、選んだ中で一番速い周）') : 'この周を基準にする（右クリックでも）';
    }
  }
  $('lapsclear').hidden = !state.picked.size;
}

// ---------------------------------------------------------------- 周の選び方（SP-10-56。決まりは web/lappick.js）
const PICK_HELP = '行を押す：比べる周にする（基準はそのまま）\nCtrl＋押す・チェック：周を足す・外す（8周まで）\n★・右クリック：基準にする\n↑ ↓：比べる周を上・下の周へ送る';
function pickSel() { return { picked: [...state.picked], ref: state.ref, focus: state.focus || null }; }
function lapTimeOf(key) {
  const b = bestOf(key);
  if (b) return b.st.time_s;
  const i = key.lastIndexOf(':'), s = state.sessions.find((x) => x.id === key.slice(0, i));
  const lap = s && lapsOf(s).find((x) => String(x.lap) === key.slice(i + 1));
  return lap ? lap.time_s : Infinity;
}
// 選びの形 next にする。carry：{from, to} なら from の線の色を to に引き継ぐ（↑↓で送っても比べる周の色を変えない）
function applyPick(next, carry) {
  if (carry && carry.from && state.colors.has(carry.from)) state.colors.set(carry.to, state.colors.get(carry.from));
  state.picked = new Set(next.picked);
  for (const k of [...state.colors.keys()]) if (!state.picked.has(k)) state.colors.delete(k);
  state.ref = next.ref; state.focus = next.focus;
  paintSwatches();
  Promise.resolve(renderPicked()).then(paintSwatches);
}
function pickFull() { status(`重ねられるのは${MAX_PICK}周までです（Ctrl を押さずに押すと、比べる周を入れ替えます）`, 'ng'); paintSwatches(); }
function pickClick(key) { applyPick(LapPick.click(pickSel(), key, lapTimeOf)); }
function pickToggle(key) { const n = LapPick.toggle(pickSel(), key); if (n) applyPick(n); else pickFull(); }
function pickBase(key) { const n = LapPick.setBase(pickSel(), key, lapTimeOf); if (n) applyPick(n); else pickFull(); }
function pickStep(dir) {
  const order = [...$('sessions').querySelectorAll('tr[data-key]')].map((tr) => tr.dataset.key);
  const r = LapPick.step(pickSel(), order, dir, lapTimeOf);
  if (!r) return false;
  applyPick(r.sel, r);
  const tr = [...$('sessions').querySelectorAll('tr[data-key]')].find((x) => x.dataset.key === r.to);
  if (tr) tr.scrollIntoView({ block: 'nearest' });
  return true;
}
function pickClear() { applyPick({ picked: [], ref: '', focus: null }); }

function groupBlock(g, best, named) {
  const block = el('div', { class: 'session' });
  const first = g.sessions[0];
  if (named && first.course) block.append(el('div', { class: 'gname' }, first.course));
  for (const s of g.sessions) block.append(runRow(s));
  const items = g.sessions.flatMap((s) => lapsOf(s).map((x) => ({ s, x })));
  if (!items.length) return block;
  block.append(summaryBar(g));
  block.append(lapTable(g, best, items));
  const usingApp = state.mode === 'app' && g.sessions.some((s) => s.laps.app);
  const withStats = g.sessions.find((s) => s.stats);
  if (withStats) { const t = theoryLine(withStats, usingApp); if (t) block.append(t); }
  return block;
}

// 開いている走行の1行：日時・名前・周の数・閉じる。押すと測位・覚え書きなどを出す
function runRow(s) {
  const laps = lapsOf(s);
  const usingApp = state.mode === 'app' && !!s.laps.app;
  const compareLogger = usingApp && !s.line_name;
  const g = s.gnss;
  const close = el('button', { type: 'button', class: 'x', title: 'この走行を閉じる', 'aria-label': 'この走行を閉じる' }, '×');
  close.onclick = (e) => { e.preventDefault(); closeSession(s.id); };
  const det = el('details', { class: 'srun' },
    el('summary', { class: 'shead', title: s.path },
      el('span', { class: 'swhen' }, shortWhen(s.t0_utc)),
      el('span', { class: 'stitle' }, s.title),
      el('span', { class: 'scount' }, `${laps.length}周`), close),
    el('div', { class: 'sinfo' },
      `${jstDate(s.t0_utc)}　周 ${laps.length}　測位 ${g ? `${g.points.toLocaleString()}点（${g.rate_hz ?? '?'}Hz・${g.source === 'sd' ? 'SD' : 'ロガーの記録'}）` : 'なし'}　読み込み ${s.load_s}秒`));
  if (usingApp && s.line_name) det.append(el('p', { class: 'note' }, `線の版「${s.line_name}」で切っています（ロガーとは線が違うので、ロガーのタイムとは比べません）`));
  if (compareLogger) {
    const matched = new Set(laps.filter((x) => x.logger).map((x) => x.logger.lap));
    const only = s.laps.logger.filter((x) => !matched.has(x.lap)).map((x) => x.lap);
    if (only.length) det.append(el('p', { class: 'note' }, `ロガーの数えにだけある周：${only.join('、')}（コースの線では切れなかった）`));
  }
  for (const n of s.notes) det.append(el('p', { class: 'note' }, n));
  const box = el('div', { class: 'run' }, det);
  if (state.mode === 'app' && !s.laps.app) box.append(el('p', { class: 'note' }, `コースの線で切れないので、ロガーの数えを出しています（${s.laps.app_reason}）`));
  const vb = videoButton(s);
  if (vb) box.append(el('div', { class: 'svideo' }, vb, el('span', { class: 'note' }, ' 動画なしで開いています')));
  if (!laps.length) box.append(el('p', { class: 'note' }, '周がありません'));
  return box;
}

function lapTable(g, best, items) {
  const multi = g.sessions.length > 1;
  const stintOn = state.lapStint;
  const runCol = multi && !stintOn;
  const vals = state.lapView === 'val' ? lapValues(g.sessions, items) : null;
  const nsec = vals ? 0 : Math.max(0, ...items.map((it) => (it.x.sectors || []).length));
  const corner = el('th');           // 左上の角：スティントを全部たたむ・開く（Excel のアウトラインと同じ所）
  const head = el('tr', {}, corner, el('th', { class: 'star', title: PICK_HELP }, '★'), el('th', {}, '周'));
  if (runCol) head.append(el('th', { class: 'run', title: '走り出した日時' }, '走行'));
  head.append(el('th', {}, 'タイム'), el('th', { title: 'ベスト（同じコースの開いている走行の中で、測位の抜けた周を除く）との差' }, '差'));
  for (let i = 0; i < nsec; i++) head.append(el('th', {}, 'S' + (i + 1)));
  if (vals) for (const c of vals.cols) head.append(c.th);
  head.append(el('th', {}, ''));
  const ncol = head.children.length;

  const bySid = new Map(g.sessions.map((s) => [s.id, s]));
  const parts = stintOn
    ? RunSummary.stints(g.sessions.map((s) => ({ id: s.id, laps: lapsOf(s) })), best ? best.lap : null)
      .map((st) => ({ st, items: st.laps.map((x) => ({ s: bySid.get(st.id), x })) }))
    : [{ st: null, items }];
  const fast = (a, b) => (!!a.x.gap - !!b.x.gap) || (a.x.time_s - b.x.time_s);    // 測位の抜けた周は後ろへ
  const multiDay = new Set(g.sessions.map((s) => jstDate(s.t0_utc).slice(0, 10))).size > 1;
  const foldKey = (p) => `${p.st.id}:${p.st.laps[0].lap}`;
  if (stintOn && parts.length > 1) {
    const open = parts.some((p) => !state.stintFold.has(foldKey(p)));
    const all = el('button', { type: 'button', class: 'treebox', title: open ? 'スティントを全部たたむ' : 'スティントを全部開く', 'aria-label': open ? 'スティントを全部たたむ' : 'スティントを全部開く' }, open ? '−' : '+');
    all.onclick = () => { for (const p of parts) { if (open) state.stintFold.add(foldKey(p)); else state.stintFold.delete(foldKey(p)); } renderTable(); };
    corner.append(all);
  }
  const body = el('tbody');
  parts.forEach((p, k) => {
    const rows = state.lapSort === 'fast' ? p.items.slice().sort(fast) : p.items;
    if (p.st) {
      const fold = foldKey(p);
      const closed = state.stintFold.has(fold);
      body.append(stintHead(p, k + 1, ncol, closed, multiDay, () => {
        if (closed) state.stintFold.delete(fold); else state.stintFold.add(fold);
        renderTable();
      }));
      if (closed) return;
    }
    for (const it of rows) body.append(lapRow(it, best, nsec, vals, runCol));
  });
  const br = bestRow(g, best, nsec, vals, runCol);
  if (br) body.append(br);
  const wrap = el('div', { class: 'tablewrap' }, el('table', { class: 'laptable laplist' }, el('thead', {}, head), body));
  if (vals && vals.note) return el('div', {}, wrap, el('p', { class: 'note' }, vals.note));
  return wrap;
}

// スティントの見出しの行：番号・走り出した時刻・周の範囲・ベスト・上位3周の平均と幅
function stintHead(p, n, ncol, closed, multiDay, toggle) {
  const s = p.items[0].s, laps = p.st.laps;
  const t0 = Date.parse(s.t0_utc) + (Number.isFinite(laps[0].start) ? laps[0].start * 1000 : 0);
  const when = jstDate(new Date(t0).toISOString());
  const r = RunSummary.of([{ laps, rolling: null }]);
  const picked = p.items.filter((it) => state.picked.has(`${s.id}:${it.x.lap}`)).length;
  const span = laps.length > 1 ? `${laps[0].lap}〜${laps[laps.length - 1].lap}周（${laps.length}周）` : `${laps[0].lap}周（1周）`;
  // 中身は .sbox に入れる（表の幅を広げず、周の列の幅の中で折り返す）
  const box = el('div', { class: 'sbox' },
    el('span', { class: 'treebox' }, closed ? '+' : '−'), el('b', {}, `スティント${n}`), ' ',
    el('span', { class: 'swhen' }, multiDay ? when.slice(5).replace('-', '/') : when.slice(11)), '〜　', span);
  const td = el('td', { colspan: String(ncol) }, box);
  if (r.n) box.append('　ベスト ', el('b', {}, lapTime(r.best)));
  if (r.top3) {
    box.append('　上位3周 平均 ', el('b', {}, lapTime(r.top3.mean)), el('span', { class: 'diff' }, ` 幅 ${r.top3.range.toFixed(3)}`));
    if (r.verdict) box.append(el('span', { class: `verdict ${r.verdict.cls}` }, r.verdict.text));
  }
  if (closed && picked) box.append(el('span', { class: 'diff' }, `　（${picked}周を選んでいます）`));
  const tr = el('tr', { class: 'stint', title: `スティント：ピットで止まるまで続けて走った周。走行が変わるか、ベストの${RunSummary.STINT_X}倍より遅い周（止まった周）か、` +
    `前の周から${RunSummary.STINT_PAUSE_S}秒より空いた周で分けます（止まった周は次のスティントの頭）。押すと畳みます` }, td);
  tr.onclick = toggle;
  return tr;
}

function lapRow({ s, x }, best, nsec, vals, runCol) {
  const usingApp = state.mode === 'app' && !!s.laps.app;
  const compareLogger = usingApp && !s.line_name;     // 線の版を使っているときは、ロガーと線が違うので比べない
  const key = `${s.id}:${x.lap}`;
  const cb = el('input', { type: 'checkbox', 'aria-label': `${shortWhen(s.t0_utc)} の ${x.lap}周目を選ぶ` });
  cb.checked = state.picked.has(key);
  cb.onchange = () => pickToggle(key);
  const star = el('button', { type: 'button', class: 'star', 'aria-label': `${shortWhen(s.t0_utc)} の ${x.lap}周目を基準にする` }, '☆');
  star.onclick = () => pickBase(key);
  const isBest = best && !x.gap && Math.abs(x.time_s - best.lap) < 0.0005;
  const row = el('tr', { class: isBest ? 'best' : '', 'data-key': key },
    el('td', {}, cb),
    el('td', { class: 'star' }, star),
    el('td', { class: 'num' }, String(x.lap)));
  // 行を押す：比べる周にする（基準はそのまま）。Ctrl を押しながらで足す・外す。右クリックで基準に（SP-10-56）
  row.onclick = (e) => {
    if (e.target === cb || e.target === star || window.getSelection().toString()) return;   // 字を選んで写しているときは選び直さない
    if (e.ctrlKey || e.metaKey) pickToggle(key); else pickClick(key);
  };
  row.oncontextmenu = (e) => { e.preventDefault(); pickBase(key); };
  if (runCol) row.append(el('td', { class: 'run', title: s.title }, shortWhen(s.t0_utc)));
  row.append(el('td', { class: 'num time' }, lapTime(x.time_s)),
    el('td', { class: 'num diff' }, best ? gap(x.time_s - best.lap) : ''));
  for (let i = 0; i < nsec; i++) {
    const v = (x.sectors || [])[i];
    const has = v !== null && v !== undefined;
    const sb = best && has && !x.gap && Math.abs(v - (best.sectors[i] ?? Infinity)) < 0.0005;
    row.append(el('td', { class: 'num sec' + (sb ? ' sbest' : '') }, has ? v.toFixed(3) : '—'));
  }
  if (vals) for (const c of vals.cols) row.append(c.cell({ s, x }));
  const marks = [];
  if (x.gap) marks.push(el('span', { class: 'mark warn', title: '周の中に1秒より長い測位の抜けがある。ベストからは外す' }, '測位の抜け'));
  if (x.split) marks.push(el('span', { class: 'mark', title: 'ロガーが1周に数えた周を、コースの線を越えた時刻で分けたもの（1周の最短より短い通過をロガーが捨てたため）。タイムはロガーの値ではない' }, '分けた周'));
  if (compareLogger && !x.logger) marks.push(el('span', { class: 'mark', title: 'ロガーはこの周を数えていない' }, 'ロガーに無い'));
  if (compareLogger && x.logger && Math.abs(x.logger.diff_ms) > 5) {
    marks.push(el('span', { class: 'mark warn', title: `ロガーのタイム ${lapTime(x.logger.time_s)}` }, `ロガーと ${x.logger.diff_ms > 0 ? '+' : ''}${x.logger.diff_ms}ms`));
  }
  row.append(el('td', { class: 'marks' }, ...marks));
  return row;
}

// 周の一覧のいちばん下に、理論ベストの区間をつないだ周の1行（SP-10-68）。ふだんの周の行と同じく、押す・Ctrl＋押す・★で選ぶ
function bestRow(g, best, nsec, vals, runCol) {
  const key = `${g.sessions[0].id}:${BEST}`, b = bestOf(key);
  if (!b) return null;
  const st = b.st, from = bestSources(st);
  const cb = el('input', { type: 'checkbox', 'aria-label': '理論ベストの区間をつないだ周を選ぶ' });
  cb.checked = state.picked.has(key);
  cb.onchange = () => pickToggle(key);
  const star = el('button', { type: 'button', class: 'star', 'aria-label': '理論ベストの区間をつないだ周を基準にする' }, '☆');
  star.onclick = () => pickBase(key);
  const row = el('tr', { class: 'bestrow', 'data-key': key,
    title: `理論ベスト（${st.name}）：${st.name}ごとに一番速かった周の、その${st.name}を周の頭から順につないだ周。` +
      `グラフ・コース図・動画もつないで出します（動画は${st.name}の境目で周が切り替わります）\n${st.pieces.map((p) => `${st.name}${p.i + 1}：${p.lap}周 ${p.time_s.toFixed(3)}`).join('\n')}` },
    el('td', {}, cb), el('td', { class: 'star' }, star), el('td', { class: 'num' }, '理論'));
  row.onclick = (e) => {
    if (e.target === cb || e.target === star || window.getSelection().toString()) return;
    if (e.ctrlKey || e.metaKey) pickToggle(key); else pickClick(key);
  };
  row.oncontextmenu = (e) => { e.preventDefault(); pickBase(key); };
  if (runCol) row.append(el('td', { class: 'run' }, ''));
  row.append(el('td', { class: 'num time' }, lapTime(st.time_s)),
    el('td', { class: 'num diff' }, best ? gap(st.time_s - best.lap) : ''));
  for (let i = 0; i < nsec; i++) {
    const v = st.kind === 'sectors' ? (st.pieces[i] || {}).time_s : null;
    row.append(el('td', { class: 'num sec' + (v !== null && v !== undefined ? ' sbest' : '') }, v !== null && v !== undefined ? v.toFixed(3) : '—'));
  }
  if (vals) for (const c of vals.cols) row.append(el('td', { class: 'num val' }, '—'));
  row.append(el('td', { class: 'marks' }, el('span', { class: 'mark', title: `${st.name}ごとに、どの周から取ったか` }, `${from}から`)));
  return row;
}

// ---------------------------------------------------------------- 周の表の「値」（SP-10-39・仕様 3-2・6-4）
// グラフに出しているチャンネルの、周ごとの最大・最小・平均。列ごとに、良い端を緑・悪い端を赤にする
// （色を付けるのは、測位の抜けが無く、タイムが中央値から VAL_SLOW_PCT % より遅くない周だけ）
function statDir(name) {
  const d = state.statDir[name];
  return d === 1 || d === -1 ? d : (/temp/i.test(name) && !/volt/i.test(name) ? -1 : 1);     // 温度は低いほど良い（温度の電圧は除く）
}
function fmtVal(v) {
  const a = Math.abs(v);
  const t = v.toFixed(a >= 100 ? 0 : a >= 10 ? 1 : 2);
  return /^-0(\.0+)?$/.test(t) ? t.slice(1) : t;     // 「-0.00」とは出さない
}

// sessions：一覧にまとめた走行、items：[{s, x}]（一覧に並べる周）。色は一覧の周の全部で比べる
function lapValues(sessions, items) {
  const have = new Map();
  for (const s of sessions) for (const c of s.channels) if (!have.has(c.name)) have.set(c.name, c);
  for (const f of state.formulas) if (!have.has(f.name)) have.set(f.name, { name: f.name, label: f.name, unit: f.unit, calc: true, expr: f.expr });
  // グラフのチャンネルをまだ選んでいなければ、グラフと同じ既定の分
  const chans = state.channels === null ? DEFAULT_CHANNELS.filter((n) => have.has(n)).slice(0, 3) : state.channels.filter((n) => have.has(n));
  if (!chans.length) return { cols: [], note: 'グラフに出すチャンネル（グラフの枠の「チャンネル」）を選ぶと、その周ごとの値がここに並びます' };
  const sig = chans.map((n) => { const m = have.get(n); return m.calc ? `${n}=${m.expr}` : n; }).join('');
  const got = new Map();      // 走行の id → 裏の答え
  let waiting = false;
  for (const s of sessions) {
    const own = chans.filter((n) => have.get(n).calc || s.channels.some((c) => c.name === n));    // その走行に無いチャンネルは頼まない
    if (!own.length) { got.set(s.id, { laps: {}, errors: {} }); continue; }
    const key = `${s.id}|${state.mode}|${state.rev}|${sig}`;
    const v = state.lapStats.get(key);
    if (v) got.set(s.id, v); else { waiting = true; fetchLapStats(key, s.id, own); }
  }
  const k = state.lapStat;
  // 色を付ける周：抜けが無く、遅すぎない
  const times = items.filter((it) => !it.x.gap).map((it) => it.x.time_s).sort((a, b) => a - b);
  const med = times.length ? times[Math.floor((times.length - 1) / 2)] : null;
  const fair = (it) => !it.x.gap && med !== null && it.x.time_s <= med * (1 + VAL_SLOW_PCT / 100);
  const cols = chans.map((n) => {
    const m = have.get(n), dir = statDir(n);
    const raw = (it) => { const r = got.get(it.s.id); return (r && r.laps[String(it.x.lap)] && r.laps[String(it.x.lap)][n]) || null; };
    const val = (it) => { const r = raw(it); return r ? r[k] : null; };
    const rows = waiting ? [] : items.filter(fair).map(raw).filter(Boolean);
    const pool = rows.map((r) => r[k]);
    const hi = pool.length > 1 ? Math.max(...pool) : null, lo = pool.length > 1 ? Math.min(...pool) : null;
    const span = rows.length ? Math.max(...rows.map((r) => r[0])) - Math.min(...rows.map((r) => r[1])) : 0;
    const flat = hi === null || !(hi - lo >= span * VAL_FLAT_PCT / 100) || hi === lo;
    const good = dir > 0 ? hi : lo, bad = dir > 0 ? lo : hi;
    const th = el('th', { class: 'valhead', title: `${m.label || n}${m.unit ? '（' + m.unit + '）' : ''}の周ごとの${STAT_NAMES[k]}。` +
      `${dir > 0 ? '大きい' : '小さい'}ほど良いとして、良い端を緑・悪い端を赤にしています（押すと向きを変えます）。` +
      `どの周もほとんど同じ値（差がこのチャンネルの動く幅の${VAL_FLAT_PCT}%に満たない）なら色を付けません` },
      `${m.label || n}${dir > 0 ? ' ↑' : ' ↓'}`);
    th.onclick = () => {
      state.statDir[n] = -dir;
      try { localStorage.setItem('statdir', JSON.stringify(state.statDir)); } catch (e) { /* 覚えなくてよい */ }
      renderTable();
    };
    const cell = (it) => {
      if (!got.has(it.s.id)) return el('td', { class: 'num val' }, '…');
      const v = val(it);
      if (v === null) return el('td', { class: 'num val' }, '—');
      const on = !flat && fair(it);
      const cls = on && v === good ? ' faster' : on && v === bad ? ' slower' : '';
      return el('td', { class: 'num val' + cls }, fmtVal(v));
    };
    return { th, cell };
  });
  const errs = new Map(), fails = new Set();
  for (const r of got.values()) {
    for (const [n, e] of Object.entries(r.errors || {})) if (!errs.has(n)) errs.set(n, e);
    if (r.fail) fails.add(r.fail);
  }
  const note = errs.size ? [...errs].map(([n, e]) => `${n}：${e}`).join('　') : fails.size ? [...fails].join('　') : null;
  return { cols, note };
}

async function fetchLapStats(key, id, channels) {
  if (state.lapStatsWait.has(key)) return;
  state.lapStatsWait.add(key);
  try {
    const j = await api('lapstats', { id, mode: state.mode, channels });
    state.lapStats.set(key, j.ok ? { laps: j.laps, errors: j.errors } : { laps: {}, errors: {}, fail: j.error });
  } catch (e) {
    state.lapStats.set(key, { laps: {}, errors: {}, fail: '裏の処理とつながっていません' });
  } finally { state.lapStatsWait.delete(key); }
  if (state.lapStats.size > 40) state.lapStats.delete(state.lapStats.keys().next().value);
  renderTable();
}

function renderLapView() {
  for (const r of document.querySelectorAll('input[name=lapview]')) r.checked = r.value === state.lapView;
  $('lapstat').value = String(state.lapStat);
  $('lapstat').hidden = state.lapView !== 'val';
}

// ---------------------------------------------------------------- 走行のまとめ（SP-10-40・仕様 3-7）
// 周の一覧の上に1段：ベスト・理論ベスト・連続ベスト・ベストと理論ベストの差・上位3周と5周の平均と幅（計算は web/summary.js）。
// 使う周は、ふだんは一覧にまとめた走行の全部（SP-10-52）。走行を1つに絞れる（スティントごとの数は一覧の見出しの行に出す）
function scopeRuns(same) {
  const one = same.length > 1 && state.sumScope !== 'all' ? same.find((x) => x.id === state.sumScope) : null;
  return one ? [one] : same;
}
function summaryBar(g) {      // g：周の一覧の1つ（{sessions}）か、走行（報告書から。その走行のコースの一覧にする）
  const same = g.sessions || (courseGroups().find((x) => x.sessions.includes(g)) || { sessions: [g] }).sessions;
  const use = scopeRuns(same);
  const runs = use.map((x) => ({ laps: lapsOf(x), rolling: state.mode === 'app' && x.laps.app ? x.rolling : null }));
  const r = RunSummary.of(runs);
  const box = el('div', { class: 'runsum' });
  if (same.length > 1) {
    const sel = el('select', { title: 'まとめと伸びしろに使う周。タイヤやコースの状態が違う日の周と比べると届かない数になるので、そのときは走行を1つに絞ります' },
      el('option', { value: 'all' }, `開いた${same.length}走行の全部`), ...same.map((x) => el('option', { value: x.id }, `${shortWhen(x.t0_utc)} の走行`)));
    sel.value = use.length === 1 ? use[0].id : 'all';
    sel.onchange = () => { state.sumScope = sel.value; renderTable(); renderSections(); };
    box.append(sel);
  }
  if (!r.n) { box.append(el('span', { class: 'note' }, 'まとめに使える周がありません（測位の抜けた周は使いません）')); return box; }
  const item = (name, v, title, extra) => el('span', { class: 'sumitem', title }, name + ' ', el('b', {}, lapTime(v)), ...(extra || []));
  box.append(item('ベスト', r.best, `${r.n}周のうち一番速い周（測位の抜けた周は使わない）`));
  if (r.theory !== null) {
    const kind = r.theoryKind === 'splits' ? '区間' : 'セクター';
    const d = el('span', { class: 'diff' + (r.bigGap ? ' bad' : '') }, ` (ベストと ${gap(r.gapToTheory)})`);
    box.append(item(`理論ベスト（${kind}）`, r.theory,
      `${kind}ごとのベストを足したもの。括弧はベストとの差。` + (r.bigGap ? `差が${RunSummary.BIG_GAP_S.toFixed(1)}秒を超えています：詰まった周があったか、${kind}ごとに走りがばらついているかを見ます` : ''), [d]));
  }
  if (r.rolling !== null) box.append(item('連続ベスト', r.rolling, '周の境目をまたいで、続けて走った区間を1周ぶんつないだときの最速'));
  for (const t of [r.top3, r.top5]) {
    if (!t) continue;
    const extra = [el('span', { class: 'diff' }, ` 幅 ${t.range.toFixed(3)}`)];
    if (t.n === 3 && r.verdict) extra.push(el('span', { class: `verdict ${r.verdict.cls}` }, r.verdict.text));
    box.append(item(`上位${t.n}周 平均`, t.mean,
      `速い順に${t.n}周の平均と、幅（その中の最も遅い周 − 最も速い周）。ベストの${Math.round(RunSummary.SLOW_X * 100)}%より遅い周（ピットに入った・止まった周）は入れない。` +
      (t.n === 3 ? '上位3周の幅の目安（Garmin の使い方の資料）：0.5秒以下は上出来、0.5〜1.0秒はまあまあ、1.0〜2.0秒は安定が最優先、2.0秒より上はわけを探す' : ''), extra));
  }
  return box;
}

// ---------------------------------------------------------------- 区間（コーナー）の表と理論ベスト（SP-10-13・仕様 3-2）
// 理論ベスト・連続ベスト・平均の周は、裏が同じコースの開いている走行どうしで出したもの（stats）
function theoryLine(s, usingApp) {
  const st = s.stats;
  if (!st) return null;
  const parts = [];
  const sp = usingApp && st.splits && st.splits.best.length ? st.splits : null;
  if (sp && sp.theory !== null) parts.push(['理論ベスト（区間）', sp.theory, '区間ごとのベストを足したもの']);
  if (st.sectors && st.sectors.theory !== null) parts.push(['理論ベスト（セクター）', st.sectors.theory, 'セクターごとのベストを足したもの']);
  if (sp && sp.rolling !== null) parts.push(['連続ベスト', sp.rolling, '周の境目をまたいで、続けて走った区間を1周ぶんつないだときの最速']);
  if (sp && sp.average !== null) parts.push(['平均の周', sp.average, `区間ごとの平均を足したもの。区間タイムがその区間の中央値より${SLOW_PCT}%以上遅い周（詰まった・ピット）は、その区間だけ外す`]);
  if (!parts.length) return null;
  const p = el('p', { class: 'theory', title: '同じコースの開いている走行の周から（測位の抜けた周を除く）。括弧はベストの周との差' });
  parts.forEach(([name, v, why], i) => {
    if (i) p.append('　');
    p.append(el('span', { title: why }, name + ' ', el('b', {}, lapTime(v)),
                st.best_lap !== null ? el('span', { class: 'diff' }, ` (${gap(v - st.best_lap)})`) : ''));
  });
  return p;
}

// 区間の表に出す周：選んだ周のうち、基準の周と同じコースで区間の数が出ている周（基準の周を先に、SEC_LAPS 周まで）
function sectionLaps() {
  const picks = pickedLaps();
  const o = state.overlay;
  const refKey = o && o.laps[o.ref] ? o.laps[o.ref].key : null;
  const ref = picks.find((p) => p.key === refKey) || picks.slice().sort((a, b) => a.time_s - b.time_s)[0];
  if (!ref) return { ref: null, laps: [] };
  const course = ref.s.course || ref.s.id;
  const rows = picks.filter((p) => (p.s.course || p.s.id) === course).map((p) => ({ ...p, x: p.best ? bestLap(p.key) : lapsOf(p.s).find((x) => x.lap === p.lap) }));
  rows.sort((a, b) => (a.key === ref.key ? -1 : b.key === ref.key ? 1 : 0));
  return { ref, laps: rows.filter((r) => r.x && r.x.sec && r.x.sec.length).slice(0, SEC_LAPS) };
}

// つないだ周の区間の数（重ね合わせの返事の stitch から。区間でつないだときだけ）。区間の表の行に使う
function bestLap(key) {
  const l = state.overlay && state.overlay.laps.find((x) => x.key === key);
  const st = l && l.stitch;
  return st && st.sec ? { lap: BEST, time_s: l.time_s, splits: st.splits, sec: st.sec } : null;
}

function renderSections() {
  const box = $('secbox');
  box.textContent = '';
  CourseMap.setHighlights([]);            // 伸びしろの区間は、下で出せたときだけ描き直す
  if (state.secdraft) { box.hidden = false; renderSecEdit(box); return; }
  const { ref, laps } = sectionLaps();
  const s = ref && ref.s;
  box.hidden = !s || state.mode !== 'app' || !s.laps.app;
  if (box.hidden) return;
  const splits = s.splits || [];
  const auto = el('button', { type: 'button', title: `基準の周（${ref.lap}周）のブレーキの踏み始めに区間の線を置き、同じコースの全部の周をその線で切ります。` +
    '前後Gもブレーキも無い記録では、直線の最高速の所に置きます。線はコースごとに、使っている線の版（版を使っていなければ、その場で置いた分）に残ります' },
  splits.length ? '区間を置き直す' : '区間を自動で置く');
  auto.onclick = () => sectionRequest('auto', { id: ref.id, lap: ref.lap }, auto);
  if (ref.best) { auto.disabled = true; auto.title = '理論ベストのつないだ周には区間の線を置けません。ふだんの周を基準にしてください'; }
  const edit = el('button', { type: 'button', title: '区間の線を手で足す・消す・動かし、区間に名前を付けます（地図の線はつかんで動かせます）' }, '区間を直す');
  edit.onclick = startSecEdit;
  edit.disabled = !s.course || !state.refSession;
  const head = el('div', { class: 'sechead' }, el('h3', {}, '区間'), auto, edit);
  if (splits.length) {
    const clear = el('button', { type: 'button', title: 'このコースの区間の線を消します' }, '区間を消す');
    clear.onclick = () => { if (confirm('このコースの区間の線を消しますか？')) sectionRequest('set', { course: s.course, splits: [] }, clear); };
    head.append(clear);
  }
  box.append(head);
  if (!s.course) { auto.disabled = true; box.append(el('p', { class: 'note' }, 'コースの名前が分からない走行なので、区間の線を残せません')); return; }
  if (!splits.length) { box.append(el('p', { class: 'note' }, `区間の線がまだありません。「区間を自動で置く」で、基準の周（${ref.lap}周）のブレーキの踏み始めに置きます`)); return; }
  box.append(oppBlock(s, splits.length + 1));
  if (!laps.length) { box.append(el('p', { class: 'note' }, '選んだ周に区間の数がありません（測位が足りない周）')); return; }
  const st = s.stats && s.stats.splits;
  const n = laps[0].x.sec.length;
  const th = (text, title) => el('th', title ? { title } : {}, text);
  const thead = el('tr', {}, th('区間'), th('周'), th('タイム', '区間の線から次の区間の線まで（秒）'),
    th('差', 'その区間のベスト（同じコースの開いている走行の中で）との差'),
    th('入口', '区間の頭の線を越えたときの速さ（km/h）'),
    th('ブレーキ', '区間の頭の線からブレーキの踏み始めまで（m、＋は奥で踏んだ）。区間の線は、置いたときの基準の周の踏み始めにある'),
    th('ボトム', '区間の中の最小の速さ（km/h）'), th('位置', 'ボトムの所が区間の頭から何 m か（手前なら脱出重視、奥なら進入重視）'),
    th('半径', 'ボトムの前後2秒の最小の旋回半径（m、測位から計算）'), th('出口', '次の区間の線を越えたときの速さ（km/h）'));
  const body = el('tbody');
  const refRow = laps[0];
  const has = (v) => v !== null && v !== undefined;
  const num = (v, d = 1) => (has(v) ? v.toFixed(d) : '—');
  const signed = (v) => (has(v) ? (v > 0.05 ? '+' : v < -0.05 ? '−' : '') + Math.abs(v).toFixed(1) : '—');
  for (let i = 0; i < n; i++) {
    const best = st ? st.best[i] : null;
    laps.forEach((r, k) => {
      const t = (r.x.splits || [])[i], m = r.x.sec[i] || {};
      const rt = (refRow.x.splits || [])[i];
      let cls = 'num time';
      if (has(t) && has(best) && Math.abs(t - best) < 0.0005) cls += ' sbest';
      else if (k > 0 && has(t) && has(rt)) cls += t < rt - 0.0005 ? ' faster' : t > rt + 0.0005 ? ' slower' : '';
      const brakeCell = el('td', { class: 'num' + (i > 0 && has(m.brake_t) ? ' brakecell' : '') }, i === 0 ? '' : signed(m.brake_m));
      if (i > 0 && has(m.brake_t)) {
        brakeCell.title = 'ブレーキの踏み始めの瞬間で、2周の動画を止めて並べます（基準の周と、この周。基準の周の行なら2番目の周と）';
        brakeCell.onclick = (e) => { e.stopPropagation(); brakeMoments(i, laps, k); };
      }
      const tr = el('tr', { class: 'secrow' + (k === 0 ? ' secfirst' : ''), title: '押すと、地図・グラフ・動画をこの区間へ動かします' },
        el('td', { class: 'sec' }, ...(k === 0 ? [playBtn(i, n), String(i + 1) + ((s.split_names || [])[i] ? ' ' + s.split_names[i] : '')] : [''])),
        el('td', { class: 'num', title: `${r.best ? r.s.title : `${r.s.title} ${r.lap}周`}${k === 0 ? '（基準）' : ''}` },
           el('span', { class: 'lapdot', style: `background:${colorFor(r.key)}` }), r.best ? '理論' : String(r.lap)),
        el('td', { class: cls }, has(t) ? t.toFixed(3) : '—'),
        el('td', { class: 'num diff' }, has(best) && has(t) ? gap(t - best) : ''),
        el('td', { class: 'num' }, num(m.entry)), brakeCell,
        el('td', { class: 'num' }, num(m.min_kmh)), el('td', { class: 'num' }, num(m.min_at_m, 0)),
        el('td', { class: 'num' }, num(m.min_radius_m, 0)), el('td', { class: 'num' }, num(m.exit)));
      tr.onclick = () => goSection(i, n);
      body.append(tr);
    });
    if (st && has(st.mean[i])) {
      body.append(el('tr', { class: 'secstat' }, el('td', {}, ''), el('td', { colspan: '9' },
        `ベスト ${num(best, 3)}　平均 ${num(st.mean[i], 3)}${has(st.sd[i]) ? `　ばらつき ±${num(st.sd[i], 3)}` : ''}` +
        `（${st.used[i]}周。中央値より${SLOW_PCT}%以上遅い周は外す）`)));
    }
  }
  box.append(el('div', { class: 'tablewrap' }, el('table', { class: 'laptable sectable' }, el('thead', {}, thead), body)));
  box.append(el('p', { class: 'note' }, `行を押すとその区間へ、ブレーキの数を押すと2周の動画をその瞬間で並べます。区間1はコントロールラインから最初の区間の線まで。区間の線は地図に「区2」などの札で出ます。` +
    `色：紫＝その区間のベスト、緑・赤＝基準の周（${refRow.best ? '理論ベスト' : refRow.lap + '周'}）より速い・遅い。選んだ周のうち${SEC_LAPS}周まで`));
}

// ---------------------------------------------------------------- 伸びしろの大きい区間（SP-10-41・仕様 3-7）
// 区間ごとに「比べる相手（ベストの周か平均の周）の区間タイム − その区間のベスト」を出し、大きい順に3つを地図の上で番号つきの帯にして、
// 一覧にする（押すとその区間へ寄る）。それぞれに、その区間のベストの周と相手の違いをブレーキ・頂点・速さの数で（計算は web/summary.js）。
// 使う周は走行のまとめと同じ（この走行か、同じコースの全部）
function oppBlock(s, n) {
  const same = s.course ? state.sessions.filter((x) => x.course === s.course) : [s];
  const use = scopeRuns(same);
  const all = use.length > 1;
  const runs = use.map((x) => ({ id: x.id, laps: lapsOf(x) }));
  const o = RunSummary.opportunities(runs, state.oppPartner);
  const wrap = el('div', { class: 'opps' });
  const sel = el('select', { title: 'ベストの周：ベストを縮めたいとき（ベストの周がどの区間で、ほかの周のその区間のベストより遅いか）。平均の周：安定させたいとき（区間ごとの平均。中央値より5%以上遅い周はその区間だけ外す）' },
    el('option', { value: 'best' }, 'ベストの周'), el('option', { value: 'mean' }, '平均の周'));
  sel.value = state.oppPartner;
  sel.onchange = () => { state.oppPartner = sel.value; renderSections(); };
  const onMap = el('input', { type: 'checkbox' });
  onMap.checked = state.oppMap;
  onMap.onchange = () => { state.oppMap = onMap.checked; renderSections(); };
  wrap.append(el('div', { class: 'opphead' }, el('b', {}, '伸びしろ'), ' 比べる相手 ', sel,
    el('label', { title: '大きい順に3つの区間を、地図の上で番号つきの帯にします' }, onMap, ' 地図に出す'),
    el('span', { class: 'note' }, all ? `同じコースの${use.length}走行の周から` : same.length > 1 ? `${shortWhen(use[0].t0_utc)} の走行の周から（周の一覧の上の「まとめ」で切り替え）` : 'この走行の周から')));
  if (!o || !o.items.length) {
    wrap.append(el('p', { class: 'note' }, o ? 'どの区間も、比べる相手がその区間のベストです' : '区間タイムがそろった周がありません（測位の抜けた周は使いません）'));
    return wrap;
  }
  const lapName = (L) => {
    if (!L) return '平均の周';
    const x = state.sessions.find((v) => v.id === L.id);
    return all && x ? `${jstDate(x.t0_utc).slice(5, 10).replace('-', '/')} ${L.lap}周` : `${L.lap}周`;
  };
  const has = (v) => v !== null && v !== undefined && isFinite(v);
  const sgn = (v, d) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(d);
  const where = (v, d) => (Math.abs(v) < 0.5 ? '同じ所' : `${Math.abs(v).toFixed(d)} m ${v > 0 ? '奥' : '手前'}`);
  const names = s.split_names || [];
  const hl = [];
  o.items.forEach((it, k) => {
    const r = sectionRange(it.i, n, 's');
    if (r) hl.push({ a: r[0], b: r[1], label: String(k + 1) });
    const nums = [];
    if (has(it.brake)) nums.push(el('span', { title: 'ブレーキの踏み始め（区間の線から m）の違い。奥＝ベストの周の方が遅くまで踏まなかった' }, `ブレーキ ${where(it.brake, 1)}`));
    if (has(it.apexKmh)) {
      nums.push(el('span', { title: 'ボトム（区間の中の最小の速さ）の違いと、その位置の違い' },
        `ボトム ${sgn(it.apexKmh, 1)} km/h` + (has(it.apexAt) ? `（${where(it.apexAt, 0)}）` : '')));
    }
    const lat = apexLateral(it, r);
    if (lat !== null) {
      nums.push(el('span', { title: 'ボトムの所の、基準の周の線からの横のずれの違い（右が＋）。1 m より小さい違いは測位の誤差の内' },
        `横 ${lat >= 0 ? '右' : '左'} ${Math.abs(lat).toFixed(1)} m${Math.abs(lat) < 1 ? '（読まない）' : ''}`));
    }
    if (has(it.entry) || has(it.exit)) {
      nums.push(el('span', { title: '区間の頭・終わりの線を越えたときの速さの違い' },
        `入口 ${has(it.entry) ? sgn(it.entry, 1) : '—'}・出口 ${has(it.exit) ? sgn(it.exit, 1) : '—'} km/h`));
    }
    const row = el('div', { class: 'opp', title: '押すと、地図・グラフ・動画をこの区間へ動かします' },
      el('span', { class: 'oppno' }, String(k + 1)),
      el('span', { class: 'oppname' }, `区間${it.i + 1}${names[it.i] ? ' ' + names[it.i] : ''}`),
      el('b', { class: 'opploss' }, `${it.loss.toFixed(3)} 秒`),
      el('span', { class: 'note' }, `ベスト ${lapName(it.bestLap)} ${it.bestTime.toFixed(3)} ／ ${lapName(it.partnerLap)} ${it.partnerTime.toFixed(3)}`),
      el('div', { class: 'oppnums' }, el('span', { class: 'note' }, `${lapName(it.bestLap)}は`), ...nums),
      phaseRow(it, r, lapName));
    row.onclick = () => goSection(it.i, n);
    wrap.append(row);
  });
  const partner = o.partner === 'best' ? `ベストの周 ${lapName(o.partnerLap)} ${lapTime(o.partnerTime)}` : `平均の周 ${lapTime(o.partnerTime)}`;
  wrap.append(el('p', { class: 'note' }, `区間ごとの、ベストとの差の合計 ${o.total.toFixed(3)} 秒（${o.sections}区間。${partner} − 区間ごとのベストの和）。数はその区間のベストの周から見た違い`));
  CourseMap.setHighlights(state.oppMap ? hl : []);
  return wrap;
}

// 伸びしろの区間の中の損得（SP-10-42・仕様 3-7）：比べる周の印で区間を「ブレーキ（区間の頭〜ブレーキを離した所）」
// 「旋回（離した所〜ボトム）」「立ち上がり（ボトム〜区間の終わり）」に分け、それぞれで比べる周がその区間のベストの周より失った秒
// （＋＝損、−＝得）を、重ね合わせのタイムの差（基準の周との差を距離の刻みで）の増え方から出す。2周とも重ねているときだけ
const PHASES = [['ブレーキ', '区間の頭からブレーキを離した所まで'], ['旋回', 'ブレーキを離した所からボトム（最小の速さ）まで'],
                ['立ち上がり', 'ボトムから区間の終わり（次の区間の線）まで。ボトムが低くて直線で失った分もここに出ます']];
function sectionPhases(it, r) {
  const o = state.overlay;
  if (!o || !o.distance || !r || !it.partnerLap) return null;
  const find = (L) => o.laps.find((l) => l.key === `${L.id}:${L.lap}`);
  const p = find(it.partnerLap), b = find(it.bestLap);
  if (!p || !b || p === b || !p.delta || !b.delta) return null;
  const ph = RunSummary.phases(o.grid, p.delta, b.delta, p.marks, r[0], r[1], it.partnerApexAt);
  return ph && ph.map((x, k) => ({ ...x, name: PHASES[k][0], why: PHASES[k][1] }));
}
function phaseRow(it, r, lapName) {
  const ph = sectionPhases(it, r);
  const box = el('div', { class: 'oppphases' });
  if (!ph) {
    box.append(el('span', { class: 'note' }, it.partnerLap
      ? `区間の中の損得は、${lapName(it.bestLap)}と${lapName(it.partnerLap)}を2周とも重ねると出ます`
      : '平均の周と比べるときは、区間の中の損得は出しません（平均の周には走った線が無いため）'));
    return box;
  }
  box.append(el('span', { class: 'note' }, `${lapName(it.partnerLap)}の損得`));
  for (const x of ph) {
    const v = x.lost;
    const cls = v === null ? '' : v > 0.0005 ? ' loss' : v < -0.0005 ? ' gain' : '';
    box.append(el('span', { class: 'phase' + cls, title: `${x.why}（基準の周の ${Math.round(x.a)}〜${Math.round(x.z)} m）。＋は${lapName(it.partnerLap)}が${lapName(it.bestLap)}より失った秒、−は得た秒` },
      `${x.name} ${v === null ? '—' : (v > 0.0005 ? '+' : v < -0.0005 ? '−' : '') + Math.abs(v).toFixed(3)}`));
  }
  return box;
}

// 伸びしろの区間の、ボトムの所の横のずれの違い（ベストの周 − 比べる周。2周とも重ねていて、相手がベストの周のときだけ）
function apexLateral(it, r) {
  const o = state.overlay;
  if (!o || !o.distance || !r || !it.partnerLap || it.bestApexAt === null || it.partnerApexAt === null) return null;
  const find = (L) => o.laps.find((l) => l.key === `${L.id}:${L.lap}`);
  const a = find(it.bestLap), b = find(it.partnerLap);
  if (!a || !b || !a.off || !b.off) return null;
  const at = (lap, sd) => {
    const g = o.grid;
    let lo = 0, hi = g.length - 1;
    if (sd < g[0] || sd > g[hi]) return null;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (g[m] <= sd) lo = m; else hi = m; }
    const u = lap.off[lo], v = lap.off[hi];
    if (u === null || v === null) return u ?? v;
    return g[hi] > g[lo] ? u + (v - u) * (sd - g[lo]) / (g[hi] - g[lo]) : u;
  };
  const x = at(a, r[0] + it.bestApexAt), y = at(b, r[0] + it.partnerApexAt);
  return x === null || y === null ? null : x - y;
}

// 区間 i（n 区間のうち）の、基準の周の横軸の範囲 [頭, 終わり]。分からなければ null。k：'s'（距離）・'t'（時間）。無ければ今の横軸
function sectionRange(i, n, k) {
  const o = state.overlay, L = mapLines();
  if (!o || !L || !L.splits) return null;
  const key = k || (state.x === 'dist' ? 's' : 't');

  const refLap = o.laps[o.ref];
  const end = key === 's' ? o.ref_length_m : refLap && refLap.time_s;
  const heads = L.splits.map((ln) => { const r = CourseMap.refAt(ln.lat, ln.lon); return r ? r[key] : null; });
  const a = i === 0 ? 0 : heads[i - 1], b = i >= n - 1 ? end : heads[i];
  return a === null || a === undefined || b === null || b === undefined ? null : [a, b];
}

// 行を押した：地図をその区間に寄せ、グラフの横の範囲をその区間（前後に少し余らせる）にし、カーソル・動画を区間の頭へ
function goSection(i, n) {
  const r = sectionRange(i, n);
  if (!r) { status('この区間の所が分かりません（基準の周の測位が足りない）', 'ng'); return; }
  Chart.zoom(r[0], r[1]);
  CourseMap.fitRange(r[0], r[1]);
  Chart.pin(r[0]); setCursors(r[0]); VideoPane.cursor(r[0], 'pin');
}

// ---------------------------------------------------------------- 区間を再生する（SP-10-16）
// 区間の頭から動画とカーソルを動かし、区間の終わりで止める。動画が無ければ、カーソル（地図の点・グラフ）だけを動かす
function playBtn(i, n) {
  const b = el('button', { type: 'button', class: 'secplay', title: 'この区間を頭から再生し、終わりで止めます（動画が無ければ地図の点とグラフのカーソルだけを動かします。速さは動画の枠の倍率）' }, '▶');
  b.onclick = (e) => { e.stopPropagation(); playSection(i, n); };
  return b;
}
function stopCursorPlay() {
  if (state.cursorPlay) { cancelAnimationFrame(state.cursorPlay.raf); state.cursorPlay = null; }
}
function playSection(i, n) {
  stopCursorPlay();
  const r = sectionRange(i, n);
  if (!r) { status('この区間の所が分かりません（基準の周の測位が足りない）', 'ng'); return; }
  goSection(i, n);
  if (VideoPane.playRange(r[0], r[1])) { status(`区間${i + 1}を動画と一緒に再生しています（区間の終わりで止まります）`, 'ok'); return; }
  const t0 = Sync.refTime(r[0]), t1 = Sync.refTime(r[1]);
  if (t0 === null || t1 === null) { status('この区間の時刻が分かりません', 'ng'); return; }
  const rate = +$('vrate').value || 1, start = performance.now();
  const step = (now) => {
    const tr = Math.min(t1, t0 + (now - start) / 1000 * rate), x = Sync.xOfRef(tr);
    if (x !== null) { Chart.pin(x); setCursors(x); }
    if (tr >= t1) { state.cursorPlay = null; status(`区間${i + 1}の終わりで止めました`, 'ok'); return; }
    state.cursorPlay.raf = requestAnimationFrame(step);
  };
  state.cursorPlay = { raf: requestAnimationFrame(step) };
  status(`区間${i + 1}を再生しています（動画が無いので、地図の点とグラフのカーソルだけ。グラフか地図を押すと止まります）`, 'ok');
}

// ブレーキの数を押した：基準の周と、押した周（基準の周の行なら2番目の周）の動画を、それぞれのブレーキの踏み始めの瞬間で止めて並べる
function brakeMoments(i, rows, k) {
  const a = rows[0], b = k === 0 ? rows[1] : rows[k];
  const pick = [a, b].filter(Boolean).map((r) => ({ key: r.key, lap: r.lap, t: (r.x.sec[i] || {}).brake_t }));
  const missing = pick.filter((p) => p.t === null || p.t === undefined);
  if (missing.length) status(`${missing.map((p) => p.lap + '周').join('・')}はこの区間でブレーキを踏んでいません`, 'ng');
  const ok = pick.filter((p) => p.t !== null && p.t !== undefined);
  if (!ok.length) return;
  // カーソルは押した周の踏み始めの所（基準の周の横軸で）
  const me = ok.find((p) => p.key === (k === 0 ? a : rows[k]).key) || ok[0];
  const lap = state.overlay && state.overlay.laps.find((l) => l.key === me.key);
  let x = me.t;
  if (state.x === 'dist' && lap && lap.track) x = interpLine(lap.track.t, lap.track.s, me.t);
  if (x !== null) { Chart.pinOnly(x); setCursors(x); }
  VideoPane.moments(ok.map((p) => ({ key: p.key, t: p.t })));
  if (!missing.length) status(`ブレーキの踏み始めで、${ok.map((p) => p.lap + '周').join('と')}の動画を止めて並べました（カーソルを動かすと、いつもの「同じ所」に戻ります）`, 'ok');
}

// 増える一方の xa（null は飛ばす）で、x のときの ya
function interpLine(xa, ya, x) {
  let pi = -1;
  for (let i = 0; i < xa.length; i++) {
    if (xa[i] === null || ya[i] === null) continue;
    if (xa[i] >= x) {
      if (pi < 0) return ya[i];
      return ya[pi] + (ya[i] - ya[pi]) * (x - xa[pi]) / ((xa[i] - xa[pi]) || 1);
    }
    pi = i;
  }
  return pi < 0 ? null : ya[pi];
}

async function sectionRequest(action, body, btn) {
  btn.disabled = true;
  status(action === 'auto' ? '区間の線を置いています…' : '区間の線を消しています…');
  try {
    const j = await api('sections/' + action, body);
    if (j.rev !== undefined) state.rev = j.rev;
    if (!j.ok) { status(j.error, 'ng'); return; }
    state.sessions = j.sessions;
    status(action === 'auto'
      ? `区間の線を${j.auto.count}本置き、周を切り直しました（${j.auto.how === 'brake' ? 'ブレーキの踏み始め' : '直線の最高速の所'}。周の頭から ${j.auto.at_m.map((v) => Math.round(v)).join('・')} m）`
      : '区間の線を消しました', 'ok');
    render();
  } catch (e) { status('裏の処理とつながっていません', 'ng'); } finally { btn.disabled = false; }
}

// ---------------------------------------------------------------- 区間の線を手で直す（SP-10-37・仕様 3-2）
// 直している中身：state.secdraft = {course, head（区間1の名前）, items: [{line, name（その線から始まる区間の名前）}], sel（選んだ線の番号か -1）, dirty}
// 線は基準の周の線に沿った順に並べる。足す＝カーソルの所で切る（区間を2つに分ける）、消す＝前の区間とつなぐ、
// 動かす＝地図で線をつかんで引くか、選んだ線をカーソルの所へ。保存すると同じコースの全部の周を切り直す
const SPLIT_WIDTH_M = 30;      // 区間の線の幅（裏の sections.SPLIT_WIDTH_M と同じ）
const SPLIT_NEAR_M = 10;       // ほかの線・コントロールラインとこれより近い所には足さない

function splitLabel(i, name) { return `区${i + 2}${name ? ' ' + name : ''}`; }
function refPos(line) { const r = CourseMap.refAt(line.lat, line.lon); return r ? r.s : null; }

function sortDraft() {
  const d = state.secdraft, selLine = d.sel >= 0 ? d.items[d.sel] : null;
  d.items.sort((a, b) => (refPos(a.line) ?? 0) - (refPos(b.line) ?? 0));
  d.sel = selLine ? d.items.indexOf(selLine) : -1;
}

function startSecEdit() {
  const s = state.refSession;
  if (!s || !s.course) return;
  if (state.draft || state.outedit) { status('線を直している・コース図を直している間は、区間を直せません', 'ng'); return; }
  const names = s.split_names || [];
  state.secdraft = { course: s.course, head: names[0] || '', sel: -1, dirty: false,
                     items: (s.splits || []).map((line, i) => ({ line: { ...line }, name: names[i + 1] || '' })) };
  sortDraft();
  secChanged(false);
}

function secChanged(dirty) {
  if (dirty) state.secdraft.dirty = true;
  CourseMap.redraw();
  updateMarks();
  renderSections();
}

// カーソルの所に区間の線を足す（その区間を2つに分ける）
function secCut() {
  const d = state.secdraft, v = Chart.cursor();
  const ln = v === null ? null : CourseMap.lineAt(v);
  if (!ln) { status('グラフ・地図・動画でカーソルを動かしてから押してください（基準の周の上の所に足します）', 'ng'); return; }
  const line = { lat: +ln.lat.toFixed(8), lon: +ln.lon.toFixed(8), bearing: +ln.bearing.toFixed(1), width_m: SPLIT_WIDTH_M };
  const at = refPos(line), len = state.overlay && state.overlay.ref_length_m;
  if (at === null || at < SPLIT_NEAR_M || (len && len - at < SPLIT_NEAR_M) ||
      d.items.some((x) => Math.abs((refPos(x.line) ?? -1e9) - at) < SPLIT_NEAR_M)) {
    status(`ほかの区間の線・コントロールラインから${SPLIT_NEAR_M} m の内には足せません`, 'ng'); return;
  }
  const item = { line, name: '' };
  d.items.push(item);
  sortDraft();
  d.sel = d.items.indexOf(item);
  secChanged(true);
}

// 選んだ線をカーソルの所へ動かす
function secMoveToCursor() {
  const d = state.secdraft, v = Chart.cursor();
  if (d.sel < 0) return;
  const ln = v === null ? null : CourseMap.lineAt(v);
  if (!ln) { status('グラフ・地図・動画でカーソルを動かしてから押してください', 'ng'); return; }
  d.items[d.sel].line = { lat: +ln.lat.toFixed(8), lon: +ln.lon.toFixed(8), bearing: +ln.bearing.toFixed(1), width_m: SPLIT_WIDTH_M };
  sortDraft();
  secChanged(true);
}

// 区間 k（0 始まり）の頭の線を消して、前の区間とつなぐ（名前は前の区間のものが残る）
function secJoin(k) {
  const d = state.secdraft;
  if (k < 1 || k > d.items.length) return;
  d.items.splice(k - 1, 1);
  d.sel = -1;
  secChanged(true);
}

async function secSave(btn) {
  const d = state.secdraft;
  btn.disabled = true;
  try {
    const names = [d.head, ...d.items.map((x) => x.name)].map((x) => x.trim());
    const j = await api('sections/set', { course: d.course, splits: d.items.map((x) => x.line), names: d.items.length && names.some((x) => x) ? names : [] });
    if (j.rev !== undefined) state.rev = j.rev;
    if (!j.ok) { status(j.error, 'ng'); return; }
    state.sessions = j.sessions;
    state.secdraft = null;
    status(`区間の線を${d.items.length}本で保存し、周を切り直しました`, 'ok');
    render();
    CourseMap.redraw();
  } catch (e) { status('裏の処理とつながっていません', 'ng'); } finally { btn.disabled = false; }
}

function secCancel() {
  if (state.secdraft && state.secdraft.dirty && !confirm('直した区間の線を保存せずにやめますか？')) return;
  state.secdraft = null;
  CourseMap.redraw();
  updateMarks();
  renderSections();
}

// 地図で区間の線を引いている途中・離したとき
function onSplitMove(i, ln) {
  const d = state.secdraft;
  if (!d || !d.items[i]) return;
  d.items[i].line = { lat: +ln.lat.toFixed(8), lon: +ln.lon.toFixed(8), bearing: +ln.bearing.toFixed(1), width_m: SPLIT_WIDTH_M };
  d.sel = i;
  CourseMap.redraw();
  updateMarks();
}
function onSplit(i, ln) {
  const d = state.secdraft;
  if (!d || !d.items[i]) return;
  if (ln) { onSplitMove(i, ln); sortDraft(); secChanged(true); return; }
  d.sel = d.sel === i ? -1 : i;              // 押しただけ：選ぶ（もう一度押すと外す）
  secChanged(false);
}

// グラフに区間の線を縦に描く（基準の周の上の位置）
function updateMarks() {
  if (!state.overlay) { Chart.setMarks([]); renderGraphNav(); return; }
  Sync.setData(state.overlay);            // 区間の線が変わったら、そろえる所も変わる
  for (const l of state.overlay.laps) l._tx = null;
  $('alignsel').disabled = !splitHeads().length;
  const key = state.x === 'dist' ? 's' : 't';
  const L = mapLines();
  const out = (L && L.splits || []).map((line, i) => {
    const r = CourseMap.refAt(line.lat, line.lon);
    return { x: r ? r[key] : null, label: (L.splitLabels && L.splitLabels[i]) || splitLabel(i, ''), sel: L.splitSel === i };
  });
  Chart.setMarks(out);
  $('zerosec').disabled = !out.length;
  Chart.setZero($('zerosec').checked && out.length > 0);
  renderGraphNav();
}

// 直している間の区間の枠
function renderSecEdit(box) {
  const d = state.secdraft;
  const btn = (text, title, fn, dis) => { const b = el('button', { type: 'button', title }, text); b.onclick = () => fn(b); b.disabled = !!dis; return b; };
  const saveB = btn('保存', '区間の線と名前を、使っている線の版（版を使っていなければその場で置いた分）に残し、同じコースの全部の周を切り直します（Ctrl+S でも）', secSave, !d.dirty);
  saveB.id = 'secsave';
  box.append(el('div', { class: 'sechead' }, el('h3', {}, '区間を直す'),
    btn('カーソルの所で切る', 'グラフ・地図・動画で動かしたカーソルの所（基準の周の上）に区間の線を足し、その区間を2つに分けます', secCut),
    btn('選んだ線をカーソルの所へ', '選んだ区間の線を、カーソルの所へ動かします', secMoveToCursor, d.sel < 0),
    btn('選んだ線を消す', '選んだ区間の線を消して、その前後の区間を1つにつなぎます（Delete キーでも）', () => secJoin(d.sel + 1), d.sel < 0),
    el('span', { class: 'grow' }),
    saveB,
    btn('やめる', '直した分を捨てて、元の区間の線に戻します', secCancel)));
  box.append(el('p', { class: 'note' }, '地図の区間の線はつかんで基準の周の線に沿って動かせます。押すと選びます。グラフには縦の破線で出ます。' +
    '名前（「1コーナー」「ハイポイント」など）は区間の表と地図の札に出ます'));
  const len = state.overlay && state.overlay.ref_length_m;
  const bounds = [0, ...d.items.map((x) => refPos(x.line)), len ?? null];
  const body = el('tbody');
  for (let k = 0; k <= d.items.length; k++) {
    const sel = k > 0 && d.sel === k - 1;
    const input = el('input', { type: 'text', maxlength: '30', placeholder: '名前（なくてもよい）', 'aria-label': `区間${k + 1}の名前`, class: 'secname' });
    input.value = k === 0 ? d.head : d.items[k - 1].name;
    input.oninput = () => { if (k === 0) d.head = input.value; else d.items[k - 1].name = input.value; d.dirty = true;
                            saveB.disabled = false; CourseMap.redraw(); updateMarks(); };
    const a = bounds[k], b = bounds[k + 1];
    const row = el('tr', { class: sel ? 'secsel' : '' },
      el('td', { class: 'sec' }, String(k + 1)),
      el('td', {}, input),
      el('td', { class: 'num', title: '基準の周の上での長さ' }, a !== null && b !== null ? `${Math.round(b - a)} m` : ''),
      el('td', { class: 'num diff', title: '区間の頭の線の、基準の周の頭からの距離' }, k === 0 ? 'コントロールライン' : a !== null ? `${Math.round(a)} m から` : ''),
      el('td', {}, k === 0 ? '' : btn(sel ? '選んでいる' : '頭の線を選ぶ', 'この区間の頭の線を選びます（地図とグラフで太く出ます）',
                                      () => { d.sel = sel ? -1 : k - 1; secChanged(false); })),
      el('td', {}, k === 0 ? '' : btn('前とつなぐ', 'この区間の頭の線を消して、前の区間とつなぎます', () => secJoin(k))));
    body.append(row);
  }
  box.append(el('div', { class: 'tablewrap' }, el('table', { class: 'laptable sectable secedit' },
    el('thead', {}, el('tr', {}, el('th', {}, '区間'), el('th', {}, '名前'), el('th', {}, '長さ'), el('th', {}, '頭'), el('th', {}, ''), el('th', {}, ''))), body)));
}

// ---------------------------------------------------------------- 重ね合わせ
function colorFor(key) {
  if (!state.colors.has(key)) {
    const used = new Set(state.colors.values());
    let slot = 1;
    while (used.has(slot) && slot < MAX_PICK) slot++;
    state.colors.set(key, slot);
  }
  return getComputedStyle(document.body).getPropertyValue('--s' + state.colors.get(key)).trim();
}

// ---------------------------------------------------------------- 理論ベストの区間をつないだ周（SP-10-68。裏は ecoanalysis/stitch.py）
// 区間（無ければセクター）ごとに一番速かった周の、その区間の記録・測位・動画を周の頭から順につないだ1本の周。
// key は '<そのコースの周の一覧の最初の走行>:best'。ふだんの周と同じように選び・基準にし・重ね・動画を流せる
const BEST = 'best';
function isBestKey(k) { return typeof k === 'string' && k.endsWith(':' + BEST); }
// つないだ周の {s（key の走行）, st（stats.stitch：どの区間をどの周から）}。つなげない（コースの線で切っていない・タイムがそろわない）なら null
function bestOf(key) {
  if (!isBestKey(key) || state.mode !== 'app') return null;
  const s = state.sessions.find((x) => x.id === key.slice(0, -BEST.length - 1));
  const st = s && s.laps.app && s.stats && s.stats.stitch;
  return st ? { s, st } : null;
}
// つないだ周の「走行」：key の走行に、同じコースの走行のチャンネルを全部足したもの（チャンネルの一覧・凡例に使う）
function bestSession(b) {
  const same = state.sessions.filter((x) => (x.course || x.id) === (b.s.course || b.s.id));
  const seen = new Set(), channels = [];
  for (const x of same) for (const c of x.channels) if (!seen.has(c.name)) { seen.add(c.name); channels.push(c); }
  return { ...b.s, title: `理論ベスト（${b.st.name}）`, channels };
}
// つないだ周が、どの周から何区間ずつ取ったか（「17周×3・19周×2」）。同じ番号の周がほかの走行にもあるときは、走行の日時を前に
function bestSources(st) {
  const count = new Map();
  for (const p of st.pieces) {
    const s = state.sessions.find((x) => x.id === p.sid);
    const clash = s && state.sessions.some((x) => x.id !== s.id && (x.course || x.id) === (s.course || s.id) && lapsOf(x).some((y) => y.lap === p.lap));
    const name = `${clash ? shortWhen(s.t0_utc) + ' ' : ''}${p.lap}周`;
    count.set(name, (count.get(name) || 0) + 1);
  }
  return [...count].map(([n, k]) => (k > 1 ? `${n}×${k}` : n)).join('・');
}

// 選んだ周（選んだ順）。いまの切り方に無い周は外す
function pickedLaps() {
  const out = [];
  for (const key of state.picked) {
    if (isBestKey(key)) {
      const b = bestOf(key);
      if (b) out.push({ key, id: b.s.id, lap: BEST, best: true, s: bestSession(b), time_s: b.st.time_s });
      continue;
    }
    const [id, n] = key.split(':');
    const s = state.sessions.find((x) => x.id === id);
    const lap = s && lapsOf(s).find((x) => String(x.lap) === n);
    if (lap) out.push({ key, id, lap: lap.lap, s, time_s: lap.time_s });
  }
  return out;
}

function channelMeta(picks) {
  const seen = new Map();
  for (const p of picks) for (const c of p.s.channels) if (!seen.has(c.name)) seen.set(c.name, c);
  for (const f of state.formulas) if (!seen.has(f.name)) seen.set(f.name, { name: f.name, label: f.name, unit: f.unit, kind: 'number', calc: true, expr: f.expr });
  return seen;
}

function renderChannelList(meta) {
  const box = $('chanlist');
  box.textContent = '';
  if (state.channels === null) state.channels = DEFAULT_CHANNELS.filter((n) => meta.has(n)).slice(0, 3);
  const item = (name, c) => {
    const cb = el('input', { type: 'checkbox' });
    cb.checked = state.channels.includes(name);
    cb.onchange = () => {
      if (cb.checked && state.channels.length >= 12) { cb.checked = false; status('チャンネルは12までです', 'ng'); return; }
      setChannels(cb.checked ? [...state.channels, name] : state.channels.filter((n) => n !== name));
      renderPicked();
    };
    return el('label', c.derived ? { title: DERIVED_NOTE[c.derived] } : {}, cb, ` ${c.label || name}${c.unit ? `（${c.unit}）` : ''}`);
  };
  for (const [name, c] of meta) if (!c.calc && !c.derived && !c.raw) box.append(item(name, c));
  // 生データ（SP-20）：センサーの軸のまま・換算の前の値。ふだん見るのは車の軸に直した値なので、畳んだ段に分ける（選んでいれば開いておく）
  const raws = [...meta].filter(([, c]) => c.raw && !c.calc && !c.derived);
  if (raws.length) {
    const d = el('details', { class: 'rawchan' }, el('summary', { class: 'calchead', title: 'センサーの軸のまま（ロガーの置き方で軸の向きと並びが変わる）・換算の前の値です。ふだんは車の軸に直したロール・ピッチ・前後G・横G・上下G・ヨーレートを見ます' }, `生データ（センサーの軸のまま・換算の前）${raws.length}本`));
    for (const [name, c] of raws) d.append(item(name, c));
    d.open = raws.some(([name]) => state.channels.includes(name));
    box.append(d);
  }
  if ([...meta.values()].some((c) => c.derived)) {
    box.append(el('div', { class: 'calchead', title: 'センサーの値ではなく、記録から計算した値です' }, '測位・G から計算（センサーの値ではない）'));
    for (const [name, c] of meta) if (c.derived) box.append(item(name, c));
  }
  box.append(el('div', { class: 'calchead' }, '計算チャンネル'));
  for (const [name, c] of meta) {
    if (!c.calc) continue;
    box.append(el('div', { class: 'calcrow', title: c.expr }, item(name, c),
      el('button', { type: 'button', class: 'link', onclick: () => openCalc(name) }, '直す')));
  }
  box.append(el('button', { type: 'button', class: 'link', onclick: () => openCalc(null) }, '＋ 計算チャンネルを作る'));
}

// 計算して足したチャンネルの断り書き（SP-10-14）
const DERIVED_NOTE = {
  gnss: '測位の位置を0.5秒でならして微分した値です（センサーの値ではありません）。旋回半径は、ほぼまっすぐな所（600 m より大きい）と 10 km/h より遅い所では出しません',
  grip: '摩擦円の使い方：その所の合成Gを、その走行の同じ向きの合成Gの 99%（包絡）で割った値です（センサーの値ではありません）。100% を超える所もあります。10 km/h より遅い所は出しません',
};

function setChannels(list) {
  state.channels = list;
  try { localStorage.setItem('channels', JSON.stringify(state.channels)); } catch (e) { /* 覚えなくてよい */ }
  if (state.lapView === 'val') renderTable();  // 周の表の「値」の列も変わる
}

// ---------------------------------------------------------------- コース図の塗り
function savePaint() { try { localStorage.setItem('mappaint', JSON.stringify(state.paint)); } catch (e) { /* 覚えなくてよい */ } }
function rangeKey() { const p = state.paint; return p.mode === 'value' ? `value:${p.ch}` : p.mode; }
function numberChannels(meta) { return [...meta.values()].filter((c) => c.kind === 'number'); }

function renderPaintControls(meta) {
  const p = state.paint, nums = numberChannels(meta);
  const fill = (sel, value) => {
    sel.textContent = '';
    for (const c of nums) sel.append(el('option', { value: c.name }, `${c.label || c.name}${c.unit ? `（${c.unit}）` : ''}`));
    if (!nums.some((c) => c.name === value) && nums.length) value = nums.some((c) => c.name === 'Speed') ? 'Speed' : nums[0].name;
    sel.value = value;
    return value;
  };
  if (meta.size) { p.ch = fill($('paintch'), p.ch); p.markCh = fill($('markch'), p.markCh); }
  $('paintsel').value = p.mode;
  $('paintch').hidden = p.mode !== 'value';
  $('paintrange').hidden = p.mode === 'lap';
  $('markch').hidden = !p.marks;
  $('decdot').checked = p.dotted; $('accring').checked = p.acc; $('markson').checked = p.marks; $('curinfo').checked = p.curinfo !== false; markPops();
  const r = p.ranges[rangeKey()] || [null, null];
  $('paintlo').value = r[0] === null ? '' : r[0];
  $('painthi').value = r[1] === null ? '' : r[1];
}

// 自動の段の範囲を、入れ欄の見本に出す
function showAutoRange() {
  const r = CourseMap.paintRange(), d = state.paint.mode === 'value' ? 1 : 3;
  $('paintlo').placeholder = r ? `自動 ${r[0].toFixed(d)}` : '自動';
  $('painthi').placeholder = r ? `自動 ${r[1].toFixed(d)}` : '自動';
}

function paintForMap() {
  const p = state.paint, meta = state.meta || new Map(), c = meta.get(p.ch), mc = meta.get(p.markCh);
  const r = p.ranges[rangeKey()] || [null, null];
  return { mode: p.mode, ch: p.ch, chLabel: c ? c.label || c.name : p.ch, unit: c ? c.unit : '', lo: r[0], hi: r[1],
           dotted: p.dotted, acc: p.acc, marks: p.marks, markLabel: mc ? mc.label || mc.name : p.markCh, markUnit: mc ? mc.unit : '',
           curinfo: p.curinfo !== false };
}

// 塗りを変えたとき：裏に頼み直しが要る（塗る値・印のチャンネルが変わった）なら頼み直す。要らなければ描き直すだけ
function paintChanged() {
  savePaint();
  if (state.meta) renderPaintControls(state.meta);
  const j = state.overlay, want = state.paint.mode === 'value' ? state.paint.ch : null;
  if (j && (want && j.paint !== want || j.mark !== state.paint.markCh)) { renderPicked(); return; }
  CourseMap.redraw(); showAutoRange();
}

function renderRefList(picks) {
  const sel = $('refsel');
  sel.textContent = '';
  sel.append(el('option', { value: '' }, '一番速い周'));
  for (const p of picks) sel.append(el('option', { value: p.key }, `${p.best ? p.s.title : `${p.s.title} ${p.lap}周`}（${lapTime(p.time_s)}）`));
  if (!picks.some((p) => p.key === state.ref)) state.ref = '';
  sel.value = state.ref;
}

function renderLegend(data) {
  const box = $('legend');
  box.textContent = '';
  for (const lap of data.laps) {
    box.append(el('span', { class: 'lg' + (lap.ref ? ' ref' : '') }, el('i', { style: `background:${colorFor(lap.key)}` }),
      `${lap.label}　${lapTime(lap.time_s)}${lap.ref ? '（基準）' : ''}${!lap.ref && data.distance && !lap.delta ? '（測位が足りず距離で合わせられない）' : ''}`,
      lap.stitch ? el('span', { class: 'diff', title: lap.stitch.pieces.map((p) => `${lap.stitch.name}${p.i + 1}：${p.label} ${p.time_s.toFixed(3)}`).join('\n') },
        `（${bestSources(lap.stitch)}から）`) : ''));
    const miss = lap.stitch ? lap.stitch.pieces.filter((p) => !(lap.video || []).some((v) => v.src && v.src.parts.includes(p.i))) : [];
    if (miss.length && (lap.video || []).length) {
      box.append(el('span', { class: 'note' }, `理論ベストの${miss.map((p) => `${lap.stitch.name}${p.i + 1}（${p.label}）`).join('・')}は動画がありません`));
    }
  }
  if (!data.distance) box.append(el('span', { class: 'note' }, '基準の周の測位が足りないので、横軸は時間だけです'));
  const why = new Map();
  for (const lap of data.laps) for (const [name, text] of Object.entries(lap.calc_errors || {})) if (!why.has(name)) why.set(name, text);
  for (const [name, text] of why) box.append(el('span', { class: 'note warnnote' }, `計算チャンネル「${name}」を出せない周があります（${text}）`));
}

async function renderPicked() {
  saveLast();
  const picks = pickedLaps();
  const empty = !picks.length;
  $('graphEmpty').hidden = !empty;
  $('mapEmpty').hidden = !empty;
  if (!empty && state.courseOnly) {      // 周を選んだら、コースだけ開いていたのをやめる
    if (state.outedit) stopOutlineEdit();
    if (state.draft && state.draft.courseOnly) state.draft = null;
    state.courseOnly = null; state.overlay = null; renderCoursePick(); renderDraft();
  }
  if (empty && state.courseOnly) {
    Chart.clear(); VideoPane.clear(); GCircle.clear(); $('gEmpty').hidden = false; showVideo(0);
    state.refSession = null;
    if (!(state.overlay && state.overlay.courseOnly)) state.overlay = null;
    $('legend').textContent = ''; renderRefList([]); $('chanlist').textContent = ''; renderSections(); renderShiftControls();
    showCourseOnly(); renderGraphNav();
    return;
  }
  if (empty) {
    Chart.clear(); CourseMap.clear(); VideoPane.clear(); GCircle.clear(); $('gEmpty').hidden = false; state.overlay = null; state.refSession = null; showVideo(0);
    $('legend').textContent = ''; renderRefList([]); $('chanlist').textContent = ''; renderLineControls(); renderSections(); renderShiftControls(); renderGraphNav(); return;
  }
  const meta = channelMeta(picks);
  state.meta = meta;
  renderChannelList(meta);
  renderRefList(picks);
  renderPaintControls(meta);
  const ref = refIndex(picks);
  const req = ++state.req;
  let j;
  try {
    j = await api('overlay', { laps: picks.map((p) => ({ id: p.id, lap: p.lap })), mode: state.mode,
                               channels: state.channels.filter((n) => meta.has(n)), ref,
                               paint: state.paint.mode === 'value' ? state.paint.ch : null, mark: state.paint.markCh,
                               gsrc: state.gsrc });
  } catch (e) { status('裏の処理とつながっていません', 'ng'); return; }
  if (req !== state.req) return;                  // 新しい頼みが後から出ている
  if (!j.ok) { status(j.error, 'ng'); return; }
  const x = j.distance ? state.xaxis : 'time';
  renderLegend(j);
  state.overlay = j; state.x = x;
  const refKey = j.laps[j.ref] && j.laps[j.ref].key;
  state.refSession = state.sessions.find((s) => refKey && refKey.startsWith(s.id + ':')) || null;
  CourseMap.show(j, true);              // 先に地図へ渡す（区間の頭の位置を基準の周の線から出すため）
  Sync.setData(j);
  Chart.show($('plots'), j, { x, channels: state.channels.filter((n) => meta.has(n)).map((n) => meta.get(n)), color: colorFor, offset: $('offline').checked,
                              shift: x === 'time' && state.align === 'section' ? (lap, t) => Sync.xOf(lap, t) : null,
                              lapTime: (lap, v) => Sync.lapTime(lap, v, 'axis'),
                              onMeasure: measured,
                              onCursor: (v, kind) => { if (kind === 'pin') stopCursorPlay(); setCursors(v); VideoPane.cursor(v, kind); } }, true);
  GCircle.show(j);
  $('gEmpty').hidden = j.laps.some((l) => l.g);
  setCursors(Chart.cursor());
  loadOutline();
  showAutoRange();
  showVideo(VideoPane.show(j));
  VideoPane.cursor(Chart.cursor(), 'pin');
  renderLineControls();
  renderSections();
  renderShiftControls();
  updateMarks();
}

// 基準の周の番号（選んだ周の並びの中。決めていなければ null＝一番速い周）
function refIndex(picks) {
  const i = state.ref ? picks.findIndex((p) => p.key === state.ref) : -1;
  return i < 0 ? null : i;
}

// ---------------------------------------------------------------- 走行の線の平行移動（SP-10-17。仕様 3-6）
// 「ずらす」で走行を選ぶと、矢印キーで 0.1 m（Shift で 1 m）ずつ線を動かす（北が上）。押し終わって少ししてから裏へ送り、
// 重ね合わせを頼み直す。「基準に合わせる」は、その走行の選んだ周の線を基準の周の線へ横のずれが最小になるよう動かす
function shiftOf(sid) {
  if (state.shiftWant && state.shiftWant.id === sid) return [state.shiftWant.e, state.shiftWant.n];
  const l = state.overlay && state.overlay.laps.find((x) => x.key.startsWith(sid + ':') && !x.stitch);
  return l && l.shift ? l.shift : [0, 0];
}
function fmtShift(v) { return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(2)}`; }
function renderShiftControls() {
  const sel = $('shiftsel'), j = state.overlay;
  const ids = j ? [...new Set(j.laps.map((l) => l.key.split(':')[0]))] : [];
  if (state.shiftSid && !ids.includes(state.shiftSid)) state.shiftSid = null;
  sel.textContent = '';
  sel.append(el('option', { value: '' }, '動かさない'));
  for (const id of ids) {
    const s = state.sessions.find((x) => x.id === id), [e, n] = shiftOf(id);
    sel.append(el('option', { value: id }, (s ? s.title : id) + (e || n ? `（東 ${fmtShift(e)}・北 ${fmtShift(n)} m）` : '')));
  }
  sel.value = state.shiftSid || '';
  sel.disabled = !j || !j.distance;
  const on = !!state.shiftSid, [e, n] = on ? shiftOf(state.shiftSid) : [0, 0];
  $('shiftval').hidden = $('shiftauto').hidden = $('shiftzero').hidden = !on;
  $('shiftval').textContent = `東 ${fmtShift(e)} m・北 ${fmtShift(n)} m`;
  const isRef = on && state.refSession && state.refSession.id === state.shiftSid;
  $('shiftauto').disabled = isRef;
  $('shiftauto').title = isRef ? '基準の周の走行は、ほかの走行を合わせる相手なので自動では動かせません（矢印キーなら動かせます）'
    : '選んだこの走行の周の線を、基準の周の線へ、横のずれが一番小さくなるように平行に動かします（走る線が違う所も平均に入るので、航空写真の上でも確かめてください）';
  $('shiftzero').disabled = !e && !n;
}
let shiftTimer = 0;
async function sendShift() {
  const w = state.shiftWant;
  if (!w) return;
  let j;
  try { j = await api('shift/set', { id: w.id, e: w.e, n: w.n }); } catch (err) { status('裏の処理とつながっていません', 'ng'); return; }
  if (state.shiftWant === w) state.shiftWant = null;
  if (!j.ok) { status(j.error, 'ng'); renderShiftControls(); return; }
  state.rev = j.rev;
  await renderPicked();
}
function nudgeShift(de, dn) {
  const id = state.shiftSid;
  if (!id) return;
  const [e, n] = shiftOf(id);
  state.shiftWant = { id, e: Math.round((e + de) * 100) / 100, n: Math.round((n + dn) * 100) / 100 };
  renderShiftControls();
  clearTimeout(shiftTimer);
  shiftTimer = setTimeout(sendShift, 250);
}
$('shiftsel').onchange = (e) => {
  state.shiftSid = e.target.value || null;
  e.target.blur();                    // 矢印キーを選ぶ欄でなく線へ
  renderShiftControls();
  if (state.shiftSid) status('矢印キーで線を 0.1 m、Shift を押しながらで 1 m 動かします（北が上）', 'ok');
};
$('shiftzero').onclick = () => {
  if (!state.shiftSid) return;
  clearTimeout(shiftTimer);
  state.shiftWant = { id: state.shiftSid, e: 0, n: 0 };
  sendShift();
};
$('shiftauto').onclick = async () => {
  const id = state.shiftSid, picks = pickedLaps();
  if (!id || !picks.length) return;
  clearTimeout(shiftTimer);
  if (state.shiftWant) await sendShift();
  let j;
  try { j = await api('shift/auto', { id, laps: picks.map((p) => ({ id: p.id, lap: p.lap })), mode: state.mode, ref: refIndex(picks) }); }
  catch (err) { status('裏の処理とつながっていません', 'ng'); return; }
  if (!j.ok) { status(j.error, 'ng'); return; }
  state.rev = j.rev;
  status(`基準の周の線へ合わせました：東 ${fmtShift(j.shift[0])} m・北 ${fmtShift(j.shift[1])} m（${j.laps}周の、基準の線からの横のずれの中央 ${j.before.toFixed(2)} → ${j.after.toFixed(2)} m）`, 'ok');
  await renderPicked();
};
document.addEventListener('keydown', (e) => {
  if (!state.shiftSid || state.outedit || state.draft || state.secdraft || document.querySelector('dialog[open]')) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable || (t.classList && t.classList.contains('gutter')))) return;
  const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
  if (!d) return;
  e.preventDefault();
  const step = e.shiftKey ? 1 : 0.1;
  nudgeShift(d[0] * step, d[1] * step);
});

// コース図（道路の縁）：基準の周の走行のコースで頼む。コースごとに裏が残すので、2回目からはすぐ出る
// コース図の頼みの宛先：走行なら id、コースだけならコースの名前（手で直したコース図はコースの名前で残る）
function outlineBody(s) { return s.courseOnly ? { course: s.course } : { id: s.id }; }

async function loadOutline() {
  const s = state.refSession;
  if (state.outedit && (!s || s.id !== state.outedit.sid || !$('outline').checked)) {
    stopOutlineEdit();
    status('基準の走行が変わったので、コース図を直すのをやめました（保存していない分は消えました）', 'ng');
  }
  if (!$('outline').checked || !s) { CourseMap.setOutline(null); renderOutlineControls(); return; }
  if (state.outedit && state.overlay && state.overlay.origin && state.outedit.origin.join() !== state.overlay.origin.join()) {
    // 選んだ周が変わって図の原点が動いた：直している中身を新しい原点へ移す
    const [la0, lo0] = state.outedit.origin, M = 111320.0, c = M * Math.cos(la0 * Math.PI / 180);
    OutlineEditor.remap((x, y) => CourseMap.toXY(la0 + y / M, lo0 + x / c));
    state.outedit.origin = state.overlay.origin.slice();
  }
  if (state.outlineFor === s.id && state.outlineData) { CourseMap.setOutline(state.outlineData); renderOutlineControls(); return; }
  if (state.outlineFor === s.id) return;            // 作っている
  const id = s.id;
  state.outlineFor = id; state.outlineData = null;
  CourseMap.setOutline(null, 'コース図を作っています…（初めてのコースは数秒〜十数秒）');
  renderOutlineControls();
  let j;
  try { j = await api('outline', outlineBody(s)); } catch (e) { j = { ok: false, error: '裏の処理とつながっていません' }; }
  if (state.outlineFor !== id) return;              // そのあいだに基準の走行が変わった
  if (!j.ok) { state.outlineFor = null; CourseMap.setOutline(null, `コース図を作れません（${j.error}）`); return; }
  state.outlineData = j.outline;
  renderOutlineControls();
  if (!$('outline').checked) { CourseMap.setOutline(null); return; }
  CourseMap.setOutline(j.outline, j.outline.complete ? null : 'コース図：読めなかった地図・写真があります（ネットにつながると作り直します）');
  if (!j.outline.complete) state.outlineFor = null;   // 次に描くときに頼み直す
}

function showVideo(n) {
  $('vbox').hidden = !n;
  $('vbar').hidden = !n;
  $('vplay').disabled = !n;
  $('videoEmpty').hidden = !!n;
  $('videoEmpty').textContent = state.picked.size && !n
    ? '選んだ周に動画がありません（動画が入っているのは、書き出しのときに動画を添えた走行だけです）'
    : '選んだ周に動画があれば、ここに2周を並べます（枠が横長なら左右、縦長なら上下）。グラフやコース図のカーソルに合わせて動きます。';
  if (!n && state.picked.size) { const note = noVideoNote([...state.picked]); if (note) $('videoEmpty').append(note); }
}

// ---------------------------------------------------------------- 計算チャンネル
let checkTimer = 0, checkReq = 0;

async function loadFormulas() {
  try {
    const j = await api('formulas');
    if (j.ok) { state.formulas = j.formulas; state.help = j.help; }
  } catch (e) { /* 無くても動く */ }
}

function insertAtCursor(text) {
  const ta = $('calcexpr');
  const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a;
  ta.value = ta.value.slice(0, a) + text + ta.value.slice(b);
  ta.focus();
  ta.selectionStart = ta.selectionEnd = a + text.length;
  scheduleCheck();
}

// 式に書くときの名前（記号や空白がある・関数と同じ名前なら [名前]）
function refName(n) {
  const fn = state.help && state.help.funcs.some((f) => f.name === n.toLowerCase());
  return /^[^\W\d][\w.]*$/u.test(n) && !fn ? n : `[${n}]`;
}

function renderCalcHelp() {
  const box = $('calchelp');
  box.textContent = '';
  const names = new Set();
  for (const s of state.sessions) for (const c of s.channels) names.add(c.name);
  for (const f of state.formulas) if (f.name !== state.editing) names.add(f.name);
  const chips = (list) => el('div', { class: 'chips' }, ...list);
  box.append(el('div', { class: 'helpsec' }, 'チャンネル'),
    chips([...names].map((n) => el('button', { type: 'button', class: 'chip', onclick: () => insertAtCursor(refName(n)) }, n))));
  if (state.help) {
    box.append(el('div', { class: 'helpsec' }, '関数'),
      chips(state.help.funcs.map((f) => el('button', { type: 'button', class: 'chip', title: f.text, onclick: () => insertAtCursor(f.name + '(') }, f.name))),
      el('div', { class: 'helpsec' }, '定数'),
      chips(state.help.consts.map((c) => el('button', { type: 'button', class: 'chip', title: c.text, onclick: () => insertAtCursor(c.name) }, c.name))));
  }
  box.append(el('p', { class: 'note' }, '四則 + - * / %（余り） ^（べき）、比較 < <= > >= == !=（成り立てば1）、and or not。記号や空白のある名前は [名前]。integ・deriv・smooth・time は周ごとに計算し、integ は周の頭で0から始まる。関数の上にマウスを置くと説明が出る'));
}

function openCalc(name) {
  const f = state.formulas.find((x) => x.name === name);
  state.editing = f ? f.name : null;
  $('calctitle').textContent = f ? `計算チャンネル「${f.name}」を直す` : '計算チャンネルを作る';
  $('calcname').value = f ? f.name : '';
  $('calcunit').value = f ? f.unit : '';
  $('calcexpr').value = f ? f.expr : '';
  $('calcdel').hidden = !f;
  $('calcmsg').textContent = ''; $('calcmsg').className = 'calcmsg';
  renderCalcHelp();
  $('calcdlg').showModal();
  (f ? $('calcexpr') : $('calcname')).focus();
  if (f) scheduleCheck();
}

function scheduleCheck() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(checkCalc, 250);
}

function fmtNum(v) { return v === null ? '—' : Math.abs(v) >= 1000 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toPrecision(3); }

async function checkCalc() {
  const expr = $('calcexpr').value, msg = $('calcmsg');
  if (!expr.trim()) { msg.textContent = ''; msg.className = 'calcmsg'; return; }
  const req = ++checkReq;
  let j;
  try { j = await api('formulas/check', { expr, name: state.editing }); } catch (e) { return; }
  if (req !== checkReq) return;
  if (!j.ok) {
    const has = j.pos !== null && j.pos !== undefined;
    msg.textContent = (has ? `${j.pos + 1}文字目：` : '') + j.error;
    msg.className = 'calcmsg ng';
    return;
  }
  const p = j.preview;
  msg.className = 'calcmsg ok';
  msg.textContent = p
    ? `読めました。試しに「${p.title}」の全体で計算：${fmtNum(p.min)} 〜 ${fmtNum(p.max)}（値のある所 ${Math.round(p.valid * 100)}%）`
    : '読めました（走行を開くと、試しに計算した値の幅を出します）';
}

async function saveCalc() {
  const name = $('calcname').value.trim(), old = state.editing;
  if (!name) { $('calcmsg').textContent = '名前を入れてください'; $('calcmsg').className = 'calcmsg ng'; return; }
  let j;
  try { j = await api('formulas/save', { name, unit: $('calcunit').value, expr: $('calcexpr').value, old }); }
  catch (e) { status('裏の処理とつながっていません', 'ng'); return; }
  if (!j.ok) {
    const has = j.pos !== null && j.pos !== undefined;
    $('calcmsg').textContent = (has ? `${j.pos + 1}文字目：` : '') + j.error; $('calcmsg').className = 'calcmsg ng'; return;
  }
  state.formulas = j.formulas;
  let list = (state.channels || []).map((n) => (n === old ? name : n));
  if (!list.includes(name) && list.length < 12) list = [...list, name];     // 作った計算チャンネルはすぐ出す
  setChannels(list);
  $('calcdlg').close();
  status(`計算チャンネル「${name}」を保存しました`, 'ok');
  renderPicked();
}

async function deleteCalc() {
  const name = state.editing;
  if (!name || !confirm(`計算チャンネル「${name}」を消しますか？`)) return;
  let j;
  try { j = await api('formulas/delete', { name }); } catch (e) { status('裏の処理とつながっていません', 'ng'); return; }
  if (!j.ok) { $('calcmsg').textContent = j.error; $('calcmsg').className = 'calcmsg ng'; return; }
  state.formulas = j.formulas;
  setChannels((state.channels || []).filter((n) => n !== name));
  $('calcdlg').close();
  status(`計算チャンネル「${name}」を消しました`, 'ok');
  renderPicked();
}

// ---------------------------------------------------------------- コースの線の版
// 線はコースごと。いま見ている基準の周の走行のコースについて、版を選ぶ・直す・残す・消す
// ロガー（EcoLogger）の PC のコースの設定（SP-10-45）。走行のコースの名前（設定の name）で探す
const LOGGER_OPT = '\u0000logger';
async function loadLoggerCourses() {
  try { const j = await api('courses'); state.logger = j.ok ? j : null; } catch (e) { state.logger = null; }
}
function loggerCourse(s) {
  const list = ((state.logger && state.logger.courses) || []).filter((c) => !c.error);
  return s && s.course ? list.find((c) => c.name === s.course) || list.find((c) => c.id === s.course) || null : null;
}

// コースだけ開く（SP-10-46）：走行を開かずに、ロガーのコースの設定のコースを航空写真の上に出し、線とコース図を走る前に用意する。
// 基準の走行の代わりに、コースだけの「走行のようなもの」（courseOnly: true）を state.refSession に置く
function renderCoursePick() {
  const sel = $('coursepick'), list = ((state.logger && state.logger.courses) || []).filter((c) => !c.error);
  sel.textContent = '';
  sel.append(el('option', { value: '' }, state.logger && state.logger.dir ? 'コースだけ開く' : 'コースだけ開く（ロガーの設定が見つかりません）'));
  for (const c of list) sel.append(el('option', { value: c.id }, `${c.name}（${c.id}）`));
  if (state.logger && state.logger.dir) sel.append(el('option', { value: NEW_COURSE }, '新しいコースを作る…'));
  sel.value = state.courseOnly ? state.courseOnly.id : '';
  $('courseclose').hidden = !state.courseOnly;
}

// 新しいコースを作る（SP-10-47）：まだロガーのコースの設定が無いコース（初めて行くサーキット）の設定を、Googleマップの座標から作る。
// 中身はEcoLoggerの線の画面が新しいコースを作るときと同じで、線は仮の場所・向き。作ったらそのコースを開いて線を置き直す
const NEW_COURSE = '__new__';
let newCourseThen = null;
function openNewCourse(pre = {}, then = null) {
  if (!(state.logger && state.logger.dir)) { status(state.logger ? state.logger.where : '裏の処理とつながっていません', 'ng'); return; }
  $('ncname').value = pre.name || ''; $('ncid').value = ''; $('ncplace').value = pre.place || '';
  $('ncmsg').textContent = ''; $('ncmsg').className = 'calcmsg';
  newCourseThen = then;
  $('newcoursedlg').showModal();
  (pre.name ? $('ncid') : $('ncname')).focus();
}

async function saveNewCourse() {
  const body = { name: $('ncname').value.trim(), id: $('ncid').value.trim(), place: $('ncplace').value.trim() };
  const msg = (t) => { $('ncmsg').textContent = t; $('ncmsg').className = 'calcmsg ng'; };
  if (!body.name) { msg('コースの名前を入れてください'); $('ncname').focus(); return; }
  if (!body.id) { msg('設定の名前（英小文字。例：fuji）を入れてください'); $('ncid').focus(); return; }
  if (!body.place) { msg('だいたいの場所を貼ってください（Googleマップでコースの上を右クリックして出る数）'); $('ncplace').focus(); return; }
  let j;
  try { j = await api('courses/create', body); } catch (e) { msg('裏の処理とつながっていません'); return; }
  if (!j.ok) { msg(j.error); return; }
  $('newcoursedlg').close();
  await loadLoggerCourses();
  renderCoursePick();
  const then = newCourseThen;
  newCourseThen = null;
  if (then) { then(j); return; }
  await openCourse(j.id);
  if (state.courseOnly && state.courseOnly.id === j.id) {
    startEdit();
    status(`コース「${j.name}」（${j.id}.json）を作りました。航空写真でコントロールラインの所を押して線を置き、向きを走る向きに合わせて「コースの設定に保存…」か「本体へ入れる…」を押してください`, 'ok');
  }
}

function courseSession(c) {
  return { id: 'course:' + c.id, courseOnly: true, setting: c.id, course: c.name, line: c.line, sectors: c.sectors, start: c.start || null, goal: c.goal || null,
           line_name: null, line_names: [], splits: [], split_names: [] };
}

async function openCourse(id) {
  if (state.draft || state.secdraft || (state.outedit && OutlineEditor.dirty())) {
    status('線・区間・コース図を直している途中です（保存するか、やめてから開いてください）', 'ng'); renderCoursePick(); return;
  }
  await loadLoggerCourses();
  const c = ((state.logger && state.logger.courses) || []).find((x) => x.id === id && !x.error);
  if (!c) { status('そのコースの設定が読めません', 'ng'); renderCoursePick(); return; }
  if (state.outedit) stopOutlineEdit();
  state.courseOnly = { id: c.id, name: c.name, line: c.line, sectors: c.sectors, start: c.start || null, goal: c.goal || null };
  state.picked.clear();                  // 走行の周の線は描かない（周の選びは外すだけ）
  $('photo').checked = true; $('outline').checked = true;
  render();
  status(`コース「${c.name}」を開きました。線は「線を直す」→「本体へ入れる…」（保存だけなら「コースの設定に保存…」）、コース図は「コース図を直す」の「真ん中から作る」・「なぞる」・「点で直す」で用意できます`, 'ok');
}

function closeCourse() {
  if ((state.outedit && OutlineEditor.dirty()) && !confirm('直したコース図を保存せずに閉じますか？')) return;
  if (state.outedit) stopOutlineEdit();
  if (state.draft && state.draft.courseOnly) state.draft = null;
  state.courseOnly = null;
  render();
}

function showCourseOnly() {
  const c = state.courseOnly;
  $('mapEmpty').hidden = true;
  state.refSession = courseSession(c);
  if (!(state.overlay && state.overlay.courseOnly === c.id)) {
    state.overlay = { origin: [c.line.lat, c.line.lon], laps: [], distance: false, courseOnly: c.id };
    CourseMap.show(state.overlay, false);
  } else CourseMap.redraw();
  renderLineControls();
  renderCoursePick();
  loadOutline();
}

function renderLineControls() {
  const s = state.refSession, sel = $('linesel');
  sel.textContent = '';
  sel.disabled = $('editline').disabled = !s || !s.course || !state.overlay || !state.overlay.origin || !!state.outedit;
  $('delline').hidden = !s || !s.line_name || !!state.draft;
  if (!s) return;
  if (s.courseOnly) {                    // コースだけ：線はロガーの設定の線だけ
    sel.append(el('option', { value: '' }, `ロガーの設定の線（${s.setting}.json）`));
    sel.disabled = true;
    return;
  }
  sel.append(el('option', { value: '' }, '書き出しの線（ロガーと同じ）'));
  for (const n of s.line_names) sel.append(el('option', { value: n }, n));
  const lc = loggerCourse(s);
  if (lc) sel.append(el('option', { value: LOGGER_OPT }, `ロガーの設定から読む（${lc.id}.json・${lc.mtime}）`));
  sel.value = s.line_name || '';
}

// ロガーの設定の線を、線の版「ロガーの設定 月/日 時:分」（ファイルの時刻）として残して使う
async function importLogger() {
  const s = state.refSession;
  await loadLoggerCourses();
  const lc = loggerCourse(s);
  if (!s || !lc) { status('このコースのロガーのコースの設定が見つかりません', 'ng'); renderLineControls(); return; }
  const m = lc.mtime, name = `ロガーの設定 ${m.slice(5, 7)}/${m.slice(8, 10)} ${m.slice(11)}`;
  try {
    const j = await api('courses/import', { id: lc.id, course: s.course, name });
    if (j.rev !== undefined) state.rev = j.rev;
    if (!j.ok) { status(j.error, 'ng'); renderLineControls(); return; }
    const byId = new Map(j.sessions.map((x) => [x.id, x]));
    state.sessions = state.sessions.map((x) => byId.get(x.id) || x);
    status(`ロガーの設定 ${lc.id}.json の線を、線の版「${name}」として読み、周を切り直しました`, 'ok');
    render();
  } catch (e) { status('裏の処理とつながっていません', 'ng'); }
}

// 直している線を、ロガーのコースの設定へ書き戻す（変わる所を見せて確かめてから）
async function toLogger() {
  const d = state.draft;
  if (!d) return;
  await loadLoggerCourses();
  const lc = loggerCourse(state.refSession);
  if (!lc) {
    if (!(state.logger && state.logger.dir)) { status(state.logger ? state.logger.where : '裏の処理とつながっていません', 'ng'); return; }
    // 走行のコースの設定がまだ無い：その名前で作ってから渡す
    openNewCourse({ name: state.refSession.course, place: `${d.line.lat.toFixed(7)}, ${d.line.lon.toFixed(7)}` }, () => toLogger());
    return;
  }
  const body = { id: lc.id, line: d.line, sectors: d.sectors, start: d.start, goal: d.goal };
  try {
    let j = await api('courses/plan', body);
    if (!j.ok) { status(j.error, 'ng'); return; }
    if (j.same) { status(j.changes[0], 'ok'); return; }
    if (!confirm(`ロガーのコースの設定 ${j.id}.json（${j.name}）の線を書き換えます。\n\n${j.changes.join('\n')}\n\n${j.notes.join('\n')}`)) return;
    j = await api('courses/save', body);
    if (!j.ok) { status(j.error, 'ng'); return; }
    await loadLoggerCourses();
    if (d.courseOnly && state.courseOnly) {        // コースだけ：書き戻した線をそのまま出す
      const c = state.logger.courses.find((x) => x.id === j.id && !x.error);
      if (c) Object.assign(state.courseOnly, { line: c.line, sectors: c.sectors, start: c.start || null, goal: c.goal || null });
      state.draft = null;
      renderDraft();
      showCourseOnly();
    } else if (state.draft) renderDraft();        // 作って保存したあとは、ボタンを「コースの設定に保存」に戻す
    renderLineControls();
    status(`ロガーの設定 ${j.id}.json の線を書き換えました（${j.changes.join('・')}）。本体の線はまだ変わっていません（入れるときは「本体へ入れる…」）`, 'ok');
  } catch (e) { status('裏の処理とつながっていません', 'ng'); }
}

function mapLines() {
  const dr = state.draft;
  if (dr) return { line: dr.line, sectors: dr.sectors, start: dr.start, goal: dr.goal, splits: [], selected: dr.selected, selLine: draftGate(dr), draft: true };
  const d = state.secdraft;
  if (d && state.refSession) {
    return { line: state.refSession.line, sectors: state.refSession.sectors, selected: null, draft: false, splitEdit: true, splitSel: d.sel,
             splits: d.items.map((x) => x.line), splitLabels: d.items.map((x, i) => splitLabel(i, x.name)) };
  }
  const s = state.refSession;
  return s ? { line: s.line, sectors: s.sectors, start: s.courseOnly ? s.start : null, goal: s.courseOnly ? s.goal : null,
               splits: state.mode === 'app' ? s.splits || [] : [], selected: null, draft: false,
               splitLabels: (s.splits || []).map((_, i) => splitLabel(i, (s.split_names || [])[i + 1])) } : null;
}

function renderDraft() {
  const d = state.draft, box = $('lineedit');
  box.hidden = !d;
  document.querySelector('.map').classList.toggle('editing', !!d);
  $('editline').disabled = !!d || $('linesel').disabled;
  $('delline').hidden = true;
  renderOutlineControls();
  if (!d) { CourseMap.redraw(); renderLineControls(); return; }
  const t = $('linetarget');
  t.textContent = '';
  t.append(el('option', { value: '0' }, 'コントロールライン'));
  if (d.start) t.append(el('option', { value: 'st' }, 'スタートの線'));
  if (d.goal) t.append(el('option', { value: 'go' }, 'ゴールの線'));
  d.sectors.forEach((_, i) => t.append(el('option', { value: String(i + 1) }, `セクターの線 ${i + 1}（S${i + 1}｜S${i + 2}）`)));
  t.value = String(d.selected);
  const cur = draftGate(d);
  $('linewidth').value = cur ? cur.width_m : '';
  $('linebearing').value = cur ? cur.bearing : '';
  $('linename').hidden = $('saveline').hidden = !!d.courseOnly;   // コースだけ：線はロガーの設定へ渡すだけ（線の版は走行を開いてから）
  const lc = loggerCourse(state.refSession);
  $('tologger').disabled = !(state.logger && state.logger.dir);       // 設定がまだ無いコースは、作ってから渡す（SP-10-47）
  $('tologger').textContent = lc || !state.logger ? 'コースの設定に保存…' : 'コースの設定を作って保存…';
  $('toputdevice').disabled = !(state.logger && state.logger.dir);
  $('addstart').hidden = !!d.start; $('addgoal').hidden = !!d.goal;
  $('delsector').disabled = d.selected === 0;
  CourseMap.redraw();
}

function startEdit() {
  const s = state.refSession;
  if (!s) return;
  if (state.secdraft) { status('区間を直している間は、線を直せません（区間の「保存」か「やめる」を先に）', 'ng'); return; }
  const copy = (x) => (x ? { ...x } : null);
  const ends = s.courseOnly ? s : loggerCourse(s) || {};     // スタート／ゴールの線はコースの設定のもの（走行の書き出しには無い）
  state.draft = { course: s.course, line: copy(s.line) || { lat: 0, lon: 0, bearing: 0, width_m: 30 },
                  sectors: (s.sectors || []).map(copy), start: copy(ends.start), goal: copy(ends.goal), selected: 0, courseOnly: !!s.courseOnly };
  $('linename').value = s.line_name || '';
  renderDraft();
}

function placeLine(p) {
  const d = state.draft;
  if (!d) return;
  const prev = draftGate(d);
  const width = (prev || {}).width_m || 30;
  const bearing = p.bearing === null || p.bearing === undefined ? (prev ? prev.bearing : 0) : p.bearing;   // 走行が無ければ向きはそのまま
  const line = { lat: +p.lat.toFixed(8), lon: +p.lon.toFixed(8), bearing: +bearing.toFixed(1), width_m: width };
  setDraftGate(d, line);
  renderDraft();
}

// 直している線のうち選んでいる1本（selected：0＝コントロールライン、1〜＝セクターの線、'st'・'go'＝スタート・ゴール。SP-14-4）
function draftGate(d, k = d.selected) { return k === 'st' ? d.start : k === 'go' ? d.goal : k === 0 ? d.line : d.sectors[k - 1]; }
function setDraftGate(d, line, k = d.selected) {
  if (k === 'st') d.start = line; else if (k === 'go') d.goal = line; else if (k === 0) d.line = line; else d.sectors[k - 1] = line;
}

// ---------------------------------------------------------------- 本体へ入れる（SP-14-4、SPEC.md 7-8）
// コースの設定に保存してから、PCのEcoLoggerアプリに入れてもらう（解析アプリは本体とつながない）。
// 入れる前に、設定と本体の変わる所を見せる。LTEのときと、レーシングスピード以上で走っているときは4桁の数字で確かめる（EcoLoggerの決まりのまま）
let putPlan = null;
async function putDevice() {
  const d = state.draft;
  if (!d) return;
  await loadLoggerCourses();
  const lc = loggerCourse(state.refSession);
  if (!lc) {
    if (!(state.logger && state.logger.dir)) { status(state.logger ? state.logger.where : '裏の処理とつながっていません', 'ng'); return; }
    openNewCourse({ name: state.refSession.course, place: `${d.line.lat.toFixed(7)}, ${d.line.lon.toFixed(7)}` }, () => putDevice());
    return;
  }
  const body = { id: lc.id, line: d.line, sectors: d.sectors, start: d.start, goal: d.goal };
  status('PCのEcoLoggerアプリに、本体のいまの線を聞いています（EcoLoggerが開いていなければ起こします）…');
  let j;
  try { j = await api('logger/put_plan', body); } catch (e) { status('裏の処理とつながっていません', 'ng'); return; }
  if (!j.ok) { status(j.error, 'ng'); return; }
  status('');
  const dev = j.device, box = $('putbody');
  box.textContent = '';
  if (dev.problems) {
    box.append(el('p', {}, '入れられません。線の形がおかしい所があります。'), el('ul', {}, ...dev.problems.map((x) => el('li', {}, x))));
    putPlan = null;
  } else {
    box.append(el('p', {}, el('b', {}, dev.title)), el('ul', {}, ...dev.changes.map((x) => el('li', {}, x))),
      ...dev.notes.map((x) => el('p', { class: 'note' }, x)),
      el('p', {}, `コースの設定 ${j.file.id}.json：` + (j.file.same ? 'もう同じ線です（書き換えません）' : j.file.changes.join('・') + '（入れる前に保存します。前のファイルは控えます）')));
    putPlan = { body, code: dev.need_code ? String(1000 + Math.floor(Math.random() * 9000)) : '' };
  }
  $('putcoderow').hidden = !(putPlan && putPlan.code);
  $('putcode').textContent = putPlan ? putPlan.code : '';
  $('putinput').value = ''; $('putmsg').textContent = ''; $('putmsg').className = 'calcmsg';
  $('putgo').disabled = !putPlan; $('putgo').hidden = !putPlan;
  $('putgo').textContent = dev.direct ? '本体へ入れる' : 'LTEで送る';
  $('putdlg').showModal();
  if (putPlan && putPlan.code) $('putinput').focus();
}

async function putGo() {
  const p = putPlan, msg = (t, k) => { $('putmsg').textContent = t; $('putmsg').className = 'calcmsg' + (k ? ' ' + k : ''); };
  if (!p) return;
  if (p.code && $('putinput').value.trim() !== p.code) { msg('数字が違います。上の4桁をそのまま入れてください。', 'ng'); return; }
  $('putgo').disabled = true;
  let j;
  try { j = await api('logger/put', { ...p.body, confirmed: !!p.code }); } catch (e) { msg('裏の処理とつながっていません', 'ng'); $('putgo').disabled = false; return; }
  if (!j.ok) { msg(j.error, 'ng'); $('putgo').disabled = false; return; }
  putPlan = null;
  await loadLoggerCourses();
  // 入れ終わるまで、EcoLoggerの操作の結果を見る（本体から読み直した値が返る）
  const t0 = Date.now();
  let op = null;
  while (Date.now() - t0 < 90000) {
    await new Promise((r) => setTimeout(r, 1000));
    try { const o = await api('logger/op', {}); op = o.ok ? o.op : null; } catch (e) { op = null; }
    if (op && op.kind === 'line' && op.running) msg(`${op.name}：${op.via}で送りました。返事を待っています…（${Math.round(Date.now() / 1000 - op.started)}秒／最大${op.seconds}秒）`);
    if (op && op.kind === 'line' && !op.running && op.ended * 1000 >= t0 - 2000) break;
  }
  if (!(op && op.kind === 'line' && !op.running)) { msg('EcoLoggerの返事が分かりません。EcoLoggerの「いまの様子」で本体の線を確かめてください。', 'ng'); return; }
  $('putdlg').close();
  const d = state.draft;
  if (op.ok && d && d.courseOnly && state.courseOnly) {
    const c = state.logger.courses.find((x) => x.id === p.body.id && !x.error);
    if (c) Object.assign(state.courseOnly, { line: c.line, sectors: c.sectors, start: c.start || null, goal: c.goal || null });
    state.draft = null; renderDraft(); showCourseOnly();
  }
  message(`${op.ok ? '本体へ入れました' : '入れられませんでした'}：${op.name}（${op.via}）`, op.lines);
  status(op.ok ? `本体へ入れて、コースの設定 ${p.body.id}.json にも保存しました` : '本体へは入っていません（コースの設定には保存しました）', op.ok ? 'ok' : 'ng');
}

// 車のいまの位置と向きに、選んでいる線を置く（EcoLoggerが本体から読む）
async function carHere() {
  const d = state.draft;
  if (!d) return;
  status('PCのEcoLoggerアプリに、車のいまの位置を聞いています…');
  let j;
  try { j = await api('logger/car_here', {}); } catch (e) { status('裏の処理とつながっていません', 'ng'); return; }
  if (!j.ok) { status(j.error, 'ng'); return; }
  const prev = draftGate(d) || {}, moving = j.yaw !== null && j.speed_kmh !== null && j.speed_kmh >= 5;
  setDraftGate(d, { lat: +j.lat.toFixed(8), lon: +j.lon.toFixed(8), bearing: moving ? +(Math.round(j.yaw * 2) / 2 % 360).toFixed(1) : (prev.bearing ?? 0),
                    width_m: prev.width_m || 30 });
  renderDraft();
  status(`車のいまの位置に置きました${j.hacc_m !== null ? `（測位の誤差 約${j.hacc_m.toFixed(1)} m）` : ''}。${moving ? '向きは車の進む向きです' : '止まっているので、向きは前のままです'}`, 'ok');
}

async function lineRequest(action, body) {
  try {
    const j = await api('lines/' + action, body);
    if (j.rev !== undefined) state.rev = j.rev;
    if (!j.ok) { status(j.error, 'ng'); return false; }
    const byId = new Map(j.sessions.map((x) => [x.id, x]));
    state.sessions = state.sessions.map((x) => byId.get(x.id) || x);
    status((action === 'save' ? `線の版「${body.name}」を保存し、周を切り直しました` : '線を切り替え、周を切り直しました') +
      '（動画の位置も新しい周の頭に合わせ直しました）', 'ok');
    render();
    return true;
  } catch (e) { status('裏の処理とつながっていません', 'ng'); return false; }
}

// ---------------------------------------------------------------- 開く・閉じる
async function openPath(path) {
  status('読み込んでいます…');
  message(null);
  try {
    const j = await api('open', { path });
    if (j.rev !== undefined) state.rev = j.rev;
    if (!j.ok) { status('開けませんでした', 'ng'); message(j.error, j.problems); return; }
    try { state.sessions = (await api('sessions')).sessions || []; }        // 同じコースの理論ベストなどを読み直す
    catch (e) { if (!state.sessions.some((s) => s.id === j.session.id)) state.sessions.push(j.session); }
    status(`開きました：${j.session.title}`, 'ok');
    render();
    loadRecent();
  } catch (e) {
    status('裏の処理とつながっていません', 'ng');
  }
}

// 選ぶ窓では Ctrl・Shift を押しながら複数の走行を選べる（SP-10-54）。選んだ順に1本ずつ開く
async function pickAndOpen() {
  const btn = $('open');
  btn.disabled = true;
  try {
    const j = await api('pick', {});
    const paths = j.ok ? (j.paths || (j.path ? [j.path] : [])) : [];
    await openMany(paths);
  } catch (e) {
    status('裏の処理とつながっていません', 'ng');
  } finally {
    btn.disabled = false;
  }
}

async function openMany(paths) {
  for (let i = 0; i < paths.length; i++) {
    if (paths.length > 1) status(`読み込んでいます…（${paths.length}本のうち${i + 1}本目）`);
    await openPath(paths[i]);
  }
  if (paths.length > 1) status(`${paths.length}本の走行を開きました`, 'ok');
}

// ---------------------------------------------------------------- 前回の続き
// 開いている走行と選んでいる周を、変わるたびに裏へ覚えさせる（何も開いていないときは、前の分を残す）。
// 次に開いたとき「続きから」で、同じ走行を開き直して同じ周を選ぶ
const baseName = (p) => p.split(/[\\/]/).pop().replace(/\.ecorun$/i, '');
let lastTimer = 0;
function saveLast() {
  if (state.resuming || !state.sessions.length) return;
  clearTimeout(lastTimer);
  lastTimer = setTimeout(async () => {
    const byId = new Map(state.sessions.map((s) => [s.id, s.path]));
    const laps = [...state.picked].map((k) => { const i = k.lastIndexOf(':'), n = k.slice(i + 1); return [byId.get(k.slice(0, i)), n === BEST ? n : Number(n)]; })
      .filter(([p, n]) => p && (Number.isInteger(n) || n === BEST));
    state.last = { paths: state.sessions.map((s) => s.path), laps };
    renderResume();
    try { await api('last', state.last); } catch (e) { /* 覚えられなくてもよい */ }
  }, 400);
}

function renderResume() {
  const last = state.last || { paths: [], laps: [] };
  const todo = last.paths.filter((p) => !state.sessions.some((s) => s.path === p));
  const b = $('resume');
  b.hidden = !todo.length || !!state.resuming;
  $('open').textContent = b.hidden ? '走行を開く…' : '別の走行…';
  if (b.hidden) return;
  const names = last.paths.map(baseName);
  b.textContent = `続きから：${names[0]}${names.length > 1 ? ` ほか${names.length - 1}` : ''}`;
  b.title = `前回開いていた走行を開き直し、選んでいた周（${last.laps.length}周）を選びます\n${last.paths.join('\n')}`;
}

async function loadLast() {
  try { const j = await api('last'); state.last = j.last || null; } catch (e) { state.last = null; }
  renderResume();
}

async function resume() {
  const last = state.last;
  if (!last || !last.paths.length) return;
  state.resuming = true;            // 開き直している途中の形を、前回の分として覚えないように
  renderResume();
  try {
    for (const p of last.paths) if (!state.sessions.some((s) => s.path === p)) await openPath(p);
    for (const [p, n] of last.laps) {
      const s = state.sessions.find((x) => x.path === p);
      if (s && state.picked.size < MAX_PICK && (n === BEST ? bestOf(`${s.id}:${n}`) : lapsOf(s).some((x) => x.lap === n))) state.picked.add(`${s.id}:${n}`);
    }
  } finally {
    state.resuming = false;
  }
  render();
  if (state.sessions.length) status(`前回の続きを開きました（走行 ${last.paths.filter((p) => state.sessions.some((s) => s.path === p)).length}・周 ${state.picked.size}）`, 'ok');
}

async function closeSession(id) {
  try { const j = await api('close', { id }); if (j.rev !== undefined) state.rev = j.rev; } catch (e) { /* 画面からは消す */ }
  state.sessions = state.sessions.filter((s) => s.id !== id);
  for (const k of [...state.picked]) if (k.startsWith(id + ':')) { state.picked.delete(k); state.colors.delete(k); }
  render();
}

// ロガーの走行（SP-14-5）：EcoLoggerで回収した走行。走った日ごとに、時刻・長さ・コース・周回・動画
// 動画（SP-10-51）：「動画も」を入れて選ぶか、開いた走行の「動画を入れる」で、EcoLoggerに動画つきで書き出してもらう（<id>_video.ecorun）
let loggerRuns = [];
const VIDEO_MB_PER_MIN = 76;      // EcoLoggerの見積もりと同じ（analysis_open.VIDEO_MB_PER_MIN。作手12/5は137分で11 GB）
const videoGB = (r) => (r.video_minutes || 0) * VIDEO_MB_PER_MIN / 1000;
const samePath = (a, b) => !!a && !!b && a.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() === b.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
let loggerRunsSig = '';
let pendingVideo = null;          // 動画つきの書き出しを待っている走行：{run, old}（old は差し替える、開いている動画なしの走行）

// 一覧は MoTeC i2 Pro のように、チェックを付けて（もう一度押すと外れる）まとめて開く（SP-10-54）
const lrChecked = new Set();      // チェックを付けた走行の id（一覧を読み直しても残す）
let lrLast = null;                // 最後に押した行（Shift で間をまとめて付ける・外す）
const lrIsOpen = (r) => state.sessions.some((s) => samePath(s.path, r.ecorun) || samePath(s.path, r.ecorun_video));

async function loadLoggerRuns() {
  let j;
  try { j = await api('logger_runs'); } catch (e) { return; }
  loggerRuns = j.runs || [];
  renderLoggerRuns();
  const sig = JSON.stringify(loggerRuns.map((r) => [r.id, r.ecorun, r.ecorun_video, r.video]));
  if (sig !== loggerRunsSig) { loggerRunsSig = sig; if (state.sessions.length) renderTable(); }    // 周の表の「動画を入れる」を出し直す（変わったときだけ）
}

function renderLoggerRuns() {
  const list = $('lrlist'), shown = loggerRuns.filter((x) => (x.minutes || 0) >= 3);
  for (const id of [...lrChecked]) { const r = shown.find((x) => x.id === id); if (!r || lrIsOpen(r)) lrChecked.delete(id); }
  const scroll = list.scrollTop;
  list.textContent = '';
  if (!shown.length) list.append(el('div', { class: 'lrempty' }, 'まだありません（EcoLoggerで回収した走行がここに並びます）'));
  const t = (s) => new Date(s * 1000).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  let day = null;
  for (const r of shown) {
    if (r.day !== day) { day = r.day; list.append(el('div', { class: 'lrday' }, (day || '').replace(/-/g, '/'))); }
    const video = r.video === 'all' ? '・動画' : r.video === 'part' ? '・動画は一部' : '';
    const label = `${t(r.start)}〜${t(r.end)}（${Math.round(r.minutes)}分）${r.course_name ? '・' + r.course_name : ''}${r.laps ? `・${r.laps}周` : ''}${video}`;
    const open = lrIsOpen(r), on = lrChecked.has(r.id);
    const cb = el('input', { type: 'checkbox', disabled: open || null });
    cb.checked = open || on;
    const row = el('label', { class: `lrrow${on ? ' on' : ''}${open ? ' open' : ''}`, 'data-id': r.id,
      title: open ? 'もう開いています' : `押すとチェックを付ける・外す。ダブルクリックでこの1本だけを開きます${r.ecorun || r.ecorun_video ? '' : '\n（解析用の書き出しがまだなので、開くときにEcoLoggerが書き出します）'}` },
    cb, el('span', {}, label), open ? el('span', { class: 'tag' }, '開いています') : (r.ecorun || r.ecorun_video ? null : el('span', { class: 'tag' }, '書き出しがまだ')));
    if (!open) {
      cb.onclick = (e) => lrToggle(r.id, cb.checked, e.shiftKey);
      row.ondblclick = (e) => { e.preventDefault(); lrChecked.clear(); lrChecked.add(r.id); openCheckedRuns(); };
    }
    list.append(row);
  }
  list.scrollTop = scroll;
  renderLrFoot();
}

// チェックを付ける・外す。Shift を押しながらなら、前に押した行からこの行までを同じにする
function lrToggle(id, on, shift) {
  const ids = [...$('lrlist').querySelectorAll('.lrrow:not(.open)')].map((x) => x.dataset.id);
  const a = ids.indexOf(lrLast), b = ids.indexOf(id);
  const pick = shift && a >= 0 && b >= 0 ? ids.slice(Math.min(a, b), Math.max(a, b) + 1) : [id];
  for (const k of pick) { if (on) lrChecked.add(k); else lrChecked.delete(k); }
  lrLast = id;
  for (const row of $('lrlist').querySelectorAll('.lrrow:not(.open)')) {
    const v = lrChecked.has(row.dataset.id);
    row.classList.toggle('on', v); row.querySelector('input').checked = v;
  }
  renderLrFoot();
}

function renderLrFoot() {
  const n = lrChecked.size;
  $('lropen').disabled = !n || !!state.exporting;
  $('lropen').textContent = n ? `${n}本を開く` : '開く';
  $('lrclear').disabled = !n;
  $('lrcount').textContent = n ? `${n}本にチェック` : 'チェックを付けて開く';
  $('lrpick').classList.toggle('has', !!n);
  $('lrsum').textContent = n ? `ロガーの走行（${n}）` : 'ロガーの走行';
}

// チェックを付けた走行を、走った順（古い方から）に1本ずつ開く。書き出しがまだの走行はEcoLoggerに書き出してもらってから
async function openCheckedRuns() {
  const ids = loggerRuns.filter((r) => lrChecked.has(r.id)).sort((a, b) => (a.start || 0) - (b.start || 0)).map((r) => r.id);
  if (!ids.length) return;
  $('lrpick').open = false;
  lrChecked.clear(); lrLast = null;
  renderLrFoot();
  for (let i = 0; i < ids.length; i++) {
    if (ids.length > 1) status(`ロガーの走行を開いています…（${ids.length}本のうち${i + 1}本目）`);
    await openLoggerRun(ids[i]);
  }
  if (ids.length > 1) status(`${ids.length}本の走行を開きました`, 'ok');
  renderLoggerRuns();
}

// 開いている走行に当たるロガーの走行（動画なしの書き出しか動画つきの書き出しのどちらか）
function loggerRunOf(s) {
  return loggerRuns.find((r) => samePath(r.ecorun, s.path) || samePath(r.ecorun_video, s.path)) || null;
}

// 開いた走行の段に出す「動画を入れる」。動画のある走行を動画なしで開いているときだけ
function videoButton(s) {
  if (s.videos) return null;
  const r = loggerRunOf(s);
  if (!r || !r.video || r.video === 'none') return null;
  const ready = !!r.ecorun_video;
  const busy = pendingVideo && pendingVideo.run === r.id;
  const b = el('button', { type: 'button', class: 'small', disabled: busy || null,
    title: ready ? '動画つきの書き出しへ切り替えます（選んでいる周はそのまま）'
      : `EcoLoggerに動画も入れて書き出してもらい、動画つきに切り替えます（約${videoGB(r).toFixed(1)} GB・数分。選んでいる周はそのまま）`,
    onclick: () => openLoggerRun(r.id, true, s.id) },
  busy ? '動画を入れています…' : ready ? '動画つきに切り替える' : `動画を入れる（約${videoGB(r).toFixed(1)} GB）`);
  return b;
}

// 選んだ周のうち動画を出せない周を、走行ごとに「12/05 12:19 の16周は動画なしで開いています」と、その場で直すボタン（SP-10-55）。
// keys：動画の無い周の key。出すものが無ければ null
function noVideoNote(keys) {
  const bySid = new Map();
  for (const k of keys) {
    if (isBestKey(k)) continue;           // つないだ周の動画の無い区間は、凡例の下に出す
    const i = k.lastIndexOf(':'), sid = k.slice(0, i);
    if (!bySid.has(sid)) bySid.set(sid, []);
    bySid.get(sid).push(k.slice(i + 1));
  }
  const box = el('div', { class: 'vnote' });
  for (const [sid, laps] of bySid) {
    const s = state.sessions.find((x) => x.id === sid);
    if (!s) continue;
    const r = loggerRunOf(s), b = videoButton(s);
    const why = s.videos ? 'この周の動画がありません（録画が途切れていた所）'
      : b ? '動画なしで開いています'
        : r && (!r.video || r.video === 'none') ? 'この走行には動画がありません' : '動画の入っていない書き出しです';
    box.append(el('div', { class: 'vnoteline' }, el('span', {}, `${shortWhen(s.t0_utc)} の${laps.sort((a, b) => a - b).join('・')}周は${why}`), b));
  }
  return box.childNodes.length ? box : null;
}

async function openLoggerRun(id, wantVideo = $('runvideo').checked, old = null) {
  const r = loggerRuns.find((x) => x.id === id);
  if (!r) return;
  if (wantVideo && (!r.video || r.video === 'none')) {
    if (old) return;
    status('この走行には動画がありません。動画なしで開きます');
    wantVideo = false;
  }
  // 動画つきの書き出しがもうあれば、「動画も」が無くてもそちらを開く（書き出し済みなので手間も容量も増えない。SP-10-55）
  const have = r.ecorun_video || (wantVideo ? null : r.ecorun);
  if (have) { await openPath(have); if (old) swapSession(old, have); return; }
  if (pendingVideo || (state.exporting)) { status('ほかの走行を書き出している途中です。終わってからもう一度選んでください', 'ng'); return; }
  if (wantVideo) {
    const gb = videoGB(r);
    if (gb >= 1 && !confirm(`この走行の動画（${Math.round(r.video_minutes)}分${r.video === 'part' ? '・一部だけ' : ''}）を写して書き出します。\n` +
      `PCに約${gb.toFixed(1)} GB要り、数分かかります。2回目からはすぐ開きます。\n\n動画も入れて開きますか？`)) return;
    pendingVideo = { run: id, old };
    renderTable();
  }
  state.exporting = true;
  status(`EcoLoggerに、この走行を解析用に${wantVideo ? '動画も入れて' : ''}書き出してもらっています（${wantVideo ? '数分' : '数十秒'}。EcoLoggerが開いていなければ起こします）…`);
  try {
    let j;
    try { j = await api('logger/export', { id, video: wantVideo }); } catch (e) { status('裏の処理とつながっていません', 'ng'); return; }
    if (!j.ok) { status(j.error, 'ng'); return; }
    const t0 = Date.now();
    while (Date.now() - t0 < 1800000) {     // 書き出し終わると、EcoLoggerがこのアプリへ渡してくる（開くのは渡されたとき）
      await new Promise((res) => setTimeout(res, 1500));
      let k = null;
      try { const s = await api('logger/export_state', {}); k = s.ok ? s.ecorun : null; } catch (e) { k = null; }
      if (!k) continue;
      if (k.running) { status(`EcoLoggerが${wantVideo ? '動画も入れて' : ''}書き出しています…（${Math.round((Date.now() - t0) / 1000)}秒）${k.line ? ' ' + k.line : ''}`); continue; }
      if (k.run !== id) continue;
      status(k.ok ? '書き出しました。開いています…' : `書き出せませんでした：${k.error}`, k.ok ? 'ok' : 'ng');
      if (k.ok && old && k.out) {           // 渡されて開いたら、動画なしの走行と差し替える（watch が開いたあとに）
        const t1 = Date.now();
        while (Date.now() - t1 < 30000 && !state.sessions.some((x) => samePath(x.path, k.out))) await new Promise((res) => setTimeout(res, 500));
        swapSession(old, k.out);
      }
      return;
    }
  } finally {
    state.exporting = false;
    pendingVideo = null;
    loadLoggerRuns();
  }
}

// 動画なしで開いていた走行 oldId を、同じ走行の動画つきの書き出し path に差し替える。選んでいた周・色はそのまま移す
function swapSession(oldId, path) {
  const now = state.sessions.find((x) => samePath(x.path, path));
  if (!now || now.id === oldId || !state.sessions.some((x) => x.id === oldId)) return;
  for (const k of [...state.picked]) {
    if (!k.startsWith(oldId + ':')) continue;
    const nk = now.id + k.slice(oldId.length);
    state.picked.add(nk);
    if (state.colors.has(k)) state.colors.set(nk, state.colors.get(k));
    if (state.ref === k) state.ref = nk;
    if (state.focus === k) state.focus = nk;
  }
  closeSession(oldId).then(() => { renderPicked(); status(`動画つきに切り替えました：${now.title}`, 'ok'); });
}

async function loadRecent() {
  const sel = $('recent');
  try {
    const j = await api('recent');
    sel.textContent = '';
    sel.append(el('option', { value: '' }, '最近開いた走行'));
    for (const p of j.recent || []) sel.append(el('option', { value: p, title: p }, p.split(/[\\/]/).pop()));
  } catch (e) { /* つながっていなければ空のまま */ }
}

async function start() {
  try {
    const j = await api('health');
    status(`準備できました（v${j.version}）`, 'ok');
    state.rev = j.rev; state.notice = j.notice ? j.notice.id : 0;
    if (j.mode === 'browser' && j.mode_note) $('modenote').textContent = j.mode_note;
    $('modenote').hidden = !(j.mode === 'browser' && j.mode_note);
    if (j.notice) message(j.notice.text, j.notice.problems);
    await loadFormulas();
    await loadLoggerCourses();
    renderCoursePick();
    const s = await api('sessions');
    state.sessions = s.sessions || [];
    await loadLast();               // 何も開いていないときの案内を「続きから」に合わせるため、先に読む
    render();
    loadRecent(); loadLoggerRuns();
  } catch (e) {
    status('裏の処理とつながっていません', 'ng');
  }
  setInterval(watch, 3000);
}

// 3秒ごとに裏へ知らせる。ほかのアプリ（EcoLoggerアプリなど）から走行が渡されて rev が変わったら、一覧を読み直す。
// ブラウザで開いているときは、この知らせが途絶えると裏が終わる（タブを閉じたら終わる）
async function watch() {
  if (document.activeElement !== $('coursepick')) {     // ロガーのアプリで足した・直したコースを、選ぶ欄に出す（開いている欄は描き直さない）
    const was = JSON.stringify(((state.logger && state.logger.courses) || []).map((c) => [c.id, c.name]));
    await loadLoggerCourses();
    if (JSON.stringify(((state.logger && state.logger.courses) || []).map((c) => [c.id, c.name])) !== was) renderCoursePick();
  }
  let j;
  try { j = await api('health'); } catch (e) { status('裏の処理とつながっていません（アプリを閉じたか、終わった）', 'ng'); return; }
  if (j.notice && j.notice.id !== state.notice) { state.notice = j.notice.id; message(j.notice.text, j.notice.problems); }
  if (j.rev === state.rev) return;
  state.rev = j.rev;
  try {
    const s = await api('sessions');
    const before = new Set(state.sessions.map((x) => x.id));
    state.sessions = s.sessions || [];
    const added = state.sessions.filter((x) => !before.has(x.id));
    for (const k of [...state.picked]) if (!state.sessions.some((x) => k.startsWith(x.id + ':'))) { state.picked.delete(k); state.colors.delete(k); }
    if (added.length) status(`開きました：${added.map((x) => x.title).join('、')}`, 'ok');
    render();
    loadRecent();
  } catch (e) { /* 次の知らせで読み直す */ }
}

// ---------------------------------------------------------------- コース図を直す（outedit.js）
function renderOutlineControls() {
  const o = state.outlineData, e = state.outedit;
  $('editoutline').disabled = !!e || !!state.draft || !o || !$('outline').checked || !state.refSession ||
                              state.outlineFor !== (state.refSession && state.refSession.id) || !CourseMap.ready();
  $('editoutline').textContent = o && o.edited ? 'コース図を直す（直したもの）' : 'コース図を直す';
  $('outedit').hidden = !e;
  document.querySelector('.map').classList.toggle('editing', !!(e || state.draft));
  if (!e) return;
  const t = OutlineEditor.tool();
  for (const b of document.querySelectorAll('#outedit [data-tool]')) b.classList.toggle('on', b.dataset.tool === t);
  $('oehelp').textContent = `${OutlineEditor.TOOLS[t] || ''}　｜　道具は図の上で右ボタンを押したまま引く向きか、1〜9・0・P のキーでも切り替わります（9 はなぞる、P は点で直す、0 は線の種類）。Ctrl+S 保存・Ctrl+Z 戻す・Ctrl+Y やり直す・Esc 押しかけを取り消す`;
  $('oeundo').disabled = !OutlineEditor.canUndo();
  $('oeredo').disabled = !OutlineEditor.canRedo();
  $('oesave').disabled = !OutlineEditor.dirty();
  $('oereset').hidden = !(o && o.edited);
  $('oepit').disabled = !!(state.refSession && state.refSession.courseOnly);   // ピットロードは走行の測位から作る
}

function startOutlineEdit() {
  const s = state.refSession, o = state.outlineData;
  if (!s || !o || state.draft) return;
  if (state.secdraft) { status('区間を直している間は、コース図を直せません（区間の「保存」か「やめる」を先に）', 'ng'); return; }
  OutlineEditor.load(o, CourseMap.toXY, {
    radius: () => { const v = +$('oeradius').value; return isFinite(v) ? Math.min(60, Math.max(0, v)) : 10; },
    zebraW: () => { const v = +$('oezebraw').value; return isFinite(v) && v >= 0.2 && v <= 5 ? v : 1; },
    zebraTaper: () => { const v = +$('oezebrataper').value; return isFinite(v) ? Math.min(20, Math.max(0, v)) : 2; },
    boardText: () => $('oeboard').value.trim().slice(0, 12),
    lineKind: () => $('oekind').value,
    onChange: renderOutlineControls,
    // なぞった線（m）を裏で縁へ吸い付かせる。返す点も m
    snap: async (pts, inside, reach) => {
      let j;
      try { j = await api('outline/snap', { pts: pts.map((q) => CourseMap.toLatLon(q[0], q[1])), inside, reach }); } catch (e) { throw new Error('裏の処理とつながっていません'); }
      if (!j.ok) throw new Error(j.error);
      return { pts: j.pts.map((q) => CourseMap.toXY(q[0], q[1])), found: j.found, shift_m: j.shift_m };
    },
    onTrace: (msg, ok) => { status(msg, ok ? 'ok' : 'ng'); CourseMap.redraw(); },
    onCenter: outlineFromCenter,
  });
  state.outedit = { sid: s.id, origin: state.overlay.origin.slice() };
  CourseMap.setEditor(OutlineEditor);
  renderOutlineControls();
  renderLineControls();
  status(o.edited ? '前に直したコース図を開きました'
    : o.course_only ? 'このコースのコース図はまだありません。「真ん中から作る」（C）でコースの真ん中を1周押すか、「なぞる」「点で直す」で縁を描いて、「保存」（Ctrl+S）を押してください'
    : '自動で作ったコース図を開きました。直したら「保存」（Ctrl+S）を押してください', 'ok');
}

// 真ん中から作る（SP-10-46）：押した点（m）を裏へ送り、作った縁・ゼブラで、直しているコースの縁・ゼブラを入れ替える
async function outlineFromCenter(pts) {
  status('押した点から、縁とゼブラを作っています（初めての所は航空写真・地図を読むので十数秒）…', 'ok');
  let j;
  try { j = await api('outline/center', { pts: pts.map((q) => CourseMap.toLatLon(q[0], q[1])) }); } catch (e) { j = { ok: false, error: '裏の処理とつながっていません' }; }
  if (!state.outedit) return;
  if (!j.ok) { status(`縁を作れません（${j.error}）`, 'ng'); return; }
  const n = OutlineEditor.replaceEdges(j.outline, CourseMap.toXY);
  if (!n) { status('縁が見つかりませんでした（航空写真の上で、コースの真ん中を押し直してください）', 'ng'); return; }
  const w = j.outline.width_m;
  status(`縁を${n}本・ゼブラを${(j.outline.kerbs || []).length}本作りました（押した1周 ${j.outline.length_m} m${w ? `、コースの幅はおよそ ${w[1]} m` : ''}` +
    `${j.outline.complete ? '' : '。読めなかった写真・地図があります'}）。ずれている所は「点で直す」「なぞる」で直し、「保存」してください`, 'ok');
  renderOutlineControls();
  CourseMap.redraw();
}

function stopOutlineEdit() {
  OutlineEditor.stop();
  state.outedit = null;
  CourseMap.setEditor(null);
  renderOutlineControls();
  renderLineControls();
}

async function outlineRequest(action, body) {
  let j;
  try { j = await api('outline/' + action, body); } catch (e) { j = { ok: false, error: '裏の処理とつながっていません' }; }
  if (!j.ok) { status(`コース図を${action === 'save' ? '保存できません' : '戻せません'}（${j.error}）`, 'ng'); return false; }
  state.outlineData = j.outline;
  state.outlineFor = state.refSession && state.refSession.id;
  stopOutlineEdit();
  CourseMap.setOutline(j.outline);
  return true;
}

$('editoutline').onclick = startOutlineEdit;
function setOutlineTool(t) { OutlineEditor.setTool(t); renderOutlineControls(); CourseMap.redraw(); }
for (const b of document.querySelectorAll('#outedit [data-tool]')) b.onclick = () => setOutlineTool(b.dataset.tool);
$('oeundo').onclick = () => { if (OutlineEditor.undo()) CourseMap.redraw(); };
$('oeredo').onclick = () => { if (OutlineEditor.redo()) CourseMap.redraw(); };
$('oecancel').onclick = () => {
  if (OutlineEditor.dirty() && !confirm('直した分を保存せずにやめますか？')) return;
  stopOutlineEdit();
  CourseMap.setOutline(state.outlineData);
};
$('oesave').onclick = async () => {
  const s = state.refSession;
  if (!s || !state.outedit) return;
  if (await outlineRequest('save', { ...outlineBody(s), outline: OutlineEditor.dump(CourseMap.toLatLon) })) status('直したコース図を保存しました（このコースでは次からこちらが出ます）', 'ok');
};
// ピットロードを足す（SP-10-36）：直している途中のコースの縁を裏へ送り、その外を通ったピットの通過から作った線を足す
$('oepit').onclick = async () => {
  const s = state.refSession;
  if (!s || !state.outedit) return;
  const had = OutlineEditor.linesOf('pit').length;
  const replace = had > 0 && confirm(`前からあるピットロードの線が${had}本あります。消して置き換えますか？（キャンセルなら残したまま足します）`);
  const btn = $('oepit');
  btn.disabled = true;
  status('ピットに入って出た通過から、ピットロードを作っています（十数秒かかります）…', 'ok');
  let j;
  try {
    j = await api('outline/pit', { id: s.id, edges: OutlineEditor.linesOf('edge').map((pts) => pts.map((q) => CourseMap.toLatLon(q[0], q[1]))) });
  } catch (e) { j = { ok: false, error: '裏の処理とつながっていません' }; }
  btn.disabled = false;
  if (!state.outedit) return;
  if (!j.ok) { status(`ピットロードを作れません（${j.error}）`, 'ng'); return; }
  const n = OutlineEditor.addLines(j.pit.lines.map((ln) => ln.map((q) => CourseMap.toXY(q[0], q[1]))), 'pit', replace);
  CourseMap.redraw();
  status(`ピットロードの縁を${n}本足しました（ピットを通った${j.pit.passes}回から。写真の境目が見つかった所 ${Math.round(j.pit.found * 100)} %）。` +
         `コースの縁と重なる所は描いていません。よければ「保存」を押してください`, 'ok');
};
$('oereset').onclick = async () => {
  const s = state.refSession;
  if (!s || !confirm('手で直したコース図を消して、自動で作ったものに戻しますか？（消した分は戻せません）')) return;
  if (await outlineRequest('reset', outlineBody(s))) status(s.courseOnly ? '手で直したコース図を消しました' : '自動で作ったコース図に戻しました', 'ok');
};
// ショートカット。Ctrl+S：保存（コース図・線の版・計算チャンネル。画面そのものを保存する窓は出さない）。
// コース図を直しているとき：Ctrl+Z 戻す、Ctrl+Y・Ctrl+Shift+Z やり直す、1〜8 道具（右ボタンのジェスチャーと同じ順）、9 なぞる、P 点で直す（Enter で吸い付かせる・Backspace で最後の点を消す）、0 線の種類、Esc 押しかけを取り消す。
// 字を打つ欄の中では、Ctrl+S のほかはその欄に任せる
document.addEventListener('keydown', (e) => {
  const ctrl = e.ctrlKey || e.metaKey, key = e.key.toLowerCase(), t = e.target;
  const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  if (ctrl && !e.altKey && key === 's') {
    e.preventDefault();
    if ($('calcdlg').open) saveCalc();
    else if (state.outedit) { if (!$('oesave').disabled) $('oesave').click(); }
    else if (state.draft) $('saveline').click();
    else if (state.secdraft && $('secsave') && !$('secsave').disabled) $('secsave').click();
    return;
  }
  if (state.secdraft && !typing) {           // 区間を直しているとき：Delete で選んだ線を消す、Esc で選ぶのをやめる
    if ((e.key === 'Delete' || e.key === 'Backspace') && state.secdraft.sel >= 0) { e.preventDefault(); secJoin(state.secdraft.sel + 1); }
    else if (e.key === 'Escape' && state.secdraft.sel >= 0) { state.secdraft.sel = -1; secChanged(false); }
    return;
  }
  if (!state.outedit || typing) return;
  if (ctrl && key === 'z' && !e.shiftKey) { e.preventDefault(); if (OutlineEditor.undo()) CourseMap.redraw(); }
  else if (ctrl && (key === 'y' || (key === 'z' && e.shiftKey))) { e.preventDefault(); if (OutlineEditor.redo()) CourseMap.redraw(); }
  else if (!ctrl && !e.altKey && /^[1-8]$/.test(e.key)) { e.preventDefault(); setOutlineTool(OutlineEditor.GESTURE[+e.key - 1][0]); }
  else if (!ctrl && !e.altKey && e.key === '9') { e.preventDefault(); setOutlineTool('trace'); }   // なぞる（ジェスチャーの8つの向きには入れていない）
  else if (!ctrl && !e.altKey && e.key === '0') { e.preventDefault(); setOutlineTool('kind'); }    // 線の種類
  else if (!ctrl && !e.altKey && key === 'p') { e.preventDefault(); setOutlineTool('points'); }   // 点で直す
  else if (!ctrl && !e.altKey && key === 'c') { e.preventDefault(); setOutlineTool('center'); }   // 真ん中から作る
  else if (e.key === 'Enter' && OutlineEditor.finishPoints()) { e.preventDefault(); CourseMap.redraw(); }
  else if (e.key === 'Backspace' && OutlineEditor.dropPoint()) { e.preventDefault(); CourseMap.redraw(); }
  else if (e.key === 'Escape' && OutlineEditor.cancelPending()) CourseMap.redraw();
});
// 保存していない直しがあるまま閉じようとしたら聞く
window.addEventListener('beforeunload', (e) => {
  if ((state.outedit && OutlineEditor.dirty()) || (state.secdraft && state.secdraft.dirty)) { e.preventDefault(); e.returnValue = ''; }
});

$('open').onclick = pickAndOpen;
$('reportbtn').onclick = () => Report.open();
$('resume').onclick = resume;
$('recent').onchange = (e) => { const p = e.target.value; e.target.value = ''; if (p) openPath(p); };
$('lropen').onclick = openCheckedRuns;
$('lrclear').onclick = () => { lrChecked.clear(); lrLast = null; renderLoggerRuns(); };
$('lrpick').addEventListener('toggle', () => { if ($('lrpick').open) renderLoggerRuns(); });   // 開いている走行の印を今に合わせる
// ロガーの走行の一覧は、外を押すか Esc で閉じる（チェックは残す）
document.addEventListener('pointerdown', (e) => { const d = $('lrpick'); if (d.open && !d.contains(e.target)) d.open = false; });
document.addEventListener('keydown', (e) => { const d = $('lrpick'); if (e.key === 'Escape' && d.open) { d.open = false; $('lrsum').focus(); } });
try { $('runvideo').checked = localStorage.getItem('runvideo') === '1'; } catch (e) { $('runvideo').checked = false; }
$('runvideo').onchange = () => { try { localStorage.setItem('runvideo', $('runvideo').checked ? '1' : '0'); } catch (e) { /* 覚えなくてよい */ } };
setInterval(() => { loadLoggerRuns(); }, 30000);   // EcoLoggerで回収したら並ぶ
for (const r of document.querySelectorAll('input[name=mode]')) r.onchange = () => { state.mode = r.value; render(); };
for (const r of document.querySelectorAll('input[name=lapview]')) {
  r.onchange = () => {
    state.lapView = r.value;
    try { localStorage.setItem('lapview', state.lapView); } catch (e) { /* 覚えなくてよい */ }
    renderLapView(); renderTable();
  };
}
$('lapstat').onchange = () => {
  state.lapStat = Number($('lapstat').value);
  try { localStorage.setItem('lapstat', String(state.lapStat)); } catch (e) { /* 覚えなくてよい */ }
  renderTable();
};
$('lapsort').value = state.lapSort;
$('lapsort').onchange = () => {
  state.lapSort = $('lapsort').value;
  try { localStorage.setItem('lapsort', state.lapSort); } catch (e) { /* 覚えなくてよい */ }
  renderTable();
};
$('lapstint').checked = state.lapStint;
$('lapstint').onchange = () => {
  state.lapStint = $('lapstint').checked;
  try { localStorage.setItem('lapstint', state.lapStint ? '1' : '0'); } catch (e) { /* 覚えなくてよい */ }
  renderTable();
};
renderLapView();
for (const r of document.querySelectorAll('input[name=xaxis]')) r.onchange = () => { state.xaxis = r.value; renderPicked(); };
$('refsel').onchange = (e) => { state.ref = e.target.value; Promise.resolve(renderPicked()).then(paintSwatches); };
$('lapsclear').onclick = pickClear;
// ---------------------------------------------------------------- キーの操作（SP-10-56・SP-10-59）。一覧は ? で出す
//   ↑ ↓          比べる周を表の上・下の周へ送る
//   ← →          カーソルを送る（距離なら 5 m・時間なら 0.2 秒。Shift を押しながらで 10 倍）。動画・コース図・G も付いてくる
//   Home・End    カーソルを基準の周の頭・終わりへ
//   1〜4         配置のタブを切り替える（左から）
//   ?            キーの一覧
//   [ ]          前の区間・次の区間へ（区間の表の行を押すのと同じ。SP-10-71）
//   + - 0        グラフをカーソルの所を中心に拡大・縮小、全体に戻す（グラフが見えているときだけ。SP-10-71）
//   F            上の動画を1本だけ画面いっぱいに・戻す（SP-10-62。1本だけのときは 1〜4 は効かない）
// 字を打つ欄・選ぶ欄・仕切りの上、窓・一覧が開いているとき、線やコース図・区間を直しているとき（数字は道具・矢印は線）、
// 地図の「ずらす」で走行を選んでいるとき（矢印で線を動かす）は効かない。動画のシークバーをつかんでいるときの ← → は動画の1秒（video.js）
const CUR_STEP = { dist: 5, time: 0.2 };
function keysBlocked(e) {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return true;
  const t = e.target;
  // チェック・丸の選び（距離｜時間など）を押したあとも効かせる（丸の選びは矢印で選び直さず、カーソルを送る）
  if (t && ((t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio') || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable ||
            (t.classList && t.classList.contains('gutter')))) return true;
  if (document.querySelector('dialog[open]') || state.outedit || state.draft || state.secdraft || state.shiftSid) return true;
  return $('lrpick').open || !!document.querySelector('.chanpick[open]');
}
function cursorTo(v) { stopCursorPlay(); Chart.pin(v); setCursors(v); VideoPane.cursor(v, 'pin'); }
function cursorStep(dir, big) {
  const sp = Chart.span(), now = Chart.cursor();
  if (!sp) return false;
  const step = CUR_STEP[state.x === 'time' ? 'time' : 'dist'] * (big ? 10 : 1);
  cursorTo(now === null || now === undefined ? sp[0] : Math.min(sp[1], Math.max(sp[0], now + dir * step)));
  return true;
}
// 前の区間・次の区間へ（カーソルのある区間から。区間の表の行を押すのと同じ動き。SP-10-71）
function stepSection(dir) {
  const L = mapLines(), n = lapsShown() && L && L.splits && L.splits.length ? L.splits.length + 1 : 0;
  if (!n) { status('区間の線がありません（周の表の下の「区間を自動で置く」で置けます）', 'ng'); return; }
  const heads = Array.from({ length: n }, (_, i) => { const r = sectionRange(i, n); return r ? r[0] : null; });
  const i = GraphCalc.sectionStep(heads, Chart.cursor() ?? null, dir);
  if (i === null) { status('区間の所が分かりません（基準の周の測位が足りない）', 'ng'); return; }
  stopCursorPlay();
  goSection(i, n);
  status(`${(i > 0 && L.splitLabels && L.splitLabels[i - 1]) || `区${i + 1}`} へ動かしました（全${n}区間）`, 'ok');
}
const GRAPH_STEP = 1.5;           // ボタン・キーの1回で寄る倍率（地図の ＋ − と同じ）
const lapsShown = () => !!(state.overlay && state.overlay.laps && state.overlay.laps.length);
const graphShown = () => lapsShown() && VideoPane.soloIndex() === null && $('plots').getClientRects().length > 0;
const GRAPH_BTNS = { gprev: () => stepSection(-1), gnext: () => stepSection(1), gzout: () => Chart.zoomBy(GRAPH_STEP), gzin: () => Chart.zoomBy(1 / GRAPH_STEP), gzfit: () => Chart.full() };
for (const [id, f] of Object.entries(GRAPH_BTNS)) {
  $(id).onclick = f;
  $(id).onmousedown = (e) => e.preventDefault();     // 押してもボタンに居残らない（続けて押す Space を動画の再生に。地図の ＋ − と同じ）
}
// ---------------------------------------------------------------- なぞった範囲を周どうしで比べる（SP-10-72）
// グラフを Shift＋ドラッグでなぞると、どちらの周が速かったかの文と、チャンネルごとの最小・最大・平均を周どうしで並べた表をグラフの下に出す。
// 計算は web/graphcalc.js の between（AI の get_view と同じ数）。各周の時刻は画面のほかの所と同じ決まり（Sync.lapTime）
function measured(fresh) {
  if (fresh) status('なぞった範囲を比べました（端はつかんで動かせます。Esc で表を消す）', 'ok');
  renderMeasure();
}
function measureClear() { Chart.measureClear(); status(''); renderMeasure(); }
// その周の、横軸の値 a〜b にあたる「周の頭からの秒」（端が周の外なら、周の頭・終わりで止める。aiview.js と同じ）。分からなければ null
function lapSpan(lap, a, b) {
  const full = Chart.span();
  let ta = Sync.lapTime(lap, a, 'axis'), tb = Sync.lapTime(lap, b, 'axis');
  if (ta === null && a <= full[0]) ta = 0;
  if (tb === null && b >= full[1]) tb = lap.time_s;
  return ta === null || tb === null || !(tb > ta) ? null : [ta, tb];
}
function renderMeasure() {
  const box = $('measure'), m = Chart.measure();
  box.hidden = !m || !lapsShown();
  if (box.hidden) { box.textContent = ''; return; }
  const dist = state.x === 'dist', num = GraphCalc.num;
  const name = (lap) => { const n = lap.key.slice(lap.key.lastIndexOf(':') + 1); return n === 'best' ? '理論ベスト' : `${n}周`; };
  const laps = state.overlay.laps.map((lap) => {
    const span = lapSpan(lap, m.a, m.b), s = !dist && span && lap.s ? span.map((t) => GraphCalc.at(lap.t, lap.s, t)) : null;     // 時間の横軸では、進んだ距離が周ごとに違う
    return { lap, span, name: name(lap), ref: !!lap.ref, took: span ? span[1] - span[0] : null, dist: s && s[0] !== null && s[1] !== null ? s[1] - s[0] : null };
  });
  const off = el('button', { type: 'button', class: 'pbtn', title: 'この表を消す（Esc でも）', 'aria-label': 'この表を消す' }, '×');
  off.onclick = measureClear;
  const near = el('button', { type: 'button', class: 'pbtn', title: 'グラフをこの範囲に拡大する（0 か「全体」で戻す）' }, 'この範囲に寄る');
  near.onclick = () => Chart.zoom(m.a, m.b);
  const head = el('div', { class: 'mhead' }, el('b', {}, GraphCalc.rangeText(state.x, m.b - m.a, laps)),
    el('span', { class: 'note' }, `${GraphCalc.axisX(m.a, state.x)}〜${GraphCalc.axisX(m.b, state.x)}`), el('span', { class: 'grow' }), near, off);
  const body = el('tbody');
  // 1行：周ごとの値と、基準の周との差。vals：周ごとの値（無ければ null）、at：押すと動くカーソルの所（周ごと。無ければ null）
  const row = (label, what, vals, dec, at) => {
    const base = vals[laps.findIndex((x) => x.ref)] ?? null, tr = el('tr', label ? { class: 'mfirst' } : {}, el('td', {}, label), el('td', {}, what));
    laps.forEach((x, k) => {
      const v = vals[k], to = at ? at[k] : null;
      const td = el('td', to === null ? {} : { class: 'mgo', title: `この${what}の所へカーソルを動かす` }, v === null ? '—' : num(v, dec));
      if (to !== null) td.onclick = () => cursorTo(to);
      tr.append(td);
      if (!x.ref) tr.append(el('td', { class: 'mdif' }, v === null || base === null ? '' : GraphCalc.signed(v - base, dec)));
    });
    body.append(tr);
  };
  if (dist) row('かかった時間（秒）', '', laps.map((x) => x.took), 3);
  else row('進んだ距離（m）', '', laps.map((x) => x.dist), 0);
  for (const c of Chart.channels()) {
    const got = laps.map((x) => (x.span && x.lap.channels[c.name] ? GraphCalc.between(x.lap.t, x.lap.channels[c.name], x.span[0], x.span[1]) : null));
    const at = (k) => got.map((v, i) => (v ? Chart.xAt(laps[i].lap, v[k]) : null));
    row(c.label, '最小', got.map((v) => (v ? v.min : null)), c.dec, at('iMin'));
    row('', '最大', got.map((v) => (v ? v.max : null)), c.dec, at('iMax'));
    row('', '平均', got.map((v) => (v ? v.mean : null)), c.state ? 2 : c.dec);
  }
  const hr = el('tr', {}, el('th'), el('th'));
  for (const x of laps) {
    hr.append(el('th', { title: x.lap.label }, el('i', { class: 'mdot', style: `background:${colorFor(x.lap.key)}` }), x.name + (x.ref ? '（基準）' : '')));
    if (!x.ref) hr.append(el('th', { class: 'mdif', title: `${x.name}の値 − 基準の周の値` }, laps.length > 2 ? '差' : '基準との差'));
  }
  box.replaceChildren(head, el('table', { class: 'laptable mtable' }, el('thead', {}, hr), body));
}
// Esc で、なぞった範囲の表を消す。ほかに閉じるもの・やめるものがあるときは、そちらだけ（ほかの Esc が閉じる前に見るので、いちばん先に受ける）
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !Chart.measure()) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  if (document.querySelector('dialog[open]') || document.querySelector('details.pop[open], .chanpick[open]') || $('lrpick').open || VideoPane.soloIndex() !== null ||
      $('layout').classList.contains('maxed') || document.body.classList.contains('reportopen') || state.outedit || state.draft || state.secdraft) return;
  measureClear();
}, true);
function renderGraphNav() {
  renderMeasure();
  const on = lapsShown(), L = on && mapLines(), sec = !!(L && L.splits && L.splits.length);
  $('gprev').disabled = $('gnext').disabled = !sec;
  $('gzout').disabled = $('gzin').disabled = $('gzfit').disabled = !on;
}
// 選ぶ欄をマウスで変えたら、欄から外す（続けて押すキーが欄に取られないように）。キーで選んでいるときはそのまま
let selByMouse = null;
document.addEventListener('pointerdown', (e) => { selByMouse = e.target.closest && e.target.closest('select'); }, true);
document.addEventListener('keydown', () => { selByMouse = null; }, true);
document.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT' && e.target === selByMouse && !e.target.closest('dialog')) e.target.blur(); });
document.addEventListener('keydown', (e) => {
  if (keysBlocked(e)) return;
  const k = e.key;
  if (k === '?' || (e.code === 'Slash' && e.shiftKey)) { e.preventDefault(); showKeys(); return; }   // JIS・US とも Shift＋/ の所
  if ((k === 'ArrowUp' || k === 'ArrowDown') && !e.shiftKey) {
    if (!state.sessions.length) return;
    e.preventDefault(); pickStep(k === 'ArrowUp' ? -1 : 1); return;
  }
  if (k === 'ArrowLeft' || k === 'ArrowRight') { if (cursorStep(k === 'ArrowLeft' ? -1 : 1, e.shiftKey)) e.preventDefault(); return; }
  if ((k === 'Home' || k === 'End') && !e.shiftKey) {
    const sp = Chart.span();
    if (sp) { e.preventDefault(); cursorTo(k === 'Home' ? sp[0] : sp[1]); }
    return;
  }
  if ((k === 'f' || k === 'F') && !e.shiftKey) {        // 動画を1本だけ画面いっぱいに・戻す（SP-10-62）
    if (VideoPane.soloIndex() !== null) { e.preventDefault(); setSolo(null); }
    else if (videoShown() && VideoPane.clipOf(0)) { e.preventDefault(); setSolo(0); }
    return;
  }
  if (k === '[' || k === ']') { if (lapsShown()) { e.preventDefault(); stepSection(k === '[' ? -1 : 1); } return; }
  if (k === '+' || k === '-' || k === '0') {
    if (graphShown()) { e.preventDefault(); if (k === '0') Chart.full(); else Chart.zoomBy(k === '+' ? 1 / GRAPH_STEP : GRAPH_STEP); }
    return;
  }
  if (/^[1-9]$/.test(k) && !e.shiftKey && VideoPane.soloIndex() === null) {
    const tab = document.querySelectorAll('#ltabs .ltab')[+k - 1];
    if (tab) { e.preventDefault(); tab.click(); }
  }
});
function showKeys() { if (!$('keysdlg').open) $('keysdlg').showModal(); }
$('keysbtn').onclick = showKeys;
$('keysclose').onclick = () => $('keysdlg').close();
// 区間の頭で差を0にするか（ふだんは切。選び直しは覚える）
try { $('zerosec').checked = localStorage.getItem('zerosec') === '1'; } catch (e) { $('zerosec').checked = false; }
// そろえる所・点の置き方（SP-10-16。選び直しは覚える）
$('alignsel').value = state.align;
$('alignsel').onchange = (e) => {
  state.align = e.target.value === 'section' ? 'section' : 'lap';
  try { localStorage.setItem('align', state.align); } catch (er) { /* 覚えなくてよい */ }
  renderPicked();
};
$('placesel').value = state.place;
$('placesel').onchange = (e) => {
  state.place = ['space', 'time'].includes(e.target.value) ? e.target.value : 'axis';
  try { localStorage.setItem('place', state.place); } catch (er) { /* 覚えなくてよい */ }
  CourseMap.redraw();
};
// 線のずれの段（SP-10-15。ふだんは切。選び直しは覚える）
try { $('offline').checked = localStorage.getItem('offline') === '1'; } catch (e) { $('offline').checked = false; }
$('offline').onchange = () => { try { localStorage.setItem('offline', $('offline').checked ? '1' : '0'); } catch (e) { /* 覚えなくてよい */ } renderPicked(); };
$('zerosec').onchange = () => { try { localStorage.setItem('zerosec', $('zerosec').checked ? '1' : '0'); } catch (e) { /* 覚えなくてよい */ } updateMarks(); };
new ResizeObserver(() => Chart.redraw()).observe($('plots'));
CourseMap.init($('mapcv'), {
  x: () => state.x, color: colorFor, lines: mapLines, editing: () => !!state.draft,
  onPick: (v) => { stopCursorPlay(); Chart.pin(v); setCursors(v); VideoPane.cursor(v, 'pin'); },
  onPlace: placeLine, photo: () => $('photo').checked, paint: paintForMap,
  onFollow: (on) => { $('follow').checked = on; saveFollow(); },
  onTool: (t) => setOutlineTool(t),
  splitEditing: () => !!state.secdraft, onSplitMove, onSplit,
  lapTime: (lap, x) => Sync.lapTime(lap, x, state.place),
});
// 車を追うか（ふだんは追わない。図を手で引くと外れる。選び直しは覚える）
function saveFollow() { try { localStorage.setItem('follow', $('follow').checked ? '1' : '0'); } catch (e) { /* 覚えなくてよい */ } }
try { $('follow').checked = localStorage.getItem('follow') === '1'; } catch (e) { $('follow').checked = false; }
CourseMap.setFollow($('follow').checked);
$('follow').onchange = () => { saveFollow(); CourseMap.setFollow($('follow').checked); };
$('paintsel').onchange = (e) => { state.paint.mode = e.target.value; paintChanged(); };
$('paintch').onchange = (e) => { state.paint.ch = e.target.value; paintChanged(); };
$('markch').onchange = (e) => { state.paint.markCh = e.target.value; paintChanged(); };
$('decdot').onchange = (e) => { state.paint.dotted = e.target.checked; paintChanged(); };
$('accring').onchange = (e) => { state.paint.acc = e.target.checked; paintChanged(); };
$('markson').onchange = (e) => { state.paint.marks = e.target.checked; paintChanged(); };
$('curinfo').onchange = (e) => { state.paint.curinfo = e.target.checked; paintChanged(); };
for (const id of ['paintlo', 'painthi']) {
  $(id).onchange = () => {
    const v = (x) => (x.trim() === '' || !isFinite(+x) ? null : +x);
    const r = [v($('paintlo').value), v($('painthi').value)];
    if (r[0] === null && r[1] === null) delete state.paint.ranges[rangeKey()]; else state.paint.ranges[rangeKey()] = r;
    paintChanged();
  };
}
// 航空写真を敷くか（ふだんは敷く。選び直しは覚える）
try { $('photo').checked = localStorage.getItem('photo') !== '0'; } catch (e) { $('photo').checked = true; }
$('photo').onchange = () => { try { localStorage.setItem('photo', $('photo').checked ? '1' : '0'); } catch (e) { /* 覚えなくてよい */ } CourseMap.redraw(); };
// コース図を描くか（ふだんは描く。選び直しは覚える）
try { $('outline').checked = localStorage.getItem('outline') !== '0'; } catch (e) { $('outline').checked = true; }
$('outline').onchange = () => { try { localStorage.setItem('outline', $('outline').checked ? '1' : '0'); } catch (e) { /* 覚えなくてよい */ } loadOutline(); };
new ResizeObserver(() => CourseMap.redraw()).observe($('mapcv'));
// 地図の右下の ＋ − ⛶（SP-10-61）。押すたびに 1.5 倍ずつ
const MAP_STEP = 1.5;
$('mapzin').onclick = () => CourseMap.zoomBy(1 / MAP_STEP);
$('mapzout').onclick = () => CourseMap.zoomBy(MAP_STEP);
$('mapzfit').onclick = () => CourseMap.fitAll();
// 押してもボタンに居残らない（居残ると、続けて押す Space が動画の再生でなくボタンを押し直してしまう）
for (const id of ['mapzin', 'mapzout', 'mapzfit']) $(id).onmousedown = (e) => e.preventDefault();
Sync.init({ x: () => state.x, align: () => state.align, heads: splitHeads });
// いま見ているものを裏へ知らせる（AI に見せる。SP-10-65）。コースだけ開いているとき・周を選んでいないときは周の無い形で
AiView.start(() => {
  const o = state.overlay && !state.overlay.courseOnly ? state.overlay : null;
  return { mode: state.mode, axis: state.x, align: state.align, overlay: o,
           channels: o && state.meta ? state.channels.filter((n) => state.meta.has(n)) : [],
           paint: state.paint.mode === 'value' ? state.paint.ch : state.paint.mode,
           cursor: o ? Chart.cursor() : null, range: o ? Chart.range() : null, full: o ? Chart.span() : null,
           lapTime: (lap, x) => Sync.lapTime(lap, x, 'axis') };
}, (body) => api('ai/view', body), {
  take: async () => { const j = await api('ai/take', {}); return j.ok ? j.cmd : null; },
  run: aiShow,
  done: (id, r) => api('ai/done', { id, ...r }),
});

// AI（Claude）が画面で示す（SP-10-66。頼みの形は ecoanalysis/ai.py の check_show）：周を選ぶ・基準を決める・横軸・チャンネルを足す・
// 範囲に寄せる・カーソルを置く・ひとことを上の帯に出す。位置は基準の周の距離（m）か、基準の周の頭からの秒で届く
function aiX(p) {
  const o = state.overlay, ref = o && o.laps[o.ref];
  if (!p || !ref) return null;
  if (p.m !== undefined) {
    if (state.x === 'dist') return p.m;
    const t = ref.track ? interpLine(ref.track.s, ref.track.t, p.m) : null;
    return t === null ? null : Sync.xOf(ref, t);
  }
  return Sync.xOf(ref, p.s);
}
async function aiShow(c) {
  if (state.outedit || state.draft || state.secdraft || state.shiftSid)
    return { ok: false, error: '線・コース図・区間を直している途中（か線をずらしている途中）なので、画面を動かしません' };
  const did = [];
  let redraw = false;
  if (c.laps) {
    const bad = c.laps.filter((k) => lapTimeOf(k) === Infinity);
    if (bad.length) return { ok: false, error: `画面の周の一覧に無い周：${bad.join('、')}` };
    state.picked = new Set(c.laps);
    for (const k of [...state.colors.keys()]) if (!state.picked.has(k)) state.colors.delete(k);
    state.ref = c.ref || ''; state.focus = null;
    redraw = true; did.push(`周を ${c.laps.join('・')} にした`);
  } else if (c.ref) {
    state.ref = c.ref; redraw = true; did.push(`基準を ${c.ref} にした`);
  }
  if (c.axis && c.axis !== state.xaxis) {
    state.xaxis = c.axis;
    for (const r of document.querySelectorAll('input[name=xaxis]')) r.checked = r.value === c.axis;
    redraw = true; did.push(`横軸を${c.axis === 'dist' ? '距離' : '時間'}にした`);
  }
  if (c.add_channels) {
    const meta = channelMeta(pickedLaps());
    const unknown = c.add_channels.filter((n) => !meta.has(n));
    if (unknown.length) return { ok: false, error: `選んだ周の走行に無いチャンネル：${unknown.join('、')}` };
    if (state.channels === null) state.channels = DEFAULT_CHANNELS.filter((n) => meta.has(n)).slice(0, 3);   // まだ一度も描いていない画面（renderChannelList と同じ）
    const add = c.add_channels.filter((n) => !state.channels.includes(n));
    if (add.length) { setChannels([...state.channels, ...add]); redraw = true; did.push(`グラフに ${add.join('・')} を足した`); }
  }
  if (redraw) { paintSwatches(); await renderPicked(); paintSwatches(); }
  if ((c.at || c.range) && !(state.overlay && state.overlay.laps && state.overlay.laps.length))
    return { ok: false, error: '周を選んでいないので、位置を示せません' };
  if (c.range) {
    const a = aiX(c.range[0]), b = aiX(c.range[1]);
    if (a === null || b === null) return { ok: false, error: '範囲を基準の周の上に置けません（周の外か、測位が足りない）' };
    Chart.zoom(a, b); CourseMap.fitRange(a, b);
    did.push('グラフとコース図をその範囲に寄せた');
    if (!c.at) cursorTo(a);
  }
  if (c.at) {
    const x = aiX(c.at);
    if (x === null) return { ok: false, error: 'その位置を基準の周の上に置けません（周の外か、測位が足りない）' };
    cursorTo(x); did.push('カーソルをそこへ置いた');
  }
  if (c.note) { status(`Claude：${c.note}`, 'ok'); did.push('ひとことを上の帯に出した'); }
  return { ok: true, did };
}
VideoPane.init($('vbox'), {
  x: () => state.x, color: colorFor, rate: () => +$('vrate').value,
  onTime: (x) => { Chart.pin(x); setCursors(x); },
  onPlayState: (on) => { $('vplay').textContent = on ? '⏸ 止める' : '▶ 再生'; },
  loop: () => $('vloop').checked,
  missing: noVideoNote,
  bar: { seek: $('vseek'), time: $('vtime'), head: $('vhead') },
  onSolo: (i) => setSolo(i),
  onSave: (i) => openVideoSave(i),
});
$('vplay').onclick = () => { stopCursorPlay(); VideoPane.toggle(); };
// 繰り返すか（選び直しは覚える）
try { $('vloop').checked = localStorage.getItem('vloop') === '1'; } catch (e) { /* 覚えなくてよい */ }
$('vloop').onchange = () => { try { localStorage.setItem('vloop', $('vloop').checked ? '1' : '0'); } catch (e) { /* 覚えなくてよい */ } };
// Space で動画の再生・止める（字を打つ欄・ボタンの上・窓が開いているとき・線やコース図を直しているときは除く）
document.addEventListener('keydown', (e) => {
  if (e.key !== ' ' || e.ctrlKey || e.metaKey || e.altKey || $('vplay').disabled || $('vbar').hidden) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' && t.type !== 'range' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.tagName === 'BUTTON' || t.isContentEditable)) return;
  if (document.querySelector('dialog[open]') || state.outedit || state.draft || state.secdraft) return;
  e.preventDefault();
  stopCursorPlay(); VideoPane.toggle();
});
// ---------------------------------------------------------------- 動画を1本だけ画面いっぱいに（SP-10-62）
// 動画の枠をほかの枠と上の帯の上へ重ねて窓いっぱいに広げ、その1本だけを出す。アプリの窓も全画面にする
// （ブラウザで開いているときはページの全画面）。下の帯（再生・シークバー）はそのまま使える。
// もう一度 ⤡・動画のダブルクリック・Esc・F で戻す。隠した本も裏で付いてくるので、戻せばそのまま2本並ぶ
async function setSolo(i) {
  const was = VideoPane.soloIndex();
  if (i === was) return;
  VideoPane.solo(i);
  document.body.classList.toggle('vsolo', i !== null);
  if ((i === null) === (was === null)) return;          // 上と下を入れ替えただけなら、全画面はそのまま
  const on = i !== null;
  let native = false;
  try { native = !!(await api('window/fullscreen', { on })).native; } catch (e) { /* 窓いっぱいには出ている */ }
  if (native) return;
  try {
    if (on && !document.fullscreenElement) await document.documentElement.requestFullscreen();
    else if (!on && document.fullscreenElement) await document.exitFullscreen();
  } catch (e) { /* 全画面にできなくても、窓いっぱいには出ている */ }
}
const videoShown = () => !$('vbar').hidden && $('vbox').getClientRects().length > 0;
// ブラウザの全画面を Esc などで抜けたら、1本だけの表示もやめる
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && VideoPane.soloIndex() !== null) setSolo(null); });
// Esc は、大きくした枠を戻すより先に、1本だけの表示を戻す
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || VideoPane.soloIndex() === null || document.querySelector('dialog[open]')) return;
  e.preventDefault(); e.stopImmediatePropagation();
  setSolo(null);
}, true);

// ---------------------------------------------------------------- 動画を保存する（SP-10-62）
// 見出しの ⤓ から。この周だけ（ffmpeg で切り出す。数秒）か、周にかかる動画ファイルまるごとを、選んだ所へ保存する
let vsave = null, canCut = null;
function fmtBytes(n) {
  if (!(n > 0)) return '—';
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;
}
async function openVideoSave(i) {
  const c = VideoPane.clipOf(i);
  if (!c) return;
  if (canCut === null) { try { canCut = !!(await api('media/tools')).cut; } catch (e) { canCut = false; } }
  vsave = c;
  const files = new Map();
  for (const p of c.parts) files.set(p.url, p.bytes || 0);
  const whole = [...files.values()].reduce((a, b) => a + b, 0);
  const secs = c.parts.reduce((a, p) => a + (p.b - p.a), 0);
  const est = c.parts.reduce((a, p) => a + (p.bytes && p.secs ? p.bytes * (p.b - p.a) / p.secs : 0), 0);
  $('vsavewhat').textContent = `${c.label}（${lapTime(c.time_s)}）`;
  $('vsavelaptxt').textContent = `この周だけ（${lapTime(secs)}・約 ${fmtBytes(est)}）`;
  $('vsavewholetxt').textContent = `周にかかる動画ファイルまるごと（${files.size}本・${fmtBytes(whole)}）`;
  $('vsavelap').disabled = !canCut;
  $('vsavelap').checked = canCut; $('vsavewhole').checked = !canCut;
  $('vsavenote').hidden = canCut;
  $('vsavemsg').textContent = ''; $('vsavemsg').className = 'calcmsg';
  $('vsavego').disabled = false;
  $('vsavedlg').showModal();
}
async function goVideoSave() {
  const c = vsave;
  if (!c) return;
  const whole = $('vsavewhole').checked, open = $('vsaveopen').checked;
  try { localStorage.setItem('vsaveopen', open ? '1' : '0'); } catch (e) { /* 覚えなくてよい */ }
  $('vsavego').disabled = true;
  $('vsavemsg').className = 'calcmsg';
  $('vsavemsg').textContent = whole ? '保存する所を選んでください。選んだあと、写し終わるまで少しかかります…' : '保存する所を選んでください…';
  let r;
  try {
    r = await api('media/save', { parts: c.parts.map(({ url, a, b }) => ({ url, a, b })), whole, open,
      name: `${c.label} ${lapTime(c.time_s).replace(':', "'")}` });
  } catch (e) { r = { ok: false, error: `保存できませんでした（${e}）` }; }
  $('vsavego').disabled = false;
  if (r.cancelled) { $('vsavemsg').textContent = ''; return; }
  if (!r.ok) { $('vsavemsg').className = 'calcmsg ng'; $('vsavemsg').textContent = r.error || '保存できませんでした'; return; }
  $('vsavedlg').close();
  status(`動画を保存しました：${r.paths.join('、')}${r.opened ? '（再生ソフトで開きました）' : ''}`, 'ok');
}
try { $('vsaveopen').checked = localStorage.getItem('vsaveopen') !== '0'; } catch (e) { /* 覚えなくてよい */ }
$('vsavego').onclick = goVideoSave;
$('vsavecancel').onclick = () => $('vsavedlg').close();
GCircle.init($('gcv'), $('ginfo'), $('gnote'), { x: () => state.x, color: colorFor });
$('gsrcsel').value = state.gsrc;
$('gsrcsel').onchange = (e) => {
  state.gsrc = e.target.value === 'gnss' ? 'gnss' : 'imu';
  try { localStorage.setItem('gsrc', state.gsrc); } catch (er) { /* 覚えなくてよい */ }
  renderPicked();
};
// チャンネルの一覧は、外を押すか Esc で閉じる
document.addEventListener('pointerdown', (e) => { const d = document.querySelector('.chanpick'); if (d.open && !d.contains(e.target)) d.open = false; });
document.addEventListener('keydown', (e) => { const d = document.querySelector('.chanpick'); if (e.key === 'Escape' && d.open) d.open = false; });
$('calcexpr').oninput = scheduleCheck;
$('calcsave').onclick = saveCalc;
$('calcdel').onclick = deleteCalc;
$('calccancel').onclick = () => $('calcdlg').close();
$('calcexpr').onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveCalc(); } };
$('vrate').onchange = (e) => VideoPane.setRate(+e.target.value);
$('linesel').onchange = (e) => {
  const s = state.refSession;
  if (!s) return;
  if (e.target.value === LOGGER_OPT) importLogger(); else lineRequest('use', { course: s.course, name: e.target.value || null });
};
$('linebearing').onchange = (e) => {
  const d = state.draft, b = +e.target.value;
  if (!d || e.target.value === '' || !(b >= 0 && b < 360)) return;
  const cur = draftGate(d);
  if (cur) { cur.bearing = +b.toFixed(1); CourseMap.redraw(); }
};
$('flipline').onclick = () => {
  const d = state.draft, cur = d && draftGate(d);
  if (cur) { cur.bearing = +((cur.bearing + 180) % 360).toFixed(1); renderDraft(); }
};
$('tologger').onclick = toLogger;
$('toputdevice').onclick = putDevice;
$('putgo').onclick = putGo;
$('putcancel').onclick = () => { putPlan = null; $('putdlg').close(); };
$('putinput').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); putGo(); } };
$('carhere').onclick = carHere;
$('addstart').onclick = () => { const d = state.draft; d.start = { ...d.line }; d.selected = 'st'; status('スタートの線を置く所を、図で押してください', 'ok'); renderDraft(); };
$('addgoal').onclick = () => { const d = state.draft; d.goal = { ...d.line }; d.selected = 'go'; status('ゴールの線を置く所を、図で押してください', 'ok'); renderDraft(); };
$('coursepick').onchange = (e) => {
  const v = e.target.value;
  if (v === NEW_COURSE) { renderCoursePick(); openNewCourse(); }
  else if (v) openCourse(v); else if (state.courseOnly) closeCourse();
};
$('ncsave').onclick = saveNewCourse;
$('nccancel').onclick = () => { newCourseThen = null; $('newcoursedlg').close(); };
['ncname', 'ncid', 'ncplace'].forEach((id) => { $(id).onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); saveNewCourse(); } }; });
$('courseclose').onclick = closeCourse;
$('editline').onclick = () => { if (!state.outedit) startEdit(); };
$('cancelline').onclick = () => { state.draft = null; renderDraft(); };
$('linetarget').onchange = (e) => { const v = e.target.value; state.draft.selected = v === 'st' || v === 'go' ? v : +v; renderDraft(); };
$('linewidth').onchange = (e) => {
  const d = state.draft, w = +e.target.value;
  if (!d || !(w >= 5 && w <= 300)) return;
  const cur = draftGate(d);
  if (cur) cur.width_m = w;
  CourseMap.redraw();
};
$('addsector').onclick = () => {
  const d = state.draft;
  d.sectors.push({ ...(d.sectors[d.sectors.length - 1] || d.line), width_m: 30 });
  d.selected = d.sectors.length;
  status('足したセクターの線を置く所を、図で押してください', 'ok');
  renderDraft();
};
$('delsector').onclick = () => {
  const d = state.draft;
  if (d.selected === 'st') d.start = null; else if (d.selected === 'go') d.goal = null; else if (d.selected > 0) d.sectors.splice(d.selected - 1, 1); else return;
  d.selected = 0; renderDraft();
};
$('saveline').onclick = async () => {
  const d = state.draft, name = $('linename').value.trim();
  if (d && d.courseOnly) { toLogger(); return; }                // Ctrl+S もコースの設定に保存
  if (!name) { status('版の名前を入れてください', 'ng'); return; }
  if (await lineRequest('save', { course: d.course, name, line: d.line, sectors: d.sectors })) { state.draft = null; renderDraft(); }
};
$('delline').onclick = async () => {
  const s = state.refSession;
  if (s && s.line_name && confirm(`線の版「${s.line_name}」を消しますか？（書き出しの線に戻ります）`)) lineRequest('delete', { course: s.course, name: s.line_name });
};
// ---------------------------------------------------------------- 押して開く小さな窓（枠の ⚙・上の帯の ▾。SP-10-57）
// たまにしか変えない設定をしまう。枠（.pane）は中身が流れるので、窓をそのまま置くと枠の端で切れる。開いたときに画面へ固定して置き、
// 下に入りきらなければ上へ開く。開けるのは1つだけ。外を押すか Esc で閉じ、中のボタン（線を直す・基準に合わせるなど）を押しても閉じる
function placePop(d) {
  const m = d.querySelector('.popmenu'), r = d.querySelector('summary').getBoundingClientRect();
  m.style.maxHeight = 'none'; m.style.left = '0px'; m.style.top = '0px';
  const w = m.offsetWidth, h = m.scrollHeight, below = innerHeight - r.bottom - 10, above = r.top - 10;
  m.style.left = Math.max(6, Math.min(r.left, innerWidth - w - 6)) + 'px';     // 左をそろえて右へ。画面の右端で入りきらなければ左へずらす
  if (h <= below || below >= above) { m.style.top = (r.bottom + 4) + 'px'; m.style.maxHeight = below + 'px'; }
  else { m.style.top = Math.max(6, r.top - 4 - Math.min(h, above)) + 'px'; m.style.maxHeight = above + 'px'; }
}
const openPops = () => [...document.querySelectorAll('details.pop[open]')];
for (const d of document.querySelectorAll('details.pop')) {
  d.addEventListener('toggle', () => {
    if (!d.open) return;
    for (const o of openPops()) if (o !== d) o.open = false;
    placePop(d);
  });
  d.querySelector('.popmenu').addEventListener('click', (e) => { if (e.target.closest('button')) d.open = false; });
}
for (const id of ['recent', 'coursepick']) $(id).addEventListener('change', () => { $('openmore').open = false; });
document.addEventListener('pointerdown', (e) => { for (const d of openPops()) if (!d.contains(e.target)) d.open = false; });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  for (const d of openPops()) { d.open = false; d.querySelector('summary').focus(); }
});
addEventListener('resize', () => openPops().forEach(placePop));
document.addEventListener('scroll', (e) => { if (!(e.target.closest && e.target.closest('.popmenu'))) openPops().forEach(placePop); }, true);
// ふだんと違う設定にしているときは ⚙ を青くする（しまった設定が効いているのに気づけるように）
function markPops() {
  $('lapopts').classList.toggle('has', state.mode !== 'app');
  $('graphopts').classList.toggle('has', $('offline').checked || $('zerosec').checked || $('alignsel').value !== 'lap');
  $('mapmore').classList.toggle('has', $('decdot').checked || $('accring').checked || $('markson').checked || $('placesel').value !== 'axis');
}
document.addEventListener('change', markPops);
markPops();
renderGraphNav();
start();
