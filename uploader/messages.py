"""화면 문구. 글자는 화면설계 §4 표를 그대로 옮긴다(em-dash·전문용어 금지는 그 표의 규칙).
primary/secondary 둘 다 표에서 "숨김"일 때만 None이고, "비활성"일 때는 같은 글자를 유지한 채
primary_enabled/secondary_enabled로 눌림 여부만 바꾼다 — 두 상태(보여주되 못 누름 / 아예 안 보임)를
구분해야 다음 작업(화면)이 버튼을 회색으로 둘지 치울지 고를 수 있다.
18차: primary는 어느 행에서도 회색이 아니다(primary_enabled 항상 True). 누를 수 없는 때(올리는 중 등)엔
컨트롤러가 짧은 알림을 돌려준다."""
from __future__ import annotations

import datetime
from dataclasses import dataclass
from typing import Literal

from uploader.job import Job

KIND_LABELS = {'DB': '조사DB', 'GPSLog': 'GPS 기록', 'Log': '주행 로그', 'Link': '링크', 'rst': '바운더리 rst'}

_PRIMARY = '오늘 조사DB 올리기'
_SECONDARY = '오늘은 조사DB 없음'
RETRY_NOW = '지금 다시 시도'  # 대기(offline·server_wait·quota) 행의 primary: 자동 다시 시도를 기다리지 않고 바로
ALREADY_UPLOADING = '이미 올리는 중입니다. 끝나면 자동으로 마칩니다.'
WAIT_DOWNLOAD = '내려받기가 끝나면 다시 눌러 주세요.'
RETRYING = '지금 다시 시도하고 있습니다.'  # 대기 행에서 누름: 이미 다시 시도 중(조용한 자동 시도·--resume 깨움)
JUST_TRIED = '방금 다시 시도했습니다. 잠시 뒤 자동으로 다시 올립니다.'  # 쿨다운(60초) 안에 또 누름
STILL_WAITING = '다시 시도했지만 아직 올리지 못했습니다. 자동으로 계속 시도합니다.'
REUPLOAD = '다시 올리기'  # [조사DB 수정] 칸의 첫 버튼
EDIT = '조사DB 수정'  # 업로드 완료·조사DB 없음 행의 버튼 하나. 화면이 보조 스타일로 강등하고 누르면 고치는 칸을 연다
EDIT_ASK = '어떻게 고칠까요?'
EDIT_HELP = 'ROMIO 폴더에서 다시 모아 새 파일과 바뀐 파일만 올립니다. Drive의 파일은 지우지 않습니다.'
EDIT_TO_NONE = '조사DB 없음으로 바꾸기'
EDIT_NONE_HAS_FILES = '이미 올린 파일이 있어 조사DB 없음으로 바꿀 수 없습니다.'
# 48차: 그날 '오늘 조사 없음'으로 냈다(홈페이지 등 이 PC 밖에서 냈어도) — 올리기 대신 [조사DB 수정] → 다시 올리기
MARKED_NONE = '오늘 조사 없음으로 제출했습니다 — 바꾸려면 [조사DB 수정]'
# 48차 리뷰 I2: [조사DB 수정] → 다시 올리기는 첫 sessions 직전에 그날 '없음'을 지운다. 못 지우면 아무것도 안 바꾸고 멈춘다
UNSKIP_OFFLINE = "그날 '조사 없음'을 풀지 못해 아무것도 올리지 않았습니다. 인터넷 연결을 확인하고 다시 눌러 주세요."
UNSKIP_FAILED = "그날 '조사 없음'을 풀지 못해 아무것도 올리지 않았습니다. 잠시 뒤 다시 눌러 주세요."
# 지운 뒤 업로드가 실패하면(조정자 문구 그대로, em-dash 포함)
UNSKIPPED_FAILED = "업로드 실패 — 그날은 '미제출'로 바뀌었습니다, 다시 올리거나 홈페이지에서 [오늘 조사 없음]을 다시 누르세요"
DRIVE_ONLY = 'Drive에만 있는 파일 {n}개(지우지 않음)'
EDIT_LIMIT = '오늘 수정 한도를 넘었습니다'  # 수정 업로드가 하루 상한·교체 횟수(429)에 걸림. 먼저 올린 것은 그대로다
RELOGIN = '다시 로그인'  # auth 행: 화면이 이 버튼에 로그인 칸 열기를 단다(state의 relogin)
AUTH_DETAIL = '이름과 PIN으로 다시 로그인해 주세요. 모르면 관리자에게 연락해 주세요.'
# 110차 [등록할 조사자]: 이 PC에 로그인한 조사자 중 누구 이름으로 올릴지(마지막에 고른 사람이 기본)
ACCOUNT_LABEL = '등록할 조사자'
ACCOUNT_ADD = '다른 조사자 추가…'
ACCOUNT_ADD_TITLE = '조사자 추가'
ACCOUNT_LOCKED = '올리던 작업이 끝난 뒤 바꿀 수 있습니다.'
ACCOUNT_UNKNOWN = '이 PC에 로그인한 적이 없는 조사자입니다. 이름과 PIN으로 추가해 주세요.'

# 화면 고정 문구 (화면설계 §3·§4·§5). 웹 화면은 PAGE_TEXT로 받아 쓴다(페이지에 한국어를 따로 적지 않는다)
WINDOW_TITLE = 'KSA 조사DB 업로더'
FILES_HEADING = '올릴 파일'
TOOLS_HEADING = '도구'  # 166차: 영상 변환·ETC 내려받기·오늘 마감 묶음
ROMIO_LABEL = 'ROMIO 폴더'
RST_LABEL = 'driving_area 폴더'
CHANGE_FOLDER = '폴더 바꾸기'
ROMIO_NOT_FOUND = "ROMIO 폴더를 찾지 못했습니다. 아래 '폴더 바꾸기'로 지정해 주세요."
RST_NOT_FOUND = 'driving_area 폴더를 찾지 못했습니다. 폴더를 다시 지정해 주세요.'  # 웹 첫 실행 화면 폴더 확인
SKIP_BODY = '오늘 조사한 데이터가 없다고 관리자에게 알릴까요?'
SKIP_OK = '알리기'
SKIP_CANCEL = '취소'
SETUP_TITLE = '처음 한 번만 설정합니다'
LOGIN_NAME = '이름'
LOGIN_PICK = '이름 고르기'
LOGIN_NO_NAMES = '등록된 사람이 없습니다'
LOGIN_PIN = 'PIN (숫자 1~6자리)'
LOGIN_START = '들어가기'
LOGIN_NEED_NAME = '이름을 골라 주세요.'
LOGIN_NEED_PIN = 'PIN 숫자 1~6자리를 넣어 주세요.'
LOGIN_BAD_PIN = 'PIN이 맞지 않습니다.'
LOGIN_RETRY = '다시 시도'
LOGIN_LOCKED = '여러 번 틀려 잠시 잠겼습니다. 잠시 뒤 다시 시도해 주세요.'
SETUP_OFFLINE = '인터넷 연결을 확인해 주세요.'
PATHS_TITLE = '폴더를 확인해 주세요'
PATHS_HELP = 'driving_area 폴더가 없으면 비워 두세요.'
PATHS_OK = '확인'
RETRY_LATER = '잠시 뒤 다시 시도해 주세요.'
DISCONNECTED = '업로더와 연결이 끊겼습니다. 바탕화면의 KSA 업로더를 실행해 주세요.'
CONFIG_EMPTY = '설정이 비어 있습니다. 관리자에게 연락해 주세요.'
CONFIG_BAD = '설정이 잘못되었습니다. 관리자에게 연락해 주세요.'
PORT_TAKEN = '업로더 화면용 포트 47615를 다른 프로그램이 쓰고 있습니다.'
# 12-17 점검: 말없이 안 뜨던 경우들
OTHER_SESSION = ('다른 Windows 사용자 계정에서 업로더가 켜져 있어 이 화면에 창을 띄울 수 없습니다. '
                 '그 계정을 로그아웃하거나 PC를 다시 시작한 뒤 여기서 업로더를 다시 켜 주세요.')
CONFIG_RESET = ('업로더 설정 파일이 깨져서 처음 상태로 되돌렸습니다. 이름·PIN으로 다시 로그인하고 ROMIO 폴더를 다시 정해 주세요. '
                '남아 있던 업로드는 그대로 이어 올립니다.')
START_FAILED = '업로더를 시작하지 못했습니다. PC를 다시 켠 뒤 다시 실행해 주세요. 그래도 안 되면 관리자에게 알려 주세요.'
RESUME_CRASHED = '업로드가 예기치 않게 멈췄습니다. [다시 시도]를 눌러 주세요. 또 멈추면 관리자에게 알려 주세요.'
BUSY_DEFAULT = '다른 작업 중입니다. 잠시 뒤 다시 눌러 주세요.'
WINDOW_FAILED = '업로더 창을 열지 못했습니다. 업로드는 뒤에서 계속됩니다. PC를 다시 켠 뒤에도 안 되면 관리자에게 알려 주세요.'  # 165차
DROPPED_FILES = '{n}개 파일은 올릴 수 없는 형식이라 건너뜁니다.'

DOWNLOAD_ADMIN_ONLY = '관리자만 내려받을 수 있습니다'
DOWNLOAD_ROOT_BAD = '받는 폴더를 쓸 수 없습니다. 드라이브부터 전체 경로를 넣어 주세요.'
DOWNLOAD_FAILED = '내려받기가 멈췄습니다. 다시 받기를 눌러 주세요.'
DOWNLOAD_TITLE = '조사DB 내려받기'
DOWNLOAD_CONFIRM = '{date} 조사DB·ETC를 {root} 에 받습니다'  # {date}·{root}는 화면이 채운다
# 178차(사용자 「업로더에도 iwizard shp 내려 받을 수 있는 버튼」): 같은 받기 화면, 대상만 SHP(Drive 조사DB/shp/{날짜})
SHP_GET = 'iWizard SHP 받기'
DOWNLOAD_SHP_TITLE = 'iWizard SHP 내려받기'
DOWNLOAD_SHP_CONFIRM = '{date} iWizard SHP를 {root}\\SHP 에 {day}_survey_Data.zip으로 받습니다'  # 12-17 실행기 v21부터 zip 하나
DOWNLOAD_SHP_NONE = '그날 iWizard SHP가 아직 없습니다(iWizard 추출이 끝나면 생깁니다)'
DOWNLOAD_SHP_INCOMPLETE = '일부 SHP 구성 파일(.shx·.dbf)이 Drive에 없습니다. 추출이 덜 끝났을 수 있습니다'
DOWNLOAD_ROOT_LABEL = '받는 폴더'
DOWNLOAD_OK = '받기'
DOWNLOAD_AGAIN = '다시 받기'
DOWNLOAD_CLOSE = '닫기'
DOWNLOAD_LISTING = '목록을 받는 중입니다'
DOWNLOAD_RUNNING = '받는 중입니다'
DOWNLOAD_DONE = '다 받았습니다'
DOWNLOAD_STOPPED = '받지 못했습니다'
DOWNLOAD_PARTIAL = '일부 받지 못했습니다'
DOWNLOAD_KEPT = '받았습니다 · 다른 파일 {m}개는 그대로 둠'
DOWNLOAD_WAIT_UPLOAD = '업로드가 끝난 뒤 받을 수 있습니다.'
DOWNLOAD_CONFLICTS = '다른 파일이라 안 받음 (PC 파일 그대로 둠)'
DOWNLOAD_FAILED_LIST = '실패한 파일'

# 37차: 링크 파일이 없으면 아무것도 올리지 않는다(사용자 2026-11-07)
LINK_REQUIRED = '링크 파일이 없어 올릴 수 없습니다. 링크를 넣고 다시 올려 주세요.'
# 12-14(사용자 「1번 경고 넣어줘」 — ROMIO를 켠 채 올리면 etc.db(Access)에 아직 안 쓴 내용이 빠질 수 있음)
ROMIO_OPEN_ASK = ('ROMIO가 켜져 있습니다.\n켠 채로 올리면 마지막에 조사한 내용(ETC 등)이 빠질 수 있습니다.\n'
                  'ROMIO를 끄고 올려 주세요.\n\n그래도 지금 올릴까요?')
# 37차 [바운더리 완료] 칸(고르지 않으면 아무것도 안 바뀌고 자동 계산이 그대로)
# 178차(사용자 「업로더에 수동 완료 처리하기로 바꿔주고 … 이번 조사 db 결과로 바운더리 진행상황이 어떻게 바뀌는 지 … 드롭다운 … 날짜도 …
# 계산 결과가 나오기 전에는 바운더리 현황 보여주지마」)
BD_TITLE = '수동 완료 처리'
BD_HELP = ('이번에 올린 바운더리 파일의 바운더리입니다. 왼쪽은 이번 조사로 바뀐 것(계산 결과)이고, 계산이 틀렸으면 상태·날짜를 고쳐 '
           '[저장]하세요(홈페이지 현황에도 바뀝니다). 날짜는 2026-12-02처럼 적고, 완료일을 비우면 자동 완료도 지워집니다.')
BD_WAIT = '계산 결과가 나오면 이번 조사로 바뀐 바운더리 진행 상황이 여기 보입니다(올린 뒤 몇 분).'
BD_COL_BID = '바운더리 · 이번 조사'
BD_COL_STATUS = '상태'
BD_COL_START = '시작일'
BD_COL_END = '완료일'
BD_NO_CHANGE = '이번 계산에서 센 링크 없음'
BD_SAVE = '저장'
BD_SAVED = '{bid} 저장했습니다'
BD_SAME = '바뀐 것이 없습니다'
BD_BAD_DATE = '날짜는 2026-12-02처럼 적어 주세요'
BD_CITY = '도시'
BD_DAY = '완료 날짜'
BD_OPEN = '바운더리 불러오기'
BD_NONE = '고를 바운더리가 없습니다'
# 113차(사용자 「자동으로 인식되는 rst만 체크할 수 있게 해줘」): 목록은 이번에 올릴 rst에서 알아본 바운더리만
BD_NO_RST = '이번에 올릴 바운더리 파일에서 알아본 바운더리가 없습니다'
BD_NO_MATCH = '이번에 올릴 바운더리 파일과 맞는 바운더리가 없습니다(끝난 것은 빠집니다)'
BD_SUBMIT = '고른 바운더리 처리'
BD_PICK = '바운더리를 하나 이상 골라 주세요'
BD_DONE = '완료'
BD_ASK_VIDEO = '영상 조사도 완료 처리할까요?'
BD_BOTH = '둘 다 완료'
BD_ONLY = '바운더리만 완료'
BD_CLOSE = '닫기'
BD_RESULT = '처리했습니다: {done}개'
BD_FAILED = '못 한 바운더리: {bids}'
BD_VIDEO_FAILED = '영상 조사 완료는 못 했습니다: {bids}'
# 178차(사용자 「나한테 배정되어 있는게 아닌 바운더리 rst파일이 인식되면 조사자 이름을 업로더에서 바꿀 수 있게 해줘」)
BD_OTHER = '담당: {who}'
BD_NOBODY = '담당 없음'
BD_TAKE = '내 이름으로'
BD_TAKE_ASK = '{bid}의 담당 조사자를 {who}에서 {me}(으)로 바꿀까요? 홈페이지 바운더리 현황에도 바뀝니다.'
BD_TAKEN = '{bid} 담당을 {me}(으)로 바꿨습니다'
BD_DAY_CHANGED = '날짜가 바뀌어 완료 날짜를 다시 맞췄습니다. 날짜를 확인하고 다시 눌러 주세요'
# 43차: 조사DB 날짜 골라 올리기(지난 파일을 다시 올려야 할 때) · 업로더 스스로 새 버전으로 바꾸기
PICK_DAY_DAYS = 14  # 고를 수 있는 날 = 오늘 ~ 14일 전(중개 함수 validateDay와 같음)
PICK_DAY_LABEL = '조사 날짜'
PICK_DAY_HELP = '지난 날 자료를 다시 올려야 하면 날짜를 바꾸세요(14일 전까지).'
PICK_DAY_BAD = '조사 날짜는 오늘부터 14일 전까지 고를 수 있습니다.'
PAST_SENT = '{day} 자료로 올렸습니다 — 그날 다시 계산합니다'
PAST_SENT_OLD = '{day} 자료로 올렸습니다. 7일이 지난 날이라 다시 계산하지는 않습니다.'
RECOMPUTE_DAYS = 6  # 다시 계산하는 지난 날 = 어제 ~ 6일 전(계산용 rst 7일 보관, SQL compute_past_start와 같음)
UPDATE_GETTING = '새 버전(v{v})을 받고 있습니다. 다 받으면 저절로 바뀝니다.'  # 150차
UPDATING = '새 버전으로 바꾸고 있습니다. 잠시 뒤 다시 열립니다.'
UPDATE_FAILED = '새 버전으로 바꾸지 못했습니다. 지금 버전으로 계속 씁니다.'
UPDATE_LAUNCH_FAILED = '새 판(v{v})을 켜지 못했습니다 — 홈페이지에서 직접 내려받아 주세요'  # 55차 리뷰 I2(창에 [내려받기]도)
UPDATE_AVAILABLE = '새 업로더(v{v})가 있습니다 — 내려받아 설치해 주세요'  # 53차, 홈페이지 안내와 같은 글자
# 178차(사용자 「업로더 킬 때 자동으로 업데이트 모달창」 → 「물어보고 바꾸기」)
UPDATE_ASK = ('새 업로더(v{v})가 있습니다. 지금 업데이트할까요?\n\n'
              '[예]: 새 판을 받아 업로더가 잠깐 닫혔다가 다시 켜집니다(올리는 중이면 끝난 뒤).\n'
              '[아니요]: 이번엔 그대로 쓰고, 다음에 업로더를 켤 때 다시 묻습니다.')
UPDATE_DOWNLOAD = '내려받기'
# 111차: 중개 함수가 옛 판이라고 막음(426) — 올리던 것은 그대로 두고 새 판이 이어 올린다
UPDATE_REQUIRED_TITLE = '새 업로더로 바꿔야 합니다'
UPDATE_REQUIRED_DETAIL = '새 판으로 바뀐 뒤 다시 올립니다 — 잠시 기다리거나 업로더를 다시 시작해 주세요'

# 113차(사용자 「어떤 게 변경되었는지 어떤 게 계산되었는지 결과만 보여줄 수 있으면 돼」): 업로드 뒤 "오늘 계산 결과" 칸
RESULT_TITLE = '오늘 계산 결과'
RESULT_AGAIN = '결과 다시 보기'
RESULT_WAITING = '계산 결과를 기다리는 중…'
RESULT_QUEUED = '계산 대기 중…'
RESULT_RUNNING = '계산 중…'
RESULT_DONE = '계산 끝 {hm}'
RESULT_RUN_FAILED = '계산이 실패했습니다({hm}). 관리자에게 알려 주세요'
RESULT_SKIPPED = '계산할 것이 없었습니다({hm})'
RESULT_NO_RUN = '아직 계산 요청이 없습니다'
RESULT_TIMEOUT = '계산이 아직 끝나지 않았습니다. 잠시 뒤 결과 다시 보기를 눌러 주세요'
RESULT_FAILED = '결과를 받지 못했습니다. 잠시 뒤 결과 다시 보기를 눌러 주세요'
RESULT_KM = '오늘 거리'
RESULT_SHEET = '시트'
RESULT_DONE_LINE = '실적'
RESULT_DONE_BOUNDARIES = '완료 바운더리'
RESULT_BOUNDARIES = '바운더리'
RESULT_WARNINGS = '확인할 것'
RESULT_NONE = '없음'

# 127차 [영상 변환]·[대시보드 열기]
# 128차 관리자 PC 자동 받기·[오늘 마감]
CLOSE_DAY = '오늘 마감'
CLOSE_DAY_HELP = '조사자가 다 올렸거나 [오늘 마감]을 누르면, 병합이 끝난 뒤 받는 폴더에 저절로 받습니다.'
CLOSE_DAY_WAIT = '오늘 마감했습니다. ETC 병합이 끝나면 받는 폴더에 저절로 받습니다.'
AUTO_DL_DONE = '자동 받기({day}): {title}'
PICK_FOLDER = '찾기'  # 129차
ETC_GET = 'ETC 다운받기'  # 136차(176차: ROMIO\DB\etc.db에 덮어쓰기)
ETC_LAST = 'ETC 최종 {day}'  # 150차: 받을 수 있는 가장 최근 병합 날
ETC_GET_BUSY = 'ETC 받는 중…'
ETC_GET_NONE = '최근 7일 안에 ETC 병합본이 없습니다.'
ETC_GET_DONE = 'ETC({day})를 받아 덮어썼습니다: {path}'
ETC_GET_FAILED = 'ETC를 받지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.'
ETC_GET_LOCKED = 'etc.db를 다른 프로그램이 쓰고 있어 덮어쓰지 못했습니다. 그 프로그램을 닫고 다시 눌러 주세요: {path}'
NO_ROMIO_FOR_GET = '조사DB(ROMIO) 폴더를 먼저 정해 주세요. 그 폴더에 받습니다.'
# 12-09(v48 자동 받기가 안 올린 입력을 덮어씀): 받은 뒤·올린 뒤에 고친 etc.db면 자동으로 덮어쓰지 않는다
ETC_AUTO_HELD = '새 ETC 병합본이 있지만, 아직 안 올린 입력이 있어 자동으로 받지 않았습니다. 조사DB를 올리면 자동으로 받습니다.'
ETC_BACKUP_FAILED = 'etc.db를 백업하지 못해 덮어쓰지 않았습니다(디스크 공간·권한 확인): {path}'
# 176차 [통제정보 다운받기]: 내 도시 최신 통제정보를 ROMIO\shape에 풀어 덮어쓴다
CI_GET = '통제정보 다운받기'
CI_LAST = '통제정보 최종 {day}'
CI_GET_BUSY = '통제정보 받는 중…'
CI_GET_NONE = '받을 통제정보가 없습니다.'
CI_NOT_YET = '오늘({day}) 통제정보가 아직 서버에 없습니다. 잠시 뒤 다시 받습니다.'  # 180차 아침 자동 받기
DATES_REFRESH = '새로고침'  # 180차: ETC·통제정보 최종 날짜 다시 묻기
DATES_REFRESHING = '새로고침 중…'  # 12-09: 다시 묻는 동안
DATES_REFRESHED = '새로고침 ✓ {time}'  # 12-09: 끝난 시각(누르면 다시)
# 12-09 영상 백업 폴더: 백업 경로 아래 {날짜}_{이름}
BACKUP_LABEL = '영상 백업 경로'
BACKUP_MAKE = '백업 폴더 생성하기'
BACKUP_ROOT_BAD = '영상 백업 경로를 먼저 고르세요(있는 폴더여야 합니다).'
BACKUP_NO_NAME = '조사자 이름이 없습니다. 먼저 로그인하세요.'
BACKUP_FAILED = '백업 폴더를 만들지 못했습니다: {path}'
BACKUP_MADE = '백업 폴더를 만들었습니다: {path}'
BACKUP_EXISTS = '백업 폴더가 이미 있어 그대로 열었습니다: {path}'
# 12-09 [N1 업로드](관리자): iWizard OCI 데이터 업로드로 그날 공사정보 geojson 폴더
N1_UPLOAD = 'N1 업로드'
# 12-15(사용자 「업로더에 iwizard 로그를 실시간으로 그대로 보여지게」): 회사 랩탑 실행기가 보내는 로그를 3초마다
IWZ_LOG = 'iWizard 실시간 로그'
IWZ_LOG_TITLE = 'iWizard 실시간 로그 (3초마다 새로)'
N1_BUSY = 'N1 업로드가 이미 진행 중입니다.'
N1_RUN = 'N1 업로드({day}): {step}…'
N1_DONE = 'N1 업로드({day})를 마쳤습니다. 업로드명 {name}'
N1_FAILED = 'N1 업로드({day}) 실패: {reason}.'
N1_FAILED_PARTIAL = ' 업로드 중간에 끊겼습니다. 다시 누르면 업로드명 뒤에 _R 번호를 붙일지 묻습니다.'
# 12-11(사용자 「R 붙히기 전에 물어보기」): 앞서 중간에 끊긴 날 [N1 업로드]를 누르면 묻는 창
N1_R_ASK = ('{day} N1 업로드가 앞서 중간에 끊겼습니다.\n\n'
            '예 = 업로드명 {name} (_R 붙임)\n아니요 = 업로드명 {plain} (_R 없이)\n취소 = 올리지 않음')
N1_NO_FILE = '{day} 공사정보 파일이 아직 없습니다(그날 ETC 병합 뒤 생깁니다).'
N1_NO_GEOJSON = '공사정보 폴더에 geojson이 없습니다: {path}'
N1_NO_PAR = 'N1 업로드 PAR가 없습니다. 웹 [설정]의 N1 업로드(OCI) PAR에 링크를 넣어 주세요.'
CI_GET_DONE = '통제정보({day}) 파일 {n}개를 풀어 덮어썼습니다.{old} 위치: {path}'
CI_OLD_REMOVED = ' 이전 날짜 파일 {n}개를 지웠습니다.'
CI_OLD_STUCK = ' 이전 날짜 파일 {n}개는 다른 프로그램이 쓰고 있어 못 지웠습니다.'
CI_GET_FAILED = '통제정보를 받지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.'
CI_GET_LOCKED = 'shape 폴더 파일을 다른 프로그램이 쓰고 있어 덮어쓰지 못했습니다. 그 프로그램을 닫고 다시 눌러 주세요: {path}'
DOWNLOADS_HEADING = '내려받기'
VIDEO_LABEL = '영상 프로그램 폴더'
VIDEO_RUN = '영상 변환 툴 열기'
DASHBOARD_OPEN = '대시보드 열기'
DASHBOARD_URL = 'https://ksa-survey.pages.dev/'
VIDEO_STARTED = '영상 프로그램을 띄웠습니다. 그 창에서 USB를 고르고 시작하세요.'
VIDEO_NO_GPS = '영상 프로그램을 띄웠습니다. 이 날 GPS 폴더를 하나로 못 정해 등록 사용자는 그 창에서 골라 주세요.'
VIDEO_NO_LAUNCHER = '그 폴더에 RUN_MPF_MINIMIZER_INTEGRATED.bat이 없습니다. 영상 프로그램 폴더 경로를 확인해 주세요.'
VIDEO_SETTINGS_BROKEN = '영상 프로그램 설정 파일(minimizer_converter_settings.json)이 깨져 있어 고치지 않았습니다. 영상 프로그램을 직접 열어 설정을 저장해 주세요.'
VIDEO_START_FAILED = '영상 프로그램을 띄우지 못했습니다.'

# 149차 공지: 새 글이 있으면 창 위 한 줄 — [홈페이지에서 보기](DASHBOARD_URL) · [닫기](이 PC에서 그 글까지 본 것으로)
NOTICE_NEW = '새 공지: {title}'
NOTICE_OPEN = '홈페이지에서 보기'
NOTICE_CLOSE = '닫기'
NOTICE_TITLE = '📢 공지'
# 12-08: 관리자가 지정한 사람에게만 — 공지 막대를 같이 쓴다(안 닫은 공지가 먼저)
IWIZARD_DONE = 'iWizard 업로드 완료: {day} {names}'

# 152차 [영상조사DB] 탭
TAB_DB = '조사DB'
TAB_VDB = '영상조사DB'
VDB_LABEL = '영상조사DB 폴더(DB, Link, GPSLog, Log가 든 폴더)'
VDB_HELP = ('아래 목록에서 체크한 GPSLog 날짜 폴더와 Link, Log 파일을 전부 이 탭의 조사 날짜 폴더로 올립니다(처음엔 가장 최근 날짜만 체크). '
            '줄을 누르면 체크가 바뀌고, Link, GPSLog, Log 줄을 누르면 접고 폅니다. etc.db는 늘 같이 올라가고 그날 ETC 병합과 공사정보에 들어갑니다.')
VDB_UPLOAD = '영상조사DB 올리기'
VDB_EMPTY = '이 폴더에 DB, Link, GPSLog, Log 폴더가 없습니다.'
VDB_BUSY = '영상조사DB를 올리는 중입니다.'
VDB_BLOCKED = '조사DB를 올리는 중이거나 업로더를 바꾸는 중입니다. 끝난 뒤 다시 누르세요.'
VDB_WAIT = '대기'
VDB_RUN = '올리는 중'
VDB_DONE = '✔ 업로드 완료'  # 178차(사용자 「그냥 업로드 완료로만 해줘. 티나게」) — 창이 이 줄을 초록 굵게
VDB_NOFILE = '올릴 파일이 없습니다(DB 폴더의 etc.db, GPSLog, Log, Link)'
VDB_FAIL = '못 올렸습니다. 다시 누르면 이어서 올립니다'
VDB_OFFLINE = '인터넷 연결을 확인하세요. 다시 누르면 이어서 올립니다'
VDB_AUTH = '다시 로그인이 필요합니다'
VDB_DAYS_BACK = 400  # 영상 탭 [조사 날짜] = 오늘 ~ 400일 전(중개 함수 validateDownloadDay와 같음)
VDB_WHO_LABEL = '등록할 조사자'
VDB_DAY_LABEL = '조사 날짜'
VDB_DAY_HELP = '고르거나 직접 쓰고 Enter'
VDB_DAY_BAD = '조사 날짜는 2026-12-01 모양으로, 오늘부터 400일 전까지 쓸 수 있습니다.'
VDB_LABEL_BAD = '등록할 조사자 이름을 확인하세요(40자 안, / \\ : * ? " < > | ( ) 없이).'
# 176차 찾은 파일 목록
VDB_FILES_HEAD = '파일·폴더 고르기(체크하면 위 올릴 목록에 들어감)'
VDB_SEL_HEAD = '올릴 목록(조사 날짜 폴더로 올라감, 누르면 빠짐)'
VDB_COL_PICK, VDB_COL_FILE, VDB_COL_SIZE, VDB_COL_TIME = '선택', '파일·폴더', '크기', '수정 시각'
VDB_UNDATED = '늘 같이 올라감'
VDB_DROPPED = '건너뜀(서버가 안 받는 이름·크기)'
VDB_ONLY_UNDATED = '체크한 것이 없습니다. etc.db만 올라갑니다.'

PAGE_TEXT = {
    'romio_open_ask': ROMIO_OPEN_ASK, 'tab_db': TAB_DB, 'tab_vdb': TAB_VDB, 'vdb_label': VDB_LABEL, 'vdb_help': VDB_HELP, 'vdb_upload': VDB_UPLOAD, 'vdb_done_text': VDB_DONE,
    'vdb_empty': VDB_EMPTY, 'vdb_files_head': VDB_FILES_HEAD, 'vdb_sel_head': VDB_SEL_HEAD, 'vdb_who_label': VDB_WHO_LABEL, 'vdb_day_label': VDB_DAY_LABEL,
    'vdb_day_help': VDB_DAY_HELP, 'vdb_col_pick': VDB_COL_PICK, 'vdb_col_file': VDB_COL_FILE, 'vdb_col_size': VDB_COL_SIZE,
    'vdb_col_time': VDB_COL_TIME, 'vdb_undated': VDB_UNDATED, 'vdb_dropped': VDB_DROPPED, 'vdb_only_undated': VDB_ONLY_UNDATED,
    'notice_open': NOTICE_OPEN, 'notice_close': NOTICE_CLOSE, 'notice_title': NOTICE_TITLE,
    'title': WINDOW_TITLE, 'files_heading': FILES_HEADING, 'tools_heading': TOOLS_HEADING, 'romio_label': ROMIO_LABEL, 'rst_label': RST_LABEL,
    'change_folder': CHANGE_FOLDER, 'skip_body': SKIP_BODY, 'skip_ok': SKIP_OK, 'skip_cancel': SKIP_CANCEL,
    'setup_title': SETUP_TITLE, 'relogin': RELOGIN, 'reupload': REUPLOAD, 'edit': EDIT, 'edit_ask': EDIT_ASK,
    'edit_help': EDIT_HELP, 'edit_to_none': EDIT_TO_NONE, 'login_name': LOGIN_NAME, 'login_pick': LOGIN_PICK,
    'login_no_names': LOGIN_NO_NAMES, 'login_pin': LOGIN_PIN, 'login_start': LOGIN_START,
    'login_need_name': LOGIN_NEED_NAME, 'login_need_pin': LOGIN_NEED_PIN, 'login_bad_pin': LOGIN_BAD_PIN,
    'login_locked': LOGIN_LOCKED, 'login_retry': LOGIN_RETRY, 'offline': SETUP_OFFLINE, 'paths_title': PATHS_TITLE, 'paths_help': PATHS_HELP,
    'paths_ok': PATHS_OK, 'retry_later': RETRY_LATER, 'update_required': UPDATE_REQUIRED_DETAIL, 'disconnected': DISCONNECTED, 'updating': UPDATING,
    'download_title': DOWNLOAD_TITLE, 'download_confirm': DOWNLOAD_CONFIRM, 'download_root_label': DOWNLOAD_ROOT_LABEL,
    'shp_get': SHP_GET, 'download_shp_title': DOWNLOAD_SHP_TITLE, 'download_shp_confirm': DOWNLOAD_SHP_CONFIRM,
    'download_ok': DOWNLOAD_OK, 'download_again': DOWNLOAD_AGAIN, 'download_close': DOWNLOAD_CLOSE,
    'download_listing': DOWNLOAD_LISTING, 'download_running': DOWNLOAD_RUNNING, 'download_done': DOWNLOAD_DONE,
    'download_stopped': DOWNLOAD_STOPPED, 'download_wait_upload': DOWNLOAD_WAIT_UPLOAD,
    'download_conflicts': DOWNLOAD_CONFLICTS, 'download_failed_list': DOWNLOAD_FAILED_LIST,
    'bd_title': BD_TITLE, 'bd_help': BD_HELP, 'bd_city': BD_CITY, 'bd_day': BD_DAY, 'bd_open': BD_OPEN, 'bd_none': BD_NONE,
    'bd_submit': BD_SUBMIT, 'bd_pick': BD_PICK, 'bd_done': BD_DONE, 'bd_ask_video': BD_ASK_VIDEO,
    'bd_both': BD_BOTH, 'bd_only': BD_ONLY, 'bd_close': BD_CLOSE, 'bd_result': BD_RESULT, 'bd_failed': BD_FAILED,
    'bd_video_failed': BD_VIDEO_FAILED, 'bd_other': BD_OTHER, 'bd_nobody': BD_NOBODY, 'bd_take': BD_TAKE,
    'bd_take_ask': BD_TAKE_ASK, 'bd_taken': BD_TAKEN, 'bd_day_changed': BD_DAY_CHANGED, 'bd_wait': BD_WAIT, 'bd_col_bid': BD_COL_BID,
    'bd_col_status': BD_COL_STATUS, 'bd_col_start': BD_COL_START, 'bd_col_end': BD_COL_END, 'bd_no_change': BD_NO_CHANGE,
    'bd_save': BD_SAVE, 'bd_saved': BD_SAVED, 'bd_same': BD_SAME, 'bd_bad_date': BD_BAD_DATE, 'pick_day_label': PICK_DAY_LABEL, 'pick_day_help': PICK_DAY_HELP,
    'update_download': UPDATE_DOWNLOAD, 'update_ask': UPDATE_ASK, 'account_label': ACCOUNT_LABEL, 'account_add': ACCOUNT_ADD,
    'account_add_title': ACCOUNT_ADD_TITLE,
    'result_again': RESULT_AGAIN, 'result_sheet': RESULT_SHEET,
    'result_done': RESULT_DONE_LINE, 'result_done_boundaries': RESULT_DONE_BOUNDARIES, 'result_boundaries': RESULT_BOUNDARIES,
    'result_warnings': RESULT_WARNINGS,
    'video_label': VIDEO_LABEL, 'video_run': VIDEO_RUN, 'video_started': VIDEO_STARTED,
    'close_day': CLOSE_DAY, 'close_day_help': CLOSE_DAY_HELP,
    'pick_folder': PICK_FOLDER, 'etc_get': ETC_GET, 'etc_last': ETC_LAST,
    'ci_get': CI_GET, 'ci_last': CI_LAST, 'dates_refresh': DATES_REFRESH, 'backup_label': BACKUP_LABEL, 'backup_make': BACKUP_MAKE, 'n1_upload': N1_UPLOAD, 'iwz_log': IWZ_LOG, 'iwz_log_title': IWZ_LOG_TITLE,'n1_r_ask': N1_R_ASK, 'dates_refreshing': DATES_REFRESHING, 'dates_refreshed': DATES_REFRESHED, 'downloads_heading': DOWNLOADS_HEADING, 'dashboard_open': DASHBOARD_OPEN, 'dashboard_url': DASHBOARD_URL,
}


def download_result_title(result: dict) -> tuple[str, Tone]:
    """실패가 하나라도 있으면 '다 받았다'고 하지 않는다. 다른 파일만 있으면 받은 것 + 그대로 둔 수."""
    if result['failed']:
        return DOWNLOAD_PARTIAL, 'err'
    if result['conflicts']:
        return DOWNLOAD_KEPT.format(m=len(result['conflicts'])), 'wait'
    return DOWNLOAD_DONE, 'ok'


def download_summary(result: dict) -> str:
    return (f"{result['got']}개 · {_mb(result['bytes'])} MB 받음 · 이미 있음 {result['skipped']}"
            f" · 다른 파일이라 안 받음 {len(result['conflicts'])} · 실패 {len(result['failed'])}")


def not_on_drive_line(n: int) -> str:
    return f'Drive에서 안 받은 파일 {n}개'

_WEEKDAYS = '월화수목금토일'

Tone = Literal['muted', 'busy', 'wait', 'ok', 'err']
Phase = Literal['idle', 'staging', 'uploading']


@dataclass
class StatusView:
    tone: Tone
    title: str
    detail: str
    primary: str | None
    secondary: str | None
    primary_enabled: bool
    secondary_enabled: bool
    progress: tuple[int, int] | None = None


def missing_line(kinds: list[str]) -> str | None:
    if not kinds:
        return None
    if 'Link' in kinds:  # 37차: 링크가 없으면 아무것도 올리지 않는다
        return LINK_REQUIRED
    labels = ', '.join(KIND_LABELS[k] for k in kinds)
    return f'{labels} 파일이 없습니다. 그래도 올릴 수 있습니다.'


def day_label(day: str) -> str:
    d = datetime.datetime.strptime(day, '%Y%m%d')
    return f'{d.month}월 {d.day}일 {_WEEKDAYS[d.weekday()]}요일'


def past_day_label(day: str) -> str:
    """보이는 job이 오늘 것이 아닐 때 날짜 줄."""
    d = datetime.datetime.strptime(day, '%Y%m%d')
    return f'{d.month}월 {d.day}일 업로드'


def failed_aside_line(day: str) -> str:
    d = datetime.datetime.strptime(day, '%Y%m%d')
    return f'지난 업로드({d.month}월 {d.day}일) 실패분은 따로 보관했습니다. 관리자에게 알려 주세요.'


def count_label(n: int) -> str:
    return f'{n}개' if n else '없음'


def progress_label(done: int, total: int) -> str:
    return f'{done} / {total}개'


def _mb(total_bytes: int) -> str:
    mb = total_bytes / 1_048_576
    return f'{mb:.1f}' if mb < 10 else f'{mb:.0f}'


def _start() -> StatusView:
    return StatusView(tone='muted', title='아직 안 올렸습니다', detail='버튼을 누르면 오늘 파일을 올립니다.',
                       primary=_PRIMARY, secondary=_SECONDARY, primary_enabled=True, secondary_enabled=True)


def _waiting(tone: Tone, title: str, detail: str, primary: str = RETRY_NOW) -> StatusView:
    """준비 중/offline/server_wait/quota가 공유하는 모양: secondary는 보이지만 못 누른다. primary는 누를 수 있다(18차)."""
    return StatusView(tone=tone, title=title, detail=detail, primary=primary, secondary=_SECONDARY,
                       primary_enabled=True, secondary_enabled=False)


def _done_row(done: dict) -> StatusView:
    if done.get('skipped'):
        return StatusView(tone='ok', title='오늘은 조사DB 없음으로 알렸습니다',
                           detail='잘못 눌렀다면 아래 조사DB 수정을 눌러 주세요.', primary=EDIT, secondary=None,
                           primary_enabled=True, secondary_enabled=False)
    detail = f"파일 {done['files']}개, {_mb(done['bytes'])} MB를 올렸습니다."
    return StatusView(tone='ok', title='오늘 업로드를 마쳤습니다', detail=detail, primary=EDIT,
                       secondary=None, primary_enabled=True, secondary_enabled=False)


def failed_view(edit_limit: bool = False, unskipped: bool = False) -> StatusView:
    """job.state == 'failed'의 행. 화면은 작업 스레드가 예기치 못한 오류로 멈췄을 때도 이 행을 보여 준다.
    48차: unskipped = 그날 '없음'을 지운 뒤 실패 → 제목을 UNSKIPPED_FAILED로(그날이 미제출이 됐다는 것을 알린다)."""
    title = UNSKIPPED_FAILED if unskipped else EDIT_LIMIT if edit_limit else '업로드에 실패했습니다'
    return StatusView(tone='err', title=title, detail='관리자에게 연락해 주세요.',
                      primary='다시 시도', secondary=_SECONDARY, primary_enabled=True, secondary_enabled=False)


# job.state -> (tone, title, detail)
_WAITING_ROWS = {
    'offline': ('wait', '업로드 대기 중 (인터넷 연결 안 됨)',
                '인터넷이 연결되면 자동으로 올립니다. 창을 닫아도 됩니다.'),
    'server_wait': ('wait', '업로드 대기 중', '잠시 뒤 자동으로 다시 올립니다. 창을 닫아도 됩니다.'),
    'quota': ('wait', '업로드 대기 중 (Drive 용량 부족)',
              '관리자가 정리하면 자동으로 올립니다. 창을 닫아도 됩니다.'),
    'update': ('wait', UPDATE_REQUIRED_TITLE, UPDATE_REQUIRED_DETAIL),
}


def status_view(job: Job | None, done: dict | None, phase: Phase = 'idle') -> StatusView:
    if phase == 'staging':
        return _waiting('busy', '파일을 준비하고 있습니다', '잠시만 기다려 주세요.', _PRIMARY)

    if phase == 'uploading':
        total = len(job.files) if job else 0
        done_count = sum(1 for f in job.files if f.done) if job else 0
        return StatusView(tone='busy', title='올리는 중입니다', detail='창을 닫아도 계속 올립니다.',
                           primary=_PRIMARY, secondary=_SECONDARY, primary_enabled=True,
                           secondary_enabled=False, progress=(done_count, total))

    if job is not None:
        if job.state in _WAITING_ROWS:
            return _waiting(*_WAITING_ROWS[job.state])
        if job.state == 'failed':
            return failed_view(job.edit_limit is True, job.unskipped is True)
        if job.state == 'auth':
            return StatusView(tone='err', title='업로드가 멈췄습니다',
                              detail=AUTH_DETAIL,
                              primary=RELOGIN, secondary=_SECONDARY, primary_enabled=True,
                              secondary_enabled=False)
        return _start()  # pending인데 돌고 있는 건 없음(idle) → 처음과 같은 화면 (R-b)

    return _done_row(done) if done is not None else _start()


def _km(m) -> str:
    return f'{(m or 0) / 1000:.1f} km'


def _hm(iso: str | None) -> str:
    """서버 시각(ISO, UTC) → 이 PC 시각 HH:MM. 모양이 틀리면 빈 글자."""
    try:
        return datetime.datetime.fromisoformat(iso).astimezone().strftime('%H:%M')
    except (TypeError, ValueError):
        return ''


def result_view(data: dict | None, polling: bool, timed_out: bool, error: bool) -> dict:
    """113차: 중개 함수 my_day_result(app_my_day_result) → 화면 "오늘 계산 결과" 칸에 그대로 쓸 글자들."""
    run = (data or {}).get('run')
    covers = bool((data or {}).get('covers_upload'))
    finished = run is not None and run.get('status') in ('ok', 'failed', 'skipped') and run.get('finished_at')
    # 178차 ready = 올린 뒤 끝난 계산(또는 올린 것 없이 본 날) — [수동 완료 처리]는 이때만 현황을 보인다
    ready = bool(not error and data is not None and finished and (covers or not data.get('submitted_at')))
    if error:
        status, tone = RESULT_FAILED, 'err'
    elif data is None:
        status, tone = RESULT_WAITING, 'busy'
    elif ready:
        hm = _hm(run.get('finished_at'))
        status, tone = {'ok': (RESULT_DONE.format(hm=hm), 'ok'), 'failed': (RESULT_RUN_FAILED.format(hm=hm), 'err'),
                        'skipped': (RESULT_SKIPPED.format(hm=hm), 'muted')}[run['status']]
    elif timed_out:
        status, tone = RESULT_TIMEOUT, 'wait'
    elif run is None and not polling:
        status, tone = RESULT_NO_RUN, 'muted'
    else:
        status, tone = (RESULT_QUEUED if run is not None and run.get('status') == 'queued' else RESULT_RUNNING), 'busy'
    km, done = (data or {}).get('km'), (data or {}).get('done')
    return {
        'title': RESULT_TITLE, 'km_label': RESULT_KM, 'status': status, 'tone': tone, 'polling': polling, 'ready': ready,
        'again': not polling,  # [결과 다시 보기]는 묻기가 멈춘 뒤에만
        'km': f"{km['km']:.1f} km" if km else RESULT_NONE, 'sheet': bool(km) and km.get('source') == '시트',
        'done': (f"골목 {_km(done.get('alley_m'))} · 메인 {_km(done.get('main_m'))} · RK4 {_km(done.get('rk4_m'))}"
                 if done else RESULT_NONE),
        'done_boundaries': f"{done.get('done_boundaries') or 0}개" if done else RESULT_NONE,
        'boundaries': [{'bid': b.get('bid', ''),
                        'change': (f"{b['prev_status']} → {b.get('status')}" if b.get('prev_status') and b.get('prev_status') != b.get('status')
                                   else b.get('status') or ''),
                        'links': f"+{b.get('links') or 0}링크"} for b in (data or {}).get('boundaries') or []],
        'warnings': list((data or {}).get('warnings') or []),
    }
