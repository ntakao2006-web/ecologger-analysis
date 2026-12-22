"""理論ベストの周をつなぐ（SP-10-68）。

理論ベスト（区間ごと・セクターごとのベストのタイムの和。sections.summarize）を、数だけでなく1本の周として見る。
区間ごとに一番速かった周を選び、その区間の記録・測位・動画を周の頭から順につないで、1本の走行（Session）にする。
グラフ・コース図・動画・摩擦円は、この走行の1周（周の頭 0 秒〜理論ベストの秒）をふだんの周と同じように描く。

- 切る所は区間の線（無ければセクターの線）を越えた時刻。区間の線があれば区間、無ければセクター（走行のまとめの理論ベストと同じ）。
  同じコースの開いている走行の、コースの線で切った周から選ぶ（測位の抜けた周は使わない。sections.summarize と同じ）
- 区間の頭の記録の行は、選んだ周のその線を越えた時刻から。測位は線の上の位置を補った点を頭に足す（つなぎ目は同じ線の上）
- 走行の平行移動（SP-10-17）は、つなぐ前に走行ごとに測位へ足す（つないだ周に移動を足し直さない）
- 動画は、区間ごとに選んだ周の動画（server.lap_videos）の、その区間の所だけを切り出して並べる。
  sync（[動画の秒, 周の頭からの秒]）の周の秒を、つないだ周の秒へずらす。区間の両端の動画の秒は sync から補う
"""
import math

import numpy as np

from .session import Session

BEST = 'best'                 # つないだ周の番号の代わり（画面の key は '<走行>:best'）
EARTH_M_PER_DEG = 111320.0
KINDS = (('splits', 'split_t', '区間'), ('sectors', 'sector_t', 'セクター'))
MIN_PIECE_S = 0.05            # 動画の切れ端がこれより短ければ入れない


def plan(runs):
    """runs：[(走行の id, 周の一覧)]（同じコースの走行の、コースの線で切った周）。
    区間（無ければセクター）ごとに一番速い周を選ぶ。2つ以上に分かれていなければ（1周まるごとになるので）None。
    返す値：{kind: 'splits'|'sectors', name: '区間'|'セクター', time_s, pieces: [{sid, lap, i, a, b, time_s, lap_start, lap_end}]}
    a・b はその走行の時刻（区間の頭・終わりの線を越えた時刻）"""
    pool = [(sid, x) for sid, laps in runs for x in (laps or []) if not x.get('gap')]
    for key, tkey, name in KINDS:
        n = max((len(x.get(key) or []) for _, x in pool), default=0)
        if n < 2:
            continue
        full = [(sid, x) for sid, x in pool if len(x.get(key) or []) == n and len(x.get(tkey) or []) == n - 1]
        pieces = []
        for i in range(n):
            cand = [(x[key][i], sid, x) for sid, x in full if x[key][i] is not None]
            if not cand:
                break
            v, sid, x = min(cand, key=lambda c: c[0])
            bounds = [x['start'], *x[tkey], x['end']]
            a, b = bounds[i], bounds[i + 1]
            if a is None or b is None or not b > a:
                break
            pieces.append({'sid': sid, 'lap': x['lap'], 'i': i, 'a': float(a), 'b': float(b), 'time_s': v,
                           'lap_start': x['start'], 'lap_end': x['end']})
        if len(pieces) == n:
            return {'kind': key, 'name': name, 'time_s': round(sum(p['time_s'] for p in pieces), 3), 'pieces': pieces}
    return None


def _shift_deg(shift, lat0):
    """走行の平行移動 (東 m, 北 m) → (緯度, 経度) の差"""
    e, n = shift or (0.0, 0.0)
    return n / EARTH_M_PER_DEG, e / (EARTH_M_PER_DEG * math.cos(math.radians(lat0)))


def _at(t, v, w):
    """t（増える一方）の上の v を時刻 w で読む（値の無い所は飛ばして補う）。読めなければ NaN"""
    v = np.asarray(v, float)
    ok = np.isfinite(t) & np.isfinite(v)
    return float(np.interp(w, t[ok], v[ok])) if ok.sum() >= 2 else math.nan


def build(p, sessions, shifts=None, title='理論ベスト'):
    """plan の pieces を1本の走行にする。sessions：{走行の id: Session}、shifts：{走行の id: (東 m, 北 m)}。
    時刻は周の頭を 0 に、区間ごとに続けて並べる。返す値：(Session, 区間の頭の時刻 [0, …, 周の終わり])"""
    shifts = shifts or {}
    pieces = p['pieces']
    names, metas, gcols = [], {}, []
    for pc in pieces:
        s = sessions[pc['sid']]
        for c in s.channels:
            if c not in metas:
                names.append(c)
                metas[c] = None
        for c in (s.meta.get('channels') or []):
            if c.get('name') in metas and metas[c['name']] is None:
                metas[c['name']] = dict(c)
        for c in (s.gnss or {}):
            if c not in gcols:
                gcols.append(c)
    t_parts, ch_parts, g_parts = [], {c: [] for c in names}, {c: [] for c in gcols}
    heads, T = [0.0], 0.0
    for k, pc in enumerate(pieces):
        s = sessions[pc['sid']]
        a, b, last = pc['a'], pc['b'], k == len(pieces) - 1
        off = T - a
        i0 = int(np.searchsorted(s.t, a, 'left'))
        i1 = int(np.searchsorted(s.t, b, 'right' if last else 'left'))
        t_parts.append(np.asarray(s.t[i0:i1], float) + off)
        for c in names:
            v = s.channels.get(c)
            ch_parts[c].append(np.asarray(v[i0:i1]) if v is not None else np.full(i1 - i0, np.nan))
        g = s.gnss
        if g is not None and gcols:
            gt = np.asarray(g['t'], float)
            j0 = int(np.searchsorted(gt, a, 'right'))
            j1 = int(np.searchsorted(gt, b, 'right' if last else 'left'))
            ends = [a, b] if last else [a]          # 区間の頭（と周の終わり）は線の上の位置を補って足す
            if last and j1 > j0 and gt[j1 - 1] >= b:
                j1 -= 1
            lat0 = _at(gt, g['lat'], a) if 'lat' in g else 0.0
            dlat, dlon = _shift_deg(shifts.get(pc['sid']), lat0 if math.isfinite(lat0) else 0.0)
            for c in gcols:
                col = np.asarray(g[c], float) if c in g else np.full(len(gt), np.nan)
                head = np.array([_at(gt, col, w) for w in ends], float) if c != 't' else np.array(ends, float)
                rows = np.concatenate((head[:1], col[j0:j1], head[1:]))
                if c == 't':
                    rows = rows + off
                elif c == 'lat':
                    rows = rows + dlat
                elif c == 'lon':
                    rows = rows + dlon
                g_parts[c].append(rows)
        T += b - a
        heads.append(T)
    t = np.concatenate(t_parts) if t_parts else np.array([], float)
    channels = {c: np.concatenate(ch_parts[c]) for c in names}
    gnss = {c: np.concatenate(g_parts[c]) for c in gcols} if gcols and g_parts[gcols[0]] else None
    first = sessions[pieces[0]['sid']]
    meta = {**first.meta, 'title': title, 'channels': [metas[c] or {'name': c, 'kind': 'number'} for c in names]}
    return Session(path=first.path, meta=meta, t=t, channels=channels, gnss=gnss), heads


def videos(p, lap_vids, heads):
    """つないだ周の動画 [{url, bytes, secs, from, to, sync, src}]（server.lap_videos と同じ形。src は {sid, lap, parts: [区間の番号]}）。
    同じ周の続いた区間で動画の秒もつながる所は、1つにまとめる。
    lap_vids：pieces と同じ並びの、その区間を選んだ周の server.lap_videos。heads：build の区間の頭の時刻。
    動画の無い区間は入らない（そこは「動画はありません」になる）"""
    out = []
    for pc, segs, head in zip(p['pieces'], lap_vids, heads):
        a, b = pc['a'] - pc['lap_start'], pc['b'] - pc['lap_start']      # 周の頭からの秒
        off = head - a
        for v in segs or []:
            lo, hi = max(v['from'], a), min(v['to'], b)
            if hi - lo < MIN_PIECE_S:
                continue
            vs = np.array([q[0] for q in v['sync']], float)
            ts = np.array([q[1] for q in v['sync']], float)
            pts = [(float(np.interp(lo, ts, vs)), lo)] + [(x, y) for x, y in zip(vs, ts) if lo < y < hi] + \
                  [(float(np.interp(hi, ts, vs)), hi)]
            sync = [[round(x, 3), round(y + off, 3)] for x, y in pts]
            last = out[-1] if out else None
            if last and last['url'] == v['url'] and abs(last['to'] - (lo + off)) < 2e-3 and abs(last['sync'][-1][0] - sync[0][0]) < 2e-3:
                # 前の区間と同じ周の続き（動画の秒もつながる）：1つにまとめる（境目で動画を動かし直さない）
                last['to'], last['sync'] = sync[-1][1], last['sync'] + sync[1:]
                last['src']['parts'].append(pc['i'])
                continue
            out.append({'url': v['url'], 'bytes': v.get('bytes'), 'secs': v.get('secs'),
                        'from': round(lo + off, 3), 'to': round(hi + off, 3), 'sync': sync,
                        'src': {'sid': pc['sid'], 'lap': pc['lap'], 'parts': [pc['i']]}})
    return out


def lap_of(p, heads):
    """つないだ周の周の dict（コースの線で切った周と同じ形。区間の数を出すための splits・split_t も）"""
    T = heads[-1]
    times = [pc['time_s'] for pc in p['pieces']]
    lap = {'lap': BEST, 'start': 0.0, 'end': T, 'time_s': p['time_s'], 'gap': False, 'logger': None,   # end は丸めない（測位の最後の点と同じ秒）
           'sectors': times if p['kind'] == 'sectors' else []}
    if p['kind'] == 'splits':
        lap['splits'] = times
        lap['split_t'] = [round(h, 3) for h in heads[1:-1]]
    else:
        lap['sector_t'] = [round(h, 3) for h in heads[1:-1]]
    return lap
