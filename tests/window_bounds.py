"""Verify maximizing on launch and the restored native resize limits."""
import ctypes
import sys
from ctypes import wintypes

user = ctypes.windll.user32
target = int(sys.argv[1])
found = []
callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
user.IsZoomed.argtypes = [wintypes.HWND]
user.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
user.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                              ctypes.c_int, ctypes.c_int, wintypes.UINT]
user.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
user.MonitorFromWindow.restype = wintypes.HMONITOR


class MonitorInfo(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("monitor", wintypes.RECT),
                ("work", wintypes.RECT), ("flags", wintypes.DWORD)]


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
window, = found
user.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.POINTER(MonitorInfo)]
monitor = MonitorInfo(size=ctypes.sizeof(MonitorInfo))
assert user.GetMonitorInfoW(user.MonitorFromWindow(window, 2), ctypes.byref(monitor))
area = monitor.work
available = (area.right - area.left, area.bottom - area.top)
expected = tuple(min(wanted, actual) for wanted, actual in zip((1260, 800), available))


def bounds():
    rect = wintypes.RECT()
    assert user.GetWindowRect(window, ctypes.byref(rect))
    return rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top


def resize(x, y, width, height):
    # Keep the z-order and activation state.
    assert user.SetWindowPos(window, None, x, y, width, height, 0x0014)
    return bounds()[2:]


assert user.IsZoomed(window), "MeshTalk must start maximized"
user.ShowWindow(window, 9)  # SW_RESTORE
assert not user.IsZoomed(window)
original = bounds()
assert original[2:] == expected, (original, expected)
try:
    assert resize(*original[:2], 680, 600) == expected
    wider = min(expected[0] + 96, available[0])
    taller = min(expected[1] + 64, available[1])
    assert resize(area.left, area.top, wider, taller) == (wider, taller)
finally:
    resize(*original)
    user.ShowWindow(window, 3)  # SW_MAXIMIZE
assert user.IsZoomed(window)
print(f"Native window starts maximized, restores to {expected[0]} x {expected[1]}, and enforces the minimum")
