"""ロガーのコースの設定と線をやり取りする（SP-10-45）"""
import json
import math
import sys
import tempfile
import unittest
import urllib.request

import numpy as np
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from ecoanalysis import courses, server  # noqa: E402
from ecoanalysis.sample import CENTER, write_sample  # noqa: E402

API = {'X-EcoAnalysis': '1', 'Content-Type': 'application/json'}


def setting(cid, name, line, sectors=()):
    """ロガーのコースの設定の形（EcoLogger の tools/setups/courses/<id>.json と同じ項目）"""
    return {'format': 1, 'id': cid, 'name': name,
            'line': {'enabled': True, **line, 'min_lap_s': 15.0, 'max_lap_s': 3600.0, 'start': None, 'goal': None,
                     'total_laps': None, 'time_limit_s': None, 'margin_s': None, 'pit_offset_m': 7.5, 'pit_max_kmh': 60.0,
                     'sectors': [dict(s) for s in sectors]},
            'dash': {'pit_speed_limit_kmh': 60, 'pit_speed_warn_kmh': 56, 'pit_lane_max_kmh': 60},
            'confirm': {'racing_speed_kmh': 60}, 'notes': ['line：最初の線']}


class CoursesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.dir = self.root / 'courses'
        self.dir.mkdir()
        self.line = {'lat': 35.0325221, 'lon': 137.4690887, 'bearing': 184.2, 'width_m': 40.0}
        (self.dir / 'tsukude.json').write_text(json.dumps(setting('tsukude', 'オートランド作手', self.line), ensure_ascii=False, indent=1) + '\n',
                                               encoding='utf-8', newline='\n')
        (self.dir / 'broken.json').write_text('{', encoding='utf-8')

    def tearDown(self):
        self.tmp.cleanup()

    def test_find_dir_order(self):
        other = self.root / 'other'
        other.mkdir()
        home = self.root / 'home'
        (home / '.ecologger').mkdir(parents=True)
        (home / '.ecologger' / 'courses_dir.txt').write_text(f'"{self.dir}"\n', encoding='utf-8')
        self.assertEqual(courses.find_dir(home, {'ECOLOGGER_COURSES': str(other)}, self.root / 'x' / 'app')[0], other)
        self.assertEqual(courses.find_dir(home, {}, self.root / 'x' / 'app')[0], self.dir)
        sib = self.root / 'EcoLogger' / 'tools' / 'setups' / 'courses'
        sib.mkdir(parents=True)
        self.assertEqual(courses.find_dir(self.root / 'nohome', {}, self.root / 'EcoLogger-Analysis')[0], sib)
        d, why = courses.find_dir(self.root / 'nohome', {}, self.root / 'a' / 'b' / 'c')
        self.assertIsNone(d)
        self.assertIn('courses_dir.txt', why)

    def test_listing_and_match(self):
        got = courses.listing(self.dir)
        self.assertEqual([c['id'] for c in got], ['broken', 'tsukude'])
        self.assertIn('error', got[0])
        self.assertEqual(courses.for_course(self.dir, 'オートランド作手')['id'], 'tsukude')
        self.assertEqual(courses.for_course(self.dir, 'tsukude')['line']['bearing'], 184.2)
        self.assertIsNone(courses.for_course(self.dir, 'スポーツランドSUGO'))

    def test_save_changes_only_gate_keys_and_backs_up(self):
        new = dict(self.line, lat=self.line['lat'] - 10 / 111320.0)          # 南へ 10 m
        sec = {'lat': 35.031, 'lon': 137.468, 'bearing': 10.0, 'width_m': 30.0}
        p = courses.plan(self.dir, 'tsukude', new, [sec])
        self.assertFalse(p['same'])
        self.assertTrue(any('10.0 m 動く' in c for c in p['changes']), p['changes'])
        self.assertTrue(any('セクターの線 1：足す' in c for c in p['changes']), p['changes'])
        before = (self.dir / 'tsukude.json').read_bytes()
        r = courses.save(self.dir, 'tsukude', new, [sec], self.root / 'bak')
        self.assertEqual(Path(r['backup']).read_bytes(), before)
        raw = (self.dir / 'tsukude.json').read_bytes()
        self.assertNotIn(b'\r\n', raw)
        self.assertTrue(raw.endswith(b'}\n'))
        d = json.loads(raw.decode('utf-8'))
        self.assertAlmostEqual(d['line']['lat'], new['lat'], places=7)
        self.assertEqual(d['line']['sectors'], [sec])
        for k in ('min_lap_s', 'pit_offset_m', 'pit_max_kmh', 'start', 'goal', 'enabled'):
            self.assertEqual(d['line'][k], setting('t', 'n', self.line)['line'][k], k)
        self.assertEqual(d['dash']['pit_speed_limit_kmh'], 60)
        self.assertIn('解析アプリで直して保存した', d['notes'][-1])
        self.assertEqual(len(d['notes']), 2)
        again = courses.save(self.dir, 'tsukude', new, [sec], self.root / 'bak')    # 同じなら書かない
        self.assertIsNone(again['backup'])
        self.assertEqual(len(json.loads((self.dir / 'tsukude.json').read_text(encoding='utf-8'))['notes']), 2)

    def test_refuses_missing_or_bad(self):
        with self.assertRaises(courses.CourseError) as e:
            courses.plan(self.dir, 'fuji', self.line, [])
        self.assertIn('ロガーのアプリ', str(e.exception))
        with self.assertRaises(courses.CourseError):
            courses.plan(self.dir, '../x', self.line, [])
        with self.assertRaises(courses.CourseError):
            courses.plan(self.dir, 'tsukude', {'lat': 1}, [])
        with self.assertRaises(courses.CourseError):
            courses.plan(None, 'tsukude', self.line, [])


class CourseServerTest(unittest.TestCase):
    """走行を開いた解析アプリから、ロガーの設定を読んで線の版にする・直した線を設定へ書き戻す"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.sample = write_sample(root / 'sample.ecorun')
        meta = json.loads((self.sample / 'session.json').read_text(encoding='utf-8'))
        self.course = meta['course']['name']
        self.export = meta['course']['line']
        self.dir = root / 'courses'
        self.dir.mkdir()
        self.moved = dict(self.export, lon=self.export['lon'] + 40 / (111320.0 * math.cos(math.radians(CENTER[0]))))
        (self.dir / 'sample.json').write_text(json.dumps(setting('sample', self.course, self.moved), ensure_ascii=False), encoding='utf-8')
        self.store = server.Store(root / 'home')
        self.store.courses_dir = self.dir
        self.store.open(self.sample)
        self.srv, self.url = server.start(0, self.store)

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.tmp.cleanup()

    def call(self, path, body=None):
        req = urllib.request.Request(self.url + path, data=None if body is None else json.dumps(body).encode(), headers=API,
                                     method='GET' if body is None else 'POST')
        try:
            with urllib.request.urlopen(req) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return json.loads(e.read())

    def test_import_then_save_back(self):
        j = self.call('/api/courses')
        self.assertTrue(j['ok'])
        self.assertEqual([c['id'] for c in j['courses']], ['sample'])
        j = self.call('/api/courses/import', {'id': 'sample', 'course': self.course, 'name': 'ロガーの設定'})
        self.assertTrue(j['ok'], j)
        s = j['sessions'][0]
        self.assertEqual(s['line_name'], 'ロガーの設定')
        self.assertAlmostEqual(s['line']['lon'], self.moved['lon'], places=7)
        j = self.call('/api/courses/plan', {'id': 'sample', 'line': self.export, 'sectors': []})
        self.assertTrue(j['ok'], j)
        self.assertNotIn('data', j)
        self.assertTrue(any('40.0 m 動く' in c for c in j['changes']), j['changes'])
        j = self.call('/api/courses/save', {'id': 'sample', 'line': self.export, 'sectors': []})
        self.assertTrue(j['ok'], j)
        d = json.loads((self.dir / 'sample.json').read_text(encoding='utf-8'))
        self.assertAlmostEqual(d['line']['lon'], self.export['lon'], places=7)
        self.assertTrue(Path(j['backup']).is_file())

    def test_errors_are_400(self):
        j = self.call('/api/courses/import', {'id': 'nothing', 'course': self.course, 'name': 'x'})
        self.assertFalse(j['ok'])
        j = self.call('/api/courses/save', {'id': 'sample', 'line': {'lat': 'a'}, 'sectors': []})
        self.assertFalse(j['ok'])


class CourseOnlyTest(unittest.TestCase):
    """走行の無いコース（コースだけ開く。SP-10-46）のコース図"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.sample = write_sample(root / 'sample.ecorun')
        self.course = json.loads((self.sample / 'session.json').read_text(encoding='utf-8'))['course']['name']
        self.store = server.Store(root / 'home')
        self.srv, self.url = server.start(0, self.store)

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.tmp.cleanup()

    call = CourseServerTest.call

    def test_outline_by_course_name_is_shared_with_runs(self):
        j = self.call('/api/outline', {'course': self.course})
        self.assertTrue(j['ok'], j)
        self.assertEqual((j['outline']['lines'], j['outline']['edited'], j['outline']['course_only']), ([], False, True))
        edge = [[CENTER[0], CENTER[1]], [CENTER[0] + 0.001, CENTER[1]], [CENTER[0] + 0.001, CENTER[1] + 0.001]]
        j = self.call('/api/outline/save', {'course': self.course, 'outline': {'lines': [edge], 'kerbs': [], 'boards': []}})
        self.assertTrue(j['ok'], j)
        self.assertTrue(j['outline']['edited'])
        sid = self.store.open(self.sample)['id']          # あとで開いた走行にも、同じコース図が出る
        o = self.store.outline(sid)
        self.assertTrue(o['edited'])
        self.assertEqual(o['lines'], [edge])
        j = self.call('/api/outline/reset', {'course': self.course})
        self.assertEqual(j['outline']['lines'], [])
        j = self.call('/api/outline', {'course': ''})
        self.assertFalse(j['ok'])

    def test_center_builds_from_closed_densified_guide(self):
        got = {}
        def build(lat, lon, *a):
            got['lat'], got['lon'] = lat, lon
            return {'lines': [], 'kinds': [], 'kerbs': [], 'complete': True, 'width_m': None}
        self.store.outlines.build = build
        # 真ん中へ寄せる一手は、縁が見つからないことにする（ネットを使わない）
        self.store.outlines.edges = lambda origin, x, y: (np.zeros((0, 4)), True)
        self.store.outlines.measure = lambda origin, gx, gy, nx, ny, segs, lo, hi=None: (np.full((len(gx), 2), np.nan), None, True)
        k = 111320.0 * math.cos(math.radians(CENTER[0]))
        sq = [[CENTER[0], CENTER[1]], [CENTER[0], CENTER[1] + 100 / k], [CENTER[0] + 100 / 111320.0, CENTER[1] + 100 / k],
              [CENTER[0] + 100 / 111320.0, CENTER[1]]]
        j = self.call('/api/outline/center', {'pts': sq})
        self.assertTrue(j['ok'], j)
        self.assertEqual(j['outline']['length_m'], 400)            # 4点を1周に閉じて 400 m
        self.assertGreaterEqual(len(got['lat']), 390)               # 1 m おきにしてから作る
        j = self.call('/api/outline/center', {'pts': [sq[0], [CENTER[0], CENTER[1] + 50 / k], [CENTER[0] + 10 / 111320.0, CENTER[1]]]})
        self.assertFalse(j['ok'])
        self.assertIn('短すぎ', j['error'])
        self.assertFalse(self.call('/api/outline/center', {'pts': [[1, 2]]})['ok'])


if __name__ == '__main__':
    unittest.main()
