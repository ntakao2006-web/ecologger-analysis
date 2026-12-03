"""本体へ入れる：コースの設定に保存して、PCのEcoLoggerアプリに入れてもらう（SP-14-4）。EcoLoggerは作りもの"""
import json
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from ecoanalysis import courses, logger, server  # noqa: E402
from tests.test_courses import API, setting  # noqa: E402


class FakeLogger:
    """EcoLoggerアプリの画面の裏の作りもの（/api/state と /api/op/…）"""

    def __init__(self):
        self.calls = []
        self.op = None
        self.refuse = None
        fake = self

        class H(BaseHTTPRequestHandler):
            def send(self, code, body):
                data = json.dumps(body).encode()
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.path == '/api/state':
                    return self.send(200, {'job': None, 'sd': [], 'now': {'op': fake.op}, 'course': {'connected': True, 'via': 'USB'}, 'time': 1.0})
                self.send(404, {'error': 'not found'})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)) or b'{}')
                if self.headers.get('X-Video-Collect') != '1':
                    return self.send(403, {'error': '操作の印が無い'})
                fake.calls.append((self.path, body))
                if fake.refuse:
                    return self.send(409, {'error': fake.refuse})
                if self.path == '/api/op/line_plan':
                    return self.send(200, {'ok': True, 'via': 'USB', 'direct': True, 'need_code': False, 'title': 'USBで、本体へ線を入れます。',
                                           'changes': ['線 1本 → 2本'], 'same': False, 'notes': [], 'by_name': None})
                if self.path == '/api/op/line_set':
                    fake.op = {'kind': 'line', 'running': False, 'ok': True, 'name': '線を入れる', 'via': 'USB', 'lines': ['入れました'], 'ended': 2.0}
                    return self.send(200, {'ok': True})
                if self.path == '/api/analysis_open':
                    return self.send(200, {'ok': True})
                if self.path == '/api/op/car_here':
                    return self.send(200, {'ok': True, 'lat': 35.03, 'lon': 137.46, 'yaw': 90.0, 'speed_kmh': 0.0, 'hacc_m': 1.2})
                self.send(404, {'error': 'not found'})

            def log_message(self, *a):
                pass

        self.srv = ThreadingHTTPServer(('127.0.0.1', 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class PutTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.dir = root / 'courses'
        self.dir.mkdir()
        self.line = {'lat': 35.0325221, 'lon': 137.4690887, 'bearing': 184.2, 'width_m': 40.0}
        (self.dir / 'tsukude.json').write_text(json.dumps(setting('tsukude', 'オートランド作手', self.line), ensure_ascii=False), encoding='utf-8')
        self.fake = FakeLogger()
        self.store = server.Store(root / 'home')
        self.store.courses_dir = self.dir
        self.store.logger_port = self.fake.port
        self.store.logger_wake = False
        self.srv, self.url = server.start(0, self.store)

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.fake.close()
        self.tmp.cleanup()

    def call(self, path, body):
        req = urllib.request.Request(self.url + path, data=json.dumps(body).encode(), headers=API, method='POST')
        try:
            with urllib.request.urlopen(req) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return json.loads(e.read())

    def test_plan_does_not_write_then_put_saves_and_sends_full_line(self):
        start = {'lat': 35.0330, 'lon': 137.4692, 'bearing': 184.0, 'width_m': 20.0}
        body = {'id': 'tsukude', 'line': self.line, 'sectors': [], 'start': start, 'goal': None}
        before = (self.dir / 'tsukude.json').read_bytes()
        j = self.call('/api/logger/put_plan', body)
        self.assertTrue(j['ok'], j)
        self.assertEqual(j['device']['via'], 'USB')
        self.assertTrue(any('スタートの線：足す' in c for c in j['file']['changes']), j['file'])
        self.assertEqual((self.dir / 'tsukude.json').read_bytes(), before)        # 確認では書かない
        path, sent = self.fake.calls[-1]
        self.assertEqual(path, '/api/op/line_plan')
        self.assertEqual(sent['course'], 'tsukude')
        self.assertEqual(sent['line']['start']['width_m'], 20.0)
        self.assertEqual(sent['line']['min_lap_s'], 15.0)                          # 1周の最短なども一緒に
        j = self.call('/api/logger/put', {**body, 'confirmed': True})
        self.assertTrue(j['ok'], j)
        d = json.loads((self.dir / 'tsukude.json').read_text(encoding='utf-8'))
        self.assertEqual(d['line']['start']['lat'], 35.0330)
        self.assertIsNone(d['line']['goal'])
        path, sent = self.fake.calls[-1]
        self.assertEqual(path, '/api/op/line_set')
        self.assertIs(sent['confirmed'], True)
        self.assertEqual(sent['line']['start']['lat'], 35.0330)
        op = self.call('/api/logger/op', {})
        self.assertTrue(op['op']['ok'])
        self.assertTrue(op['connected'])

    def test_refusal_text_comes_through(self):
        self.fake.refuse = 'PCに合言葉がありません。本体をUSBかテザリングでつないで…'
        j = self.call('/api/logger/put_plan', {'id': 'tsukude', 'line': self.line, 'sectors': []})
        self.assertFalse(j['ok'])
        self.assertIn('合言葉', j['error'])

    def test_car_here(self):
        j = self.call('/api/logger/car_here', {})
        self.assertTrue(j['ok'], j)
        self.assertEqual(j['yaw'], 90.0)

    def test_not_running(self):
        self.fake.close()
        j = self.call('/api/logger/car_here', {})
        self.assertFalse(j['ok'])
        self.assertIn('EcoLogger', j['error'])

    def test_keep_start_goal_when_not_given(self):
        start = {'lat': 35.0330, 'lon': 137.4692, 'bearing': 184.0, 'width_m': 20.0}
        courses.save(self.dir, 'tsukude', self.line, [], Path(self.tmp.name) / 'bak', start, None)
        courses.save(self.dir, 'tsukude', dict(self.line, width_m=35.0), [], Path(self.tmp.name) / 'bak')
        d = json.loads((self.dir / 'tsukude.json').read_text(encoding='utf-8'))
        self.assertEqual(d['line']['start']['width_m'], 20.0)
        self.assertEqual(courses.listing(self.dir)[0]['start']['width_m'], 20.0)

    def test_logger_runs_and_export(self):
        """ロガーの走行（SP-14-5）：EcoLoggerが書いた一覧を読み、書き出しが無ければEcoLoggerに頼む"""
        where = Path(self.tmp.name) / 'logger_runs.json'
        self.store.logger_runs_file = where
        req = urllib.request.Request(self.url + 'api/logger_runs', headers=API)
        with urllib.request.urlopen(req) as r:
            self.assertEqual(json.loads(r.read())['runs'], [])
        done = Path(self.tmp.name) / 'a.ecorun'
        done.mkdir()
        (done / 'session.json').write_text('{}', encoding='utf-8')
        where.write_text(json.dumps({'runs': [{'id': 'a', 'start': 1, 'ecorun': str(done)}, {'id': 'b', 'start': 2, 'ecorun': str(Path(self.tmp.name) / 'gone')}]}),
                         encoding='utf-8')
        with urllib.request.urlopen(req) as r:
            runs = json.loads(r.read())['runs']
        self.assertEqual([x['id'] for x in runs], ['b', 'a'])              # 新しい順
        self.assertIsNone(runs[0]['ecorun'])                               # 消えた書き出しは無いものとして
        j = self.call('/api/logger/export', {'id': 'b', 'video': False})
        self.assertTrue(j['ok'], j)
        self.assertEqual(self.fake.calls[-1], ('/api/analysis_open', {'id': 'b', 'video': False}))

    def test_launcher(self):
        home = Path(self.tmp.name) / 'h'
        self.assertIsNone(logger.launcher(home, None))
        (home / '.ecologger').mkdir(parents=True)
        (home / '.ecologger' / 'ecologger_app.json').write_text(json.dumps({'argv': [sys.executable, 'x.py'], 'cwd': 'c'}), encoding='utf-8')
        self.assertEqual(logger.launcher(home, None), ([sys.executable, 'x.py'], 'c'))


if __name__ == '__main__':
    unittest.main()
