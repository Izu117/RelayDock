"""Windows integration checks using only synthetic process trees."""
import ctypes
from ctypes import wintypes
from pathlib import Path
import subprocess
import sys
from threading import Thread
import unittest
from unittest.mock import Mock

from izu_office.windows_job import WindowsJob


def _tree():
    marker = "import os, time; print(os.getpid(), flush=True); "
    wait = "time.sleep(60)"
    grandchild = marker + wait
    launch = "subprocess.Popen([sys.executable, '-I', '-S', '-B', '-c', {program}]); "
    child = "import subprocess, sys; " + marker + launch.format(program=repr(grandchild)) + wait
    # Release the worker only after it is attached to the job.
    return ("import subprocess, sys\nif not sys.stdin.buffer.readline(): sys.exit(1)\n"
            + marker + launch.format(program=repr(child)) + wait)


@unittest.skipUnless(sys.platform == "win32", "requires Windows Job Objects")
class WindowsJobTests(unittest.TestCase):
    def test_close_releases_handle_once(self):
        job = WindowsJob()
        self.addCleanup(job.close)
        handle = job.handle
        job._close = Mock(wraps=job._close)
        job.close()
        job.close()
        self.assertIsNone(job.handle)
        job._close.assert_called_once_with(handle)

    def test_context_manager_closes_job_and_propagates_exception(self):
        with WindowsJob() as job:
            self.assertTrue(job.handle)
        self.assertIsNone(job.handle)

        original = WindowsJob()
        self.addCleanup(original.close)
        with self.assertRaisesRegex(RuntimeError, "body failed"):
            with original as job:
                self.assertIs(job, original)
                raise RuntimeError("body failed")
        self.assertIsNone(original.handle)

    def _watch_tree(self, owner):
        lines = []

        def read_pids():
            for _ in range(3):
                lines.append(owner.stdout.readline())

        reader = Thread(target=read_pids, daemon=True)
        reader.start()
        reader.join(timeout=10)
        self.assertFalse(reader.is_alive(), "Synthetic process tree did not report all PIDs")
        self.assertEqual(len(lines), 3)
        self.assertTrue(all(line.strip().isdigit() for line in lines), lines)
        self.assertIsNone(owner.poll())
        pids = [int(line) for line in lines]
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        open_process = kernel.OpenProcess
        open_process.argtypes = wintypes.DWORD, wintypes.BOOL, wintypes.DWORD
        open_process.restype = wintypes.HANDLE
        close = kernel.CloseHandle
        close.argtypes = (wintypes.HANDLE,)
        close.restype = wintypes.BOOL
        wait = kernel.WaitForSingleObject
        wait.argtypes = wintypes.HANDLE, wintypes.DWORD
        wait.restype = wintypes.DWORD
        handles = []
        for pid in pids:
            handle = open_process(0x00100000, False, pid)  # SYNCHRONIZE
            self.assertTrue(handle, f"Expected live PID {pid}")
            self.addCleanup(close, handle)
            self.assertEqual(wait(handle, 0), 258, f"PID {pid} unexpectedly stopped before the test")
            handles.append(handle)
        return lambda: [wait(handle, 5000) for handle in handles]

    def test_stop_reaps_child_and_grandchild(self):
        argv = [sys.executable, "-I", "-S", "-B", "-c", _tree()]
        with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
            job = WindowsJob()
            try:
                job.assign(worker)
                worker.stdin.write(b"start\n")
                worker.stdin.close()
                wait_for_exit = self._watch_tree(worker)
                job.stop()
                self.assertEqual(wait_for_exit(), [0, 0, 0])
            finally:
                job.close()
                if worker.poll() is None:
                    worker.kill()
                worker.wait(timeout=5)

    def test_killed_owner_closes_job_and_reaps_tree(self):
        code = """
from izu_office.windows_job import WindowsJob
import subprocess
import sys

job = WindowsJob()
worker = subprocess.Popen([sys.executable, '-I', '-S', '-B', '-c', sys.argv[1]], stdin=subprocess.PIPE)
job.assign(worker)
worker.stdin.write(b'start\\n')
worker.stdin.close()
worker.wait(timeout=30)
"""
        argv = [sys.executable, "-B", "-c", code, _tree()]
        repo = Path(__file__).resolve().parents[1]
        with subprocess.Popen(argv, cwd=repo, stdout=subprocess.PIPE) as owner:
            try:
                wait_for_exit = self._watch_tree(owner)
            finally:
                owner.kill()
                owner.wait(timeout=5)
        self.assertEqual(wait_for_exit(), [0, 0, 0])
