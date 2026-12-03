"""PCのEcoLoggerアプリに頼んで、本体へ線を入れる・車のいまの位置を読む（SP-14-4、2026-12-03。SPEC.md 7-7・7-8）。

解析アプリは本体と直接つながない（本体とつなぐのは、PCのEcoLoggerとスマホの操作アプリだけ）。本体へ入れるときは、
EcoLoggerアプリ（127.0.0.1:8791 の画面の裏）の操作 /api/op/line_plan・line_set・car_here を、EcoLoggerの画面と
同じ形で呼ぶ。USB・テザリングでつながっていれば本体へ直接、いなければLTE（4桁の確認つき）は、EcoLoggerが決める。

EcoLoggerアプリが動いていなければ起こす（デスクトップの「EcoLogger」と同じ、専用の窓）。起こし方は
EcoLoggerアプリが動くたびに書く %USERPROFILE%\\.ecologger\\ecologger_app.json（{"argv": [...], "cwd": "..."}）を使い、
無ければコースの設定のフォルダーの3つ上（EcoLoggerのリポジトリ）の tools/video_collect/ecologger_window.py を pyw で動かす。
"""
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

PORT = 8791
HEADER = 'X-Video-Collect'      # EcoLoggerの画面が操作に付ける印（ほかのページから押されないため）
WAKE_S = 25                     # 起こしてから画面の裏が答えるまで待つ長さ
NOT_RUNNING = ('PCのEcoLoggerアプリを起こせませんでした。デスクトップの「EcoLogger」を開いてから、もう一度押してください')


class LoggerError(RuntimeError):
    """EcoLoggerが断った・答えない。str() が理由"""


def base(port=PORT):
    return f'http://127.0.0.1:{port}'


def running(port=PORT, timeout=2):
    """EcoLoggerアプリが答えるか（/api/state に job と sd がある＝EcoLoggerの画面の裏）"""
    try:
        with urllib.request.urlopen(base(port) + '/api/state', timeout=timeout) as r:
            state = json.loads(r.read())
    except (OSError, ValueError):
        return False
    return isinstance(state, dict) and 'job' in state and 'sd' in state


def launcher(home=None, courses_dir=None):
    """起こし方 (argv, cwd)。分からなければ None"""
    home = Path(home or Path.home())
    try:
        d = json.loads((home / '.ecologger' / 'ecologger_app.json').read_text(encoding='utf-8'))
        argv = d.get('argv')
        if isinstance(argv, list) and argv and all(isinstance(a, str) for a in argv) and Path(argv[0]).is_file():
            return argv, d.get('cwd') or None
    except (OSError, ValueError, AttributeError):
        pass
    if courses_dir:
        script = Path(courses_dir).resolve().parents[2] / 'tools' / 'video_collect' / 'ecologger_window.py'
        if script.is_file():
            return ['pyw', '-3', str(script)], str(script.parent)
    return None


def wake(home=None, courses_dir=None, port=PORT, wait=WAKE_S, sleep=time.sleep):
    """動いていなければ起こして、答えるまで待つ。起こせなければ LoggerError"""
    if running(port):
        return False
    how = launcher(home, courses_dir)
    if how is None:
        raise LoggerError(NOT_RUNNING)
    argv, cwd = how
    flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0) if sys.platform == 'win32' else 0
    try:
        subprocess.Popen(argv, cwd=cwd, creationflags=flags, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, close_fds=True)
    except OSError as e:
        raise LoggerError(f'{NOT_RUNNING}（{e}）')
    end = time.time() + wait
    while time.time() < end:
        sleep(0.5)
        if running(port):
            return True
    raise LoggerError(NOT_RUNNING)


def call(path, body=None, port=PORT, timeout=60):
    """EcoLoggerの操作を呼ぶ。返事（dict）。断られたら LoggerError（EcoLoggerの言葉のまま）"""
    data = json.dumps(body or {}).encode()
    req = urllib.request.Request(base(port) + path, data=data, method='POST',
                                 headers={'Content-Type': 'application/json', HEADER: '1'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        with e:
            try:
                why = json.loads(e.read()).get('error')
            except (ValueError, AttributeError):
                why = None
        raise LoggerError(why or f'EcoLoggerが断りました（HTTP {e.code}）')
    except (OSError, ValueError) as e:
        raise LoggerError(f'EcoLoggerアプリが答えません（{e}）。デスクトップの「EcoLogger」が開いているか確かめてください')


def export_state(port=PORT):
    """EcoLoggerの解析用の書き出しの様子（{running, run, line, ok, error, out}。無ければ None）"""
    try:
        with urllib.request.urlopen(base(port) + '/api/state', timeout=5) as r:
            return json.loads(r.read()).get('ecorun')
    except (OSError, ValueError) as e:
        raise LoggerError(f'EcoLoggerアプリが答えません（{e}）')


def op_state(port=PORT):
    """EcoLoggerのいまの操作（線を入れる途中・結果）とつながり。{'op', 'connected', 'via', 'time'}"""
    try:
        with urllib.request.urlopen(base(port) + '/api/state', timeout=5) as r:
            s = json.loads(r.read())
    except (OSError, ValueError) as e:
        raise LoggerError(f'EcoLoggerアプリが答えません（{e}）')
    now = s.get('now') or {}
    course = s.get('course') or {}
    return {'op': now.get('op'), 'connected': bool(course.get('connected')), 'via': course.get('via') or '', 'time': s.get('time')}
