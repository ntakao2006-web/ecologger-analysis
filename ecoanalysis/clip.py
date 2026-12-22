"""動画を保存する（SP-10-62）。いつもの再生ソフトで大きく見たいとき用。

- 周だけ：ffmpeg で、周にかかる動画（10分ごとの章をまたげば2本）から周の所だけを切り出してつなぐ。
  写し直さない（-c copy）ので数秒で終わる。切れるのはキーフレームの所なので、頭は周の頭より少し前からになる
- まるごと：周にかかる動画ファイルをそのまま写す（ffmpeg が無い機器でも使える）。2本以上なら名前に _1・_2 を付ける
"""
import glob
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np

BAD = '<>:"/\\|?*'


def ffmpeg():
    """ffmpeg の場所（無ければ None）。PATH か、winget で入れた Gyan.FFmpeg（EcoLoggerの書き出しと同じ探し方）"""
    p = shutil.which('ffmpeg')
    if p:
        return p
    for pat in (r'~\AppData\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe',
                r'~\AppData\Local\Packages\Claude_*\LocalCache\Local\Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe'):
        hits = sorted(glob.glob(os.path.expanduser(pat)))
        if hits:
            return hits[-1]
    return None


def safe_name(name, ext='.mp4'):
    """ファイルの名前に使えない字を除いた名前（拡張子つき）"""
    s = ''.join('_' if c in BAD or ord(c) < 32 else c for c in str(name or '')).strip(' .') or '動画'
    return s[:120] + ext


def _quote(path):
    # concat の一覧の書き方：'…' でくくり、中の ' は '\'' にする
    return "'" + str(path).replace('\\', '/').replace("'", "'\\''") + "'"


def cut(parts, out, ff=None, timeout=600):
    """parts：[(ファイル, 頭の秒, 終わりの秒)]（動画の秒）。順につないで out（.mp4）へ書く。うまくいかなければ RuntimeError"""
    ff = ff or ffmpeg()
    if not ff:
        raise RuntimeError('ffmpeg が見つかりません（winget install --id Gyan.FFmpeg -e で入れられます）')
    if not parts:
        raise RuntimeError('切り出す所がありません')
    lines = []
    for f, a, b in parts:
        lines += [f'file {_quote(Path(f).resolve())}', f'inpoint {max(0.0, float(a)):.3f}', f'outpoint {float(b):.3f}']
    fd, lst = tempfile.mkstemp(suffix='.txt', prefix='ecoanalysis_cut_')
    tmp = Path(str(out) + '.part.mp4')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            fh.write('ffconcat version 1.0\n' + '\n'.join(lines) + '\n')
        r = subprocess.run([ff, '-hide_banner', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', lst,
                            '-map', '0', '-c', 'copy', '-movflags', '+faststart', str(tmp)],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=timeout,
                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if r.returncode != 0 or not tmp.is_file() or tmp.stat().st_size == 0:
            raise RuntimeError('切り出せませんでした：' + (r.stderr.strip().splitlines() or ['ffmpeg が止まりました'])[-1])
        os.replace(tmp, out)
    except subprocess.TimeoutExpired as e:
        raise RuntimeError('切り出しが時間内に終わりませんでした') from e
    finally:
        for p in (lst, tmp):
            try:
                os.unlink(p)
            except OSError:
                pass
    return [str(out)]


def frame(path, t, width, ff, timeout=30):
    """動画の t 秒のコマを、横 width に縮めた (縦, 横, 3) の配列で返す（SP-10-69）。コマが無ければ None"""
    r = subprocess.run([ff, '-hide_banner', '-v', 'error', '-threads', '2', '-ss', f'{max(0.0, float(t)):.3f}', '-i', str(path),
                        '-frames:v', '1', '-an', '-vf', f'scale={width}:-2', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
                       stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    h = len(r.stdout) // (width * 3)
    if r.returncode != 0 or h == 0:
        return None
    return np.frombuffer(r.stdout[:h * width * 3], np.uint8).reshape(h, width, 3)


def sheet(frames, cols, ff, timeout=30):
    """コマ（横の幅は同じ）を、左から右・上から下に cols 列で並べた1枚の JPEG（bytes）"""
    h, w = max(f.shape[0] for f in frames), frames[0].shape[1]
    rows = -(-len(frames) // cols)
    img = np.zeros((h * rows, w * cols, 3), np.uint8)
    for i, f in enumerate(frames):
        y, x = i // cols * h, i % cols * w
        img[y:y + f.shape[0], x:x + w] = f
    r = subprocess.run([ff, '-hide_banner', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w * cols}x{h * rows}', '-i', '-',
                        '-frames:v', '1', '-q:v', '4', '-f', 'mjpeg', '-'],
                       input=img.tobytes(), capture_output=True, timeout=timeout, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if r.returncode != 0 or not r.stdout:
        raise RuntimeError('動画のコマを画像にできませんでした')
    return r.stdout


def copy_whole(files, out):
    """動画ファイルをそのまま写す。2本以上なら out の名前に _1・_2 … を付ける。書いたファイルの一覧"""
    out = Path(out)
    files = [Path(f) for f in files]
    if not files:
        raise RuntimeError('写す動画がありません')
    dests = [out] if len(files) == 1 else [out.with_name(f'{out.stem}_{i + 1}{out.suffix}') for i in range(len(files))]
    for src, dst in zip(files, dests):
        if src.resolve() == dst.resolve():
            raise RuntimeError('元の動画と同じ所には保存できません')
        tmp = dst.with_name(dst.name + '.part')
        try:
            shutil.copyfile(src, tmp)
            os.replace(tmp, dst)
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass
    return [str(d) for d in dests]


def open_file(path):
    """いつもの再生ソフトで開く（Windows）。開けなくても止めない"""
    try:
        os.startfile(str(path))  # noqa: S606  利用者が保存したファイルを開くだけ
        return True
    except (OSError, AttributeError):
        return False
