"""AI（Claude など）に解析アプリの中を見せる（SP-10-65）。

Claude Code・Claude デスクトップからは MCP（ecoanalysis/mcp_server.py）で呼ぶ。MCP は、このアプリの裏の /api/ai/ を
呼ぶだけで、走行を自分では読まない（画面と同じ周の切り方・線・平行移動・計算チャンネルで答えるため）。

- 画面は、いま見ているもの（選んだ周・基準の周・横軸・カーソル・見えている範囲・出しているチャンネル）を、
  変わるたびに /api/ai/view へ知らせる（web/aiview.js）。裏は最後の1つだけを持つ（ファイルには残さない）
- 返すのは数と短い表だけ。グラフの点を全部渡すと AI が読み切れないので、範囲と刻みで間引いて返す
- 時刻はどれも「周の頭からの秒」、距離は「基準の周の頭からの m」（画面の距離の横軸と同じ）。
  gap_s（基準の周との差）は＋が遅い
"""
import base64
import math
import re
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

from . import clip, session

KEY = re.compile(r'^s\d{1,6}:(\d{1,5}|best)$')     # 'best' は理論ベストの区間をつないだ周（SP-10-68）
MAX_LAPS = 8               # 重ねられる周の数（画面の MAX_PICK と同じ）
MAX_CHANNELS = 24
DEFAULT_ROWS = 300         # get_trace の刻みを決めないときの行の数の目安
MAX_ROWS = 2000            # get_trace の行の上限（越えれば刻みを広げる）
STEPS_M = (0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200)
STEPS_S = (0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10)


class AiError(ValueError):
    """頼みの形が違う・答えられない（画面に出す文）"""


# ---------------------------------------------------------------- 画面から届く「いま見ているもの」

def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _opt_num(v):
    return v is None or _num(v)


def check_view(body):
    """画面から届いた「いま見ているもの」を確かめて、そろえた形にする。形が違えば AiError。
    {mode, axis, align, laps: [key], ref: key か None, channels: [名前], paint: 名前か None,
     cursor: {x, at: {key: 周の頭からの秒 か None}} か None, range: {x: [a, b], at: {key: [秒, 秒]}, zoomed} か None}"""
    if not isinstance(body, dict):
        raise AiError('形が違う')
    mode, axis, align = body.get('mode', 'app'), body.get('axis', 'dist'), body.get('align', 'lap')
    if mode not in ('app', 'logger') or axis not in ('dist', 'time') or align not in ('lap', 'section'):
        raise AiError('mode・axis・align の形が違う')
    laps = body.get('laps') or []
    if not isinstance(laps, list) or len(laps) > MAX_LAPS or not all(isinstance(k, str) and KEY.match(k) for k in laps):
        raise AiError('laps の形が違う')
    ref = body.get('ref')
    if ref is not None and ref not in laps:
        raise AiError('ref が laps に無い')
    chans = body.get('channels') or []
    if not isinstance(chans, list) or len(chans) > MAX_CHANNELS or not all(isinstance(c, str) and 0 < len(c) <= 100 for c in chans):
        raise AiError('channels の形が違う')
    paint = body.get('paint')
    if not (paint is None or isinstance(paint, str) and len(paint) <= 100):
        raise AiError('paint の形が違う')
    out = {'mode': mode, 'axis': axis, 'align': align, 'laps': list(laps), 'ref': ref, 'channels': list(chans),
           'paint': paint, 'cursor': None, 'range': None}
    c = body.get('cursor')
    if c is not None:
        if not isinstance(c, dict) or not _num(c.get('x')) or not isinstance(c.get('at') or {}, dict):
            raise AiError('cursor の形が違う')
        at = c.get('at') or {}
        if not all(k in laps and _opt_num(v) for k, v in at.items()):
            raise AiError('cursor.at の形が違う')
        out['cursor'] = {'x': float(c['x']), 'at': {k: (None if v is None else float(v)) for k, v in at.items()}}
    r = body.get('range')
    if r is not None:
        x = r.get('x') if isinstance(r, dict) else None
        if not (isinstance(x, list) and len(x) == 2 and all(_num(v) for v in x) and x[0] < x[1]) or not isinstance(r.get('at') or {}, dict):
            raise AiError('range の形が違う')
        at = r.get('at') or {}
        if not all(k in laps and isinstance(v, list) and len(v) == 2 and all(_opt_num(w) for w in v) for k, v in at.items()):
            raise AiError('range.at の形が違う')
        out['range'] = {'x': [float(x[0]), float(x[1])], 'at': {k: list(v) for k, v in at.items()}, 'zoomed': r.get('zoomed') is True}
    return out


def set_view(store, body):
    v = check_view(body)
    v['since'] = time.time()
    old = store.view
    if old is not None and {k: x for k, x in old.items() if k != 'since'} == {k: x for k, x in v.items() if k != 'since'}:
        return                                     # 同じものが届いた：いつからその状態かを保つ
    store.view = v


# ---------------------------------------------------------------- 下ごしらえ

def _split(key):
    """'s1:20' → ('s1', 20)。's1:best'（理論ベストの区間をつないだ周）→ ('s1', 'best')"""
    sid, n = key.rsplit(':', 1)
    return sid, n if n == 'best' else int(n)


def _keys(laps, fallback):
    """頼みの周（'s1:20' の並び）。無ければ画面で選んでいる周"""
    if laps is None:
        laps = fallback
    if not isinstance(laps, list) or not laps:
        raise AiError('周を選んでいません（画面で周を選ぶか、laps に "s1:20" の形で渡してください。"s1:best" は理論ベストの区間をつないだ周）')
    if len(laps) > MAX_LAPS or not all(isinstance(k, str) and KEY.match(k) for k in laps):
        raise AiError(f'laps は "s1:20" の形で {MAX_LAPS}周まで')
    return list(dict.fromkeys(laps))


def _arr(xs):
    return np.array([np.nan if v is None else v for v in xs], float)


def _at(xa, ya, x):
    """xa（増える一方）の上で ya を x に置いた値。範囲の外・値が無ければ nan"""
    ok = np.isfinite(xa) & np.isfinite(ya)
    x = np.asarray(x, float)
    if ok.sum() < 2:
        return np.full(x.shape, np.nan)
    a, b = xa[ok], ya[ok]
    a = a + np.arange(len(a)) * 1e-9               # 同じ値が続く所でも増える一方に
    v = np.interp(x, a, b)
    return np.where((x >= a[0]) & (x <= a[-1]), v, np.nan)


def _r(v, nd=3):
    v = float(v)
    return round(v, nd) if math.isfinite(v) else None


def _item(store, sid):
    with store.lock:
        it = store.items.get(sid)
    if it is None:
        raise AiError(f'開いていない走行：{sid}')
    return it


def _lap(store, key, mode):
    """周の dict（アプリで切った周か、ロガーの周）"""
    sid, n = _split(key)
    if n == 'best':
        try:
            t = store.theory(sid, mode)
        except KeyError as e:
            raise AiError(str(e.args[0])) from e
        return t, t['lap']
    it = _item(store, sid)
    pool = it['laps'] if mode == 'app' and it['laps'] is not None else it['session'].laps
    lap = next((x for x in pool if x['lap'] == n), None)
    if lap is None:
        raise AiError(f'{it["session"].title} に {n}周目がありません')
    return it, lap


class _Laps:
    """重ね合わせ（画面と同じ /api/overlay の中身）を、値を引きやすい形にしたもの"""

    def __init__(self, store, keys, mode, channels, ref=None):
        idx = keys.index(ref) if ref in keys else None
        try:
            o = store.overlay([{'id': _split(k)[0], 'lap': _split(k)[1]} for k in keys], mode, channels, idx)
        except KeyError as e:
            raise AiError(str(e.args[0])) from e
        self.o, self.mode, self.distance = o, mode, o['distance']
        self.grid = _arr(o['grid']) if o['distance'] else None
        self.length = o['ref_length_m']
        self.rows = []
        for key, row in zip(keys, o['laps']):
            t = _arr(row['t'])
            self.rows.append({'key': key, 'label': row['label'], 'time_s': row['time_s'], 'ref': row['ref'], 't': t,
                              's': _arr(row['s']) if row['s'] is not None else None,
                              'delta': _arr(row['delta']) if row['delta'] is not None else None,
                              'ch': {c: _arr(v) for c, v in row['channels'].items()},
                              'calc_errors': row.get('calc_errors') or {}, 'marks': row.get('marks') or []})
        self.ref = self.rows[o['ref']]

    def dist_at(self, row, t):
        """周の頭からの秒 t → 基準の周の距離（m）"""
        return _at(row['t'], row['s'], t) if row['s'] is not None else np.full(np.shape(t), np.nan)

    def time_at(self, row, s):
        """基準の周の距離 s → その周の、周の頭からの秒"""
        return _at(row['s'], row['t'], s) if row['s'] is not None else np.full(np.shape(s), np.nan)

    def gap_at(self, row, s):
        """基準の周の距離 s での、基準の周との差（秒、＋が遅い）"""
        if row['delta'] is None or self.grid is None:
            return np.full(np.shape(s), np.nan)
        return _at(self.grid, row['delta'], s)

    def value_at(self, row, c, t):
        v = row['ch'].get(c)
        return _at(row['t'], v, t) if v is not None else np.full(np.shape(t), np.nan)


def _section_names(it):
    n = len(it.get('splits') or [])
    names = it.get('split_names') or []
    return ['区1'] + [f'区{i + 2}' + (f' {names[i]}' if i < len(names) and names[i] else '') for i in range(n)]


def _heads(store, lv):
    """基準の周の区間の頭の距離 [(名前, m)]（区間の線が無ければ []）"""
    if lv.mode != 'app' or not lv.distance:
        return []
    it, lap = _lap(store, lv.ref['key'], 'app')
    if not it.get('splits') or 'split_t' not in lap:
        return []
    names = _section_names(it)
    out = [(names[0], 0.0)]
    for name, w in zip(names[1:], lap['split_t']):
        s = float(lv.dist_at(lv.ref, w - lap['start'])) if w is not None else math.nan
        out.append((name, s))
    return out


def _section_of(heads, s):
    if not heads or not math.isfinite(s):
        return None
    got = None
    for name, h in heads:
        if math.isfinite(h) and h <= s:
            got = name
    return got


def _run_brief(x):
    st = x.get('stats') or {}
    sp = st.get('splits') or {}
    return {'id': x['id'], 'title': x['title'], 'course': x['course'], 'start_utc': x['t0_utc'],
            'laps': len((x['laps'] or {}).get('app') or []), 'best_lap_s': st.get('best_lap'),
            'theory_best_s': sp.get('theory') or (st.get('sectors') or {}).get('theory'),
            'rolling_best_s': sp.get('rolling'),
            'sections': len(x.get('splits') or []) + 1 if x.get('splits') else 0, 'videos': x['videos']}


def _stitched(x):
    """理論ベストの区間をつないだ周（'<走行>:best'）が、どの区間をどの周から取ったか。つなげなければ None"""
    st = (x.get('stats') or {}).get('stitch')
    if not st:
        return None
    return {'key': f"{x['id']}:best", 'by': st['name'], 'time_s': st['time_s'],
            'from': [{'part': pc['i'] + 1, 'lap': f"{pc['sid']}:{pc['lap']}", 'time_s': pc['time_s']} for pc in st['pieces']]}


def _channels_of(store, sids):
    """選んだ周の走行で使えるチャンネル「名前[単位]」と計算チャンネル"""
    seen = {}
    for sid in sids:
        try:
            it = _item(store, sid)
        except AiError:
            continue
        for c in it['session'].meta.get('channels') or []:
            if c['name'] not in seen:
                seen[c['name']] = f"{c['name']}[{c.get('unit') or ''}]" + (f" {c['label']}" if c.get('label') and c['label'] != c['name'] else '')
    calc = [f"{f['name']}[{f.get('unit') or ''}] = {f.get('expr')}" for f in store.formulas.list()]
    return list(seen.values()), calc


# ---------------------------------------------------------------- 道具

def view(store):
    """get_view：開いている走行と、いま画面で見ているもの（カーソルの所の値・見えている範囲の差）"""
    runs = [_run_brief(x) for x in store.list()]
    out = {'runs': runs, 'screen': None}
    v = store.view
    if v is None:
        out['note'] = ('窓なしで裏で動いています。ユーザーが見ている画面はありません（走行・周は道具に渡して指す）' if store.mode == 'headless'
                       else '画面からまだ知らせが来ていません（アプリで周を選ぶと来ます）')
        return out
    scr = out['screen'] = {'since_s': round(time.time() - v['since'], 1), 'lap_mode': v['mode'], 'axis': v['axis'],
                           'align': v['align'], 'channels': v['channels'], 'map_paint': v['paint'], 'laps': []}
    if not v['laps']:
        out['note'] = '周を選んでいません'
        return out
    try:
        lv = _Laps(store, v['laps'], v['mode'], v['channels'], v['ref'])
    except AiError as e:
        out['note'] = f'画面の周を読めません（{e}）'
        return out
    ref_t = lv.ref['time_s']
    for row in lv.rows:
        scr['laps'].append({'key': row['key'], 'label': row['label'], 'time_s': row['time_s'], 'ref': row['ref'],
                            'vs_ref_s': None if row['ref'] else _r(row['time_s'] - ref_t)})
    sids = list(dict.fromkeys(_split(k)[0] for k in v['laps']))
    scr['available_channels'], scr['calc_channels'] = _channels_of(store, sids)
    heads = _heads(store, lv)
    if heads:
        scr['sections'] = [{'name': n, 'start_m': _r(h, 1)} for n, h in heads]
    if lv.distance:
        scr['ref_length_m'] = lv.length
    c = v['cursor']
    if c is not None:
        cur = scr['cursor'] = {'x': _r(c['x']), 'x_unit': 'm' if v['axis'] == 'dist' else 's', 'laps': []}
        if v['axis'] == 'dist':
            ref_s = c['x']
        else:
            rt = c['at'].get(lv.ref['key'])
            ref_s = math.nan if rt is None else float(lv.dist_at(lv.ref, rt))
        cur['dist_m'] = _r(ref_s, 1)
        cur['section'] = _section_of(heads, ref_s)
        for row in lv.rows:
            t = c['at'].get(row['key'])
            if t is None:
                cur['laps'].append({'key': row['key'], 'on_lap': False})
                continue
            s = float(lv.dist_at(row, t))
            e = {'key': row['key'], 'lap_time_s': _r(t), 'dist_m': _r(s, 1)}
            if not row['ref']:
                e['gap_s'] = _r(lv.gap_at(row, s))
            e['values'] = {ch: _r(lv.value_at(row, ch, t), 4) for ch in v['channels'] if ch in row['ch']}
            cur['laps'].append(e)
    r = v['range']
    if r is not None:
        rng = scr['range'] = {'x': [_r(r['x'][0]), _r(r['x'][1])], 'x_unit': 'm' if v['axis'] == 'dist' else 's',
                              'zoomed': r['zoomed'], 'laps': []}
        base = None
        for row in lv.rows:
            ab = r['at'].get(row['key'])
            if not ab or ab[0] is None or ab[1] is None or not ab[1] > ab[0]:
                rng['laps'].append({'key': row['key'], 'on_lap': False})
                continue
            a, b = ab
            m = (row['t'] >= a) & (row['t'] <= b)
            e = {'key': row['key'], 'from_s': _r(a), 'to_s': _r(b), 'took_s': _r(b - a)}
            if row['ref']:
                base = b - a
            stats = {}
            for ch in v['channels']:
                x = row['ch'].get(ch)
                x = x[m] if x is not None else np.array([])
                x = x[np.isfinite(x)]
                if len(x):
                    stats[ch] = {'max': _r(x.max(), 4), 'min': _r(x.min(), 4), 'mean': _r(x.mean(), 4)}
            e['values'] = stats
            rng['laps'].append(e)
        if base is not None:
            for e in rng['laps']:
                if 'took_s' in e:
                    e['vs_ref_s'] = _r(e['took_s'] - base)
    return out


def laps(store, run=None):
    """get_laps：周の一覧（アプリで切った周。タイム・セクター・区間のタイム）。run を渡せばその走行だけ"""
    out = []
    for x in store.list():
        if run and x['id'] != run:
            continue
        it = _item(store, x['id'])
        pool = it['laps'] if it['laps'] is not None else []
        ns = max((len(p.get('sectors') or []) for p in pool), default=0)
        nk = max((len(p.get('splits') or []) for p in pool), default=0)
        names = _section_names(it) if nk else []
        cols = ['lap', 'time_s'] + [f'S{i + 1}' for i in range(ns)] + names[:nk] + ['note']
        rows = []
        for p in pool:
            sec = list(p.get('sectors') or []) + [None] * (ns - len(p.get('sectors') or []))
            spl = list(p.get('splits') or []) + [None] * (nk - len(p.get('splits') or []))
            rows.append([p['lap'], p['time_s'], *sec, *spl, '測位が抜けた' if p.get('gap') else ''])
        out.append({**_run_brief(x), 'line_name': x['line_name'], 'lap_reason': x['laps']['app_reason'],
                    'columns': cols, 'rows': rows,
                    'theory': {'sectors': ((x.get('stats') or {}).get('sectors') or {}).get('best'),
                               'sections': ((x.get('stats') or {}).get('splits') or {}).get('best'),
                               'stitched': _stitched(x)}})
    if run and not out:
        raise AiError(f'開いていない走行：{run}')
    return {'runs': out}


def _step(span, rows, steps):
    for s in steps:
        if span / s <= rows:
            return s
    return steps[-1]


def trace(store, laps=None, channels=None, start=None, end=None, axis=None, step=None):
    """get_trace：周の線の値を、距離（m）か時間（周の頭からの秒）の刻みで並べた表（CSV）。
    laps・channels・axis を渡さなければ画面のもの。start・end は横軸の範囲（無ければ画面の見えている範囲、それも無ければ1周）"""
    if not all(_opt_num(x) for x in (start, end, step)):
        raise AiError('from・to・step は数')
    v = store.view or {}
    keys = _keys(laps, v.get('laps'))
    chans = v.get('channels') or [] if channels is None else channels
    if not isinstance(chans, list) or len(chans) > MAX_CHANNELS or not all(isinstance(c, str) and c for c in chans):
        raise AiError(f'channels は名前の並び（{MAX_CHANNELS}まで）')
    axis = axis or v.get('axis') or 'dist'
    if axis not in ('dist', 'time'):
        raise AiError('axis は dist か time')
    mode = v.get('mode') or 'app'
    lv = _Laps(store, keys, mode, chans, v.get('ref') if v.get('ref') in keys else None)
    if axis == 'dist' and not lv.distance:
        raise AiError('測位が無いので距離では並べられません（axis: "time" で）')
    full = (0.0, float(lv.length)) if axis == 'dist' else (0.0, float(max(r['time_s'] for r in lv.rows)))
    rng = v.get('range')
    if start is None and end is None and rng and v.get('axis') == axis and rng.get('zoomed'):
        start, end = rng['x']
    a = full[0] if start is None else float(start)
    b = full[1] if end is None else float(end)
    a, b = max(a, full[0]), min(b, full[1])
    if not b > a:
        raise AiError(f'範囲が空です（横軸は {full[0]:.0f}〜{full[1]:.1f} {"m" if axis == "dist" else "秒"}）')
    steps = STEPS_M if axis == 'dist' else STEPS_S
    st = _step(b - a, DEFAULT_ROWS, steps) if step is None else float(step)
    if not st > 0:
        raise AiError('step は正の数')
    if (b - a) / st > MAX_ROWS:
        st = _step(b - a, MAX_ROWS, steps)
    xs = np.arange(a, b + st / 2, st)
    xs = xs[xs <= b + 1e-9]
    tags = [f'L{i + 1}' for i in range(len(lv.rows))]
    header = ['dist_m' if axis == 'dist' else 'lap_time_s']
    cols = []
    for tag, row in zip(tags, lv.rows):
        if axis == 'dist':
            t = lv.time_at(row, xs)
            s = xs
            cols.append((f'{tag}.t', t, 3))
        else:
            t = np.where(xs <= row['time_s'], xs, np.nan)
            s = lv.dist_at(row, t)
            if lv.distance:
                cols.append((f'{tag}.dist', s, 1))
        if not row['ref'] and lv.distance:
            cols.append((f'{tag}.gap', lv.gap_at(row, s), 3))
        for c in chans:
            if c in row['ch']:
                cols.append((f'{tag}.{c}', lv.value_at(row, c, t), 4))
    header += [c[0] for c in cols]

    def fmt(x, nd):
        return '' if not math.isfinite(x) else f'{round(float(x), nd):g}'
    lines = [','.join(header)]
    for i, x in enumerate(xs):
        lines.append(','.join([fmt(x, 2)] + [fmt(col[i], nd) for _, col, nd in cols]))
    missing = {c: [row['key'] for row in lv.rows if c not in row['ch']] for c in chans}
    errors = {row['key']: row['calc_errors'] for row in lv.rows if row['calc_errors']}
    return {'legend': {tag: {'key': row['key'], 'label': row['label'], 'time_s': row['time_s'], 'ref': row['ref']}
                       for tag, row in zip(tags, lv.rows)},
            'axis': axis, 'from': _r(a, 2), 'to': _r(b, 2), 'step': st, 'rows': len(xs),
            'missing': {c: k for c, k in missing.items() if k}, 'calc_errors': errors,
            'csv': '\n'.join(lines)}


def sections(store, laps=None):
    """get_sections：区間（コーナー）ごとのタイム・進入と脱出の速さ・ブレーキの踏み始め・ボトムの速さと旋回半径を、
    周ごとに並べる。ブレーキの踏み・離しの所（圧かスイッチ、無ければ前後Gで拾ったもの）も周ごとに返す"""
    v = store.view or {}
    keys = _keys(laps, v.get('laps'))
    lv = _Laps(store, keys, 'app', [], v.get('ref') if v.get('ref') in keys else None)
    heads = _heads(store, lv)
    out = {'laps': [], 'sections': [{'name': n, 'start_m': _r(h, 1)} for n, h in heads]}
    if not heads:
        out['note'] = '区間の線がありません（アプリの「区間」で、基準の周のブレーキの踏み始めに置けます）'
    ref_lap = _lap(store, lv.ref['key'], 'app')[1]
    for row in lv.rows:
        it, lap = _lap(store, row['key'], 'app')
        e = {'key': row['key'], 'label': row['label'], 'time_s': row['time_s'], 'ref': row['ref'], 'sections': []}
        times, ref_times, mets = lap.get('splits') or [], ref_lap.get('splits') or [], lap.get('sec') or []
        for i, (name, _h) in enumerate(heads):
            t = times[i] if i < len(times) else None
            rt = ref_times[i] if i < len(ref_times) else None
            m = mets[i] if i < len(mets) else None
            sec = {'name': name, 'time_s': t, 'vs_ref_s': None if row['ref'] or t is None or rt is None else _r(t - rt)}
            if m:
                sec.update({'entry_kmh': m['entry'], 'exit_kmh': m['exit'], 'brake_from_head_m': m['brake_m'],
                            'min_kmh': m['min_kmh'], 'min_at_m': m['min_at_m'], 'min_radius_m': m['min_radius_m']})
            e['sections'].append(sec)
        brakes, on = [], None
        for mk in row['marks']:
            if mk['k'] == 'on':
                on = mk
            elif mk['k'] == 'off' and on is not None:
                b = {'on_lap_time_s': on['t'], 'on_dist_m': on['s'], 'on_kmh': on['v'], 'off_lap_time_s': mk['t'],
                     'off_dist_m': mk['s'], 'off_kmh': mk['v'], 'section': _section_of(heads, on['s'])}
                if on.get('open'):
                    b['throttle_open'] = True          # アクセルを開けたままの踏み（確かめ・ピストンを送り出す踏み）
                brakes.append(b)
                on = None
        e['brakes'] = brakes
        out['laps'].append(e)
    return out


# ---------------------------------------------------------------- 画面で示す（AI → 画面。SP-10-66）
# AI の頼み（周を選ぶ・カーソルを置く・範囲に寄せる・チャンネルを足す・ひとこと出す）を1つだけ置き、画面が 0.7 秒ごとに
# 取りに来て（take）、動かし終えたら知らせる（done）。頼んだ側（MCP）は、画面が動かし終えるまで待って、動いたあとの画面を返す

SHOW_WAIT_S = 8.0          # 画面が動かし終えるのを待つ秒（専用の窓は 0.7 秒ごと。裏に回ったブラウザのタブは遅れる）
MAX_NOTE = 200


def _pos(body, m, s):
    """距離（m）か基準の周の秒のどちらか一方。{'m': …} か {'s': …} か None"""
    a, b = body.get(m), body.get(s)
    if not _opt_num(a) or not _opt_num(b):
        raise AiError(f'{m}・{s} は数')
    if a is not None and b is not None:
        raise AiError(f'{m} と {s} はどちらか一方')
    return None if a is None and b is None else ({'m': float(a)} if a is not None else {'s': float(b)})


def check_show(store, body):
    """show の頼みを確かめてそろえる。形が違う・開いていない周なら AiError"""
    if not isinstance(body, dict):
        raise AiError('形が違う')
    v = store.view or {}
    mode = v.get('mode') or 'app'
    out = {'laps': None, 'ref': None, 'axis': None, 'add_channels': None, 'at': None, 'range': None, 'note': None,
           'front': body.get('front') is True}
    if body.get('laps') is not None:
        out['laps'] = _keys(body['laps'], None)
        for k in out['laps']:
            _lap(store, k, mode)                   # 開いていない走行・無い周なら AiError
    ref = body.get('ref')
    if ref is not None:
        pool = out['laps'] or v.get('laps') or []
        if ref not in pool:
            raise AiError('ref は laps（渡さなければ画面で選んでいる周）の中の周')
        out['ref'] = ref
    axis = body.get('axis')
    if axis is not None and axis not in ('dist', 'time'):
        raise AiError('axis は dist か time')
    out['axis'] = axis
    add = body.get('add_channels')
    if add is not None:
        if not isinstance(add, list) or len(add) > 8 or not all(isinstance(c, str) and 0 < len(c) <= 100 for c in add):
            raise AiError('add_channels は名前の並び（8つまで）')
        out['add_channels'] = list(dict.fromkeys(add))
    out['at'] = _pos(body, 'at_m', 'at_s')
    a, b = _pos(body, 'from_m', 'from_s'), _pos(body, 'to_m', 'to_s')
    if (a is None) != (b is None):
        raise AiError('範囲は頭と終わりの両方（from_m と to_m、か from_s と to_s）')
    if a is not None:
        if set(a) != set(b):
            raise AiError('範囲の頭と終わりは同じ単位（m どうしか秒どうし）')
        if not next(iter(b.values())) > next(iter(a.values())):
            raise AiError('範囲の終わりは頭より先')
        out['range'] = [a, b]
    note = body.get('note')
    if note is not None:
        if not isinstance(note, str) or len(note) > MAX_NOTE:
            raise AiError(f'note は {MAX_NOTE} 字までの文')
        out['note'] = note.strip() or None
    if not any(out[k] is not None for k in ('laps', 'ref', 'axis', 'add_channels', 'at', 'range', 'note')):
        raise AiError('何を示すかがありません（laps・at_m・from_m と to_m・note など）')
    if not out['laps'] and not v.get('laps') and (out['at'] or out['range'] or out['add_channels'] or out['ref']):
        raise AiError('画面で周を選んでいないので、laps で周も渡してください')
    return out


def show(store, body, wait=SHOW_WAIT_S):
    """画面に示してもらい、動かし終えたら動いたあとの画面（view と同じ形）を返す。画面が受け取らなければ AiError"""
    if store.mode == 'headless':
        raise AiError('窓が開いていないので、画面では示せません。ユーザーに解析アプリ（EcoLogger Analysis）を開いてもらってください')
    cmd = check_show(store, body)
    with store.ai_cond:
        store.ai_seq += 1
        cid = cmd['id'] = store.ai_seq
        store.ai_cmd = cmd
        store.ai_cond.notify_all()
        ok = store.ai_cond.wait_for(lambda: cid in store.ai_done, timeout=wait)
        if not ok:
            if store.ai_cmd is not None and store.ai_cmd.get('id') == cid:
                store.ai_cmd = None                # 遅れて取りに来た画面が、古い頼みで動かないように
            raise AiError('画面が受け取りませんでした（解析アプリの窓が開いているか、ほかの窓で直している途中でないか確かめてください）')
        res = store.ai_done.pop(cid)
    if cmd['front'] and store.raiser:
        try:
            store.raiser()
        except Exception:  # noqa: BLE001  前に出せなくても、画面は動いている
            pass
    if not res.get('ok'):
        raise AiError(res.get('error') or '画面で示せませんでした')
    return {'shown': True, 'did': res.get('did') or [], **view(store)}


def take(store):
    """画面が取りに来る：置いてある頼み（無ければ None）。取ったら消す"""
    with store.ai_cond:
        c, store.ai_cmd = store.ai_cmd, None
        return c


def done(store, body):
    """画面が動かし終えた：{id, ok, error?, did?}"""
    cid = body.get('id') if isinstance(body, dict) else None
    if not isinstance(cid, int) or isinstance(cid, bool):
        raise AiError('id が無い')
    did = body.get('did') if isinstance(body.get('did'), list) else []
    err = body.get('error') if isinstance(body.get('error'), str) else None
    with store.ai_cond:
        store.ai_done[cid] = {'ok': body.get('ok') is True, 'error': (err or '')[:300] or None,
                              'did': [str(x)[:200] for x in did[:20]]}
        for k in [k for k in store.ai_done if k < cid - 20]:   # 待つ人のいない古い知らせは捨てる
            store.ai_done.pop(k, None)
        store.ai_cond.notify_all()


# ---------------------------------------------------------------- 走行を選んで開く・動画のコマ（SP-10-69）

MAX_FRAMES = 12


def _same(a, b):
    return bool(a and b) and str(Path(a).resolve()) == str(Path(b).resolve())


def _known_runs(store):
    """開ける走行：EcoLogger で回収した走行と、最近開いた走行（一覧に無いものだけ）"""
    runs = list(store.logger_runs()['runs'])
    for p in store.recent():
        if not any(_same(p, r.get(k)) for r in runs for k in ('ecorun', 'ecorun_video')):
            runs.append({'id': Path(p).name, 'ecorun': p})
    return runs


def _open_ids(store, r):
    """走行 r が開いていれば {'ecorun_video': 走行の番号, 'ecorun': 番号}"""
    with store.lock:
        items = [(sid, it['key']) for sid, it in store.items.items()]
    return {k: sid for k in ('ecorun_video', 'ecorun') for sid, key in items if _same(key, r.get(k))}


def list_runs(store, day=None, course=None, limit=None):
    """開ける走行の一覧（新しい順）。day："2026-12-19" か "2026-12"。course：コースの名前の一部か id"""
    if any(v is not None and not isinstance(v, str) for v in (day, course)):
        raise AiError('day・course は文')
    n = 30 if limit is None else limit
    if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 200:
        raise AiError('limit は 1〜200')
    got = [r for r in _known_runs(store) if (not day or str(r.get('day') or '').startswith(day))
           and (not course or course in str(r.get('course_name') or '') or course == r.get('course'))]
    out = []
    for r in got[:n]:
        ids, st = _open_ids(store, r), r.get('start')
        out.append({'run': r['id'], 'day': r.get('day'), 'start': time.strftime('%H:%M', time.localtime(st)) if _num(st) else None,
                    'minutes': r.get('minutes'), 'laps': r.get('laps'), 'course': r.get('course_name'),
                    'can_open': bool(r.get('ecorun') or r.get('ecorun_video')), 'with_video': bool(r.get('ecorun_video')),
                    'open_as': ids.get('ecorun_video') or ids.get('ecorun')})
    return {'runs': out, 'total': len(got)}


def open_run(store, run, video=True):
    """list_runs の run を開く。動画つきの書き出しがあればそちら。もう開いていればそのまま"""
    r = next((x for x in _known_runs(store) if x['id'] == run), None)
    if r is None:
        raise AiError(f'知らない走行：{run}（list_runs の run を渡してください）')
    kind = 'ecorun_video' if r.get('ecorun_video') and (video or not r.get('ecorun')) else 'ecorun'
    if not r.get(kind):
        raise AiError('この走行はまだ解析用に書き出されていません。EcoLogger で書き出してもらってください（解析アプリの「ロガーの走行」から選ぶと書き出されます）')
    before = _open_ids(store, r)
    if 'ecorun_video' in before:                    # 動画つきで開いているなら、それで足りる
        kind = 'ecorun_video'
    try:
        sid = store.open(r[kind])['id']
    except session.SessionError as e:
        raise AiError(f'{run} を開けません：' + '、'.join(str(p) for p in e.problems)) from e
    except OSError as e:
        raise AiError(f'{run} を開けません（{e}）') from e
    out = {'already_open': before.get(kind) == sid}
    if kind == 'ecorun_video' and 'ecorun' in before:   # 同じ走行が2つ並ぶと、理論ベストなどが二重になる
        if store.mode == 'headless':
            store.close(before['ecorun'])
        else:
            out['note'] = f"同じ走行が動画なしでも開いています（{before['ecorun']}）"
    out['opened'] = next(_run_brief(x) for x in store.list() if x['id'] == sid)
    return out


def frames(store, body):
    """周の動画のコマを1枚の画像に並べて返す。所は、周の頭からの秒か、基準の周（ref。省けばその周）の頭からの m"""
    key, ref, count = body.get('lap'), body.get('ref'), body.get('count')
    keys = _keys([key] if ref is None else [key, ref], None)
    at, a, b = _pos(body, 'at_m', 'at_s'), _pos(body, 'from_m', 'from_s'), _pos(body, 'to_m', 'to_s')
    if (at is None) == (a is None and b is None) or (a is None) != (b is None):
        raise AiError('所は、at_s か at_m（1コマ）、または from と to の両方（範囲）で渡してください')
    if at is not None:
        unit, xs = next(iter(at)), [next(iter(at.values()))]
    else:
        n = 6 if count is None else count
        if not isinstance(n, int) or isinstance(n, bool) or not 2 <= n <= MAX_FRAMES:
            raise AiError(f'count は 2〜{MAX_FRAMES}')
        unit = next(iter(a))
        if set(a) != set(b) or not b[unit] > a[unit]:
            raise AiError('範囲の頭と終わりは同じ単位で、終わりを頭より先に')
        xs = [float(x) for x in np.linspace(a[unit], b[unit], n)]
    for k in keys:
        _lap(store, k, 'app')
    lv = _Laps(store, keys, 'app', [], ref or key)
    row, vids = lv.rows[0], lv.o['laps'][0]['video']
    if unit == 'm' and not lv.distance:
        raise AiError('この周は測位が無いので、距離では指せません（at_s・from_s と to_s で）')
    if not vids:
        raise AiError('この周の動画がありません（走行を動画なしで開いているか、撮っていません。list_runs の with_video が true なら open_run で動画つきで開けます）')
    ff = clip.ffmpeg()
    if not ff:
        raise AiError('ffmpeg が見つかりません（winget install --id Gyan.FFmpeg -e で入れられます）')
    want, missing = [], []
    for x in xs:
        t = x if unit == 's' else float(lv.time_at(row, x))
        v = next((v for v in vids if v['from'] <= t <= v['to']), None) if math.isfinite(t) else None
        if v is None:
            missing.append(_r(x, 2))
            continue
        _, _, sid, i = v['url'].split('/')
        sec = float(np.interp(t, [q[1] for q in v['sync']], [q[0] for q in v['sync']]))
        want.append((x, t, store.media(sid, int(i)), sec))
    cols = 1 if len(want) == 1 else 2 if len(want) <= 4 else 3
    width = {1: 1280, 2: 960, 3: 640}[cols]
    try:
        with ThreadPoolExecutor(3) as ex:
            pics = list(ex.map(lambda w: clip.frame(w[2], w[3], width, ff) if w[2] else None, want))
        shown = [(w, p) for w, p in zip(want, pics) if p is not None]
        missing += [_r(w[0], 2) for w, p in zip(want, pics) if p is None]
        if not shown:
            raise AiError('そこには動画がありません（周の外か、撮れていない所）')
        jpg = clip.sheet([p for _, p in shown], cols, ff)
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as e:
        raise AiError(f'動画のコマを取り出せませんでした（{e}）') from e
    return {'lap': key, 'label': row['label'], 'columns': cols, 'unit_of_missing': unit, 'missing': missing,
            'frames': [{'lap_time_s': _r(w[1]), 'dist_m': _r(float(lv.dist_at(row, w[1])), 1)} for w, _ in shown],
            'jpeg_base64': base64.b64encode(jpg).decode('ascii')}
