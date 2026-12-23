# The DeskOS desk helper for Linux on X11 (M3-T04).
#
# Run by the adapter as `python3 -I helper.py`. Python's standard library
# only: Xlib and XRandR through ctypes, so nothing is compiled or installed.
# It speaks the JSON-lines protocol of @deskos/os-helper on stdin and stdout
# and only does what it is asked: screens, windows (EWMH), placing them,
# virtual desktops, and hotkeys. Every decision is made in TypeScript.
# Design: docs/DECISIONS.md "Linux adapter (M3-T04)".

import ctypes
import ctypes.util
import json
import os
import select
import sys
import time

EXIT_NO_DISPLAY = 4
EXIT_NO_XLIB = 5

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


def fail(code, message):
    sys.stderr.write(message + "\n")
    sys.stderr.flush()
    sys.exit(code)


def load(name, soname):
    try:
        return ctypes.CDLL(ctypes.util.find_library(name) or soname)
    except OSError:
        try:
            return ctypes.CDLL(soname)
        except OSError:
            return None


x = load("X11", "libX11.so.6")
if x is None:
    fail(EXIT_NO_XLIB, "libX11 is not installed.")
xrandr = load("Xrandr", "libXrandr.so.2")


# ---- Xlib types ------------------------------------------------------------


class XErrorEvent(ctypes.Structure):
    _fields_ = [
        ("type", c_int),
        ("display", c_void_p),
        ("resourceid", c_ulong),
        ("serial", c_ulong),
        ("error_code", ctypes.c_ubyte),
        ("request_code", ctypes.c_ubyte),
        ("minor_code", ctypes.c_ubyte),
    ]


class XKeyEvent(ctypes.Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("window", Window),
        ("root", Window),
        ("subwindow", Window),
        ("time", c_ulong),
        ("x", c_int),
        ("y", c_int),
        ("x_root", c_int),
        ("y_root", c_int),
        ("state", c_uint),
        ("keycode", c_uint),
        ("same_screen", c_int),
    ]


class XClientMessageData(ctypes.Union):
    _fields_ = [("b", ctypes.c_char * 20), ("s", ctypes.c_short * 10), ("l", c_long * 5)]


class XClientMessageEvent(ctypes.Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("window", Window),
        ("message_type", Atom),
        ("format", c_int),
        ("data", XClientMessageData),
    ]


class XPropertyEvent(ctypes.Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("window", Window),
        ("atom", Atom),
        ("time", c_ulong),
        ("state", c_int),
    ]


class XEvent(ctypes.Union):
    _fields_ = [
        ("type", c_int),
        ("xkey", XKeyEvent),
        ("xclient", XClientMessageEvent),
        ("xproperty", XPropertyEvent),
        ("pad", c_long * 24),
    ]


class XClassHint(ctypes.Structure):
    _fields_ = [("res_name", c_void_p), ("res_class", c_void_p)]


class XWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("x", c_int),
        ("y", c_int),
        ("width", c_int),
        ("height", c_int),
        ("border_width", c_int),
        ("depth", c_int),
        ("visual", c_void_p),
        ("root", Window),
        ("class_", c_int),
        ("bit_gravity", c_int),
        ("win_gravity", c_int),
        ("backing_store", c_int),
        ("backing_planes", c_ulong),
        ("backing_pixel", c_ulong),
        ("save_under", c_int),
        ("colormap", c_ulong),
        ("map_installed", c_int),
        ("map_state", c_int),
        ("all_event_masks", c_long),
        ("your_event_mask", c_long),
        ("do_not_propagate_mask", c_long),
        ("override_redirect", c_int),
        ("screen", c_void_p),
    ]


class XRRMonitorInfo(ctypes.Structure):
    _fields_ = [
        ("name", Atom),
        ("primary", c_int),
        ("automatic", c_int),
        ("noutput", c_int),
        ("x", c_int),
        ("y", c_int),
        ("width", c_int),
        ("height", c_int),
        ("mwidth", c_int),
        ("mheight", c_int),
        ("outputs", c_void_p),
    ]


ERROR_HANDLER = ctypes.CFUNCTYPE(c_int, c_void_p, POINTER(XErrorEvent))


def proto(fn, restype, argtypes):
    fn.restype = restype
    fn.argtypes = argtypes


proto(x.XOpenDisplay, c_void_p, [c_char_p])
proto(x.XDefaultRootWindow, Window, [c_void_p])
proto(x.XDefaultScreen, c_int, [c_void_p])
proto(x.XDisplayWidth, c_int, [c_void_p, c_int])
proto(x.XDisplayHeight, c_int, [c_void_p, c_int])
proto(x.XInternAtom, Atom, [c_void_p, c_char_p, c_int])
proto(x.XGetAtomName, c_void_p, [c_void_p, Atom])
proto(
    x.XGetWindowProperty,
    c_int,
    [
        c_void_p,
        Window,
        Atom,
        c_long,
        c_long,
        c_int,
        Atom,
        POINTER(Atom),
        POINTER(c_int),
        POINTER(c_ulong),
        POINTER(c_ulong),
        POINTER(c_void_p),
    ],
)
proto(x.XFree, c_int, [c_void_p])
proto(x.XSendEvent, c_int, [c_void_p, Window, c_int, c_long, POINTER(XEvent)])
proto(x.XFlush, c_int, [c_void_p])
proto(x.XSync, c_int, [c_void_p, c_int])
proto(
    x.XGetGeometry,
    c_int,
    [
        c_void_p,
        c_ulong,
        POINTER(Window),
        POINTER(c_int),
        POINTER(c_int),
        POINTER(c_uint),
        POINTER(c_uint),
        POINTER(c_uint),
        POINTER(c_uint),
    ],
)
proto(
    x.XTranslateCoordinates,
    c_int,
    [c_void_p, Window, Window, c_int, c_int, POINTER(c_int), POINTER(c_int), POINTER(Window)],
)
proto(x.XGetWindowAttributes, c_int, [c_void_p, Window, POINTER(XWindowAttributes)])
proto(
    x.XQueryTree,
    c_int,
    [c_void_p, Window, POINTER(Window), POINTER(Window), POINTER(c_void_p), POINTER(c_uint)],
)
proto(x.XGetClassHint, c_int, [c_void_p, Window, POINTER(XClassHint)])
proto(x.XGrabKey, c_int, [c_void_p, c_int, c_uint, Window, c_int, c_int, c_int])
proto(x.XUngrabKey, c_int, [c_void_p, c_int, c_uint, Window])
proto(x.XKeysymToKeycode, ctypes.c_ubyte, [c_void_p, c_ulong])
proto(x.XSetErrorHandler, c_void_p, [ERROR_HANDLER])
proto(x.XPending, c_int, [c_void_p])
proto(x.XNextEvent, c_int, [c_void_p, POINTER(XEvent)])
proto(x.XConnectionNumber, c_int, [c_void_p])
proto(x.XSelectInput, c_int, [c_void_p, Window, c_long])
proto(x.XMoveResizeWindow, c_int, [c_void_p, Window, c_int, c_int, c_uint, c_uint])
proto(x.XRaiseWindow, c_int, [c_void_p, Window])
proto(x.XMapRaised, c_int, [c_void_p, Window])
proto(x.XkbSetDetectableAutoRepeat, c_int, [c_void_p, c_int, POINTER(c_int)])

if xrandr is not None:
    try:
        proto(xrandr.XRRQueryExtension, c_int, [c_void_p, POINTER(c_int), POINTER(c_int)])
        proto(xrandr.XRRGetMonitors, POINTER(XRRMonitorInfo), [c_void_p, Window, c_int, POINTER(c_int)])
        proto(xrandr.XRRFreeMonitors, None, [POINTER(XRRMonitorInfo)])
        proto(xrandr.XRRSelectInput, None, [c_void_p, Window, c_int])
        proto(xrandr.XRRUpdateConfiguration, c_int, [POINTER(XEvent)])
    except AttributeError:
        # An XRandR older than 1.5 has no monitors: the whole screen is one.
        xrandr = None

SUCCESS = 0
ANY_PROPERTY_TYPE = 0
BAD_ACCESS = 10
KEY_PRESS = 2
KEY_RELEASE = 3
PROPERTY_NOTIFY = 28
IS_VIEWABLE = 2
GRAB_MODE_ASYNC = 1
PROPERTY_CHANGE_MASK = 1 << 22
SUBSTRUCTURE_NOTIFY_MASK = 1 << 19
SUBSTRUCTURE_REDIRECT_MASK = 1 << 20
CLIENT_MESSAGE = 33
LOCK_MASK = 2
NUM_LOCK_MASK = 16
HOTKEY_MODIFIERS = 1 | 4 | 8 | 64
ALL_DESKTOPS = 0xFFFFFFFF
SOURCE_PAGER = 2
NORTH_WEST = 1
STATE_REMOVE = 0
STATE_ADD = 1

dpy = None
root = 0
errors = []
error_handler = None
atoms = {}
names = {}
hotkeys = {}
# Hotkey keys held down: keycode to the X time of its last press.
held_down = {}
rr_event_base = None


@ERROR_HANDLER
def on_error(_display, event):
    # Errors arrive late: a request fails after it was sent. Kept for whoever asked.
    errors.append(event.contents.error_code)
    return 0


def write(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=True, separators=(",", ":")) + "\n")
    sys.stdout.flush()


class Failure(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code


# ---- Properties ------------------------------------------------------------


def atom(name):
    value = atoms.get(name)
    if value is None:
        value = x.XInternAtom(dpy, name.encode("ascii"), 0)
        atoms[name] = value
        names[value] = name
    return value


def atom_name(value):
    name = names.get(value)
    if name is None:
        raw = x.XGetAtomName(dpy, value)
        if not raw:
            return ""
        try:
            name = ctypes.string_at(raw).decode("utf-8", "replace")
        finally:
            x.XFree(raw)
        names[value] = name
    return name


def prop(win, name, kind=None, length=1 << 16):
    """A property's items: ints for format 32 and 16, bytes for format 8; None when absent."""
    actual = Atom()
    fmt = c_int()
    count = c_ulong()
    after = c_ulong()
    data = c_void_p()
    wanted = ANY_PROPERTY_TYPE if kind is None else atom(kind)
    status = x.XGetWindowProperty(
        dpy, win, atom(name), 0, length, 0, wanted,
        byref(actual), byref(fmt), byref(count), byref(after), byref(data),
    )
    if status != SUCCESS or not data.value:
        return None
    try:
        n = count.value
        if fmt.value == 32:
            items = ctypes.cast(data, POINTER(c_ulong))
            # Xlib hands 32-bit items over in longs; the high half is noise.
            return [items[i] & 0xFFFFFFFF for i in range(n)]
        if fmt.value == 16:
            items = ctypes.cast(data, POINTER(ctypes.c_ushort))
            return [items[i] for i in range(n)]
        return ctypes.string_at(data, n)
    finally:
        x.XFree(data)


def prop_one(win, name, kind=None):
    items = prop(win, name, kind, 1)
    return items[0] if isinstance(items, list) and items else None


def prop_text(win):
    raw = prop(win, "_NET_WM_NAME", "UTF8_STRING")
    if isinstance(raw, bytes):
        return raw.decode("utf-8", "replace")
    raw = prop(win, "WM_NAME")
    if isinstance(raw, bytes):
        try:
            return raw.decode("utf-8")
        except UnicodeDecodeError:
            return raw.decode("latin-1")
    return ""


def class_hint(win):
    hint = XClassHint()
    if not x.XGetClassHint(dpy, win, byref(hint)):
        return ["", ""]
    out = []
    for pointer in (hint.res_name, hint.res_class):
        if pointer:
            out.append(ctypes.string_at(pointer).decode("utf-8", "replace"))
            x.XFree(pointer)
        else:
            out.append("")
    return out


def extents(win, name):
    items = prop(win, name, "CARDINAL", 4)
    if isinstance(items, list) and len(items) == 4:
        # Left, right, top, bottom.
        return [int(v) for v in items]
    return [0, 0, 0, 0]


def signed(value):
    return value - (1 << 32) if value >= 1 << 31 else value


# ---- Screens ---------------------------------------------------------------


def supported():
    items = prop(root, "_NET_SUPPORTED", "ATOM")
    return set(atom_name(a) for a in items) if isinstance(items, list) else set()


def current_desktop():
    value = prop_one(root, "_NET_CURRENT_DESKTOP", "CARDINAL")
    return int(value) if value is not None else 0


def desktop_count():
    value = prop_one(root, "_NET_NUMBER_OF_DESKTOPS", "CARDINAL")
    return int(value) if value is not None else 1


def rects(items):
    if not isinstance(items, list):
        return []
    return [
        {"x": signed(items[i]), "y": signed(items[i + 1]), "width": items[i + 2], "height": items[i + 3]}
        for i in range(0, len(items) - 3, 4)
    ]


def intersect(a, b):
    left = max(a["x"], b["x"])
    top = max(a["y"], b["y"])
    right = min(a["x"] + a["width"], b["x"] + b["width"])
    bottom = min(a["y"] + a["height"], b["y"] + b["height"])
    if right <= left or bottom <= top:
        return None
    return {"x": left, "y": top, "width": right - left, "height": bottom - top}


def inside(inner, outer):
    return (
        inner["x"] >= outer["x"]
        and inner["y"] >= outer["y"]
        and inner["x"] + inner["width"] <= outer["x"] + outer["width"]
        and inner["y"] + inner["height"] <= outer["y"] + outer["height"]
    )


def scale():
    """The desktop's text scale (Xft.dpi), the closest thing X11 has to a screen scale."""
    raw = prop(root, "RESOURCE_MANAGER", "STRING")
    if isinstance(raw, bytes):
        for line in raw.decode("latin-1").splitlines():
            key, _, value = line.partition(":")
            if key.strip() == "Xft.dpi":
                try:
                    dpi = float(value.strip())
                except ValueError:
                    break
                if dpi > 0:
                    return round(dpi / 96.0 * 4) / 4.0 or 1.0
    return 1.0


def op_monitors(_args):
    found = []
    if xrandr is not None:
        count = c_int()
        info = xrandr.XRRGetMonitors(dpy, root, 1, byref(count))
        if info:
            try:
                for i in range(count.value):
                    m = info[i]
                    found.append({
                        "id": atom_name(m.name) or ("monitor-%d" % i),
                        "primary": bool(m.primary),
                        "bounds": {"x": m.x, "y": m.y, "width": m.width, "height": m.height},
                    })
            finally:
                xrandr.XRRFreeMonitors(info)
    if not found:
        screen = x.XDefaultScreen(dpy)
        found.append({
            "id": "screen",
            "primary": True,
            "bounds": {
                "x": 0,
                "y": 0,
                "width": x.XDisplayWidth(dpy, screen),
                "height": x.XDisplayHeight(dpy, screen),
            },
        })
    desktop = current_desktop()
    # GNOME and its relatives publish one work area per monitor; the standard
    # one spans every monitor, so it is only a fallback.
    per_monitor = rects(prop(root, "_GTK_WORKAREAS_D%d" % desktop, "CARDINAL"))
    whole = rects(prop(root, "_NET_WORKAREA", "CARDINAL"))
    common = whole[desktop] if desktop < len(whole) else None
    text = scale()
    for m in found:
        area = None
        for candidate in per_monitor:
            if inside(candidate, m["bounds"]):
                area = candidate
                break
        if area is None and common is not None:
            area = intersect(common, m["bounds"])
        m["workArea"] = area or dict(m["bounds"])
        m["scale"] = text
    return found


# ---- Windows ---------------------------------------------------------------


def client_rect(win):
    parent = Window()
    gx, gy = c_int(), c_int()
    width, height, border, depth = c_uint(), c_uint(), c_uint(), c_uint()
    if not x.XGetGeometry(dpy, win, byref(parent), byref(gx), byref(gy), byref(width), byref(height), byref(border), byref(depth)):
        return None
    rx, ry = c_int(), c_int()
    child = Window()
    if not x.XTranslateCoordinates(dpy, win, root, 0, 0, byref(rx), byref(ry), byref(child)):
        return None
    return [rx.value, ry.value, width.value, height.value]


def visible_rect(win):
    """What the owner sees: the client plus the window manager's frame, minus GTK's shadows."""
    client = client_rect(win)
    if client is None:
        return None
    left, right, top, bottom = extents(win, "_NET_FRAME_EXTENTS")
    gl, gr, gt, gb = extents(win, "_GTK_FRAME_EXTENTS")
    return {
        "x": client[0] - left + gl,
        "y": client[1] - top + gt,
        "width": max(1, client[2] + left + right - gl - gr),
        "height": max(1, client[3] + top + bottom - gt - gb),
    }


def attributes(win):
    attrs = XWindowAttributes()
    if not x.XGetWindowAttributes(dpy, win, byref(attrs)):
        return None
    return attrs


def viewable(win):
    attrs = attributes(win)
    return attrs is not None and attrs.map_state == IS_VIEWABLE


def bare_top_level(win):
    """Without a window manager: a mapped window with a class, not a menu or tooltip."""
    attrs = attributes(win)
    if attrs is None or attrs.map_state != IS_VIEWABLE or attrs.override_redirect:
        return False
    return class_hint(win) != ["", ""]


def client_windows():
    """Front to back. From the window manager when there is one, else the screen's top windows."""
    stacking = prop(root, "_NET_CLIENT_LIST_STACKING", "WINDOW")
    if not isinstance(stacking, list):
        stacking = prop(root, "_NET_CLIENT_LIST", "WINDOW")
    if isinstance(stacking, list):
        return list(reversed(stacking)), True
    parent, grand = Window(), Window()
    children = c_void_p()
    count = c_uint()
    if not x.XQueryTree(dpy, root, byref(parent), byref(grand), byref(children), byref(count)):
        return [], False
    try:
        items = ctypes.cast(children, POINTER(Window))
        found = [items[i] for i in range(count.value)]
    finally:
        if children.value:
            x.XFree(children)
    found = [w for w in found if bare_top_level(w)]
    return list(reversed(found)), False


def exe_of(pid):
    if pid <= 0:
        return ""
    try:
        return os.readlink("/proc/%d/exe" % pid)
    except OSError:
        return ""


def describe(win, managed):
    rect = visible_rect(win)
    if rect is None:
        return None
    pid = prop_one(win, "_NET_WM_PID", "CARDINAL") or 0
    desktop = prop_one(win, "_NET_WM_DESKTOP", "CARDINAL")
    types = prop(win, "_NET_WM_WINDOW_TYPE", "ATOM")
    states = prop(win, "_NET_WM_STATE", "ATOM")
    return {
        "id": int(win),
        "pid": int(pid),
        "wmClass": class_hint(win),
        "title": prop_text(win),
        "types": [atom_name(a) for a in types] if isinstance(types, list) else [],
        "states": [atom_name(a) for a in states] if isinstance(states, list) else [],
        "desktop": -1 if desktop is None or desktop == ALL_DESKTOPS else int(desktop),
        "viewable": viewable(win),
        "managed": managed,
        "rect": rect,
        "exe": exe_of(int(pid)),
    }


def op_windows(_args):
    found, managed = client_windows()
    out = []
    for win in found:
        del errors[:]
        info = describe(win, managed)
        # A window that closed while it was read is simply left out.
        if info is not None and not errors:
            out.append(info)
    active = prop_one(root, "_NET_ACTIVE_WINDOW", "WINDOW")
    return {
        "windows": out,
        "desktop": current_desktop(),
        "desktops": desktop_count(),
        "active": int(active or 0),
        "managed": managed,
    }


def send(win, message, data):
    event = XEvent()
    event.xclient.type = CLIENT_MESSAGE
    event.xclient.window = win
    event.xclient.message_type = atom(message)
    event.xclient.format = 32
    for i, value in enumerate(data[:5]):
        event.xclient.data.l[i] = value
    x.XSendEvent(dpy, root, 0, SUBSTRUCTURE_NOTIFY_MASK | SUBSTRUCTURE_REDIRECT_MASK, byref(event))


def window_arg(args):
    win = args.get("window")
    if not isinstance(win, int) or isinstance(win, bool) or win <= 0:
        raise Failure("bad_args", "Needs a window.")
    del errors[:]
    if client_rect(win) is None or errors:
        raise Failure("gone", "The window is gone.")
    return win


def rect_arg(args):
    r = args.get("rect")
    if not isinstance(r, dict):
        raise Failure("bad_args", "Needs a rect.")
    try:
        out = dict((k, int(round(float(r[k])))) for k in ("x", "y", "width", "height"))
    except (KeyError, TypeError, ValueError):
        raise Failure("bad_args", "Needs a rect.")
    if out["width"] < 1 or out["height"] < 1:
        raise Failure("bad_args", "Needs a rect.")
    return out


def has_state(win, name):
    states = prop(win, "_NET_WM_STATE", "ATOM")
    return isinstance(states, list) and atom(name) in states


def move_to_desktop(win, desktop):
    count = desktop_count()
    if desktop >= count:
        # Ask for more desktops; the window manager may refuse.
        send(root, "_NET_NUMBER_OF_DESKTOPS", [desktop + 1, 0, 0, 0, 0])
        x.XSync(dpy, 0)
        for _ in range(10):
            if desktop_count() > desktop:
                break
            time.sleep(0.05)
        if desktop_count() <= desktop:
            raise Failure("desktops", "The window manager has %d desktops and did not add more." % count)
    send(win, "_NET_WM_DESKTOP", [desktop, SOURCE_PAGER, 0, 0, 0])


def op_place(args):
    win = window_arg(args)
    target = rect_arg(args)
    ewmh = supported()
    managed = "_NET_CLIENT_LIST" in ewmh or "_NET_CLIENT_LIST_STACKING" in ewmh
    desktop = args.get("desktop")
    current = current_desktop()
    if isinstance(desktop, int) and not isinstance(desktop, bool) and desktop >= 0 and managed:
        own = prop_one(win, "_NET_WM_DESKTOP", "CARDINAL")
        if own != ALL_DESKTOPS and own != desktop:
            move_to_desktop(win, desktop)
    else:
        desktop = current
    # A maximized or full-screen window ignores moves.
    for pair in (("_NET_WM_STATE_MAXIMIZED_VERT", "_NET_WM_STATE_MAXIMIZED_HORZ"), ("_NET_WM_STATE_FULLSCREEN", None)):
        if has_state(win, pair[0]):
            send(win, "_NET_WM_STATE", [STATE_REMOVE, atom(pair[0]), atom(pair[1]) if pair[1] else 0, SOURCE_PAGER, 0])
    left, right, top, bottom = extents(win, "_NET_FRAME_EXTENTS")
    gl, gr, gt, gb = extents(win, "_GTK_FRAME_EXTENTS")
    fx = target["x"] - gl
    fy = target["y"] - gt
    width = max(1, target["width"] - left - right + gl + gr)
    height = max(1, target["height"] - top - bottom + gt + gb)
    if "_NET_MOVERESIZE_WINDOW" in ewmh:
        # Gravity NorthWest: x and y are the frame's corner, the size is the client's.
        flags = NORTH_WEST | (0xF << 8) | (SOURCE_PAGER << 12)
        send(win, "_NET_MOVERESIZE_WINDOW", [flags, fx, fy, width, height])
    else:
        # ICCCM: with NorthWest gravity a request's corner is the frame's corner too.
        x.XMoveResizeWindow(dpy, win, fx, fy, width, height)
    if args.get("maximize") is True and managed:
        send(win, "_NET_WM_STATE", [STATE_ADD, atom("_NET_WM_STATE_MAXIMIZED_VERT"), atom("_NET_WM_STATE_MAXIMIZED_HORZ"), SOURCE_PAGER, 0])
    if args.get("raise") is True and desktop == current:
        if "_NET_ACTIVE_WINDOW" in ewmh:
            send(win, "_NET_ACTIVE_WINDOW", [SOURCE_PAGER, 0, 0, 0, 0])
        else:
            x.XMapRaised(dpy, win)
    x.XSync(dpy, 0)
    return None


def op_focus(args):
    win = window_arg(args)
    ewmh = supported()
    own = prop_one(win, "_NET_WM_DESKTOP", "CARDINAL")
    if own is not None and own != ALL_DESKTOPS and own != current_desktop() and "_NET_CURRENT_DESKTOP" in ewmh:
        send(root, "_NET_CURRENT_DESKTOP", [int(own), 0, 0, 0, 0])
    if "_NET_ACTIVE_WINDOW" not in ewmh:
        x.XMapRaised(dpy, win)
        x.XSync(dpy, 0)
        return {"focused": True}
    send(win, "_NET_ACTIVE_WINDOW", [SOURCE_PAGER, 0, 0, 0, 0])
    x.XSync(dpy, 0)
    # The window manager answers a moment later.
    for _ in range(10):
        if prop_one(root, "_NET_ACTIVE_WINDOW", "WINDOW") == win:
            return {"focused": True}
        time.sleep(0.05)
    return {"focused": False}


def op_close(args):
    win = window_arg(args)
    if "_NET_CLOSE_WINDOW" in supported():
        send(win, "_NET_CLOSE_WINDOW", [0, SOURCE_PAGER, 0, 0, 0])
    else:
        # No window manager: ask the window itself (ICCCM WM_DELETE_WINDOW).
        event = XEvent()
        event.xclient.type = CLIENT_MESSAGE
        event.xclient.window = win
        event.xclient.message_type = atom("WM_PROTOCOLS")
        event.xclient.format = 32
        event.xclient.data.l[0] = atom("WM_DELETE_WINDOW")
        event.xclient.data.l[1] = 0
        x.XSendEvent(dpy, win, 0, 0, byref(event))
    x.XSync(dpy, 0)
    return None


# ---- Hotkeys ---------------------------------------------------------------


def grab_variants(modifiers):
    return [modifiers, modifiers | LOCK_MASK, modifiers | NUM_LOCK_MASK, modifiers | LOCK_MASK | NUM_LOCK_MASK]


def ungrab(keycode, modifiers):
    for variant in grab_variants(modifiers):
        x.XUngrabKey(dpy, keycode, variant, root)


def op_register_hotkey(args):
    hid = args.get("hotkey")
    keysym = args.get("keysym")
    modifiers = args.get("modifiers")
    if not all(isinstance(v, int) and not isinstance(v, bool) for v in (hid, keysym, modifiers)):
        raise Failure("bad_args", "registerHotkey needs hotkey, keysym, and modifiers.")
    keycode = x.XKeysymToKeycode(dpy, keysym)
    if keycode == 0:
        raise Failure("nokey", "This keyboard has no such key.")
    old = hotkeys.pop(hid, None)
    if old is not None:
        ungrab(old[0], old[1])
    del errors[:]
    for variant in grab_variants(modifiers):
        x.XGrabKey(dpy, keycode, variant, root, 0, GRAB_MODE_ASYNC, GRAB_MODE_ASYNC)
    x.XSync(dpy, 0)
    if errors:
        failed = list(errors)
        ungrab(keycode, modifiers)
        x.XSync(dpy, 0)
        del errors[:]
        if BAD_ACCESS in failed:
            raise Failure("taken", "Another program already uses this hotkey.")
        raise Failure("refused", "X refused the hotkey (error %d)." % failed[0])
    hotkeys[hid] = (keycode, modifiers)
    return None


def op_unregister_hotkey(args):
    held = hotkeys.pop(args.get("hotkey"), None)
    if held is not None:
        ungrab(held[0], held[1])
        x.XSync(dpy, 0)
    return None


# ---- Requests and events ---------------------------------------------------

def wm_name():
    """The running window manager's name (EWMH), or None without one."""
    check = prop_one(root, "_NET_SUPPORTING_WM_CHECK", "WINDOW")
    if not check:
        return None
    del errors[:]
    raw = prop(check, "_NET_WM_NAME", "UTF8_STRING")
    if errors or not isinstance(raw, bytes):
        return None
    return raw.decode("utf-8", "replace")


OPS = {
    "ping": lambda _a: {"pid": os.getpid(), "wm": wm_name()},
    "monitors": op_monitors,
    "windows": op_windows,
    "place": op_place,
    "focus": op_focus,
    "close": op_close,
    "registerHotkey": op_register_hotkey,
    "unregisterHotkey": op_unregister_hotkey,
}


def handle(line):
    try:
        request = json.loads(line.decode("utf-8"))
    except ValueError:
        return
    if not isinstance(request, dict):
        return
    rid = request.get("id")
    op = request.get("op")
    if not isinstance(rid, int) or not isinstance(op, str):
        return
    fn = OPS.get(op)
    if fn is None:
        write({"id": rid, "ok": False, "error": "Unknown op: %s" % op, "code": "unknown_op"})
        return
    try:
        value = fn(request)
    except Failure as err:
        write({"id": rid, "ok": False, "error": str(err), "code": err.code})
        return
    except Exception as err:  # A bug here must not take the hotkeys down with it.
        write({"id": rid, "ok": False, "error": "%s: %s" % (type(err).__name__, err), "code": "exception"})
        return
    write({"id": rid, "ok": True, "value": value})


def work_area_atoms():
    return set([atom("_NET_WORKAREA")] + [atom("_GTK_WORKAREAS_D%d" % i) for i in range(16)])


def repeated(keycode, when):
    """A key held down repeats its press; one press is one hotkey. A lost release expires."""
    last = held_down.get(keycode)
    held_down[keycode] = when
    return last is not None and (when - last) & 0xFFFFFFFF < 1000


def drain(event, watched):
    while x.XPending(dpy) > 0:
        x.XNextEvent(dpy, byref(event))
        kind = event.type
        if kind == KEY_PRESS:
            keycode = event.xkey.keycode
            state = event.xkey.state & HOTKEY_MODIFIERS
            for hid, held in hotkeys.items():
                if held[0] == keycode and held[1] == state:
                    if not repeated(keycode, event.xkey.time):
                        write({"event": "hotkey", "hotkey": hid})
                    break
        elif kind == KEY_RELEASE:
            held_down.pop(event.xkey.keycode, None)
        elif kind == PROPERTY_NOTIFY:
            if event.xproperty.atom in watched:
                write({"event": "displays"})
        elif rr_event_base is not None and kind in (rr_event_base, rr_event_base + 1):
            if kind == rr_event_base:
                # Keeps Xlib's idea of the screen size current.
                xrandr.XRRUpdateConfiguration(byref(event))
            write({"event": "displays"})


def main():
    global dpy, root, error_handler, rr_event_base
    dpy = x.XOpenDisplay(None)
    if not dpy:
        fail(EXIT_NO_DISPLAY, "Cannot open the X display %s." % os.environ.get("DISPLAY", "(DISPLAY is not set)"))
    error_handler = on_error
    x.XSetErrorHandler(error_handler)
    root = x.XDefaultRootWindow(dpy)
    # A held key then repeats as presses alone, without a release between them.
    x.XkbSetDetectableAutoRepeat(dpy, 1, None)
    x.XSelectInput(dpy, root, PROPERTY_CHANGE_MASK)
    if xrandr is not None:
        base, error_base = c_int(), c_int()
        if xrandr.XRRQueryExtension(dpy, byref(base), byref(error_base)):
            rr_event_base = base.value
            # Screen, CRTC, and output changes.
            xrandr.XRRSelectInput(dpy, root, 1 | 2 | 4)
    watched = work_area_atoms()
    write({"event": "ready", "protocol": 1, "pid": os.getpid(), "wm": wm_name(), "randr": xrandr is not None})
    xfd = x.XConnectionNumber(dpy)
    event = XEvent()
    pending = b""
    while True:
        drain(event, watched)
        readable = select.select([0, xfd], [], [])[0]
        if 0 in readable:
            chunk = os.read(0, 65536)
            if not chunk:
                # The daemon is gone.
                sys.exit(0)
            pending += chunk
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                line = line.strip()
                if line:
                    handle(line)


if __name__ == "__main__":
    main()
