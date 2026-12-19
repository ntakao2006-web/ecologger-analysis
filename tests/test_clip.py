"""動画を保存する（ecoanalysis/clip.py。SP-10-62）"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from ecoanalysis import clip  # noqa: E402


class ClipTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_safe_name(self):
        self.assertEqual(clip.safe_name('富士 7周 2:16.18'), '富士 7周 2_16.18.mp4')
        self.assertEqual(clip.safe_name('a/b\\c?*"<>|'), 'a_b_c______.mp4')
        self.assertEqual(clip.safe_name(''), '動画.mp4')
        self.assertEqual(clip.safe_name(' x. '), 'x.mp4')

    def test_copy_whole(self):
        a, b = self.dir / 'a.mp4', self.dir / 'b.mp4'
        a.write_bytes(b'A' * 10)
        b.write_bytes(b'B' * 20)
        self.assertEqual(clip.copy_whole([a], self.dir / 'one.mp4'), [str(self.dir / 'one.mp4')])
        self.assertEqual((self.dir / 'one.mp4').read_bytes(), b'A' * 10)
        got = clip.copy_whole([a, b], self.dir / 'two.mp4')                 # 2本なら _1・_2
        self.assertEqual(got, [str(self.dir / 'two_1.mp4'), str(self.dir / 'two_2.mp4')])
        self.assertEqual((self.dir / 'two_2.mp4').read_bytes(), b'B' * 20)
        with self.assertRaises(RuntimeError):
            clip.copy_whole([a], a)                                           # 元へは書かない
        self.assertEqual(a.read_bytes(), b'A' * 10)
        self.assertEqual(sorted(p.name for p in self.dir.iterdir() if p.name.endswith('.part')), [])

    def test_cut_needs_ffmpeg(self):
        with self.assertRaises(RuntimeError):
            clip.cut([], self.dir / 'x.mp4', ff='ffmpeg')

    @unittest.skipUnless(clip.ffmpeg(), 'ffmpeg が無い')
    def test_cut_joins_two_files(self):
        """2本の動画（10秒ずつ。キーフレームは1秒ごと）の 7〜10秒と 0〜4秒をつなぐと約7秒。名前に ' があってもよい"""
        ff = clip.ffmpeg()
        srcs = []
        for k in (1, 2):
            f = self.dir / f'{k:02d}.mp4'
            subprocess.run([ff, '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-f', 'lavfi',
                            '-i', 'sine=frequency=440', '-t', '10', '-g', '10', '-c:v', 'libx264', '-c:a', 'aac', str(f)],
                           check=True, capture_output=True)
            srcs.append(f)
        out = self.dir / "lap 'x'.mp4"
        self.assertEqual(clip.cut([(srcs[0], 7, 10), (srcs[1], 0, 4)], out), [str(out)])
        probe = ff[:-len(Path(ff).name)] + Path(ff).name.lower().replace('ffmpeg', 'ffprobe')
        dur = float(subprocess.run([probe, '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', str(out)],
                                   check=True, capture_output=True, text=True).stdout)
        self.assertAlmostEqual(dur, 7.0, delta=0.6)
        self.assertFalse(Path(str(out) + '.part.mp4').exists())
        with self.assertRaises(RuntimeError):                                # 読めない動画なら知らせる
            bad = self.dir / 'bad.mp4'
            bad.write_bytes(b'not a video')
            clip.cut([(bad, 0, 1)], self.dir / 'bad_out.mp4')
        self.assertFalse((self.dir / 'bad_out.mp4').exists())


if __name__ == '__main__':
    unittest.main()
