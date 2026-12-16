"""165차 업로더 창(tkinter)의 화면 규칙 — 순수 함수(위젯 없음). 예전 webui/static/app.js의 규칙을 그대로 옮겼다:
state(controller.state())와 창 안 상태(forced·dl_day 등)를 받아 무엇을 보일지 정한다. 글자는 전부 state['text'](messages.PAGE_TEXT)."""
from __future__ import annotations

import datetime
import logging
import re

from uploader.errors import BrokerError
from uploader.logsetup import LOGGER_NAME
from uploader.messages import AUTH_DETAIL, BUSY_DEFAULT
from uploader.webui.controller import Busy, UserError
from uploader.webui.pick import PickBusy

ADD = ':add'  # [등록할 조사자]의 '추가' 항목 값(이름과 겹치지 않게)
# 166차 디자인(ui-ux-pro-max 추천 팔레트: 남색 주색·파랑 진행·초록 완료·빨강 오류). 색만으로 알리지 않게 기호도 붙인다.
TONE_COLOR = {'muted': '#64748B', 'busy': '#2563EB', 'wait': '#B45309', 'ok': '#059669', 'err': '#DC2626'}
TONE_ICON = {'muted': '•', 'busy': '…', 'wait': '!', 'ok': '✓', 'err': '✕'}


def toned(tone: str | None, text: str | None) -> str:
    """상태 제목 앞에 기호(✓ … ! ✕ •)."""
    return f'{TONE_ICON.get(tone or "", "•")}  {text or ""}'
_DAY = re.compile(r'^\d{8}$')


IWZ_STAGE = {'downloading': '받는 중', 'uploading': 'iWizard 업로드 중', 'extracting': 'SHP 추출 중', 'publishing': 'SHP 올리는 중',
             'done': '완료', 'needs_review': '확인 필요', 'failed': '실패'}
IWZ_DEAD_S = 90  # 실행기는 기다릴 때 20초·작업 중 60초마다 알린다 — 이보다 오래 없으면 꺼졌거나 인터넷 끊김


def iwizard_live(data: dict) -> tuple[str, str, str, str]:
    """12-15 [iWizard 실시간 로그] 창: 서버 iwizard_live → (실행기 줄, 실행기 줄 톤, 요청 줄, 로그 본문)."""
    def ts(s):
        try:
            return datetime.datetime.fromisoformat(s)
        except (TypeError, ValueError):
            return None
    now, a, j = ts(data.get('now')), data.get('agent'), data.get('job')
    if not a:
        agent, tone = '✕  실행기 기록 없음 — 회사 랩탑에 실행기 v14 이상이 설치·실행 중인지 확인하세요', 'err'
    else:
        seen = ts(a.get('seen_at'))
        ago = int((now - seen).total_seconds()) if now and seen else None
        when = '' if ago is None else (f'{ago}초 전' if ago < 120 else f'{ago // 60}분 전')
        if ago is not None and ago > IWZ_DEAD_S:
            agent, tone = f'✕  실행기 응답 없음(마지막 확인 {when}) — 랩탑이 꺼졌거나 인터넷·실행기가 멈춤', 'err'
        else:
            agent, tone = f'✓  실행기 v{a.get("version")} · {when} 확인 · {a.get("state") or ""}', 'ok'
    if not j:
        return agent, tone, '요청 없음', ''
    who = ', '.join([*(j.get('names') or []), *(f'{v}(영상)' for v in j.get('videos') or [])])
    stage = IWZ_STAGE.get(j.get('stage') or '', '') if j.get('status') == 'claimed' else ''
    status = {'pending': '대기 중(실행기가 아직 안 가져감)', 'claimed': stage or '작업 중', 'cancelled': '취소됨'}.get(
        j.get('status') or '', IWZ_STAGE.get(j.get('status') or '', j.get('status') or ''))
    head = f'요청 {j.get("id")}번 · {j.get("day")} · {who} · {status}'
    body = j.get('log') or ''
    if j.get('status') in ('failed', 'needs_review'):
        body = f'[오류] {j.get("error") or ""}\n\n{j.get("detail") or body}'
    return agent, tone, head, body or '(아직 로그 없음)'


N1_STATUS = {'pending': '대기 중(업로더가 아직 안 가져감)', 'running': '올리는 중', 'done': '완료', 'failed': '실패', 'cancelled': '취소됨'}
N1_DEAD_S = 90  # 「이 PC에서 N1 요청 받기」 업로더는 30초마다 확인한다


def n1_live(data: dict, log: dict | None = None) -> tuple[str, str, str, str, list[tuple[int, str]]]:
    """12-16 [N1 실시간 로그] 창: 서버 n1_live(+ 고른 지난 기록 n1_log) → (업로더 줄, 톤, 요청 줄, 로그 본문, 최근 목록 [(id, 글)])."""
    def ts(s):
        try:
            return datetime.datetime.fromisoformat(s)
        except (TypeError, ValueError):
            return None
    now, seen = ts(data.get('now')), ts(data.get('worker_seen'))
    if not seen:
        worker, tone = '✕  N1 요청을 받는 업로더가 없습니다 — 이 PC 업로더 [현황] 탭에서 「이 PC에서 N1 요청 받기」를 켜세요', 'err'
    else:
        ago = int((now - seen).total_seconds()) if now else 0
        when = f'{ago}초 전' if ago < 120 else f'{ago // 60}분 전'
        worker, tone = ((f'✕  N1 받는 업로더 응답 없음(마지막 확인 {when}) — 업로더가 꺼졌거나 인터넷 끊김', 'err') if ago > N1_DEAD_S
                        else (f'✓  N1 받는 업로더 · {when} 확인', 'ok'))
    recent = [(r['id'], f'{r["id"]}번 {r.get("day")} {"손" if r.get("source") == "manual" else "요청"} · '
                        f'{N1_STATUS.get(r.get("status") or "", r.get("status") or "")} · {hm(r.get("created_at"))}')
              for r in data.get('recent') or []]
    j = log or data.get('job')
    if not j:
        return worker, tone, '기록 없음', '', recent
    how = '손 [N1 업로드]' if j.get('source') == 'manual' else '요청'
    head = (f'{j.get("id")}번 · {j.get("day")} · {how}({j.get("requested_by") or ""}) · {N1_STATUS.get(j.get("status") or "", "")}'
            + (f' · 업로드명 {j["upload_name"]}' if j.get('upload_name') else ''))
    body = j.get('log') or ''
    if j.get('status') == 'failed':
        body = f'[오류] {j.get("error") or ""}' + (' (중간에 끊김 — 다음엔 _R)' if j.get('partial') else '') + f'\n\n{body}'
    return worker, tone, head, body or '(아직 로그 없음)', recent


RIYADH = datetime.timezone(datetime.timedelta(hours=3))
COMPUTE_STATUS = {'queued': '대기', 'running': '계산 중', 'ok': '성공', 'failed': '실패'}


def hm(s: str | None) -> str:
    """서버 시각(ISO, UTC) → 리야드 'HH:MM'(없거나 이상하면 '')."""
    try:
        return datetime.datetime.fromisoformat(s).astimezone(RIYADH).strftime('%H:%M') if s else ''
    except (TypeError, ValueError):
        return ''


def admin_day(data: dict) -> dict:
    """12-15 관리자 [현황] 탭: 서버 admin_day → {rows: [(이름, 조사DB, 올린 시각, rst, 영상조사DB)], compute, etc, iwizard: (글, 톤)}."""
    rows = []
    for p in data.get('people') or []:
        state = p.get('state') or ('계획 없음' if p.get('no_plan') else '안 올림')
        sub = {'완료': '✓ 완료', '없음': '오늘 안 함'}.get(state, state)
        rows.append((p.get('name') or '', sub, hm(p.get('at')), str(p.get('rst_files') or '') if p.get('state') == '완료' else '',
                     f'✓ {hm(p.get("video_at"))}' if p.get('video_at') else ''))
    c = data.get('compute')
    if not c:
        compute = ('계산: 아직 없음', 'muted')
    else:
        st = c.get('status')
        when = hm(c.get('finished_at') or c.get('requested_at'))
        err = f' — {str(c.get("error"))[:80]}' if st == 'failed' and c.get('error') else ''
        compute = (f'계산: {COMPUTE_STATUS.get(st, st)} {when}{err}',
                   {'ok': 'ok', 'failed': 'err'}.get(st, 'busy'))
    e = data.get('etc') or {}
    est = e.get('status')
    if not est:
        etc = ('ETC 병합: 아직 없음' + (' (전원 제출)' if e.get('all_in') else ''), 'muted')
    else:
        err = f' — {str(e.get("error"))[:80]}' if est == '실패' and e.get('error') else ''
        etc = (f'ETC 병합: {est} {hm(e.get("finished_at") or e.get("requested_at"))}{err}',
               {'완료': 'ok', '실패': 'err', '없음': 'muted'}.get(est, 'busy'))
    jobs = data.get('iwizard') or []
    if not jobs:
        iw = ('iWizard: 요청 없음', 'muted')
    else:
        j = jobs[0]
        st = j.get('status')
        label = (IWZ_STAGE.get(j.get('stage') or '', '작업 중') if st == 'claimed' else
                 {'pending': '대기(실행기가 아직 안 가져감)', 'cancelled': '취소됨'}.get(st, IWZ_STAGE.get(st or '', st)))
        err = f' — {str(j.get("error"))[:80]}' if st in ('failed', 'needs_review') and j.get('error') else ''
        more = f' (이날 요청 {len(jobs)}건)' if len(jobs) > 1 else ''
        iw = (f'iWizard: 요청 {j.get("id")}번 {label}{err}{more}',
              {'done': 'ok', 'failed': 'err', 'needs_review': 'err', 'cancelled': 'muted'}.get(st, 'busy'))
    return {'rows': rows, 'compute': compute, 'etc': etc, 'iwizard': iw}


def iso(s: str | None) -> str:
    """'yyyymmdd' → 'YYYY-MM-DD'(아니면 '')."""
    return f'{s[:4]}-{s[4:6]}-{s[6:]}' if s and _DAY.match(s) else ''


def valid_day(s: str | None) -> str | None:
    """홈페이지 [내려받기]가 준 날짜 'YYYYMMDD' — 있는 날이면 그대로, 아니면 None."""
    if not s or not _DAY.match(s):
        return None
    try:
        datetime.date(int(s[:4]), int(s[4:6]), int(s[6:]))
    except ValueError:
        return None
    return s


def day_options(lo: str, hi: str) -> list[str]:
    """[조사 날짜] 고르기 목록: hi(오늘)부터 lo까지 'YYYY-MM-DD', 최근 것이 먼저. 날짜가 이상하면 []."""
    try:
        a = datetime.date.fromisoformat(iso(lo))
        b = datetime.date.fromisoformat(iso(hi))
    except ValueError:
        return []
    out = []
    while b >= a and len(out) < 400:
        out.append(b.isoformat())
        b -= datetime.timedelta(days=1)
    return out


def wanted(S: dict, forced: str | None, dl_day: str | None) -> str:
    """보일 칸: 'login' | 'download' | 'paths' | 'main'."""
    if S.get('needs_setup') or forced == 'login':
        return 'login'
    if dl_day:
        return 'download'  # 관리자 PC엔 ROMIO가 없을 수 있다: 폴더 확인보다 먼저
    if S.get('needs_paths') or forced == 'paths':
        return 'paths'
    return 'main'


def error_text(e: BaseException, T: dict) -> str | None:
    """버튼 요청 실패 → 보일 문구. None = 알리지 않음(폴더 창이 이미 떠 있음·문구 없는 Busy). 예전 서버 _guarded + app.js errorText."""
    if isinstance(e, PickBusy):
        return None
    if isinstance(e, Busy):  # 12-17 점검: 문구 없는 Busy도 알린다(예전엔 눌러도 아무 반응 없음)
        return e.args[0] if e.args and e.args[0] else BUSY_DEFAULT
    if isinstance(e, UserError):
        return e.args[0]
    if isinstance(e, BrokerError):
        logging.getLogger(LOGGER_NAME).info('화면 요청 서버 실패: %s', e)
        if e.status == 429 and getattr(e, 'login', False):
            return T.get('login_locked')
        if e.kind == 'auth':  # 12-17 점검: 'PIN 틀림'은 로그인일 때만 — 그 밖의 401은 토큰 만료
            return T.get('login_bad_pin') if getattr(e, 'login', False) else AUTH_DETAIL
        return {'offline': T.get('offline'), 'update': T.get('update_required')}.get(e.kind, T.get('retry_later'))
    # 타입만 남긴다(경로·URL이 메시지에 있을 수 있음, S7/S8). 12-17 점검: ValueError도(예전엔 남기지 않아 원인을 몰랐다)
    logging.getLogger(LOGGER_NAME).error('화면 요청 실패: %s', type(e).__name__)
    return T.get('retry_later')


def primary_action(S: dict, T: dict) -> str:
    """주 버튼을 눌렀을 때: 'paths'(ROMIO 못 찾음) | 'login'(다시 로그인) | 'edit'([조사DB 수정] 칸) | 'upload'."""
    if S.get('romio_missing'):
        return 'paths'
    if S.get('relogin'):
        return 'login'
    if S.get('primary') == T.get('edit'):
        return 'edit'
    return 'upload'


def account_options(S: dict, T: dict) -> list[tuple[str, str]]:
    """[등록할 조사자] (값, 글자): 저장된 사람들(고른 사람이 맨 앞) + [다른 조사자 추가…]."""
    accounts, name = list(S.get('accounts') or []), S.get('name') or ''
    names = accounts if name in accounts or not name else [name, *accounts]
    return [(n, n) for n in names] + [(ADD, T.get('account_add', ''))]


def download_view(S: dict, dl_day: str, dl_started: str | None, kind: str = 'db') -> dict:
    """받기 칸: mine(결과·진행을 보임), running. 178차 kind = 'db' | 'shp' — 다른 것을 받은 결과는 내 것이 아니다."""
    d = S.get('download')
    running = bool(d) and d.get('phase') in ('listing', 'running')
    mine = running or (bool(d) and d.get('day') == dl_day and dl_started == dl_day and d.get('kind', 'db') == kind)
    return {'running': running, 'mine': mine, 'd': d or {}}


def download_confirm(T: dict, dl_day: str, root: str, kind: str = 'db') -> str:
    key = 'download_shp_confirm' if kind == 'shp' else 'download_confirm'
    return fill(T.get(key), date=f'{int(dl_day[4:6])}월 {int(dl_day[6:])}일', root=root, day=dl_day)


def bd_needs_ask(rows: list[dict]) -> bool:
    """[바운더리 완료]: 고른 것 중 현장 완료됐고 영상 조사 안 된 것(현장 조사자 아닌)이 있으면 영상도 묻는다."""
    return any(not b.get('field') and b.get('field_done') and not b.get('video_done') for b in rows)


def fill(text: str | None, **kw) -> str:
    """'{bid}' 같은 자리를 채운다(없는 자리는 그대로)."""
    out = text or ''
    for k, v in kw.items():
        out = out.replace('{' + k + '}', str(v or ''))
    return out


def bd_who(T: dict, b: dict) -> str:
    """178차: 남의 담당 줄의 '담당: 이름' / '담당 없음'."""
    return fill(T.get('bd_other'), who=b['assignee']) if b.get('assignee') else (T.get('bd_nobody') or '')


BD_STATUSES = ('진행예정', '진행중', '완료')
FINISH_BACK_DAYS = 7  # boundaries_finish가 받는 날: 오늘−7 ~ 오늘(SQL app_complete_on)


def _day(s: str) -> datetime.date | None:
    try:
        return datetime.date.fromisoformat(s) if len(s) == 10 else None
    except ValueError:
        return None


def bd_plan(b: dict, status: str, start: str, end: str, today: str) -> list[tuple] | None:
    """178차 [수동 완료 처리] 한 줄 [저장] → 부를 것들(차례대로). None = 날짜·상태 모양이 틀림, [] = 바뀐 것 없음.
    ('dates', which, date|None, clear) · ('status', s) · ('finish', day). 순서: 시작일 → 완료일 지우기 → 상태 → 완료일 넣기
    (나중 행동이 이기므로 고른 상태가 지우기보다 뒤). 완료로 바꾸면 finish(완료일 칸이 오늘−7 ~ 오늘이면 그 날, 아니면 오늘 —
    그 날이 사람 완료일이라 계산이 그 날을 다시 센다). 완료일 칸이 범위 밖이거나 원래 날짜가 있었으면 완료일을 따로 넣는다."""
    t = _day(today)
    if status not in BD_STATUSES or t is None or any(d and _day(d) is None for d in (start, end)):
        return None
    old_s, old_e, old_st = b.get('start_date') or '', b.get('end_date') or '', b.get('status') or ''
    plan: list[tuple] = []
    if start != old_s:
        plan.append(('dates', 'start', start or None, False))
    if not end and old_e and status != '완료':
        plan.append(('dates', 'end', None, True))  # 자동 완료일도 숨기고(서버) 완료면 진행중으로 — 고른 상태가 뒤에서 이긴다
    filled = False
    if status == '완료' and old_st != '완료':
        e = _day(end) if end else None
        in_range = e is not None and t - datetime.timedelta(days=FINISH_BACK_DAYS) <= e <= t
        plan.append(('finish', end if in_range else today))
        filled = in_range and not old_e  # 빈 완료일은 finish가 그 날로 채운다
    elif status != old_st:
        plan.append(('status', status))
    if end and end != old_e and not filled:
        plan.append(('dates', 'end', end, False))
    return plan
