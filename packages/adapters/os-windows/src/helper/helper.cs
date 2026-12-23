// The Win32 side of @deskos/os-windows. Windows PowerShell 5.1 compiles this
// once at start (helper.ps1), then Run reads one JSON request per line on
// stdin and writes one JSON line per answer or event on stdout. It only does
// what needs Win32; every decision (which window, which zone, what to launch)
// is made in TypeScript (windows-os-adapter.ts), where it is tested on every OS.
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace DeskOs
{
    public sealed class HelperError : Exception
    {
        public readonly string Code;

        public HelperError(string code, string message) : base(message)
        {
            Code = code;
        }
    }

    public static class WindowsHelper
    {
        const int Protocol = 1;
        static readonly object WriteLock = new object();
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024 };
        static StreamWriter output;
        static HotkeyWindow window;
        static Action<string, string, string> toast;

        public static void Run(TextReader input, Action<string, string, string> notify)
        {
            toast = notify;
            output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            output.AutoFlush = true;
            UseUserEnvironment();
            UsePerMonitorDpi();
            window = HotkeyWindow.Start(Emit);
            var ready = new Dictionary<string, object>();
            ready["event"] = "ready";
            ready["protocol"] = Protocol;
            ready["pid"] = Process.GetCurrentProcess().Id;
            Emit(ready);
            string line;
            while ((line = input.ReadLine()) != null)
            {
                if (line.Trim().Length == 0) continue;
                Handle(line);
            }
            // stdin closed: the daemon is gone, so the hotkeys go with this process.
            window.Stop();
        }

        internal static void Emit(object message)
        {
            string text = Json.Serialize(message);
            lock (WriteLock)
            {
                output.Write(text);
                output.Write('\n');
            }
        }

        static void Handle(string line)
        {
            object id = null;
            try
            {
                var request = Json.DeserializeObject(line) as Dictionary<string, object>;
                if (request == null) throw new HelperError("bad_request", "Expected a JSON object.");
                request.TryGetValue("id", out id);
                object op;
                request.TryGetValue("op", out op);
                object value = Dispatch(op as string, request);
                var reply = new Dictionary<string, object>();
                reply["id"] = id;
                reply["ok"] = true;
                reply["value"] = value;
                Emit(reply);
            }
            catch (Exception caught)
            {
                Exception e = caught;
                while (e is TargetInvocationException && e.InnerException != null) e = e.InnerException;
                var reply = new Dictionary<string, object>();
                reply["id"] = id;
                reply["ok"] = false;
                reply["error"] = e.Message;
                var helperError = e as HelperError;
                if (helperError != null) reply["code"] = helperError.Code;
                var win32 = e as Win32Exception;
                if (win32 != null) reply["native"] = win32.NativeErrorCode;
                Emit(reply);
            }
        }

        static object Dispatch(string op, Dictionary<string, object> r)
        {
            switch (op)
            {
                case "ping":
                    return Map("pid", Process.GetCurrentProcess().Id);
                case "monitors":
                    return Monitors();
                case "windows":
                    return Windows(Bool(r, "folders"));
                case "apps":
                    return Apps();
                case "findExe":
                    return FindExe(Str(r, "name"));
                case "defaultBrowser":
                    return DefaultBrowser();
                case "launch":
                    return Launch(Str(r, "file"), OptStr(r, "params"), OptStr(r, "cwd"));
                case "place":
                    return Place(Long(r, "hwnd"), RectArg(r, "rect"), Bool(r, "maximize"));
                case "focus":
                    return Focus(Long(r, "hwnd"));
                case "close":
                    // Asks, as the close button does: the app may still ask to save.
                    Native.PostMessage(new IntPtr(Long(r, "hwnd")), 0x0010, IntPtr.Zero, IntPtr.Zero);
                    return null;
                case "registerHotkey":
                    window.Register((int)Long(r, "hotkey"), (uint)Long(r, "modifiers"), (uint)Long(r, "vk"));
                    return null;
                case "unregisterHotkey":
                    window.Unregister((int)Long(r, "hotkey"));
                    return null;
                case "notify":
                    toast(Str(r, "title"), OptStr(r, "body") ?? "", OptStr(r, "tag") ?? "");
                    return null;
                default:
                    throw new HelperError("unknown_op", "Unknown op: " + op);
            }
        }

        // ---- Arguments -------------------------------------------------------

        static Dictionary<string, object> Map(string key, object value)
        {
            var m = new Dictionary<string, object>();
            m[key] = value;
            return m;
        }

        static string Str(Dictionary<string, object> r, string key)
        {
            string s = OptStr(r, key);
            if (s == null) throw new HelperError("bad_request", "Missing " + key + ".");
            return s;
        }

        static string OptStr(Dictionary<string, object> r, string key)
        {
            object v;
            return r.TryGetValue(key, out v) ? v as string : null;
        }

        static long Long(Dictionary<string, object> r, string key)
        {
            object v;
            if (!r.TryGetValue(key, out v) || v == null) throw new HelperError("bad_request", "Missing " + key + ".");
            return Convert.ToInt64(v);
        }

        static bool Bool(Dictionary<string, object> r, string key)
        {
            object v;
            return r.TryGetValue(key, out v) && v is bool && (bool)v;
        }

        static RECT RectArg(Dictionary<string, object> r, string key)
        {
            object v;
            var m = r.TryGetValue(key, out v) ? v as Dictionary<string, object> : null;
            if (m == null) throw new HelperError("bad_request", "Missing " + key + ".");
            int x = (int)Long(m, "x"), y = (int)Long(m, "y");
            return new RECT { Left = x, Top = y, Right = x + (int)Long(m, "width"), Bottom = y + (int)Long(m, "height") };
        }

        static Dictionary<string, object> ToJson(RECT r)
        {
            var m = new Dictionary<string, object>();
            m["x"] = r.Left;
            m["y"] = r.Top;
            m["width"] = r.Right - r.Left;
            m["height"] = r.Bottom - r.Top;
            return m;
        }

        // ---- Process setup ---------------------------------------------------

        // Apps opened by a mode get the owner's normal environment (as from the
        // Start menu), not the daemon's, which may hold dev tool variables.
        static void UseUserEnvironment()
        {
            IntPtr token;
            if (!Native.OpenProcessToken(Process.GetCurrentProcess().Handle, 0x0002 | 0x0004 | 0x0008, out token)) return;
            try
            {
                IntPtr block;
                if (!Native.CreateEnvironmentBlock(out block, token, false)) return;
                try
                {
                    var fresh = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    IntPtr p = block;
                    while (true)
                    {
                        string entry = Marshal.PtrToStringUni(p);
                        if (string.IsNullOrEmpty(entry)) break;
                        p = new IntPtr(p.ToInt64() + (entry.Length + 1) * 2);
                        int eq = entry.IndexOf('=', 1);
                        if (eq > 0) fresh[entry.Substring(0, eq)] = entry.Substring(eq + 1);
                    }
                    if (fresh.Count == 0) return;
                    foreach (DictionaryEntry e in Environment.GetEnvironmentVariables())
                    {
                        string name = (string)e.Key;
                        if (!fresh.ContainsKey(name)) Environment.SetEnvironmentVariable(name, null);
                    }
                    foreach (var kv in fresh) Environment.SetEnvironmentVariable(kv.Key, kv.Value);
                }
                finally
                {
                    Native.DestroyEnvironmentBlock(block);
                }
            }
            finally
            {
                Native.CloseHandle(token);
            }
            try
            {
                Environment.CurrentDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            }
            catch (Exception)
            {
            }
        }

        // Physical pixels everywhere, so monitor and window rectangles agree on
        // every scale factor.
        static void UsePerMonitorDpi()
        {
            try
            {
                if (Native.SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return;
                Native.SetThreadDpiAwarenessContext(new IntPtr(-3));
            }
            catch (EntryPointNotFoundException)
            {
            }
        }

        // ---- Monitors --------------------------------------------------------

        static List<object> Monitors()
        {
            var list = new List<object>();
            Native.MonitorEnumProc each = (IntPtr monitor, IntPtr hdc, ref RECT clip, IntPtr data) =>
            {
                var info = new MONITORINFOEX();
                info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                if (!Native.GetMonitorInfo(monitor, ref info)) return true;
                var m = new Dictionary<string, object>();
                m["id"] = info.szDevice;
                m["primary"] = (info.dwFlags & 1) != 0;
                m["bounds"] = ToJson(info.rcMonitor);
                m["workArea"] = ToJson(info.rcWork);
                m["dpi"] = DpiOf(monitor);
                list.Add(m);
                return true;
            };
            Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, each, IntPtr.Zero);
            GC.KeepAlive(each);
            return list;
        }

        static int DpiOf(IntPtr monitor)
        {
            try
            {
                uint x, y;
                if (Native.GetDpiForMonitor(monitor, 0, out x, out y) == 0 && x > 0) return (int)x;
            }
            catch (DllNotFoundException)
            {
            }
            catch (EntryPointNotFoundException)
            {
            }
            return 96;
        }

        static string MonitorName(IntPtr monitor)
        {
            var info = new MONITORINFOEX();
            info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
            return Native.GetMonitorInfo(monitor, ref info) ? info.szDevice : "";
        }

        // ---- Windows ---------------------------------------------------------

        sealed class ProcessFacts
        {
            public string Name;
            public string Exe;
            public string Aumid;
        }

        // Visible top-level windows, front to back, with the facts TypeScript
        // needs to decide which are app windows.
        static List<object> Windows(bool folders)
        {
            var handles = new List<IntPtr>();
            Native.EnumWindowsProc each = (h, l) =>
            {
                if (Native.IsWindowVisible(h)) handles.Add(h);
                return true;
            };
            Native.EnumWindows(each, IntPtr.Zero);
            GC.KeepAlive(each);
            var processes = new Dictionary<uint, ProcessFacts>();
            Dictionary<long, string> paths = folders ? ExplorerPaths() : null;
            var list = new List<object>();
            foreach (IntPtr h in handles)
            {
                long id = h.ToInt64();
                var w = new Dictionary<string, object>();
                w["hwnd"] = id;
                w["title"] = TitleOf(h);
                w["className"] = ClassOf(h);
                w["style"] = (long)(uint)Native.GetWindowLong(h, -16);
                w["exStyle"] = (long)(uint)Native.GetWindowLong(h, -20);
                w["owned"] = Native.GetWindow(h, 4) != IntPtr.Zero;
                w["cloaked"] = Cloaked(h);
                w["minimized"] = Native.IsIconic(h);
                w["maximized"] = Native.IsZoomed(h);
                uint pid;
                Native.GetWindowThreadProcessId(h, out pid);
                ProcessFacts facts = FactsOf(pid, processes);
                if (facts.Name != null && facts.Name.Equals("ApplicationFrameHost", StringComparison.OrdinalIgnoreCase))
                {
                    // A store app's frame: the app itself is the child from another process.
                    uint inner = HostedPid(h, pid);
                    if (inner != 0)
                    {
                        pid = inner;
                        facts = FactsOf(inner, processes);
                    }
                }
                w["pid"] = (long)pid;
                if (facts.Name != null) w["process"] = facts.Name;
                if (facts.Exe != null) w["exe"] = facts.Exe;
                if (facts.Aumid != null) w["aumid"] = facts.Aumid;
                w["rect"] = ToJson(FrameRect(h));
                w["monitor"] = MonitorName(Native.MonitorFromWindow(h, 2));
                string folder;
                if (paths != null && paths.TryGetValue(id, out folder)) w["folder"] = folder;
                list.Add(w);
            }
            return list;
        }

        static string TitleOf(IntPtr h)
        {
            int length = Native.GetWindowTextLength(h);
            if (length <= 0) return "";
            var sb = new StringBuilder(Math.Min(length, 4096) + 1);
            Native.GetWindowText(h, sb, sb.Capacity);
            return sb.ToString();
        }

        static string ClassOf(IntPtr h)
        {
            var sb = new StringBuilder(256);
            Native.GetClassName(h, sb, sb.Capacity);
            return sb.ToString();
        }

        static bool Cloaked(IntPtr h)
        {
            int cloaked;
            try
            {
                return Native.DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0;
            }
            catch (DllNotFoundException)
            {
                return false;
            }
        }

        // The visible frame, without the invisible resize borders of Windows 10 and 11.
        static RECT FrameRect(IntPtr h)
        {
            RECT r;
            try
            {
                if (Native.DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0) return r;
            }
            catch (DllNotFoundException)
            {
            }
            Native.GetWindowRect(h, out r);
            return r;
        }

        static ProcessFacts FactsOf(uint pid, Dictionary<uint, ProcessFacts> cache)
        {
            ProcessFacts facts;
            if (cache.TryGetValue(pid, out facts)) return facts;
            facts = new ProcessFacts();
            cache[pid] = facts;
            IntPtr process = Native.OpenProcess(0x1000, false, pid);
            if (process == IntPtr.Zero) return facts;
            try
            {
                var sb = new StringBuilder(1024);
                int size = sb.Capacity;
                if (Native.QueryFullProcessImageName(process, 0, sb, ref size))
                {
                    facts.Exe = sb.ToString(0, size);
                    facts.Name = Path.GetFileNameWithoutExtension(facts.Exe);
                }
                try
                {
                    int length = 0;
                    if (Native.GetApplicationUserModelId(process, ref length, null) == 122 && length > 0)
                    {
                        var aumid = new StringBuilder(length);
                        if (Native.GetApplicationUserModelId(process, ref length, aumid) == 0) facts.Aumid = aumid.ToString();
                    }
                }
                catch (EntryPointNotFoundException)
                {
                }
            }
            finally
            {
                Native.CloseHandle(process);
            }
            return facts;
        }

        static uint HostedPid(IntPtr frame, uint framePid)
        {
            uint found = 0;
            Native.EnumWindowsProc each = (child, l) =>
            {
                uint pid;
                Native.GetWindowThreadProcessId(child, out pid);
                if (pid != framePid)
                {
                    found = pid;
                    return false;
                }
                return true;
            };
            Native.EnumChildWindows(frame, each, IntPtr.Zero);
            GC.KeepAlive(each);
            return found;
        }

        // ---- Shell (COM, late bound) -----------------------------------------

        static object Get(object target, string name)
        {
            return target.GetType().InvokeMember(name, BindingFlags.GetProperty, null, target, null);
        }

        static object Call(object target, string name, params object[] args)
        {
            return target.GetType().InvokeMember(name, BindingFlags.InvokeMethod, null, target, args);
        }

        static object Shell()
        {
            Type type = Type.GetTypeFromProgID("Shell.Application");
            if (type == null) throw new HelperError("no_shell", "The Windows shell is not available.");
            return Activator.CreateInstance(type);
        }

        static bool IsFolderPath(string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            if (path.StartsWith(@"\\")) return true;
            return path.Length >= 3 && char.IsLetter(path[0]) && path[1] == ':' && path[2] == '\\';
        }

        // File Explorer windows and the folder each shows. A Windows 11 window
        // with tabs is listed once per tab: keep the tab its title names.
        static Dictionary<long, string> ExplorerPaths()
        {
            var tabs = new Dictionary<long, List<KeyValuePair<string, string>>>();
            try
            {
                object windows = Call(Shell(), "Windows");
                int count = Convert.ToInt32(Get(windows, "Count"));
                for (int i = 0; i < count; i++)
                {
                    try
                    {
                        object w = Call(windows, "Item", i);
                        if (w == null) continue;
                        long hwnd = Convert.ToInt64(Get(w, "HWND"));
                        string path = Get(Get(Get(Get(w, "Document"), "Folder"), "Self"), "Path") as string;
                        if (!IsFolderPath(path)) continue;
                        string name = Get(w, "LocationName") as string ?? "";
                        List<KeyValuePair<string, string>> list;
                        if (!tabs.TryGetValue(hwnd, out list))
                        {
                            list = new List<KeyValuePair<string, string>>();
                            tabs[hwnd] = list;
                        }
                        list.Add(new KeyValuePair<string, string>(name, path));
                    }
                    catch (Exception)
                    {
                    }
                }
            }
            catch (Exception)
            {
            }
            var result = new Dictionary<long, string>();
            foreach (var entry in tabs)
            {
                string title = TitleOf(new IntPtr(entry.Key));
                string chosen = entry.Value[0].Value;
                foreach (var tab in entry.Value)
                {
                    if (tab.Key.Length > 0 && (title == tab.Key || title.StartsWith(tab.Key + " - ", StringComparison.Ordinal)))
                    {
                        chosen = tab.Value;
                        break;
                    }
                }
                result[entry.Key] = chosen;
            }
            return result;
        }

        // Everything the Start menu can launch: name, the id to launch it by,
        // and its .exe when the id says.
        static List<object> Apps()
        {
            var list = new List<object>();
            object folder = Call(Shell(), "NameSpace", "shell:AppsFolder");
            if (folder == null) return list;
            object items = Call(folder, "Items");
            int count = Convert.ToInt32(Get(items, "Count"));
            for (int i = 0; i < count; i++)
            {
                try
                {
                    object item = Call(items, "Item", i);
                    if (item == null) continue;
                    string name = Get(item, "Name") as string;
                    string id = Get(item, "Path") as string;
                    if (string.IsNullOrEmpty(name) || string.IsNullOrEmpty(id)) continue;
                    var app = new Dictionary<string, object>();
                    app["name"] = name;
                    app["id"] = id;
                    string exe = ExeOfAppId(id) ?? LinkTarget(item);
                    if (exe != null) app["exe"] = exe;
                    list.Add(app);
                }
                catch (Exception)
                {
                }
            }
            return list;
        }

        // A Start menu shortcut's .exe (Chrome, VS Code, Edge: their ids are names).
        static string LinkTarget(object item)
        {
            try
            {
                string target = Call(item, "ExtendedProperty", "System.Link.TargetParsingPath") as string;
                if (target != null && target.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && IsFolderPath(target)) return target;
            }
            catch (Exception)
            {
            }
            return null;
        }

        // "{known folder id}\rest\app.exe" or a full path to an .exe.
        static string ExeOfAppId(string id)
        {
            string path = id;
            if (id.StartsWith("{"))
            {
                int close = id.IndexOf('}');
                if (close < 0) return null;
                Guid folderId;
                try
                {
                    folderId = new Guid(id.Substring(0, close + 1));
                }
                catch (FormatException)
                {
                    return null;
                }
                IntPtr root;
                if (Native.SHGetKnownFolderPath(folderId, 0, IntPtr.Zero, out root) != 0) return null;
                try
                {
                    path = Path.Combine(Marshal.PtrToStringUni(root), id.Substring(close + 1).TrimStart('\\'));
                }
                finally
                {
                    Marshal.FreeCoTaskMem(root);
                }
            }
            if (!path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || !IsFolderPath(path)) return null;
            return path;
        }

        // An .exe by name: App Paths first (what Win+R uses), then PATH. Never
        // the current folder.
        static object FindExe(string name)
        {
            string file = name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name : name + ".exe";
            if (file.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) return null;
            var roots = new List<RegistryKey>();
            roots.Add(Registry.CurrentUser);
            roots.Add(Registry.LocalMachine);
            try
            {
                roots.Add(RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry32));
            }
            catch (Exception)
            {
            }
            foreach (RegistryKey root in roots)
            {
                using (RegistryKey key = root.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\App Paths\" + file))
                {
                    if (key == null) continue;
                    string path = key.GetValue(null) as string;
                    if (string.IsNullOrEmpty(path)) continue;
                    path = Environment.ExpandEnvironmentVariables(path.Trim().Trim('"'));
                    if (File.Exists(path)) return path;
                }
            }
            string search = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string raw in search.Split(';'))
            {
                string dir = raw.Trim().Trim('"');
                if (dir.Length == 0) continue;
                try
                {
                    string candidate = Path.Combine(Environment.ExpandEnvironmentVariables(dir), file);
                    if (IsFolderPath(candidate) && File.Exists(candidate)) return candidate;
                }
                catch (Exception)
                {
                }
            }
            return null;
        }

        static object DefaultBrowser()
        {
            string progId = null;
            foreach (string scheme in new[] { "https", "http" })
            {
                foreach (string choice in new[] { "UserChoiceLatest", "UserChoice" })
                {
                    using (RegistryKey key = Registry.CurrentUser.OpenSubKey(
                        @"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\" + scheme + @"\" + choice))
                    {
                        if (key != null) progId = key.GetValue("ProgId") as string;
                    }
                    if (!string.IsNullOrEmpty(progId)) break;
                }
                if (!string.IsNullOrEmpty(progId)) break;
            }
            string command = null;
            if (!string.IsNullOrEmpty(progId))
            {
                using (RegistryKey key = Registry.ClassesRoot.OpenSubKey(progId + @"\shell\open\command"))
                {
                    if (key != null) command = key.GetValue(null) as string;
                }
            }
            var m = new Dictionary<string, object>();
            m["progId"] = progId;
            m["command"] = command;
            return m;
        }

        // ---- Acting on the desk ----------------------------------------------

        static object Launch(string file, string parameters, string cwd)
        {
            var info = new SHELLEXECUTEINFO();
            info.cbSize = Marshal.SizeOf(typeof(SHELLEXECUTEINFO));
            // NOCLOSEPROCESS, NOASYNC, FLAG_NO_UI: a process id when there is one, no error dialogs.
            info.fMask = 0x00000040 | 0x00000100 | 0x00000400;
            info.lpFile = file;
            info.lpParameters = parameters;
            info.lpDirectory = cwd;
            info.nShow = 1;
            if (!Native.ShellExecuteEx(ref info)) throw new Win32Exception(Marshal.GetLastWin32Error());
            int pid = 0;
            if (info.hProcess != IntPtr.Zero)
            {
                pid = Native.GetProcessId(info.hProcess);
                Native.CloseHandle(info.hProcess);
            }
            return Map("pid", pid);
        }

        static bool Near(RECT a, RECT b)
        {
            return Math.Abs(a.Left - b.Left) <= 2 && Math.Abs(a.Top - b.Top) <= 2 &&
                Math.Abs(a.Right - b.Right) <= 2 && Math.Abs(a.Bottom - b.Bottom) <= 2;
        }

        // Moves the window so its visible frame fills target, raising it.
        // Twice when needed: crossing to a monitor with another scale factor
        // changes the borders.
        static object Place(long hwnd, RECT target, bool maximize)
        {
            IntPtr h = new IntPtr(hwnd);
            if (!Native.IsWindow(h)) throw new HelperError("gone", "The window closed.");
            if (Native.IsIconic(h) || Native.IsZoomed(h)) Native.ShowWindow(h, 9);
            for (int pass = 0; pass < 2; pass++)
            {
                RECT outer;
                Native.GetWindowRect(h, out outer);
                RECT frame = FrameRect(h);
                int left = frame.Left - outer.Left, top = frame.Top - outer.Top;
                int right = outer.Right - frame.Right, bottom = outer.Bottom - frame.Bottom;
                if (left < 0 || top < 0 || right < 0 || bottom < 0 || left > 64 || top > 64 || right > 64 || bottom > 64)
                {
                    left = top = right = bottom = 0;
                }
                bool moved = Native.SetWindowPos(h, IntPtr.Zero,
                    target.Left - left, target.Top - top,
                    target.Right - target.Left + left + right, target.Bottom - target.Top + top + bottom,
                    0x0010 | 0x0200);
                if (!moved) throw new Win32Exception(Marshal.GetLastWin32Error());
                if (Near(FrameRect(h), target)) break;
            }
            if (maximize) Native.ShowWindow(h, 3);
            // Raise it, without the focus Windows would refuse to a background process anyway.
            Native.SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
            return ToJson(FrameRect(h));
        }

        static object Focus(long hwnd)
        {
            IntPtr h = new IntPtr(hwnd);
            if (!Native.IsWindow(h)) throw new HelperError("gone", "The window closed.");
            if (Native.IsIconic(h)) Native.ShowWindow(h, 9);
            Native.SetForegroundWindow(h);
            return Map("focused", Native.GetForegroundWindow() == h);
        }
    }

    // Owns the global hotkeys and hears display changes: a hidden top-level
    // window on its own thread with a message loop (broadcasts skip
    // message-only windows).
    sealed class HotkeyWindow : Form
    {
        const int WM_HOTKEY = 0x0312, WM_DISPLAYCHANGE = 0x007E, WM_SETTINGCHANGE = 0x001A, SPI_SETWORKAREA = 0x002F;
        readonly Action<object> emit;

        HotkeyWindow(Action<object> emit)
        {
            this.emit = emit;
            ShowInTaskbar = false;
        }

        public static HotkeyWindow Start(Action<object> emit)
        {
            HotkeyWindow created = null;
            Exception failure = null;
            var ready = new ManualResetEvent(false);
            var thread = new Thread(() =>
            {
                try
                {
                    created = new HotkeyWindow(emit);
                    IntPtr unused = created.Handle;
                }
                catch (Exception e)
                {
                    failure = e;
                }
                ready.Set();
                if (failure == null) Application.Run();
            });
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            ready.WaitOne();
            if (failure != null) throw failure;
            return created;
        }

        public void Register(int id, uint modifiers, uint vk)
        {
            // MOD_NOREPEAT: holding the keys fires once.
            int error = (int)Invoke(new Func<int>(() =>
                Native.RegisterHotKey(Handle, id, modifiers | 0x4000, vk) ? 0 : Marshal.GetLastWin32Error()));
            if (error == 1409) throw new HelperError("taken", "Windows or another app already uses this hotkey.");
            if (error != 0) throw new Win32Exception(error);
        }

        public void Unregister(int id)
        {
            Invoke(new Func<bool>(() => Native.UnregisterHotKey(Handle, id)));
        }

        public void Stop()
        {
            try
            {
                BeginInvoke(new Action(Application.ExitThread));
            }
            catch (Exception)
            {
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY)
            {
                // The press is the owner's input: let the windows the mode opens take the focus.
                Native.AllowSetForegroundWindow(-1);
                var e = new Dictionary<string, object>();
                e["event"] = "hotkey";
                e["hotkey"] = m.WParam.ToInt32();
                emit(e);
            }
            else if (m.Msg == WM_DISPLAYCHANGE || (m.Msg == WM_SETTINGCHANGE && m.WParam.ToInt32() == SPI_SETWORKAREA))
            {
                var e = new Dictionary<string, object>();
                e["event"] = "displays";
                emit(e);
            }
            base.WndProc(ref m);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct MONITORINFOEX
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct SHELLEXECUTEINFO
    {
        public int cbSize;
        public uint fMask;
        public IntPtr hwnd;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpVerb;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpParameters;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpDirectory;
        public int nShow;
        public IntPtr hInstApp;
        public IntPtr lpIDList;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpClass;
        public IntPtr hkeyClass;
        public uint dwHotKey;
        public IntPtr hIcon;
        public IntPtr hProcess;
    }

    static class Native
    {
        public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
        public delegate bool MonitorEnumProc(IntPtr monitor, IntPtr hdc, ref RECT clip, IntPtr data);

        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc proc, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int pid);
        [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
        [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFOEX info);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint vk);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool UnregisterHotKey(IntPtr hwnd, int id);
        [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
        [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT value, int size);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern int GetApplicationUserModelId(IntPtr process, ref int length, StringBuilder id);
        [DllImport("kernel32.dll")] public static extern int GetProcessId(IntPtr process);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
        [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("userenv.dll", SetLastError = true)] public static extern bool CreateEnvironmentBlock(out IntPtr block, IntPtr token, bool inherit);
        [DllImport("userenv.dll")] public static extern bool DestroyEnvironmentBlock(IntPtr block);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool ShellExecuteEx(ref SHELLEXECUTEINFO info);
        [DllImport("shell32.dll")] public static extern int SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid id, uint flags, IntPtr token, out IntPtr path);
    }
}
