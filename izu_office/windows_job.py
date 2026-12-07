"""Windows process-tree lifetime for trusted synthetic commands."""
import ctypes
from ctypes import wintypes
import time


class _BasicLimits(ctypes.Structure):
    _fields_ = [
        ("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
        ("flags", wintypes.DWORD), ("min_working_set", ctypes.c_size_t),
        ("max_working_set", ctypes.c_size_t), ("active_limit", wintypes.DWORD),
        ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
        ("scheduling", wintypes.DWORD),
    ]


class _ExtendedLimits(ctypes.Structure):
    _fields_ = [("basic", _BasicLimits), ("io", ctypes.c_uint64 * 6),
                ("memory", ctypes.c_size_t * 4)]


class _Accounting(ctypes.Structure):
    _fields_ = [("times", ctypes.c_int64 * 4), ("faults", wintypes.DWORD),
                ("total", wintypes.DWORD), ("active", wintypes.DWORD),
                ("terminated", wintypes.DWORD)]


def _api(name, result, *args):
    function = getattr(ctypes.WinDLL("kernel32", use_last_error=True), name)
    function.restype = result
    function.argtypes = args
    return function


def _check(ok):
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())


class WindowsJob:
    def __init__(self):
        handle, dword, pointer = wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p
        self._close = _api("CloseHandle", wintypes.BOOL, handle)
        self._assign = _api("AssignProcessToJobObject", wintypes.BOOL, handle, handle)
        self._terminate = _api("TerminateJobObject", wintypes.BOOL, handle, wintypes.UINT)
        self._query = _api("QueryInformationJobObject", wintypes.BOOL,
                           handle, ctypes.c_int, pointer, dword, pointer)
        configure = _api("SetInformationJobObject", wintypes.BOOL,
                         handle, ctypes.c_int, pointer, dword)
        create = _api("CreateJobObjectW", handle, pointer, wintypes.LPCWSTR)
        self.handle = create(None, None)  # Unnamed and noninheritable.
        _check(self.handle)
        limits = _ExtendedLimits()
        limits.basic.flags = 0x2000 | 0x0008  # KILL_ON_JOB_CLOSE | ACTIVE_PROCESS
        limits.basic.active_limit = 3
        try:
            _check(configure(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)))
        except OSError:
            self.close()
            raise

    def assign(self, child):
        _check(self._assign(self.handle, int(child._handle)))

    def stop(self):
        accounting = _Accounting()
        _check(self._terminate(self.handle, 1))
        deadline = time.monotonic() + 3
        while True:
            _check(self._query(self.handle, 1, ctypes.byref(accounting), ctypes.sizeof(accounting), None))
            if accounting.active == 0:
                return
            if time.monotonic() >= deadline:
                raise TimeoutError("Windows Job still has active processes")
            time.sleep(0.02)

    def close(self):
        if not self.handle:
            return
        handle, self.handle = self.handle, None
        _check(self._close(handle))

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        self.close()
