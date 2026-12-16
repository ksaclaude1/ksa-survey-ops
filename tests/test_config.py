import base64
import json

from uploader import config


def test_config_file_has_no_plaintext_token(tmp_path):
    config.save(str(tmp_path), {'token': 'my-secret-token', 'name': '배준호'})

    raw = (tmp_path / 'config.json').read_bytes()
    assert b'my-secret-token' not in raw
    assert b'token_dpapi' in raw

    loaded = config.load(str(tmp_path))
    assert loaded['token'] == 'my-secret-token'
    assert loaded['name'] == '배준호'


def test_config_bad_blob_gives_none(tmp_path):
    path = tmp_path / 'config.json'

    path.write_text(json.dumps({'token_dpapi': 'not-valid-base64!!'}), encoding='utf-8')
    assert config.load(str(tmp_path))['token'] is None

    bad_cipher = base64.b64encode(b'not-a-real-dpapi-blob').decode('ascii')
    path.write_text(json.dumps({'token_dpapi': bad_cipher}), encoding='utf-8')
    assert config.load(str(tmp_path))['token'] is None


def test_config_save_ignores_unknown_keys(tmp_path):
    config.save(str(tmp_path), {'name': '배준호', 'unknown_key': 'x', 'token': 't'})

    raw = json.loads((tmp_path / 'config.json').read_text(encoding='utf-8'))
    assert 'unknown_key' not in raw
    assert raw['name'] == '배준호'
    assert 'token_dpapi' in raw


def test_config_corrupt_is_set_aside(tmp_path):
    path = tmp_path / 'config.json'
    for broken in (b'{not json', b'[1, 2]', b'\xff\xfe'):
        path.write_bytes(broken)
        assert config.load(str(tmp_path)) == {'_reset': True}  # 처음 설정 화면이 뜬다(12-17: + 다시 로그인 안내)
        assert not path.exists() and (tmp_path / 'config.json.broken').exists()


def test_config_token_dpapi_wrong_type_gives_none(tmp_path):
    (tmp_path / 'config.json').write_text(json.dumps({'token_dpapi': 5}), encoding='utf-8')
    assert config.load(str(tmp_path))['token'] is None


# ---------- 110차: 여러 조사자 기억 ----------
def test_config_multiple_accounts_roundtrip_no_plaintext(tmp_path):
    config.save(str(tmp_path), {'name': '김조사', 'token': 'tok-b', 'accounts': {'배준호': 'tok-a', '김조사': 'tok-b'}})

    raw = (tmp_path / 'config.json').read_bytes()
    assert b'tok-a' not in raw and b'tok-b' not in raw
    loaded = config.load(str(tmp_path))
    assert loaded['name'] == '김조사' and loaded['token'] == 'tok-b'
    assert loaded['accounts'] == {'배준호': 'tok-a', '김조사': 'tok-b'}
    assert 'legacy_name' not in loaded  # 새 모양 config는 업그레이드가 아니다


def test_config_legacy_single_token_becomes_one_selected_account(tmp_path):
    blob = base64.b64encode(config.protect(b'old-tok')).decode('ascii')
    (tmp_path / 'config.json').write_text(json.dumps({'name': '배준호', 'token_dpapi': blob}), encoding='utf-8')

    loaded = config.load(str(tmp_path))
    assert loaded['name'] == '배준호' and loaded['token'] == 'old-tok'
    assert loaded['accounts'] == {'배준호': 'old-tok'}
    assert loaded['legacy_name'] == '배준호'  # 이름 없는 옛 완료 기록의 주인
    config.save(str(tmp_path), loaded)
    again = config.load(str(tmp_path))
    assert again['accounts'] == {'배준호': 'old-tok'} and again['legacy_name'] == '배준호'


def test_config_bad_account_blob_dropped_others_kept(tmp_path):
    config.save(str(tmp_path), {'name': '배준호', 'token': 'tok-a', 'accounts': {'김조사': 'tok-b'}})
    raw = json.loads((tmp_path / 'config.json').read_text(encoding='utf-8'))
    raw['accounts_dpapi']['김조사'] = 'broken!!'
    (tmp_path / 'config.json').write_text(json.dumps(raw), encoding='utf-8')
    assert config.load(str(tmp_path))['accounts'] == {'배준호': 'tok-a'}
