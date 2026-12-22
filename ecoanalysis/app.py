"""解析アプリの入口：ローカルのサーバーを立て、pywebview の窓で開く。

    python -m ecoanalysis [走行 ...]          専用の窓で開く（走行＝.ecorun のフォルダー。続けて開いておく）
    python -m ecoanalysis --browser           いつものブラウザで開く（開発用）
    python -m ecoanalysis --headless          窓を出さずに裏で動く（AI が使うとき。mcp_server.py が起こす。SP-10-69）
    EcoLogger-Analysis.exe [走行 ...]         配る形（tools/build_exe.py で作る）

- もう開いているアプリがあれば、走行はそちらへ渡して開き、窓を前に出して終わる（2つ目の窓を作らない）。
  開いているアプリの番号は ~/.ecologger-analysis/running.json に置く。
- 窓なし（--headless）は別の番号（server.BACK_PORT）で待ち、running.json は書かない。窓のアプリの起動はこれに気づかず、
  いつもどおり開く。窓が開いたら、またはしばらく頼みが無ければ、裏のほうが自分で終わる。
- 専用の窓には Windows の Microsoft Edge WebView2 ランタイムを使う。無い機器では pywebview が古い IE の表示へ
  黙って切り替わり、この画面が動かないので、先に確かめて、無ければいつものブラウザで開く。
  ブラウザで開いたときは、画面が数秒ごとに裏へ知らせ、知らせが途絶えたら（タブを閉じたら）終わる。
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

from . import __version__, server

TITLE = 'EcoLogger Analysis'
# 窓（WebView2）の作業場所。一時フォルダーに作らせると閉じたあと消しそこねて溜まるので、決まった所に置く
STORAGE = server.HOME / 'webview'
RUNNING = server.HOME / 'running.json'
ICON = server.WEB / 'icon.ico'          # 窓の左上とタスクバーの絵（EcoLogger のデスクトップのアイコンと同じ絵）
APP_ID = 'EcoLogger.Analysis'           # タスクバーで pythonw.exe とまとめられないための名前（EcoLogger のデスクトップのアイコンにも同じものが付く）
IDLE_S = 45            # ブラウザで開いたとき、画面からの知らせがこれだけ途絶えたら終わる
FIRST_S = 180          # ブラウザが一度も知らせてこないまま、これだけ経ったら終わる
BACK_IDLE_S = 20 * 60  # 窓なしのとき、頼みがこれだけ途絶えたら終わる
WEBVIEW2_MIN = (86, 0, 622, 0)
WEBVIEW2_KEYS = ('{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',   # ランタイム
                 '{2CD8A007-E189-409D-A2C8-9AF4EF3C72AA}',   # Beta
                 '{0D50BFEC-CD6A-4F9A-964C-C7416E3ACB10}',   # Dev
                 '{65C35B14-6C1D-4122-AC46-7148CC9D6497}')   # Canary


def webview2_version():
    """入っている WebView2 ランタイムの版（無ければ None）。pywebview と同じレジストリの所を見る"""
    try:
        import winreg
    except ImportError:
        return None
    best = None
    for root, prefix in ((winreg.HKEY_CURRENT_USER, r'SOFTWARE\Microsoft\EdgeUpdate\Clients'),
                         (winreg.HKEY_LOCAL_MACHINE, r'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients'),
                         (winreg.HKEY_LOCAL_MACHINE, r'SOFTWARE\Microsoft\EdgeUpdate\Clients')):
        for key in WEBVIEW2_KEYS:
            try:
                with winreg.OpenKey(root, rf'{prefix}\{key}') as k:
                    pv, _ = winreg.QueryValueEx(k, 'pv')
                v = tuple(int(x) for x in str(pv).split('.'))
            except (OSError, ValueError):
                continue
            if v >= WEBVIEW2_MIN and (best is None or v > best):
                best = v
    return best


def pick_folder(out, start=None, save=None):
    """フォルダーを選ぶ窓を出し、選んだ所を out へ書く（exe のときの、別のプロセスでの呼ばれ方）。start：最初に開く所。
    save に名前を渡すと、動画を保存する所を選ぶ窓にする（SP-10-62）"""
    import tkinter
    import tkinter.filedialog
    r = tkinter.Tk()
    r.withdraw()
    r.attributes('-topmost', True)
    if save:
        got = tkinter.filedialog.asksaveasfilename(title='動画を保存する', initialdir=start or None, initialfile=save,
                                                   defaultextension='.mp4', filetypes=[('MP4 動画', '*.mp4')]) or ''
    else:
        got = tkinter.filedialog.askdirectory(title='走行のフォルダー（.ecorun）を選ぶ', initialdir=start or None) or ''
    Path(out).write_text(got, encoding='utf-8')
    return 0


DROP_MAX = 20


def runs_in(paths, limit=DROP_MAX):
    """窓へ落とされた所から走行のフォルダーを拾う（SP-10-54）：走行そのもの（session.json がある）か、
    走行の入ったフォルダー（1段下まで、名前の順）。重なりは1つにする"""
    out = []
    for p in paths:
        if not p:
            continue
        d = Path(p)
        try:
            if (d / 'session.json').is_file():
                got = [d]
            elif d.is_dir():
                got = sorted(c for c in d.iterdir() if (c / 'session.json').is_file())
            else:
                got = []
        except OSError:
            continue
        for g in got:
            if str(g) not in out:
                out.append(str(g))
    return out[:limit]


def bind_drop(win, store):
    """エクスプローラーから窓へ走行のフォルダーを落とすと開く（複数をまとめて。走行の入ったフォルダーでもよい）。
    pywebview がページの drop で落とされた所の本当の場所（pywebviewFullPath）を渡してくれる"""
    try:
        from webview.dom import DOMEventHandler
    except ImportError:
        return

    def on_drag(_e):
        pass

    def on_drop(e):
        files = ((e or {}).get('dataTransfer') or {}).get('files') or []
        got = runs_in([f.get('pywebviewFullPath') for f in files if isinstance(f, dict)])
        if got:
            store.open_many(got)
        elif files:
            store.notify('落としたものに走行（.ecorun のフォルダー）がありません')

    doc = win.dom.document
    doc.events.dragenter += DOMEventHandler(on_drag, True, True)
    doc.events.dragover += DOMEventHandler(on_drag, True, True, debounce=500)
    doc.events.drop += DOMEventHandler(on_drop, True, True)


def hand_over(paths, timeout=120):
    """もう開いているアプリへ走行を渡す。渡せたら True"""
    try:
        info = json.loads(RUNNING.read_text(encoding='utf-8'))
        port = int(info['port'])
    except (OSError, ValueError, KeyError, TypeError):
        return False
    req = urllib.request.Request(f'http://127.0.0.1:{port}/api/handover', data=json.dumps({'paths': paths}).encode('utf-8'),
                                 headers={server.API_HEADER: '1', 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return bool(json.loads(r.read()).get('ok'))
    except (OSError, ValueError, urllib.error.URLError):
        return False


def write_running(port):
    try:
        server.HOME.mkdir(parents=True, exist_ok=True)
        RUNNING.write_text(json.dumps({'port': port, 'pid': os.getpid(), 'version': __version__}), encoding='utf-8')
    except OSError:
        pass


def clear_running():
    try:
        if json.loads(RUNNING.read_text(encoding='utf-8')).get('pid') == os.getpid():
            RUNNING.unlink()
    except (OSError, ValueError):
        pass


def run_in_browser(srv, url, why):
    """いつものブラウザで開き、画面からの知らせが途絶えるまで待つ"""
    store = srv.store
    store.mode, store.mode_note = 'browser', why
    webbrowser.open(url)
    if sys.stdout:
        print(f'{TITLE} {__version__}: {url}（ブラウザのタブを閉じると、しばらくして終わる。Ctrl+C でもよい）')
    started = time.time()
    try:
        while True:
            time.sleep(2)
            seen = store.last_seen
            if (seen and time.time() - seen > IDLE_S) or (not seen and time.time() - started > FIRST_S):
                break
    except KeyboardInterrupt:
        pass


def ask_who(port, timeout=5):
    """その番号で待っている解析アプリの見分け（Store.who）。居なければ None"""
    req = urllib.request.Request(f'http://127.0.0.1:{port}/api/who', headers={server.API_HEADER: '1'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            j = json.loads(r.read())
    except (OSError, ValueError):
        return None
    return j if isinstance(j, dict) and j.get('app') == 'ecologger-analysis' else None


def window_open():
    """窓（かブラウザ）のアプリが開いているか"""
    try:
        port = int(json.loads(RUNNING.read_text(encoding='utf-8'))['port'])
    except (OSError, ValueError, KeyError, TypeError):
        return False
    return ask_who(port) is not None


def run_headless(paths, port=None, idle=None, tick=2.0):
    """窓を出さずに動く（SP-10-69）。走行を渡さなければ前回の続き（無ければ最近の1つ）を開く。
    窓のアプリが開いたら、または頼みが idle 秒途絶えたら終わる。答えている途中では終わらない"""
    port, idle = server.BACK_PORT if port is None else port, BACK_IDLE_S if idle is None else idle
    if window_open():
        return 0
    store = server.Store()
    store.mode, store.ready = 'headless', False
    try:
        srv, _ = server.start(port, store)
    except OSError:                       # もう裏で動いている（同時に2つ起こされた）なら、それでよい
        return 0 if ask_who(port) else 1
    try:
        store.open_many(paths or store.last()['paths'] or store.recent()[:1])
        store.ready = True
        srv.last_call = time.time()
        while True:
            time.sleep(tick)
            if not srv.busy and (time.time() - srv.last_call > idle or window_open()):
                return 0
    except KeyboardInterrupt:
        return 0
    finally:
        srv.shutdown()
        srv.server_close()


def set_app_id(app_id=APP_ID):
    """このプロセスをタスクバーで「EcoLogger Analysis」として扱わせる（2026-12-07）。
    付けないと（ソースから pythonw で動かしたとき）pythonw.exe の1つとまとめられ、Python の絵が出る。窓を作る前に呼ぶ"""
    if os.name != 'nt':
        return False
    try:
        import ctypes
        return ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(app_id) == 0
    except (AttributeError, OSError):
        return False


def main(argv=None):
    ap = argparse.ArgumentParser(prog='ecoanalysis', description=TITLE)
    ap.add_argument('paths', nargs='*', help='開く走行（.ecorun のフォルダー）')
    ap.add_argument('--browser', action='store_true', help='専用の窓でなく、いつものブラウザで開く')
    ap.add_argument('--headless', action='store_true', help='窓を出さずに裏で動く（AI が使うとき）')
    ap.add_argument('--port', type=int, default=None, help=f'待つ番号（既定：{server.PORT}。使われていれば空いている番号）')
    ap.add_argument('--pick-folder', metavar='FILE', help=argparse.SUPPRESS)
    ap.add_argument('--pick-start', metavar='DIR', help=argparse.SUPPRESS)
    ap.add_argument('--pick-save', metavar='NAME', help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    if a.pick_folder:
        return pick_folder(a.pick_folder, a.pick_start, a.pick_save)

    paths = [str(Path(p).expanduser().resolve()) for p in a.paths]
    if a.headless:
        return run_headless(paths, a.port)
    if hand_over(paths):          # 走行が無くても、開いている窓を前に出すだけにする（EcoLoggerの「線を直す」から。SP-14-4）
        return 0

    srv, url = server.start_usual() if a.port is None else server.start(a.port)
    write_running(srv.server_address[1])
    try:
        srv.store.open_many(paths)
        if a.browser:
            run_in_browser(srv, url, None)
            return 0
        if webview2_version() is None:
            run_in_browser(srv, url, 'この機器には Microsoft Edge WebView2 ランタイムが無いので、いつものブラウザで開いています。'
                                     '入れると専用の窓で開きます（Microsoft の「WebView2 ランタイム」の配布ページから）。'
                                     'このタブを閉じると、しばらくしてアプリも終わります。')
            return 0
        try:
            import webview
        except ImportError:
            run_in_browser(srv, url, 'pywebview が入っていないので、いつものブラウザで開いています（pip install -r requirements.txt）')
            return 0
        set_app_id()
        win = webview.create_window(f'{TITLE} {__version__}', url, width=1400, height=900, min_size=(900, 600))

        def pick(start=None):
            got = win.create_file_dialog(webview.FileDialog.FOLDER, directory=start or '', allow_multiple=True)
            return [str(p) for p in got] if got else []

        def save_as(name, start=None):
            got = win.create_file_dialog(webview.FileDialog.SAVE, directory=start or '', save_filename=name,
                                         file_types=('MP4 動画 (*.mp4)',))
            if not got:
                return None
            return str(got[0] if isinstance(got, (list, tuple)) else got)

        full = {'on': False}

        def fullscreen(on):
            # pywebview は画面の全画面（requestFullscreen）を窓に伝えないので、窓のほうを切り替える（SP-10-62）
            if bool(on) != full['on']:
                win.toggle_fullscreen()
                full['on'] = bool(on)

        def raise_window():
            try:
                win.restore()
                win.show()
                win.on_top = True
                win.on_top = False
            except Exception:  # noqa: BLE001  前に出せなくても、走行は開けている
                pass

        srv.store.picker = pick
        srv.store.raiser = raise_window
        srv.store.saver = save_as
        srv.store.fullscreener = fullscreen
        STORAGE.mkdir(parents=True, exist_ok=True)
        webview.start(bind_drop, (win, srv.store), gui='edgechromium', private_mode=False, storage_path=str(STORAGE),   # 窓を閉じるまで戻らない
                      icon=str(ICON) if ICON.is_file() else None)   # 渡さないと exe か pythonw.exe の絵（pywebview の winforms が使う）
        return 0
    finally:
        clear_running()
        srv.shutdown()


if __name__ == '__main__':
    sys.exit(main())
