import json
import os

from scripts import make_web_fixtures as mwf


def test_expected_matches_engine():
    """커밋된 fixtures/expected.json = 지금 엔진으로 다시 계산한 값 (엔진이 바뀌면 깨짐 → 스크립트 재실행)."""
    with open(os.path.join(mwf.OUT, 'expected.json'), encoding='utf-8') as fh:
        committed = json.load(fh)
    assert committed == mwf.compute_expected(mwf.OUT)
    # 고정 기대값 몇 개는 손으로도 박아 둔다 (식 자체가 틀어져도 잡히게)
    assert committed['link_lengths_m'] == [123, 57, 999, 13, 300, 45, 79, 1500, 8001, 0]
    # 47차 골목 4~9·길이 2/3: 링크 0(RK3) 빠짐, 4(RK8) 포함. 51차: LINK_K 4·5인 5·6(RK4)도 포함
    assert committed['match']['ZD_001'] == {'length_m': 481.0, 'count': 4, 'links': [1, 4, 5, 6]}
    # 8(RK3) 빠짐, 9는 처음·끝 점은 ring 안이지만 길이 대부분이 밖 → 빠짐
    assert committed['match']['ZD_002'] == {'length_m': 1500.0, 'count': 1, 'links': [7]}
    assert committed['mesh']['Jeddah']['links'] == [1, 2, 4, 5, 6]  # 2는 끝점 하나가 밖이어도 길이 0.7이 칸 안
    assert committed['txt']['ZD_001'] == {'offsets': [0, 1, 3], 'length_m': 193.0}
