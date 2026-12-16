import hashlib
import json
import os
import re
import subprocess
import sys

import pytest

from scripts import new_pin

_REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_SCRIPT = os.path.join(_REPO, 'scripts', 'new_pin.py')


def _run(*args):
    env = dict(os.environ, PYTHONIOENCODING='utf-8')
    return subprocess.run([sys.executable, _SCRIPT, *args], capture_output=True, text=True, encoding='utf-8', env=env)


def test_new_pin_prints_one_fragment_that_verifies_like_the_broker():
    result = _run('배준호', '4821')

    assert result.returncode == 0
    lines = result.stdout.splitlines()
    assert len(lines) == 1
    entries = json.loads('{' + lines[0] + '}')
    assert list(entries) == ['배준호']
    salt, digest = entries['배준호'].split(':')
    assert re.fullmatch(r'[0-9a-f]{32}', salt)
    # auth.ts verifyPin과 같은 규칙: sha256 hex(salt hex 문자열 + pin)
    assert digest == hashlib.sha256((salt + '4821').encode('utf-8')).hexdigest()
    assert digest != hashlib.sha256((salt + '4822').encode('utf-8')).hexdigest()
    assert '4821' not in result.stderr


@pytest.mark.parametrize('pin', ['1', '12', '123456'])
def test_new_pin_accepts_one_to_six_ascii_digits(pin):
    result = _run('배준호', pin)

    assert result.returncode == 0
    salt, digest = json.loads('{' + result.stdout.strip() + '}')['배준호'].split(':')
    assert digest == hashlib.sha256((salt + pin).encode('utf-8')).hexdigest()


def test_new_pin_uses_a_fresh_salt_each_time():
    assert _run('배준호', '4821').stdout != _run('배준호', '4821').stdout


@pytest.mark.parametrize('name', ['../x', 'a/b', 'a\\b', 'CON', 'com1.txt', ' 배준호', '배준호.', '배준호 ', '‮배준호', '', '.', 'a' * 121])
def test_new_pin_refuses_names_that_are_not_safe_folder_names(name):
    result = _run(name, '4821')
    assert result.returncode == 2
    assert result.stdout == ''


@pytest.mark.parametrize('pin', ['1234567', 'abcd', ' 4821', '١٢٣٤', ''])
def test_new_pin_refuses_anything_but_one_to_six_ascii_digits(pin):
    result = _run('배준호', pin)
    assert result.returncode == 2
    assert result.stdout == ''


def test_new_pin_usage_error_without_name_or_with_extra_args():
    assert _run().returncode == 1
    assert _run('배준호', '4821', 'x').returncode == 1


def test_new_pin_prompts_twice_when_pin_is_omitted(monkeypatch, capsys):
    answers = iter(['4821', '4821'])
    monkeypatch.setattr(new_pin.getpass, 'getpass', lambda prompt: next(answers))

    assert new_pin.main(['배준호']) == 0
    salt, digest = json.loads('{' + capsys.readouterr().out.strip() + '}')['배준호'].split(':')
    assert digest == hashlib.sha256((salt + '4821').encode('utf-8')).hexdigest()


def test_new_pin_refuses_mismatched_prompts(monkeypatch, capsys):
    answers = iter(['4821', '4822'])
    monkeypatch.setattr(new_pin.getpass, 'getpass', lambda prompt: next(answers))

    assert new_pin.main(['배준호']) == 2
    assert capsys.readouterr().out == ''
