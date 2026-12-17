"""조사자 설정 저장/복원. token은 DPAPI로 암호화해 token_dpapi(base64)로만 디스크에 남긴다 — 평문 token은
절대 쓰지 않는다(S4). 복호 실패(다른 PC·다른 계정의 config, 손상된 블롭)는 token=None으로 재입력을 유도한다.
JSON이 깨졌거나 dict가 아니면 store처럼 .broken으로 옮기고 빈 설정으로 본다(처음 설정 화면이 뜬다).
110차: 이 PC에 로그인한 조사자 여럿을 accounts = {이름: token}으로 기억한다(디스크엔 accounts_dpapi, 각각 DPAPI).
name/token은 그중 '지금 고른 조사자'(마지막에 고른 사람) — 나머지 코드는 예전처럼 이 둘만 본다. 옛 config(name+token_dpapi만)는
그 한 사람이 accounts가 되고 고른 사람이 된다. legacy_name = 업그레이드 전 이름(이름 없는 옛 완료 기록의 주인, history)."""
from __future__ import annotations

import base64
import binascii
import json
import os

from uploader.dpapi import protect, unprotect
from uploader.jsonio import write_json_atomic

CONFIG_FILENAME = 'config.json'
_ALLOWED_KEYS = ('name', 'romio', 'rst_dir', 'explorer_dir', 'download_root', 'legacy_name', 'video_dir', 'notice_seen',
                 'video_db_dir',  # 149차 notice_seen = 닫은 공지 id, 152차 video_db_dir = [영상조사DB] 폴더
                 'etc_last', 'ci_last', 'morning_got',  # 180차: 최종 날짜(켜자마자 보이게)·아침 6시 자동 받기 {day, etc, ci}
                 'etc_mark',  # 182차: 마지막으로 본 ETC 병합 '날|끝난 시각' — 바뀌면 etc.db 자동 받기
                 'iwizard_seen',  # 12-08: 닫은 iWizard 완료 알림 요청 id
                 'etc_safe_fp',  # 12-09: 자동으로 덮어써도 되는 etc.db 지문들(받은 직후·업로드에 담긴 때) '크기:mtime_ns'
                 'backup_dir',  # 12-09: 영상 백업 경로([백업 폴더 생성하기] → 그 아래 {날}_{이름})
                 'n1_fail', 'iwizard_exe',
                 'n1_started',  # 12-17 점검: iWizard N1 업로드를 켠 날 {YYYYMMDD: 요청 번호} — 끝 기록 없이 남으면 다음에 _R{n}
                 'pc_jobs',  # 12-16 텔레그램 PC로 받기 — false면 이 PC는 안 가져감(없으면 켜짐)
                 'vdb_city',  # 12-17 영상조사DB [도시] — 마지막 고른 {id, name}
                 'n1_worker')  # 12-16: 「이 PC에서 N1 요청 받기」(요청이 있을 때만 — 자동 업로드 아님)  # 12-09 [N1 업로드]: 날마다 실패 횟수 {YYYYMMDD: n}(업로드명 _R{n}) · iWizard.exe 경로


def load(state_dir: str) -> dict:
    path = os.path.join(state_dir, CONFIG_FILENAME)
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding='utf-8') as f:
            cfg = json.load(f)
    except (ValueError, OSError):  # JSONDecodeError·UnicodeDecodeError · 12-17 점검: 못 읽음(잠김 등)도 — 예전엔 업로더가 말없이 안 켜짐
        cfg = None
    if not isinstance(cfg, dict):
        _set_aside(path)
        return {'_reset': True}  # __main__이 '다시 로그인' 안내(save는 이 키를 안 쓴다)
    token_dpapi = cfg.pop('token_dpapi', None)
    cfg['token'] = _decrypt(token_dpapi) if token_dpapi else None
    blobs = cfg.pop('accounts_dpapi', None)
    if blobs is None and isinstance(cfg.get('name'), str):  # 옛 config: 지금 이름이 옛 완료 기록의 주인
        cfg.setdefault('legacy_name', cfg['name'])
    accounts = {n: _decrypt(b) for n, b in blobs.items() if isinstance(n, str)} if isinstance(blobs, dict) else {}
    if isinstance(cfg.get('name'), str):
        accounts[cfg['name']] = cfg['token']  # 고른 사람은 token_dpapi가 기준
    cfg['accounts'] = {n: t for n, t in accounts.items() if t}  # 못 푼 것(다른 PC 등)은 버린다 — 다시 로그인하면 다시 생긴다
    return cfg


def _set_aside(path: str) -> None:
    """깨진 설정을 .broken, .broken1, … 으로 남긴다(앞서 남긴 것을 덮지 않게). 못 옮겨도 시작은 한다."""
    for i in range(100):
        dest = path + '.broken' + (str(i) if i else '')
        if not os.path.exists(dest):
            try:
                os.replace(path, dest)
            except OSError:
                pass
            return


def _decrypt(token_dpapi: str) -> str | None:
    try:
        return unprotect(base64.b64decode(token_dpapi, validate=True)).decode('utf-8')
    except (OSError, binascii.Error, ValueError, TypeError):  # TypeError: 문자열이 아닌 값
        return None


def _encrypt(token: str) -> str:
    return base64.b64encode(protect(token.encode('utf-8'))).decode('ascii')


def save(state_dir: str, cfg: dict) -> None:
    out = {k: cfg[k] for k in _ALLOWED_KEYS if k in cfg}
    if cfg.get('token'):
        out['token_dpapi'] = _encrypt(cfg['token'])  # 옛 버전(v24)으로 되돌려도 고른 사람은 그대로 쓴다
    accounts = {**(cfg.get('accounts') or {}), **({cfg['name']: cfg['token']} if cfg.get('name') and cfg.get('token') else {})}
    out['accounts_dpapi'] = {n: _encrypt(t) for n, t in accounts.items() if t}

    write_json_atomic(os.path.join(state_dir, CONFIG_FILENAME), out)
