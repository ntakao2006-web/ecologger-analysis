"""MP4 の動画の長さ（秒）を、ファイルの箱（box）の見出しだけを読んで出す。ffmpeg が無い機器でも使える。

    duration('video/01.mp4')    # 600.53。MP4 でない・読めなければ None

moov の中の mvhd（動画全体の長さと時間の目盛り）を読む。mdat（中身）は飛ばすので、大きなファイルでもすぐ終わる。
"""
import struct


def _boxes(f, end):
    """f の今の位置から end までの箱を (種類, 中身の頭の位置, 箱の終わりの位置) で並べる"""
    pos = f.tell()
    while pos + 8 <= end:
        f.seek(pos)
        head = f.read(8)
        if len(head) < 8:
            return
        size, kind = struct.unpack('>I4s', head)
        body = pos + 8
        if size == 1:                       # 64ビットの大きさ
            ext = f.read(8)
            if len(ext) < 8:
                return
            size = struct.unpack('>Q', ext)[0]
            body = pos + 16
        elif size == 0:                     # ファイルの終わりまで
            size = end - pos
        if size < body - pos or pos + size > end:
            return
        yield kind, body, pos + size
        pos += size


def duration(path):
    """MP4 の長さ（秒）。MP4 でない・読めなければ None"""
    if not path:
        return None
    try:
        with open(path, 'rb') as f:
            f.seek(0, 2)
            end = f.tell()
            f.seek(0)
            for kind, body, stop in _boxes(f, end):
                if kind != b'moov':
                    continue
                f.seek(body)
                for k2, b2, _ in _boxes(f, stop):
                    if k2 != b'mvhd':
                        continue
                    f.seek(b2)
                    ver = f.read(4)[:1]
                    if ver == b'\x01':
                        _, _, scale, dur = struct.unpack('>QQIQ', f.read(28))
                    else:
                        _, _, scale, dur = struct.unpack('>IIII', f.read(16))
                    return dur / scale if scale and dur and dur != 0xFFFFFFFF else None
                return None
    except (OSError, struct.error):
        return None
    return None
