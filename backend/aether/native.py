"""Windows common dialogs in the private Tauri sidecar. No generic filesystem IPC."""

import ctypes as c
import os
from ctypes import wintypes as w
from pathlib import Path
from threading import Lock

from .storage import Problem

gate = Lock()


def desktop():
    if os.name != "nt" or not os.getenv("AETHER_SESSION"):
        raise Problem("此功能仅供桌面会话使用", 403)


def owner():
    u = c.windll.user32
    windows = []

    @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def collect(hwnd, _):
        pid = w.DWORD()
        u.GetWindowThreadProcessId(w.HWND(hwnd), c.byref(pid))
        if pid.value == os.getppid() and u.IsWindowVisible(w.HWND(hwnd)):
            windows.append(hwnd)
        return True

    u.EnumWindows(collect, 0)
    return w.HWND(windows[0] if windows else 0)


def close_dialogs():
    """Release blocking GetSaveFileName/OpenFileName if the shell went away."""
    u = c.windll.user32

    @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def close(hwnd, _):
        pid = w.DWORD()
        window = w.HWND(hwnd)
        u.GetWindowThreadProcessId(window, c.byref(pid))
        if pid.value == os.getpid():
            cls = c.create_unicode_buffer(32)
            u.GetClassNameW(window, cls, len(cls))
            if cls.value == "#32770":
                u.PostMessageW(window, 0x0010, 0, 0)
        return True

    u.EnumWindows(close, 0)


class Dialog(c.Structure):
    _fields_ = [
        ("size", w.DWORD),
        ("owner", w.HWND),
        ("instance", w.HINSTANCE),
        ("filters", w.LPCWSTR),
        ("custom", w.LPWSTR),
        ("maxCustom", w.DWORD),
        ("index", w.DWORD),
        ("file", w.LPWSTR),
        ("capacity", w.DWORD),
        ("short", w.LPWSTR),
        ("shortMax", w.DWORD),
        ("directory", w.LPCWSTR),
        ("title", w.LPCWSTR),
        ("flags", w.DWORD),
        ("offset", w.WORD),
        ("extension", w.WORD),
        ("suffix", w.LPCWSTR),
        ("data", w.LPARAM),
        ("hook", c.c_void_p),
        ("template", w.LPCWSTR),
        ("reserved", c.c_void_p),
        ("dword", w.DWORD),
        ("extra", w.DWORD),
    ]


def choose(directory="", name="", ext=""):
    desktop()
    if not gate.acquire(False):
        raise Problem("已有文件对话框打开")
    try:
        dlg = Dialog()
        buf = c.create_unicode_buffer(name, 32768)
        dlg.size = c.sizeof(dlg)
        dlg.owner = owner()
        dlg.file = c.cast(buf, w.LPWSTR)
        dlg.capacity = len(buf)
        dlg.directory = str(directory) or None
        dlg.index = 1
        dlg.flags = 0x80000 | 0x800 | 8 | 4 | 0x2000000
        api = c.windll.comdlg32
        if ext:
            dlg.flags |= 2  # OFN_OVERWRITEPROMPT
            dlg.suffix = ext
            dlg.title = "另存为 · Aether"
            dlg.filters = f"{ext.upper()} 文件 (*.{ext})\0*.{ext}\0\0"
            call = api.GetSaveFileNameW
        else:
            dlg.flags |= 4096
            dlg.title = "选择数据库文件"
            dlg.filters = "数据库文件\0*.sqlite;*.sqlite3;*.db;*.duckdb;*.ddb\0所有文件\0*.*\0\0"
            call = api.GetOpenFileNameW
        if not call(c.byref(dlg)):
            error = api.CommDlgExtendedError()
            if error:
                raise Problem(f"无法打开系统文件对话框，错误 {error:#x}")
            return None
        path = Path(buf.value)
        if ext and path.suffix.lower() != "." + ext:
            path = path.with_suffix("." + ext)
            # The initial overwrite prompt covered the name typed by the user,
            # not a name corrected by the application.
            if path.exists():
                answer = c.windll.user32.MessageBoxW(
                    dlg.owner, f"{path} 已存在。是否替换此文件？", "确认另存为", 0x134
                )
                if answer != 6:
                    return None
        return path
    finally:
        gate.release()


def folder(directory=""):
    """Windows IFileOpenDialog, STA thread, FOS_PICKFOLDERS. No WebView filesystem grants."""
    import uuid

    desktop()
    if not gate.acquire(False):
        raise Problem("已有文件对话框打开")
    ole = c.OleDLL("ole32")
    shell = c.OleDLL("shell32")
    ptr = c.c_void_p

    def guid(value):
        return c.create_string_buffer(uuid.UUID(value).bytes_le)

    def invoke(obj, index, types=(), *args):
        vt = c.cast(obj, c.POINTER(c.POINTER(ptr))).contents
        return c.WINFUNCTYPE(c.HRESULT if index != 2 else w.ULONG, ptr, *types)(vt[index])(
            obj, *args
        )

    dlg, item, start = ptr(), ptr(), ptr()
    ready = False
    try:
        ole.CoInitializeEx(None, 2)
        ready = True
        ole.CoCreateInstance(
            guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7"),
            None,
            1,
            guid("D57C7288-D4AD-4768-BE02-9D969532D960"),
            c.byref(dlg),
        )
        invoke(dlg, 9, [w.DWORD], 0x20 | 0x40 | 0x800 | 8 | 0x2000000)
        invoke(dlg, 17, [w.LPCWSTR], "选择项目目录 · Aether")
        if directory and Path(directory).is_dir():
            shell.SHCreateItemFromParsingName(
                w.LPCWSTR(str(directory)),
                None,
                guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"),
                c.byref(start),
            )
            invoke(dlg, 12, [ptr], start)
        invoke(dlg, 3, [w.HWND], owner())
        invoke(dlg, 20, [ptr], c.byref(item))
        value = ptr()
        invoke(item, 5, [w.DWORD, ptr], 0x80058000, c.byref(value))
        try:
            return c.wstring_at(value)
        finally:
            c.windll.ole32.CoTaskMemFree(value)
    except OSError as exc:
        if (exc.winerror or 0) & 0xFFFFFFFF == 0x800704C7:
            return ""
        raise Problem(f"Windows 文件夹选择失败（{exc.winerror}）") from None
    finally:
        for obj in (item, start, dlg):
            if obj:
                invoke(obj, 2)
        if ready:
            c.windll.ole32.CoUninitialize()
        gate.release()
