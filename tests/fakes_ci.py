"""ci.compute 테스트용 메모리 Drive·Supabase. 실제 Drive/Supabase는 절대 안 부른다."""
from __future__ import annotations

import hashlib
import json
import re

from ci.supa import Supa, SupaError, dumps


class FakeDrive:
    """경로 튜플 → 바이트. 폴더 id = 경로를 '/'로 이은 것(루트 = 'root')."""

    def __init__(self):
        self.files: dict[tuple, bytes] = {}
        self.folders: set[tuple] = set()
        self.uploads: list[tuple] = []

    @staticmethod
    def _path(fid: str) -> tuple:
        return () if fid == 'root' else tuple(fid.split('/'))

    def put(self, path: list[str], data: bytes | str) -> None:
        self.files[tuple(path)] = data.encode() if isinstance(data, str) else data
        for k in range(1, len(path)):
            self.folders.add(tuple(path[:k]))

    def children(self, fid: str) -> dict[str, dict]:
        p = self._path(fid)
        out = {}
        for f in sorted(self.folders):
            if len(f) == len(p) + 1 and f[:len(p)] == p:
                out[f[-1]] = {'id': '/'.join(f), 'name': f[-1], 'md5': '', 'folder': True}
        for f, data in sorted(self.files.items()):
            if len(f) == len(p) + 1 and f[:len(p)] == p:
                out[f[-1]] = {'id': '/'.join(f), 'name': f[-1], 'md5': hashlib.md5(data).hexdigest(), 'folder': False}
        return out

    def tree(self, fid: str) -> dict[str, dict]:
        out = {}
        for name, f in self.children(fid).items():
            if f['folder']:
                out.update({f'{name}/{k}': v for k, v in self.tree(f['id']).items()})
            else:
                out[name] = f
        return out

    def find_path(self, names: list[str]) -> str | None:
        return '/'.join(names) if tuple(names) in self.folders else None

    def find_folders(self, name: str, parents: list[str] | None = None) -> list[str]:
        return ['/'.join(f) for f in sorted(self.folders)
                if f[-1] == name and (parents is None or ('/'.join(f[:-1]) or 'root') in parents)]

    def find_folders_any(self, name: str) -> list[tuple[str, str]]:
        return [('/'.join(f), '/'.join(f[:-1]) or 'root') for f in sorted(self.folders) if f[-1] == name]

    def visible(self, fid: str) -> bool:
        return fid == 'root' or tuple(fid.split('/')) in self.folders

    def create_folder(self, parent: str, name: str) -> str:
        return self.ensure_path([*self._path(parent), name])

    def ensure_path(self, names: list[str]) -> str:
        for k in range(1, len(names) + 1):
            self.folders.add(tuple(names[:k]))
        return '/'.join(names)

    def download(self, f: dict, dest: str) -> None:
        with open(dest, 'wb') as out:
            out.write(self.files[self._path(f['id'])])

    def get_text(self, f: dict) -> str:
        return self.files[self._path(f['id'])].decode()

    def upload(self, parent: str, name: str, path: str) -> str:
        with open(path, 'rb') as f:
            self.files[(*self._path(parent), name)] = f.read()
        self.uploads.append((*self._path(parent), name))
        return '/'.join((*self._path(parent), name))


DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')


def _bad(ok: bool) -> None:
    if not ok:
        raise SupaError('supabase compute_record 400 bad_request')


def _num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _str_or_none(v) -> bool:
    return v is None or isinstance(v, str)


def _check_record(p_day, p_rows, p_daily, p_counted) -> None:
    """20261105000250 compute_record의 모양 검사 그대로 — 어긋나면 bad_request (Python↔SQL 계약)."""
    _bad(isinstance(p_day, str) and bool(DATE_RE.match(p_day)))
    _bad(all(isinstance(x, list) for x in (p_rows, p_daily, p_counted)))
    for r in p_rows:
        _bad(isinstance(r, dict) and isinstance(r.get('bid'), str) and isinstance(r.get('status'), str)
             and _num(r.get('done_m')) and _num(r.get('done_rk4_m'))
             and _str_or_none(r.get('start')) and _str_or_none(r.get('end')))
        _bad(all(r.get(k) is None or DATE_RE.match(r[k]) for k in ('start', 'end')))
        _bad(r['status'] in ('진행예정', '진행중', '완료') and r['done_m'] >= 0
             and 0 <= r['done_rk4_m'] <= r['done_m'] + 1e-6)
    for d in p_daily:
        # 37차: km null = 주행 기록 없음('done' 몫만 받은 사람), main_m·rk4_m·alley_m = 없거나 0 이상 숫자
        _bad(isinstance(d, dict) and isinstance(d.get('name'), str)
             and all(_num(d.get(k)) for k in ('done_m', 'done_boundaries'))
             and (d.get('km') is None or _num(d['km']))
             and all(d.get(k) is None or _num(d[k]) for k in ('main_m', 'rk4_m', 'alley_m')))
        _bad(d['done_boundaries'] == int(d['done_boundaries'])
             and min(d['km'] or 0, d['done_m'], d['done_boundaries'],
                     *(d.get(k) or 0 for k in ('main_m', 'rk4_m', 'alley_m'))) >= 0)
    for c in p_counted:
        _bad(isinstance(c, dict) and isinstance(c.get('kind'), str) and _num(c.get('link_idx'))
             and isinstance(c.get('bid'), str) and _str_or_none(c.get('name')) and isinstance(c.get('reason'), str))
        _bad(c['kind'] in ('alley', 'main') and c['reason'] in ('rst', 'gps', 'done', 'migrate')
             and c['link_idx'] == int(c['link_idx']))


class FakeSupa:
    """compute_* RPC의 메모리 흉내 — compute_record는 그날 센 링크를 지우고 다시(처음 센 날이 이김)."""

    def __init__(self, cities: list[dict]):
        self.cities = cities
        self.runs: dict[int, dict] = {}
        self.counted: dict[tuple, dict] = {}  # (city, kind, link) → {bid, first_day, name, reason}
        self.rows: dict[tuple, dict] = {}
        self.daily: dict[tuple, dict] = {}
        self.records: list[dict] = []
        self.fail_record: set[int] = set()
        self.clock = 0  # 가짜 시각 — run의 requested_at, 테스트가 바운더리 'manual_at'(완료 행동 시각)에 쓴다
        self.sheet_only: list[int] = []
        self.sheet_tabs: dict[str, str] = {}  # sheet_write_context tabs(도시 id 문자열 → 탭)
        # 47차 I4 settings 'alley_rule_v2' — None이면 모든 도시가 이미 새 규칙(예전 테스트는 그대로), dict면 도시 id → 첫 날
        self.alley_rule: dict[int, str] | None = None
        self.alley_rule_v3: dict[int, str] | None = None  # 51차 settings 'alley_rule_v3' — 같은 뜻(LINK_K 규칙 첫 실행)
        self.rebuild: dict[tuple[int, str], set[str]] = {}  # 12-19 compute_rebuild — (도시, 날) → 다시 쌓을 바운더리

    def now(self) -> int:
        self.clock += 1
        return self.clock

    def rpc(self, name: str, params: dict):
        p = json.loads(dumps(params))  # 진짜 클라이언트와 같은 직렬화(numpy 값 포함)
        return getattr(self, name)(**p)

    def compute_web_links_synced(self, p_city):  # 100차 20261115000100 — 웹 링크 SHP를 KSA로 덮은 도시
        self.web_links_synced = [*getattr(self, 'web_links_synced', []), p_city]

    def compute_sheet_km(self, p_city, p_day):  # 106차 20261124000200 — [시트 가져오기]로 넣은 그날 km {조사자: km}
        return getattr(self, 'sheet_km', {}).get((p_city, p_day), {})

    def compute_snapshot_day(self, p_city, p_day, p_bids=None):  # 101차 20261116000100 — 그 날 계산이 기록한 바운더리만 찍기
        self.snapshots = [*getattr(self, 'snapshots', []), (p_city, p_day)]
        self.snapshot_bids = p_bids
        return 0

    def compute_rebuild_bids(self, p_city, p_day):  # 12-19 20261219000300
        return sorted(self.rebuild.get((p_city, p_day), ()))

    def compute_rebuild_done(self, p_city, p_day, p_bids):
        left = self.rebuild.get((p_city, p_day), set()) - set(p_bids)
        if left:
            self.rebuild[(p_city, p_day)] = left
        else:
            self.rebuild.pop((p_city, p_day), None)
        return 0

    def api_webhooks_for(self, p_event):  # 10차 웹훅 — 테스트 세계엔 받는 곳이 없다(tests/test_ci_webhook.py가 따로)
        return []

    def compute_run_start(self, p_day, p_reason, p_by):
        if p_reason not in ('all_done', 'deadline', 'manual', 'late', 'late_manual'):  # 20261105001100
            raise SupaError('supabase compute_run_start 400 bad_request')
        rid = len(self.runs) + 1
        self.runs[rid] = {'day': p_day, 'reason': p_reason, 'status': 'queued', 'warnings': [], 'error': None,
                          'requested_at': self.now()}
        return rid

    def compute_run_finish(self, p_run, p_status, p_warnings, p_error):
        r = self.runs[p_run]
        if r['status'] not in ('queued', 'running'):
            raise SupaError('supabase compute_run_finish 400 stale')
        r.update(status=p_status, warnings=p_warnings, error=p_error)

    def _frozen(self, city_id) -> set[str]:
        """compute_record의 v_frozen — 여기선 테스트가 바운더리 'frozen'으로 정한다(보이는 상태 판정은 DB 테스트 몫)."""
        return {b['bid'] for c in self.cities if c['id'] == city_id for b in c['boundaries'] if b.get('frozen')}

    def sheet_only_city_ids(self):
        return self.sheet_only

    def compute_alley_rule_done(self):  # {도시 id 문자열: 첫 날} — None이면 모든 도시가 오래전에 끝남
        return {str(c['id']): '2000-01-01' for c in self.cities} if self.alley_rule is None else {str(k): v for k, v in self.alley_rule.items()}

    def compute_alley_rule_mark(self, p_city, p_day):
        if self.alley_rule is None:
            self.alley_rule = {}
        self.alley_rule.setdefault(p_city, p_day)

    def compute_alley_rule_v3_done(self):
        return {str(c['id']): '2000-01-01' for c in self.cities} if self.alley_rule_v3 is None else {str(k): v for k, v in self.alley_rule_v3.items()}

    def compute_alley_rule_v3_mark(self, p_city, p_day):
        if self.alley_rule_v3 is None:
            self.alley_rule_v3 = {}
        self.alley_rule_v3.setdefault(p_city, p_day)

    def sheet_write_context(self):
        return {'tabs': self.sheet_tabs, 'users': sorted({c.get('assignee') for c in self.cities for c in c['boundaries']} - {None})}

    def compute_targets(self, p_day):
        return {'cities': self.cities, 'submissions': [],
                'frozen_counted': [{'city_id': c, 'kind': k, 'link_idx': i, 'bid': v['bid'], 'name': v['name']}
                                   for (c, k, i), v in sorted(self.counted.items())
                                   if v['first_day'] == p_day and v['bid'] in self._frozen(c)],
                'counted': [{'city_id': c, 'kind': k, 'link_idx': i, 'bid': v['bid'], 'first_day': v['first_day'],
                             'reason': v['reason']}
                            for (c, k, i), v in sorted(self.counted.items()) if v['first_day'] != p_day]}

    def compute_record(self, p_run, p_city, p_day, p_rows, p_daily, p_counted, p_rk4=None):
        assert p_run in self.runs
        _check_record(p_day, p_rows, p_daily, p_counted)
        # 49차: p_rk4 = {bid: 배정 RK4 길이 합} — 없으면(옛 러너) 그대로, 있으면 0 이상 숫자만
        _bad(p_rk4 is None or (isinstance(p_rk4, dict) and all(isinstance(k, str) and _num(v) and v >= 0 for k, v in p_rk4.items())))
        if p_city in self.fail_record:
            raise SupaError('supabase compute_record 400 bad_request')
        self.records.append({'city': p_city, 'day': p_day, 'rows': p_rows, 'daily': p_daily, 'counted': p_counted, 'rk4': p_rk4})
        for r in p_rows:
            self.rows[(p_city, r['bid'])] = r
        for k in [k for k in self.daily if k[:2] == (p_city, p_day)]:
            del self.daily[k]
        for d in p_daily:
            self.daily[(p_city, p_day, d['name'])] = d
        frozen = self._frozen(p_city)
        for k in [k for k, v in self.counted.items()
                  if k[0] == p_city and v['first_day'] == p_day and v['bid'] not in frozen]:
            del self.counted[k]
        # 기록 성공 = 같은 트랜잭션에서 처리 표시. run 요청 뒤의 완료 행동(manual_at)은 표시 안 함.
        req = self.runs[p_run].get('requested_at', 0)
        for b in next(c for c in self.cities if c['id'] == p_city)['boundaries']:
            if b.get('manual_done') and b.get('manual_day') == p_day and b.get('manual_at', 0) <= req:
                b['manual_rk4_day'] = p_day
        n = 0
        for c in p_counted:
            key = (p_city, c['kind'], c['link_idx'])
            if c['bid'] not in frozen and key not in self.counted:
                self.counted[key] = {'bid': c['bid'], 'first_day': p_day, 'name': c['name'], 'reason': c['reason']}
                n += 1
        return {'rows': len(p_rows), 'daily': len(p_daily), 'counted': n, 'unknown_bids': [], 'unknown_names': [],
                'warnings': []}

    def compute_field_check(self, p_city, p_day, p_bids):
        """37차 compute_field_check 흉내 — 현장 조사자 바운더리(field)의 [현장 완료]를 '자동'으로(사람이 끈 것·이미 된 것은 그대로)."""
        n = 0
        for b in next(c for c in self.cities if c['id'] == p_city)['boundaries']:
            if b['bid'] in p_bids and b.get('field') and not b.get('field_done') and not b.get('field_off'):
                b.update(field_done=True, field_done_by='자동', field_done_day=p_day)
                n += 1
        return n

    def compute_ok_days(self, p_after, p_until):
        return sorted({r['day'] for r in self.runs.values()
                       if r['status'] in ('ok', 'failed') and p_after < r['day'] <= p_until})

    def compute_late_manual_days(self, p_after, p_until):
        """20261105001100 흉내 — 사람 완료일(manual_day)이 아직 처리 표시(manual_rk4_day)와 다른 바운더리."""
        return sorted(({'day': b['manual_day'], 'city_id': c['id'], 'bid': b['bid']}
                       for c in self.cities for b in c['boundaries']
                       if b.get('manual_done') and p_after <= b['manual_day'] < p_until
                       and b.get('manual_rk4_day') != b['manual_day']),
                      key=lambda x: (x['day'], x['city_id'], x['bid']))

    def compute_late_manual_skip(self, p_city, p_bid, p_day):
        for c in self.cities:
            for b in c['boundaries']:
                if c['id'] == p_city and b['bid'] == p_bid and b.get('manual_done') and b.get('manual_day') == p_day:
                    b['manual_rk4_day'] = p_day
                    return 1
        return 0

    def compute_queued_runs(self):
        return [{'id': i, 'day': r['day'], 'reason': r['reason']} for i, r in sorted(self.runs.items())
                if r['status'] == 'queued']

    def compute_day_ok(self, p_day):
        return any(r['day'] == p_day and r['status'] == 'ok' for r in self.runs.values())

    def compute_city_boundaries(self, p_city):
        """v_boundaries 흉내 — 계산이 쓴 상태·날짜(사람 값 겨루기는 DB 테스트 몫)."""
        c = next(c for c in self.cities if c['id'] == p_city)
        out = []
        for b in c['boundaries']:
            r = self.rows.get((p_city, b['bid']), {})
            out.append({'bid': b['bid'], 'kind': b['kind'], 'assignee': b.get('assignee'), 'length_m': b['length_m'],
                        'status': r.get('status', '진행예정'), 'start_date': r.get('start'), 'end_date': r.get('end')})
        return out

    ok_days = Supa.ok_days  # 진짜 클라이언트 메서드 그대로(rpc만 부른다)
    boundaries = Supa.boundaries
    day_ok = Supa.day_ok
    queued_runs = Supa.queued_runs
    late_manual = Supa.late_manual
