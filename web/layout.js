// 枠の並び（SP-10-53）。周の一覧は左の出し入れできる帯、ほかの枠（グラフ・動画・コース図・G）は帯の右に敷き詰める。
// - 配置はタブ（MoTeC i2 の作業ページのように、見るものごとの並べ方）。タブごとに並び・大きさ・出す枠を覚える。どのタブも中身の働きは同じ
// - 並びは「左右に割る・上下に割る」を入れ子にした木で持つ：{d: 'row'|'col', k: [子…], s: [割合…]}、葉は枠の名前。出さない枠は木に入れない
// - 仕切りをドラッグすると両隣の大きさが変わる。細く寄せきるとその枠を畳み（細い帯が残る）、帯を押すと開く。ダブルクリックで両隣を同じ大きさに
// - 枠の見出しをドラッグして、ほかの枠の上下左右の端へ落とすとそこへ動く。真ん中へ落とすと入れ替わる。並びの外周へ落とすと、その辺いっぱいの枠になる
// - 枠の × でこのタブから外し、上の「枠を足す」で戻す。⤢（または見出しのダブルクリック）で、その枠だけを大きく出す。もう一度押すか Esc で戻る
// - 周の一覧の帯は、どのタブでも同じ。見出しの右上の «で閉じると左端の細い帯だけになり、押すと開く。縁をドラッグで幅、ダブルクリックで表がちょうど収まる幅
// - 覚えはこの画面の localStorage（次に開いたときも同じ）
// - 動画の枠が横長なら、2本を左右に並べる（大きく出せるほうを選ぶ）
const Layout = (() => {
  const NAMES = ['graph', 'video', 'map', 'g'];       // 敷き詰める枠
  const TITLES = { laps: '周の一覧', graph: 'グラフ', video: '動画', map: 'コース図', g: 'G' };
  // 摩擦円の枠（g）は、コース図の枠を左右に割って右に置く（SP-10-14）
  const mapG = (m) => ({ d: 'row', k: ['map', 'g'], s: [m, 1 - m] });
  // 初めのタブ（見比べたいもの別。ユーザーの例：動画とG、動画とコース図、グラフとコース図）
  const TABS = [
    { id: 'all', name: '全部', tree: { d: 'row', k: ['graph', { d: 'col', k: ['video', mapG(0.62)], s: [0.55, 0.45] }], s: [0.53, 0.47] }, closed: [] },
    { id: 'videog', name: '動画とG', tree: { d: 'row', k: ['video', 'g'], s: [0.66, 0.34] }, closed: [] },
    { id: 'videomap', name: '動画とコース図', tree: { d: 'row', k: ['video', 'map'], s: [0.6, 0.4] }, closed: [] },
    { id: 'graphmap', name: 'グラフとコース図', tree: { d: 'row', k: ['graph', 'map'], s: [0.6, 0.4] }, closed: [] },
  ];
  const GUT = 8, FOLDED = 30, FOLD_AT = 70, MIN_PANE = 150, EDGE = 22, KEY = 'layout3', OLD_KEY = 'layout2';
  const DRAWER_W = 360, DRAWER_MIN = 220, STRIP = 22;
  const clone = (o) => JSON.parse(JSON.stringify(o));
  let st = { tabs: clone(TABS), cur: 'all', drawer: { open: true, w: DRAWER_W } };
  let max = null;
  let L, bar, holder, tiles, drawer, strip, panes = {};
  const T = () => st.tabs.find((x) => x.id === st.cur) || st.tabs[0];

  // ------------------------------------------------------------------ 木
  function leaves(n, out = []) { if (typeof n === 'string') out.push(n); else n.k.forEach((c) => leaves(c, out)); return out; }
  function valid(t) {
    try { const l = leaves(t); return l.length >= 1 && new Set(l).size === l.length && l.every((n) => NAMES.includes(n)) && check(t); } catch (e) { return false; }
  }
  function check(n) {
    if (typeof n === 'string') return true;
    return (n.d === 'row' || n.d === 'col') && Array.isArray(n.k) && Array.isArray(n.s) && n.k.length >= 2 && n.k.length === n.s.length
      && n.s.every((v) => typeof v === 'number' && v > 0) && n.k.every(check);
  }
  function norm(n) {
    if (typeof n === 'string') return n;
    // 子を整え、同じ向きの子は1段にまとめる
    let k = [], s = [];
    n.k.forEach((c, i) => {
      c = norm(c);
      if (typeof c !== 'string' && c.d === n.d) {
        const tot = c.s.reduce((a, b) => a + b, 0);
        c.k.forEach((cc, j) => { k.push(cc); s.push(n.s[i] * c.s[j] / tot); });
      } else { k.push(c); s.push(n.s[i]); }
    });
    if (k.length === 1) return k[0];
    const tot = s.reduce((a, b) => a + b, 0);
    return { d: n.d, k, s: s.map((v) => v / tot) };
  }
  function remove(n, name) {
    if (n === name) return null;
    if (typeof n === 'string') return n;
    const k = [], s = [];
    n.k.forEach((c, i) => { const r = remove(c, name); if (r !== null) { k.push(r); s.push(n.s[i]); } });
    if (!k.length) return null;
    return k.length === 1 ? k[0] : { d: n.d, k, s };
  }
  // target の side（left/right/top/bottom）へ name を置く
  function insert(n, target, name, side) {
    const axis = side === 'left' || side === 'right' ? 'row' : 'col', before = side === 'left' || side === 'top';
    if (n === target) return { d: axis, k: before ? [name, target] : [target, name], s: [0.5, 0.5] };
    if (typeof n === 'string') return n;
    const k = [], s = [];
    n.k.forEach((c, i) => {
      if (c === target && n.d === axis) {
        const half = n.s[i] / 2;
        if (before) { k.push(name, c); s.push(half, half); } else { k.push(c, name); s.push(half, half); }
      } else { k.push(insert(c, target, name, side)); s.push(n.s[i]); }
    });
    return { d: n.d, k, s };
  }
  function swap(n, a, b) {
    if (n === a) return b;
    if (n === b) return a;
    if (typeof n === 'string') return n;
    return { d: n.d, k: n.k.map((c) => swap(c, a, b)), s: n.s.slice() };
  }
  // name を動かす（このタブに出していない枠なら足す）。target が null なら並びの外周
  function move(name, target, side) {
    const tab = T();
    let t;
    if (side === 'center') t = swap(tab.tree, name, target);
    else if (target === null) {
      const rest = remove(tab.tree, name), axis = side === 'left' || side === 'right' ? 'row' : 'col', before = side === 'left' || side === 'top';
      t = rest === null ? name : { d: axis, k: before ? [name, rest] : [rest, name], s: before ? [0.3, 0.7] : [0.7, 0.3] };
    } else t = insert(remove(tab.tree, name), target, name, side);
    tab.tree = norm(t);
    tab.closed = tab.closed.filter((x) => x !== name);
    changed();
  }
  // name をこのタブから外す（最後の1つは外さない）
  function hide(name) {
    const tab = T();
    if (leaves(tab.tree).length <= 1 || !leaves(tab.tree).includes(name)) return;
    tab.tree = norm(remove(tab.tree, name));
    tab.closed = tab.closed.filter((x) => x !== name);
    if (max === name) max = null;
    changed();
  }

  // ------------------------------------------------------------------ 描く
  function save() { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (e) { /* 覚えなくてよい */ } }
  // 古い木（周の表も敷き詰めていたころ）から周の表を外す。G の枠ができる前の木にはコース図の右に G を足す
  function fromOld(tree) {
    if (!tree) return null;
    if (!leaves(tree).includes('g') && leaves(tree).includes('map')) tree = insert(tree, 'map', 'g', 'right');
    const t = remove(tree, 'laps');
    return t !== null && valid(t) ? norm(t) : null;
  }
  function load() {
    try {
      const j = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (j && Array.isArray(j.tabs)) {
        st.tabs = TABS.map((d) => {
          const s = j.tabs.find((x) => x && x.id === d.id);
          return s && valid(s.tree) ? { ...clone(d), tree: norm(s.tree), closed: (s.closed || []).filter((n) => NAMES.includes(n)) } : clone(d);
        });
        if (st.tabs.some((x) => x.id === j.cur)) st.cur = j.cur;
        if (j.drawer) st.drawer = { open: j.drawer.open !== false, w: Number(j.drawer.w) >= DRAWER_MIN ? Number(j.drawer.w) : DRAWER_W };
        return;
      }
      // 前の配置（layout2）：手で変えた並びなら「全部」のタブにする。周の表を畳んでいたら帯を閉じる
      const o = JSON.parse(localStorage.getItem(OLD_KEY) || 'null');
      if (!o || !o.tree) return;
      const t = fromOld(o.tree);
      if (t && o.preset === 'mine') { st.tabs[0].tree = t; st.tabs[0].closed = (o.closed || []).filter((n) => NAMES.includes(n)); }
      if ((o.closed || []).includes('laps')) st.drawer.open = false;
    } catch (e) { /* 初めの形で開く */ }
  }
  const isClosed = (name) => T().closed.includes(name);
  // 枠の伸び方。割合（足して1）をそのまま flex-grow にすると、畳んだ枠の分だけ合計が1より小さくなり、
  // flexbox は余りを配りきらずに隙間を残す（周の表を畳むと右に空きができた）。比は同じまま大きな数にして、いつも敷き詰める
  const grow = (s) => `${s * 1000} 1 0px`;

  function build(n, dir) {
    if (typeof n === 'string') {
      const el = panes[n];
      const folded = isClosed(n) && !max;
      el.classList.toggle('folded', folded);
      el.classList.toggle('vert', folded && dir === 'row');
      return el;
    }
    const box = document.createElement('div');
    box.className = `split ${n.d}`;
    n.k.forEach((c, i) => {
      if (i) {
        const g = document.createElement('div');
        g.className = `gutter ${n.d === 'row' ? 'gv' : 'gh'}`;
        g.setAttribute('role', 'separator');
        g.setAttribute('aria-orientation', n.d === 'row' ? 'vertical' : 'horizontal');
        g.tabIndex = 0;
        g.title = 'ドラッグで大きさを変える（細く寄せきると畳む）。ダブルクリックで両隣を同じ大きさに';
        g._at = { node: n, i: i - 1 };
        box.append(g);
      }
      const el = build(c, n.d);
      el.style.flex = typeof c === 'string' && isClosed(c) && !max ? `0 0 ${FOLDED}px` : grow(n.s[i]);
      box.append(el);
    });
    return box;
  }

  function render() {
    for (const n of NAMES) panes[n].classList.remove('folded', 'vert');
    const tab = T(), on = leaves(tab.tree);
    // 見えない枠も文書の中に置いたままにする（外すと動画が止まる）
    if (max && max !== 'laps' && !on.includes(max)) max = null;
    const kids = [];
    if (max === 'laps') {
      panes.laps.style.flex = '1 1 0px';
      kids.push(panes.laps);
      tiles = null;
    } else {
      if (st.drawer.open) {
        drawer.replaceChildren(panes.laps, drawer.handle);
        panes.laps.style.flex = '';
        drawer.style.flex = `0 0 ${Math.round(st.drawer.w)}px`;
        kids.push(drawer);
      } else kids.push(strip);
      tiles = max ? panes[max] : build(tab.tree, null);
      tiles.style.flex = '1 1 0px';
      kids.push(tiles);
    }
    for (const n of [...NAMES, 'laps']) if (!kids.some((k) => k.contains(panes[n]))) holder.append(panes[n]);
    L.replaceChildren(...kids, holder);
    for (const g of L.querySelectorAll('.gutter:not(.dhandle)')) bindGutter(g);
    L.classList.toggle('maxed', !!max);
    for (const b of document.querySelectorAll('.pbtn[data-max]')) {
      const me = !!max && b.closest('.pane').dataset.pane === max;
      b.textContent = me ? '⤡' : '⤢';
      b.title = me ? '元の並びに戻す（Esc でも戻る）' : 'この枠を大きくする（もう一度押すか Esc で戻す）。見出しのダブルクリックでも同じ';
    }
    for (const b of document.querySelectorAll('.pbtn[data-hide]')) b.disabled = on.length <= 1;
    renderBar();
  }
  // 配置のタブ・「枠を足す」・「初めの形に戻す」
  function renderBar() {
    const tab = T(), on = leaves(tab.tree), def = TABS.find((x) => x.id === tab.id);
    bar.textContent = '';
    for (const x of st.tabs) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'ltab' + (x.id === tab.id ? ' on' : ''); b.textContent = x.name;
      b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(x.id === tab.id));
      b.title = `配置「${x.name}」に切り替える（タブごとに、並び・大きさ・出す枠を覚えます）`;
      b.onclick = () => useTab(x.id);
      bar.append(b);
    }
    const off = NAMES.filter((n) => !on.includes(n));
    const add = document.createElement('select');
    add.className = 'ladd'; add.setAttribute('aria-label', 'このタブに枠を足す');
    add.title = 'このタブに出していない枠を、並びの右に足します（見出しをドラッグして好きな所へ動かせます）';
    add.append(new Option('枠を足す', ''), ...off.map((n) => new Option(TITLES[n], n)));
    add.disabled = !off.length;
    add.onchange = () => { if (add.value) move(add.value, null, 'right'); };
    const reset = document.createElement('button');
    reset.type = 'button'; reset.className = 'pbtn'; reset.textContent = '↺';
    reset.title = `配置「${tab.name}」を初めの形に戻す`;
    reset.disabled = JSON.stringify({ t: tab.tree, c: tab.closed }) === JSON.stringify({ t: norm(clone(def.tree)), c: def.closed });
    reset.onclick = () => { Object.assign(tab, clone(def), { tree: norm(clone(def.tree)) }); max = null; render(); save(); };
    bar.append(add, reset);
  }
  function changed() { render(); save(); }
  function useTab(id) {
    if (!st.tabs.some((x) => x.id === id)) return;
    st.cur = id;
    if (max !== 'laps') max = null;
    render(); save();
  }
  function setDrawer(open) { st.drawer.open = open; if (max === 'laps') max = null; changed(); }

  // ------------------------------------------------------------------ 周の一覧の帯
  function fitDrawer() {
    const fit = fitLaps();
    if (fit) { st.drawer.w = Math.min(Math.max(fit, DRAWER_MIN), L.clientWidth * 0.7); changed(); }
  }
  function bindDrawer(h) {
    h.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const left = drawer.getBoundingClientRect().left;
      let moved = false, shut = false;
      const w0 = st.drawer.w;      // 寄せきって閉じたら、次に開くときはこの幅
      h.setPointerCapture(e.pointerId);
      h.classList.add('dragging');
      document.body.classList.add('resizing', 'col');
      const mv = (ev) => {
        moved = true;
        const w = ev.clientX - left - GUT / 2;
        shut = w < FOLD_AT;
        st.drawer.w = Math.min(Math.max(w, DRAWER_MIN), L.clientWidth * 0.7);
        drawer.style.flex = `0 0 ${Math.round(shut ? FOLD_AT : st.drawer.w)}px`;
        drawer.classList.toggle('shutting', shut);
      };
      const up = () => {
        h.classList.remove('dragging');
        drawer.classList.remove('shutting');
        document.body.classList.remove('resizing', 'col');
        h.removeEventListener('pointermove', mv); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up);
        if (shut) { st.drawer.w = w0; setDrawer(false); } else if (moved) changed();
      };
      h.addEventListener('pointermove', mv); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
    });
    h.addEventListener('dblclick', fitDrawer);
    h.addEventListener('keydown', (e) => {
      const sign = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!sign) return;
      e.preventDefault();
      st.drawer.w = Math.min(Math.max(st.drawer.w + 24 * sign, DRAWER_MIN), L.clientWidth * 0.7);
      changed();
      drawer.handle.focus();
    });
  }

  // ------------------------------------------------------------------ 仕切り
  function childEls(g) {
    const a = g.previousElementSibling, b = g.nextElementSibling;
    return [a, b];
  }
  function leafOf(el) { return el.classList.contains('pane') ? el.dataset.pane : null; }
  function live(el, name, s, row) {
    const folded = !!name && isClosed(name);
    if (name) { el.classList.toggle('folded', folded); el.classList.toggle('vert', folded && row); }
    el.style.flex = folded ? `0 0 ${FOLDED}px` : grow(s);
  }

  function bindGutter(g) {
    const { node, i } = g._at, row = node.d === 'row';
    g.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const [A, B] = childEls(g), ra = A.getBoundingClientRect(), rb = B.getBoundingClientRect();
      const start = row ? ra.left : ra.top, end = row ? rb.right : rb.bottom;
      const tot = node.s[i] + node.s[i + 1], la = leafOf(A), lb = leafOf(B);
      let moved = false;
      g.setPointerCapture(e.pointerId);
      g.classList.add('dragging');
      document.body.classList.add('resizing', row ? 'col' : 'row');
      const mv = (ev) => {
        const pos = row ? ev.clientX : ev.clientY;
        moved = true;
        const a = pos - start - GUT / 2, b = end - pos - GUT / 2;
        const foldA = la && a < FOLD_AT, foldB = lb && b < FOLD_AT && !foldA;
        const tab = T();
        tab.closed = tab.closed.filter((x) => x !== la && x !== lb);
        if (foldA) tab.closed.push(la);
        if (foldB) tab.closed.push(lb);
        if (!foldA && !foldB) {
          const aa = Math.max(a, MIN_PANE), bb = Math.max(b, MIN_PANE);
          node.s[i] = tot * aa / (aa + bb); node.s[i + 1] = tot - node.s[i];
        }
        // ドラッグの間は作り直さず（仕切りが消えてしまう）、両隣の大きさだけ変える
        live(A, la, node.s[i], row); live(B, lb, node.s[i + 1], row);
      };
      const up = () => {
        if (moved) changed();
        g.classList.remove('dragging');
        document.body.classList.remove('resizing', 'row', 'col');
        g.removeEventListener('pointermove', mv);
        g.removeEventListener('pointerup', up);
        g.removeEventListener('pointercancel', up);
      };
      g.addEventListener('pointermove', mv);
      g.addEventListener('pointerup', up);
      g.addEventListener('pointercancel', up);
    });
    g.addEventListener('dblclick', () => {
      const [A, B] = childEls(g), la = leafOf(A), lb = leafOf(B);
      T().closed = T().closed.filter((x) => x !== la && x !== lb);
      const tot = node.s[i] + node.s[i + 1];
      node.s[i] = node.s[i + 1] = tot / 2;
      changed();
    });
    g.addEventListener('keydown', (e) => {
      const sign = (row ? { ArrowLeft: -1, ArrowRight: 1 } : { ArrowUp: -1, ArrowDown: 1 })[e.key];
      if (!sign) return;
      e.preventDefault();
      const tot = node.s[i] + node.s[i + 1], d = tot * 0.04 * sign;
      node.s[i] = Math.min(Math.max(node.s[i] + d, tot * 0.1), tot * 0.9); node.s[i + 1] = tot - node.s[i];
      changed();
      L.querySelectorAll('.gutter').forEach((x) => { if (x._at.node === node && x._at.i === i) x.focus(); });
    });
  }

  // 周の表が横に切れずに収まる幅（表が無ければ null）
  function fitLaps() {
    const pane = panes.laps, tables = [...pane.querySelectorAll('.laptable')];
    if (!tables.length) return null;
    const cs = getComputedStyle(pane), scrollbar = pane.offsetWidth - pane.clientWidth;
    const natural = (t) => { const old = t.style.width; t.style.width = 'max-content'; const w = t.scrollWidth; t.style.width = old; return w; };
    return Math.max(...tables.map(natural)) + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + scrollbar + 2;
  }

  // ------------------------------------------------------------------ 枠を動かす
  let zone, ghost;
  function where(x, y, from) {
    if (!tiles) return null;
    const box = tiles.getBoundingClientRect();
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) return null;
    if (x - box.left < EDGE) return { target: null, side: 'left', rect: { left: box.left, top: box.top, width: box.width * 0.3, height: box.height } };
    if (box.right - x < EDGE) return { target: null, side: 'right', rect: { left: box.right - box.width * 0.3, top: box.top, width: box.width * 0.3, height: box.height } };
    if (y - box.top < EDGE) return { target: null, side: 'top', rect: { left: box.left, top: box.top, width: box.width, height: box.height * 0.3 } };
    if (box.bottom - y < EDGE) return { target: null, side: 'bottom', rect: { left: box.left, top: box.bottom - box.height * 0.3, width: box.width, height: box.height * 0.3 } };
    const el = document.elementFromPoint(x, y), pane = el && el.closest('.layout .pane');
    if (!pane || pane.dataset.pane === from || !NAMES.includes(pane.dataset.pane)) return null;
    const r = pane.getBoundingClientRect(), rx = (x - r.left) / r.width, ry = (y - r.top) / r.height;
    const d = { left: rx, right: 1 - rx, top: ry, bottom: 1 - ry };
    let side = Object.keys(d).reduce((a, b) => (d[a] <= d[b] ? a : b));
    if (d[side] > 0.3) side = 'center';
    const rect = { left: r.left, top: r.top, width: r.width, height: r.height };
    if (side === 'left') rect.width /= 2;
    if (side === 'right') { rect.left += r.width / 2; rect.width /= 2; }
    if (side === 'top') rect.height /= 2;
    if (side === 'bottom') { rect.top += r.height / 2; rect.height /= 2; }
    return { target: pane.dataset.pane, side, rect };
  }
  const SIDE_TEXT = { left: '左へ', right: '右へ', top: '上へ', bottom: '下へ', center: 'と入れ替え' };

  function bindHeader(h) {
    const name = h.closest('.pane').dataset.pane;
    h.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || max || e.target.closest('button, select, input, label, details, .seg, a')) return;
      const x0 = e.clientX, y0 = e.clientY;
      let on = false, hit = null;
      const mv = (ev) => {
        if (!on) {
          if (Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) < 6) return;
          on = true;
          document.body.classList.add('moving');
          ghost.hidden = false;
        }
        hit = where(ev.clientX, ev.clientY, name);
        ghost.style.left = `${ev.clientX + 12}px`; ghost.style.top = `${ev.clientY + 12}px`;
        if (hit) {
          Object.assign(zone.style, { left: `${hit.rect.left}px`, top: `${hit.rect.top}px`, width: `${hit.rect.width}px`, height: `${hit.rect.height}px` });
          zone.hidden = false;
          ghost.textContent = hit.target === null ? `${TITLES[name]}を並びの${SIDE_TEXT[hit.side].replace('へ', '')}いっぱいに`
            : hit.side === 'center' ? `${TITLES[name]}を${TITLES[hit.target]}${SIDE_TEXT.center}` : `${TITLES[name]}を${TITLES[hit.target]}の${SIDE_TEXT[hit.side]}`;
        } else { zone.hidden = true; ghost.textContent = `${TITLES[name]}を動かす（ほかの枠の上下左右か真ん中へ）`; }
      };
      const up = () => {
        window.removeEventListener('pointermove', mv);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', cancel);
        document.body.classList.remove('moving');
        zone.hidden = true; ghost.hidden = true;
        if (on && hit) move(name, hit.target, hit.side);
      };
      const cancel = () => { hit = null; up(); };
      // 見出しの外へ出てからの動きも拾うよう、窓全体で受ける
      window.addEventListener('pointermove', mv);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', cancel);
    });
    // 見出しの空いた所をダブルクリックしても大きくする（ボタン・入れ物の上では何もしない）
    h.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, select, input, label, details, .seg')) return;
      toggleMax(name);
    });
  }

  function setMax(name) { max = name; render(); }
  function toggleMax(name) { setMax(max === name ? null : name); }

  // 動画2本：上下と左右のうち、1本を大きく出せるほうへ並べる
  function arrangeVideo(box) {
    const w = box.clientWidth, h = box.clientHeight, head = 24, gap = 6, ar = 16 / 9;
    if (!w || !h) return;
    const stacked = Math.min(w, ((h - gap) / 2 - head) * ar);
    const side = Math.min((w - gap) / 2, (h - head) * ar);
    box.classList.toggle('side', side > stacked * 1.05);
  }

  function init() {
    L = document.getElementById('layout');
    bar = document.getElementById('ltabs');
    for (const n of [...NAMES, 'laps']) panes[n] = L.querySelector(`.pane[data-pane="${n}"]`);
    for (const n of NAMES) {
      const p = panes[n];
      const tab = document.createElement('button');
      tab.type = 'button'; tab.className = 'foldtab'; tab.textContent = `${TITLES[n]} ▸`; tab.title = `${TITLES[n]}を開く`;
      tab.onclick = () => { T().closed = T().closed.filter((x) => x !== n); changed(); };
      p.prepend(tab);
      const h = p.querySelector('.phead');
      h.querySelector('h2').title = '見出しをドラッグして、ほかの枠の上下左右（真ん中なら入れ替え）へ動かせます。ダブルクリックで大きく';
      const x = document.createElement('button');
      x.type = 'button'; x.className = 'pbtn'; x.dataset.hide = ''; x.textContent = '×';
      x.title = `${TITLES[n]}をこの配置（タブ）から外す。上の「枠を足す」で戻せます`;
      x.onclick = () => hide(n);
      const mb = h.querySelector('.pbtn[data-max]');
      mb.after(x);
      bindHeader(h);
    }
    panes.laps.querySelector('.phead').addEventListener('dblclick', (e) => {
      if (e.target.closest('button, select, input, label, details, .seg')) return;
      toggleMax('laps');
    });
    drawer = Object.assign(document.createElement('div'), { className: 'drawer' });
    drawer.handle = Object.assign(document.createElement('div'), { className: 'gutter gv dhandle', tabIndex: 0,
      title: 'ドラッグで周の一覧の幅を変える（細く寄せきると閉じる）。ダブルクリックで表がちょうど収まる幅に' });
    drawer.handle.setAttribute('role', 'separator'); drawer.handle.setAttribute('aria-orientation', 'vertical');
    bindDrawer(drawer.handle);
    document.getElementById('lapsfold').onclick = () => setDrawer(false);
    strip = Object.assign(document.createElement('button'), { type: 'button', className: 'lapstrip', title: '周の一覧を開く' });
    strip.append(Object.assign(document.createElement('span'), { className: 'chev', textContent: '»' }), '周の一覧を開く');
    strip.onclick = () => setDrawer(true);
    holder = document.createElement('div');
    holder.className = 'holder';
    zone = Object.assign(document.createElement('div'), { className: 'dropzone', hidden: true });
    ghost = Object.assign(document.createElement('div'), { className: 'dragghost', hidden: true });
    document.body.append(zone, ghost);
    load();
    render();
    for (const b of document.querySelectorAll('.pbtn[data-max]')) b.onclick = () => toggleMax(b.closest('.pane').dataset.pane);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && max && !document.querySelector('dialog[open]')) setMax(null);
    });
    const vbox = document.getElementById('vbox');
    new ResizeObserver(() => arrangeVideo(vbox)).observe(vbox);
  }

  return { init, setMax, useTab, setDrawer, _state: () => clone(st) };
})();
Layout.init();
