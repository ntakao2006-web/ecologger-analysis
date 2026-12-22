"""AI に見せる（ecoanalysis/ai.py・mcp_server.py・web/aiview.js、SP-10-65）"""
import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from ecoanalysis import __version__, ai, mcp_server, server  # noqa: E402
from ecoanalysis.sample import write_sample  # noqa: E402

API = {'X-EcoAnalysis': '1', 'Content-Type': 'application/json'}
NODE = shutil.which('node')


class AiApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.sample = write_sample(Path(cls.tmp.name) / 'sample.ecorun')
        cls.srv, cls.url = server.start(0, server.Store(Path(cls.tmp.name) / 'home'))
        cls.sid = cls.api('open', {'path': str(cls.sample)})[1]['session']['id']
        cls.api('sections/auto', {'id': cls.sid, 'lap': 2})
        cls.k1, cls.k2 = f'{cls.sid}:1', f'{cls.sid}:2'

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.tmp.cleanup()

    @classmethod
    def api(cls, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(cls.url + 'api/' + path, data=data, headers=API)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read())

    def overlay(self):
        return self.api('overlay', {'laps': [{'id': self.sid, 'lap': 1}, {'id': self.sid, 'lap': 2}], 'mode': 'app',
                                    'channels': ['Speed', 'RPM']})[1]

    def put_view(self, **kw):
        body = {'mode': 'app', 'axis': 'dist', 'align': 'lap', 'laps': [self.k1, self.k2], 'ref': self.k2,
                'channels': ['Speed', 'RPM'], **kw}
        code, j = self.api('ai/view', body)
        self.assertEqual(code, 200, j)

    def test_view_before_screen(self):
        st = server.Store(Path(self.tmp.name) / 'home2')
        j = ai.view(st)
        self.assertIsNone(j['screen'])
        self.assertIn('まだ', j['note'])

    def test_view_cursor_and_range(self):
        o = self.overlay()
        ref = o['laps'][1]
        # カーソルは基準の周の 900 m。基準の周がそこを通った秒を、画面と同じように周ごとに渡す
        import numpy as np
        t_ref = float(np.interp(900, ref['track']['s'], ref['track']['t']))
        t1 = float(np.interp(900, o['laps'][0]['track']['s'], o['laps'][0]['track']['t']))
        self.put_view(cursor={'x': 900, 'at': {self.k1: t1, self.k2: t_ref}},
                      range={'x': [800, 1000], 'at': {self.k1: [t1 - 3, t1 + 3], self.k2: [t_ref - 3, t_ref + 2]}, 'zoomed': True})
        code, j = self.api('ai/view')
        self.assertEqual(code, 200, j)
        scr = j['screen']
        self.assertEqual([x['key'] for x in scr['laps']], [self.k1, self.k2])
        self.assertEqual([x['ref'] for x in scr['laps']], [False, True])
        self.assertAlmostEqual(scr['laps'][0]['vs_ref_s'], 1.5, delta=0.01)       # 62.0 − 60.5 秒
        self.assertEqual([s['name'] for s in scr['sections']], ['区1', '区2'])
        cur = scr['cursor']
        self.assertEqual(cur['section'], '区1')                                   # 区2 の頭は 977 m
        l1, l2 = cur['laps']
        self.assertAlmostEqual(l1['dist_m'], 900, delta=1.0)
        self.assertGreater(l1['gap_s'], 0)                                       # 1周目のほうが遅い
        self.assertNotIn('gap_s', l2)
        sp = float(np.interp(t_ref, ref['t'], ref['channels']['Speed']))
        self.assertAlmostEqual(l2['values']['Speed'], sp, delta=0.05)
        rng = scr['range']
        self.assertTrue(rng['zoomed'])
        self.assertAlmostEqual(rng['laps'][0]['took_s'], 6.0, places=3)
        self.assertAlmostEqual(rng['laps'][0]['vs_ref_s'], 1.0, places=3)
        self.assertIn('Speed', rng['laps'][1]['values'])
        self.assertTrue(any(c.startswith('Speed[km/h]') for c in scr['available_channels']))
        # 同じものがまた届いても、いつからその状態かは変えない
        since = self.srv.store.view['since']
        self.put_view(cursor={'x': 900, 'at': {self.k1: t1, self.k2: t_ref}},
                      range={'x': [800, 1000], 'at': {self.k1: [t1 - 3, t1 + 3], self.k2: [t_ref - 3, t_ref + 2]}, 'zoomed': True})
        self.assertEqual(self.srv.store.view['since'], since)

    def test_view_rejects_bad_shapes(self):
        for bad in ({'laps': 'x'}, {'laps': ['s1']}, {'laps': [self.k1], 'ref': self.k2}, {'mode': 'x'},
                    {'laps': [self.k1], 'cursor': {'x': 'a'}}, {'laps': [self.k1], 'cursor': {'x': 1, 'at': {self.k2: 1}}},
                    {'laps': [self.k1], 'range': {'x': [5, 1]}}, {'channels': [1]}, {'laps': [self.k1] * 9}):
            self.assertEqual(self.api('ai/view', bad)[0], 400, bad)

    def test_view_with_closed_run(self):
        self.put_view()
        st = server.Store(Path(self.tmp.name) / 'home3')
        st.view = self.srv.store.view
        j = ai.view(st)
        self.assertIn('読めません', j['note'])

    def test_laps(self):
        code, j = self.api('ai/laps', {})
        self.assertEqual(code, 200, j)
        r = j['runs'][0]
        self.assertEqual(r['columns'][:2], ['lap', 'time_s'])
        self.assertIn('区2', r['columns'])
        self.assertEqual([x[0] for x in r['rows']], [1, 2, 3])
        self.assertEqual(r['best_lap_s'], 60.5)
        self.assertEqual(self.api('ai/laps', {'run': 's999'})[0], 400)

    def test_trace(self):
        self.put_view()
        code, j = self.api('ai/trace', {'from': 100, 'to': 200, 'step': 10})
        self.assertEqual(code, 200, j)
        lines = j['csv'].split('\n')
        self.assertEqual(lines[0].split(','), ['dist_m', 'L1.t', 'L1.gap', 'L1.Speed', 'L1.RPM', 'L2.t', 'L2.Speed', 'L2.RPM'])
        self.assertEqual(len(lines), 12)
        self.assertEqual(lines[1].split(',')[0], '100')
        self.assertTrue(j['legend']['L2']['ref'])
        # 時間の横軸・刻みを決めない・行が多すぎれば刻みを広げる
        code, j = self.api('ai/trace', {'axis': 'time', 'channels': ['Speed']})
        self.assertEqual(code, 200, j)
        self.assertLessEqual(j['rows'], ai.DEFAULT_ROWS + 1)
        self.assertEqual(j['csv'].split('\n')[0].split(',')[:3], ['lap_time_s', 'L1.dist', 'L1.gap'])
        code, j = self.api('ai/trace', {'step': 0.001})
        self.assertLessEqual(j['rows'], ai.MAX_ROWS + 1)
        code, j = self.api('ai/trace', {'channels': ['Nope']})
        self.assertEqual(j['missing'], {'Nope': [self.k1, self.k2]})
        for bad in ({'laps': ['x']}, {'axis': 'x'}, {'from': 'a'}, {'from': 500, 'to': 100}, {'channels': 'Speed'}, {'step': -1}):
            self.assertEqual(self.api('ai/trace', bad)[0], 400, bad)

    def test_sections(self):
        self.put_view()
        code, j = self.api('ai/sections', {})
        self.assertEqual(code, 200, j)
        self.assertEqual([s['name'] for s in j['sections']], ['区1', '区2'])
        l1, l2 = j['laps']
        self.assertEqual(len(l1['sections']), 2)
        self.assertAlmostEqual(sum(s['vs_ref_s'] for s in l1['sections']), 1.5, delta=0.01)
        self.assertIsNone(l2['sections'][0]['vs_ref_s'])
        self.assertIn('min_kmh', l1['sections'][1])
        self.assertTrue(l1['brakes'] and l1['brakes'][0]['section'] == '区2')

    def screen(self, answer, seen):
        """画面の代わり：頼みを取りに来て、answer(頼み) の結果を知らせる（1つ受けたら終わる）"""
        def run():
            for _ in range(100):
                j = self.api('ai/take', {})[1]
                if j['cmd']:
                    seen.append(j['cmd'])
                    self.api('ai/done', {'id': j['cmd']['id'], **answer(j['cmd'])})
                    return
                time.sleep(0.05)
        th = threading.Thread(target=run, daemon=True)
        th.start()
        return th

    def test_show_round_trip(self):
        # 画面で示す（SP-10-66）：頼みを置き、画面が取りに来て動かし終えたら、動いたあとの画面を返す
        self.put_view()
        seen = []
        th = self.screen(lambda c: {'ok': True, 'did': ['カーソルをそこへ置いた']}, seen)
        code, j = self.api('ai/show', {'at_m': 950, 'from_m': 900, 'to_m': 1100, 'note': '1コーナーの手前'})
        th.join(5)
        self.assertEqual(code, 200, j)
        self.assertTrue(j['shown'])
        self.assertEqual(j['did'], ['カーソルをそこへ置いた'])
        self.assertIn('screen', j)
        c = seen[0]
        self.assertEqual((c['at'], c['range'], c['note']), ({'m': 950.0}, [{'m': 900.0}, {'m': 1100.0}], '1コーナーの手前'))
        self.assertIsNone(self.api('ai/take', {})[1]['cmd'])          # 取ったら消える
        # 画面が断れば、その理由を返す
        th = self.screen(lambda c: {'ok': False, 'error': '区間を直している途中'}, [])
        code, j = self.api('ai/show', {'laps': [self.k1], 'axis': 'time'})
        th.join(5)
        self.assertEqual(code, 400)
        self.assertIn('区間を直している途中', j['error'])

    def test_show_times_out(self):
        self.put_view()
        st = self.srv.store
        with self.assertRaises(ai.AiError) as e:
            ai.show(st, {'note': 'だれも取りに来ない'}, wait=0.2)
        self.assertIn('受け取りませんでした', str(e.exception))
        self.assertIsNone(st.ai_cmd)                                   # 遅れて来た画面が古い頼みで動かない

    def test_show_rejects_bad_shapes(self):
        self.put_view()
        st = self.srv.store
        for bad in ({}, {'laps': ['x']}, {'laps': [f'{self.sid}:99']}, {'laps': ['s999:1']}, {'ref': f'{self.sid}:3'},
                    {'axis': 'x'}, {'at_m': 1, 'at_s': 1}, {'at_m': 'a'}, {'from_m': 1}, {'from_m': 1, 'to_s': 2},
                    {'from_m': 5, 'to_m': 1}, {'note': 'x' * 201}, {'add_channels': 'Speed'}, {'add_channels': ['a'] * 9}):
            with self.assertRaises(ai.AiError, msg=bad):
                ai.check_show(st, bad)
        c = ai.check_show(st, {'laps': [self.k2, self.k1], 'ref': self.k1, 'at_s': 12.5, 'add_channels': ['RPM', 'RPM']})
        self.assertEqual((c['laps'], c['ref'], c['at'], c['add_channels']), ([self.k2, self.k1], self.k1, {'s': 12.5}, ['RPM']))
        saved = st.view
        st.view = None
        try:
            with self.assertRaises(ai.AiError):                        # 周を選んでいない画面に位置だけは示せない
                ai.check_show(st, {'at_m': 10})
            ai.check_show(st, {'note': 'ひとことだけなら出せる'})
        finally:
            st.view = saved


class McpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.sample = write_sample(Path(cls.tmp.name) / 'sample.ecorun')
        cls.srv, cls.url = server.start(0, server.Store(Path(cls.tmp.name) / 'home'))
        cls.sid = cls.srv.store.open(cls.sample)['id']

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.tmp.cleanup()

    def talk(self, msgs, url=None):
        """MCP サーバーを別のプロセスで動かし（Claude Code と同じ形）、頼みを送って返事を読む"""
        lines = '\n'.join(m if isinstance(m, str) else json.dumps(m, ensure_ascii=False) for m in msgs) + '\n'
        p = subprocess.run([sys.executable, '-I', str(ROOT / 'ecoanalysis' / 'mcp_server.py'), '--url', url or self.url],
                           input=lines.encode('utf-8'), capture_output=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr.decode('utf-8', 'replace'))
        return [json.loads(x) for x in p.stdout.decode('utf-8').splitlines() if x.strip()]

    def test_version(self):
        self.assertEqual(mcp_server.VERSION, __version__)
        self.assertEqual(mcp_server.PORT, server.PORT)

    def test_handshake_and_tools(self):
        got = self.talk([
            {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
             'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 't', 'version': '1'}}},
            {'jsonrpc': '2.0', 'method': 'notifications/initialized'},
            {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'},
            {'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {'name': 'get_laps', 'arguments': {}}},
            {'jsonrpc': '2.0', 'id': 4, 'method': 'tools/call',
             'params': {'name': 'get_trace', 'arguments': {'laps': [f'{self.sid}:2'], 'channels': ['Speed'], 'from': 0, 'to': 50, 'step': 10}}},
            {'jsonrpc': '2.0', 'id': 5, 'method': 'tools/call',
             'params': {'name': 'get_lap_stats', 'arguments': {'run': self.sid, 'channels': ['Speed']}}},
            {'jsonrpc': '2.0', 'id': 6, 'method': 'tools/call', 'params': {'name': 'get_trace', 'arguments': {}}},
            {'jsonrpc': '2.0', 'id': 7, 'method': 'nope'},
            {'jsonrpc': '2.0', 'id': 8, 'method': 'ping'},
        ])
        self.assertEqual([m['id'] for m in got], [1, 2, 3, 4, 5, 6, 7, 8])      # 通知には返さない
        self.assertEqual(got[0]['result']['protocolVersion'], '2025-06-18')
        self.assertIn('get_view', got[0]['result']['instructions'])
        self.assertEqual({t['name'] for t in got[1]['result']['tools']},
                         {'get_view', 'get_laps', 'get_trace', 'get_sections', 'get_lap_stats', 'show_on_screen',
                          'list_runs', 'open_run', 'get_frames'})
        laps = json.loads(got[2]['result']['content'][0]['text'])
        self.assertEqual(laps['runs'][0]['id'], self.sid)
        head, csv = got[3]['result']['content'][0]['text'].split('\n', 1)
        self.assertEqual(json.loads(head)['rows'], 6)
        self.assertTrue(csv.startswith('dist_m,L1.t,L1.Speed\n0,'))
        stats = json.loads(got[4]['result']['content'][0]['text'])
        self.assertEqual(len(stats['laps']['1']['Speed']), 3)
        self.assertTrue(got[5]['result']['isError'])                            # 画面で周を選んでいない
        self.assertIn('周を選んでいません', got[5]['result']['content'][0]['text'])
        self.assertEqual(got[6]['error']['code'], -32601)
        self.assertEqual(got[7]['result'], {})

    def test_app_not_running(self):
        got = self.talk([{'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'get_view', 'arguments': {}}}],
                        url='http://127.0.0.1:9/')
        self.assertTrue(got[0]['result']['isError'])
        self.assertIn('開いていません', got[0]['result']['content'][0]['text'])

    def test_bad_line(self):
        got = self.talk(['x', '[1]'])
        self.assertEqual([m['error']['code'] for m in got], [-32700, -32600])


@unittest.skipUnless(NODE, 'node が無い')
class AiViewJsTest(unittest.TestCase):
    def test_build(self):
        script = r'''
const fs = require('fs'), vm = require('vm');
const sb = { console, setInterval, clearInterval };
vm.createContext(sb);
vm.runInContext(fs.readFileSync(process.argv[process.argv.length - 1], 'utf8') + '\nthis.AiView = AiView;', sb);
const A = sb.AiView;
const laps = [{ key: 's1:1', ref: false, time_s: 62 }, { key: 's1:2', ref: true, time_s: 60.5 }];
const lapTime = (l, x) => (x < 0 || x > 1000 ? null : x / (l.ref ? 20 : 19));
const out = {};
out.none = A.build({ mode: 'app', axis: 'dist', align: 'lap', overlay: null, channels: [], cursor: 5, range: [0, 1], lapTime });
out.full = A.build({ mode: 'app', axis: 'dist', align: 'lap', overlay: { laps }, channels: ['Speed'], cursor: 380,
                     range: [-10, 1200], full: [0, 1000], lapTime });
out.zoom = A.build({ mode: 'app', axis: 'dist', align: 'lap', overlay: { laps }, channels: [], cursor: null,
                     range: [200, 400], full: [0, 1000], lapTime });
console.log(JSON.stringify(out));
'''
        p = subprocess.run([NODE, '-e', script, str(ROOT / 'web' / 'aiview.js')], capture_output=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr.decode('utf-8', 'replace'))
        out = json.loads(p.stdout)
        self.assertEqual(out['none']['laps'], [])
        self.assertIsNone(out['none']['cursor'])
        self.assertIsNone(out['none']['range'])
        f = out['full']
        self.assertEqual((f['laps'], f['ref']), (['s1:1', 's1:2'], 's1:2'))
        self.assertAlmostEqual(f['cursor']['at']['s1:2'], 19.0)
        self.assertEqual(f['range']['at']['s1:1'], [0, 62])                     # 周の外の端は、周の頭・終わりで止める
        self.assertFalse(f['range']['zoomed'])
        z = out['zoom']
        self.assertTrue(z['range']['zoomed'])
        self.assertAlmostEqual(z['range']['at']['s1:2'][1], 20.0)
        self.assertIsNone(z['cursor'])
        # 画面が読む順：aiview.js は app.js より前
        html = (ROOT / 'web' / 'index.html').read_text(encoding='utf-8')
        self.assertLess(html.index('src="aiview.js"'), html.index('src="app.js"'))
        # 頼みを取りに来る（SP-10-66）：動かし終えたら、動いたあとの画面を送ってから done を知らせる
        script2 = r'''
const fs = require('fs'), vm = require('vm');
const sb = { console, setInterval, clearInterval };
vm.createContext(sb);
vm.runInContext(fs.readFileSync(process.argv[process.argv.length - 1], 'utf8') + '\nthis.AiView = AiView;', sb);
const log = [];
let cursor = 100, given = false;
const laps = [{ key: 's1:1', ref: true, time_s: 60 }];
sb.AiView.start(() => ({ mode: 'app', axis: 'dist', align: 'lap', overlay: { laps }, channels: [], cursor, range: null, full: null,
                         lapTime: (l, x) => x / 10 }),
  async (b) => { log.push(['view', b.cursor.x]); },
  { take: async () => { if (given) return null; given = true; return { id: 7, at: { m: 300 } }; },
    run: async (c) => { cursor = c.at.m; log.push(['run', c.id]); return { ok: true, did: ['x'] }; },
    done: async (id, r) => { log.push(['done', id, r.ok]); } });
setTimeout(() => { console.log(JSON.stringify(log)); process.exit(0); }, 1800);
'''
        p = subprocess.run([NODE, '-e', script2, str(ROOT / 'web' / 'aiview.js')], capture_output=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr.decode('utf-8', 'replace'))
        self.assertEqual(json.loads(p.stdout)[:4], [['view', 100], ['run', 7], ['view', 300], ['done', 7, True]])
        html = (ROOT / 'web' / 'app.js').read_text(encoding='utf-8')
        self.assertIn('run: aiShow', html)
        # 送った本文は裏で受け取れる形（ai.check_view が通す）
        ai.check_view(f)
        ai.check_view(z)


if __name__ == '__main__':
    unittest.main()
