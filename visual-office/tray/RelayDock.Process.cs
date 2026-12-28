using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

internal static class Native
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct JobBasicLimitInformation
    {
        internal long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        internal uint LimitFlags;
        internal UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        internal uint ActiveProcessLimit;
        internal UIntPtr Affinity;
        internal uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct JobExtendedLimitInformation
    {
        internal JobBasicLimitInformation BasicLimitInformation;
        internal ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        internal ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        internal UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct MemoryStatus
    {
        internal uint Length, MemoryLoad;
        internal ulong TotalPhysical, AvailablePhysical, TotalPageFile, AvailablePageFile;
        internal ulong TotalVirtual, AvailableVirtual, AvailableExtendedVirtual;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct SecurityAttributes
    {
        internal int Length;
        internal IntPtr Descriptor;
        [MarshalAs(UnmanagedType.Bool)]
        internal bool Inherit;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct StartupInfo
    {
        internal int Size;
        internal IntPtr Reserved, Desktop, Title;
        internal int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        internal short Show, ReservedBytes;
        internal IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct StartupInfoEx
    {
        internal StartupInfo Startup;
        internal IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct ProcessInformation
    {
        internal IntPtr Process, Thread;
        internal int Pid, ThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    internal static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write,
        ref SecurityAttributes attributes, uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    internal static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        ref SecurityAttributes attributes, uint disposition, uint flags, IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute,
        IntPtr value, IntPtr size, IntPtr previousValue, IntPtr returnSize);

    [DllImport("kernel32.dll")]
    internal static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    internal static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string cwd,
        ref StartupInfoEx startup, out ProcessInformation process);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool GetExitCodeProcess(SafeWaitHandle process, out int code);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool GetProcessTimes(SafeWaitHandle process, out long created, out long exited,
        out long kernel, out long user);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern SafeWaitHandle OpenProcess(uint access, bool inherit, int pid);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    internal static extern bool QueryFullProcessImageNameW(SafeWaitHandle process, int flags, StringBuilder path, ref int size);

    [DllImport("kernel32.dll")]
    internal static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

    [DllImport("kernel32.dll")]
    internal static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

    [DllImport("dwmapi.dll")]
    internal static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern bool UnregisterHotKey(IntPtr window, int id);

    [DllImport("uxtheme.dll", CharSet = CharSet.Unicode)]
    internal static extern int SetWindowTheme(IntPtr window, string appName, string idList);

    [DllImport("user32.dll")]
    internal static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    internal static extern bool DestroyIcon(IntPtr icon);

    [DllImport("user32.dll")]
    internal static extern IntPtr SendMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    internal struct ScrollInfo
    {
        internal uint Size, Mask;
        internal int Min, Max;
        internal uint Page;
        internal int Position, TrackPosition;
    }

    [DllImport("user32.dll")]
    internal static extern bool GetScrollInfo(IntPtr window, int bar, ref ScrollInfo info);

    [DllImport("user32.dll")]
    internal static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    internal static extern short GetAsyncKeyState(int key);

    [DllImport("iphlpapi.dll")]
    internal static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    internal static extern IntPtr CommandLineToArgvW(string command, out int count);

    [DllImport("kernel32.dll")]
    internal static extern IntPtr LocalFree(IntPtr memory);

    [DllImport("kernel32.dll")]
    internal static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll")]
    internal static extern bool AttachConsole(uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    internal static extern bool MoveFileEx(string source, string target, int flags);
}

internal sealed class LocalAiPreset
{
    internal readonly string Id, Name, Subtitle, Url;
    internal readonly int Port;

    internal LocalAiPreset(string id, string name, string subtitle, int port, string url)
    {
        Id = id;
        Name = name;
        Subtitle = subtitle;
        Port = port;
        Url = url;
    }
}

internal static class LocalAiCatalog
{
    internal static readonly LocalAiPreset[] Presets =
    {
        new LocalAiPreset("ollama", "Ollama", ":11434 · Local LLM", 11434, "http://127.0.0.1:11434/"),
        new LocalAiPreset("lm-studio", "LM Studio", ":1234 · LLM server", 1234, "http://127.0.0.1:1234/"),
        new LocalAiPreset("comfyui", "ComfyUI", ":8188 · Image studio", 8188, "http://127.0.0.1:8188/")
    };

    internal static LocalAiPreset Find(string id) { return Array.Find(Presets, preset => preset.Id == id); }
}

internal sealed class DiscoveredApp
{
    internal readonly LocalAiPreset Preset;
    internal readonly int Pid;
    internal readonly bool IsLive;

    internal DiscoveredApp(LocalAiPreset preset, int pid)
    {
        Preset = preset;
        Pid = pid;
        IsLive = true;
    }
}

internal enum AppLaunchMode { ManagedProcess, LaunchOnly, MonitorOnly }

internal sealed class AppConfig
{
    internal readonly AppLaunchMode Mode;
    internal const string OfficeId = "relaydock";
    internal readonly string Id, Name, Subtitle, Exe, Cwd;
    internal readonly string IconPath;
    internal readonly string[] Args;
    internal readonly int Port;
    internal readonly Uri Url;
    internal bool HasExe { get { return !string.IsNullOrEmpty(Exe); } }

    internal AppConfig(string id, string name, string subtitle, string exe, string[] args, string cwd, int port, Uri url,
        string iconPath = null, AppLaunchMode? mode = null)
    {
        Mode = mode ?? (exe == null ? AppLaunchMode.MonitorOnly : AppLaunchMode.ManagedProcess);
        Id = id;
        Name = name;
        Subtitle = subtitle;
        Exe = exe;
        Args = args;
        Cwd = cwd;
        Port = port;
        Url = url;
        IconPath = iconPath;
    }

    internal Dictionary<string, object> ToEntry()
    {
        var entry = new Dictionary<string, object> {
            { "id", Id }, { "name", Name }, { "subtitle", Subtitle },
            { "mode", Mode == AppLaunchMode.ManagedProcess ? "managed" :
                Mode == AppLaunchMode.LaunchOnly ? "launchOnly" : "monitorOnly" }
        };
        if (HasExe) { entry["exe"] = Exe; entry["cwd"] = Cwd; entry["args"] = Args; }
        if (Port != 0) entry["port"] = Port;
        if (Url != null) entry["url"] = Url.OriginalString;
        if (IconPath != null) entry["icon"] = IconPath;
        return entry;
    }
}

internal sealed class AppRegistry
{
    internal const int MaxBytes = 256 * 1024;
    internal const int MaxApps = 12;
    private const string ReadFailure = "Could not read office-apps.json.";
    internal static readonly object registryWriteLock = new object();
    private static readonly Encoding RegistryEncoding = new UTF8Encoding(false, true);
    private static readonly Regex IdPattern = new Regex(@"\A[a-z0-9][a-z0-9-]{1,31}\z");
    private static readonly Regex DrivePath = new Regex(@"\A[A-Za-z]:\\[^/:<>""|?*]*\z");
    private static readonly Regex DeviceName = new Regex(@"\A(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex LoopbackUrl = new Regex(@"\Ahttp://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    // JavaScriptSerializer also accepts JavaScript literals such as unquoted keys and single-quoted strings.
    private static readonly Regex JsonToken = new Regex(
        @"\G[ \t\r\n]*(?:""(?:[^""\\\x00-\x1f]|\\(?:[""\\/bfnrt]|u[0-9a-fA-F]{4}))*""|[{}\[\]:,]|true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)");

    internal readonly List<AppConfig> Apps = new List<AppConfig>();
    internal readonly string Notice;

    private AppRegistry(string notice = "") { Notice = notice; }

    internal static AppRegistry Load(string repoPath, JavaScriptSerializer serializer)
    {
        return Load(new RuntimeConfig(repoPath), serializer);
    }

    internal static AppRegistry Load(RuntimeConfig runtime, JavaScriptSerializer serializer)
    {
        lock (registryWriteLock)
        try
        {
            object[] items;
            int appsEnd;
            string original;
            using (var file = OpenRegistryReader(runtime.RegistryFile))
                original = ReadRegistry(file, serializer, out items, out appsEnd);
            if (items.Length > MaxApps) throw new FormatException();
            var registry = FromItems(items, runtime.Icons);
            if (registry.Notice.Length == 0)
            {
                string upgraded = Upgrade(original, serializer, "apps");
                if (original != upgraded && RegistryEncoding.GetByteCount(upgraded) <= MaxBytes)
                {
                    try { ConfigBundle.WriteAtomic(runtime.RegistryFile, upgraded); }
                    catch (IOException) { /* Read-only profiles can still use v1. */ }
                    catch (UnauthorizedAccessException) { }
                }
            }
            return registry;
        }
        catch (FileNotFoundException) { return new AppRegistry(); }
        catch (DirectoryNotFoundException) { return new AppRegistry(); }
        catch (IOException) { return Unreadable(); }
        catch (UnauthorizedAccessException) { return Unreadable(); }
        catch (ArgumentException) { return Unreadable(); }
        catch (InvalidOperationException) { return Unreadable(); }
        catch (FormatException) { return Unreadable(); }
        catch (OverflowException) { return Unreadable(); }
    }

    private static AppRegistry Unreadable() { return new AppRegistry(ReadFailure); }

    internal static AppRegistry FromItems(object[] items, string icons = null)
    {
        var registry = new AppRegistry();
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (object item in items)
        {
            AppConfig app = Validate(Json.Map(item), icons);
            if (app != null && ids.Add(app.Id)) registry.Apps.Add(app);
        }
        return registry.Apps.Count == items.Length ? registry : WithInvalidEntries(registry);
    }

    private static FileStream OpenRegistryReader(string path)
    {
        return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
    }

    private static FileStream OpenRegistryForUpdate(string path)
    {
        try { return new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.Read); }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
        catch (IOException) { return OpenRegistryReader(path); }
        catch (UnauthorizedAccessException) { return OpenRegistryReader(path); }
    }

    private static string ReadRegistry(FileStream file, JavaScriptSerializer serializer, out object[] items, out int appsEnd)
    {
        if (file.Length > MaxBytes) throw new FormatException();
        var bytes = new byte[(int)file.Length + 1];
        int count = 0, read;
        while (count < bytes.Length && (read = file.Read(bytes, count, bytes.Length - count)) > 0) count += read;
        if (count != bytes.Length - 1) throw new FormatException();
        int bom = count >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf ? 3 : 0;
        string json = RegistryEncoding.GetString(bytes, bom, count - bom);

        Inspect(json, serializer, "apps", out appsEnd);
        items = Json.Get(Json.Map(serializer.DeserializeObject(json)), "apps") as object[];
        if (items == null) throw new FormatException();
        return json;
    }

    internal static string Upgrade(string json, JavaScriptSerializer serializer, string array)
    {
        int end;
        return Inspect(json, serializer, array, out end);
    }

    // Patch only the root version token. Preserve extensions, whitespace and numeric literals.
    private static string Inspect(string json, JavaScriptSerializer serializer, string array, out int appsEnd)
    {
        int cursor = 0;
        int version = -1;
        appsEnd = -1;
        if (NextJsonToken(json, ref cursor) != '{') throw new FormatException();
        int start = cursor;
        var keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        char next;
        do
        {
            int keyStart = cursor;
            if (NextJsonToken(json, ref cursor) != '"') throw new FormatException();
            string key = serializer.Deserialize<string>(json.Substring(keyStart, cursor - keyStart));
            if (!keys.Add(key) || (key != "version" && key.Equals("version", StringComparison.OrdinalIgnoreCase)) ||
                NextJsonToken(json, ref cursor) != ':') throw new FormatException();
            int valueStart = cursor;
            if (!ReadJsonValue(json, ref cursor, 1, NextJsonToken(json, ref cursor), serializer)) throw new FormatException();
            if (key == "version")
            {
                string value = json.Substring(valueStart, cursor - valueStart).Trim();
                if (value != "1" && value != "2") throw new FormatException("Unsupported config version.");
                version = cursor - 1;
            }
            if (key == array)
            {
                if (appsEnd >= 0 || json[cursor - 1] != ']') throw new FormatException();
                appsEnd = cursor - 1;
            }
            next = NextJsonToken(json, ref cursor);
        } while (next == ',');
        if (next != '}' || appsEnd < 0 || json.Skip(cursor).Any(ch => " \t\r\n".IndexOf(ch) < 0)) throw new FormatException();
        if (version < 0) return json.Insert(start, "\"version\":2,");
        return json[version] == '2' ? json : json.Remove(version, 1).Insert(version, "2");
    }

    internal static bool AddPreset(string repoPath, LocalAiPreset preset, JavaScriptSerializer serializer, out string notice)
    {
        return AddPreset(new RuntimeConfig(repoPath), preset, serializer, out notice);
    }

    internal static bool AddPreset(RuntimeConfig runtime, LocalAiPreset preset, JavaScriptSerializer serializer, out string notice)
    {
        notice = "Invalid local AI preset.";
        if (preset == null) return false;
        var entry = new Dictionary<string, object>
        {
            { "id", preset.Id }, { "name", preset.Name }, { "subtitle", preset.Subtitle },
            { "port", preset.Port }, { "url", preset.Url }
        };
        if (Validate(entry) == null) return false;

        return Append(runtime, serializer, preset, entry, null, null, out notice);
    }

    internal static bool AddCustom(RuntimeConfig runtime, string target, string name, out string notice)
    {
        return Append(runtime, Json.Serializer(), null, null, target, name, out notice);
    }

    // Comparison only. CustomAppBuilder still validates the original launch path.
    private static string ExecutableKey(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return null;
        path = path.TrimEnd('\\', '/');
        if (!path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return null;
        try { return Path.GetFullPath(path); }
        catch (ArgumentException) { return null; }
        catch (NotSupportedException) { return null; }
        catch (IOException) { return null; }
    }

    private static bool Append(RuntimeConfig runtime, JavaScriptSerializer serializer, LocalAiPreset preset,
        Dictionary<string, object> entry, string target, string name, out string notice)
    {
        lock (registryWriteLock)
        {
            notice = ReadFailure;
            try
            {
                string path = runtime.RegistryFile;
                using (var file = OpenRegistryForUpdate(path))
                {
                    string json = null;
                    int appsEnd = 0, appCount = 0;
                    object[] items = new object[0];
                    if (file != null)
                    {
                        json = ReadRegistry(file, serializer, out items, out appsEnd);
                        if (preset != null && items.Select(Json.Map).Any(app => Json.Text(app, "id") == preset.Id || Equals(Json.Get(app, "port"), preset.Port)))
                        {
                            notice = preset.Name + " is already in office-apps.json.";
                            return false;
                        }
                        string key = preset == null ? ExecutableKey(target) : null;
                        if (key != null && items.Select(Json.Map).Any(app =>
                            string.Equals(key, ExecutableKey(Json.Text(app, "exe")), StringComparison.OrdinalIgnoreCase)))
                        {
                            notice = "This executable is already in office-apps.json.";
                            return false;
                        }
                        appCount = items.Length;
                        if (appCount >= MaxApps)
                        {
                            notice = "App dock limit (12) reached.";
                            return false;
                        }
                    }

                    notice = "Could not write office-apps.json.";
                    if (file != null && !file.CanWrite) return false;
                    if (preset == null)
                    {
                        var custom = CustomAppBuilder.Build(target, name, items.Select(i => Json.Text(Json.Map(i), "id")));
                        if (custom == null)
                        {
                            notice = "Invalid or missing application.";
                            return false;
                        }
                        entry = custom.ToEntry();
                        entry["mode"] = "LaunchOnly";
                        name = custom.Name;
                    }
                    string item = serializer.Serialize(entry);
                    if (file == null) json = "{\"version\":2,\"apps\":[" + item + "]}";
                    else
                    {
                        // Insert before trailing array whitespace so existing entries and metadata stay intact.
                        while (" \t\r\n".IndexOf(json[appsEnd - 1]) >= 0) appsEnd--;
                        json = json.Insert(appsEnd, (appCount == 0 ? "" : ",\r\n    ") + item);
                        json = Upgrade(json, serializer, "apps");
                    }
                    byte[] bytes = RegistryEncoding.GetBytes(json);
                    if (bytes.Length > MaxBytes) return false;
                    if (file == null)
                    {
                        if (!CreateRegistry(path, bytes)) return false;
                    }
                    else
                    {
                        file.Seek(0, SeekOrigin.Begin);
                        file.Write(bytes, 0, bytes.Length);
                        file.SetLength(bytes.Length);
                        file.Flush(true);
                    }
                }
                notice = preset == null ? "Added " + name + "." : "Added " + preset.Name + " (:" + preset.Port + ").";
                return true;
            }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
            catch (ArgumentException) { return false; }
            catch (InvalidOperationException) { return false; }
            catch (FormatException) { return false; }
            catch (OverflowException) { return false; }
        }
    }

    internal static bool CreateRegistry(string path, byte[] bytes)
    {
        string temp = path + ".tmp";
        bool created = false;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                created = true;
                file.Write(bytes, 0, bytes.Length);
            }
            if (!Native.MoveFileEx(temp, path, 0)) return false;
            created = false;
            return true;
        }
        finally
        {
            if (created)
            {
                try { File.Delete(temp); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
    }

    private static AppRegistry WithInvalidEntries(AppRegistry registry)
    {
        var result = new AppRegistry("Some apps in office-apps.json were skipped.");
        result.Apps.AddRange(registry.Apps);
        return result;
    }

    private static char NextJsonToken(string json, ref int cursor)
    {
        Match token = JsonToken.Match(json, cursor);
        if (!token.Success) return '\0';
        int start = cursor;
        cursor += token.Length;
        while (" \t\r\n".IndexOf(json[start]) >= 0) start++;
        return json[start];
    }

    private static bool ReadJsonValue(string json, ref int cursor, int depth, char token, JavaScriptSerializer serializer)
    {
        if (depth >= 32) return false;
        if (token != '{' && token != '[') return token == '"' || token == '-' ||
            (token >= '0' && token <= '9') || token == 't' || token == 'f' || token == 'n';
        bool map = token == '{';
        var keys = map ? new HashSet<string>(StringComparer.OrdinalIgnoreCase) : null;
        char end = map ? '}' : ']';
        int start = cursor;
        char next = NextJsonToken(json, ref cursor);
        if (next == end) return true;
        while (true)
        {
            if (map)
            {
                if (next != '"' || !keys.Add(serializer.Deserialize<string>(json.Substring(start, cursor - start))) ||
                    NextJsonToken(json, ref cursor) != ':') return false;
                next = NextJsonToken(json, ref cursor);
            }
            if (!ReadJsonValue(json, ref cursor, depth + 1, next, serializer)) return false;
            next = NextJsonToken(json, ref cursor);
            if (next != ',') return next == end;
            start = cursor;
            next = NextJsonToken(json, ref cursor);
        }
    }

    internal static AppConfig Validate(Dictionary<string, object> entry, string icons = null)
    {
        if (entry == null) return null;
        string id = Json.Text(entry, "id");
        if (!IdPattern.IsMatch(id) || Snapshot.IsPrototypeKey(id) || id == AppConfig.OfficeId || id == "izu-office") return null;
        string name = Normalize(Json.Text(entry, "name"), false);
        if (string.IsNullOrWhiteSpace(name) || name.Length > 40 || Snapshot.SecretShaped(name)) return null;
        object value;
        string subtitle = "";
        if (entry.TryGetValue("subtitle", out value))
        {
            subtitle = Normalize(value as string, true);
            if (subtitle == null || subtitle.Length > 60) return null;
            subtitle = LogBuffer.Sanitize(subtitle);
        }
        bool monitorOnly = !entry.ContainsKey("exe") && !entry.ContainsKey("cwd") && !entry.ContainsKey("args");
        AppLaunchMode mode = monitorOnly ? AppLaunchMode.MonitorOnly : AppLaunchMode.ManagedProcess;
        if (entry.TryGetValue("mode", out value))
        {
            switch ((value as string ?? "").ToLowerInvariant())
            {
                case "managed": mode = AppLaunchMode.ManagedProcess; break;
                case "launchonly": mode = AppLaunchMode.LaunchOnly; break;
                case "monitoronly": mode = AppLaunchMode.MonitorOnly; break;
                default: return null;
            }
            if (monitorOnly != (mode == AppLaunchMode.MonitorOnly)) return null;
        }
        string exe = null, cwd = null;
        string[] args = new string[0];
        if (!monitorOnly)
        {
            exe = SafePath(Json.Text(entry, "exe"));
            if (exe == null || string.IsNullOrEmpty(Path.GetFileName(exe))) return null;
            cwd = entry.TryGetValue("cwd", out value) ? SafePath(value as string) : Path.GetDirectoryName(exe);
            if (cwd == null) return null;
            if (mode == AppLaunchMode.LaunchOnly && (!File.Exists(exe) || !Directory.Exists(cwd) ||
                !CustomAppBuilder.Supported(exe))) return null;
            if (entry.TryGetValue("args", out value))
            {
                var raw = value as object[];
                if (raw == null || raw.Length > 48) return null;
                args = raw.Select(item => item as string).ToArray();
                if (args.Any(arg => arg == null || arg.Length > 512 || arg.IndexOfAny(new[] { '\0', '\r', '\n' }) >= 0))
                    return null;
            }
            if (mode == AppLaunchMode.LaunchOnly && CustomAppBuilder.Batch(exe) && args.Length != 0) return null;
        }
        int port = 0;
        if (entry.TryGetValue("port", out value))
        {
            if (!(value is int) || ((int)value < 1024 && !(mode == AppLaunchMode.LaunchOnly && (int)value == 0)) ||
                (int)value > 65535) return null;
            port = (int)value;
        }
        Uri url = null;
        if (entry.TryGetValue("url", out value) && !TryLoopbackUrl(value as string, out url, monitorOnly)) return null;
        if (monitorOnly && (url == null || url.Port != port)) return null;
        string iconPath = null;
        if (entry.TryGetValue("icon", out value))
        {
            iconPath = SafePath(value as string);
            if (iconPath == null || !AppIcons.IsIconExtension(Path.GetExtension(iconPath))) return null;
        }
        else if (icons != null && !DeviceName.IsMatch(id))
        {
            string cached = Path.Combine(icons, id + ".png");
            if (File.Exists(cached)) iconPath = cached;
            else if (File.Exists(Path.ChangeExtension(cached, ".ico"))) iconPath = Path.ChangeExtension(cached, ".ico");
        }
        return new AppConfig(id, name, subtitle, exe, args, cwd, port, url, iconPath, mode);
    }

    internal static string Normalize(string value, bool stripControls)
    {
        if (value == null) return null;
        try
        {
            var text = new StringBuilder(value.Length);
            for (int i = 0; i < value.Length; i++)
            {
                var category = CharUnicodeInfo.GetUnicodeCategory(value, i);
                if (category == UnicodeCategory.Control || category == UnicodeCategory.Format ||
                    category == UnicodeCategory.LineSeparator || category == UnicodeCategory.ParagraphSeparator)
                {
                    if (!stripControls) return null;
                    continue;
                }
                if (category == UnicodeCategory.Surrogate || category == UnicodeCategory.OtherNotAssigned ||
                    category == UnicodeCategory.PrivateUse) return null;
                text.Append(value[i]);
                if (char.IsSurrogatePair(value, i)) text.Append(value[++i]);
            }
            return text.ToString().Normalize(NormalizationForm.FormC);
        }
        catch (ArgumentException) { return null; }
    }

    internal static string SafePath(string value)
    {
        if (string.IsNullOrEmpty(value) || !DrivePath.IsMatch(value) || value.Any(char.IsControl)) return null;
        var segments = value.Substring(3).Split('\\');
        if (segments.Any(segment => segment.TrimEnd(' ') == ".." || segment.EndsWith(" ", StringComparison.Ordinal) ||
            (segment != "." && segment.EndsWith(".", StringComparison.Ordinal)) ||
            DeviceName.IsMatch(segment.Split('.')[0].TrimEnd(' ')))) return null;
        try { return Path.GetFullPath(value); }
        catch (ArgumentException) { return null; }
        catch (NotSupportedException) { return null; }
        catch (IOException) { return null; }
    }

    internal static bool TryLoopbackUrl(string text, out Uri url, bool requireRoot = false)
    {
        url = null;
        if (string.IsNullOrEmpty(text) || text.Length > 2048) return false;
        Match match = LoopbackUrl.Match(text);
        Uri parsed;
        if (!match.Success || (requireRoot && match.Length != text.Length) ||
            text.Any(ch => char.IsControl(ch) || ch == '\\') ||
            !Uri.TryCreate(text, UriKind.Absolute, out parsed) || parsed.Scheme != Uri.UriSchemeHttp ||
            !parsed.IsLoopback || parsed.UserInfo.Length != 0 || parsed.Port <= 0) return false;
        url = parsed;
        return true;
    }
}

internal sealed class LogBuffer
{
    private const int MaxInput = 4096;
    private static readonly Regex Ansi = new Regex(@"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])|\x9b[0-?]*[ -/]*[@-~]");
    private static readonly Regex Users = new Regex(
        @"(?i)(?<prefix>\b[A-Z]:[\\/]+Users[\\/]+|(?<![\w/])/(?:Users|home)/)[^\\/\r\n""'<>|]+(?=[\\/""'<>|\s,;)\]]|$)|(?<![\w/])~/[^\r\n""'<>|]+");
    // Quoted values reuse their opening backslash prefix for closing quotes and encoded escapes.
    private static readonly Regex Credential = new Regex(
        @"(?i)(?:\b(?:Bearer\s+[^\s,;""']+|Basic\s+[A-Z0-9+/_-]+=*)|" +
        @"(?:(?<!\\)(?>\\*)[""'])?\b(?:api[-_ ]?key|access[-_ ]?token|authorization|password|secret|token)(?:(?>\\*)[""'])?\s*[:=]\s*" +
        @"(?:(?<escape>(?>\\*))(?<quote>[""'])(?>(?:(?!\k<quote>)[^\\]|\k<escape>\\(?>\k<escape>(?:\\|\k<quote>)|[^\\]))*)\k<escape>\k<quote>|" +
        @"Bearer\s+[^\s,;""']+|Basic\s+[A-Z0-9+/_-]+=*|[^\s,;&]+)|" +
        @"\b(?:(?:sk|pk|rk|gh[pousr]|xox[abprs]|akia)[-_][\w-]+|(?:npm_|glpat-|github_pat_)[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{12,}))");
    private readonly object sync = new object();
    private readonly Queue<string> lines = new Queue<string>(300);
    private int version;

    internal int Version { get { return Volatile.Read(ref version); } }

    internal static string Sanitize(string line)
    {
        if (line.Length > MaxInput) return "[line omitted: too long]";
        string plain = new string(Ansi.Replace(line, "").Replace('\t', ' ').Where(ch => !char.IsControl(ch) &&
            char.GetUnicodeCategory(ch) != UnicodeCategory.Format && ch != '\u2028' && ch != '\u2029').ToArray());
        return Users.Replace(Credential.Replace(plain, "[redacted]"),
            match => match.Groups["prefix"].Success ? match.Groups["prefix"].Value + "[user]" : "~/[redacted]").Trim();
    }

    internal void Add(string line)
    {
        string safe = Sanitize(line);
        if (safe.Length == 0) return;
        const int contentLimit = 229; // The timestamp prefix uses 11 of the 240 characters.
        if (safe.Length > contentLimit)
            safe = safe.Substring(0, char.IsHighSurrogate(safe[contentLimit - 2]) ? contentLimit - 2 : contentLimit - 1) + "…";
        string stamped = DateTime.Now.ToString("[HH:mm:ss] ", CultureInfo.InvariantCulture) + safe;
        lock (sync)
        {
            if (lines.Count == 300) lines.Dequeue();
            lines.Enqueue(stamped);
            version++;
        }
    }

    internal string SnapshotText()
    {
        lock (sync) return string.Join(Environment.NewLine, lines);
    }

    internal void Clear()
    {
        lock (sync)
        {
            lines.Clear();
            version++;
        }
    }

    internal async Task Capture(StreamReader reader)
    {
        var buffer = new char[1024];
        var line = new StringBuilder();
        bool truncated = false;
        try
        {
            int read;
            while ((read = await reader.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
                for (int i = 0; i < read; i++)
                {
                    char ch = buffer[i];
                    if (ch == '\r' || ch == '\n')
                    {
                        if (truncated) Add("[line omitted: too long]");
                        else if (line.Length > 0) Add(line.ToString());
                        line.Clear();
                        truncated = false;
                    }
                    else if (!truncated)
                    {
                        if (line.Length == MaxInput) truncated = true;
                        else line.Append(ch);
                    }
                }
            if (truncated) Add("[line omitted: too long]");
            else if (line.Length > 0) Add(line.ToString());
        }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
    }
}

internal sealed class AppJob : IDisposable
{
    private IntPtr handle;

    internal AppJob()
    {
        handle = Native.CreateJobObjectW(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        try { SetKillOnClose(true); }
        catch { Dispose(); throw; }
    }

    internal void SetKillOnClose(bool enabled)
    {
        const int extendedLimitInformation = 9;
        const uint killOnJobClose = 0x2000;
        var limits = new Native.JobExtendedLimitInformation();
        limits.BasicLimitInformation.LimitFlags = enabled ? killOnJobClose : 0;
        int size = Marshal.SizeOf(limits);
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(limits, buffer, false);
            if (!Native.SetInformationJobObject(handle, extendedLimitInformation, buffer, (uint)size))
                throw new Win32Exception();
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    internal bool Assign(IntPtr process) { return Native.AssignProcessToJobObject(handle, process); }

    internal void TerminateAndDispose() { Close(true); }
    public void Dispose() { Close(false); }

    private void Close(bool terminate)
    {
        IntPtr job = Interlocked.Exchange(ref handle, IntPtr.Zero);
        if (job == IntPtr.Zero) return;
        try { if (terminate) Native.TerminateJobObject(job, 1); }
        finally { Native.CloseHandle(job); }
    }
}

internal sealed class ManagedAppProcess : IDisposable
{
    private sealed class ProcessWait : WaitHandle
    {
        internal ProcessWait(IntPtr handle) { SafeWaitHandle = new SafeWaitHandle(handle, true); }
    }

    internal readonly int Pid;
    internal readonly DateTime StartedAt;
    internal readonly StreamReader StandardOutput, StandardError;
    private readonly AppJob job;
    private readonly ProcessWait process;
    private Task[] readers;
    private RegisteredWaitHandle exitWatch;
    private int disposed;

    internal ManagedAppProcess(string exe, string arguments, string cwd)
    {
        job = new AppJob();
        var child = new Native.ProcessInformation();
        SafeFileHandle stdout = null, stderr = null;
        try
        {
            child = CreateSuspended(exe, arguments, cwd, out stdout, out stderr);
            if (!job.Assign(child.Process))
            {
                int error = Marshal.GetLastWin32Error();
                Native.TerminateProcess(child.Process, 1);
                throw new Win32Exception(error);
            }
            process = new ProcessWait(child.Process);
            child.Process = IntPtr.Zero; // Ownership transferred to the wait handle.
            Pid = child.Pid;
            long created, exited, kernel, user;
            if (!Native.GetProcessTimes(process.SafeWaitHandle, out created, out exited, out kernel, out user))
                throw new Win32Exception();
            StartedAt = DateTime.FromFileTimeUtc(created);
            StandardOutput = OpenReader(stdout);
            stdout = null;
            StandardError = OpenReader(stderr);
            stderr = null;
            if (Native.ResumeThread(child.Thread) == uint.MaxValue) throw new Win32Exception();
        }
        catch
        {
            Dispose();
            throw;
        }
        finally
        {
            if (child.Thread != IntPtr.Zero) Native.CloseHandle(child.Thread);
            if (child.Process != IntPtr.Zero) Native.CloseHandle(child.Process);
            if (stdout != null) stdout.Dispose();
            if (stderr != null) stderr.Dispose();
        }
    }

    private static Native.ProcessInformation CreateSuspended(string exe, string arguments, string cwd,
        out SafeFileHandle stdout, out SafeFileHandle stderr)
    {
        stdout = stderr = null;
        SafeFileHandle writeOut = null, writeErr = null;
        var attributes = new Native.SecurityAttributes
        {
            Length = Marshal.SizeOf(typeof(Native.SecurityAttributes)), Inherit = true
        };
        const uint inheritFlag = 1, genericRead = 0x80000000, openExisting = 3;
        try
        {
            if (!Native.CreatePipe(out stdout, out writeOut, ref attributes, 0) ||
                !Native.SetHandleInformation(stdout, inheritFlag, 0) ||
                !Native.CreatePipe(out stderr, out writeErr, ref attributes, 0) ||
                !Native.SetHandleInformation(stderr, inheritFlag, 0)) throw new Win32Exception();

            using (var input = Native.CreateFileW("NUL", genericRead, 3, ref attributes, openExisting, 0, IntPtr.Zero))
            {
                if (input.IsInvalid) throw new Win32Exception();
                return Launch(exe, arguments, cwd, input, writeOut, writeErr);
            }
        }
        finally
        {
            if (writeOut != null) writeOut.Dispose();
            if (writeErr != null) writeErr.Dispose();
        }
    }

    private static Native.ProcessInformation Launch(string exe, string arguments, string cwd,
        SafeFileHandle input, SafeFileHandle stdout, SafeFileHandle stderr)
    {
        const uint createSuspended = 0x4, createNoWindow = 0x08000000, extendedStartupInfo = 0x00080000;
        const int useStdHandles = 0x100, handleListAttribute = 0x00020002;
        IntPtr size = IntPtr.Zero;
        Native.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        if (size == IntPtr.Zero) throw new Win32Exception();
        IntPtr list = Marshal.AllocHGlobal(size);
        IntPtr handles = IntPtr.Zero;
        bool initialized = false;
        try
        {
            initialized = Native.InitializeProcThreadAttributeList(list, 1, 0, ref size);
            if (!initialized) throw new Win32Exception();
            var inherited = new[] { input.DangerousGetHandle(), stdout.DangerousGetHandle(), stderr.DangerousGetHandle() };
            int bytes = inherited.Length * IntPtr.Size;
            handles = Marshal.AllocHGlobal(bytes);
            Marshal.Copy(inherited, 0, handles, inherited.Length);
            if (!Native.UpdateProcThreadAttribute(list, 0, new IntPtr(handleListAttribute),
                handles, new IntPtr(bytes), IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();

            var startup = new Native.StartupInfoEx
            {
                Attributes = list,
                Startup = new Native.StartupInfo
                {
                    Size = Marshal.SizeOf(typeof(Native.StartupInfoEx)), Flags = useStdHandles,
                    Input = inherited[0], Output = inherited[1], Error = inherited[2]
                }
            };
            var command = new StringBuilder(QuoteArg(exe));
            if (arguments.Length != 0) command.Append(' ').Append(arguments);
            Native.ProcessInformation child;
            if (!Native.CreateProcessW(exe, command, IntPtr.Zero, IntPtr.Zero, true,
                createSuspended | createNoWindow | extendedStartupInfo, IntPtr.Zero, cwd, ref startup, out child))
                throw new Win32Exception();
            return child;
        }
        finally
        {
            if (initialized) Native.DeleteProcThreadAttributeList(list);
            if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
            Marshal.FreeHGlobal(list);
        }
    }

    private static StreamReader OpenReader(SafeFileHandle read)
    {
        var stream = new FileStream(read, FileAccess.Read, 1024, false);
        try { return new StreamReader(stream, Encoding.UTF8, false, 1024, false); }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    internal void Observe(LogBuffer log, Action exited)
    {
        readers = new[] { log.Capture(StandardOutput), log.Capture(StandardError) };
        exitWatch = ThreadPool.RegisterWaitForSingleObject(process, (state, timedOut) => exited(), null,
            Timeout.Infinite, true);
    }

    internal bool WaitForExit(int timeout) { return process.WaitOne(timeout); }

    internal int ExitCode
    {
        get
        {
            int code;
            if (!Native.GetExitCodeProcess(process.SafeWaitHandle, out code)) throw new Win32Exception();
            return code;
        }
    }

    internal static string QuoteArg(string argument)
    {
        var quoted = new StringBuilder().Append('"');
        int slashes = 0;
        foreach (char ch in argument)
        {
            if (ch == '\\')
            {
                slashes++;
                continue;
            }
            quoted.Append('\\', ch == '"' ? slashes * 2 + 1 : slashes).Append(ch);
            slashes = 0;
        }
        return quoted.Append('\\', slashes * 2).Append('"').ToString();
    }

    internal bool Stop()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return true;
        try
        {
            if (exitWatch != null) exitWatch.Unregister(null);
            job.TerminateAndDispose();
            bool exited = process == null || WaitForExit(1200);
            if (readers != null) Task.WaitAll(readers, 350);
            return exited;
        }
        finally
        {
            if (StandardOutput != null) StandardOutput.Dispose();
            if (StandardError != null) StandardError.Dispose();
            if (process != null) process.Dispose();
        }
    }

    public void Dispose() { Stop(); }
}

internal enum AppState { Stopped, Starting, Running, External, Occupied, Error }

internal sealed class AppReading
{
    internal readonly AppConfig Config;
    internal readonly AppState State;
    internal readonly int Pid;
    internal readonly long Generation;
    internal readonly int? ExitCode;
    internal readonly DateTime StartedAt;
    internal readonly string LastError;
    internal readonly bool Removed;
    internal readonly LogBuffer Log;

    internal AppReading(AppConfig config, AppState state, int pid, int? exitCode, DateTime startedAt,
        string lastError, bool removed, LogBuffer log, long generation)
    {
        Config = config;
        State = state;
        Pid = pid;
        ExitCode = exitCode;
        StartedAt = startedAt;
        LastError = lastError;
        Removed = removed;
        Log = log;
        Generation = generation;
    }

    internal bool IsOn { get { return State == AppState.Running || State == AppState.External; } }
    internal bool CanToggle { get { return Config.HasExe && State != AppState.Starting && State != AppState.Occupied &&
        (State != AppState.External || (Pid > 4 && StartedAt != default(DateTime))); } }
}

internal sealed class AppDockSnapshot
{
    internal readonly AppReading[] Readings;
    internal readonly DiscoveredApp[] Discovered;
    internal readonly int[] LivePresetPorts;
    internal readonly string Notice;

    internal AppDockSnapshot(AppReading[] readings, DiscoveredApp[] discovered, int[] livePresetPorts, string notice)
    {
        Readings = readings;
        Discovered = discovered;
        LivePresetPorts = livePresetPorts;
        Notice = notice;
    }
}

internal sealed class AppSupervisor : IDisposable
{
    internal static ProcessStartInfo LaunchOnlyInfo(string exe, string arguments, string cwd)
    {
        if (CustomAppBuilder.Batch(exe))
        {
            // Batch files have no user-supplied arguments. Disable AutoRun and delayed expansion.
            arguments = "/d /v:off /s /c \"\"" + exe + "\"\"";
            exe = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        }
        return new ProcessStartInfo(exe, arguments) {
            WorkingDirectory = cwd, UseShellExecute = false, CreateNoWindow = false
        };
    }

    private sealed class Slot
    {
        internal AppConfig Config, NextConfig;
        internal readonly LogBuffer Log = new LogBuffer();
        internal ManagedAppProcess Child;
        internal AppState State;
        internal int Pid;
        internal int? ExitCode;
        internal DateTime StartedAt;
        internal string Error = "";

        internal Slot(AppConfig config) { Config = NextConfig = config; }
    }

    private readonly RuntimeConfig runtime;
    private readonly object commandLock = new object();
    private readonly BlockingCollection<Action> commands = new BlockingCollection<Action>();
    private readonly Thread worker;
    private readonly List<Slot> slots = new List<Slot>();
    private readonly Func<IEnumerable<int>, Listener.PortScan> scanPorts;
    private readonly Action<Uri> openBrowser;
    private Dictionary<int, int> presetOwners = new Dictionary<int, int>();
    private int closing, refreshQueued;
    private long configGeneration;
    private readonly int ownPid;
    internal volatile AppReading[] Readings = new AppReading[0];
    internal volatile DiscoveredApp[] Discovered = new DiscoveredApp[0];
    internal volatile int[] LivePresetPorts = new int[0];
    // Consumers that render these together read a single published snapshot.
    internal volatile AppDockSnapshot DockSnapshot;
    internal volatile string Notice = "";

    internal AppSupervisor(string repo, Func<IEnumerable<int>, Listener.PortScan> scanPorts = null,
        Action<Uri> openBrowser = null)
        : this(new RuntimeConfig(repo), scanPorts, openBrowser) { }

    internal AppSupervisor(RuntimeConfig runtime, Func<IEnumerable<int>, Listener.PortScan> scanPorts = null,
        Action<Uri> openBrowser = null)
    {
        this.runtime = runtime;
        this.scanPorts = scanPorts ?? Listener.ScanPorts;
        this.openBrowser = openBrowser ?? OpenBrowser;
        DockSnapshot = new AppDockSnapshot(Readings, Discovered, LivePresetPorts, Notice);
        using (var self = Process.GetCurrentProcess()) ownPid = self.Id;
        worker = new Thread(Work) { IsBackground = true, Name = "RelayDock app launcher" };
        worker.Start();
        Reload();
    }

    private void Work()
    {
        try
        {
            foreach (Action operation in commands.GetConsumingEnumerable())
            {
                if (Volatile.Read(ref closing) != 0) break;
                try { operation(); }
                catch (Exception) { Notice = "Could not update local apps."; }
                Publish();
            }
        }
        finally
        {
            foreach (Slot slot in slots)
                if (slot.Child != null) slot.Child.Dispose();
        }
    }

    private void Queue(Action action)
    {
        lock (commandLock)
        {
            if (closing != 0) return;
            try { commands.Add(action); }
            catch (InvalidOperationException) { }
        }
    }

    private void Publish()
    {
        var readings = slots.Select(slot => new AppReading(slot.Config, slot.State, slot.Pid, slot.ExitCode, slot.StartedAt,
            slot.Error, slot.NextConfig == null, slot.Log, configGeneration)).ToArray();
        var live = LocalAiCatalog.Presets.Where(preset => presetOwners.ContainsKey(preset.Port)).ToArray();
        var discovered = live.Where(preset => !slots.Any(slot => slot.NextConfig != null &&
            (slot.Config.Id == preset.Id || slot.Config.Port == preset.Port || slot.NextConfig.Port == preset.Port)))
            .Select(preset => new DiscoveredApp(preset, presetOwners[preset.Port])).ToArray();
        var livePorts = live.Select(preset => preset.Port).ToArray();
        LivePresetPorts = livePorts;
        Discovered = discovered;
        Readings = readings;
        DockSnapshot = new AppDockSnapshot(readings, discovered, livePorts, Notice);
    }

    internal void Reload()
    {
        Queue(ReloadSlots);
    }

    internal void AddPreset(string presetId)
    {
        Queue(delegate
        {
            string notice;
            if (AppRegistry.AddPreset(runtime, LocalAiCatalog.Find(presetId), Json.Serializer(), out notice)) ReloadSlots();
            Notice = notice;
        });
    }

    internal void AddCustom(string target, string name)
    {
        Queue(delegate
        {
            string notice;
            if (AppRegistry.AddCustom(runtime, target, name, out notice)) ReloadSlots();
            Notice = notice;
        });
    }

    private void ReloadSlots()
    {
        configGeneration++;
        var registry = AppRegistry.Load(runtime, Json.Serializer());
        Notice = registry.Notice;
        var previous = slots.ToDictionary(slot => slot.Config.Id, StringComparer.Ordinal);
        slots.Clear();
        foreach (AppConfig config in registry.Apps)
        {
            Slot slot;
            if (previous.TryGetValue(config.Id, out slot))
            {
                slot.NextConfig = config;
                if (slot.Child == null)
                {
                    if (slot.Config.Port != config.Port &&
                        (slot.State == AppState.External || slot.State == AppState.Occupied)) Reset(slot);
                    ApplyNext(slot);
                }
                previous.Remove(config.Id);
            }
            else slot = new Slot(config);
            slots.Add(slot);
        }
        // A reload never stops a live managed app. Keep its card until the process is stopped.
        foreach (Slot slot in previous.Values.Where(item => item.Child != null))
        {
            slot.NextConfig = null;
            slots.Add(slot);
        }
        RefreshPorts();
    }

    internal void Start(string id, long expectedGeneration)
    {
        Queue(delegate
        {
            Slot slot = Find(id);
            if (expectedGeneration != configGeneration)
            {
                const string message = "Configuration reloaded; click again to start.";
                Notice = message;
                if (slot != null) slot.Log.Add(message);
                return;
            }
            if (slot == null || slot.Child != null || slot.NextConfig == null) return;
            AppConfig config = slot.Config;
            if (!config.HasExe)
            {
                slot.Log.Add("Monitor-only preset; start this app externally.");
                return;
            }
            slot.State = AppState.Starting;
            slot.Pid = 0;
            slot.ExitCode = null;
            slot.Error = "";
            Publish();
            try
            {
                int? owner = config.Mode == AppLaunchMode.ManagedProcess && config.Port > 0 ? Listener.FindPortPid(config.Port) : null;
                if (owner.HasValue)
                {
                    UpdateListener(slot, owner.Value);
                    return;
                }
                if (!File.Exists(config.Exe) || !Directory.Exists(config.Cwd))
                {
                    Fail(slot, "Executable or working directory is missing.");
                    return;
                }
                if (Volatile.Read(ref closing) != 0) return;
                slot.Log.Add("[starting]");
                string arguments = string.Join(" ", config.Args.Select(ManagedAppProcess.QuoteArg));
                if (config.Mode == AppLaunchMode.LaunchOnly)
                {
                    // Release the handle immediately. Never assign a desktop app to our kill-on-close job.
                    using (var process = Process.Start(LaunchOnlyInfo(config.Exe, arguments, config.Cwd)))
                    {
                        if (process == null) throw new InvalidOperationException();
                        slot.Log.Add("[launched PID " + process.Id + "]");
                    }
                    Reset(slot);
                    return;
                }
                var child = new ManagedAppProcess(config.Exe, arguments, config.Cwd);
                slot.Child = child;
                slot.Pid = child.Pid;
                slot.StartedAt = child.StartedAt;
                slot.State = AppState.Running;
                child.Observe(slot.Log, () => Queue(() => OnExit(slot, child)));
            }
            catch (Exception)
            {
                if (slot.Child != null) slot.Child.Dispose();
                slot.Child = null;
                Fail(slot, "Could not start the app.");
            }
        });
    }

    internal void Stop(AppReading expected)
    {
        Queue(delegate
        {
            Slot slot = Find(expected.Config.Id);
            if (slot == null || slot.Config.Mode != AppLaunchMode.ManagedProcess ||
                expected.Config.Mode != AppLaunchMode.ManagedProcess) return;
            if (expected.State == AppState.Running && slot.Child != null &&
                slot.Pid == expected.Pid && slot.StartedAt == expected.StartedAt)
            {
                bool stopped = slot.Child.Stop();
                slot.Child = null;
                if (stopped)
                {
                    slot.Log.Add("[stopped]");
                    Reset(slot);
                }
                else Fail(slot, "Could not confirm the app stopped.");
                ApplyNext(slot);
            }
            else if (expected.State == AppState.External && slot.State == AppState.External && expected.Pid > 0)
                StopExternal(slot, expected);
        });
    }

    private void StopExternal(Slot slot, AppReading expected)
    {
        if (!slot.Config.HasExe || expected.Pid <= 4 || expected.Pid == ownPid || expected.Pid != slot.Pid ||
            expected.StartedAt == default(DateTime) || slot.StartedAt != expected.StartedAt ||
            slot.Config.Port != expected.Config.Port || expected.Generation != configGeneration) return;
        try
        {
            using (var process = Process.GetProcessById(expected.Pid))
            {
                IntPtr handle = process.Handle;
                if (process.HasExited || process.StartTime.ToUniversalTime() != expected.StartedAt ||
                    !Listener.MatchesApp(expected.Pid, slot.Config) ||
                    Listener.FindPortPid(slot.Config.Port) != expected.Pid || process.HasExited) return;
                if (!Native.TerminateProcess(handle, 1) || !process.WaitForExit(1200))
                    throw new InvalidOperationException();
                slot.Log.Add("[stopped external PID " + expected.Pid + "]");
                Reset(slot);
            }
        }
        catch (ArgumentException) { Reset(slot); }
        catch (Exception) { Fail(slot, "Could not stop the external listener."); }
    }

    internal void OpenUrl(AppReading expected)
    {
        Queue(delegate
        {
            Slot slot = Find(expected.Config.Id);
            Uri url;
            if (slot == null || !expected.IsOn || slot.State != expected.State || slot.Pid != expected.Pid ||
                slot.StartedAt != expected.StartedAt || slot.Config != expected.Config || expected.Generation != configGeneration ||
                slot.Config.Url == null || !AppRegistry.TryLoopbackUrl(slot.Config.Url.OriginalString, out url, !slot.Config.HasExe)) return;
            try
            {
                openBrowser(url);
            }
            catch (Win32Exception) { slot.Log.Add("Could not open the browser."); }
        });
    }

    internal void OpenDiscoveredUrl(LocalAiPreset preset)
    {
        Queue(delegate
        {
            Uri url;
            if (preset == null || !AppRegistry.TryLoopbackUrl(preset.Url, out url, true) || url.Port != preset.Port) return;
            try { openBrowser(url); }
            catch (Win32Exception) { Notice = "Could not open the browser."; }
        });
    }

    private static void OpenBrowser(Uri url)
    {
        using (Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })) { }
    }

    internal void RefreshExternalStates()
    {
        if (Interlocked.Exchange(ref refreshQueued, 1) != 0) return;
        Queue(delegate
        {
            try { RefreshPorts(); }
            finally { Interlocked.Exchange(ref refreshQueued, 0); }
        });
    }

    private void RefreshPorts()
    {
        var idle = slots.Where(slot => slot.Child == null && slot.Config.Mode != AppLaunchMode.LaunchOnly &&
            slot.Config.Port > 0).ToArray();
        var ports = idle.Select(slot => slot.Config.Port).Concat(LocalAiCatalog.Presets.Select(preset => preset.Port)).Distinct();
        var scan = scanPorts(ports);
        foreach (Slot slot in idle)
        {
            var owners = slot.Config.HasExe ? scan.All : slot.Config.Url.Host == "localhost" ? scan.Localhost : scan.IPv4;
            int pid;
            if (owners.TryGetValue(slot.Config.Port, out pid)) UpdateListener(slot, pid);
            else if (slot.State == AppState.External || slot.State == AppState.Occupied) Reset(slot);
        }
        presetOwners = scan.IPv4;
    }

    private void UpdateListener(Slot slot, int pid)
    {
        if (!slot.Config.HasExe)
        {
            slot.State = AppState.External;
            slot.Pid = 0;
            slot.StartedAt = default(DateTime);
            slot.Error = "";
            return;
        }
        DateTime started = default(DateTime);
        if (pid > 4 && pid != ownPid)
        {
            try
            {
                using (var process = Process.GetProcessById(pid))
                {
                    IntPtr handle = process.Handle;
                    if (handle != IntPtr.Zero && !process.HasExited && Listener.MatchesApp(pid, slot.Config) &&
                        !process.HasExited) started = process.StartTime.ToUniversalTime();
                }
            }
            catch (ArgumentException) { }
            catch (Win32Exception) { }
            catch (InvalidOperationException) { }
        }
        var state = started != default(DateTime) ? AppState.External : AppState.Occupied;
        int externalPid = state == AppState.External ? pid : 0;
        if (slot.State != state || slot.Pid != externalPid || slot.StartedAt != started)
            slot.Log.Add(state == AppState.External ? "Port " + slot.Config.Port + " is already active (external PID " + pid + ")."
                : "Port " + slot.Config.Port + " busy");
        slot.State = state;
        slot.Pid = externalPid;
        slot.StartedAt = started;
        slot.Error = "";
    }

    private void OnExit(Slot slot, ManagedAppProcess child)
    {
        if (slot.Child != child) return;
        int code = child.ExitCode;
        child.Dispose();
        slot.Child = null;
        slot.ExitCode = code;
        if (code == 0)
        {
            slot.Log.Add("[exited with code 0]");
            Reset(slot);
        }
        else Fail(slot, "Exited with code " + code + ".");
        ApplyNext(slot);
    }

    private void ApplyNext(Slot slot)
    {
        if (slot.NextConfig == null) slots.Remove(slot);
        else
        {
            if (slot.Config.Mode != slot.NextConfig.Mode)
            {
                Reset(slot);
                slot.ExitCode = null;
            }
            slot.Config = slot.NextConfig;
        }
    }

    private Slot Find(string id) { return slots.Find(slot => slot.Config.Id == id); }

    private static void Reset(Slot slot)
    {
        slot.State = AppState.Stopped;
        slot.Pid = 0;
        slot.StartedAt = default(DateTime);
        slot.Error = "";
    }

    private static void Fail(Slot slot, string message)
    {
        slot.State = AppState.Error;
        slot.Pid = 0;
        slot.Error = message;
        slot.Log.Add(message);
    }

    public void Dispose()
    {
        lock (commandLock)
        {
            if (closing != 0) return;
            Volatile.Write(ref closing, 1);
            try { commands.CompleteAdding(); }
            catch (InvalidOperationException) { }
        }
        if (worker.Join(3000)) commands.Dispose();
    }
}
