"""Launch only from the desktop wrapper with a private session and stdin pipe."""

import multiprocessing
import os
import socket
import sys
import threading


def join_windows_job():
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes

    # Retain the Windows x64 job handle until process exit. The limit flag
    # causes the OS to reap all pool workers even after an abnormal exit.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    job = wintypes.HANDLE(kernel.CreateJobObjectW(None, None))
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = ctypes.create_string_buffer(144)
    wintypes.DWORD.from_buffer(limits, 16).value = 0x2000
    if not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), len(limits)):
        raise ctypes.WinError(ctypes.get_last_error())
    if not kernel.AssignProcessToJobObject(job, wintypes.HANDLE(kernel.GetCurrentProcess())):
        raise ctypes.WinError(ctypes.get_last_error())
    return job


def serve():
    import uvicorn

    if len(os.environ.get("AETHER_SESSION", "")) < 32:
        raise RuntimeError("Missing desktop session")
    _job = join_windows_job()
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    os.environ["AETHER_PORT"] = str(port)
    from aether.main import app

    class Desktop(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets=sockets)
            if not self.should_exit:
                print(port, flush=True)

    server = Desktop(
        uvicorn.Config(app, host="127.0.0.1", port=port, access_log=False, log_level="warning")
    )

    def watch_parent():
        try:
            if sys.platform == "win32":
                # Overlapping a blocking read with worker startup can block
                # CPython's standard handle checks on inherited Windows pipes.
                import ctypes
                import msvcrt
                import time

                handle = ctypes.c_void_p(msvcrt.get_osfhandle(sys.stdin.fileno()))
                peek = ctypes.windll.kernel32.PeekNamedPipe
                while peek(handle, None, 0, None, None, None):
                    time.sleep(0.2)
            else:
                sys.stdin.buffer.read(1)
        finally:
            server.should_exit = True
            if sys.platform == "win32":
                from aether.native import close_dialogs

                close_dialogs()

    threading.Thread(target=watch_parent, daemon=True).start()
    server.run(sockets=[sock])


if __name__ == "__main__":
    multiprocessing.freeze_support()
    serve()
