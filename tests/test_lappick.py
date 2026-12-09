"""周の表の選び方（web/lappick.js、SP-10-56）を node で確かめる（node が無ければ飛ばす）"""
import json
import shutil
import subprocess
import unittest
from pathlib import Path

JS = Path(__file__).resolve().parent.parent / 'web' / 'lappick.js'
NODE = shutil.which('node')

SCRIPT = r'''
const P = require(process.argv[process.argv.length - 1]);
const T = { 'a:1': 36.0, 'a:2': 34.5, 'a:3': 35.0, 'a:4': 34.9, 'a:5': 35.5, 'b:7': 34.2 };
const time = (k) => T[k];
const S = (picked, ref, focus) => ({ picked, ref: ref || '', focus: focus || null });
const order = ['a:1', 'a:2', 'a:3', 'a:4', 'a:5', 'b:7'];
const out = {};
out.first = P.click(S([]), 'a:3', time);                         // 何も無ければその周だけ
out.second = P.click(out.first, 'a:1', time);                    // 先の周が基準、押した周が比べる周
out.third = P.click(out.second, 'a:5', time);                    // 基準はそのまま、比べる周だけ入れ替わる
out.faster = P.click(S(['a:3', 'a:5'], 'a:3', 'a:5'), 'b:7', time);   // 基準より速い周を押しても、基準は替わらない
out.auto = P.click(S(['a:1', 'a:4', 'a:5']), 'a:3', time);     // 決めていなければ、選んだ中で一番速い周が基準になって残る
out.onBase = P.click(S(['a:3', 'a:1'], 'a:3', 'a:1'), 'a:3', time);   // 基準の行を押すと基準だけ
out.add = P.toggle(S(['a:3', 'a:1'], 'a:3', 'a:1'), 'a:5');
out.drop = P.toggle(S(['a:3', 'a:1', 'a:5'], 'a:3', 'a:5'), 'a:3');   // 基準を外すと、決めていない形に戻る
out.full = P.toggle(S(['a:1', 'a:2', 'a:3', 'a:4', 'a:5', 'b:7', 'x:1', 'x:2']), 'x:3');
out.base = P.setBase(S(['a:3', 'a:1'], 'a:3', 'a:1'), 'a:1', time);   // 比べる周を基準にすると、2周の役が入れ替わる
out.baseNew = P.setBase(S(['a:3', 'a:1'], 'a:3', 'a:1'), 'a:5', time);   // 選んでいない周は足して基準に
out.baseAuto = P.setBase(S(['a:1', 'a:4']), 'a:4', time);        // 一番速い周（もう基準）を★しても、比べる周はそのまま
out.down = P.step(S(['a:3', 'a:1'], 'a:3', 'a:1'), order, 1, time);    // 1 → 2（3 は基準なので次の 4 へは飛ばない、2 が空いている）
out.skip = P.step(S(['a:3', 'a:2'], 'a:3', 'a:2'), order, 1, time);    // 2 → 4（3 は基準で選んでいるので飛ばす）
out.up = P.step(S(['a:3', 'a:2'], 'a:3', 'a:2'), order, -1, time);     // 2 → 1
out.edge = P.step(S(['a:3', 'a:1'], 'a:3', 'a:1'), order, -1, time);   // いちばん上なら送らない
out.keep = P.step(S(['a:3', 'a:1', 'a:5'], 'a:3', 'a:1'), order, 1, time);   // 足した周（5）はそのまま、比べる周だけ送る
out.onlyBase = P.step(S(['a:3'], '', null), order, 1, time);    // 基準だけなら、その下の周を比べる周に足す
out.none = P.step(S([]), order, 1, time);
out.noneUp = P.step(S([]), order, -1, time);
out.autoStep = P.step(S(['a:1', 'a:2']), order, 1, time);       // 決めていなければ一番速い 2 が基準、比べる周 1 を下へ（2 は飛ばして 3）
console.log(JSON.stringify(out));
'''


@unittest.skipUnless(NODE, 'node が無い')
class LapPickTest(unittest.TestCase):
    def test_lappick(self):
        r = subprocess.run([NODE, '-e', SCRIPT, str(JS)], capture_output=True, text=True, encoding='utf-8', timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)
        o = json.loads(r.stdout)
        sel = lambda k: (o[k]['picked'], o[k]['ref'], o[k]['focus'])   # noqa: E731
        self.assertEqual(sel('first'), (['a:3'], '', None))
        self.assertEqual(sel('second'), (['a:3', 'a:1'], 'a:3', 'a:1'))
        self.assertEqual(sel('third'), (['a:3', 'a:5'], 'a:3', 'a:5'))
        self.assertEqual(sel('faster'), (['a:3', 'b:7'], 'a:3', 'b:7'))
        self.assertEqual(sel('auto'), (['a:4', 'a:3'], 'a:4', 'a:3'))
        self.assertEqual(sel('onBase'), (['a:3'], 'a:3', None))
        self.assertEqual(sel('add'), (['a:3', 'a:1', 'a:5'], 'a:3', 'a:5'))
        self.assertEqual(sel('drop'), (['a:1', 'a:5'], '', 'a:5'))
        self.assertIsNone(o['full'])
        self.assertEqual(sel('base'), (['a:3', 'a:1'], 'a:1', 'a:3'))
        self.assertEqual(sel('baseNew'), (['a:3', 'a:1', 'a:5'], 'a:5', 'a:1'))
        self.assertEqual(sel('baseAuto'), (['a:1', 'a:4'], 'a:4', 'a:1'))
        step = lambda k: (o[k]['sel']['picked'], o[k]['sel']['ref'], o[k]['from'], o[k]['to'])   # noqa: E731
        self.assertEqual(step('down'), (['a:3', 'a:2'], 'a:3', 'a:1', 'a:2'))
        self.assertEqual(step('skip'), (['a:3', 'a:4'], 'a:3', 'a:2', 'a:4'))
        self.assertEqual(step('up'), (['a:3', 'a:1'], 'a:3', 'a:2', 'a:1'))
        self.assertIsNone(o['edge'])
        self.assertEqual(step('keep'), (['a:3', 'a:2', 'a:5'], 'a:3', 'a:1', 'a:2'))
        self.assertEqual(step('onlyBase'), (['a:3', 'a:4'], 'a:3', None, 'a:4'))
        self.assertEqual(step('none'), (['a:1'], '', None, 'a:1'))
        self.assertEqual(step('noneUp'), (['b:7'], '', None, 'b:7'))
        self.assertEqual(step('autoStep'), (['a:3', 'a:2'], 'a:2', 'a:1', 'a:3'))


if __name__ == '__main__':
    unittest.main()
