# A test window for the Linux desk tests (real-desk.test.ts). Not shipped.
#
# `python3 -I window.fixture.py <title> [x y width height]` opens one plain
# X11 window with WM_CLASS ("deskos-fixture", "DeskosFixture"), a title,
# _NET_WM_PID, and WM_DELETE_WINDOW, prints `{"window": <id>}` once it is
# mapped, and exits 0 when it is asked to close (or when stdin closes, if
# stdin is a pipe). `window.fixture.py --press <keysym> <modifier keysym>...`
# instead presses the modifiers and the key and lets go, through XTest
# (exit 6 without libXtst). Standard library only, Python 3.6 syntax.

import ctypes
import ctypes.util
import json
import os
import select
import stat
import sys

c_int = ctypes.c_int
c_uint = ctypes.c_uint
c_long = ctypes.c_long
c_ulong = ctypes.c_ulong
c_void_p = ctypes.c_void_p
c_char_p = ctypes.c_char_p
POINTER = ctypes.POINTER
byref = ctypes.byref

Window = c_ulong
Atom = c_ulong

path = ctypes.util.find_library("X11") or "libX11.so.6"
try:
    x = ctypes.CDLL(path)
except OSError:
    sys.stderr.write("libX11 is not installed.\n")
    sys.exit(5)


class XClientMessageEvent(ctypes.Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("window", Window),
        ("message_type", Atom),
        ("format", c_int),
        ("data", c_long * 5),
    ]


class XEvent(ctypes.Union):
    _fields_ = [("type", c_int), ("xclient", XClientMessageEvent), ("pad", c_long * 24)]


class XClassHint(ctypes.Structure):
    _fields_ = [("res_name", c_char_p), ("res_class", c_char_p)]


def proto(fn, restype, argtypes):
    fn.restype = restype
    fn.argtypes = argtypes


proto(x.XOpenDisplay, c_void_p, [c_char_p])
proto(x.XDefaultRootWindow, Window, [c_void_p])
proto(x.XCreateSimpleWindow, Window, [c_void_p, Window, c_int, c_int, c_uint, c_uint, c_uint, c_ulong, c_ulong])
proto(x.XInternAtom, Atom, [c_void_p, c_char_p, c_int])
proto(x.XSetClassHint, c_int, [c_void_p, Window, POINTER(XClassHint)])
proto(x.XStoreName, c_int, [c_void_p, Window, c_char_p])
proto(x.XChangeProperty, c_int, [c_void_p, Window, Atom, Atom, c_int, c_int, c_void_p, c_int])
proto(x.XSetWMProtocols, c_int, [c_void_p, Window, POINTER(Atom), c_int])
proto(x.XSelectInput, c_int, [c_void_p, Window, c_long])
proto(x.XMapWindow, c_int, [c_void_p, Window])
proto(x.XSync, c_int, [c_void_p, c_int])
proto(x.XPending, c_int, [c_void_p])
proto(x.XNextEvent, c_int, [c_void_p, POINTER(XEvent)])
proto(x.XConnectionNumber, c_int, [c_void_p])

MAP_NOTIFY = 19
CLIENT_MESSAGE = 33
STRUCTURE_NOTIFY_MASK = 1 << 17
PROP_MODE_REPLACE = 0
XA_CARDINAL = 6


def press(args):
    try:
        xtst = ctypes.CDLL(ctypes.util.find_library("Xtst") or "libXtst.so.6")
    except OSError:
        sys.stderr.write("libXtst is not installed.\n")
        sys.exit(6)
    proto(xtst.XTestFakeKeyEvent, c_int, [c_void_p, c_uint, c_int, c_ulong])
    proto(x.XKeysymToKeycode, ctypes.c_ubyte, [c_void_p, c_ulong])
    dpy = x.XOpenDisplay(None)
    if not dpy:
        sys.stderr.write("Cannot open the X display.\n")
        sys.exit(4)
    codes = [x.XKeysymToKeycode(dpy, int(v, 0)) for v in args[1:] + args[:1]]
    if 0 in codes:
        sys.stderr.write("A key is not on this keyboard.\n")
        sys.exit(7)
    for code in codes:
        xtst.XTestFakeKeyEvent(dpy, code, 1, 0)
    for code in reversed(codes):
        xtst.XTestFakeKeyEvent(dpy, code, 0, 0)
    x.XSync(dpy, 0)


def main():
    if len(sys.argv) > 2 and sys.argv[1] == "--press":
        press(sys.argv[2:])
        return
    title = sys.argv[1] if len(sys.argv) > 1 else "DeskOS fixture"
    geometry = [int(v) for v in sys.argv[2:6]] if len(sys.argv) >= 6 else [40, 40, 400, 300]
    dpy = x.XOpenDisplay(None)
    if not dpy:
        sys.stderr.write("Cannot open the X display.\n")
        sys.exit(4)
    root = x.XDefaultRootWindow(dpy)
    win = x.XCreateSimpleWindow(dpy, root, geometry[0], geometry[1], geometry[2], geometry[3], 0, 0, 0xFFFFFF)
    hint = XClassHint(b"deskos-fixture", b"DeskosFixture")
    x.XSetClassHint(dpy, win, byref(hint))
    x.XStoreName(dpy, win, title.encode("utf-8"))
    utf8 = x.XInternAtom(dpy, b"UTF8_STRING", 0)
    name = title.encode("utf-8")
    x.XChangeProperty(dpy, win, x.XInternAtom(dpy, b"_NET_WM_NAME", 0), utf8, 8, PROP_MODE_REPLACE, ctypes.c_char_p(name), len(name))
    pid = c_ulong(os.getpid())
    x.XChangeProperty(dpy, win, x.XInternAtom(dpy, b"_NET_WM_PID", 0), XA_CARDINAL, 32, PROP_MODE_REPLACE, ctypes.cast(byref(pid), c_void_p), 1)
    delete = Atom(x.XInternAtom(dpy, b"WM_DELETE_WINDOW", 0))
    x.XSetWMProtocols(dpy, win, byref(delete), 1)
    x.XSelectInput(dpy, win, STRUCTURE_NOTIFY_MASK)
    x.XMapWindow(dpy, win)
    x.XSync(dpy, 0)
    event = XEvent()
    fd = x.XConnectionNumber(dpy)
    announced = False
    # Started detached, stdin is /dev/null: only a pipe's end means "close".
    watch = [fd, 0] if stat.S_ISFIFO(os.fstat(0).st_mode) else [fd]
    while True:
        while x.XPending(dpy) > 0:
            x.XNextEvent(dpy, byref(event))
            if event.type == MAP_NOTIFY and not announced:
                announced = True
                sys.stdout.write(json.dumps({"window": int(win)}) + "\n")
                sys.stdout.flush()
            elif event.type == CLIENT_MESSAGE and (event.xclient.data[0] & 0xFFFFFFFF) == delete.value:
                sys.exit(0)
        readable = select.select(watch, [], [])[0]
        if 0 in readable and not os.read(0, 4096):
            sys.exit(0)


if __name__ == "__main__":
    main()
