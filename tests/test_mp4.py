"""MP4 の長さを箱の見出しから読む（ecoanalysis/mp4.py）と、動画の sync をファイルの両端まで延ばす（SP-10-63）"""
import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from ecoanalysis import mp4, session  # noqa: E402
from ecoanalysis.sample import write_sample  # noqa: E402


def box(kind, body):
    return struct.pack('>I4s', 8 + len(body), kind) + body


def mvhd(scale, dur, version=0):
    if version == 1:
        return box(b'mvhd', b'\x01\x00\x00\x00' + struct.pack('>QQIQ', 0, 0, scale, dur) + bytes(80))
    return box(b'mvhd', b'\x00\x00\x00\x00' + struct.pack('>IIII', 0, 0, scale, dur) + bytes(80))


def fake_mp4(path, scale=1000, dur=600529, version=0, moov_last=False, big_mdat=False):
    """作りものの MP4（ftyp・mdat・moov）。big_mdat なら mdat を64ビットの大きさで書く"""
    ftyp = box(b'ftyp', b'isom\x00\x00\x02\x00isom')
    data = bytes(1000)
    mdat = struct.pack('>I4sQ', 1, b'mdat', 16 + len(data)) + data if big_mdat else box(b'mdat', data)
    moov = box(b'moov', mvhd(scale, dur, version) + box(b'trak', bytes(20)))
    Path(path).write_bytes(ftyp + (mdat + moov if moov_last else moov + mdat))
    return path


class Mp4Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_duration(self):
        self.assertAlmostEqual(mp4.duration(fake_mp4(self.d / 'a.mp4')), 600.529)
        self.assertAlmostEqual(mp4.duration(fake_mp4(self.d / 'b.mp4', moov_last=True, big_mdat=True)), 600.529)   # moov が後ろ・64ビットの箱
        self.assertAlmostEqual(mp4.duration(fake_mp4(self.d / 'c.mp4', scale=48000, dur=48000 * 90, version=1)), 90.0)

    def test_not_mp4(self):
        (self.d / 'x.mp4').write_bytes(bytes(range(256)) * 40)
        self.assertIsNone(mp4.duration(self.d / 'x.mp4'))
        (self.d / 'e.mp4').write_bytes(b'')
        self.assertIsNone(mp4.duration(self.d / 'e.mp4'))
        self.assertIsNone(mp4.duration(self.d / 'none.mp4'))
        self.assertIsNone(mp4.duration(None))
        Path(self.d / 'cut.mp4').write_bytes(fake_mp4(self.d / 'f.mp4').read_bytes()[:40])                # 途中で切れている
        self.assertIsNone(mp4.duration(self.d / 'cut.mp4'))


class ReachEndsTest(unittest.TestCase):
    def test_extends_both_ends(self):
        sync = [[0.02, 100.0], [10.02, 110.01], [599.6, 699.6]]
        out = session.reach_ends(sync, 600.529)
        self.assertEqual(out[1:-1], sync)
        self.assertAlmostEqual(out[0][0], 0.0)
        self.assertAlmostEqual(out[0][1], 100.0 - 0.02 * (599.6 / 599.58), places=6)
        self.assertAlmostEqual(out[-1][0], 600.529)
        self.assertAlmostEqual(out[-1][1], 699.6 + 0.929 * (599.6 / 599.58), places=6)
        self.assertEqual(sync, [[0.02, 100.0], [10.02, 110.01], [599.6, 699.6]])   # 渡した sync は変えない

    def test_does_not_extend(self):
        sync = [[0.0, 100.0], [599.6, 699.6]]
        self.assertEqual(session.reach_ends(sync, None), sync)                # 長さが分からない
        self.assertEqual(session.reach_ends(sync, 599.6), sync)               # もう終わりまである
        self.assertEqual(session.reach_ends(sync, 599.0), sync)               # sync のほうが長い
        self.assertEqual(session.reach_ends(sync, 640.0), sync)               # 離れすぎ（合わせていない所）
        self.assertEqual(session.reach_ends([[5.0, 100.0], [10.0, 105.0]], None), [[5.0, 100.0], [10.0, 105.0]])   # 頭も離れすぎ


class LoadTest(unittest.TestCase):
    def test_load_extends_sync_to_file_length(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = write_sample(Path(tmp) / 'v.ecorun')
            (d / 'video').mkdir()
            fake_mp4(d / 'video' / '01.mp4', dur=100900)                  # 100.9 秒
            p = d / 'session.json'
            meta = json.loads(p.read_text(encoding='utf-8'))
            sync = [[0.0, 10.0], [100.0, 110.0]]
            meta['videos'] = [{'file': 'video/01.mp4', 'sync': sync}]
            p.write_text(json.dumps(meta), encoding='utf-8')
            s = session.load(d)
            self.assertEqual(s.videos[0]['sync'][:2], sync)
            self.assertAlmostEqual(s.videos[0]['sync'][-1][0], 100.9)
            self.assertAlmostEqual(s.videos[0]['sync'][-1][1], 110.9)
            self.assertAlmostEqual(session.video_seconds(s.videos[0]['sync'], 110.5), 100.5)   # 前は None（sync の外）
            self.assertEqual(s.meta['videos'][0]['sync'], sync)                                # 読んだ中身はそのまま


if __name__ == '__main__':
    unittest.main()
