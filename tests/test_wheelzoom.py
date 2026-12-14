"""ホイール・タッチパッドで拡大縮小するときの倍率（web/wheelzoom.js、SP-10-60）を node で確かめる（node が無ければ飛ばす）"""
import json
import math
import shutil
import subprocess
import unittest
from pathlib import Path

JS = Path(__file__).resolve().parent.parent / 'web' / 'wheelzoom.js'
NODE = shutil.which('node')

SCRIPT = r'''
const W = require(process.argv[process.argv.length - 1]);
const f = (deltaY, o) => W.factor(Object.assign({ deltaY, deltaMode: 0, ctrlKey: false }, o || {}));
const out = {
  notchOut: f(100), notchIn: f(-100),                 // マウスの1目盛り
  pad: f(4),                                          // タッチパッドの小さな1回
  pad25: Array.from({ length: 25 }).reduce((k) => k * f(4), 1),   // 4 px を25回（= 1目盛り分）
  pinch: f(-100, { ctrlKey: true }),                  // 広げる 100 px 分
  line: f(3, { deltaMode: 1 }),                       // 行で届く（Firefox の1目盛り）
  big: f(5000), bigIn: f(-5000),                      // 大きな量がまとめて届いても 0.5〜2 倍まで
  none: f(0), missing: W.factor({}),
};
console.log(JSON.stringify(out));
'''


@unittest.skipUnless(NODE, 'node が無い')
class WheelZoomTest(unittest.TestCase):
    def test_factor(self):
        r = subprocess.run([NODE, '-e', SCRIPT, str(JS)], capture_output=True, text=True, encoding='utf-8', timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)
        o = json.loads(r.stdout)
        self.assertAlmostEqual(o['notchOut'], 1.25, places=6)   # マウスは前と同じ
        self.assertAlmostEqual(o['notchIn'], 0.8, places=6)
        self.assertLess(o['pad'], 1.01)                         # 小さく動かせば少しだけ（前は 1.25 倍）
        self.assertAlmostEqual(o['pad25'], 1.25, places=6)      # 足し合わせると1目盛りと同じ
        self.assertAlmostEqual(o['pinch'], 0.5, places=6)
        self.assertAlmostEqual(o['line'], math.exp(99 * math.log(1.25) / 100), places=6)
        self.assertEqual((o['big'], o['bigIn']), (2, 0.5))
        self.assertEqual((o['none'], o['missing']), (1, 1))


if __name__ == '__main__':
    unittest.main()
