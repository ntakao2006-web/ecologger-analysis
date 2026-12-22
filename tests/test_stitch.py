"""理論ベストの区間をつないだ周（SP-10-68。ecoanalysis/stitch.py と、Store.theory・/api/overlay の 'best'）"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from ecoanalysis import ai, server, stitch  # noqa: E402
from ecoanalysis.sample import write_sample  # noqa: E402
from ecoanalysis.session import Session  # noqa: E402


def lap(n, start, splits, gap=False):
    """区間のタイム splits の周（頭の時刻 start）"""
    t = [start]
    for v in splits:
        t.append(t[-1] + v)
    return {'lap': n, 'start': start, 'end': t[-1], 'time_s': round(t[-1] - start, 3), 'gap': gap,
            'splits': list(splits), 'split_t': t[1:-1], 'sectors': [], 'sector_t': []}


def run(rate, seconds, speed, lat0=35.0):
    """rate Hz・seconds 秒の走行。Speed は speed のまま、測位は北へまっすぐ"""
    t = np.arange(0, seconds, 1 / rate)
    g = {'t': t.copy(), 'lat': lat0 + t * 1e-5, 'lon': np.full(len(t), 139.0), 'speed_kmh': np.full(len(t), speed)}
    meta = {'title': f'走行{speed}', 'channels': [{'name': 'Speed', 'unit': 'km/h', 'kind': 'number'}]}
    return Session(path=Path('x'), meta=meta, t=t, channels={'Speed': np.full(len(t), float(speed))}, gnss=g)


class PlanTest(unittest.TestCase):
    def test_picks_fastest_lap_per_section_across_runs(self):
        runs = [('s1', [lap(1, 100.0, [10.0, 20.0, 30.0]), lap(2, 200.0, [9.5, 21.0, 30.5])]),
                ('s2', [lap(7, 50.0, [11.0, 19.0, 31.0]), lap(8, 300.0, [8.0, 15.0, 25.0], gap=True)])]
        p = stitch.plan(runs)
        self.assertEqual(p['kind'], 'splits')
        self.assertEqual([(x['sid'], x['lap']) for x in p['pieces']], [('s1', 2), ('s2', 7), ('s1', 1)])   # 測位の抜けた周は使わない
        self.assertAlmostEqual(p['time_s'], 9.5 + 19.0 + 30.0)
        a = p['pieces'][1]
        self.assertAlmostEqual(a['a'], 61.0)       # 7周の区2：線を越えた時刻から
        self.assertAlmostEqual(a['b'], 80.0)

    def test_falls_back_to_sectors_and_needs_two_parts(self):
        x = {'lap': 1, 'start': 0.0, 'end': 60.0, 'time_s': 60.0, 'gap': False, 'sectors': [20.0, 40.0], 'sector_t': [20.0]}
        p = stitch.plan([('s1', [x])])
        self.assertEqual((p['kind'], p['name'], len(p['pieces'])), ('sectors', 'セクター', 2))
        one = {**x, 'sectors': [60.0], 'sector_t': []}
        self.assertIsNone(stitch.plan([('s1', [one])]))       # 1つだけなら、ベストの周そのもの
        self.assertIsNone(stitch.plan([('s1', None)]))

    def test_section_nobody_finished_gives_none(self):
        a = lap(1, 0.0, [10.0, 20.0])
        a['splits'][1] = None
        self.assertIsNone(stitch.plan([('s1', [a])]))


class BuildTest(unittest.TestCase):
    def setUp(self):
        self.sess = {'s1': run(10, 100, 100), 's2': run(10, 100, 200)}
        self.p = {'kind': 'splits', 'name': '区間', 'time_s': 25.0, 'pieces': [
            {'sid': 's1', 'lap': 1, 'i': 0, 'a': 10.03, 'b': 20.03, 'time_s': 10.0, 'lap_start': 10.03, 'lap_end': 40.0},
            {'sid': 's2', 'lap': 5, 'i': 1, 'a': 50.07, 'b': 65.07, 'time_s': 15.0, 'lap_start': 30.0, 'lap_end': 65.07}]}

    def test_rows_follow_on_and_ends_are_on_the_lines(self):
        s, heads = stitch.build(self.p, self.sess, {'s2': (0.0, 11.132)}, '理論ベスト（区間）')
        self.assertEqual(s.title, '理論ベスト（区間）')
        np.testing.assert_allclose(heads, [0.0, 10.0, 25.0])
        self.assertTrue(np.all(np.diff(s.t) > 0))
        self.assertTrue(np.all(s.channels['Speed'][s.t < 10.0] == 100))
        self.assertTrue(np.all(s.channels['Speed'][s.t >= 10.0] == 200))
        g = s.gnss
        self.assertTrue(np.all(np.diff(g['t']) > 0))
        self.assertAlmostEqual(g['t'][0], 0.0)                       # 周の頭と終わりは、線の上を補った点
        self.assertAlmostEqual(g['t'][-1], 25.0)
        k = int(np.searchsorted(g['t'], 10.0))
        self.assertAlmostEqual(g['t'][k], 10.0)                       # 区間の頭も線の上
        self.assertAlmostEqual(g['lat'][k], 35.0 + 50.07e-5 + 11.132 / stitch.EARTH_M_PER_DEG, places=9)   # 平行移動を足してから
        self.assertAlmostEqual(g['lat'][0], 35.0 + 10.03e-5, places=9)
        lp = stitch.lap_of(self.p, heads)
        self.assertEqual((lp['lap'], lp['start'], lp['split_t']), ('best', 0.0, [10.0]))
        self.assertAlmostEqual(lp['end'], 25.0)
        self.assertEqual(lp['end'], g['t'][-1])                     # 丸めない（測位の最後の点より先にすると、コース図が描けなかった）

    def test_videos_are_cut_per_section_and_shifted(self):
        heads = [0.0, 10.0, 25.0]
        v1 = [{'url': '/media/s1/0', 'bytes': 1, 'secs': 600, 'from': 0.0, 'to': 29.97,
               'sync': [[500.0, -1.0], [530.0, 29.0], [531.0, 30.0]]}]
        v2 = [{'url': '/media/s2/3', 'bytes': 2, 'secs': 600, 'from': 0.0, 'to': 25.0, 'sync': [[100.0, 0.0], [135.07, 35.07]]},
              {'url': '/media/s2/4', 'bytes': 3, 'secs': 600, 'from': 25.0, 'to': 35.07, 'sync': [[0.0, 25.0], [10.07, 35.07]]}]
        out = stitch.videos(self.p, [v1, v2], heads)
        self.assertEqual([v['url'] for v in out], ['/media/s1/0', '/media/s2/3', '/media/s2/4'])
        self.assertEqual((out[0]['from'], out[0]['to']), (0.0, 10.0))
        self.assertEqual(out[0]['sync'][0], [501.0, 0.0])            # 区間の頭の動画の秒は sync から補う
        self.assertEqual(out[0]['sync'][-1], [511.0, 10.0])
        self.assertEqual((out[1]['from'], out[1]['to']), (10.0, 14.93))  # 5周の 20.07〜25 秒（25 秒でファイルが替わる）
        self.assertEqual(out[1]['sync'][0], [120.07, 10.0])
        self.assertEqual((out[2]['from'], out[2]['to']), (14.93, 25.0))
        self.assertEqual(out[2]['sync'][0], [0.0, 14.93])
        self.assertEqual(out[2]['src'], {'sid': 's2', 'lap': 5, 'parts': [1]})

    def test_same_lap_in_a_row_is_one_video_piece(self):
        p = {'kind': 'splits', 'name': '区間', 'time_s': 20.0, 'pieces': [
            {'sid': 's1', 'lap': 1, 'i': 0, 'a': 0.0, 'b': 10.0, 'time_s': 10.0, 'lap_start': 0.0, 'lap_end': 20.0},
            {'sid': 's1', 'lap': 1, 'i': 1, 'a': 10.0, 'b': 20.0, 'time_s': 10.0, 'lap_start': 0.0, 'lap_end': 20.0}]}
        v = [{'url': '/media/s1/0', 'from': 0.0, 'to': 20.0, 'sync': [[300.0, 0.0], [320.0, 20.0]]}]
        out = stitch.videos(p, [v, v], [0.0, 10.0, 20.0])
        self.assertEqual(len(out), 1)
        self.assertEqual((out[0]['from'], out[0]['to'], out[0]['src']['parts']), (0.0, 20.0, [0, 1]))


class StoreTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.store = server.Store(Path(cls.tmp.name) / 'home')
        cls.sid = cls.store.open(write_sample(Path(cls.tmp.name) / 'a.ecorun', laps=5))['id']

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_overlay_draws_the_stitched_lap_like_a_lap(self):
        runs = self.store.list()
        st = runs[0]['stats']['stitch']
        self.assertEqual(st['kind'], 'sectors')                       # 区間の線が無いのでセクター
        self.assertEqual(st['time_s'], runs[0]['stats']['sectors']['theory'])
        o = self.store.overlay([{'id': self.sid, 'lap': 2}, {'id': self.sid, 'lap': 'best'}], 'app', ['Speed'], 0)
        ref, best = o['laps']
        self.assertEqual(best['key'], f'{self.sid}:best')
        self.assertEqual(best['label'], '理論ベスト（セクター）')
        self.assertEqual(best['time_s'], st['time_s'])
        self.assertAlmostEqual(best['delta'][-1], st['time_s'] - ref['time_s'], delta=0.02)   # 距離で重なる
        self.assertTrue(best['channels']['Speed'])
        self.assertEqual([p['from'] for p in best['stitch']['pieces']][0], 0.0)
        self.assertEqual(best['video'], [])                           # 作りものの走行には動画が無い
        with self.assertRaises(KeyError):
            self.store.overlay([{'id': self.sid, 'lap': 'best'}], 'logger', [], None)    # ロガーの周では作らない

    def test_remembered_and_ai_keys(self):
        path = self.store.list()[0]['path']
        self.store.save_last([path], [[path, 'best'], [path, 2]])
        self.assertEqual(self.store.last()['laps'], [[path, 'best'], [path, 2]])
        with self.assertRaises(ValueError):
            self.store.save_last([path], [[path, 'worst']])
        self.assertEqual(ai._split(f'{self.sid}:best'), (self.sid, 'best'))
        self.assertTrue(ai.KEY.match('s1:best'))
        it, lp = ai._lap(self.store, f'{self.sid}:best', 'app')
        self.assertEqual(lp['lap'], 'best')
        got = json.loads(json.dumps(ai.laps(self.store), ensure_ascii=False))
        self.assertEqual(got['runs'][0]['theory']['stitched']['key'], f'{self.sid}:best')


if __name__ == '__main__':
    unittest.main()
