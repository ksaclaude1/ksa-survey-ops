"""12-15 실행기 v14 실시간 로그: 서버로 보내는 글에 주소·토큰이 가려지고, agent.log 끝부분만 들어간다."""
from ci import iwizard_agent as A


def test_live_text_redacts_and_tails(tmp_path):
    lines = [f'line {i}' for i in range(100)] + ['access_token=abc123 https://x.test/a?b=1']
    (tmp_path / 'agent.log').write_text('\n'.join(lines), encoding='utf-8')
    text = A.live_text(tmp_path, '[INFO] 업로드 시작\nBearer eyJa.eyJb.sig')
    assert '[INFO] 업로드 시작' in text
    assert 'abc123' not in text and 'https://' not in text and 'eyJa.eyJb.sig' not in text
    assert 'line 70' not in text and 'line 99' in text  # 실행기 로그는 끝 30줄만
    assert f'v{A.VERSION}' in text


def test_live_text_without_wizard_or_log(tmp_path):
    text = A.live_text(tmp_path, '')
    assert '아직 iWizard를 켜지 않았습니다' in text


def test_ping_never_raises():
    class Boom:
        def _post(self, _):
            raise OSError('net')
    A.ping(Boom(), 'w', '요청 기다리는 중')
