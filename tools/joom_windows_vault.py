"""Keep Joom credentials under the Windows account that runs Shopee OS."""

import ctypes
import json
import os
import tempfile
from ctypes import wintypes
from pathlib import Path


class _Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]


def _protect(payload, *, decrypt=False):
    crypt = ctypes.WinDLL("Crypt32", use_last_error=True)
    release = ctypes.WinDLL("Kernel32").LocalFree
    release.argtypes = [ctypes.c_void_p]
    release.restype = ctypes.c_void_p
    change = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    change.argtypes = [ctypes.POINTER(_Blob), ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
                       ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(_Blob)]
    change.restype = wintypes.BOOL
    buffer = ctypes.create_string_buffer(payload)
    source = _Blob(len(payload), ctypes.addressof(buffer))
    result = _Blob()
    try:
        if not change(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
            raise OSError("Windows could not protect or open the Joom credentials.")
        return ctypes.string_at(result.data, result.size)
    finally:
        ctypes.memset(buffer, 0, len(buffer))
        if result.data:
            ctypes.memset(result.data, 0, result.size)
            release(result.data)


def save(path, data):
    path = Path(path)
    protected = _protect(json.dumps(data, ensure_ascii=True).encode("utf-8"))
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".joom-", delete=False) as out:
        temp = Path(out.name)
        try:
            out.write(protected)
            out.flush()
            os.fsync(out.fileno())
        except BaseException:
            out.close()
            temp.unlink(missing_ok=True)
            raise
    try:
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def read(path):
    return json.loads(_protect(Path(path).read_bytes(), decrypt=True))
