"""窓なしで裏で動く・AI が走行を開く・動画のコマ（SP-10-69）"""
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from ecoanalysis import ai, app, clip, mcp_server, server  # noqa: E402
from ecoanalysis.sample import write_sample  # noqa: E402


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def add_video(run, name='v.mp4'):
    """作りものの走行に動画を付ける。動画の秒 = 記録の秒 − 2"""
    subprocess.run([clip.ffmpeg(), '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=5:duration=120',
                    '-pix_fmt', 'yuv420p', str(run / name)], check=True, stdin=subprocess.DEVNULL)
    f = run / 'session.json'
    j = json.loads(f.read_text(encoding='utf-8'))
    j['videos'] = [{'file': name, 'sync': [[0.0, 2.0], [120.0, 122.0]]}]
    f.write_text(json.dumps(j, ensure_ascii=False), encoding='utf-8')


class HeadlessTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / '.ecologger-analysis'
        self.port = free_port()
        for p in (mock.patch.object(server, 'HOME', self.home), mock.patch.object(app, 'RUNNING', self.home / 'running.json'),
                  mock.patch.object(mcp_server, 'HOME', self.home), mock.patch.object(mcp_server, 'BACK_PORT', self.port),
                  mock.patch.object(mcp_server, 'PORT', free_port())):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.tmp.cleanup)
        self.sample = write_sample(Path(self.tmp.name) / 'sample.ecorun')

    def back(self, **kw):
        t = threading.Thread(target=app.run_headless, args=([], self.port), kwargs={'tick': 0.05, **kw}, daemon=True)
        t.start()
        self.wait(lambda: (app.ask_who(self.port) or {}).get('ready'))
        return t

    def wait(self, f, s=10):
        end = time.time() + s
        while not f():
            self.assertLess(time.time(), end)
            time.sleep(0.05)

    def window(self):
        srv, _ = server.start(0, server.Store(self.home))
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        app.write_running(srv.server_address[1])
        return srv

    def test_opens_last_runs_and_ends_when_idle(self):
        server.Store(self.home).save_last([str(self.sample.resolve())], [])
        t = self.back(idle=1.0)
        link = mcp_server.Link()
        v = json.loads(mcp_server.use_tool(link, 'get_view', {}))
        self.assertEqual([r['laps'] for r in v['runs']], [3])
        self.assertIn('窓なし', v['note'])
        with self.assertRaisesRegex(mcp_server.AppError, '窓が開いていない'):
            mcp_server.use_tool(link, 'show_on_screen', {'note': 'x'})
        self.assertEqual(app.run_headless([], self.port), 0)       # 2つ目は譲って終わる
        self.assertTrue(t.is_alive())
        self.assertFalse(app.RUNNING.exists())                    # 窓のアプリの起動の邪魔をしない
        self.assertFalse((self.home / 'recent.json').exists())    # 利用者の「最近」を変えない
        t.join(10)
        self.assertFalse(t.is_alive())

    def test_window_takes_over(self):
        server.Store(self.home).save_last([str(self.sample.resolve())], [])
        t = self.back(idle=60)
        link = mcp_server.Link()
        mcp_server.use_tool(link, 'get_laps', {'run': 's1'})
        win = self.window()
        t.join(10)
        self.assertFalse(t.is_alive())                            # 窓が開いたら裏は終わる
        win.store.open(self.sample)
        with self.assertRaisesRegex(mcp_server.AppError, '振り直され'):   # 前の番号のまま違う走行を答えない
            mcp_server.use_tool(link, 'get_trace', {'laps': ['s1:2'], 'channels': ['Speed']})
        self.assertIn('L1.Speed', mcp_server.use_tool(link, 'get_trace', {'laps': ['s1:2'], 'channels': ['Speed']}))
        self.assertEqual(app.run_headless([], self.port), 0)       # 窓があるなら起きない

    def test_does_not_end_while_answering(self):
        t = self.back(idle=0.3)
        gate = threading.Event()
        with mock.patch.object(ai, 'laps', lambda *a: gate.wait(10) and {'runs': []}):
            c = threading.Thread(target=mcp_server.call_app, args=(f'http://127.0.0.1:{self.port}/', 'ai/laps', {}))
            c.start()
            time.sleep(1.0)
            self.assertTrue(t.is_alive())
            gate.set()
            c.join(10)
        t.join(10)
        self.assertFalse(t.is_alive())

    def test_start_failure_is_told(self):
        proc = subprocess.Popen([sys.executable, '-c', 'raise SystemExit(1)'])
        self.home.mkdir(parents=True)
        (self.home / 'headless.log').write_text('x\nModuleNotFoundError: numpy', encoding='utf-8')
        with mock.patch.object(mcp_server, 'start_back', lambda: proc), self.assertRaisesRegex(mcp_server.AppError, 'numpy'):
            mcp_server.wake()
        with mock.patch.object(mcp_server, 'wake', side_effect=AssertionError), self.assertRaisesRegex(mcp_server.AppError, '知らない道具'):
            mcp_server.use_tool(mcp_server.Link(), 'nope', {})     # 知らない道具では起こさない

    def test_real_process(self):
        """本当に別のプロセスで起こす（作業場所は一時のフォルダー）"""
        env = {**os.environ, 'USERPROFILE': self.tmp.name, 'HOME': self.tmp.name}
        with mock.patch.dict(os.environ, env):
            p = subprocess.Popen([sys.executable, '-m', 'ecoanalysis', '--headless', '--port', str(self.port), str(self.sample)],
                                 cwd=ROOT, stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        try:
            self.wait(lambda: (app.ask_who(self.port) or {}).get('ready'), 40)
            j = json.loads(mcp_server.use_tool(mcp_server.Link(), 'get_laps', {}))
            self.assertEqual(j['runs'][0]['laps'], 3)
            self.window()
            self.assertEqual(p.wait(20), 0)
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()


class RunsAndFramesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = Path(self.tmp.name)
        self.plain = write_sample(d / 'A.ecorun')
        self.video = d / 'A_video.ecorun'
        shutil.copytree(self.plain, self.video)
        if clip.ffmpeg():
            add_video(self.video)
        self.st = server.Store(d / 'home')
        self.st.logger_runs_file = d / 'runs.json'
        self.st.logger_runs_file.write_text(json.dumps({'runs': [
            {'id': 'A', 'day': '2026-12-19', 'start': 200, 'course': 'fuji', 'course_name': '富士', 'ecorun': str(self.plain), 'ecorun_video': str(self.video)},
            {'id': 'B', 'day': '2026-11-01', 'start': 100, 'course': 'x', 'course_name': '別', 'ecorun': None, 'ecorun_video': None}]}), encoding='utf-8')

    def test_list_and_open(self):
        self.assertEqual([(r['run'], r['can_open'], r['open_as']) for r in ai.list_runs(self.st)['runs']], [('A', True, None), ('B', False, None)])
        self.assertEqual([r['run'] for r in ai.list_runs(self.st, '2026-11')['runs']], ['B'])
        self.assertEqual([r['run'] for r in ai.list_runs(self.st, course='富士')['runs']], ['A'])
        for bad in ('C', None, 'B', str(self.plain)):
            with self.assertRaises(ai.AiError):
                ai.open_run(self.st, bad)
        a = ai.open_run(self.st, 'A', video=False)
        self.assertFalse(a['already_open'])
        self.assertTrue(ai.open_run(self.st, 'A', video=False)['already_open'])
        b = ai.open_run(self.st, 'A')                              # 窓のアプリでは、開いている走行を勝手に閉じない
        self.assertIn(a['opened']['id'], b['note'])
        self.assertEqual(len(self.st.items), 2)
        self.assertEqual(ai.open_run(self.st, 'A', video=False)['opened']['id'], b['opened']['id'])

    def test_headless_swaps_plain_for_video(self):
        self.st.mode = 'headless'
        ai.open_run(self.st, 'A', video=False)
        b = ai.open_run(self.st, 'A')
        self.assertEqual(list(self.st.items), [b['opened']['id']])

    @unittest.skipUnless(clip.ffmpeg(), 'ffmpeg が無い')
    def test_frames(self):
        sid = ai.open_run(self.st, 'A')['opened']['id']
        lap = f'{sid}:1'
        start = next(x['start'] for x in self.st.items[sid]['laps'] if x['lap'] == 1)
        seen, real = [], clip.frame
        with mock.patch.object(clip, 'frame', lambda f, t, w, ff: seen.append(t) or real(f, t, w, ff)):
            r = ai.frames(self.st, {'lap': lap, 'from_s': 10, 'to_s': 20, 'count': 3})
        self.assertEqual(base64.b64decode(r['jpeg_base64'])[:2], b'\xff\xd8')
        self.assertEqual([f['lap_time_s'] for f in r['frames']], [10, 15, 20])
        for got, want in zip(sorted(seen), (10, 15, 20)):          # 動画の秒 = 記録の秒 − 2
            self.assertAlmostEqual(got, want + start - 2, delta=0.02)
        m = ai.frames(self.st, {'lap': lap, 'at_m': r['frames'][1]['dist_m']})
        self.assertAlmostEqual(m['frames'][0]['lap_time_s'], 15, delta=0.05)
        part = ai.frames(self.st, {'lap': lap, 'from_s': 55, 'to_s': 75, 'count': 2})
        self.assertEqual((len(part['frames']), part['missing']), (1, [75.0]))
        for bad in ({}, {'at_s': 1, 'from_s': 1, 'to_s': 2}, {'from_s': 1}, {'from_s': 2, 'to_s': 1}, {'from_s': 1, 'to_m': 2},
                    {'from_s': 1, 'to_s': 2, 'count': 13}, {'at_s': 999}, {'at_s': 'x'}):
            with self.assertRaises(ai.AiError, msg=bad):
                ai.frames(self.st, {'lap': lap, **bad})

    def test_frames_without_video(self):
        sid = ai.open_run(self.st, 'A', video=False)['opened']['id']
        with self.assertRaisesRegex(ai.AiError, '動画がありません'):
            ai.frames(self.st, {'lap': f'{sid}:1', 'at_s': 5})


if __name__ == '__main__':
    unittest.main()
