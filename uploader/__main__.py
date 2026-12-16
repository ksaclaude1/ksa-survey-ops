"""CLI 진입점. 165차: 화면은 이 프로세스의 tkinter 창(uploader.ui.window). 127.0.0.1:PORT 서버는 ping·창 띄우기만(uploader.webui.server).
- 인자 없음(바탕화면): 이미 떠 있으면 그 창을 띄우고(/api/show) 끝. 아니면 서버 + 이어올리기를 시작하고 창을 보인다.
- --resume(시작 프로그램, 등록 문자열은 예전 그대로): 같은 서버 + 이어올리기, 창은 숨긴 채. 이미 떠 있으면 끝.
- 창의 X = 숨기기(프로세스는 계속). --show = 업데이트로 다시 띄운 새 exe가 옛 창이 보이던 대로 창을 보인다.
서버는 PC에 하나만 뜬다(포트를 배타적으로 잡는다). 업로드 자체는 job_lock이 한 번에 하나만 돌린다.
43차: 시작할 때·홈페이지 ping 때 새 버전을 확인해 스스로 바꾼다(uploader.update) — 바꾸면 서버를 멈추고 포트를 놓은 뒤 새 exe를
같은 인자로 띄우고 끝난다. 새 exe를 못 띄우면 서버를 다시 열고 지금 프로세스로 계속.
55차: 새 exe는 KSA_Uploader_v{N}.exe(옆에 받은 다른 파일). 포트를 잡은 뒤에야 시작 프로그램을 자기로 옮기고 옛 exe를 지운다."""
from __future__ import annotations

import argparse
import ctypes
import datetime
import http.client
import json
import logging
import sys
import threading
import time
import webbrowser

import uploader
from uploader import broker as broker_mod
from uploader.broker import Broker
from uploader.config import load
from uploader.job import DAY_RE
from uploader.logsetup import LOGGER_NAME, setup_logging
from uploader.messages import (CONFIG_BAD, CONFIG_EMPTY, CONFIG_RESET, OTHER_SESSION, PORT_TAKEN, START_FAILED, WINDOW_FAILED,
                               WINDOW_TITLE)
from uploader.paths import state_dir
from uploader.resume import resolve_broker_url, resume_loop
from uploader.store import load_job
from uploader.update import Updater, cleanup_until_done, name_version, relaunch, startup
from uploader.webui.controller import Controller
from uploader.webui.server import make_server

PORT = 47615
_PING_TIMEOUT = 3.0
_MB_ICONERROR = 0x10
AFTER_UPDATE = '--after-update'  # 43차 리뷰 I1: 스스로 바꾼 뒤 다시 띄운 exe — 옛 프로세스 포트가 풀릴 때까지 기다린다
AFTER_UPDATE_WAIT = 240  # 초. Windows TIME_WAIT(~2분)보다 넉넉히
BIND_RETRY = 2  # 초
CONFIRM_WAIT = 60  # 초. 55차 리뷰 I2: 새 exe가 /api/ping에 답할 때까지 기다림 — 답이 없으면 끝나지 않고 계속 돈다
CONFIRM_POLL = 1
SHOW = '--show'  # 165차: 업데이트 전에 창이 보이고 있었음 — 새 exe도 창을 보인다
_WINDOW = None  # main()이 만든 창(_serve가 그 mainloop를 돌린다)


def _day(value: str) -> str:
    if not DAY_RE.fullmatch(value):
        raise argparse.ArgumentTypeError('--day는 yyyymmdd 형식이어야 합니다.')
    try:
        datetime.datetime.strptime(value, '%Y%m%d')
    except ValueError:
        raise argparse.ArgumentTypeError('--day가 실제 날짜가 아닙니다.') from None
    return value


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog='KSA_Uploader')
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--day', type=_day)
    parser.add_argument('--broker-url', help='개발용(배포 exe에선 무시). 로컬 http(s) 루프백만.')
    parser.add_argument(AFTER_UPDATE, action='store_true', help=argparse.SUPPRESS)
    parser.add_argument(SHOW, action='store_true', help=argparse.SUPPRESS)
    return parser


def ping(port: int) -> str:
    """'ours' = 우리 exe가 떠 있음, 'free' = 아무도 안 씀, 'other' = 다른 프로그램(답이 다르거나 없음)."""
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=_PING_TIMEOUT)
    try:
        conn.request('GET', '/api/ping', headers={'Host': f'127.0.0.1:{port}'})
        resp = conn.getresponse()
        body = json.loads(resp.read(4096)) if resp.status == 200 else None
    except ConnectionRefusedError:
        return 'free'
    except (OSError, http.client.HTTPException, ValueError):
        return 'other'
    finally:
        conn.close()
    return 'ours' if isinstance(body, dict) and body.get('app') == 'ksa-uploader' else 'other'


def _message_box(text: str) -> None:
    ctypes.windll.user32.MessageBoxW(None, text, WINDOW_TITLE, _MB_ICONERROR)


def _ask_show(port: int) -> None:
    """165차: 이미 떠 있는 우리 exe에 창을 띄우라고 한다. 옛 판(164차 이하 — 브라우저 화면, /api/show 없음)이면 예전처럼 브라우저로."""
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=_PING_TIMEOUT)
    ok = False
    try:
        conn.request('GET', '/api/show', headers={'Host': f'127.0.0.1:{port}'})
        resp = conn.getresponse()
        resp.read(4096)
        ok = resp.status == 200
    except (OSError, http.client.HTTPException):
        ok = True  # 답이 끊겼을 뿐 — 브라우저 탭을 하나 더 띄우지는 않는다
    finally:
        conn.close()
    if not ok:
        webbrowser.open(f'http://127.0.0.1:{port}/')


def _make_window(controller, poke):
    """창을 만든다. 못 만들면(화면 없는 세션 등) None — 서버·이어올리기는 그대로 돈다."""
    try:
        from uploader.ui.window import Window
        return Window(controller, poke=poke)
    except Exception as e:  # noqa: BLE001 — 타입만(S7)
        logging.getLogger(LOGGER_NAME).error('창을 만들지 못함: %s', type(e).__name__)
        return None


def _serve(server) -> None:
    """서버는 뒤 스레드, 창 mainloop는 이 스레드(tkinter는 처음 만든 스레드에서만). 서버가 멈추면(업데이트) 창 루프도 돌아온다."""
    if _WINDOW is None:
        return server.serve_forever()
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    _WINDOW.run_until(lambda: not t.is_alive())
    t.join()


def _resume(url: str, dev: bool, sd: str, sleep=time.sleep, on_crash=lambda: None) -> None:
    """재부팅 뒤 남은 job 이어올리기. 토큰이 없으면(첫 로그인 전) 할 일 없음: 그 뒤 업로드는 화면이 돌린다.
    110차: job 주인의 토큰으로만(옛 job = 지금 고른 사람). 주인 토큰이 없으면 이어 올리지 않는다 — 화면이 그 사람 로그인을 받는다.
    12-17 점검: 예기치 않게 끝나면 on_crash() — 화면이 '업로드가 예기치 않게 멈췄습니다 — [다시 시도]'(예전엔 말없이 영영 멈춤)."""
    try:
        cfg, job = load(sd), load_job(sd)
        owner = (job.owner if job is not None else None) or cfg.get('name')
        token = cfg.get('token') if owner == cfg.get('name') else (cfg.get('accounts') or {}).get(owner)
        if token and resume_loop(Broker(url, token, dev), sd, sleep=sleep) == 'crashed':
            on_crash()
    except Exception as e:  # 스레드에서 새면 아무도 못 본다. 타입만 남긴다(경로·URL, S7/S8)
        logging.getLogger(LOGGER_NAME).error('이어올리기 실패: %s errno=%s', type(e).__name__, getattr(e, 'errno', ''))
        try:
            on_crash()
        except Exception:  # noqa: BLE001
            pass


def _already_running(args: argparse.Namespace) -> int:
    """포트를 못 잡았다: 우리 exe면 그 창만 띄우고(--resume은 그냥 끝), 아니면 메시지 상자. 이 프로세스는 서버가 아니라
    로그 파일을 열지 않는다(남은 쪽이 쓰는 중)."""
    if ping(PORT) == 'ours':
        if not args.resume:
            _ask_show(PORT)
            if not _window_appears():  # 12-17 점검: 다른 Windows 사용자(세션)의 업로더 — 이 화면엔 아무것도 안 뜬다
                _message_box(OTHER_SESSION)
        return 0
    _message_box(PORT_TAKEN)
    return 1


SHOW_WAIT = 5  # 초


def _window_appears() -> bool:
    """이 Windows 세션에 업로더 창(제목 WINDOW_TITLE)이 SHOW_WAIT초 안에 있나. FindWindow는 자기 세션 창만 본다."""
    deadline = _clock() + SHOW_WAIT
    while True:
        try:
            if ctypes.windll.user32.FindWindowW(None, WINDOW_TITLE):
                return True
        except (AttributeError, OSError):
            return True  # 못 보면 알리지 않는다(예전과 같음)
        if _clock() >= deadline:
            return False
        _sleep(0.5)


_sleep, _clock = time.sleep, time.monotonic  # 테스트가 바꾼다


def _bind(on_ping, on_show, wait: bool):
    """make_server. wait(새 버전으로 바꾼 직후)면 포트를 못 잡아도 AFTER_UPDATE_WAIT초까지 BIND_RETRY초마다 다시 — SO_EXCLUSIVEADDRUSE는
    옛 서버의 TIME_WAIT 연결이 남아 있는 동안 bind를 거절한다(리뷰 I1). 그동안 메시지 상자는 안 띄운다. 우리 exe가 이미 떠 있으면
    (ping 'ours') 기다리지 않는다. 끝내 못 잡으면 OSError를 그대로(부르는 쪽이 예전처럼 _already_running)."""
    deadline = _clock() + AFTER_UPDATE_WAIT
    while True:
        try:
            return make_server(PORT, on_ping=on_ping, on_show=on_show)
        except OSError:
            if not wait or _clock() >= deadline or ping(PORT) == 'ours':
                raise
            _wait(BIND_RETRY)


def _new_answers() -> bool:
    """띄운 새 exe가 CONFIRM_WAIT초 안에 포트를 잡고 /api/ping에 답하나."""
    deadline = _clock() + CONFIRM_WAIT
    while True:
        if ping(PORT) == 'ours':
            return True
        if _clock() >= deadline:
            return False
        _wait(CONFIRM_POLL)


def _wait(seconds: float) -> None:
    """업데이트를 기다리는 동안: 창이 있으면 이벤트를 돌리며(응답 없음 방지), 없으면 그냥 잔다."""
    pump = getattr(_WINDOW, 'pump', None)
    if pump is None:
        return _sleep(seconds)
    pump(seconds)


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    sd = state_dir()
    try:
        url, dev = resolve_broker_url(args.broker_url, getattr(sys, 'frozen', False))
    except ValueError as e:  # 창 없는 exe에서 traceback 대화상자가 뜨지 않게. 종류만 남긴다(URL, S7)
        setup_logging(sd)  # 빌드 설정 오류: 어느 인스턴스든 서버를 못 띄우니 남겨 둔다
        logging.getLogger(LOGGER_NAME).error('시작 안 함: %s', type(e).__name__)
        if args.resume:
            return 0
        _message_box(CONFIG_BAD if e.args[0] else CONFIG_EMPTY)
        return 1

    # 날짜는 부를 때마다 센다: 이 프로세스는 며칠씩 떠 있다
    try:
        controller = Controller(sd, lambda token: Broker(url, token, dev),
                                lambda: args.day or datetime.date.today().strftime('%Y%m%d'))
    except Exception as e:  # noqa: BLE001 — 12-17 점검: 예전엔 아무 창 없이 끝(사람은 업로더가 안 켜진 줄도 모름)
        setup_logging(sd)
        logging.getLogger(LOGGER_NAME).error('시작 실패: %s errno=%s', type(e).__name__, getattr(e, 'errno', ''))
        _message_box(START_FAILED)
        return 1
    if controller.cfg.pop('_reset', False):  # 설정 파일이 깨져 비웠다 — 다시 로그인·폴더 설정이 필요하다고 알린다(막지 않게 뒤 스레드)
        threading.Thread(target=_message_box, args=(CONFIG_RESET,), daemon=True).start()
    running = sys.executable if getattr(sys, 'frozen', False) else None  # 개발 중(venv python)엔 바꾸지 않는다
    restart = threading.Event()
    live: dict = {}

    def on_show(day=None) -> None:  # 서버 스레드에서 — 창이 아직 없으면(뜨는 중) 아무것도 안 한다
        if live.get('window') is not None:
            live['window'].show(day)

    def request_restart() -> None:  # 업데이트 스레드가 부른다 — serve_forever를 멈춘다(그 스레드가 아닌 곳에서)
        restart.set()
        threading.Thread(target=live['server'].shutdown, daemon=True).start()

    updater = Updater(running, uploader.VERSION, controller, lambda token: Broker(url, token, dev), request_restart)
    broker_mod.on_update_required = lambda: updater.poke(force=True)  # 111차: 426이면 바로 새 판 확인
    # 먼저 잡아 본다(배타적 bind). 빈 포트에 ping부터 하면 Windows가 거절을 ~2초 늦게 알려 주고, 그게 시간 제한을
    # 넘으면 재부팅 때마다 '다른 프로그램'으로 오판해 이어올리기가 멈춘다. ping은 못 잡았을 때 누구인지 가릴 때만.
    try:
        server = live['server'] = _bind(updater.poke, on_show, args.after_update)
    except OSError:
        return _already_running(args)
    setup_logging(sd)
    if running:  # 55차: 이 exe가 떴다 — 옛 이름이면 새 이름으로, 시작 프로그램을 옮기고 옛 exe 지우기(옛 프로세스가 끝나기를 기다리며)
        try:
            updater.exe = controller.exe = startup(running, uploader.VERSION)
        except Exception as e:  # 리뷰 M5: 무엇이 나도 서버는 뜬다(지금 경로로)
            logging.getLogger(LOGGER_NAME).error('시작 정리 실패: %s', type(e).__name__)
            updater.exe = controller.exe = running
        threading.Thread(target=cleanup_until_done, args=(updater.exe, running, uploader.VERSION), daemon=True).start()
    threading.Thread(target=_resume, args=(url, dev, sd, controller.resume_sleep, controller.resume_crashed), daemon=True).start()
    controller.start_auto()  # 128차 관리자 PC 자동 받기(받는 폴더가 있을 때만 묻는다)
    global _WINDOW
    window = _WINDOW = live['window'] = _make_window(controller, updater.poke)
    if window is not None and (not args.resume or args.show):
        window.show()
    elif window is None and not args.resume:
        _message_box(WINDOW_FAILED)
    # 178차(사용자 「업로더 킬 때 자동으로 업데이트 모달창」): 창이 있으면 새 판을 묻고 바꾼다(없으면 예전처럼 바로)
    updater.ask = getattr(window, 'ask_update', None)
    updater.poke()  # 시작할 때 한 번
    try:
        while True:
            _serve(server)
            if not restart.is_set():
                break
            server.server_close()  # 포트를 놓아야 새 exe가 잡는다
            try:
                rest = [a for a in (sys.argv[1:] if argv is None else argv) if a not in (AFTER_UPDATE, SHOW)]
                shown = [SHOW] if window is not None and window.visible else []  # 165차: 창이 보이던 대로
                relaunch(updater.next_exe, [*rest, AFTER_UPDATE, *shown])  # 받은 새 exe, 같은 인자 + 포트 기다리기
            except OSError as e:  # 새 exe(sha 확인됨)를 못 띄움: 이 프로세스로 계속. 시작 프로그램은 아직 이 exe — 다음 시작 때 다시
                logging.getLogger(LOGGER_NAME).error('새 버전 실행 실패: %s', type(e).__name__)
                updater.disabled = True
                restart.clear()
                controller.end_update(False)  # 리뷰 M5: 받은 새 exe는 남아 있고 다음 시작 때 다시(못 바꿨다고 하지 않는다)
                try:
                    server = live['server'] = _bind(updater.poke, on_show, True)
                except OSError:  # 포트를 끝내 못 잡음 — 이 프로세스는 끝(다음 시작 때 다시)
                    break
                continue
            if _new_answers():
                break
            # 리뷰 I2: 띄웠지만 답이 없다(뜨다 죽음) — 끝나지 않고 다시 포트를 잡아 계속. '.tried' 표시가 남아 그날은 다시 안 띄운다
            logging.getLogger(LOGGER_NAME).error('새 버전이 %d초 안에 뜨지 않아 지금 버전으로 계속', CONFIRM_WAIT)
            restart.clear()
            controller.end_update(False)
            updater.launch_failed(name_version(updater.next_exe or '') or 0)
            try:
                server = live['server'] = _bind(updater.poke, on_show, True)
            except OSError:  # 그사이 새 exe가 늦게 떴다(ping 'ours') 또는 끝내 못 잡음 — 이 프로세스는 끝
                break
    finally:
        controller.close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
