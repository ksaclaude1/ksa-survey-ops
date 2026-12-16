import pytest

from uploader.dpapi import protect, unprotect


def test_dpapi_roundtrip():
    blob = protect(b'secret-token-value')
    assert unprotect(blob) == b'secret-token-value'


def test_dpapi_tampered_raises():
    blob = bytearray(protect(b'secret-token-value'))
    blob[-1] ^= 0xFF  # 끝 바이트 변조 → 복호 실패

    with pytest.raises(OSError):
        unprotect(bytes(blob))
