"""Local transport. The Windows Job is closed on host exit."""
import ctypes
import json
import os
from pathlib import Path
import subprocess
import sys
import threading

repo = next(p for p in Path(__file__).resolve().parents if (p / "izu_office" / "__init__.py").is_file())
sys.path.insert(0, str(repo))
from izu_office.windows_job import WindowsJob

FIXTURE = """
import json, sys, time
def event(type, **fields):
    print(json.dumps(dict(type=type, **fields)), flush=True)
if not sys.stdin.buffer.readline(): sys.exit(125)
event('thread.started')
event('item.started', item={'type':'command_execution', 'command':'git status --short (fixture)'})
print('Synthetic stderr channel', file=sys.stderr, flush=True)
time.sleep(1.5)
event('item.completed', item={'type':'agent_message','text':'Synthetic fixture completed. No task acceptance or model call.'})
event('turn.completed', usage={'input_tokens':0,'output_tokens':0})
"""


def emit(event):
    print(json.dumps(event), flush=True)


def run():
    request = json.loads(sys.stdin.buffer.readline())
    prompt = request["prompt"]
    if not isinstance(prompt, str):
        raise ValueError("Invalid prompt")
    args = request.get("argv")
    job = WindowsJob()
    child = None
    assigned = False
    done = threading.Event()
    stopping = threading.Event()

    def watch_parent():
        sys.stdin.buffer.readline()  # stop line or pipe EOF
        if not done.is_set():
            stopping.set()

    try:
        child = subprocess.Popen(
            args or [sys.executable, "-I", "-S", "-B", "-c", FIXTURE],
            stdin=subprocess.PIPE, stdout=sys.stdout, stderr=sys.stderr,
            creationflags=subprocess.CREATE_NO_WINDOW | (4 if args else 0), close_fds=True,
        )
        job.assign(child)
        assigned = True
        if args:
            resume = ctypes.WinDLL("ntdll").NtResumeProcess
            resume.argtypes = [ctypes.c_void_p]
            resume.restype = ctypes.c_long
            if resume(int(child._handle)) != 0:
                raise OSError("Could not resume Codex inside the job")
        emit({"type": "izu.spawned", "pid": child.pid})
        threading.Thread(target=watch_parent, daemon=True).start()
        child.stdin.write((prompt if args else json.dumps(prompt, ensure_ascii=True)).encode("utf-8") + b"\n")
        child.stdin.close()
        while child.poll() is None:
            if stopping.wait(0.05):
                job.stop()
                break
        code = child.wait(timeout=3)
        done.set()
        job.stop()
        emit({"type": "izu.exited", "code": code, "stopped": stopping.is_set()})
    finally:
        done.set()
        if child and not assigned:
            child.kill()
            child.wait()
        job.close()
    # Avoid CPython waiting for a daemon thread blocked on buffered stdin.
    os._exit(0)


if __name__ == "__main__":
    run()
