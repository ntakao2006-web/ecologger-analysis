// 周の表の選び方（SP-10-56）。ラップの解析でいちばん多い「基準の周を決めて、比べる周を次々に替える」を、行を押すだけでできるようにする。
//   行を押す       … 基準の周はそのままで、比べる周を押した周だけにする（基準の行なら、基準だけにする）
//   Ctrl＋押す     … 周を足す・外す（行の左のチェックと同じ）
//   ★・右クリック … その周を基準にする（選んでいなければ足す。比べていた周を基準にしたら、前の基準が比べる周になる）
//   ↑ ↓           … 比べる周を、表の上・下の周へ送る（ほかに足した周はそのまま）
// 選びの形 sel は { picked: [周のキー…]（選んだ順）, ref: 基準の周のキー（'' は決めていない＝一番速い周）, focus: 比べる周のキー（↑↓で送る周） }。
// 行を押す・↑↓で比べる周を替えるときは基準を決めた形（ref）にする。決めずにおくと、押した周のほうが速いたびに基準が入れ替わってしまうため。
// time(key) はその周のタイム（秒）。基準を決めていないときに、裏（overlay.compare）と同じく一番速い周（同じなら先に選んだ周）を基準とみなす
'use strict';

const LapPick = (() => {
  const MAX = 8;            // 重ねられる周の数（線の色の数。app.js の MAX_PICK と同じ）

  // いまの基準の周（何も選んでいなければ null）
  function base(sel, time) {
    if (sel.ref && sel.picked.includes(sel.ref)) return sel.ref;
    let b = null;
    for (const k of sel.picked) if (b === null || time(k) < time(b)) b = k;
    return b;
  }

  // いまの比べる周（基準のほかに選んでいなければ null）。覚えている周が無ければ、基準でない周のうち最後に選んだもの
  function focus(sel, time) {
    const b = base(sel, time);
    if (sel.focus && sel.focus !== b && sel.picked.includes(sel.focus)) return sel.focus;
    for (let i = sel.picked.length - 1; i >= 0; i--) if (sel.picked[i] !== b) return sel.picked[i];
    return null;
  }

  // 行を押す
  function click(sel, key, time) {
    const b = base(sel, time);
    if (b === null) return { picked: [key], ref: '', focus: null };
    if (key === b) return { picked: [b], ref: b, focus: null };
    return { picked: [b, key], ref: b, focus: key };
  }

  // Ctrl＋押す・チェック。もう8周選んでいて足せなければ null
  function toggle(sel, key) {
    if (sel.picked.includes(key)) {
      return { picked: sel.picked.filter((k) => k !== key), ref: sel.ref === key ? '' : sel.ref, focus: sel.focus === key ? null : sel.focus };
    }
    if (sel.picked.length >= MAX) return null;
    return { picked: [...sel.picked, key], ref: sel.ref, focus: key };
  }

  // ★・右クリック：基準にする。足せなければ null
  function setBase(sel, key, time) {
    const had = sel.picked.includes(key);
    if (!had && sel.picked.length >= MAX) return null;
    const b = base(sel, time), f = focus(sel, time);
    const picked = had ? sel.picked.slice() : [...sel.picked, key];
    // 比べていた周を基準にしたら、前の基準を比べる周に（2周の役を入れ替える）
    const nf = f === key ? b : f;
    return { picked, ref: key, focus: nf && nf !== key ? nf : null };
  }

  // ↑↓：比べる周を表の並び order（上から。畳んだスティントの周は入らない）の dir（-1 上・+1 下）へ送る。
  // もう選んでいる周は飛ばす。端まで行って送る先が無ければ null。from・to は入れ替えた周（色を引き継ぐため。足しただけなら from は null）
  function step(sel, order, dir, time) {
    if (!order.length) return null;
    const b = base(sel, time), f = focus(sel, time);
    if (b === null) {         // 何も選んでいなければ、端の周を1つ選ぶ
      const k = dir > 0 ? order[0] : order[order.length - 1];
      return { sel: { picked: [k], ref: '', focus: null }, from: null, to: k };
    }
    const at = order.indexOf(f || b);
    const i0 = at >= 0 ? at : dir > 0 ? -1 : order.length;
    for (let j = i0 + dir; j >= 0 && j < order.length; j += dir) {
      const k = order[j];
      if (sel.picked.includes(k)) continue;
      const picked = f ? sel.picked.map((x) => (x === f ? k : x)) : [...sel.picked, k];
      return { sel: { picked, ref: b, focus: k }, from: f, to: k };
    }
    return null;
  }

  return { MAX, base, focus, click, toggle, setBase, step };
})();

if (typeof module !== 'undefined') module.exports = LapPick;
