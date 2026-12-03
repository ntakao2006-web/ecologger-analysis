"""ロガー（EcoLogger）の PC のコースの設定 <id>.json と、線をやり取りする（SP-10-45）。

線の正は EcoLogger の PC のコースの設定（tools/setups/courses/<id>.json）。ロガーのアプリ「コースと線」はそこから
本体へ線を入れ、現地で本体の線を直したときもそこへ保存する。解析アプリはそのファイルを
  - 読む：設定の線を、線の版として取り込む（現地で直した線を解析へ持ってくる）
  - 書く：解析で直した線（コントロールライン・セクターの線）を、設定の線へ書き戻す（ロガーのアプリが本体へ入れる）
だけで、本体へは直接つながない。書くのは線の場所・向き・幅とセクターの線だけで、1周の最短・ピット・車載画面の値・
スタート／ゴールの線は触らない。ファイルがまだ無いコース（新しいコース）はロガーのアプリで作る。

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


class CourseError(ValueError):
    pass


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
                        'mtime': datetime.fromtimestamp(p.stat().st_mtime).strftime('%Y-%m-%d %H:%M')})
        except (CourseError, LineError, OSError) as e:
            out.append({'id': cid, 'name': cid, 'error': str(e)})
    return out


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


def plan(folder, cid, line, sectors):
    """解析の線を設定 <cid>.json へ書くと、どうなるか（書かない）。
    {'id', 'name', 'same', 'changes', 'notes', 'data'（書く中身）}。おかしければ CourseError"""
    if not folder:
        raise CourseError('ロガーのコースの設定のフォルダーが見つかりません')
    cid = str(cid or '').strip()
    if not NAME.match(cid):
        raise CourseError('コースの設定の名前がおかしい')
    if not (Path(folder) / f'{cid}.json').is_file():
        raise CourseError(f'ロガーのコースの設定 {cid}.json がありません。新しいコースはロガーのアプリの「コースと線」で作ってください')
    try:
        new_line = clean_line(line)
        new_secs = [clean_line(s) for s in (sectors or [])]
    except LineError as e:
        raise CourseError(str(e))
    if len(new_secs) > MAX_SECTORS:
        raise CourseError(f'セクターの線は{MAX_SECTORS}本まで')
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
    changes = [c for c in changes if c]
    data = json.loads(json.dumps(d))
    data['line'].update(new_line)
    data['line']['sectors'] = [dict(s) for s in new_secs]
    stamp = f'{datetime.now():%Y-%m-%d}'
    if changes:
        data['notes'] = list(d.get('notes') or []) + [f'line（{stamp}）：解析アプリで直して保存した（{"・".join(changes)}）']
    notes = ['変えるのは線（コントロールラインとセクターの線の場所・向き・幅）だけです。1周の最短・ピット・車載画面の値・スタート／ゴールの線はそのまま。',
             '今のファイルは、保存する前に控えます。',
             'このファイルはロガーの公開のリポジトリに入ります。サーキットなど、人に見られてよい場所の線だけにしてください。',
             '保存しても、本体の線は変わりません。本体へは、ロガーのアプリの「コースと線」で、この設定を選んで「本体へ入れる」で入れます。']
    return {'id': cid, 'name': d.get('name') or cid, 'same': not changes,
            'changes': changes or ['変わる所はありません（ロガーの設定の線は、もう同じです）'], 'notes': notes, 'data': data}


def save(folder, cid, line, sectors, backups):
    """設定 <cid>.json の線を書き換える。前のファイルは backups へ控える。{'id', 'name', 'changes', 'backup'} を返す"""
    with _lock:
        p = plan(folder, cid, line, sectors)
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
        if clean_line(back['line']) != clean_line(p['data']['line']):
            raise CourseError('書いたあと読み直した線が違います（控え：' + str(bak) + '）')
        return {'id': p['id'], 'name': p['name'], 'changes': p['changes'], 'backup': str(bak)}
