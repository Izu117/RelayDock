using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("RelayDock")]
[assembly: AssemblyDescription("Native Windows macOS-style Glass Dock, floating Mini-HUD, and zero-token AI agent monitor")]
[assembly: AssemblyProduct("RelayDock")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]

internal sealed class RuntimeConfig
{
    internal readonly string Repo, DataDir, OverrideDir, RegistryFile, Icons, State, ScheduleFile, ScheduleStateFile;
    internal readonly bool ForceStandalone;

    internal RuntimeConfig(string repo, string dataDir = null, bool forceStandalone = false)
    {
        Repo = repo;
        ForceStandalone = forceStandalone;
        OverrideDir = dataDir;
        DataDir = dataDir ?? (repo == null
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RelayDock")
            : Path.Combine(repo, @"runs\phase3a-lab"));
        State = Path.Combine(DataDir, "relaydock-state.json");
        ScheduleFile = Path.Combine(DataDir, "relaydock-schedules.json");
        ScheduleStateFile = Path.Combine(DataDir, "relaydock-schedule-state.json");
        Icons = Path.Combine(DataDir, "icons");
        RegistryFile = repo != null && dataDir == null ? Path.Combine(repo, @"visual-office\office-apps.json")
            : Path.Combine(DataDir, @"launchers\office-apps.json");
    }

    internal void EnsureDirectories()
    {
        Directory.CreateDirectory(DataDir);
        Directory.CreateDirectory(Icons);
        Directory.CreateDirectory(Path.GetDirectoryName(RegistryFile));
    }
}

internal static class Program
{
    internal const string LauncherPath = @"visual-office\Start-VisualOffice.ps1";

    internal static bool ShouldShow(string[] args, bool firstRun, bool relaunch)
    {
        return !args.Contains("--background") && (firstRun || relaunch || args.Contains("--show"));
    }

    internal static string ProfileKey(RuntimeConfig runtime)
    {
        return (runtime.Repo == null ? "standalone|" : "office|" + Path.GetFullPath(runtime.Repo).TrimEnd('\\')) +
            "|" + Path.GetFullPath(runtime.DataDir).TrimEnd('\\');
    }

    internal static bool Conflicts(string active, RuntimeConfig runtime, string[] args)
    {
        bool mode = args.Contains("--repo") || args.Contains("--standalone");
        if (!mode && !args.Contains("--data-dir")) return false;
        string[] current = (active ?? "").Split('|'), requested = ProfileKey(runtime).Split('|');
        var comparer = StringComparer.OrdinalIgnoreCase;
        return current.Length != 3 || (mode && (!comparer.Equals(current[0], requested[0]) ||
            !comparer.Equals(current[1], requested[1]))) ||
            (args.Contains("--data-dir") && !comparer.Equals(current[2], requested[2]));
    }

    private static void ReportError(string error)
    {
        if (Console.OpenStandardError() != Stream.Null || Native.AttachConsole(uint.MaxValue)) Console.Error.WriteLine(error);
        else MessageBox.Show(error, AppBrand.OfficeName, MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    [STAThread]
    private static int Main(string[] args)
    {
#if RELAYDOCK_SELF_TEST
        if (args.Length == 1 && args[0] == "--schedule-test-wait")
        {
            Thread.Sleep(30000);
            return 0;
        }
#endif
        if (args.Contains("--self-test"))
        {
#if RELAYDOCK_SELF_TEST
            return SelfTest.Run();
#else
            if (!Console.IsOutputRedirected) Native.AttachConsole(uint.MaxValue);
            Console.WriteLine("Build RelayDock with -IncludeSelfTest to run --self-test.");
            return 1;
#endif
        }
        if (args.Contains("--version"))
        {
            if (!Console.IsOutputRedirected) Native.AttachConsole(uint.MaxValue);
            Console.WriteLine(AppBrand.OfficeName + " " + Assembly.GetExecutingAssembly().GetName().Version);
            return 0;
        }

        try
        {
            RuntimeConfig runtime;
            if (!TryGetRuntimeConfig(args, AppDomain.CurrentDomain.BaseDirectory, out runtime))
            {
                const string error = "--repo must point to a directory containing visual-office\\Start-VisualOffice.ps1. Use --standalone or --repo once, and at most one valid --data-dir.";
                ReportError(error);
                return 1;
            }
            string directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RelayDock");
            string profile = Path.Combine(directory, "active-instance-" + Process.GetCurrentProcess().SessionId + ".txt");

            // Create the signal first so a second launch can signal during primary startup.
            using (var showSignal = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\RelayDock.TrayApp.Show"))
            using (var mutex = new Mutex(false, @"Local\RelayDock.TrayApp"))
            {
                bool ownsMutex = false;
                try
                {
                    // Serialize publication with election so simultaneous launches see a complete key.
                    bool conflict;
                    using (var gate = new Mutex(false, @"Local\RelayDock.TrayApp.Profile"))
                    {
                        try { gate.WaitOne(); }
                        catch (AbandonedMutexException) { }
                        try
                        {
                            try { ownsMutex = mutex.WaitOne(0); }
                            catch (AbandonedMutexException) { ownsMutex = true; }
                            if (ownsMutex)
                            {
                                Directory.CreateDirectory(directory);
                                File.WriteAllText(profile, ProfileKey(runtime));
                            }
                            conflict = !ownsMutex && Conflicts(File.Exists(profile) ? File.ReadAllText(profile) : null, runtime, args);
                        }
                        finally { gate.ReleaseMutex(); }
                    }
                    if (conflict)
                    {
                        ReportError("RelayDock is running with a different or unverifiable profile. Exit it before changing --repo or --data-dir.");
                        return 2;
                    }
                    if (!ownsMutex)
                    {
                        if (ShouldShow(args, false, true)) showSignal.Set();
                        return 0;
                    }
                    bool show = ShouldShow(args, !File.Exists(runtime.State), false);
                    Native.SetProcessDPIAware();
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    using (var app = new TrayApp(runtime, showSignal))
                    {
                        if (show) app.ShowPopup();
                        Application.Run(app);
                    }
                }
                finally
                {
                    if (ownsMutex)
                    {
                        try { File.Delete(profile); }
                        finally { mutex.ReleaseMutex(); }
                    }
                }
            }
            return 0;
        }
        catch (Exception)
        {
            MessageBox.Show("Could not start RelayDock.exe.", AppBrand.OfficeName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    internal static bool TryGetRepo(string[] args, out string repo)
    {
        RuntimeConfig runtime;
        bool valid = TryGetRuntimeConfig(args, AppDomain.CurrentDomain.BaseDirectory, out runtime);
        repo = valid ? runtime.Repo : null;
        return valid;
    }

    internal static bool TryGetRuntimeConfig(string[] args, string baseDir, out RuntimeConfig runtime)
    {
        runtime = null;
        string repo = null, data = null;
        bool standalone = false;
        try
        {
            for (int i = 0; i < args.Length; i++)
            {
                string flag = args[i];
                if (flag == "--standalone")
                {
                    if (standalone) return false;
                    standalone = true;
                    continue;
                }
                if (flag != "--repo" && flag != "--data-dir") continue;
                if (++i == args.Length || string.IsNullOrWhiteSpace(args[i]) ||
                    args[i].StartsWith("-", StringComparison.Ordinal) || args[i].IndexOfAny(new[] { '*', '?' }) >= 0) return false;
                string path = Path.GetFullPath(args[i]);
                if (flag == "--repo")
                {
                    if (repo != null || !File.Exists(Path.Combine(path, LauncherPath))) return false;
                    repo = path;
                }
                else
                {
                    if (data != null || File.Exists(path)) return false;
                    data = path;
                }
            }
            if (standalone && repo != null) return false;
            if (!standalone && repo == null)
            {
                string candidate = Path.GetFullPath(Path.Combine(baseDir, "..", ".."));
                if (File.Exists(Path.Combine(candidate, LauncherPath))) repo = candidate;
            }
            runtime = new RuntimeConfig(repo, data, standalone);
            return true;
        }
        catch (ArgumentException) { return false; }
        catch (NotSupportedException) { return false; }
        catch (IOException) { return false; }
    }
}

internal static class Json
{
    internal const int Limit = 1024 * 1024;
    private static readonly Regex IsoTimestamp = new Regex(
        @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})\z");

    internal static JavaScriptSerializer Serializer()
    {
        return new JavaScriptSerializer { MaxJsonLength = Limit, RecursionLimit = 32 };
    }

    internal static Dictionary<string, object> Map(object value)
    {
        return value as Dictionary<string, object>;
    }

    internal static object Get(Dictionary<string, object> map, string key)
    {
        object value;
        return map != null && map.TryGetValue(key, out value) ? value : null;
    }

    internal static string Text(Dictionary<string, object> map, string key)
    {
        return Get(map, key) as string ?? "";
    }

    internal static object[] ArrayOf(Dictionary<string, object> map, string key)
    {
        return Get(map, key) as object[] ?? new object[0];
    }

    internal static DateTimeOffset? Date(Dictionary<string, object> map, string key)
    {
        return ParseDate(Text(map, key));
    }

    internal static DateTimeOffset? IsoDate(Dictionary<string, object> map, string key)
    {
        string text = Text(map, key);
        return IsoTimestamp.IsMatch(text) ? ParseDate(text) : null;
    }

    private static DateTimeOffset? ParseDate(string text)
    {
        DateTimeOffset date;
        return DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out date)
            ? date.ToUniversalTime() : (DateTimeOffset?)null;
    }
}

internal sealed class TrayPreferences
{
    internal bool Muted, HudExpanded;
    internal bool HudPinned = true, HudAutoDim = true;
    internal int? HudX, HudY;

    internal TrayPreferences Copy() { return (TrayPreferences)MemberwiseClone(); }
}

internal static class TrayState
{
    internal static bool Read(string path) { return ReadPreferences(path).Muted; }

    internal static TrayPreferences ReadPreferences(string path)
    {
        return ReadPreferencesOrNull(path) ?? new TrayPreferences();
    }

    internal static TrayPreferences LoadPreferences(string path)
    {
        if (File.Exists(path)) return ReadPreferences(path);

        string legacyPath = Path.Combine(Path.GetDirectoryName(path), "izu-tray-state.json");
        var legacy = ReadPreferencesOrNull(legacyPath);
        if (legacy == null) return new TrayPreferences();
        try { Write(path, legacy); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return legacy;
    }

    private static TrayPreferences ReadPreferencesOrNull(string path)
    {
        try
        {
            var map = Json.Map(Json.Serializer().DeserializeObject(File.ReadAllText(path)));
            if (map == null) return null;
            object x = Json.Get(map, "hudX"), y = Json.Get(map, "hudY");
            bool placed = x is int && y is int;
            return new TrayPreferences
            {
                Muted = Equals(Json.Get(map, "muted"), true),
                HudPinned = !Equals(Json.Get(map, "hudPinned"), false),
                HudExpanded = Equals(Json.Get(map, "hudExpanded"), true),
                HudAutoDim = !Equals(Json.Get(map, "hudAutoDim"), false),
                HudX = placed ? (int?)(int)x : null,
                HudY = placed ? (int?)(int)y : null
            };
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
    }

    internal static void Write(string path, bool muted)
    {
        var preferences = ReadPreferences(path);
        preferences.Muted = muted;
        Write(path, preferences);
    }

    internal static void Write(string path, TrayPreferences preferences)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        string json = Json.Serializer().Serialize(new Dictionary<string, object>
        {
            { "muted", preferences.Muted }, { "hudPinned", preferences.HudPinned },
            { "hudExpanded", preferences.HudExpanded }, { "hudAutoDim", preferences.HudAutoDim },
            { "hudX", preferences.HudX }, { "hudY", preferences.HudY }
        });
        string temp = path + ".tmp";
        try
        {
            File.WriteAllText(temp, json, new UTF8Encoding(false));
            const int replaceExisting = 1;
            if (!Native.MoveFileEx(temp, path, replaceExisting)) throw new IOException("Cannot replace tray state.");
        }
        finally
        {
            if (File.Exists(temp))
            {
                try { File.Delete(temp); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
    }
}

internal static class AppBrand
{
    internal const string OfficeName = "RelayDock";

    internal static Icon LoadWindowIcon()
    {
        try
        {
            Icon icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            if (icon != null) return icon;
        }
        catch (Exception) { }

        // Clone the borrowed icon before the fallback releases its native handle.
        using (var fallback = new TrayIconImage(Theme.Green, 32))
            return (Icon)fallback.Icon.Clone();
    }
}

internal enum StartupRegistrationState { Disabled, EnabledForCurrentProfile, OwnedByOtherProfile }

internal sealed class StartupRegistration
{
    private const string KeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string ValueName = "RelayDock";
    private readonly Func<string> read;
    private readonly Action<string> write;
    internal readonly string Command;

    internal StartupRegistration(string exe, RuntimeConfig runtime, Func<string> read, Action<string> write)
    {
        this.read = read;
        this.write = write;
        Command = ManagedAppProcess.QuoteArg(exe) + " --background";
        if (runtime.Repo != null) Command += " --repo " + ManagedAppProcess.QuoteArg(runtime.Repo);
        else if (runtime.ForceStandalone) Command += " --standalone";
        if (runtime.OverrideDir != null) Command += " --data-dir " + ManagedAppProcess.QuoteArg(runtime.OverrideDir);
    }

    internal static StartupRegistration Windows(RuntimeConfig runtime)
    {
        return new StartupRegistration(Application.ExecutablePath, runtime, delegate
        {
            using (var key = Registry.CurrentUser.OpenSubKey(KeyPath))
                return key == null ? null : key.GetValue(ValueName, null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
        }, value =>
        {
            using (var key = Registry.CurrentUser.CreateSubKey(KeyPath))
            {
                if (value == null) key.DeleteValue(ValueName, false);
                else key.SetValue(ValueName, value, RegistryValueKind.String);
            }
        });
    }

    internal StartupRegistrationState State
    {
        get
        {
            string current = read();
            if (string.IsNullOrWhiteSpace(current)) return StartupRegistrationState.Disabled;
            return Listener.ParseCommandLine(current.Trim()).SequenceEqual(Listener.ParseCommandLine(Command),
                StringComparer.OrdinalIgnoreCase) ? StartupRegistrationState.EnabledForCurrentProfile
                : StartupRegistrationState.OwnedByOtherProfile;
        }
    }

    internal bool Enabled { get { return State == StartupRegistrationState.EnabledForCurrentProfile; } }

    internal bool SetEnabled(bool enabled, bool force = false)
    {
        var state = State;
        if (state == StartupRegistrationState.OwnedByOtherProfile && (!enabled || !force)) return false;
        if (enabled && Command.Length > 260) throw new InvalidOperationException("Startup command is too long.");
        if (enabled || state != StartupRegistrationState.Disabled) write(enabled ? Command : null);
        return true;
    }
}
