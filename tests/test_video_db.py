"""152·154차 업로더 [영상조사DB] 탭: 조사DB와 같은 구조 폴더 · 같은 collect · 영상 액션으로 올리기. 가짜 broker, tmp 폴더만."""
import os

import pytest

from uploader import config, video_db
from uploader.messages import VDB_DONE
from uploader.rules import load_rules
from uploader.webui import controller as ctl
from uploader.webui.controller import Busy, Controller

DAY = '20261126'


def _romio(base, files=('DB/etc.db', 'Log/20261126_a.gwl', 'Log/20261125_b.gwl', 'Link/20261126_x.link', 'DB/poi.db')):
    for rel in files:
        p = base.joinpath(*rel.split('/'))
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b'x' + rel.encode())
    return base


class Stub:
    def __init__(self):
        self.posts = []

    def _post(self, payload):
        self.posts.append(payload)
        if payload['action'] == 'video_sessions':
            return {'results': [{'rel': f['rel'], 'skip': True} for f in payload['files']]}
        return {'missing': []}


def test_is_romio(tmp_path):
    r = _romio(tmp_path / 'ROMIO')
    assert video_db.is_romio(str(r))
    only_log = tmp_path / 'R2'
    (only_log / 'Log').mkdir(parents=True)
    assert video_db.is_romio(str(only_log))  # 넷 중 하나만 있어도
    assert not video_db.is_romio(str(tmp_path / '없음')) and not video_db.is_romio('')


def test_candidates_default_latest_and_collect_selected(tmp_path):
    """12-13: Link·Log 파일·GPSLog 날짜 폴더를 고르고, 처음엔 가장 최근 날짜만. 고른 것은 날짜가 달라도 다 올라감."""
    r = _romio(tmp_path / 'ROMIO', files=(
        'DB/etc.db', 'DB/poi.db', 'Log/20261126_a.gwl', 'Log/20261125_b.gwl', 'Log/x.txt', 'Link/20261126_x.link',
        'GPSLog/20261125/GPS2026112501.txt', 'GPSLog/20261126_2/GPS2026112601.txt', 'GPSLog/20261126_2/memo.dat'))
    cands = video_db.candidates(str(r))
    assert [c['key'] for c in cands] == ['Link/20261126_x.link', 'GPSLog/20261126_2', 'GPSLog/20261125', 'Log/20261126_a.gwl',
                                         'Log/20261125_b.gwl']  # 최신 먼저, x.txt·poi.db는 후보 아님
    keys = video_db.default_keys(cands)
    assert keys == {'GPSLog/20261126_2', 'Log/20261126_a.gwl', 'Link/20261126_x.link'}
    kept, dropped = video_db.collect_sel(str(r), keys | {'Log/20261125_b.gwl', 'GPSLog/20261125'}, load_rules())
    assert [i.rel for i in kept] == ['DB/etc.db', 'Link/20261126_x.link', 'GPSLog/20261126_2/GPS2026112601.txt',
                                     'GPSLog/20261125/GPS2026112501.txt', 'Log/20261126_a.gwl', 'Log/20261125_b.gwl'] and dropped == []
    assert [i.rel for i in video_db.collect_sel(str(r), set(), load_rules())[0]] == ['DB/etc.db']  # 아무것도 안 고르면 etc.db만
    rows = video_db.cand_rows(cands, keys)
    assert [(x['key'], x['on'], x['dir']) for x in rows][1:3] == [('GPSLog/20261126_2', True, True), ('GPSLog/20261125', False, True)]
    assert all(x['size'] == '1 KB' and len(x['mtime']) == 11 for x in rows)
    assert video_db.default_keys([{'key': 'Log/a.gwl', 'day': ''}]) == set()  # 날짜 없는 이름만 있으면 아무것도 안 고름


def test_upload_db_uses_video_actions_with_label(tmp_path):
    r = _romio(tmp_path / 'ROMIO')
    stub, state = Stub(), tmp_path / 'state'
    state.mkdir()
    job, _ = video_db.upload_db(stub, str(state), DAY, '말릭1', str(r), load_rules())
    assert job.state == 'done'
    assert [(p['action'], p['day'], p['label']) for p in stub.posts] == [
        ('video_sessions', DAY, '말릭1'), ('video_complete', DAY, '말릭1')]
    assert not os.path.exists(state / 'job.json')  # 조사DB job 자리는 안 건드린다
    (tmp_path / '빈' / 'DB').mkdir(parents=True)
    assert video_db.upload_db(stub, str(state), DAY, 'x', str(tmp_path / '빈'), load_rules())[0] is None


def test_controller_video_db_upload(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    started = []
    monkeypatch.setattr(ctl.threading, 'Thread', lambda target, args, daemon: started.append((target, args)) or
                        type('T', (), {'start': lambda self: None})())
    src = _romio(tmp_path / 'vdb')
    state = tmp_path / 'state'
    state.mkdir()
    config.save(str(state), {'name': '관리자', 'token': 't'})
    stub = Stub()
    c = Controller(str(state), lambda tok: stub, lambda: DAY)
    try:
        c.video_db_upload(str(src))  # 칸에 쓴 경로 → 저장
        assert c.state()['vdb']['busy'] is True
        with pytest.raises(Busy):
            c.video_db_upload()
        target, args = next(t for t in started if t[0] == c._vdb_work)
        target(*args)
        v = c.state()['vdb']
        assert v['dir'] == str(src) and v['busy'] is False
        assert [(r['day'], r['label'], r['files'], r['status']) for r in v['rows']] == [('2026-11-26', '관리자', '3개', VDB_DONE)]
        # 12-13: 고르기 목록 — 처음엔 최신 날짜(11-26)만 체크, etc.db는 늘
        row = v['rows'][0]
        assert [(x['key'], x['on']) for x in row['cands']] == [
            ('Link/20261126_x.link', True), ('Log/20261126_a.gwl', True), ('Log/20261125_b.gwl', False)]
        assert row['etc'] is True and row['dropped'] == []
        assert [f['rel'] for f in stub.posts[0]['files']] == ['DB/etc.db', 'Link/20261126_x.link', 'Log/20261126_a.gwl']
        c.vdb_toggle('Log/20261125_b.gwl')  # 지난 날 파일도 체크 → 개수에 들어감
        c.vdb_toggle('없는/것')  # 후보 아닌 것은 무시
        assert c.state()['vdb']['rows'][0]['files'] == '4개'
        c.vdb_toggle('Log/20261125_b.gwl')
        assert c.state()['vdb']['rows'][0]['files'] == '3개'
        # 12-13 영상 탭 자기 조사자·날짜 — 조사DB 탭 날짜(pick)와 따로, 400일 전까지
        v = c.state()['vdb']
        assert v['day'] == DAY and v['days'] == ['2026-11-26', '2026-11-25'] and v['label'] == '관리자' and v['names'] == ['관리자']
        c.vdb_set(label='말릭1', day='20260101')  # 14일 넘게 전도 됨
        v = c.state()['vdb']
        assert (v['day'], v['label'], v['rows'][0]['day'], v['rows'][0]['label']) == ('20260101', '말릭1', '2026-01-01', '말릭1')
        assert c.state()['day'] == DAY  # 조사DB 탭 날짜는 그대로
        for bad in ({'day': '20261127'}, {'day': '20241101'}, {'day': '2026-1-1'}, {'label': 'a/b'}, {'label': ' '}, {'label': 'x(y)'}):
            with pytest.raises(ctl.UserError):
                c.vdb_set(**bad)
        assert config.load(str(state)).get('video_db_dir') == str(src)  # 다시 켜도 남는다
        assert stub.posts[0]['label'] == '관리자'  # 등록할 조사자 이름으로
    finally:
        c.close()
