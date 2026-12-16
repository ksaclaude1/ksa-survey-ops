import base64
import hashlib
import importlib.util
import os
import urllib.parse

import pytest

_spec = importlib.util.spec_from_file_location(
    'google_login', os.path.join(os.path.dirname(__file__), '..', 'scripts', 'google_login.py'))
gl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gl)


def test_login_url_has_pkce_and_state():
    verifier, challenge = gl.pkce_pair()
    assert challenge == base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b'=').decode()
    q = urllib.parse.parse_qs(urllib.parse.urlsplit(
        gl.auth_url('cid', 'http://127.0.0.1:5555', challenge, 'st')).query)
    assert q['code_challenge'] == [challenge]
    assert q['code_challenge_method'] == ['S256']
    assert q['state'] == ['st']
    assert q['access_type'] == ['offline'] and q['prompt'] == ['consent']
    assert q['redirect_uri'] == ['http://127.0.0.1:5555']
    assert q['scope'] == [gl.SCOPES]


def test_callback_rejects_wrong_state():
    with pytest.raises(ValueError):
        gl.parse_callback('/?code=abc&state=other', 'st')


def test_callback_rejects_error_and_missing_code():
    with pytest.raises(ValueError):
        gl.parse_callback('/?error=access_denied&state=st', 'st')
    with pytest.raises(ValueError):
        gl.parse_callback('/?state=st', 'st')


def test_callback_returns_code():
    assert gl.parse_callback('/?code=abc&state=st', 'st') == 'abc'


def test_clipboard_copies_each_value_without_printing(monkeypatch, capsys):
    values = {'GOOGLE_CLIENT_ID': 'cid-123.apps', 'GOOGLE_CLIENT_SECRET': 'client-sekret', 'GOOGLE_REFRESH_TOKEN': 'refresh-tok-xyz'}
    clips, prompts = [], []
    monkeypatch.setattr(gl.shutil, 'which', lambda n: 'C:/Windows/System32/clip.exe' if n == 'clip' else None)
    monkeypatch.setattr(gl.subprocess, 'run', lambda cmd, **kw: clips.append((cmd, kw['input'])))

    def fake_input(prompt):
        print(prompt)  # 진짜 input()처럼 안내를 화면에
        prompts.append(prompt)
        return ''
    monkeypatch.setattr('builtins.input', fake_input)
    gl.copy_one_by_one(values)
    assert [c[1].decode('ascii') for c in clips] == [*values.values(), '']  # 하나씩, 마지막엔 비움
    assert all(c[0] == ['C:/Windows/System32/clip.exe'] for c in clips)
    assert len(prompts) == 3 and all(k in p for k, p in zip(values, prompts))
    out = capsys.readouterr()
    for v in values.values():
        assert v not in out.out and v not in out.err


def test_clipboard_cleared_even_if_interrupted(monkeypatch):
    clips = []
    monkeypatch.setattr(gl.shutil, 'which', lambda n: 'clip')
    monkeypatch.setattr(gl.subprocess, 'run', lambda cmd, **kw: clips.append(kw['input'].decode('ascii')))

    def stop(prompt):
        raise KeyboardInterrupt
    monkeypatch.setattr('builtins.input', stop)
    with pytest.raises(KeyboardInterrupt):
        gl.copy_one_by_one({'GOOGLE_CLIENT_ID': 'a', 'GOOGLE_CLIENT_SECRET': 'b'})
    assert clips == ['a', '']
