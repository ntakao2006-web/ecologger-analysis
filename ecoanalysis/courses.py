"""ロガー（EcoLogger）の PC のコースの設定 <id>.json と、線をやり取りする（SP-10-45）。

線の正は EcoLogger の PC のコースの設定（tools/setups/courses/<id>.json）。ロガーのアプリ「コースと線」はそこから
本体へ線を入れ、現地で本体の線を直したときもそこへ保存する。解析アプリはそのファイルを
  - 読む：設定の線を、線の版として取り込む（現地で直した線を解析へ持ってくる）
  - 書く：解析で直した線（コントロールライン・セクターの線）を、設定の線へ書き戻す（ロガーのアプリが本体へ入れる）
だけで、本体へは直接つながない。書くのは線の場所・向き・幅とセクターの線、スタート／ゴールの線（SP-14-4。
渡したときだけ）で、1周の最短・ピット・車載画面の値は触らない。
本体へ入れるのは、PCのEcoLoggerアプリに頼む（logger.py。SP-14-4、SPEC.md 7-8）。
  - 作る：まだ設定の無いコース（初めて行くサーキット）の設定を、だいたいの場所から作る（SP-10-47）。中身はロガーの
    アプリ「コースと線」が新しいコースを作るときと同じ形で、1周の最短・ピット・車載画面の値は仮の値。線は作ったあと
    解析アプリで置き直す。

設定の置き場（上から順に探す）：
    環境変数 ECOLOGGER_COURSES                         コースの設定のフォルダー
    %USERPROFILE%\\.ecologger\\courses_dir.txt            1行目にそのフォルダー（ロガーのアプリが解析アプリを開くときに書く）
    このアプリの隣の EcoLogger\\tools\\setups\\courses\\   開発の手元
走行の書き出しのコースの名前（course.name）は設定の name なので、name（か id）で設定を探す。
"""
import json
import math
import os
import re
import shutil
import sys
import threading
from datetime import datetime
from pathlib import Path

from .lines import LineError, clean_line

NAME = re.compile(r'^[a-z0-9][a-z0-9_-]{0,31}$')      # EcoLogger の setups.NAME と同じ
GATE = ('lat', 'lon', 'bearing', 'width_m')
MAX_SECTORS = 20
_lock = threading.Lock()


# 新しいコースの線のほかの値（EcoLogger の course_lines.NEW_COURSE_LINE・DEFAULT_RACING_KMH・setups.COURSE_DASH と同じ）
NEW_LINE = {'min_lap_s': 20.0, 'max_lap_s': 3600.0, 'total_laps': None, 'time_limit_s': None, 'margin_s': None,
            'pit_offset_m': None, 'pit_max_kmh': None}
NEW_WIDTH_M = 30.0
RACING_KMH = 60
DASH = ('pit_speed_limit_kmh', 'pit_speed_warn_kmh', 'pit_lane_max_kmh')


class CourseError(ValueError):
    pass


_DMS = re.compile(r'(\d+(?:\.\d+)?)\s*[°度]\s*(?:(\d+(?:\.\d+)?)\s*[\'′分])?\s*(?:(\d+(?:\.\d+)?)\s*(?:"|″|\'\'|秒))?\s*([NSEW北南東西])',
                  re.I)


def parse_place(text):
    """貼った場所の文字から (緯度, 経度)。Googleマップの「35.0325, 137.4691」・URL（@緯度,経度 か !3d緯度!4d経度）・
    35°01'57.1"N 137°28'08.7"E の形を読む。読めなければ CourseError"""
    s = str(text or '').strip()
    m = re.search(r'!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)', s) or re.search(r'@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)', s)
    if m:
        lat, lon = float(m.group(1)), float(m.group(2))
    else:
        s2 = re.sub(r'([北南])緯\s*([^東西]+)', r'\2\1 ', s)          # 北緯35度1分57秒 → 35度1分57秒 北
        s2 = re.sub(r'([東西])経\s*(.+)', r'\2\1', s2)
        dms = _DMS.findall(s2)
        if len(dms) == 2:
            vals = {}
            for d, mi, se, h in dms:
                v = float(d) + float(mi or 0) / 60 + float(se or 0) / 3600
                h = h.upper()
                if h in 'SW南西':
                    v = -v
                vals['lat' if h in 'NS北南' else 'lon'] = v
            if len(vals) != 2:
                raise CourseError('緯度と経度の両方が要ります（北緯・東経）')
            lat, lon = vals['lat'], vals['lon']
        else:
            nums = re.findall(r'-?\d+(?:\.\d+)?', s)
            if len(nums) != 2:
                raise CourseError('場所が読めません。Googleマップでコースの上を右クリックして出る「35.0325, 137.4691」のような数を貼ってください')
            lat, lon = float(nums[0]), float(nums[1])
    if not (-90 <= lat <= 90 and -180 <= lon <= 180) or (lat == 0 and lon == 0):
        raise CourseError('場所（緯度・経度）が範囲の外です')
    return round(lat, 7), round(lon, 7)


def _here():
    """このアプリの置き場（exe ならその隣、ソースならリポジトリ）"""
    if getattr(sys, 'frozen', False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parents[1]


def find_dir(home=None, env=None, here=None):
    """(フォルダー, どこで見つけたか)。見つからなければ (None, 探した所の説明)"""
    home = Path(home or Path.home())
    env = os.environ if env is None else env
    places = []
    if env.get('ECOLOGGER_COURSES'):
        places.append((env['ECOLOGGER_COURSES'], '環境変数 ECOLOGGER_COURSES'))
    txt = home / '.ecologger' / 'courses_dir.txt'
    try:
        line = txt.read_text(encoding='utf-8').strip().splitlines()[0].strip().strip('"')
        if line:
            places.append((line, str(txt)))
    except (OSError, IndexError):
        pass
    base = Path(here or _here())
    for p in (base.parent / 'EcoLogger', base.parent.parent / 'EcoLogger'):
        places.append((p / 'tools' / 'setups' / 'courses', f'隣の {p}'))
    for place, where in places:
        p = Path(place).expanduser()
        if p.is_dir():
            return p, where
    return None, ('ロガーのコースの設定が見つかりません。ロガーのアプリから解析アプリを開くか、'
                  '%USERPROFILE%\\.ecologger\\courses_dir.txt の1行目に EcoLogger\\tools\\setups\\courses のフォルダーを書いてください')


def _gate(x):
    return {k: x[k] for k in GATE if k in x}


def read(folder, cid):
    path = Path(folder) / f'{cid}.json'
    try:
        d = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as e:
        raise CourseError(f'{path.name} を読めません（{e}）')
    if not isinstance(d, dict) or d.get('format') != 1 or not isinstance(d.get('line'), dict):
        raise CourseError(f'{path.name} はコースの設定の形ではありません')
    return d


def listing(folder):
    """[{id, name, line, sectors, mtime}]。形のおかしいファイルは {id, name, error}"""
    out = []
    if not folder:
        return out
    for p in sorted(Path(folder).glob('*.json')):
        cid = p.stem
        if not NAME.match(cid):
            continue
        try:
            d = read(folder, cid)
            line = d['line']
            out.append({'id': cid, 'name': d.get('name') or cid, 'line': clean_line(line),
                        'sectors': [clean_line(s) for s in line.get('sectors') or []],
                        'start': _opt(line.get('start')), 'goal': _opt(line.get('goal')),
                        'mtime': datetime.fromtimestamp(p.stat().st_mtime).strftime('%Y-%m-%d %H:%M')})
        except (CourseError, LineError, OSError) as e:
            out.append({'id': cid, 'name': cid, 'error': str(e)})
    return out


def _opt(gate):
    """スタート／ゴールの線（無ければ None）"""
    return None if gate is None else clean_line(gate)


KEEP = object()     # plan・save で、スタート／ゴールの線を今のファイルのままにする印


def for_course(folder, course):
    """走行のコースの名前（設定の name か id）に合う設定。無ければ None"""
    found = [c for c in listing(folder) if 'error' not in c]
    return next((c for c in found if c['name'] == course), None) or next((c for c in found if c['id'] == course), None)


def _move_m(a, b):
    k = 111320.0
    dy = (b['lat'] - a['lat']) * k
    dx = (b['lon'] - a['lon']) * k * math.cos(math.radians(a['lat']))
    return math.hypot(dx, dy)


def _turn(a, b):
    return abs((b - a + 180) % 360 - 180)


def describe(old, new, label):
    """一本の線の変わり方の文（変わらなければ None）"""
    if old is None:
        return f'{label}：足す'
    if new is None:
        return f'{label}：消す'
    parts = []
    m = _move_m(old, new)
    if m >= 0.05:
        parts.append(f'{m:.1f} m 動く')
    t = _turn(old['bearing'], new['bearing'])
    if t >= 0.05:
        parts.append(f'向き {old["bearing"]:g}° → {new["bearing"]:g}°')
    if abs(old['width_m'] - new['width_m']) >= 0.05:
        parts.append(f'幅 {old["width_m"]:g} → {new["width_m"]:g} m')
    return f'{label}：{"・".join(parts)}' if parts else None


def plan(folder, cid, line, sectors, start=KEEP, goal=KEEP):
    """解析の線を設定 <cid>.json へ書くと、どうなるか（書かない）。start・goal は線1本か None（消す）。渡さなければ今のまま。
    {'id', 'name', 'same', 'changes', 'notes', 'data'（書く中身）}。おかしければ CourseError"""
    if not folder:
        raise CourseError('ロガーのコースの設定のフォルダーが見つかりません')
    cid = str(cid or '').strip()
    if not NAME.match(cid):
        raise CourseError('コースの設定の名前がおかしい')
    if not (Path(folder) / f'{cid}.json').is_file():
        raise CourseError(f'ロガーのコースの設定 {cid}.json がありません。新しいコースは「コースだけ開く」の「新しいコースを作る…」で作ってください')
    try:
        new_line = clean_line(line)
        new_secs = [clean_line(s) for s in (sectors or [])]
    except LineError as e:
        raise CourseError(str(e))
    if len(new_secs) > MAX_SECTORS:
        raise CourseError(f'セクターの線は{MAX_SECTORS}本まで')
    try:
        ends = {k: (v if v is KEEP else _opt(v)) for k, v in (('start', start), ('goal', goal))}
    except LineError as e:
        raise CourseError(str(e))
    d = read(folder, cid)
    old_line = d['line']
    old_secs = old_line.get('sectors') or []
    try:
        old_c = clean_line(old_line)
    except LineError:
        old_c = None
    changes = [describe(old_c, new_line, 'コントロールライン')]
    for i in range(max(len(old_secs), len(new_secs))):
        o = clean_line(old_secs[i]) if i < len(old_secs) else None
        n = new_secs[i] if i < len(new_secs) else None
        changes.append(describe(o, n, f'セクターの線 {i + 1}'))
    for key, label in (('start', 'スタートの線'), ('goal', 'ゴールの線')):
        if ends[key] is KEEP:
            continue
        try:
            o = _opt(old_line.get(key))
        except LineError:
            o = None
        if o is not None or ends[key] is not None:
            changes.append(describe(o, ends[key], label))
    changes = [c for c in changes if c]
    data = json.loads(json.dumps(d))
    data['line'].update(new_line)
    data['line']['sectors'] = [dict(s) for s in new_secs]
    for key in ('start', 'goal'):
        if ends[key] is not KEEP:
            data['line'][key] = None if ends[key] is None else dict(ends[key])
    stamp = f'{datetime.now():%Y-%m-%d}'
    if changes:
        data['notes'] = list(d.get('notes') or []) + [f'line（{stamp}）：解析アプリで直して保存した（{"・".join(changes)}）']
    notes = ['変えるのは線（コントロールライン・スタート・ゴール・セクターの線の場所・向き・幅）だけです。1周の最短・ピット・車載画面の値はそのまま。',
             '今のファイルは、保存する前に控えます。',
             'このファイルはロガーの公開のリポジトリに入ります。サーキットなど、人に見られてよい場所の線だけにしてください。',
             '保存しても、本体の線は変わりません。本体へは「本体へ入れる…」で入れます（PCのEcoLoggerアプリが入れます）。']
    return {'id': cid, 'name': d.get('name') or cid, 'same': not changes,
            'changes': changes or ['変わる所はありません（ロガーの設定の線は、もう同じです）'], 'notes': notes, 'data': data}


def create(folder, cid, name, lat, lon):
    """まだ無いコースの設定 <cid>.json を、だいたいの場所 (lat, lon) に作る。線の向き・場所は仮で、作ったあと置き直す。
    {'id', 'name', 'line'} を返す。おかしければ CourseError"""
    if not folder:
        raise CourseError('ロガーのコースの設定のフォルダーが見つかりません')
    cid = str(cid or '').strip()
    if not NAME.match(cid):
        raise CourseError('設定の名前は、英小文字・数字・_・- で32文字までにしてください（例：fuji・motegi）')
    name = str(name or '').strip() or cid
    if len(name) > 40:
        raise CourseError('コースの名前は40文字までにしてください')
    try:
        line = clean_line({'lat': lat, 'lon': lon, 'bearing': 0.0, 'width_m': NEW_WIDTH_M})
    except LineError as e:
        raise CourseError(str(e))
    with _lock:
        folder = Path(folder)
        path = folder / f'{cid}.json'
        if path.exists():
            raise CourseError(f'{cid}.json はもうあります。別の設定の名前にするか、「コースだけ開く」でそのコースを開いてください')
        taken = next((c for c in listing(folder) if c.get('name') == name), None)
        if taken:
            raise CourseError(f'「{name}」という名前のコースは、もうあります（{taken["id"]}.json）')
        stamp = f'{datetime.now():%Y-%m-%d}'
        data = {'format': 1, 'id': cid, 'name': name,
                'line': {'enabled': True, **line, 'start': None, 'goal': None, 'sectors': [], **NEW_LINE},
                'dash': {k: None for k in DASH},
                'confirm': {'racing_speed_kmh': RACING_KMH},
                'notes': [f'line（{stamp}）：解析アプリで、だいたいの場所から作った（向き・場所は仮。航空写真で置き直す）。公式の計測の位置かは確かめていない',
                          f'line.min_lap_s・max_lap_s・pit_offset_m・pit_max_kmh：仮の値（最短{NEW_LINE["min_lap_s"]:g}秒。ピットは見分けない）。走ってから決める',
                          f'dash：ピットの制限速度はまだ決めていない。confirm.racing_speed_kmh：仮に{RACING_KMH} km/h']}
        text = json.dumps(data, ensure_ascii=False, indent=1) + '\n'
        tmp = path.with_suffix('.tmp')
        with open(tmp, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)
        try:
            os.link(tmp, path)          # 同じ名前のファイルが間に作られていたら上書きしない
        except FileExistsError:
            raise CourseError(f'{cid}.json はもうあります')
        except OSError:
            if path.exists():
                raise CourseError(f'{cid}.json はもうあります')
            tmp.replace(path)
        finally:
            if tmp.exists():
                tmp.unlink()
        read(folder, cid)
        return {'id': cid, 'name': name, 'line': line}


def save(folder, cid, line, sectors, backups, start=KEEP, goal=KEEP):
    """設定 <cid>.json の線を書き換える。前のファイルは backups へ控える。{'id', 'name', 'changes', 'backup'} を返す"""
    with _lock:
        p = plan(folder, cid, line, sectors, start, goal)
        path = Path(folder) / f'{p["id"]}.json'
        if p['same']:
            return {'id': p['id'], 'name': p['name'], 'changes': p['changes'], 'backup': None}
        backups = Path(backups)
        backups.mkdir(parents=True, exist_ok=True)
        bak = backups / f'{p["id"]}-{datetime.now():%Y%m%d-%H%M%S}.json'
        shutil.copy2(path, bak)
        text = json.dumps(p['data'], ensure_ascii=False, indent=1) + '\n'
        tmp = path.with_suffix('.tmp')
        with open(tmp, 'w', encoding='utf-8', newline='\n') as f:      # ロガーのリポジトリのファイルと同じ LF
            f.write(text)
        tmp.replace(path)
        back = read(folder, p['id'])
        if clean_line(back['line']) != clean_line(p['data']['line']) or                 [_opt(back['line'].get(k)) for k in ('start', 'goal')] != [_opt(p['data']['line'].get(k)) for k in ('start', 'goal')]:
            raise CourseError('書いたあと読み直した線が違います（控え：' + str(bak) + '）')
        return {'id': p['id'], 'name': p['name'], 'changes': p['changes'], 'backup': str(bak)}
