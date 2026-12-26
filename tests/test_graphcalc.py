"""グラフ（web/graphcalc.js）の数字の形（SP-10-70）・区間の送り先（SP-10-71）・2点のあいだの数（SP-10-72）を node で確かめる（node が無ければ飛ばす）"""
import json
import shutil
import subprocess
import unittest
from pathlib import Path

JS = Path(__file__).resolve().parent.parent / 'web' / 'graphcalc.js'
NODE = shutil.which('node')


@unittest.skipUnless(NODE, 'node が無い')
class GraphCalcTest(unittest.TestCase):
    def run_js(self, expr):
        r = subprocess.run([NODE, '-e', f'const C = require(process.argv[1]); console.log(JSON.stringify({expr}));', str(JS)],
                           capture_output=True, text=True, encoding='utf-8', timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def test_axis_distance(self):
        o = self.run_js("[1250, 3562, 3605, 0, 999.6, 1234567, -12.4, -0.2].map((v) => C.axisX(v, 'dist'))")
        self.assertEqual(o, ['1,250 m', '3,562 m', '3,605 m', '0 m', '1,000 m', '1,234,567 m', '−12 m', '0 m'])
        self.assertEqual(self.run_js("C.axisX(1250.25, 'dist', 2)"), '1,250.25 m')

    def test_axis_time(self):
        o = self.run_js("[119.7, 59.97, 45, 0, 65.04, -3.2].map((v) => C.axisX(v, 'time'))")
        self.assertEqual(o, ['1:59.7', '1:00.0', '0:45.0', '0:00.0', '1:05.0', '−0:03.2'])
        self.assertEqual(self.run_js("[C.axisX(119.7, 'time', 0), C.axisX(20, 'time', 0)]"), ['2:00', '0:20'])

    def test_minus(self):
        self.assertEqual(self.run_js('[C.num(-0.156, 2), C.num(-0.001, 2), C.num(12.34, 1), C.signed(0.5, 1), C.signed(-0.5, 1), C.signed(0.0001, 3)]'),
                         ['−0.16', '0.00', '12.3', '+0.5', '−0.5', '0.000'])

    def test_decimals_by_channel(self):
        # 単位で決まる。値が小さくて読めなくなるときと、表に無い単位は、1周分の幅から
        o = self.run_js("[['km/h', 60, 180], ['rpm', 3000, 9000], ['%', 0, 100], ['g', -1.2, 0.9], ['V', 12.5, 13.8], ['°C', 88, 95],"
                        " ['%', 0.1, 0.9], ['km/h', 50, 50], ['kPa', 0, 250], ['kPa', 0, 25], ['', 0, 2.5], ['', 0, 0]].map((a) => C.decimals(...a))")
        self.assertEqual(o, [1, 0, 0, 2, 2, 1, 3, 1, 0, 1, 2, 0])

    def test_columns(self):
        o = self.run_js("[1, 3, 5, 8, 8].map((n, i) => C.fitColumns({ width: i === 4 ? 700 : 446, name: 90, numW: 37, difW: 37, laps: n }))")
        self.assertEqual([(x['diff'], x['show']) for x in o], [(True, 1), (True, 3), (False, 5), (False, 6), (False, 8)])

    def test_section_step(self):
        """カーソルのある区間から前・次へ。端で止まり、頭の分からない区間は飛ばす"""
        o = self.run_js('[[100, 1], [100, -1], [0, -1], [299, 1], [300, 1], [900, 1], [300, -1], [null, 1], [null, -1]].map(([x, d]) => C.sectionStep([0, 120, 300, 800], x, d))')
        self.assertEqual(o, [1, 0, 0, 2, 3, 3, 1, 0, 0])
        self.assertEqual(self.run_js('[C.sectionStep([0, null, 300], 10, 1), C.sectionStep([0, null, 300], 310, -1), C.sectionStep([null], 5, 1), C.sectionStep([], 5, 1)]'),
                         [2, 0, None, None])

    def test_between(self):
        """a 以上 b 以下の点だけの最小・最大・平均。両端の値は前後の点から補う。空欄は飛ばす"""
        o = self.run_js('[[1, 3], [0.5, 2.5], [5, 9], [1.2, 1.4]].map(([a, b]) => C.between([0, 1, 2, 3, 4], [10, 30, null, -6, 8], a, b))')
        self.assertEqual(o[0], {'min': -6, 'max': 30, 'mean': 12, 'iMin': 3, 'iMax': 1, 'from': 30, 'to': -6})
        self.assertEqual(o[1], {'min': 30, 'max': 30, 'mean': 30, 'iMin': 1, 'iMax': 1, 'from': 20, 'to': 3})
        self.assertEqual(o[2:], [None, None])


if __name__ == '__main__':
    unittest.main()
