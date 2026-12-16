"""12-09 조사도우미 [Complete] — rst 상태 세기·최근 바운더리·전부 끄기(백업 먼저)."""
import os
import struct

import pytest

from uploader import explorer_tool as EX


def rst(path, states):
    path.write_bytes(b''.join(struct.pack('<IIddII', i, 0, 39.0, 21.0, s, 32760) for i, s in enumerate(states)))


def test_counts_recent_and_complete(tmp_path):
    a = tmp_path / 'ZD_001.txt.rst'
    b = tmp_path / 'ZD_002.txt.rst'
    rst(a, [2, 0, 0, 2])
    rst(b, [2, 2])
    (tmp_path / 'ZD_001.txt').write_text('x')
    (tmp_path / 'ZD_002.txt').write_text('x')
    rst(tmp_path / 'ZD_003.txt.rst', [0])  # 짝 .txt 없음 — 뺀다
    os.utime(b, (1, 1))
    assert EX.rst_counts(a) == (4, 2)
    areas = EX.recent_areas(tmp_path)
    assert [x['name'] for x in areas] == ['ZD_001', 'ZD_002'] and areas[0]['remained'] == 2
    before_bytes = a.read_bytes()
    total, before, backup = EX.complete_rst(a)
    assert (total, before) == (4, 2) and EX.rst_counts(a) == (4, 0)
    assert backup.read_bytes() == before_bytes and backup.parent.name == EX.BACKUP_DIR
    # 상태 칸만 바뀌고 링크 번호·좌표는 그대로
    assert [struct.unpack_from('<I', a.read_bytes(), i)[0] for i in range(0, 128, 32)] == [0, 1, 2, 3]


def test_undo_restores_latest_backup_then_older(tmp_path, monkeypatch):
    """[Undo]: 가장 최근 [Complete] 백업으로 되돌리고 그 백업은 지운다 — 다음 [Undo]는 그 전 백업."""
    a = tmp_path / 'ZD_001.txt.rst'
    (tmp_path / 'ZD_001.txt').write_text('x')
    rst(a, [0, 0, 2])
    first = a.read_bytes()
    stamps = iter(['20261209_100000', '20261209_110000'])

    class FakeNow:
        @staticmethod
        def now():
            class T:
                def __format__(self, _spec):
                    return next(stamps)
            return T()
    monkeypatch.setattr(EX, 'datetime', FakeNow)
    EX.complete_rst(a)  # 백업 1 = [0,0,2]
    rst(a, [2, 0, 2])  # 그 뒤 하나 다시 켬
    second = a.read_bytes()
    EX.complete_rst(a)  # 백업 2 = [2,0,2]
    got = EX.backups(tmp_path)
    assert [g['name'] for g in got] == ['ZD_001'] and got[0]['when'] == '20261209_110000'
    EX.undo_rst(a, got[0]['path'])
    assert a.read_bytes() == second
    EX.undo_rst(a, EX.backups(tmp_path)[0]['path'])
    assert a.read_bytes() == first and EX.backups(tmp_path) == []


def test_match_area_by_popup_counts(tmp_path):
    """12-10: 안내 창 Total·Remained와 같은 rst — 하나면 그것, 여럿이면 열기 창 이름이 그중일 때만."""
    for name, st in (('ZD_001', [2, 0, 0]), ('ZD_002', [2, 2, 0]), ('ZD_003', [0, 2, 2]), ('ZD_004', [2, 0, 2, 2])):
        rst(tmp_path / f'{name}.txt.rst', st)
        (tmp_path / f'{name}.txt').write_text('x')
    assert EX.match_area(tmp_path, 4, 1) == 'ZD_004'
    assert EX.match_area(tmp_path, 3, 2) == 'ZD_001'
    assert EX.match_area(tmp_path, 3, 1) is None  # ZD_002·ZD_003 둘 — 이름 모름
    assert EX.match_area(tmp_path, 3, 1, 'ZD_003') == 'ZD_003'
    assert EX.match_area(tmp_path, 3, 1, 'ZD_001') is None  # 숫자가 안 맞는 이름은 안 믿는다
    assert EX.match_area(tmp_path, 9, 0) is None


def test_area_name_from_open_dialog_text():
    assert EX.area_name(r'C:\Install_KSA_Explorer\driving_area\ZD_172.txt') == 'ZD_172'
    assert EX.area_name('"ZD_009.txt"') == 'ZD_009'
    assert EX.area_name('ZD_009.txt.rst') is None and EX.area_name('') is None and EX.area_name(None) is None


def test_bad_size_refused(tmp_path):
    p = tmp_path / 'X.txt.rst'
    p.write_bytes(b'\0' * 33)
    with pytest.raises(ValueError):
        EX.complete_rst(p)
    assert p.read_bytes() == b'\0' * 33
