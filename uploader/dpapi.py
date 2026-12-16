"""Windows DPAPI(CurrentUser)로 바이트를 암호화/복호화한다. 이 PC의 이 Windows 계정에서만 풀린다(S4).
엔트로피 상수는 이 앱이 만든 블롭만 풀리게 하는 추가 키 역할이다 — 비밀값이 아니라 소스에 둬도 된다."""
from __future__ import annotations

import ctypes
from ctypes import wintypes

_ENTROPY = b'KSA_Uploader.v1'
_CRYPTPROTECT_UI_FORBIDDEN = 0x1

_crypt32 = ctypes.WinDLL('crypt32', use_last_error=True)
_kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)


class _DATA_BLOB(ctypes.Structure):
    _fields_ = [('cbData', wintypes.DWORD), ('pbData', ctypes.POINTER(ctypes.c_char))]


_crypt32.CryptProtectData.argtypes = [
    ctypes.POINTER(_DATA_BLOB), wintypes.LPCWSTR, ctypes.POINTER(_DATA_BLOB),
    ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(_DATA_BLOB),
]
_crypt32.CryptProtectData.restype = wintypes.BOOL

_crypt32.CryptUnprotectData.argtypes = [
    ctypes.POINTER(_DATA_BLOB), ctypes.POINTER(wintypes.LPWSTR), ctypes.POINTER(_DATA_BLOB),
    ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(_DATA_BLOB),
]
_crypt32.CryptUnprotectData.restype = wintypes.BOOL

_kernel32.LocalFree.argtypes = [ctypes.c_void_p]
_kernel32.LocalFree.restype = ctypes.c_void_p


def _to_blob(data: bytes) -> _DATA_BLOB:
    buf = ctypes.create_string_buffer(data, len(data))
    blob = _DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    blob._buf = buf  # buf의 수명을 blob에 묶어 호출 중 GC로 해제되지 않게 한다
    return blob


def _out_to_bytes(out_blob: _DATA_BLOB) -> bytes:
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        _kernel32.LocalFree(out_blob.pbData)


def protect(data: bytes) -> bytes:
    out_blob = _DATA_BLOB()
    ok = _crypt32.CryptProtectData(
        ctypes.byref(_to_blob(data)), None, ctypes.byref(_to_blob(_ENTROPY)),
        None, None, _CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(out_blob))
    if not ok:
        raise OSError(ctypes.get_last_error())
    return _out_to_bytes(out_blob)


def unprotect(blob: bytes) -> bytes:
    out_blob = _DATA_BLOB()
    ok = _crypt32.CryptUnprotectData(
        ctypes.byref(_to_blob(blob)), None, ctypes.byref(_to_blob(_ENTROPY)),
        None, None, _CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(out_blob))
    if not ok:
        raise OSError(ctypes.get_last_error())
    return _out_to_bytes(out_blob)
