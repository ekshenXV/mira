"""Send WM_CLOSE (hide to tray), "quit" (the app's own quit message) or ask "visible" for a MeshTalk QA window."""
import ctypes
import sys
from ctypes import wintypes

target = int(sys.argv[1])
mode = sys.argv[2] if len(sys.argv) > 2 else "close"
message = 0x8051 if mode == "quit" else 0x0010
user = ctypes.windll.user32
found = []
callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]

@callback_type
def visit(handle, _):
    pid = wintypes.DWORD()
    user.GetWindowThreadProcessId(handle, ctypes.byref(pid))
    if pid.value == target:
        title = ctypes.create_unicode_buffer(128)
        user.GetWindowTextW(handle, title, len(title))
        if title.value == "Mira":
            found.append(handle)
    return True

user.EnumWindows(visit, 0)
if len(found) == 1 and mode == "visible":
    print(1 if user.IsWindowVisible(found[0]) else 0)
elif len(found) != 1 or not user.PostMessageW(found[0], message, 0, 0):
    raise RuntimeError("QA window was not found or could not receive the message")
