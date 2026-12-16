"""Company laptop worker. Install once, then receive requests from the web page."""
import argparse
import ctypes
from ctypes import wintypes
from datetime import date
import json
import logging
import os
import re
import shutil
from pathlib import Path
import time
import threading
import uuid

from ci.google import Drive
from ci.iwizard_combine import SURVEY, combine, fetch_checked, fetch_merged_etc, fold_days, folder, need_etc_merge, place
from ci.iwizard_inputs import checked_name
from ci.iwizard_offscreen import OffScreen, hide, reveal, show
from ci.iwizard_preview import DEFAULT_EXE, open_wizard, write_form
from ci.redact import redact
from ci.iwizard_shp import (AgentBroker, LaptopGoogle, close_popup, close_wizard, dialog_texts, extract, ok_buttons,
                            popups, publish)
from uploader import config
from uploader.download import download_day, drive_fetch
from uploader.jsonio import write_json_atomic
from uploader.errors import BrokerError

API = 'https://uzyghxjsqrynzbiqjsnw.supabase.co/functions/v1/upload-session'
# 178차(사용자 「iwizard agent에도 버전 좀 붙혀줘 헷갈리잖아」): 빌드할 때마다 올린다 — zip 이름·agent.log 첫 줄·실패 로그·창 제목에 보인다.
# v1 = 12-01 첫 판, v2 = 12-02 영상조사DB 합치기·426 안 받음·기다리는 시간 3분, v3 = 단계마다 로그·시각, '시작'은 일 맡은 실행기만,
# v4 = 겹친 사람은 병합본 없으면(etc.db 한쪽만·병합 안 됨) 올리지 않고 실패.
# v5 = 서버 주소 uzyg(이전용), v6 = 업로드 완료 팝업을 메인 창 자식에서도 찾고 '확인(O)'도 누름(요청 12번),
# iWizard 끄기(실패 때 강제), SHP만 추출 성공 창 없음, 메뉴 준비되면 iWizard 최소화.
# v7 = v6 그대로 서버 주소만 uzyg(12-03 이전 날 — v6 zip은 akzst 주소로 빌드했었음).
# v8 = 최소화 뺌(12-04 요청 13번: 최소화한 채 [시작] → iWizard [FATAL] 개체 참조 오류·0초 종료, 같은 폴더를 창 띄워 손으로 하면 됨).
# v9 = 최소화 대신 보통 창 그대로 화면 왼쪽 바깥으로(작업 중 계속 되돌림), 누가 iWizard를 켜 두고 쓰는 중이면 요청을 안 가져감,
# 실패하면 남긴 iWizard 창을 화면 안으로 되돌림.
# v10 = iWizard 켤 때 업데이트 창(UpdateConfirmDialog)이 뜨면 [업데이트] 누르고 다시 켜질 때까지 최대 15분 기다림,
# 설치가 관리자 권한 작업 스케줄러로(업데이트의 사용자 권한 창이 안 뜨게).
# v11 = 여러 날 요청(more): 앞선 날 폴더를 가장 최근 날(차수) 폴더로 합쳐 한 번에(DB\etc.db는 가장 최근 날 것).
# v12 = 로그인 창부터 iWizard 창이 화면에 아예 안 뜨게(OffScreen: 창 이벤트로 뜨는 즉시·움직일 때마다 왼쪽 바깥으로).
# v13 = 받은 뒤 클라우드와 개수·용량 대조(서버 excluded = 클라우드에 내용 없는 파일도), 안 맞으면 1분 뒤 다시 받기 최대 3번, 끝까지 안 맞으면 실패로 알림.
# v14 = 실시간 로그(작업 중 5초마다 iWizard 로그 창·실행기 로그 끝부분을 서버로 — 업로더 [iWizard 실시간 로그]) + 살아 있음·지금 하는 일(iwizard_ping).
# v15 = 12-16 iWizard에 넣을 폴더를 C:\{도시}_조사DB\{날짜}\{날짜}_{이름}(조사DB)로(영상조사DB만 있는 사람도 같은 이름, 둘 다면 합친 하나).
# v16 = v15와 같은 실행기, 설치 스크립트 줄바꿈 고침(v15 Install에서 Start-ScheduledTask 줄이 붙어 오류).
# v17 = 12-16(사용자 「그냥 KSA_조사DB 폴더에 날짜별로만」) 도시 폴더 없이 C:\KSA_조사DB\{날짜}\{날짜}_{이름}(조사DB).
# v18 = 12-16 요청 29·30번(켤 때 팝업·로그인 없이 바로 뜬 메인 창을 5분 동안 못 알아봄) — 메인 창은 메뉴(treeView)가 있는 창으로
#       찾고(제목·'보임' 안 봄), 팝업 버튼도 '보임' 대신 켜짐+크기로, 실패하면 그때 창 목록을 오류에 남기고 창을 화면 안으로.
# v19 = 12-16(사용자 「완료 후 iwizard 로그창에 뜨는 전체 로그」) 끝날 때 iWizard 로그 창 전체를 서버로(full_log) — 텔레그램 .txt·업로더 창.
VERSION = 19
LOCAL_DB = Path('C:/KSA_조사DB')


def wizard_running(executable):
    from pywinauto.application import ProcessNotFoundError, process_from_module
    try:
        process_from_module(str(executable.resolve()))
        return True
    except ProcessNotFoundError:
        return False


def failure_detail(window, previous, stage, exc, root):
    dialogs = []
    log = ''
    if window is not None:
        try:
            from pywinauto import Desktop
            for dialog in Desktop(backend='uia').windows(process=window.process_id()):
                if dialog.handle == window.handle:
                    continue
                texts = [e.window_text() for e in dialog.descendants(control_type='Text')]
                dialogs.append(dialog.window_text() + '\n' + '\n'.join(texts))
            current = window.child_window(auto_id='Log', control_type='Edit').get_value()
            log = '\n'.join(current.removeprefix(previous).splitlines()[-200:])
        except Exception:
            dialogs.append('iWizard 화면 기록을 읽지 못했습니다.')
    text = (f'[실행기 v{VERSION}]\n[오류 창]\n{chr(10).join(dialogs)}\n[iWizard 로그]\n{log}\n'
            f'[실행기]\n{stage}: {type(exc).__name__}: {str(exc)[:1000]}\n{log_tail(root, 50)}')
    return redact(text)[:20000]


def log_tail(root, n):
    """agent.log 끝 n줄(파일 끝 64KB만 읽는다 — 5초마다 부르므로)."""
    local = root / 'agent.log'
    if not local.exists():
        return ''
    with open(local, 'rb') as f:
        f.seek(max(0, f.seek(0, 2) - 65536))
        return '\n'.join(f.read().decode('utf-8', errors='replace').splitlines()[-n:])


def live_text(root, wizard_log):
    """v14 업로더 [iWizard 실시간 로그]에 보이는 글: iWizard 로그 창(이번 작업, 끝 150줄) + 실행기 로그 끝 30줄."""
    return redact(f'[iWizard 로그]\n{wizard_log or "(아직 iWizard를 켜지 않았습니다)"}\n'
                  f'[실행기 v{VERSION}]\n{log_tail(root, 30)}')[-20000:]


def ping(broker, worker, state):
    """v14: 실행기가 살아 있음·지금 하는 일을 서버에(업로더 실시간 로그 창 맨 위). 실패해도 작업은 계속."""
    try:
        broker._post({'action': 'iwizard_ping', 'worker_id': worker, 'state': state[:500], 'version': VERSION})
    except Exception as exc:
        logging.debug('ping 실패: %s', type(exc).__name__)


def wait_upload(window, previous, check):
    deadline = time.monotonic() + 7200
    seen = set()
    while time.monotonic() < deadline and window.app.is_process_running():
        check()
        current = window.child_window(auto_id='Log', control_type='Edit').get_value()
        log = '' if current == previous else current.removeprefix(previous)
        # 12-01: POI 없는 조사자의 'poi.db가 존재하지 않습니다'는 [ERROR]로 찍혀도 업로드는 계속된다
        log = '\n'.join(l for l in log.splitlines() if 'poi.db가 존재하지 않습니다' not in l)
        if any(s in log for s in ('[FATAL]', '[ERROR]', '비정상 작업 종료')):
            raise RuntimeError('upload_result_uncertain')
        if any(s in log for s in ('정상 작업 종료', '작업 정상 종료')):
            close_popup(window)
            return
        # 12-03 v6(요청 12번 uploading에서 멈춤): 메인 창 자식 팝업까지 보고, 제목의 '완료'·'확인(O)' 단추도 잡는다
        for dialog in popups(window):
            messages = dialog_texts(dialog)
            if dialog.handle not in seen:
                seen.add(dialog.handle)
                logging.info('업로드 중 팝업: %s · 로그 끝: %s', ' / '.join(messages)[:300], log[-300:].replace('\n', ' | '))
            if any(any(s in t for s in ('오류', '실패', '비정상')) for t in messages):
                raise RuntimeError('upload_result_uncertain')
            if any('완료' in t for t in messages):
                buttons = ok_buttons(dialog)
                if buttons:
                    buttons[0].invoke()
                    return
        time.sleep(2)
    raise RuntimeError('upload_result_uncertain')


def execute(broker, worker, job, root, executable):
    record = root / 'current.json'
    stage = 'downloading'
    lock = threading.Lock()
    stop = threading.Event()
    lost = threading.Event()
    last_ack = time.monotonic()
    window = None
    off = OffScreen(executable.name)
    previous = ''
    live = {'wiz': '', 'base': None, 'at': 0.0}  # v14: iWizard 로그 창 — 메인 스레드가 읽어 두고(UIA는 그 스레드에서) 하트비트가 보낸다
    def check():
        if lost.is_set() or time.monotonic() - last_ack > 1200:
            lost.set()
            raise RuntimeError('claim_lost')
    def snap():
        if window is None or time.monotonic() - live['at'] < 3:
            return
        live['at'] = time.monotonic()
        try:
            current = window.child_window(auto_id='Log', control_type='Edit').get_value()
            if live['base'] is None:
                live['base'] = current
            live['wiz'] = '\n'.join(current.removeprefix(live['base']).splitlines()[-150:])
        except Exception:
            pass
    def full_log():
        """v19(12-16 사용자 「iwizard 로그창에 뜨는 전체 로그」): 끝날 때 이번 작업의 iWizard 로그 창 전체(가림, 최대 50만 자)."""
        if window is None:
            return None
        try:
            current = window.child_window(auto_id='Log', control_type='Edit').get_value()
            return redact(current.removeprefix(live['base'] or ''))[-500000:]
        except Exception:
            return None

    def update(value=None, error=None, detail=None, log=None, full=None):
        nonlocal stage, last_ack
        check()
        with lock:
            if value is not None:
                stage = value
            write_json_atomic(str(record), {'job': job, 'stage': stage})
            try:
                broker._post({'action': 'iwizard_update', 'id': job['id'],
                              'claim_token': job['claim_token'], 'stage': stage, 'error': error,
                              **({'detail': detail} if detail is not None else {}),
                              **({'log': log} if log is not None else {}),
                              **({'full_log': full} if full is not None else {})})
                last_ack = time.monotonic()
            except BrokerError as exc:
                if exc.status == 409:
                    lost.set()
                raise
    def heartbeat():
        # v14(사용자 「업로더에 iwizard 로그를 실시간으로」): 5초마다 로그가 바뀌었으면 보낸다, 안 바뀌어도 60초마다 살아 있음
        sent, sent_at = None, time.monotonic()
        while not stop.wait(5):
            text = live_text(root, live['wiz'])
            if text == sent and time.monotonic() - sent_at < 60:
                continue
            try:
                update(log=text if text != sent else None)
                sent, sent_at = text, time.monotonic()
            except Exception:
                logging.warning('Job %s heartbeat failed', job['id'])
                if lost.is_set():
                    return
    thread = threading.Thread(target=heartbeat, daemon=True)
    thread.start()
    try:
        update('downloading')
        day = date.fromisoformat(job['day'])
        stamp = day.strftime('%Y%m%d')
        work = root / str(job['id'])
        work.mkdir(exist_ok=True)
        # 178차 v3: 단계마다 한 줄(요청 7번이 '받는 중'에서 멈췄는데 어디인지 로그가 없었다)
        log = lambda msg, *a: logging.info('Job %s ' + msg, job['id'], *a)  # noqa: E731
        # 12-09 v11: 여러 날(more = 앞선 날들) — 날마다 받고, 앞선 날 폴더를 가장 최근 날(day = 차수) 폴더로 합친다
        earlier = job.get('more') or []
        for d in [*earlier, {'day': job['day'], 'names': job['names'], 'videos': job.get('videos') or []}]:
            d_stamp = d['day'].replace('-', '')
            # 177차: 영상조사DB(videos)는 '##영상조사데이터/{폴더}'로 — 같은 사람 조사DB와 폴더 이름이 같아도 안 섞인다
            folders = ([f'##조사데이터/{d_stamp}_{checked_name(n)}(조사DB)' for n in d['names']] +
                       [f'##영상조사데이터/{d_stamp}_{checked_name(n)}(조사DB)' for n in d.get('videos') or []])
            fetch_list = lambda s=d_stamp: broker._post({'action': 'download_list', 'day': s, 'video': True})  # noqa: E731
            log('%s 폴더 %d개 받기 시작', d_stamp, len(folders))
            # v13(12-15): 받은 뒤 클라우드와 개수·용량 대조, 안 맞으면 1분 뒤 다시(최대 3번), 끝까지 안 맞으면 무엇이 안 맞는지 적고 실패
            result = fetch_checked(fetch_list, folders, work,
                                   lambda listing, root, relist, progress: download_day(listing, root, drive_fetch, relist, progress),
                                   check)
            log('%s 받기 끝: 받음 %d · 건너뜀 %d', d_stamp, result['got'], result['skipped'])
        # 178차: 같은 날 조사DB·영상조사DB에 같은 이름 → 한 폴더로(Link 합침·_1, etc.db는 러너가 합침, GPSLog·Log는 조사DB 것만)
        # (러너 etc 병합은 가장 최근 날에 둘 다 낸 이름만 — 서버 app_iwizard_overlap과 같음)
        videos = job.get('videos') or []
        both = need_etc_merge(work, stamp, job['names'], videos)
        names_all, videos_all = (fold_days(work, stamp, earlier) if earlier else (job['names'], videos))
        if earlier:
            log('여러 날 합침: 조사DB %s · 영상조사DB %s', ', '.join(names_all) or '없음', ', '.join(videos_all) or '없음')
        log('etc 병합 대상: %s', ', '.join(both) or '없음')
        merged = fetch_merged_etc(broker, Drive(LaptopGoogle(stamp)), job, both, work / 'etc_merged', check) if both else {}
        if both:
            log('etc 병합 받음: %s', ', '.join(merged))
        # 12-09: 여러 날을 합쳐서야 조사DB·영상조사DB가 겹친 사람은 가장 최근 조사DB의 etc.db를 쓴다(사용자 「etc도 제일 최근 날 거만」)
        for n in sorted((set(names_all) & set(videos_all)) - set(merged)):
            s_etc = folder(work, SURVEY, stamp, n) / 'DB' / 'etc.db'
            if s_etc.is_file():
                (work / 'etc_merged').mkdir(exist_ok=True)
                merged[n] = work / 'etc_merged' / f'latest_{len(merged)}_etc.db'
                shutil.copyfile(s_etc, merged[n])
                log('%s etc는 최근 조사DB 것 그대로', n)
        paths = combine(work, stamp, names_all, videos_all, merged)
        paths = place(paths, [LOCAL_DB / stamp] * len(paths), job['id'])
        log('iWizard에 넣을 폴더 %d개 — %s — iWizard 켜는 중', len(paths), ', '.join(sorted({str(p.parent) for p in paths})))
        off.__enter__()  # v12: 로그인 창부터 화면 밖
        window = open_wizard(executable)
        hide(window)
        snap()  # v14: 켜진 때 로그 창 내용 = 기준(실시간 로그에는 이 뒤 것만)
        guard = lambda: (hide(window), snap(), check())  # noqa: E731 — iWizard가 스스로 앞으로 나오면 다시 밖으로
        log('iWizard 켜짐 — 경로·날짜 넣는 중')
        check()
        write_form(window, day, paths)
        log('경로·날짜 넣음 — 업로드 시작')
        if window.child_window(auto_id='functionTitleLabel').window_text() != '현장조사 데이터 업로드':
            raise RuntimeError('wrong_upload_screen')
        # Persist before invoking. Restarting must never repeat an uncertain upload.
        update('uploading')
        previous = window.child_window(auto_id='Log', control_type='Edit').get_value()
        window.child_window(auto_id='btn_start').invoke()
        wait_upload(window, previous, guard)
        update('extracting')
        output = work / 'shp'
        output.mkdir(exist_ok=False)
        extract(window, day, output, check=guard)
        update('publishing')
        publish(Drive(LaptopGoogle(stamp)), output, ['KSA_조사관리', '조사DB', 'shp', stamp], check=check)
        live['at'] = 0
        snap()
        update('done', log=live_text(root, live['wiz']), full=full_log())  # v14 마지막 로그 + v19 전체 로그(텔레그램 파일·업로더 창)
        close_wizard(window)
    except Exception as exc:
        stop.set()
        thread.join(timeout=35)
        logging.error('Job %s stopped at %s', job['id'], stage)
        off.__exit__()  # 실패 창은 확인하라고 화면 안으로 되돌리니 먼저 감시를 멈춘다
        if window is not None:
            show(window)
        else:
            reveal(executable)  # v18: 켜다가 멈춤 — 창을 못 잡았어도 iWizard 창을 모두 화면 안으로(어디서 멈췄는지 보이게)
        # Never retry GUI operations whose server result is unknown.
        if not lost.is_set():
            failed_stage = stage
            detail = failure_detail(window, previous, failed_stage, exc, root)
            update('failed' if failed_stage == 'downloading' else 'needs_review',
                   f'{failed_stage} 단계에서 멈췄습니다: {str(exc)[:120] or type(exc).__name__}. 실패 로그를 확인하세요.', detail,
                   full=full_log())
    finally:
        off.__exit__()
        stop.set()
        thread.join(timeout=35)
    record.unlink(missing_ok=True)


def shp_only(root, wizard, day):
    """12-01: 업로드는 됐는데 SHP가 안 만들어진 날짜를 손으로 다시 돌린다(SHP만 추출.cmd). 실패만 메시지 창으로."""
    show = lambda text: ctypes.windll.user32.MessageBoxW(None, text, f'KSA SHP 추출 (실행기 v{VERSION})', 0x40)
    if (root / 'current.json').exists():
        return show('실행기가 다른 작업을 진행 중입니다. 작업이 끝난 뒤 다시 실행하세요.')
    stamp = day.strftime('%Y%m%d')
    output = root / f'shp-{stamp}-{int(time.time())}'
    window = None
    try:
        output.mkdir()
        with OffScreen(wizard.name):  # v12: 로그인 창부터 화면 밖
            window = open_wizard(wizard)
            hide(window)
            extract(window, day, output, check=lambda: hide(window))
        publish(Drive(LaptopGoogle(stamp)), output, ['KSA_조사관리', '조사DB', 'shp', stamp])
        # 12-03(사용자 「drive에 올렸습니다라는 팝업도 꺼줘」): 성공은 창 없이 로그만, 실패만 창으로
        logging.info('SHP only %s: Drive KSA_조사관리/조사DB/shp/%s에 올림', day, stamp)
        text = None
    except Exception as exc:
        logging.exception('SHP only %s failed', day)
        text = f'{day} SHP 추출 실패: {type(exc).__name__}: {str(exc)[:300]}\n로그: {root / "agent.log"}'
    if window is not None:  # 12-03: 손으로 돌리는 SHP만 추출은 실패해도 iWizard를 끈다(이유는 메시지 창·agent.log)
        close_wizard(window)
    if text:
        show(text)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--iwizard-exe', type=Path)
    parser.add_argument('--shp', type=date.fromisoformat, help='업로드는 끝났고 SHP만 추출·Drive 올리기 (YYYY-MM-DD)')
    args = parser.parse_args()
    root = Path(os.environ['LOCALAPPDATA']) / 'KSA_Uploader' / 'iwizard-agent'
    root.mkdir(parents=True, exist_ok=True)
    # v4: UTF-8로(랩탑 기본 코드페이지로 써서 한글 로그가 깨졌다)
    logging.basicConfig(filename=root / 'agent.log', level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s',
                        encoding='utf-8')
    # 12-01: exe를 인자 없이 직접 켜도 설치 때 고른 iWizard 위치를 쓴다(기본 경로로 떨어져 작업이 실패했던 것)
    saved = root / 'iwizard_exe.txt'
    if args.iwizard_exe:
        saved.write_text(str(args.iwizard_exe), encoding='utf-8')
    wizard = args.iwizard_exe or (Path(saved.read_text(encoding='utf-8')) if saved.exists() else DEFAULT_EXE)
    if args.shp:
        return shp_only(root, wizard, args.shp)
    mutex = ctypes.windll.kernel32.CreateMutexW(None, False, 'Local\\KSA_iWizard_Agent')
    if ctypes.windll.kernel32.GetLastError() == 183:
        logging.info('KSA iWizard 실행기 v%d — 이미 다른 실행기가 돌고 있어 이건 끕니다', VERSION)
        return
    logging.info('KSA iWizard 실행기 v%d 시작(iWizard: %s)', VERSION, wizard)
    identity = root / 'worker.txt'
    if not identity.exists():
        identity.write_text(str(uuid.uuid4()), encoding='ascii')
    worker = identity.read_text(encoding='ascii')
    busy_logged = False
    broker = None
    while True:
        try:
            cfg = config.load(str(root.parent))
            if not cfg.get('token'):
                raise RuntimeError('관리자 업로더 로그인이 필요합니다.')
            broker = AgentBroker(API, cfg['token'])  # 178차: 업로더 판 검사(426) 없이
            record = root / 'current.json'
            if record.exists():
                old = json.loads(record.read_text(encoding='utf-8'))
                try:
                    broker._post({'action': 'iwizard_update', 'id': old['job']['id'],
                              'claim_token': old['job']['claim_token'], 'stage': 'needs_review',
                              'error': '랩탑 프로그램이 중단됐습니다. 이전 실행 결과를 확인하세요.'})
                except BrokerError as exc:
                    if exc.status != 409:
                        raise
                record.unlink()
            if not wizard.exists():  # 작업을 가져가 실패시키지 말고 요청은 대기로 남긴다
                raise FileNotFoundError(f'iWizard.exe 없음: {wizard} — Install.cmd를 다시 실행하세요')
            # v9: 누가 iWizard를 켜 두고 쓰는 중이면 그 창을 잡아 쓰지 않게 요청을 대기로 남긴다(실행기 것은 끝에 끈다)
            if wizard_running(wizard):
                if not busy_logged:
                    logging.info('iWizard가 이미 켜져 있음(누가 쓰는 중) — 꺼질 때까지 요청 안 가져감')
                busy_logged = True
                ping(broker, worker, 'iWizard가 이미 켜져 있어 기다리는 중(누가 쓰는 중이거나 실패한 작업 창이 남아 있음 — 꺼지면 요청을 가져갑니다)')
                time.sleep(20)
                continue
            busy_logged = False
            ping(broker, worker, '요청 기다리는 중')
            job = broker._post({'action': 'iwizard_claim', 'worker_id': worker}).get('job')
            if job:
                logging.info('Job %s 가져옴 — %s 조사DB %s · 영상 %s', job['id'], job['day'], ','.join(job['names']),
                             ','.join(job.get('videos') or []))
                ping(broker, worker, f'요청 {job["id"]}번 작업 중')
                execute(broker, worker, job, root, wizard)
                logging.info('Job %s 끝', job['id'])
        except Exception as exc:
            logging.warning('Worker waiting (%s: %s)', type(exc).__name__, str(exc)[:200])
            if broker is not None:
                ping(broker, worker, f'오류로 기다리는 중: {type(exc).__name__}: {str(exc)[:200]}')
        time.sleep(20)


if __name__ == '__main__':
    main()
