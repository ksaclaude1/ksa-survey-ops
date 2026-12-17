"""중개 함수 HTTP 클라이언트. 구글 secrets는 모르고, 중개 함수 URL과 조사자 토큰만 안다 (S1)."""
from __future__ import annotations

import json
import urllib.request
from typing import Callable

import uploader
from uploader.errors import BrokerError, call

# 111차: 중개 함수가 426(옛 판)을 내면 부른다 — __main__이 Updater.poke(force=True)로 바꿔 끼운다(15분 기다리지 않고 바로 새 판 확인).
on_update_required: Callable[[], None] = lambda: None


class Broker:
    client: str | None = None  # 178차: 'iwizard-agent'면 X-Ksa-Client — 서버가 업로더 판 검사(426)를 안 한다(ci.iwizard_shp.AgentBroker)

    def __init__(self, url: str, token: str, dev: bool = False, timeout: float = 30):
        """dev: --broker-url로 띄운 개발용 — 로컬 루프백 업로드 주소도 받는다(transfer.put_file)."""
        self.url = url
        self.token = token
        self.dev = dev
        self.timeout = timeout

    def _post(self, payload: dict, raw: bool = False):
        data = json.dumps(payload).encode('utf-8')
        req = urllib.request.Request(
            self.url, data=data, method='POST',
            headers={'Authorization': f'Bearer {self.token}', 'Content-Type': 'application/json',
                     'X-Uploader-Version': str(uploader.VERSION),  # 111차: 서버가 옛 판을 막는다
                     **({'X-Ksa-Client': self.client} if self.client else {})})
        try:
            return call(req, self.timeout, raw)
        except BrokerError as e:
            if e.kind == 'update':
                on_update_required()
            raise

    def names(self) -> list[str]:
        """로그인 화면 이름 목록(토큰 없이 된다)."""
        return self._post({'action': 'names'})['names']

    def login(self, name: str, pin: str) -> str:
        """이름+PIN → 토큰(토큰 없이 된다). 틀리면 BrokerError('auth'), 잠겼으면 'bad'(429)."""
        try:
            return self._post({'action': 'login', 'name': name, 'pin': pin})['token']
        except BrokerError as e:
            e.login = True  # 12-17 점검: 화면이 'PIN이 틀림'은 로그인일 때만(다른 요청의 401 = 토큰 만료 → 다시 로그인)
            raise

    def error_report(self, place: str, message: str, detail: str = '', pc: str = '') -> None:
        """12-17 점검: 관리자에게 알릴 오류 한 건(서버가 공지·텔레그램). place = 하던 일(≤120), message = 무슨 일·할 일(≤1000),
        detail = kind·status·errno·타입만(토큰·경로 금지)."""
        self._post({'action': 'error_report', 'source': '업로더', 'place': place[:120], 'message': message[:1000],
                    'detail': detail[:300], 'pc': pc[:100]})

    def installer_info(self) -> dict | None:
        """43차: 홈페이지에 올린 업로더 exe {name, size, modified, sha256?, version?} 또는 None(아직 안 올림)."""
        return self._post({'action': 'installer_info'})

    def whoami(self) -> str:
        return self._post({'action': 'whoami'})['name']

    def day_state(self, day: str) -> str | None:
        """48차: 그 날(yyyymmdd) 내 제출 상태 '완료' | '없음' | None. 옛 중개 함수는 400(bad)."""
        return self._post({'action': 'day_state', 'day': day})['state']

    def my_day_result(self, day: str) -> dict:
        """113차: 그 날(yyyymmdd) 내 계산 결과 {run, covers_upload, submitted_at, km, done, boundaries, warnings}."""
        return self._post({'action': 'my_day_result', 'day': day})

    def day_unskip(self, day: str) -> int:
        """48차: [조사DB 수정] → 다시 올리기 직전 그날 '없음' 표시를 지운다(지운 행 수). 서버는 없음인 날 업로드를 edit여도 막는다."""
        return self._post({'action': 'day_unskip', 'day': day})['removed']

    def sessions(self, day: str, files: list[dict], edit: bool = False) -> list[dict]:
        """files: [{rel,size,md5}] → 같은 순서로 [{rel,url}|{rel,skip:true}]. 한 파일이라도 상한에 걸리면 전체가 오류.
        edit: [조사DB 수정] — 이미 끝낸 지난날도 바뀐 파일을 교체하게 해 달라고 알린다."""
        payload = {'action': 'sessions', 'day': day, 'files': files}
        return self._post({**payload, 'edit': True} if edit else payload)['results']

    def shp_list(self, day: str) -> dict:
        """178차: 그날 iWizard SHP(Drive 조사DB/shp/{day}) 목록 + Drive 토큰 — download_list와 같은 모양, path = '{day}_SHP/…'.
        incomplete = .shp 옆 .shx·.dbf가 빠진 것이 있음(관리자·열람자만)."""
        return self._post({'action': 'shp_list', 'day': day})

    def download_list(self, day: str) -> dict:
        """관리자만: 그날 조사DB·ETC 목록 {files:[{id,path,size,md5}], placeholders, skipped_names, access_token,
        expires_in}. 조사자 토큰이면 BrokerError(status=403). access_token은 메모리에서만 쓴다(로그·화면 금지)."""
        return self._post({'action': 'download_list', 'day': day})

    def iwizard_preview(self, request_id: int | None = None) -> dict | None:
        return self._post({'action': 'iwizard_preview', 'id': request_id})['job']

    def etc_merge_status(self, day: str) -> dict:
        """128차: 그날('YYYY-MM-DD') ETC 병합 {status, seq?, all_in, ...}. 활성 사용자 누구나."""
        return self._post({'action': 'etc_merge_status', 'day': day})

    def etc_merge_statuses(self, days: list[str]) -> list[dict]:
        """150차: 여러 날('YYYY-MM-DD') ETC 병합 상태 [{day, status, ...}] 한 번에. 활성 사용자 누구나(DB만 — Drive 안 봄)."""
        return self._post({'action': 'etc_merge_statuses', 'days': days})

    def notice_latest(self) -> dict | None:
        """149차 공지: 최신 글 한 줄 {id, category, title, created_at} | None. 활성 사용자 누구나."""
        return self._post({'action': 'notice_latest'})

    def status_tab_mine(self) -> bool:
        """12-15 [현황] 탭을 보일지 — 웹 [설정]에서 체크한 관리자만 참."""
        return bool(self._post({'action': 'status_tab_mine'}).get('shown'))

    def admin_day(self, day: str) -> dict:
        """12-15 관리자 [현황] 탭: 그날('YYYY-MM-DD') {people:[{name, state, at, rst_files, video_at, no_plan}], compute, etc, iwizard}."""
        return self._post({'action': 'admin_day', 'day': day})

    def iwizard_candidates(self, day: str) -> dict:
        """그날 iWizard 요청에 넣을 수 있는 이름 {names, videos, field}(field = 현장 조사자 — 미리 체크 안 함, 웹과 같음)."""
        return self._post({'action': 'iwizard_candidates', 'day': day})

    def iwizard_request(self, day: str, names: list[str], videos: list[str]) -> int:
        """iWizard 업로드 요청 등록 → 요청 번호."""
        return self._post({'action': 'iwizard_request', 'day': day, 'names': names, 'videos': videos})

    def iwizard_live(self) -> dict:
        """12-15 [iWizard 실시간 로그]: {now, agent: {worker_id, seen_at, state, version} | None,
        job: {id, day, names, videos, status, stage, error, created_at, updated_at, log, detail} | None}. 관리자·열람자만."""
        return self._post({'action': 'iwizard_live'})

    def iwizard_done_latest(self) -> dict | None:
        """12-08: 지정된 사람이면 최근 24시간 iWizard 완료 한 건 {id, day, names} | None(지정 안 됨·없음)."""
        return self._post({'action': 'iwizard_done_latest'})

    def etc_merged_file(self, day: str) -> dict | None:
        """136차 [ETC 내려받기]: 그날('YYYY-MM-DD') 병합본 {day, id, size, md5, access_token} | None. 활성 사용자 누구나."""
        return self._post({'action': 'etc_merged_file', 'day': day})

    def cities(self) -> list[dict]:
        """12-17 영상조사DB [도시] 목록 [{id, name}]."""
        return self._post({'action': 'cities'}).get('cities') or []

    def control_info_mine(self) -> dict | None:
        """176차: 내 도시(배정 바운더리가 가장 많은 도시) 통제정보 {city_id, city, latest:{day,status,size,file_name,…}|null, days} | None."""
        return self._post({'action': 'control_info_mine'})

    def control_info_get(self, city_id: int, day: str, offset: int, length: int, size: int) -> bytes:
        """176차: 그 도시·날('YYYY-MM-DD') 통제정보 zip의 한 조각(offset부터 length, size = 아는 전체 크기 — 바뀌었으면 409)."""
        return self._post({'action': 'control_info_get', 'city_id': city_id, 'day': day,
                           'offset': offset, 'length': length, 'size': size}, raw=True)

    def n1_par(self) -> str | None:
        """12-09 [N1 업로드]: 관리자만 — [설정] → N1 업로드(OCI) PAR 원문(없으면 None). 로그·화면에 남기지 않는다."""
        return self._post({'action': 'n1_par_get'})['url']

    # 12-16 N1 요청·기록(관리자만) — 날짜는 'YYYY-MM-DD'
    def n1_request(self, day: str, use_r: bool) -> int:
        return self._post({'action': 'n1_request', 'day': day, 'use_r': use_r})

    def n1_claim(self, worker: str) -> dict | None:
        """대기 요청 하나 {id, day, use_r} | None — 이 PC를 '마지막 확인'으로 남긴다."""
        return self._post({'action': 'n1_claim', 'worker_id': worker})

    def n1_manual(self, worker: str, day: str) -> int:
        """손 [N1 업로드]도 기록에 한 줄(바로 running) → 번호."""
        return self._post({'action': 'n1_manual', 'worker_id': worker, 'day': day})

    def n1_update(self, id: int, status: str, name=None, error=None, partial=None, log=None, wizard=None) -> None:
        """wizard=True = 12-16 iWizard 켜기 직전 알림 — 그새 취소됐으면 BrokerError(409)."""
        body = {'action': 'n1_update', 'id': id, 'status': status}
        for k, v in (('name', name), ('error', error), ('partial', partial), ('log', log), ('wizard', wizard)):
            if v is not None:
                body[k] = v
        self._post(body)

    # 12-16 텔레그램 PC로 받기(20261217000100_pc_jobs.sql) — 내 이름으로 온 요청만(SQL이 본다)
    def pc_job_claim(self, worker: str) -> dict | None:
        """{id, target, kind(etc|control|shp|weekly), day 'YYYY-MM-DD', folder|None, params, …} | None."""
        return self._post({'action': 'pc_job_claim', 'worker_id': worker}).get('job')

    def pc_job_update(self, id: int, status: str, result: str | None = None, error: str | None = None) -> None:
        body = {'action': 'pc_job_update', 'id': id, 'status': status}
        if result is not None:
            body['result'] = result
        if error is not None:
            body['error'] = error
        self._post(body)

    def pc_job_files(self, id: int) -> list[dict]:
        """위클리 이미지 [{name, data(base64)}] — 서버에 잠깐 둔 것(끝나면 서버가 지운다)."""
        return self._post({'action': 'pc_job_files', 'id': id}) or []

    def n1_cancel(self, id: int) -> None:
        """12-16 대기, 또는 진행 중이어도 iWizard 켜기 전(업로더 소식이 2분 넘게 없으면 그 뒤라도) — 아니면 BrokerError(409)."""
        self._post({'action': 'n1_cancel', 'id': id})

    def n1_live(self) -> dict:
        """{now, worker_seen, job: 최근 한 건(log 포함) | None, recent: 최근 20건}."""
        return self._post({'action': 'n1_live'})

    def n1_log(self, id: int) -> dict:
        return self._post({'action': 'n1_log', 'id': id})

    def road_control_get(self, day: str) -> bytes:
        """12-09 [N1 업로드]: 그날('YYYY-MM-DD') 공사정보 zip(N1_road_control_{날}.zip) 바이트 — 없으면 BrokerError(404)."""
        return self._post({'action': 'road_control_get', 'day': day}, raw=True)

    def etc_merge_request(self, day: str) -> dict:
        """128차 [오늘 마감]: 관리자 [다시 병합]과 같다(관리자만, 아니면 403)."""
        return self._post({'action': 'etc_merge_request', 'day': day})

    def uploader_boundaries_bids(self, bids: list[str]) -> dict:
        """113차 [바운더리 완료] 목록 — 이번에 올릴 rst에서 알아본 bid만(모든 도시): {me, today, boundaries:[{city_id, city, bid, …}]}."""
        # 178차 others: 남의 담당·미배정도(mine = false) — [내 이름으로]
        return self._post({'action': 'uploader_boundaries', 'bids': bids, 'others': True})

    def uploader_take(self, city_id: int, bid: str) -> dict:
        """178차: rst로 알아본 남의 바운더리 담당자를 나로(현황에도 그대로) → 바뀐 현황 행."""
        return self._post({'action': 'uploader_take', 'city_id': city_id, 'bid': bid})

    def set_status(self, city_id: int, bid: str, status: str) -> dict:
        """178차 [수동 완료 처리]: 홈페이지 현황 상태 고르기와 같은 액션(관리자·담당자만 — 서버)."""
        return self._post({'action': 'set_status', 'city_id': city_id, 'bid': bid, 'status': status})

    def set_dates(self, city_id: int, bid: str, which: str, date: str | None, clear: bool = False) -> dict:
        """178차: 현황 시작일·완료일 고치기. clear = 완료일 칸 비우기(자동 완료일도 숨김·완료면 진행중으로)."""
        body = {'action': 'set_dates', 'city_id': city_id, 'bid': bid, 'which': which, 'date': date}
        return self._post({**body, 'clear': True} if clear else body)

    def boundaries_finish(self, city_id: int, bids: list[str], day: str, video: bool) -> dict:
        """37차: 고른 바운더리 처리(그 날로 완료 — 114차: 현장 조사자 바운더리도, 현장 완료는 서버가 같이 체크). day = 'YYYY-MM-DD'.
        {done, failed:[{bid, error}], video, video_failed}. 권한은 중개 함수가 바운더리마다 다시 본다."""
        return self._post({'action': 'boundaries_finish', 'city_id': city_id, 'bids': bids, 'day': day, 'video': video})

    def complete(self, day: str, files: list[dict], link_md5: str | None, skipped: bool, edit: bool = False) -> dict:
        """{missing: [rel], drive_only?: [rel]}. drive_only(edit일 때만) = 새 목록엔 없고 Drive에만 남은 파일(지우지 않음)."""
        payload = {'action': 'complete', 'day': day, 'files': files, 'link_md5': link_md5, 'skipped': skipped}
        return self._post({**payload, 'edit': True} if edit else payload)
