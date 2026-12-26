// グラフの数字の形（SP-10-70）・区間の送り先（SP-10-71）・2点のあいだの数（SP-10-72）。画面に触らない関数だけで、node で試験する（tests/test_graphcalc.py）。
// 決まりは docs/ui.md：マイナスは「−」、小数の桁はチャンネルごとに決めて拡大しても変えない、横軸は m の整数か 0.1 秒まで
'use strict';

const GraphCalc = (() => {
  // 小数の桁。単位で決め、表に無い単位と、その桁では動きが読めないほど小さい値は、その段の1周分の幅から決める
  const UNIT_DEC = { 'km/h': 1, rpm: 0, '%': 0, g: 2, G: 2, V: 2, mV: 0, '°C': 1, '℃': 1, 'm/s²': 2, '°/s': 1, '°': 1, m: 1, s: 3, '秒': 3 };
  function decimals(unit, lo, hi) {
    const span = hi - lo;
    const bySpan = !(span > 0) || span >= 100 ? 0 : Math.min(4, 2 - Math.floor(Math.log10(span) + 1e-9));
    const d = UNIT_DEC[unit];
    if (d === undefined) return bySpan;
    return span > 0 && span < 10 * Math.pow(10, -d) ? Math.max(d, bySpan) : d;
  }

  // 数。マイナスは「−」。丸めて0になる数に符号は付けない
  function num(v, dec) {
    const t = Math.abs(v).toFixed(dec);
    return v < 0 && Number(t) !== 0 ? '−' + t : t;
  }
  // 差。＋も付ける
  function signed(v, dec) {
    const t = num(v, dec);
    return v > 0 && Number(t) !== 0 ? '+' + t : t;
  }

  // 横軸の値（axis：'dist' は「3,562 m」、'time' は「1:59.7」。60秒より前は「0:45.0」）。dec は小数の桁（ふだんは距離0・時間1）
  function axisX(v, axis, dec) {
    const neg = v < 0 ? '−' : '';
    if (axis === 'dist') {
      const [a, b] = Math.abs(v).toFixed(dec || 0).split('.');
      const t = a.replace(/\B(?=(\d{3})+$)/g, ',') + (b ? '.' + b : '');
      return (Number(a + '.' + (b || 0)) ? neg : '') + t + ' m';
    }
    const d = dec === undefined ? 1 : dec, k = Math.pow(10, d), n = Math.round(Math.abs(v) * k);     // 先に丸める（59.97 秒を「0:60.0」にしない）
    const m = Math.floor(n / (60 * k)), s = ((n - m * 60 * k) / k).toFixed(d);
    return (n ? neg : '') + m + ':' + s.padStart(d ? 3 + d : 2, '0');
  }

  // 見出しに値の列がどう入るか。width：使える幅、name：段の名前に残す幅、numW・difW：値と差の字の幅、laps：周の数（1つは基準で差なし）
  // → {diff 差を出すか, gap 列の間, show 出す周の数}。入りきらなければ、差 → 列の間 → 終わりの周、の順に省く
  const MARK = 12;                // 色の印（8）と、字との間（4）
  const COL = (o, diff, gap) => MARK + o.numW + (diff ? 4 + o.difW : 0) + gap;
  function fitColumns(o) {
    const room = o.width - o.name;
    const need = (diff, gap) => COL(o, false, gap) + (o.laps - 1) * COL(o, diff, gap);
    for (const [diff, gap] of [[true, 10], [true, 6], [false, 10], [false, 5]]) if (need(diff, gap) <= room) return { diff, gap, show: o.laps };
    return { diff: false, gap: 5, show: Math.max(1, Math.min(o.laps, Math.floor(room / COL(o, false, 5)))) };
  }

  // 区間を1つ送る（SP-10-71）。heads：区間の頭の横軸の値（分からない所は null）、x：カーソル（無ければ null）、dir：1 次・−1 前
  // → 送り先の区間の番号（端ではその端の区間のまま。区間が無ければ null）。カーソルが無ければ初めの区間
  function sectionStep(heads, x, dir) {
    const known = heads.map((h, i) => i).filter((i) => heads[i] !== null && heads[i] !== undefined);
    if (!known.length) return null;
    if (x === null || x === undefined) return known[0];
    let at = -1;                  // カーソルのある区間（known の中の番号）
    known.forEach((i, k) => { if (heads[i] <= x + 1e-6) at = k; });
    return known[Math.min(known.length - 1, Math.max(0, at + dir))];
  }

  // 周の頭からの秒 a〜b のあいだの、値の最小・最大・平均（SP-10-72）。AI の get_view（ecoanalysis/ai.py の view）と同じ決まり：
  // a 以上 b 以下の点だけを使い、平均は点の平均。t：点の時刻（増える一方）、y：値（空欄は null）
  // → {min, max, mean, iMin, iMax（点の番号）}。点が無ければ null
  function between(t, y, a, b) {
    let min = Infinity, max = -Infinity, sum = 0, n = 0, iMin = -1, iMax = -1;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === null || y[i] === null || t[i] < a || t[i] > b) continue;
      n++; sum += y[i];
      if (y[i] < min) { min = y[i]; iMin = i; }
      if (y[i] > max) { max = y[i]; iMax = i; }
    }
    return n ? { min, max, mean: sum / n, iMin, iMax } : null;
  }
  // t の上で y を x に補って読む（空欄は飛ばす。範囲の外は null）
  function at(t, y, x) {
    let k = -1;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === null || y[i] === null) continue;
      if (t[i] >= x) return t[i] === x ? y[i] : k < 0 ? null : y[k] + (y[i] - y[k]) * (x - t[k]) / (t[i] - t[k]);
      k = i;
    }
    return null;
  }

  // なぞった範囲で、基準の周より速かったか・遅かったかを文にする（SP-10-72）。axis：横軸、width：範囲の幅、
  // laps：[{name, ref, took かかった秒, dist 進んだ m}]（分からなければ null）。比べる周が無ければ、かかった秒（時間の横軸では進んだ距離）だけ
  function rangeText(axis, width, laps) {
    const byDist = axis === 'dist', key = byDist ? 'took' : 'dist', ok = (l) => l && l[key] !== null && l[key] !== undefined;
    const head = `この${byDist ? axisX(width, 'dist') : `${width.toFixed(1)} 秒`}`, ref = laps.find((l) => l.ref), rest = laps.filter((l) => !l.ref && ok(l));
    if (!ok(ref)) return `${head}：基準の周の値がありません`;
    if (!rest.length) return byDist ? `${head}に ${ref.took.toFixed(3)} 秒かかった（${ref.name}）` : `${head}で ${axisX(ref.dist, 'dist')} 進んだ（${ref.name}）`;
    const one = (l) => {
      const d = l[key] - ref[key], t = byDist ? Math.abs(d).toFixed(3) : axisX(Math.abs(d), 'dist');
      if (Number(byDist ? t : Math.abs(d).toFixed(0)) === 0) return '同じ';
      return byDist ? `${t} 秒${d > 0 ? '遅い' : '速い'}` : `${t} ${d > 0 ? '長く' : '短く'}進んだ`;
    };
    if (rest.length === 1) return `${head}で、${rest[0].name}は${ref.name}より ${one(rest[0])}`.replace('より 同じ', 'と同じ');
    return `${head}で、${ref.name}とくらべて：${rest.map((l) => `${l.name}は ${one(l)}`).join('、')}`;
  }

  return { rangeText, decimals, num, signed, axisX, fitColumns, sectionStep, between, at };
})();

if (typeof module !== 'undefined') module.exports = GraphCalc;
