"""解析アプリを Claude Code・Claude デスクトップから見る MCP サーバー（SP-10-65）。

    python <このフォルダー>/ecoanalysis/mcp_server.py [--url http://127.0.0.1:58730/]

- MCP の stdio（1行に1つの JSON-RPC）で話す。Claude Code には `claude mcp add` で登録する（README の「AI に聞く」）
- 中身は、開いている解析アプリの裏（/api/ai/）を呼ぶだけ。走行は読まないので、アプリが開いていないと答えられない
  （開いているアプリの番号は ~/.ecologger-analysis/running.json。無ければいつもの番号 58730）
- 標準のライブラリだけで書く（numpy なども読まない）。どの Python からでも、ファイルの場所を渡して動かせる
"""
import argparse
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

NAME = 'ecologger-analysis'
VERSION = '0.2.0'
PROTOCOL = '2025-06-18'
HOME = Path.home() / '.ecologger-analysis'
PORT = 58730              # server.PORT と同じ（ここでは server を読まない）
API_HEADER = 'X-EcoAnalysis'
TIMEOUT_S = 60

INSTRUCTIONS = """自作のデータロガー（EcoLogger）の走行を見る解析アプリ「EcoLogger Analysis」の中を読む道具。
- 「いま見ている所」「この周」「ここ」と言われたら、まず get_view で画面の状態（選んだ周・基準の周・カーソル・見えている範囲）を読む
- 周は "s1:20"（走行の番号:周の番号）で指す。走行の番号はアプリを開くたびに振り直すので、get_view か get_laps で確かめる
- "s1:best" は、走行 s1 のコースの理論ベストの区間（無ければセクター）をつないだ周。どの区間をどの周から取ったかは get_laps の theory.stitched
- 距離は基準の周の頭からの m（アプリの距離の横軸と同じ）、時刻は周の頭からの秒。gap_s・vs_ref_s は基準の周との差で、＋が遅い
- 線の形を見たいときは get_trace（CSV）。範囲を絞り、刻みを粗くして行を少なくする
- 区間（コーナー）ごとの比べは get_sections、周ごとの最大・最小・平均は get_lap_stats
- 「ここ」と示したいときは show_on_screen で画面のカーソル・範囲を動かし、ひとこと（note）を添える。周の選びは頼まれたときだけ変える
- 答えはアプリの画面と同じ周の切り方・線・計算チャンネルで出している。アプリを閉じていると呼べない"""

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
    {'name': 'get_lap_stats',
     'description': '走行の全部の周の、チャンネルごとの最大・最小・平均（[最大, 最小, 平均]）。周の番号ごと',
     'inputSchema': {'type': 'object', 'required': ['run', 'channels'], 'properties': {
         'run': {'type': 'string', 'description': '走行の番号（"s1"）'},
         'channels': {'type': 'array', 'items': {'type': 'string'}, 'maxItems': 24}}}},
]


class AppError(Exception):
    pass


def app_url(url=None):
    if url:
        return url.rstrip('/') + '/'
    try:
        port = int(json.loads((HOME / 'running.json').read_text(encoding='utf-8'))['port'])
    except (OSError, ValueError, KeyError, TypeError):
        port = PORT
    return f'http://127.0.0.1:{port}/'


def call_app(base, path, body=None):
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(base + 'api/' + path, data=data, headers={API_HEADER: '1', 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:
            j = json.loads(r.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        with e:
            try:
                j = json.loads(e.read().decode('utf-8'))
            except ValueError:
                raise AppError(f'解析アプリが断りました（{e.code}）') from e
    except (urllib.error.URLError, OSError) as e:
        raise AppError('解析アプリ（EcoLogger Analysis）が開いていません。アプリを開いて走行と周を選んでから、もう一度聞いてください') from e
    except ValueError as e:
        raise AppError('解析アプリの返事が読めません') from e
    if not j.get('ok'):
        raise AppError(j.get('error') or '解析アプリが答えられませんでした')
    j.pop('ok', None)
    return j


def run_tool(base, name, args):
    """道具を呼び、MCP の返事の content（文）を返す"""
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
    elif name == 'get_lap_stats':
        out = call_app(base, 'lapstats', {'id': args.get('run'), 'mode': 'app', 'channels': args.get('channels') or []})
    else:
        raise AppError(f'知らない道具：{name}')
    return json.dumps(out, ensure_ascii=False)


def handle(msg, base):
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
            text, err = run_tool(base, params.get('name'), params.get('arguments')), False
        except AppError as e:
            text, err = str(e), True
        result = {'content': [{'type': 'text', 'text': text}], 'isError': err}
    else:
        return {'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32601, 'message': f'Method not found: {method}'}}
    return {'jsonrpc': '2.0', 'id': mid, 'result': result}


def serve(stdin, stdout, url=None):
    base = app_url(url)
    for raw in stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line.decode('utf-8') if isinstance(line, bytes) else line)
        except ValueError:
            reply = {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Parse error'}}
        else:
            if url is None:
                base = app_url()                   # アプリを開き直すと番号が変わることがある
            reply = handle(msg, base)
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
