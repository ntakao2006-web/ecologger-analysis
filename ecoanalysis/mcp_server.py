"""解析アプリを Claude Code・Claude デスクトップから見る MCP サーバー（SP-10-65）。

    python <このフォルダー>/ecoanalysis/mcp_server.py [--url http://127.0.0.1:58730/]

- MCP の stdio（1行に1つの JSON-RPC）で話す。Claude Code には `claude mcp add` で登録する（README の「AI に聞く」）
- 中身は、動いている解析アプリの裏（/api/ai/）を呼ぶだけ。走行は自分では読まない
- 呼ぶ先は道具を呼ぶたびに探す（SP-10-69）：開いている窓のアプリ（番号は ~/.ecologger-analysis/running.json）→ 窓なしで裏で動いているもの
  （58731）→ いつもの番号 58730。どれも居なければ、窓なしで起こす（python -m ecoanalysis --headless。しばらく使わなければ自分で終わる）
- 呼ぶ先が前と替わると走行の番号（s1 など）が振り直されるので、番号を渡した頼みは一度だけ断って、確かめ直してもらう
- 標準のライブラリだけで書く（numpy なども読まない）。どの Python からでも、ファイルの場所を渡して動かせる
"""
import argparse
import json
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

NAME = 'ecologger-analysis'
VERSION = '0.2.0'
PROTOCOL = '2025-06-18'
HOME = Path.home() / '.ecologger-analysis'
PORT = 58730              # server.PORT と同じ（ここでは server を読まない）
BACK_PORT = 58731         # server.BACK_PORT と同じ
ROOT = Path(__file__).resolve().parent.parent
WAKE_S = 120              # 窓なしで起こして、前回の走行を開き終えるまで待つ秒
API_HEADER = 'X-EcoAnalysis'
TIMEOUT_S = 60
OPEN_TIMEOUT_S = 180      # 走行を初めて開くときは読むのに時間がかかる

INSTRUCTIONS = """自作のデータロガー（EcoLogger）の走行を見る解析アプリ「EcoLogger Analysis」の中を読む道具。
- 「いま見ている所」「この周」「ここ」と言われたら、まず get_view で画面の状態（選んだ周・基準の周・カーソル・見えている範囲）を読む
- 周は "s1:20"（走行の番号:周の番号）で指す。走行の番号はアプリを開くたびに振り直すので、get_view か get_laps で確かめる
- "s1:best" は、走行 s1 のコースの理論ベストの区間（無ければセクター）をつないだ周。どの区間をどの周から取ったかは get_laps の theory.stitched
- 距離は基準の周の頭からの m（アプリの距離の横軸と同じ）、時刻は周の頭からの秒。gap_s・vs_ref_s は基準の周との差で、＋が遅い
- 線の形を見たいときは get_trace（CSV）。範囲を絞り、刻みを粗くして行を少なくする
- 区間（コーナー）ごとの比べは get_sections、周ごとの最大・最小・平均は get_lap_stats
- 「ここ」と示したいときは show_on_screen で画面のカーソル・範囲を動かし、ひとこと（note）を添える。周の選びは頼まれたときだけ変える
- 答えはアプリの画面と同じ周の切り方・線・計算チャンネルで出している
- アプリの窓が閉じていても使える（裏で窓なしのアプリが起き、前回開いていた走行を開く）。そのときは get_view の screen が無く、show_on_screen は使えない
- 見たい走行が開いていなければ、list_runs で探して open_run で開く。周の車載動画は get_frames で見られる（前方のカメラの絵。車輪やペダルは写っていないことが多い）"""

LAPS = {'type': 'array', 'items': {'type': 'string'}, 'maxItems': 8,
        'description': '周の並び（"s1:20" の形。"s1:best" は理論ベストの区間をつないだ周。先頭が見出し）。省けば画面で選んでいる周'}

TOOLS = [
    {'name': 'get_view',
     'description': 'いま解析アプリで見ているもの：開いている走行（ベスト・理論ベスト）、選んでいる周と基準の周、横軸（距離か時間）、'
                    'カーソルの所の各周の値と基準の周との差、グラフで見えている範囲での各周のかかった秒と最大・最小・平均、'
                    '区間の頭の位置、使えるチャンネルの名前。「ここ」「いま見てる所」はこれで分かる',
     'inputSchema': {'type': 'object', 'properties': {}}},
    {'name': 'get_laps',
     'description': '走行の周の一覧：周ごとのタイム・セクターのタイム・区間（コーナー）のタイムと、区間ごとのベスト',
     'inputSchema': {'type': 'object', 'properties': {
         'run': {'type': 'string', 'description': '走行の番号（"s1"）。省けば開いている全部'}}}},
    {'name': 'get_trace',
     'description': '周の線の値を、距離（m）か周の頭からの秒の刻みで並べた CSV。列は L1.t（その距離を通った周の秒）・'
                    'L1.gap（基準の周との差、＋が遅い）・L1.<チャンネル>…（L1 などは legend の周）。'
                    '範囲を省くと、画面で寄せている範囲（寄せていなければ1周）',
     'inputSchema': {'type': 'object', 'properties': {
         'laps': LAPS,
         'channels': {'type': 'array', 'items': {'type': 'string'}, 'maxItems': 24,
                      'description': 'チャンネルの名前（"Speed"・"BrakePress" など。get_view の available_channels）。省けば画面のもの'},
         'axis': {'type': 'string', 'enum': ['dist', 'time'], 'description': '横軸。省けば画面のもの'},
         'from': {'type': 'number', 'description': '範囲の頭（m か秒）'},
         'to': {'type': 'number', 'description': '範囲の終わり（m か秒）'},
         'step': {'type': 'number', 'description': '刻み（m か秒）。省けば300行ほどになるように'}}}},
    {'name': 'get_sections',
     'description': '区間（コーナー）ごとの、周ごとのタイムと基準の周との差・進入と脱出の速さ・区間の頭からブレーキの踏み始めまでの m・'
                    'ボトムの速さとその位置・ボトムの旋回半径。各周のブレーキの踏み始め・離した所（距離・速さ）も',
     'inputSchema': {'type': 'object', 'properties': {'laps': LAPS}}},
    {'name': 'show_on_screen',
     'description': '解析アプリの画面を動かして、ユーザーに見せる：周を選ぶ・基準の周を決める・横軸を切り替える・グラフにチャンネルを足す・'
                    'グラフとコース図を範囲に寄せる・カーソル（グラフ・コース図・動画・G がそろって動く）を置く・上の帯にひとことを出す。'
                    '位置は基準の周の頭からの距離（*_m、get_view・get_sections・get_trace の dist_m と同じ）か、基準の周の頭からの秒（*_s）。'
                    '「ここです」と言うときに使う。画面が動かし終えるのを待って、動いたあとの画面（get_view と同じ形）を返す。'
                    'ユーザーが選んでいた周を入れ替えるので、周を変えるのは頼まれたとき・比べる周を見せる必要があるときだけ',
     'inputSchema': {'type': 'object', 'properties': {
         'laps': {**LAPS, 'description': '選ぶ周（"s1:20" の形。画面の選びを入れ替える）。省けば今のまま'},
         'ref': {'type': 'string', 'description': '基準にする周（laps の中、laps を省けば画面で選んでいる周の中）'},
         'axis': {'type': 'string', 'enum': ['dist', 'time'], 'description': 'グラフの横軸'},
         'add_channels': {'type': 'array', 'items': {'type': 'string'}, 'maxItems': 8, 'description': 'グラフに足すチャンネル（消しはしない）'},
         'at_m': {'type': 'number', 'description': 'カーソルを置く所（基準の周の距離 m）'},
         'at_s': {'type': 'number', 'description': 'カーソルを置く所（基準の周の頭からの秒）'},
         'from_m': {'type': 'number', 'description': '寄せる範囲の頭（m）。to_m と組で'},
         'to_m': {'type': 'number', 'description': '寄せる範囲の終わり（m）'},
         'from_s': {'type': 'number', 'description': '寄せる範囲の頭（秒）。to_s と組で'},
         'to_s': {'type': 'number', 'description': '寄せる範囲の終わり（秒）'},
         'note': {'type': 'string', 'maxLength': 200, 'description': '画面の上の帯に「Claude：…」と出すひとこと（何を見てほしいか）'},
         'front': {'type': 'boolean', 'description': 'アプリの窓を前に出す（ふだんは出さない。ユーザーが頼んだときだけ）'}}}},
    {'name': 'list_runs',
     'description': '開ける走行の一覧（新しい順）：日付・始まりの時刻・分・周の数・コース・動画つきで開けるか・もう開いていれば走行の番号（open_as）',
     'inputSchema': {'type': 'object', 'properties': {
         'day': {'type': 'string', 'description': '"2026-12-19" か "2026-12"（頭が合うもの）'},
         'course': {'type': 'string', 'description': 'コースの名前の一部（"富士"）'},
         'limit': {'type': 'integer', 'minimum': 1, 'maximum': 200, 'description': '省けば30'}}}},
    {'name': 'open_run',
     'description': '走行を開き、走行の番号（s1 など）を返す。窓のアプリが開いていれば、ユーザーの画面の一覧にも加わる（選んでいる周は変わらない）',
     'inputSchema': {'type': 'object', 'required': ['run'], 'properties': {
         'run': {'type': 'string', 'description': 'list_runs の run'},
         'video': {'type': 'boolean', 'description': '動画つきの書き出しがあればそちらを開く（省けば true）'}}}},
    {'name': 'get_frames',
     'description': '周の車載動画のコマを、1枚の画像に並べて見る（左から右・上から下。各コマの秒と距離は frames）。1コマなら at_s か at_m、'
                    '続きで見るなら範囲（from と to）と count。距離は ref の周の頭からの m（省けばその周）。get_trace の dist_m と合わせるときは、同じ基準の周を ref に渡す',
     'inputSchema': {'type': 'object', 'required': ['lap'], 'properties': {
         'lap': {'type': 'string', 'description': '"s1:20"。"s1:best" でもよい'},
         'ref': {'type': 'string', 'description': '距離の基準の周（"s1:19"）'},
         'at_s': {'type': 'number', 'description': 'その周の頭からの秒'},
         'at_m': {'type': 'number', 'description': '距離（m）'},
         'from_s': {'type': 'number'}, 'to_s': {'type': 'number'},
         'from_m': {'type': 'number'}, 'to_m': {'type': 'number'},
         'count': {'type': 'integer', 'minimum': 2, 'maximum': 12, 'description': '範囲のコマの数（省けば6）'}}}},
    {'name': 'get_lap_stats',
     'description': '走行の全部の周の、チャンネルごとの最大・最小・平均（[最大, 最小, 平均]）。周の番号ごと',
     'inputSchema': {'type': 'object', 'required': ['run', 'channels'], 'properties': {
         'run': {'type': 'string', 'description': '走行の番号（"s1"）'},
         'channels': {'type': 'array', 'items': {'type': 'string'}, 'maxItems': 24}}}},
]


class AppError(Exception):
    pass


class NotRunning(AppError):
    pass


def ask_who(port):
    """その番号で待っている解析アプリの見分け {pid, mode, ready…}。居なければ None"""
    try:
        socket.create_connection(('127.0.0.1', port), timeout=0.5).close()   # 居ない番号へ普通につなぐと、Windows では2秒かかる
    except OSError:
        return None
    req = urllib.request.Request(f'http://127.0.0.1:{port}/api/who', headers={API_HEADER: '1'})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            j = json.loads(r.read().decode('utf-8'))
    except urllib.error.HTTPError as e:            # /api/who の無い前の版の窓のアプリ
        e.close()
        return {'app': NAME, 'mode': 'window', 'ready': True, 'pid': None}
    except (OSError, ValueError):
        return None
    return j if isinstance(j, dict) and j.get('app') == NAME else None


def find_app():
    """動いている解析アプリの (番号, 見分け)。窓のアプリを先に。居なければ None"""
    ports = [BACK_PORT, PORT]
    try:
        ports.insert(0, int(json.loads((HOME / 'running.json').read_text(encoding='utf-8'))['port']))
    except (OSError, ValueError, KeyError, TypeError):
        pass
    for port in dict.fromkeys(ports):
        who = ask_who(port)
        if who:
            return port, who
    return None


def python_exe():
    p = ROOT / '.venv' / 'Scripts' / 'python.exe'     # 解析アプリには numpy などが要るので、このフォルダーの環境を先に
    return str(p) if p.is_file() else sys.executable


def start_back():
    """解析アプリを窓なしで起こす"""
    HOME.mkdir(parents=True, exist_ok=True)
    with open(HOME / 'headless.log', 'wb') as log:    # stdout は MCP の返事に使っているので渡さない
        return subprocess.Popen([python_exe(), '-m', 'ecoanalysis', '--headless'], cwd=str(ROOT), stdin=subprocess.DEVNULL,
                                stdout=log, stderr=log, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))


def wake():
    """動いている解析アプリを探し、居なければ窓なしで起こして、走行を開き終えるまで待つ。(番号, 見分け)"""
    got, proc, until = find_app(), None, time.time() + WAKE_S
    while not got or not got[1].get('ready', True):
        if got is None and proc is None:
            try:
                proc = start_back()
            except OSError as e:
                raise AppError(f'解析アプリを裏で起こせませんでした（{e}）') from e
        elif got is None and proc.poll() is not None:
            got = find_app()                          # 同時に起きたほかの1つに譲って終わったのかもしれない
            if got is None:
                try:
                    tail = (HOME / 'headless.log').read_text(encoding='utf-8', errors='replace').strip().splitlines()[-1:]
                except OSError:
                    tail = []
                raise AppError('解析アプリを裏で起こせませんでした：' + (tail or ['理由は分かりません'])[0])
            continue
        if time.time() > until:
            raise AppError('解析アプリが裏で走行を開き終えません。少し待ってから、もう一度呼んでください')
        time.sleep(0.3)
        got = find_app()
    return got


class Link:
    """呼ぶ先。url を渡されたらいつもそこ。渡されなければ、呼ぶたびに探す（窓が開いた・閉じたのに付いていく）"""

    def __init__(self, url=None):
        self.url, self.last = url.rstrip('/') + '/' if url else None, None

    def base(self, args):
        if self.url:
            return self.url
        port, who = wake()
        now, before = (port, who.get('pid')), self.last
        self.last = now
        numbered = any(args.get(k) for k in ('laps', 'lap', 'ref')) or re.match(r's\d+$', str(args.get('run') or ''))
        if before and before != now and numbered:
            raise AppError('前に答えたあとで解析アプリが入れ替わり（窓を開いた・閉じた、または裏のものが起き直した）、走行の番号（s1 など）が'
                           '振り直されました。get_laps で番号を確かめてから、もう一度呼んでください')
        return f'http://127.0.0.1:{port}/'


def call_app(base, path, body=None, timeout=TIMEOUT_S):
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(base + 'api/' + path, data=data, headers={API_HEADER: '1', 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            j = json.loads(r.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        with e:
            try:
                j = json.loads(e.read().decode('utf-8'))
            except ValueError:
                raise AppError(f'解析アプリが断りました（{e.code}）') from e
    except (urllib.error.URLError, OSError) as e:
        if isinstance(e, TimeoutError) or isinstance(getattr(e, 'reason', None), TimeoutError):
            raise AppError('解析アプリの返事に時間がかかっています。少し待ってから、もう一度呼んでください') from e
        raise NotRunning('解析アプリ（EcoLogger Analysis）が開いていません。もう一度呼んでください') from e
    except ValueError as e:
        raise AppError('解析アプリの返事が読めません') from e
    if not j.get('ok'):
        raise AppError(j.get('error') or '解析アプリが答えられませんでした')
    j.pop('ok', None)
    return j


def run_tool(base, name, args):
    """道具を呼び、MCP の返事の文（get_frames は content の並び）を返す"""
    args = args or {}
    if name == 'get_view':
        out = call_app(base, 'ai/view')
    elif name == 'get_laps':
        out = call_app(base, 'ai/laps', {'run': args.get('run')})
    elif name == 'get_trace':
        out = call_app(base, 'ai/trace', {k: args.get(k) for k in ('laps', 'channels', 'axis', 'from', 'to', 'step')})
        csv = out.pop('csv')
        return json.dumps(out, ensure_ascii=False) + '\n' + csv
    elif name == 'get_sections':
        out = call_app(base, 'ai/sections', {'laps': args.get('laps')})
    elif name == 'show_on_screen':
        keys = ('laps', 'ref', 'axis', 'add_channels', 'at_m', 'at_s', 'from_m', 'to_m', 'from_s', 'to_s', 'note', 'front')
        out = call_app(base, 'ai/show', {k: args[k] for k in keys if args.get(k) is not None})
    elif name == 'list_runs':
        out = call_app(base, 'ai/runs', {k: args.get(k) for k in ('day', 'course', 'limit')})
    elif name == 'open_run':
        out = call_app(base, 'ai/open', {k: args.get(k) for k in ('run', 'video')}, OPEN_TIMEOUT_S)
    elif name == 'get_frames':
        keys = ('lap', 'ref', 'at_s', 'at_m', 'from_s', 'to_s', 'from_m', 'to_m', 'count')
        out = call_app(base, 'ai/frames', {k: args.get(k) for k in keys})
        jpg = out.pop('jpeg_base64')
        return [{'type': 'text', 'text': json.dumps(out, ensure_ascii=False)}, {'type': 'image', 'data': jpg, 'mimeType': 'image/jpeg'}]
    elif name == 'get_lap_stats':
        out = call_app(base, 'lapstats', {'id': args.get('run'), 'mode': 'app', 'channels': args.get('channels') or []})
    else:
        raise AppError(f'知らない道具：{name}')
    return json.dumps(out, ensure_ascii=False)


def use_tool(link, name, args):
    """呼ぶ先を探して道具を呼ぶ。探したあとで裏のアプリが終わったとき（窓が開いた直後など）は、1回だけ探し直す"""
    args = args if isinstance(args, dict) else {}
    if name not in {t['name'] for t in TOOLS}:        # 知らない道具のために起こさない
        raise AppError(f'知らない道具：{name}')
    try:
        return run_tool(link.base(args), name, args)
    except NotRunning:
        if link.url:
            raise
        return run_tool(link.base(args), name, args)


def handle(msg, link):
    """JSON-RPC の1つの頼み → 返事（通知なら None）"""
    if not isinstance(msg, dict):
        return {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32600, 'message': 'Invalid Request'}}
    mid, method = msg.get('id'), msg.get('method')
    if 'id' not in msg:                          # 通知（initialized・cancelled など）には返さない
        return None
    params = msg.get('params') or {}
    if method == 'initialize':
        ver = params.get('protocolVersion') if isinstance(params.get('protocolVersion'), str) else PROTOCOL
        result = {'protocolVersion': ver, 'capabilities': {'tools': {}},
                  'serverInfo': {'name': NAME, 'version': VERSION}, 'instructions': INSTRUCTIONS}
    elif method == 'ping':
        result = {}
    elif method == 'tools/list':
        result = {'tools': TOOLS}
    elif method == 'tools/call':
        try:
            got, err = use_tool(link, params.get('name'), params.get('arguments')), False
        except AppError as e:
            got, err = str(e), True
        result = {'content': got if isinstance(got, list) else [{'type': 'text', 'text': got}], 'isError': err}
    else:
        return {'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32601, 'message': f'Method not found: {method}'}}
    return {'jsonrpc': '2.0', 'id': mid, 'result': result}


def serve(stdin, stdout, url=None):
    link = Link(url)
    for raw in stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line.decode('utf-8') if isinstance(line, bytes) else line)
        except ValueError:
            reply = {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Parse error'}}
        else:
            reply = handle(msg, link)
        if reply is not None:
            try:
                stdout.write(json.dumps(reply, ensure_ascii=False).encode('utf-8') + b'\n')
                stdout.flush()
            except OSError:                        # 呼んだ側（Claude）が先に閉じた
                return


def main(argv=None):
    ap = argparse.ArgumentParser(description='EcoLogger Analysis の MCP サーバー（stdio）')
    ap.add_argument('--url', help='解析アプリの裏の所（既定：開いているアプリの番号）')
    a = ap.parse_args(argv)
    serve(sys.stdin.buffer, sys.stdout.buffer, a.url)
    return 0


if __name__ == '__main__':
    sys.exit(main())
