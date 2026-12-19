"""動画の再生（web/video.js）を node で確かめる（node が無ければ飛ばす）。

SP-10-63：上の動画が sync の最後の点を越えても流れ続けていると、周の秒が出せず「周の終わり」と取り違えて止まっていた。
次の動画（10分ごとの章の次のファイル）へ移って再生を続けること。
"""
import json
import shutil
import subprocess
import unittest
from pathlib import Path

JS = Path(__file__).resolve().parent.parent / 'web' / 'video.js'
NODE = shutil.which('node')

SCRIPT = r'''
const fs = require('fs'), vm = require('vm');
class El {
  constructor(tag) { this.tag = tag; this.style = {}; this.kids = []; this.on = {}; this.classList = { toggle() {} }; this.textContent = ''; }
  append(...k) { this.kids.push(...k); }
  setAttribute() {} removeAttribute(a) { if (a === 'src') this._src = ''; }
  addEventListener(n, f) { (this.on[n] = this.on[n] || []).push(f); }
  fire(n) { for (const f of this.on[n] || []) f(); }
}
class Video extends El {
  constructor() { super('video'); this.currentTime = 0; this.paused = true; this.ended = false; this.playbackRate = 1; this._src = ''; }
  get src() { return this._src; }
  set src(u) { this._src = u; this.currentTime = 0; }
  load() {}
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}
let frame = null;
const videos = [];
const sandbox = {
  console,
  document: { createElement: (t) => { if (t === 'video') { const v = new Video(); videos.push(v); return v; } return new El(t); } },
  requestAnimationFrame: (f) => { frame = f; return 1; }, cancelAnimationFrame: () => { frame = null; },
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[process.argv.length - 1], 'utf8') + '\nthis.VideoPane = VideoPane;', sandbox);
const V = sandbox.VideoPane;
const states = [];
const box = new El('div');
V.init(box, { x: () => 'time', color: () => '#fff', rate: () => 1, onTime: () => {}, onPlayState: (on) => states.push(on), loop: () => false });
// 周は 20 秒。動画は2本：1本目は周の 0〜9.6 秒（sync はファイルの終わりより手前で終わる）、2本目は 9.9〜20 秒
const lap = { key: 'a', ref: true, label: '1', time_s: 20, video: [
  { url: '/media/s1/0', from: 0, to: 9.6, sync: [[590, 0], [599.6, 9.6]] },
  { url: '/media/s1/1', from: 9.9, to: 20, sync: [[0, 9.9], [10.1, 20]] },
] };
V.show({ laps: [lap] });
const a = videos[0];
const settle = () => { a.fire('loadedmetadata'); a.fire('seeked'); };
V.cursor(1, 'pin'); settle();
const out = { start: a.currentTime };
V.toggle(); settle();
a.currentTime = 595; frame(1000);
out.midPlaying = V.playing();
a.currentTime = 599.62;                 // sync の最後の点（599.6）を越えたが、動画はまだ流れている
frame(1100);
out.afterEdge = { playing: V.playing(), src: a.src, paused: a.paused };
settle();                               // 2本目を読み込んで動かし終えた
out.secondAt = a.currentTime;
a.currentTime = 3; frame(1200);
out.stillPlaying = V.playing();
out.states = states;
console.log(JSON.stringify(out));
'''


@unittest.skipUnless(NODE, 'node が無い')
class VideoTest(unittest.TestCase):
    def test_moves_to_next_file_past_last_sync_point(self):
        r = subprocess.run([NODE, '-e', SCRIPT, str(JS)], capture_output=True, text=True, encoding='utf-8', timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)
        o = json.loads(r.stdout)
        self.assertAlmostEqual(o['start'], 591.0)
        self.assertTrue(o['midPlaying'])
        self.assertTrue(o['afterEdge']['playing'])                 # 前はここで止まっていた
        self.assertEqual(o['afterEdge']['src'], '/media/s1/1')     # 次のファイルへ移った
        self.assertFalse(o['afterEdge']['paused'])
        self.assertAlmostEqual(o['secondAt'], 0.0)                 # 2本目の頭（周の 9.9 秒）から
        self.assertTrue(o['stillPlaying'])
        self.assertEqual(o['states'], [True])                      # 止まったと知らせていない


if __name__ == '__main__':
    unittest.main()
