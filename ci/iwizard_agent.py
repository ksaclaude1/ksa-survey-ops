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
# v20 = 12-17 점검(「사람이 뭘 해야 하는지 모르는 채 멈춘 요청 0」): 모르는 팝업·로그 멈춤은 실패로, 완료 보고는 못 보내면 저장해 두고 다시,
#       재시작 때 단계별 정리, 내부 코드 대신 한국어 안내, 디스크 부족·작업 폴더 정리, 관리자 알림(error_report).
# v21 = 12-17 SHP를 {날}_survey_Data.zip 하나로 올림 + 끝 로그에 조사DB 업로드 로그도(추출 화면으로 넘어가며 지워지던 것).
VERSION = 21
LOCAL_DB = Path('C:/KSA_조사DB')
DISK_FLOOR = 5 * 1024 ** 3  # 12-17 점검: 받기 전 C: 남은 공간 하한
FINAL_WAITS = (0, 30, 60, 120, 180, 240)  # 12-17 점검: 마지막 보고 다시 보내기 — 약 10분 동안 6번
STAGE_KO = {'downloading': '받기', 'uploading': 'iWizard 업로드', 'extracting': 'SHP 추출', 'publishing': 'SHP Drive 올리기'}
# 12-17 점검: 사람에게 보이는 글 — 내부 코드는 detail(실패 로그)에만. '{}' 자리에 코드 뒤 내용이 들어간다(없으면 괄호로 뒤에).
CODE_TEXT = {
    'upload_result_uncertain': 'iWizard에서 업로드됐는지 확인하고, 안 됐으면 다시 요청해 주세요',
    'upload_log_error': 'iWizard 로그에 오류가 찍혔습니다: 「{}」 — iWizard에서 업로드됐는지 확인하고, 안 됐으면 원인을 고친 뒤 다시 요청해 주세요',
    'upload_popup_error': 'iWizard에 오류 창 [{}]이 떴습니다 — 랩탑에서 확인하고, 업로드가 안 됐으면 다시 요청해 주세요',
    'upload_popup_unknown': 'iWizard 창에 [{}]이 떠서 멈췄습니다. 랩탑에서 확인하세요',
    'upload_stuck_popup': 'iWizard 창에 [{}]이 떠서 멈췄습니다. 랩탑에서 확인하세요',
    'wrong_upload_screen': 'iWizard가 「현장조사 데이터 업로드」 화면을 열지 못했습니다 — 랩탑에서 iWizard 메뉴를 확인하고 다시 요청해 주세요',
    'claim_lost': '서버와 20분 넘게 연락이 안 됐거나, 다른 실행기가 인계받았거나 요청이 취소됐습니다 — 웹 요청 목록에서 상태를 확인하고 필요하면 다시 요청해 주세요',
    'disk_low': '랩탑 디스크 남은 공간이 부족합니다({}) — C:\\KSA_조사DB의 오래된 날짜 폴더를 정리한 뒤 다시 요청해 주세요',
    'missing_day_folder': '앞선 날 조사DB 폴더를 받지 못했습니다({}) — 그날 조사DB가 올라갔는지 확인하고 다시 요청해 주세요',
    'etc_merge_missing': '조사DB·영상조사DB가 겹친 사람의 ETC 병합본이 없습니다({}) — 다시 요청해 주세요',
    'etc_one_side': '같은 사람의 etc.db가 한쪽에만 있습니다({}) — 조사자에게 빠진 쪽 etc.db를 다시 올리게 한 뒤 다시 요청해 주세요',
    'etc_merge_timeout': 'ETC 병합(GitHub 러너)이 45분 안에 끝나지 않았습니다 — GitHub Actions(iwizard-etc)를 확인하고 다시 요청해 주세요',
    'etc_merge_failed': 'ETC 병합이 실패했습니다({}) — GitHub Actions(iwizard-etc) 로그를 확인하고 다시 요청해 주세요',
    'etc_merge_incomplete': 'ETC 병합 결과에 빠진 사람이 있습니다 — 그 사람의 etc.db를 확인하고 다시 요청해 주세요',
    'download_mismatch': '받은 파일이 클라우드와 3번 다시 받아도 다릅니다({}) — 조사자 업로드가 끝났는지 확인하고 다시 요청해 주세요',
}


def human(exc):
    """12-17 점검: 예외 → (사람이 읽을 한국어, 코드). 모르는 예외는 그 글 그대로 + 무엇을 할지."""
    text = str(exc)
    m = re.match(r'([a-z_]+)(?:\([^)]*\))?:?\s*(.*)', text, re.S)
    if m and m.group(1) in CODE_TEXT:
        rest = m.group(2).strip()[:300]
        tmpl = CODE_TEXT[m.group(1)]
        return (tmpl.replace('{}', rest) if '{}' in tmpl else tmpl + (f' ({rest})' if rest else '')), m.group(1)
    return (f'{text[:300] or type(exc).__name__} — 랩탑 실행기 로그(실패 로그)를 확인하고 다시 요청해 주세요',
            type(exc).__name__)


_reported = {}


def report(broker, place, message, detail='', every=1800):
    """12-17 점검: 관리자 알림(서버가 30분 묶어 텔레그램). 실패해도 그만, 같은 알림은 이 PC에서 every초에 한 번."""
    key, now = (place, message), time.monotonic()
    if broker is None or (key in _reported and now - _reported[key] < every):
        return
    _reported[key] = now
    try:
        broker._post({'action': 'error_report', 'source': '실행기', 'place': place[:120], 'message': message[:1000],
                      'detail': redact(str(detail))[:2000], 'pc': os.environ.get('COMPUTERNAME', '')})
    except Exception as exc:
        logging.warning('관리자 알림 못 보냄(%s): %s', type(exc).__name__, message[:100])


def disk_short(paths, floor=DISK_FLOOR, usage=shutil.disk_usage):
    """12-17 점검: 남은 공간이 floor보다 적은 드라이브 [(드라이브, 남은 바이트)]."""
    out = []
    for d in sorted({Path(p).anchor or str(p) for p in paths}):
        try:
            free = usage(d).free
        except OSError:
            continue
        if free < floor:
            out.append((d, free))
    return out


def prune_work(root, days=14, now=None):
    """12-17 점검: 실행기 작업 폴더(root/{요청번호}·shp-…) 중 days일 지난 것 지움. C:\\KSA_조사DB 날짜 폴더는 안 건드린다."""
    now = time.time() if now is None else now
    for p in root.iterdir():
        if p.is_dir() and (p.name.isdigit() or p.name.startswith('shp-')) and now - p.stat().st_mtime > days * 86400:
            shutil.rmtree(p, ignore_errors=True)
            logging.info('오래된 작업 폴더 지움: %s', p.name)


def payload(job, stage, error=None, detail=None, log=None, full=None):
    return {'action': 'iwizard_update', 'id': job['id'], 'claim_token': job['claim_token'], 'stage': stage, 'error': error,
            **({'detail': detail} if detail is not None else {}),
            **({'log': log} if log is not None else {}),
            **({'full_log': full} if full is not None else {})}


def restart_payload(old, root):
    """12-17 점검: 켤 때 남아 있던 current.json → 보낼 마지막 보고. 못 보낸 마지막 보고(final)가 있으면 그것,
    받는 중 멈췄으면 failed(다시 요청), 그 뒤 단계면 needs_review(단계 + agent.log 끝)."""
    if old.get('final'):
        return old['final']
    stage = old.get('stage') or 'downloading'
    if stage == 'downloading':
        return payload(old['job'], 'failed', '다운로드 중 실행기가 멈췄습니다 — 다시 요청해 주세요')
    return payload(old['job'], 'needs_review',
                   f'{STAGE_KO.get(stage, stage)} 단계에서 실행기가 멈췄습니다(랩탑 재시작·프로그램 종료) — '
                   f'iWizard에서 업로드됐는지 확인하고, 안 됐으면 다시 요청해 주세요',
                   redact(f'[실행기 v{VERSION}] 다시 켜짐 — 멈춘 단계: {stage}\n{log_tail(root, 40)}')[:20000])


def post_final(broker, record, final, waits=FINAL_WAITS, sleep=time.sleep):
    """12-17 점검: 마지막 보고(완료·실패·재시작 정리)는 check() 없이 보낸다. 못 보내면 current.json(final)이 남아
    다음 바퀴·다시 켜질 때 또 보낸다(완료가 실패로 바뀌어 보이지 않게). 보냈거나 더 보낼 수 없으면 True."""
    where = f'요청 {final["id"]}번 결과 보고'
    err = None
    for wait in waits:
        sleep(wait)
        try:
            broker._post(final)
        except BrokerError as exc:
            err = exc
            if exc.status in (400, 409):
                why = ('다른 실행기가 인계받았거나 요청이 취소됨' if exc.status == 409 else '서버가 보고를 받지 않음(bad_request)')
                logging.warning('Job %s 결과(%s) 못 보냄 — %s', final['id'], final['stage'], why)
                report(broker, where, f'요청 {final["id"]}번 결과({final["stage"]})를 보내려 했는데 {why} — '
                       f'웹 요청 목록에서 상태를 확인해 주세요.', f'HTTP {exc.status}')
                record.unlink(missing_ok=True)
                return True
            logging.warning('Job %s 결과 보고 실패(%s) — 다시', final['id'], exc)
        except Exception as exc:
            err = exc
            logging.warning('Job %s 결과 보고 실패(%s) — 다시', final['id'], type(exc).__name__)
        else:
            record.unlink(missing_ok=True)
            return True
    report(broker, where, f'요청 {final["id"]}번 결과({final["stage"]})를 서버에 못 보냈습니다 — 실행기가 계속 다시 보냅니다. '
           f'랩탑 인터넷 연결을 확인해 주세요.', type(err).__name__ + (f' {err}' if isinstance(err, BrokerError) else ''))
    return False


def pending(broker):
    """12-17 점검: 기다리는 요청이 있나(가장 최근 요청이 pending). 모르면 False."""
    try:
        return ((broker._post({'action': 'iwizard_live'}) or {}).get('job') or {}).get('status') == 'pending'
    except Exception:
        return False


def window_list(pid):
    """12-17 점검: 그 프로세스의 창 제목들(win32 — 하트비트 스레드에서도 읽힌다)."""
    try:
        from pywinauto import Desktop
        return ' | '.join(w.window_text() or '(제목 없음)' for w in Desktop(backend='win32').windows(process=pid))[:1500] or '(창 없음)'
    except Exception as exc:
        return f'(창 목록을 읽지 못함: {type(exc).__name__})'


def close_and_report(broker, window, place):
    """12-17 점검: iWizard 끄기 — 못 끄면 관리자에게(켜져 있으면 다음 요청을 못 가져간다)."""
    try:
        ok = close_wizard(window)
    except Exception:
        logging.exception('iWizard 끄기 오류')
        ok = False
    if not ok:
        report(broker, place, 'iWizard를 끄지 못했습니다(강제 종료도 실패) — 랩탑에서 iWizard를 직접 닫아 주세요. '
               '켜져 있으면 다음 요청을 못 가져갑니다.')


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


def popup_kind(messages):
    """12-17 점검: 업로드 중 팝업 — 'error'(오류·실패·비정상), 'done'(완료), 그 밖 'unknown'(모르는 창)."""
    if any(any(s in t for s in ('오류', '실패', '비정상')) for t in messages):
        return 'error'
    if any('완료' in t for t in messages):
        return 'done'
    return 'unknown'


def error_line(log):
    """12-17 점검: 실패로 보는 첫 줄([FATAL]·[ERROR]·비정상 작업 종료) — 사람에게 그 줄을 보여 준다. 없으면 None."""
    return next((l.strip() for l in log.splitlines() if any(s in l for s in ('[FATAL]', '[ERROR]', '비정상 작업 종료'))), None)


def wait_upload(window, previous, check, limit=7200, unknown_s=120, idle_s=900):
    """업로드 끝(로그 '정상 작업 종료' 또는 완료 팝업)까지. 12-17 점검: 모르는 팝업이 떠 있고 로그가 unknown_s 동안 그대로면 실패,
    어떤 팝업이든 떠 있고 로그가 idle_s(15분) 동안 그대로면 실패 — 2시간 내내 말없이 도는 일 없게(팝업 글은 오류 글에)."""
    start = time.monotonic()
    seen = set()
    last, changed = None, start
    while time.monotonic() < start + limit and window.app.is_process_running():
        check()
        current = window.child_window(auto_id='Log', control_type='Edit').get_value()
        now = time.monotonic()
        if current != last:
            last, changed = current, now
        log = '' if current == previous else current.removeprefix(previous)
        # 12-01: POI 없는 조사자의 'poi.db가 존재하지 않습니다'는 [ERROR]로 찍혀도 업로드는 계속된다
        log = '\n'.join(l for l in log.splitlines() if 'poi.db가 존재하지 않습니다' not in l)
        bad = error_line(log)
        if bad:
            raise RuntimeError(f'upload_log_error: {bad[:300]}')
        if any(s in log for s in ('정상 작업 종료', '작업 정상 종료')):
            close_popup(window)  # 12-17 점검: 못 닫으면 close_popup이 열린 창을 로그에 남긴다
            return
        # 12-03 v6(요청 12번 uploading에서 멈춤): 메인 창 자식 팝업까지 보고, 제목의 '완료'·'확인(O)' 단추도 잡는다
        shown = []
        for dialog in popups(window):
            messages = dialog_texts(dialog)
            text = ' / '.join(t for t in messages if t)[:300]
            shown.append(text)
            if dialog.handle not in seen:
                seen.add(dialog.handle)
                logging.info('업로드 중 팝업: %s · 로그 끝: %s', text, log[-300:].replace('\n', ' | '))
            kind = popup_kind(messages)
            if kind == 'error':
                raise RuntimeError(f'upload_popup_error: {text}')
            if kind == 'done':
                buttons = ok_buttons(dialog)
                if buttons:
                    buttons[0].invoke()
                    return
            elif now - changed >= unknown_s:
                # ponytail: 진행 창처럼 로그가 계속 바뀌는 동안 뜨는 창은 봐준다 — 로그가 멈춘 채 떠 있으면 사람 손이 필요한 창
                raise RuntimeError(f'upload_popup_unknown: {text}')
        if shown and now - changed >= idle_s:
            raise RuntimeError(f'upload_stuck_popup: {" | ".join(shown)[:300]}')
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
    live = {'wiz': '', 'base': None, 'at': 0.0, 'pid': None}  # v14: iWizard 로그 창 — 메인 스레드가 읽어 두고(UIA는 그 스레드에서) 하트비트가 보낸다
    finalized = threading.Event()  # 12-17 점검: 마지막 보고를 current.json에 적은 뒤엔 하트비트가 덮어쓰지 않는다
    work = root / str(job['id'])
    final = None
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
        except Exception as exc:  # 12-17 점검: 말없이 넘기지 않고 실시간 로그에 이유를
            live['wiz'] = f'(로그를 읽지 못함: {type(exc).__name__}: {str(exc)[:100]})'
    def full_log():
        """v19(12-16 사용자 「iwizard 로그창에 뜨는 전체 로그」): 끝날 때 이번 작업의 iWizard 로그 창 전체(가림, 최대 50만 자)."""
        if window is None:
            return None
        try:
            current = window.child_window(auto_id='Log', control_type='Edit').get_value()
            return redact(current.removeprefix(live['base'] or ''))[-500000:]
        except Exception as exc:
            return f'(로그를 읽지 못함: {type(exc).__name__}: {str(exc)[:100]})\n{live["wiz"]}'
    def all_log():
        """v21(12-17 사용자 「조사db업로더 완료 로그는 왜 안 보내줘? shp 추출 완료만 보내주고」): 추출 화면으로 넘어가면 iWizard
        로그 창이 추출 로그로 바뀌어 업로드 로그가 빠졌다 — 업로드 끝날 때 떠 둔 것(live['upload'])을 앞에 붙인다."""
        end = full_log()
        up = live.get('upload')
        if not up or (end or '').startswith(up):
            return end
        return f'[조사DB 업로드 로그]\n{up}\n\n[SHP 추출 로그]\n{end or ""}'[-500000:]
    def save_final(data):
        with lock:
            finalized.set()
            write_json_atomic(str(record), {'job': job, 'stage': data['stage'], 'final': data})

    def update(value=None, error=None, detail=None, log=None, full=None):
        nonlocal stage, last_ack
        check()
        with lock:
            if value is not None:
                stage = value
            if not finalized.is_set():
                write_json_atomic(str(record), {'job': job, 'stage': stage})
            try:
                broker._post(payload(job, stage, error, detail, log, full))
                last_ack = time.monotonic()
            except BrokerError as exc:
                if exc.status == 409:
                    logging.warning('Job %s: 서버 409 — 다른 실행기가 인계받았거나 요청이 취소됨', job['id'])
                    lost.set()
                raise
    def heartbeat():
        # v14(사용자 「업로더에 iwizard 로그를 실시간으로」): 5초마다 로그가 바뀌었으면 보낸다, 안 바뀌어도 60초마다 살아 있음
        sent, sent_at = None, time.monotonic()
        wiz, wiz_at, warned = None, time.monotonic(), False
        while not stop.wait(5):
            # 12-17 점검: 업로드·추출 중 iWizard 로그가 10분 그대로면 관리자에게 한 번(그때 iWizard 창 목록과 함께)
            if live['wiz'] != wiz:
                wiz, wiz_at, warned = live['wiz'], time.monotonic(), False
            elif stage in ('uploading', 'extracting') and not warned and time.monotonic() - wiz_at >= 600:
                warned = True
                logging.warning('Job %s: iWizard 로그 10분째 그대로(%s)', job['id'], stage)
                report(broker, f'요청 {job["id"]}번 {STAGE_KO[stage]}',
                       'iWizard 로그가 10분 동안 그대로입니다 — 랩탑에서 iWizard 창(팝업)을 확인해 주세요.',
                       f'창: {window_list(live["pid"]) if live["pid"] else "(iWizard 창 정보 없음)"}')
            text = live_text(root, live['wiz'])
            if text == sent and time.monotonic() - sent_at < 60:
                continue
            try:
                update(log=text if text != sent else None)
                sent, sent_at = text, time.monotonic()
            except Exception as exc:
                logging.warning('Job %s heartbeat failed (%s)', job['id'], type(exc).__name__)
                if lost.is_set():
                    return
    thread = threading.Thread(target=heartbeat, daemon=True)
    thread.start()
    try:
        update('downloading')
        day = date.fromisoformat(job['day'])
        stamp = day.strftime('%Y%m%d')
        # 12-17 점검: 받기 전에 남은 공간 — 모자라면 받다가 망가지지 말고 바로 알린다
        short = disk_short([root, LOCAL_DB])
        if short:
            raise RuntimeError('disk_low: ' + ', '.join(f'{d} {free / 1024 ** 3:.1f}GB 남음' for d, free in short))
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
        live['pid'] = window.process_id()  # 12-17 점검: 하트비트가 멈춤 알림에 창 목록(win32)을 붙일 때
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
        live['upload'] = full_log()  # v21: 추출 화면으로 넘어가기 전 업로드 로그
        update('extracting')
        output = work / 'shp'
        output.mkdir(exist_ok=False)
        extract(window, day, output, check=guard)
        update('publishing')
        publish(Drive(LaptopGoogle(stamp)), output, ['KSA_조사관리', '조사DB', 'shp', stamp], check=check)
        live['at'] = 0
        snap()
        # v14 마지막 로그 + v19 전체 로그(텔레그램 파일·업로더 창). 12-17 점검: 먼저 하트비트를 멈추고 current.json에 적은 뒤 보낸다
        final = payload(job, 'done', log=live_text(root, live['wiz']), full=all_log())
        stop.set()
        thread.join(timeout=35)
        save_final(final)
        close_and_report(broker, window, f'요청 {job["id"]}번 iWizard 끄기')  # 보고 성공과 따로
    except Exception as exc:
        stop.set()
        thread.join(timeout=35)
        logging.error('Job %s stopped at %s (%s: %s)', job['id'], stage, type(exc).__name__, str(exc)[:300])
        off.__exit__()  # 실패 창은 확인하라고 화면 안으로 되돌리니 먼저 감시를 멈춘다
        if window is not None:
            show(window)
        else:
            reveal(executable)  # v18: 켜다가 멈춤 — 창을 못 잡았어도 iWizard 창을 모두 화면 안으로(어디서 멈췄는지 보이게)
        # Never retry GUI operations whose server result is unknown.
        # 12-17 점검: claim_lost여도 보내 본다(check 없이) — 정말 빼앗겼으면 서버 409를 post_final이 알린다
        if final is None:  # 완료 보고를 만든 뒤(current.json 쓰기 등)의 오류는 완료를 실패로 바꾸지 않는다
            message, _code = human(exc)
            final = payload(job, 'failed' if stage == 'downloading' else 'needs_review',
                            f'{STAGE_KO.get(stage, stage)} 단계에서 멈췄습니다: {message}'[:1000],
                            failure_detail(window, previous, stage, exc, root), full=all_log())
            save_final(final)
    finally:
        off.__exit__()
        stop.set()
        thread.join(timeout=35)
    if final is not None and post_final(broker, record, final) and final['stage'] == 'done':
        shutil.rmtree(work, ignore_errors=True)  # 12-17 점검: 끝난 작업 폴더는 지운다(받은 DB는 C:\KSA_조사DB에 그대로)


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
    busy_since, busy_reported = None, False
    broker = None
    prune_work(root)  # 12-17 점검: 14일 지난 작업 폴더
    while True:
        try:
            cfg = config.load(str(root.parent))
            if not cfg.get('token'):
                raise RuntimeError('관리자 업로더 로그인이 필요합니다.')
            broker = AgentBroker(API, cfg['token'])  # 178차: 업로더 판 검사(426) 없이
            record = root / 'current.json'
            if record.exists():
                # 12-17 점검: 못 보낸 마지막 보고가 있으면 그것을, 없으면 멈춘 단계에 맞게(받는 중 = failed, 그 뒤 = needs_review)
                try:
                    old = json.loads(record.read_text(encoding='utf-8'))
                    final = restart_payload(old, root)
                    if not old.get('final'):
                        write_json_atomic(str(record), {**old, 'final': final})
                except (ValueError, KeyError) as exc:
                    logging.error('current.json을 읽지 못함(%s) — 지움', type(exc).__name__)
                    report(broker, '실행기 재시작', '이전 작업 기록(current.json)이 깨져 지웠습니다 — 웹 요청 목록에서 '
                           '진행 중으로 남은 요청이 있으면 확인해 주세요.', type(exc).__name__)
                    record.unlink()
                else:
                    if not post_final(broker, record, final, waits=(0,)):
                        raise RuntimeError('이전 요청 결과를 아직 서버에 못 보냄 — 20초 뒤 다시')
            if not wizard.exists():  # 작업을 가져가 실패시키지 말고 요청은 대기로 남긴다
                raise FileNotFoundError(f'iWizard.exe 없음: {wizard} — Install.cmd를 다시 실행하세요')
            short = disk_short([root, LOCAL_DB])
            if short:  # 12-17 점검: 날짜 폴더는 지우지 않고 알리기만(6시간에 한 번)
                report(broker, '디스크 공간', '랩탑 디스크 남은 공간이 5GB 미만입니다(' +
                       ', '.join(f'{d} {free / 1024 ** 3:.1f}GB' for d, free in short) +
                       ') — C:\\KSA_조사DB의 오래된 날짜 폴더를 정리해 주세요.', every=6 * 3600)
            # v9: 누가 iWizard를 켜 두고 쓰는 중이면 그 창을 잡아 쓰지 않게 요청을 대기로 남긴다(실행기 것은 끝에 끈다)
            if wizard_running(wizard):
                if busy_since is None:
                    busy_since = time.monotonic()
                    logging.info('iWizard가 이미 켜져 있음(누가 쓰는 중) — 꺼질 때까지 요청 안 가져감')
                ping(broker, worker, 'iWizard가 이미 켜져 있어 기다리는 중(누가 쓰는 중이거나 실패한 작업 창이 남아 있음 — 꺼지면 요청을 가져갑니다)')
                # 12-17 점검: 15분 넘게 켜져 있고 기다리는 요청이 있으면 관리자에게 한 번
                if not busy_reported and time.monotonic() - busy_since >= 900 and pending(broker):
                    busy_reported = True
                    report(broker, 'iWizard 요청 기다림', 'iWizard가 이미 켜져 있어 요청을 못 가져갑니다 — 랩탑에서 iWizard를 닫아 주세요.')
                time.sleep(20)
                continue
            busy_since, busy_reported = None, False
            ping(broker, worker, '요청 기다리는 중')
            try:
                job = broker._post({'action': 'iwizard_claim', 'worker_id': worker}).get('job')
            except BrokerError as exc:
                if exc.status != 409:
                    raise
                logging.warning('요청 가져오기 409 — 다른 실행기가 인계받았거나 요청이 취소됨')
                report(broker, '요청 가져오기', '요청을 가져오려 했는데 다른 실행기가 인계받았거나 취소됐습니다 — '
                       '실행기가 두 대 켜져 있지 않은지 확인해 주세요.', 'HTTP 409')
                job = None
            if job:
                logging.info('Job %s 가져옴 — %s 조사DB %s · 영상 %s', job['id'], job['day'], ','.join(job['names']),
                             ','.join(job.get('videos') or []))
                ping(broker, worker, f'요청 {job["id"]}번 작업 중')
                execute(broker, worker, job, root, wizard)
                logging.info('Job %s 끝', job['id'])
                prune_work(root)
        except Exception as exc:
            logging.warning('Worker waiting (%s: %s)', type(exc).__name__, str(exc)[:200])
            if broker is not None:
                ping(broker, worker, f'오류로 기다리는 중: {type(exc).__name__}: {str(exc)[:200]}')
        time.sleep(20)


if __name__ == '__main__':
    main()
