"""グラフの見出しと横軸（web/chart.js、SP-10-70〜72）を、にせの画面（tests/chart_dom.js）で動かして確かめる（node が無ければ飛ばす）"""
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from ecoanalysis import ai, server
from ecoanalysis.sample import write_sample

HERE = Path(__file__).resolve().parent
NODE = shutil.which('node')
CHANNELS = ['Speed', 'RPM', 'LongAccel']

HEAD = r'''
const [dom, web, file] = process.argv.slice(1);
const all = JSON.parse(require('fs').readFileSync(file, 'utf8'));
// laps 周・幅 w で出す。o は Chart.show に渡すほかのもの
function open(laps, w, o) {
  const T = require(dom).load(web, w, 460), data = all.overlays[laps];
  T.data = data;
  T.Chart.show(T.root, data, Object.assign({ x: 'dist', channels: all.channels, color: (k) => k, onCursor() {}, onMeasure() {},
    lapTime: (lap, x) => all.lapTime(lap, x, 'dist') }, o), false);
  T.plots = T.root.cls('plot');
  // 段ごとの見出し：[{val, dif, right 値の列の右端（見出しの右端から）}]
  T.head = (row = 'prow') => T.plots.map((p) => {
    let at = 0;
    const line = p.cls(row)[0];
    return line ? line.cls('pval').slice().reverse().map((c) => {
      const n = c.cls('pnum')[0], d = c.cls('pdif')[0], dw = d ? parseInt(d.style.width, 10) + 4 : 0, nw = parseInt(n.style.width, 10);
      const e = { val: n.textContent, dif: d ? d.textContent : null, right: at + dw, fits: T.wide(n.textContent) <= nw && (!d || T.wide(d.textContent) <= dw) };
      at += dw + nw + 12 + parseInt(c.style.marginLeft, 10);
      return e;
    }).reverse() : null;
  });
  T.axis = () => T.texts(T.root.axis).map((o) => ({ t: o[1], a: o[2] - T.wide(o[1]) / 2, b: o[2] + T.wide(o[1]) / 2 }));
  return T;
}
all.lapTime = (lap, x, axis) => {
  if (axis === 'time') return x >= 0 && x <= lap.time_s ? x : null;
  let i = 0;
  while (i < lap.s.length - 2 && lap.s[i + 1] < x) i++;
  const d = lap.s[i + 1] - lap.s[i];
  return lap.t[i] + (d > 0 ? (lap.t[i + 1] - lap.t[i]) * (x - lap.s[i]) / d : 0);
};
const out = {};
'''


@unittest.skipUnless(NODE, 'node が無い')
class ChartCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        d = Path(cls.tmp.name)
        cls.store = server.Store(d / 'home')
        cls.item = cls.store.open(write_sample(d / 'sample.ecorun', laps=8))
        sid = cls.sid = cls.item['id']
        cls.data = d / 'data.json'
        cls.data.write_text(json.dumps({
            'channels': [c for n in CHANNELS for c in cls.item['channels'] if c['name'] == n],
            'overlays': {n: cls.store.overlay([{'id': sid, 'lap': i + 1} for i in range(n)], 'app', CHANNELS, 0) for n in (1, 3, 8)}}), encoding='utf-8')

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def run_js(self, body):
        r = subprocess.run([NODE, '-e', HEAD + body + '\nconsole.log(JSON.stringify(out));', str(HERE / 'chart_dom.js'), str(HERE.parent / 'web'), str(self.data)],
                           capture_output=True, text=True, encoding='utf-8', timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)


class HeadTest(ChartCase):
    def test_columns_line_up(self):
        """1周・3周・8周で、周ごとの値の列が全部の段で同じ所に並び、字が列に収まる"""
        o = self.run_js('for (const n of [1, 3, 8]) { const T = open(n, 508); T.Chart.pin(700); out[n] = T.head(); }')
        for n, rows in o.items():
            self.assertEqual(len(rows), len(CHANNELS) + (n != '1'), n)      # 2周以上なら、いちばん上に差の段
            for row in rows:
                self.assertEqual([c['right'] for c in row], [c['right'] for c in rows[0]], n)
                self.assertTrue(all(c['fits'] for c in row), (n, row))
        self.assertEqual([len(o[n][0]) for n in ('1', '3')], [1, 3])

    def test_heads_stay_after_resize(self):
        """枠の大きさが変わって段を作り直しても（M の表を出したときなど）、見出しの名前と値が消えない"""
        r = self.run_js("""const T = open(3, 900); T.Chart.pin(500);
const read = () => T.root.cls('plothead').map((h) => h.textContent);
out.before = read(); T.Chart.redraw(); out.after = read();""")
        self.assertTrue(all(r['before']))
        self.assertEqual(r['before'], r['after'])

    def test_diff_from_reference(self):
        """比べる周の値の右に、基準の周との差が出る。基準の周と差の段には出ない。周が多ければ差から省く"""
        o = self.run_js('for (const n of [3, 8]) { const T = open(n, 508); T.Chart.pin(700); out[n] = T.head(); }')
        num = lambda t: float(t.replace('−', '-'))
        ref, a, b = o['3'][1]
        self.assertIsNone(ref['dif'])
        for c in (a, b):
            self.assertAlmostEqual(num(c['dif']), num(c['val']) - num(ref['val']), delta=0.11)
        self.assertEqual([c['dif'] for c in o['3'][0]], [None, '', ''])
        self.assertTrue(all(c['dif'] is None for c in o['8'][1]))

    def test_decimals_do_not_move(self):
        """拡大しても、値の字は変わらない"""
        o = self.run_js('const T = open(3, 508); T.Chart.pin(700); out.a = T.head(); T.Chart.zoom(690, 710); T.Chart.pin(700); out.b = T.head();')
        self.assertEqual([[c['val'] for c in r] for r in o['a']], [[c['val'] for c in r] for r in o['b']])

    def test_range_line(self):
        """拡大すると、差の段の2行目に見えている範囲の差が同じ列で出る。全体なら出ない"""
        o = self.run_js('const T = open(3, 508); T.Chart.pin(700); out.full = T.head("prange"); T.Chart.zoom(600, 800); T.Chart.pin(700);'
                        'out.one = T.head(); out.two = T.head("prange"); out.text = T.plots[0].cls("prange")[0].cls("pleft")[0].textContent;'
                        'out.view = T.Chart.range(); const g = T.data.grid; const at = (l, x) => { let i = 0; while (g[i + 1] < x) i++; return l.delta[i] + (l.delta[i + 1] - l.delta[i]) * (x - g[i]) / (g[i + 1] - g[i]); };'
                        'out.want = T.data.laps.map((l) => at(l, out.view[1]) - at(l, out.view[0]));')
        self.assertEqual(o['full'], [None] * 4)
        self.assertEqual([c['right'] for c in o['two'][0]], [c['right'] for c in o['one'][0]])
        self.assertEqual(o['two'][1:], [None] * 3)
        self.assertEqual(o['text'], '範囲 584 m〜816 m')
        self.assertEqual(o['two'][0][0]['val'], '')
        for c, w in list(zip(o['two'][0], o['want']))[1:]:
            self.assertEqual(c['val'], ('+' if w > 0 else '−') + f'{abs(w):.3f}')

    def test_axis_labels_do_not_overlap(self):
        """横軸の字は、カーソルの所の字とも、目盛りどうしでも重ならず、枠からはみ出さない"""
        o = self.run_js('for (const w of [300, 508, 1000]) for (const x of ["dist", "time"]) for (const c of [0, 26, 30.5, 59.97]) {'
                        ' const T = open(3, w, { x }); T.Chart.pin(x === "dist" ? c * 30 : c); out[[w, x, c]] = [w, T.axis()]; }')
        for k, (w, labels) in o.items():
            labels.sort(key=lambda e: e['a'])
            self.assertGreaterEqual(len(labels), 2, k)
            self.assertGreaterEqual(labels[0]['a'], 0, k)
            self.assertLessEqual(labels[-1]['b'], w, k)
            for p, q in zip(labels, labels[1:]):
                self.assertLess(p['b'], q['a'], (k, p, q))
        self.assertIn('1:00.0', [e['t'] for e in o['508,time,59.97'][1]])
        self.assertIn('780 m', [e['t'] for e in o['508,dist,26'][1]])


class ZoomTest(ChartCase):
    def test_zoom_around_cursor(self):
        """拡大・縮小（SP-10-71）は、見えているカーソルの所を動かさない。見えていなければ真ん中。1周より広くはならない"""
        o = self.run_js('const T = open(1, 508), C = T.Chart; out.full = C.range(); C.pin(600); C.zoomBy(1 / 1.5); out.a = C.range(); C.zoomBy(1.5); out.b = C.range();'
                        'C.zoomBy(1 / 4); C.pinOnly(0); out.c = C.range(); C.zoomBy(0.5); out.d = C.range(); C.zoomBy(100); out.e = C.range();'
                        'C.zoomBy(0.5); C.full(); out.f = C.range(); C.clear(); C.zoomBy(2); C.full(); out.g = C.range();')
        lo, hi = o['full']
        for k, v in (('a', o['a']),):
            self.assertAlmostEqual(v[1] - v[0], (hi - lo) / 1.5, places=6)
            self.assertAlmostEqual((600 - v[0]) / (v[1] - v[0]), 600 / hi, places=6)
        for a, b in zip(o['b'], o['full']):
            self.assertAlmostEqual(a, b, places=6)
        self.assertAlmostEqual(sum(o['c']), sum(o['d']), places=6)
        self.assertEqual((o['e'], o['f'], o['g']), (o['full'], o['full'], None))


class MeasureTest(ChartCase):
    DRAG = '''
const X = (T, v) => { const [a, b] = T.Chart.range(); return 52 + (v - a) / (b - a) * (508 - 62); };
const ev = (T, name, x, o) => T.root.querySelectorAll('canvas')[1].on[name](Object.assign({ clientX: x, preventDefault() {}, shiftKey: false }, o));
const drag = (T, a, b, o) => { ev(T, "mousedown", a, o); ev(T, "mousemove", b); ev(T, "mouseup", b); ev(T, "mouseleave", 0); };
const mark = (T, a, b) => drag(T, X(T, a), X(T, b), { shiftKey: true });
'''

    def test_trace(self):
        """Shift＋ドラッグでなぞると、なぞった所だけを測り、見えている範囲は変えない。なぞり直すと入れ替わる。周の外へはみ出したら端で止める"""
        o = self.run_js(self.DRAG + 'const n = []; const T = open(3, 508, { onMeasure: (f) => n.push(!!f) }), C = T.Chart; out.none = C.measure(); mark(T, 900, 400);'
                        'out.a = [C.measure(), C.range()]; mark(T, 500, 600); out.b = C.measure(); C.full(); out.full = [C.range(), C.measure()];'
                        'drag(T, X(T, 700), 5000, { shiftKey: true }); out.over = C.measure(); drag(T, 100, 101, { shiftKey: true }); out.click = C.measure();'
                        'C.measureClear(); out.clear = C.measure(); mark(T, 400, 900); C.clear(); out.gone = C.measure(); out.n = n;')
        near = lambda m, a, b: (self.assertAlmostEqual(m['a'], a, places=6), self.assertAlmostEqual(m['b'], b, places=6))
        self.assertIsNone(o['none'])
        near(o['a'][0], 400, 900)
        self.assertEqual(o['a'][1], o['full'][0])
        near(o['b'], 500, 600)
        near(o['full'][1], 500, 600)                    # 全体に戻しても、表は残る
        near(o['over'], 700, o['full'][0][1])
        self.assertEqual(o['click'], o['over'])         # 引かずに押しただけでは変えない
        self.assertEqual((o['clear'], o['gone'], o['n']), (None, None, [True] * 4))

    def test_cursor_follows_while_tracing(self):
        """なぞっている間、カーソルが端に付いて動き、離すとどうなるかが横軸に出る。途中で枠の大きさが変わっても、つかんだまま続けられる"""
        o = self.run_js(self.DRAG + 'const at = []; const T = open(3, 508, { onCursor: (v, k) => at.push([v, k]) }), C = T.Chart; const s = { shiftKey: true };'
                        'const cv = T.root.querySelectorAll("canvas")[1]; ev(T, "mousedown", X(T, 400), s); ev(T, "mousemove", X(T, 600)); out.a = [C.cursor(), at.slice(-1)[0], T.axis().map((v) => v.t)];'
                        'C.redraw(); out.same = T.root.querySelectorAll("canvas")[1] === cv; ev(T, "mousemove", X(T, 900)); out.b = C.cursor(); ev(T, "mouseup", X(T, 900)); out.m = C.measure();')
        self.assertAlmostEqual(o['a'][0], 600, places=6)
        self.assertEqual(o['a'][1], [o['a'][0], 'hover'])
        self.assertIn('400 m〜600 m（200 m）', o['a'][2])
        self.assertTrue(o['same'])
        self.assertAlmostEqual(o['b'], 900, places=6)
        self.assertAlmostEqual(o['m']['a'], 400, places=6)
        self.assertAlmostEqual(o['m']['b'], 900, places=6)

    def test_drag_edge(self):
        """端をつかむと端だけが動く。端の外のドラッグは今までどおり図を動かす"""
        o = self.run_js(self.DRAG + 'const T = open(3, 508), C = T.Chart; mark(T, 400, 900); C.zoom(200, 1200); const r0 = C.range();'
                        'drag(T, X(T, 900), X(T, 1000)); out.edge = [C.measure(), C.range(), r0];'
                        'drag(T, X(T, 400), X(T, 1100)); out.cross = C.measure();'
                        'drag(T, X(T, 700), X(T, 700) - 40); out.pan = [C.measure(), C.range()[0] > r0[0] + 1];')
        self.assertEqual(o['edge'][1], o['edge'][2])
        for got, want in ((o['edge'][0], (400, 1000)), (o['cross'], (1000, 1100)), (o['pan'][0], (1000, 1100))):
            self.assertAlmostEqual(got['a'], want[0], places=6)
            self.assertAlmostEqual(got['b'], want[1], places=6)
        self.assertTrue(o['pan'][1])

    def test_same_as_get_view(self):
        """チャンネルごと・周ごとの最小・最大・平均が、AI の get_view の範囲の数（ecoanalysis/ai.py）と同じ"""
        o = self.run_js('const C = (new Function("module", require("fs").readFileSync(require("path").join(web, "graphcalc.js"), "utf8") + "; return module.exports;"))({});'
                        'for (const [a, b] of [[250, 700], [0, 1800], [1234.5, 1236]]) out[[a, b]] = all.overlays[3].laps.map((l) => {'
                        ' const s = [all.lapTime(l, a, "dist"), all.lapTime(l, b, "dist")];'
                        ' return { key: l.key, s, v: Object.fromEntries(Object.entries(l.channels).map(([c, y]) => [c, C.between(l.t, y, ...s)])) }; });')
        for span, laps in o.items():
            a, b = map(float, span.split(','))
            ai.set_view(self.store, {'laps': [x['key'] for x in laps], 'ref': laps[0]['key'], 'channels': CHANNELS,
                                     'range': {'x': [a, b], 'at': {x['key']: x['s'] for x in laps}, 'zoomed': True}})
            for want, got in zip(ai.view(self.store)['screen']['range']['laps'], laps):
                self.assertEqual(want['key'], got['key'])
                self.assertAlmostEqual(want['took_s'], got['s'][1] - got['s'][0], delta=0.0006)
                for c in CHANNELS:
                    for k in ('min', 'max', 'mean'):
                        self.assertAlmostEqual(want['values'][c][k], got['v'][c][k], delta=0.00006, msg=(span, c, k))


class KeysTest(unittest.TestCase):
    def test_keys_are_listed(self):
        """グラフのキーが、キーの一覧（?）と見出しのボタンの説明の両方に載っている"""
        html = (HERE.parent / 'web' / 'index.html').read_text(encoding='utf-8')
        keys, nav = html.split('id="keysdlg"')[1].split('</dialog>')[0], html.split('id="gnav"')[1].split('</span>')[0]
        for k in '[]+-0':
            self.assertIn(f'<kbd>{k}</kbd>', keys)
            self.assertIn(f'キー {k} ', nav)


if __name__ == '__main__':
    unittest.main()
