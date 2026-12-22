"""動画の再生（web/video.js）を node で確かめる（node が無ければ飛ばす）。

SP-10-63：上の動画が sync の最後の点を越えても流れ続けていると、周の秒が出せず「周の終わり」と取り違えて止まっていた。
次の動画（10分ごとの章の次のファイル）へ移って再生を続けること。
SP-10-67：その切れ目で src を差し替えると、読み込み直す間に絵が一瞬消えていた。見えない2つ目の <video> に次のファイルを
先に開いて待たせておき、切れ目で入れ替えること（見える方の src は変えない）。前の方は止めずにファイルの終わりまで鳴らし切る
（カメラの章の頭は 25 ms ほど音が無いので、すぐ止めると音が途切れた）。
"""
import json
import shutil
import subprocess
import unittest
from pathlib import Path

JS = Path(__file__).resolve().parent.parent / 'web' / 'video.js'
NODE = shutil.which('node')

HARNESS = r'''
const fs = require('fs'), vm = require('vm');
class El {
  constructor(tag) { this.tag = tag; this.style = {}; this.kids = []; this.on = {}; this.classList = { toggle() {} }; this.textContent = ''; }
  append(...k) { this.kids.push(...k); }
  setAttribute() {} removeAttribute(a) { if (a === 'src') this._src = ''; }
  addEventListener(n, f) { (this.on[n] = this.on[n] || []).push(f); }
  fire(n) { for (const f of this.on[n] || []) f(); }
}
class Video extends El {
  constructor() { super('video'); this.currentTime = 0; this.paused = true; this.ended = false; this.playbackRate = 1; this._src = ''; this.srcSets = 0; this.readyState = 0; }
  get src() { return this._src; }
  set src(u) { this._src = u; this.currentTime = 0; this.srcSets++; this.readyState = 0; }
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
  setTimeout: () => 0,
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
'''

SCRIPT = HARNESS + r'''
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

# 待たせる方（videos[1]）が次のファイルを読み終えてから切れ目に来る。DUR は1本目のファイルの長さ（null なら分からない）
SWAP = HARNESS + r'''
const a = videos[0], b = videos[1];
const ready = (v) => { v.readyState = 4; v.fire('loadedmetadata'); v.fire('seeked'); };
if (DUR !== null) a.duration = DUR;
V.cursor(1, 'pin'); ready(a);
const out = { spareSrc: b.src, spareAt: b.currentTime, spareHidden: b.style.visibility };
ready(b);
V.toggle(); ready(a);
const aSets = a.srcSets, bSets = b.srcSets;
a.currentTime = 599.62; frame(1100);
out.afterEdge = { playing: V.playing(), aSrc: a.src, aPaused: a.paused, aVis: a.style.visibility,
                  bPaused: b.paused, bVis: b.style.visibility, bAt: b.currentTime,
                  aReloaded: a.srcSets !== aSets, bReloaded: b.srcSets !== bSets };
a.fire('ended'); a.paused = true;          // 前の方がファイルの終わりまで鳴り終えた
out.afterEnd = { aPaused: a.paused, aMuted: a.muted, aAt: a.currentTime, aVis: a.style.visibility };
b.currentTime = 3; frame(1200);
out.stillPlaying = V.playing();
out.states = states;
console.log(JSON.stringify(out));
'''


# 理論ベストのつないだ周（SP-10-68）：区間の境目（周の 10 秒）で、同じファイルの 410 秒の所から 20 秒の所へ飛ぶ
STITCH = HARNESS.replace("""V.show({ laps: [lap] });""", """
lap.video = [
  { url: '/media/s1/0', from: 0, to: 10, sync: [[400, 0], [410, 10]], src: { label: '5周' } },
  { url: '/media/s1/0', from: 10, to: 20, sync: [[20, 10], [30, 20]], src: { label: '7周' } },
];
V.show({ laps: [lap] });""") + r'''
const a = videos[0], b = videos[1];
const ready = (v) => { v.readyState = 4; v.fire('loadedmetadata'); v.fire('seeked'); };
V.cursor(1, 'pin'); ready(a);
const out = { spareSrc: b.src, spareHidden: b.style.visibility };
ready(b);
out.spareAt = b.currentTime;
V.toggle(); ready(a);
const aSets = a.srcSets, bSets = b.srcSets;
a.currentTime = 409.97; frame(1100);
out.afterEdge = { playing: V.playing(), aPaused: a.paused, aVis: a.style.visibility, aAt: a.currentTime,
                  bPaused: b.paused, bVis: b.style.visibility, bAt: b.currentTime,
                  aReloaded: a.srcSets !== aSets, bReloaded: b.srcSets !== bSets };
b.currentTime = 25; frame(1200);
out.pos = box.kids[0].kids[0].kids[2].textContent;
out.stillPlaying = V.playing();
console.log(JSON.stringify(out));
'''


def run_swap(dur):
    js = SWAP.replace('DUR', 'null' if dur is None else repr(dur))
    r = subprocess.run([NODE, '-e', js, str(JS)], capture_output=True, text=True, encoding='utf-8', timeout=20)
    if r.returncode:
        raise AssertionError(r.stderr)
    return json.loads(r.stdout)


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

    def test_swaps_to_preloaded_next_file_at_edge(self):
        o = run_swap(None)
        self.assertEqual(o['spareSrc'], '/media/s1/1')             # 次のファイルを先に開いておく
        self.assertAlmostEqual(o['spareAt'], 0.0)
        self.assertEqual(o['spareHidden'], 'hidden')
        e = o['afterEdge']
        self.assertTrue(e['playing'])
        self.assertFalse(e['aReloaded'])                           # 見えていた方を読み込み直さない（前はここで絵が消えた）
        self.assertFalse(e['bReloaded'])
        self.assertEqual(e['aSrc'], '/media/s1/0')
        self.assertTrue(e['aPaused'])
        self.assertEqual(e['aVis'], 'hidden')
        self.assertEqual(e['bVis'], 'visible')                     # 待たせていた方が見える
        self.assertFalse(e['bPaused'])                             # 流れたまま
        self.assertAlmostEqual(e['bAt'], 0.0)
        self.assertTrue(o['stillPlaying'])
        self.assertEqual(o['states'], [True])

    def test_old_file_plays_out_its_tail(self):
        o = run_swap(599.65)                                       # 切れ目（599.62）からファイルの終わりまで 30 ms
        e = o['afterEdge']
        self.assertFalse(e['aPaused'])                             # 前の方は止めずに鳴らし切る
        self.assertEqual(e['aVis'], 'hidden')                      # 絵は次の方
        self.assertEqual(e['bVis'], 'visible')
        self.assertFalse(e['bPaused'])
        self.assertFalse(e['aReloaded'])
        a = o['afterEnd']
        self.assertTrue(a['aPaused'])
        self.assertTrue(a['aMuted'])
        self.assertAlmostEqual(a['aAt'], 590.0)                    # 鳴り終えたら、周の頭で待たせる
        self.assertTrue(o['stillPlaying'])
        self.assertEqual(o['states'], [True])

    def test_jumps_within_same_file_at_stitch_point(self):
        r = subprocess.run([NODE, '-e', STITCH, str(JS)], capture_output=True, text=True, encoding='utf-8', timeout=20)
        self.assertEqual(r.returncode, 0, r.stderr)
        o = json.loads(r.stdout)
        self.assertEqual(o['spareSrc'], '/media/s1/0')             # 同じファイルでも、次の区間の所で待たせておく
        self.assertAlmostEqual(o['spareAt'], 20.0)
        self.assertEqual(o['spareHidden'], 'hidden')
        e = o['afterEdge']
        self.assertTrue(e['playing'])
        self.assertEqual(e['bVis'], 'visible')                     # 待たせていた方へ入れ替える
        self.assertFalse(e['bPaused'])
        self.assertAlmostEqual(e['bAt'], 20.0)
        self.assertEqual(e['aVis'], 'hidden')
        self.assertTrue(e['aPaused'])
        self.assertAlmostEqual(e['aAt'], 400.0)                    # 前の方は、次に待たせる所（周の頭）へ
        self.assertFalse(e['aReloaded'])
        self.assertFalse(e['bReloaded'])
        self.assertIn('7周', o['pos'])                              # 見出しに、どの周の所か
        self.assertTrue(o['stillPlaying'])


if __name__ == '__main__':
    unittest.main()
