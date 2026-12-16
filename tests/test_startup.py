"""시작 프로그램 등록(Run 레지스트리). 실제 Run 키는 건드리지 않고 테스트 전용 키 트리를 쓴다."""
import winreg

import pytest

from uploader.startup import register_startup

_TEST_KEY = r'Software\KSA_Uploader_Test\Run'


@pytest.fixture
def run_key():
    yield _TEST_KEY
    for path in (_TEST_KEY, r'Software\KSA_Uploader_Test'):
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, path)
        except FileNotFoundError:
            pass


def test_register_startup_rejects_quote(run_key):
    with pytest.raises(ValueError):
        register_startup('C:\\a"b.exe', key_path=run_key)


def test_register_writes_run_value(run_key):
    exe = r'C:\Program Files\KSA_Uploader\KSA_Uploader.exe'
    register_startup(exe, key_path=run_key)

    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, run_key) as key:
        value, kind = winreg.QueryValueEx(key, 'KSA_Uploader')
    assert (value, kind) == (f'"{exe}" --resume', winreg.REG_SZ)


def test_register_korean_space_path_roundtrips(run_key):
    exe = r'D:\02_KSA 프로그램\조사 업로더\KSA_Uploader.exe'
    register_startup(exe, key_path=run_key)

    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, run_key) as key:
        value, _ = winreg.QueryValueEx(key, 'KSA_Uploader')
    assert value == f'"{exe}" --resume'
