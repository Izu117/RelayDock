using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

[assembly: AssemblyTitle("RelayDock")]
[assembly: AssemblyDescription("Native Windows macOS-style Glass Dock, floating Mini-HUD, and zero-token AI agent monitor")]
[assembly: AssemblyProduct("RelayDock")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

internal static class Program
{
    internal const string LauncherPath = @"visual-office\Start-VisualOffice.ps1";

    [STAThread]
    private static int Main(string[] args)
    {
        if (Array.IndexOf(args, "--self-test") >= 0) return SelfTest.Run();

        try
        {
            string repo;
            if (!TryGetRepo(args, out repo))
            {
                const string error = "--repo must point to a directory containing visual-office\\Start-VisualOffice.ps1.";
                if (Console.OpenStandardError() != Stream.Null || Native.AttachConsole(uint.MaxValue)) Console.Error.WriteLine(error);
                else MessageBox.Show(error, AppBrand.OfficeName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            bool show = Array.IndexOf(args, "--show") >= 0;

            // Create the signal first so a second launch can signal during primary startup.
            using (var showSignal = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\RelayDock.TrayApp.Show"))
            using (var mutex = new Mutex(false, @"Local\RelayDock.TrayApp"))
            {
                bool ownsMutex;
                try { ownsMutex = mutex.WaitOne(0); }
                catch (AbandonedMutexException) { ownsMutex = true; }
                if (!ownsMutex)
                {
                    if (show) showSignal.Set();
                    return 0;
                }

                try
                {
                    Native.SetProcessDPIAware();
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    using (var app = new TrayApp(repo, showSignal))
                    {
                        if (show) app.ShowPopup();
                        Application.Run(app);
                    }
                }
                finally { mutex.ReleaseMutex(); }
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
        repo = null;
        int index = Array.IndexOf(args, "--repo");
        if (index >= 0 && (index + 1 == args.Length || string.IsNullOrWhiteSpace(args[index + 1]) ||
            args[index + 1].StartsWith("-", StringComparison.Ordinal) ||
            Array.IndexOf(args, "--repo", index + 1) >= 0)) return false;
        try
        {
            string path = Path.GetFullPath(index < 0
                ? Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "..")
                : args[index + 1]);
            if (!Directory.Exists(path) || !File.Exists(Path.Combine(path, LauncherPath))) return false;
            repo = path;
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

internal sealed class AgentRow
{
    internal readonly string Key, Project, Label, Focus, Role, Effort;
    internal readonly DateTimeOffset? Started;
    internal readonly int Workers;

    internal AgentRow(string key, string project, string label, string focus, string role, DateTimeOffset? started,
        int workers = 1, string effort = null)
    {
        Key = key;
        Project = project;
        Label = label;
        Focus = focus;
        Role = role;
        Started = started;
        Workers = Math.Max(1, Math.Min(workers, 999));
        Effort = effort;
    }

    internal string WorkerSuffix { get { return Workers > 1 ? " ×" + Workers : ""; } }
    internal string DisplayLabel { get { return Label + WorkerSuffix; } }

    internal long Elapsed(DateTimeOffset now)
    {
        return Started.HasValue ? Math.Max(0, (long)(now - Started.Value).TotalSeconds) : -1;
    }

    public override string ToString()
    {
        return Project + " · " + DisplayLabel + " · " + Focus;
    }
}

internal sealed class Snapshot
{
    private const int MaxDynamicLanes = 12;
    private const int MaxCatalog = 12;
    private const int MaxCatalogName = 48;
    private static readonly Dictionary<string, string> ProjectNames = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        { "relay", AppBrand.OfficeName }, { "izu", AppBrand.OfficeName }
    };

    private static readonly HashSet<string> FocusLabels = new HashSet<string>(StringComparer.Ordinal)
    {
        "Coordinating", "Verifying", "Exploring", "Editing", "Working",
        "Reading code", "Editing code", "Running command", "Calling subagent", "Auditing"
    };
    private static readonly HashSet<string> EffortTiers = new HashSet<string>(StringComparer.Ordinal)
    {
        "xlow", "low", "medium", "high", "xhigh", "max"
    };

    // Catalog and registered agent names are display metadata. Reject path, URL, shell and token-shaped values.
    private static readonly Regex DisplayName = new Regex(@"\A[\p{L}\p{M}\p{Nd}][\p{L}\p{M}\p{Nd} ._+·()\-]{0,47}\z");
    private static readonly Regex CatalogId = new Regex(@"\A[a-z0-9][a-z0-9-]{1,31}\z");
    private static readonly Regex CatalogBrain = new Regex(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z");
    private static readonly Regex SecretShape = new Regex(
        @"\A(?:(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{12,}\z|(?:sk|pk|rk|gh[pousr]|xox[abprs]|akia)[-_]|github_pat_|glpat-|npm_|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z|[0-9a-f]{32,}\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex LaneId = new Regex(@"\A[a-z0-9][a-z0-9-]{1,39}\z");
    private static readonly Regex LaneText = new Regex(@"\A[\p{L}\p{N}][\p{L}\p{N} ._·+()\-]*\z");
    private static readonly HashSet<string> PrototypeKeys = new HashSet<string>(StringComparer.Ordinal)
    {
        "constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty"
    };
    private static readonly char[] NameTokenSeparators = { ' ', '(', ')', '·', '+' };

    internal static bool IsPrototypeKey(string key) { return PrototypeKeys.Contains(key); }

    internal readonly List<AgentRow> Agents = new List<AgentRow>();
    internal readonly HashSet<string> UnverifiedLanePrefixes = new HashSet<string>(StringComparer.Ordinal);
    internal readonly int Projects;
    internal int Gates { get; private set; }
    internal int PartialLanes { get { return UnverifiedLanePrefixes.Count; } }

    private Snapshot(int projects) { Projects = projects; }

    private static string NormalizeDisplay(string text)
    {
        try { return text.Normalize(NormalizationForm.FormC); }
        catch (ArgumentException) { return ""; }
    }

    private static string SafeName(string name, string fallback)
    {
        name = NormalizeDisplay(name);
        return DisplayName.IsMatch(name) && !SecretShaped(name) ? name : fallback;
    }

    private static string SafeName(string name, int maxLength)
    {
        name = NormalizeDisplay(name);
        if (name.Length > maxLength || !LaneText.IsMatch(name) || SecretShaped(name)) return null;
        return name;
    }

    internal static bool SecretShaped(string name)
    {
        return SecretShape.IsMatch(name) ||
            name.Split(NameTokenSeparators).Any(token => SecretShape.IsMatch(token.Trim('.')));
    }

    private static bool IsCatalogName(string name)
    {
        // Match the Web catalog's Unicode letters and numbers, including supplementary characters.
        if (name.Length == 0 || name.Length > 2 * MaxCatalogName) return false;
        int count = 0;
        for (int at = 0; at < name.Length; at += char.IsSurrogatePair(name, at) ? 2 : 1)
        {
            if (++count > MaxCatalogName) return false;
            var category = CharUnicodeInfo.GetUnicodeCategory(name, at);
            bool letterOrNumber = (category >= UnicodeCategory.UppercaseLetter && category <= UnicodeCategory.OtherLetter) ||
                (category >= UnicodeCategory.DecimalDigitNumber && category <= UnicodeCategory.OtherNumber);
            if (!letterOrNumber && (at == 0 || " ._()-".IndexOf(name[at]) < 0)) return false;
        }
        return !SecretShaped(name);
    }

    private static bool IsWatchProject(Dictionary<string, object> project)
    {
        return project != null && Json.Get(Json.Map(Json.Get(project, "claude")), "active") is bool &&
            Json.Get(project, "delegations") is object[];
    }

    internal static Snapshot Parse(string json, JavaScriptSerializer serializer)
    {
        var root = Json.Map(serializer.DeserializeObject(json));
        var projects = Json.Map(Json.Get(root, "projects"));
        if (projects == null) throw new FormatException("Missing projects.");

        var catalog = Json.ArrayOf(root, "catalog");
        bool replaceCatalog = Equals(Json.Get(root, "replaceCatalog"), true);
        var names = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (object item in catalog.Take(MaxCatalog))
        {
            var project = Json.Map(item);
            string id = Json.Text(project, "id");
            if (!CatalogId.IsMatch(id) || PrototypeKeys.Contains(id) || id == "unassigned" || names.ContainsKey(id)) continue;
            string name = NormalizeDisplay(Json.Text(project, "name"));
            if (!IsCatalogName(name)) continue;
            if (project.ContainsKey("brain"))
            {
                string brainName = Json.Text(project, "brain");
                if (!CatalogBrain.IsMatch(brainName) || SecretShaped(brainName)) continue;
            }
            if (IsWatchProject(Json.Map(Json.Get(projects, id)))) names.Add(id, name);
        }
        if (replaceCatalog && names.Count == 0) throw new FormatException("Empty replacement catalog.");

        var snapshot = new Snapshot(replaceCatalog ? names.Count : projects.Count);
        var projectIds = replaceCatalog ? names.Keys.AsEnumerable() : projects.Keys;
        foreach (string projectId in projectIds.OrderBy(key => key, StringComparer.Ordinal))
        {
            var project = Json.Map(projects[projectId]);
            var brain = Json.Map(Json.Get(project, "sharedBrain"));
            snapshot.Gates += Json.ArrayOf(brain, "gates").Length;

            string name;
            if (!names.TryGetValue(projectId, out name) && !ProjectNames.TryGetValue(projectId, out name))
                name = SafeName(projectId, "Project");
            string prefix = projectId + "\0";
            var lanes = new Dictionary<string, AgentRow>(StringComparer.Ordinal);
            var laneNames = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                { "claude", "Claude · Sonnet" }, { "codex", "Codex · Sol" }
            };
            var canonical = Json.Get(project, "lanes") as object[];
            var canonicalIds = new HashSet<string>(StringComparer.Ordinal);
            int extraSlots = canonical == null ? MaxDynamicLanes
                : MaxDynamicLanes - snapshot.AddCanonicalLanes(canonical, canonicalIds, lanes, laneNames, prefix, name);
            snapshot.AddLegacyLanes(Json.Map(Json.Get(project, "roles")), canonicalIds, extraSlots, lanes, laneNames, prefix, name);

            var delegationKeys = new HashSet<string>(StringComparer.Ordinal);
            var claimedLanes = new HashSet<string>(StringComparer.Ordinal);
            foreach (object item in Json.ArrayOf(project, "delegations"))
            {
                var delegation = Json.Map(item);
                if (Json.Text(delegation, "state") != "running") continue;
                string target = Json.Text(delegation, "target");
                if (target == "sol") target = "codex";
                var started = Json.Date(delegation, "startedAt");
                string id = Json.Text(delegation, "id");
                string key = prefix + "delegation\0" + target + "\0" + id + "\0" + Stamp(started);
                if (!delegationKeys.Add(key)) continue;

                AgentRow lane;
                if (started.HasValue && lanes.TryGetValue(target, out lane) && lane.Started == started &&
                    claimedLanes.Add(lane.Key)) continue;

                string label;
                if (!laneNames.TryGetValue(target, out label)) label = "Dispatched agent";
                snapshot.Agents.Add(new AgentRow(key, name, label, "Executing dispatched task", "delegation", started));
            }
        }
        return snapshot;
    }

    private int AddCanonicalLanes(object[] items, HashSet<string> ids, Dictionary<string, AgentRow> lanes,
        Dictionary<string, string> names, string prefix, string project)
    {
        int extras = 0;
        foreach (object item in items)
        {
            var data = Json.Map(item);
            if (data == null || data.Keys.Any(PrototypeKeys.Contains)) continue;
            string id = Json.Text(data, "id"), kind = Json.Text(data, "kind"), status = Json.Text(data, "status");
            if (!LaneId.IsMatch(id) || PrototypeKeys.Contains(id) || ids.Contains(id)) continue;
            bool core = id == "neon" || id == "claude" || id == "codex";
            bool ide = kind == "ide";
            bool partial = Equals(Json.Get(data, "partial"), true);
            bool takesSlot = !core && !(ide && status == "unknown" && partial);
            if (core != (kind == "core") || ide != (id == "cursor") || (takesSlot && extras >= MaxDynamicLanes)) continue;
            if ((kind == "model") != id.StartsWith("model-", StringComparison.Ordinal) ||
                (kind == "parallel" && !id.StartsWith("codex-slot-", StringComparison.Ordinal))) continue;

            string actualProvider = Json.Text(data, "provider");
            string provider = null, role;
            bool validProvider;
            switch (kind)
            {
                case "core":
                    provider = id == "neon" ? "antigravity" : id;
                    role = id == "neon" ? "Coordinator" : id == "claude" ? "Lead Coder" : "Backend & Audit";
                    validProvider = actualProvider == provider;
                    break;
                case "parallel": provider = "codex"; role = "Parallel lane"; validProvider = actualProvider == provider; break;
                case "model": role = "Dynamic model"; validProvider = actualProvider == "codex" || actualProvider == "antigravity" ||
                    (actualProvider == "claude" && id.StartsWith("model-claude-", StringComparison.Ordinal)) || actualProvider == "cursor"; break;
                case "external": provider = "external"; role = "External agent"; validProvider = actualProvider == provider; break;
                case "ide": provider = "cursor"; role = "IDE Agent"; validProvider = actualProvider == provider; break;
                default: continue;
            }
            bool running = status == "running";
            string label = SafeName(Json.Text(data, "name"), 48), shortName = SafeName(Json.Text(data, "short"), 16);
            if ((!running && status != "recent" && status != "quiet" && status != "unknown") ||
                !Equals(Json.Get(data, "active"), running) || !validProvider ||
                NormalizeDisplay(Json.Text(data, "role")) != role ||
                label == null || shortName == null) continue;
            if (ide && (label != "Cursor · Agent" || shortName != "Cursor" ||
                (!running && status != "recent" && !(status == "unknown" && partial)))) continue;

            ids.Add(id);
            if (takesSlot) extras++;
            names[id] = label;
            if (status == "unknown" || partial)
                UnverifiedLanePrefixes.Add(LanePrefix(prefix, id));
            if (running) AddLane(lanes, prefix, project, id, label, data, Json.IsoDate(data, "startedAt"), "activity", "focus");
        }
        return extras;
    }

    private void AddLegacyLanes(Dictionary<string, object> roles, HashSet<string> canonicalIds, int extraSlots,
        Dictionary<string, AgentRow> lanes, Dictionary<string, string> names, string prefix, string project)
    {
        if (!canonicalIds.Contains("neon"))
        {
            var neon = Json.Map(Json.Get(roles, "neon"));
            if (Equals(Json.Get(neon, "partial"), true)) UnverifiedLanePrefixes.Add(LanePrefix(prefix, "neon"));
            AddLegacyLane(lanes, prefix, project, "neon", "Antigravity · Neon", neon);
        }
        if (!canonicalIds.Contains("claude"))
        {
            var claude = Json.Map(Json.Get(roles, "claude"));
            if (Json.Text(claude, "model").IndexOf("opus", StringComparison.OrdinalIgnoreCase) >= 0)
                names["claude"] = "Claude · Opus";
            AddLegacyLane(lanes, prefix, project, "claude", names["claude"], claude);
        }
        if (!canonicalIds.Contains("codex"))
            AddLegacyLane(lanes, prefix, project, "codex", names["codex"], Json.Map(Json.Get(roles, "codex")));
        foreach (object item in Json.ArrayOf(roles, "extras"))
        {
            if (extraSlots == 0) break;
            var extra = Json.Map(item);
            string id = Json.Text(extra, "id");
            if (id.Length == 0 || id == "neon" || names.ContainsKey(id)) continue;
            string label = SafeName(Json.Text(extra, "name"), "External agent");
            names.Add(id, label);
            extraSlots--;
            AddLegacyLane(lanes, prefix, project, id, label, extra);
        }
    }

    private void AddLegacyLane(Dictionary<string, AgentRow> lanes, string prefix, string project, string role, string label,
        Dictionary<string, object> data)
    {
        object workers = Json.Get(data, "workers");
        if (!Equals(Json.Get(data, "active"), true) && (role != "claude" && role != "codex" ||
            !(workers is int) || (int)workers <= 0)) return;
        AddLane(lanes, prefix, project, role, label, data, Json.Date(data, "startedAt"), "focus", "activity");
    }

    private void AddLane(Dictionary<string, AgentRow> lanes, string prefix, string project, string role, string label,
        Dictionary<string, object> data, DateTimeOffset? started, string first, string second)
    {
        string focus = NormalizeDisplay(Json.Text(data, first));
        if (!FocusLabels.Contains(focus)) focus = NormalizeDisplay(Json.Text(data, second));
        if (!FocusLabels.Contains(focus)) focus = "Working";
        object rawWorkers = Json.Get(data, "workers");
        int workers = rawWorkers is int ? (int)rawWorkers : rawWorkers is long ? (int)Math.Min(999, Math.Max(1, (long)rawWorkers)) : 1;
        string effort = Json.Text(data, "effort").ToLowerInvariant();
        var row = new AgentRow(LanePrefix(prefix, role) + Stamp(started), project, label, focus, role, started,
            workers, EffortTiers.Contains(effort) ? effort : null);
        lanes.Add(role, row);
        Agents.Add(row);
    }

    private static string LanePrefix(string prefix, string id) { return prefix + id + "\0"; }

    internal int ActiveWorkers { get { return Agents.Sum(row => Math.Max(1, row.Workers)); } }

    internal bool IsUnverifiedLaneKey(string key)
    {
        return UnverifiedLanePrefixes.Count > 0 && UnverifiedLanePrefixes.Contains(key.Substring(0, key.LastIndexOf('\0') + 1));
    }

    private static long Stamp(DateTimeOffset? started) { return started.HasValue ? started.Value.UtcTicks : 0; }
}

internal sealed class AlertLedger
{
    private readonly HashSet<string> watchdog = new HashSet<string>(StringComparer.Ordinal);
    private bool occupied;
    private int stops;
    internal bool HasWatchdog { get { return watchdog.Count > 0; } }
    internal bool FreshWatchdog { get; private set; }

    internal List<string> Update(Snapshot snapshot, ServerMode mode, int unexpectedStops, DateTimeOffset now, bool muted,
        bool stale = false)
    {
        FreshWatchdog = false;
        var alerts = new List<string>();
        if (mode != ServerMode.Unknown)
        {
            if (mode == ServerMode.Occupied && !occupied) alerts.Add("Port 4173 is busy.");
            occupied = mode == ServerMode.Occupied;
        }
        if (unexpectedStops != stops) alerts.Add("RelayDock server stopped unexpectedly.");
        stops = unexpectedStops;

        if (snapshot != null && !stale)
        {
            var overdue = new HashSet<string>(snapshot.Agents
                .Where(row => row.Role != "neon" && row.Elapsed(now) >= 300 && !snapshot.IsUnverifiedLaneKey(row.Key))
                .Select(row => row.Key), StringComparer.Ordinal);
            watchdog.RemoveWhere(key => !overdue.Contains(key) && !snapshot.IsUnverifiedLaneKey(key));
            int fresh = overdue.Count(key => watchdog.Add(key));
            FreshWatchdog = fresh > 0;
            if (fresh == 1) alerts.Add("An agent has been running over 5 minutes. Click to open RelayDock.");
            if (fresh > 1) alerts.Add(fresh + " agents running over 5 minutes. Click to open RelayDock.");
        }
        if (muted) alerts.Clear();
        return alerts;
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

internal enum ServerMode { Unknown, Off, Running, Occupied, Starting }
internal enum ServerAction { None, Start, Stop, Restart, StopAndExit }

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

internal sealed class Listener
{
    private static readonly Regex AbsoluteWindowsPath = new Regex(
        @"\A(?:[A-Za-z]:[\\/]|\\\\(?!\.{1,2}\\)[^\\/?*:]+\\(?!\.{1,2}(?:[\\/]|\z))[^\\/?*:]+(?=[\\/]|\z))");

    internal readonly ServerMode Mode;
    internal readonly int Pid;

    internal Listener(ServerMode mode, int pid = 0) { Mode = mode; Pid = pid; }

    internal static Listener Inspect(string vite)
    {
        var bound = ReadPort();
        if (bound.Pid != 0 && IsVite(bound.Pid, vite)) return new Listener(ServerMode.Running, bound.Pid);
        return new Listener(bound.Mode);
    }

    internal static bool Stop(int expectedPid, string vite, Action terminating)
    {
        var bound = ReadPort();
        if (bound.Mode == ServerMode.Off) return true;
        if (expectedPid == 0 || bound.Pid != expectedPid) return false;
        using (var process = Process.GetProcessById(bound.Pid))
        {
            // A held process handle pins the original process object through the WMI and listener rechecks.
            IntPtr handle = process.Handle;
            if (process.HasExited || !IsVite(bound.Pid, vite) || ReadPort().Pid != bound.Pid) return false;
            if (!Native.TerminateProcess(handle, 1)) return false;
            terminating();
            return process.WaitForExit(2500);
        }
    }

    internal static bool IsViteCommand(string name, string command, string vite)
    {
        if (!string.Equals(name, "node.exe", StringComparison.OrdinalIgnoreCase) || string.IsNullOrWhiteSpace(command)) return false;
        int count;
        IntPtr argv = Native.CommandLineToArgvW(command, out count);
        if (argv == IntPtr.Zero) return false;
        try
        {
            if (count < 4) return false;
            string script = Argument(argv, 1);
            if (!IsFullyQualifiedWindowsPath(script) || !string.Equals(Path.GetFullPath(script), vite, StringComparison.OrdinalIgnoreCase))
                return false;

            int portOptions = 0;
            for (int i = 2; i < count; i++)
            {
                string arg = Argument(argv, i);
                if (arg == "--") break;
                if (arg.StartsWith("--port=", StringComparison.Ordinal)) return false;
                if (arg != "--port") continue;
                if (++portOptions > 1 || ++i == count || Argument(argv, i) != "4173") return false;
            }
            return portOptions == 1;
        }
        catch (ArgumentException) { return false; }
        catch (NotSupportedException) { return false; }
        catch (IOException) { return false; }
        finally { Native.LocalFree(argv); }
    }

    internal static bool IsFullyQualifiedWindowsPath(string path)
    {
        return path != null && AbsoluteWindowsPath.IsMatch(path);
    }

    private static string Argument(IntPtr argv, int i)
    {
        return Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size));
    }

    private static bool IsVite(int pid, string vite)
    {
        var options = new EnumerationOptions { Timeout = TimeSpan.FromSeconds(2), ReturnImmediately = true };
        using (var search = new ManagementObjectSearcher(new ManagementScope(@"root\cimv2"),
            new ObjectQuery("SELECT Name, CommandLine FROM Win32_Process WHERE ProcessId=" + pid), options))
        using (var results = search.Get())
        {
            foreach (ManagementBaseObject item in results)
                using (item) return IsViteCommand(item["Name"] as string, item["CommandLine"] as string, vite);
        }
        return false;
    }

    internal static bool MatchesApp(int pid, AppConfig app)
    {
        try
        {
            const uint queryLimitedInformation = 0x1000;
            string path;
            using (var process = Native.OpenProcess(queryLimitedInformation, false, pid))
            {
                int size = 32768;
                var image = new StringBuilder(size);
                if (process.IsInvalid || !Native.QueryFullProcessImageNameW(process, 0, image, ref size)) return false;
                path = NormalizeImage(image.ToString());
            }
            if (path == null) return false;
            if (app.Args.Length == 0) return string.Equals(path, app.Exe, StringComparison.OrdinalIgnoreCase);
            if (!string.Equals(Path.GetFileName(path), Path.GetFileName(app.Exe), StringComparison.OrdinalIgnoreCase))
                return false;

            var options = new EnumerationOptions { Timeout = TimeSpan.FromSeconds(2), ReturnImmediately = true };
            using (var search = new ManagementObjectSearcher(new ManagementScope(@"root\cimv2"),
                new ObjectQuery("SELECT CommandLine FROM Win32_Process WHERE ProcessId=" + pid), options))
            using (var results = search.Get())
            {
                foreach (ManagementBaseObject item in results)
                    using (item) return MatchesAppCommand(path, item["CommandLine"] as string, app);
            }
        }
        catch (ManagementException) { }
        catch (COMException) { }
        catch (UnauthorizedAccessException) { }
        return false;
    }

    private static string NormalizeImage(string executable)
    {
        if (!IsFullyQualifiedWindowsPath(executable)) return null;
        try { return Path.GetFullPath(executable); }
        catch (ArgumentException) { return null; }
        catch (NotSupportedException) { return null; }
        catch (IOException) { return null; }
    }

    internal static bool MatchesAppCommand(string executable, string command, AppConfig app)
    {
        string path = NormalizeImage(executable);
        if (path == null) return false;
        bool exactPath = string.Equals(path, app.Exe, StringComparison.OrdinalIgnoreCase);
        if (app.Args.Length == 0) return exactPath;
        if (!string.Equals(Path.GetFileName(path), Path.GetFileName(app.Exe), StringComparison.OrdinalIgnoreCase) ||
            string.IsNullOrWhiteSpace(command)) return false;

        // A venv shim can hand off to a different interpreter. Match configured tokens in order.
        string[] args = ParseCommandLine(command);
        if (args.Length == 0) return false;
        int position = 1;
        for (int i = 0; i < app.Args.Length; i++)
        {
            string arg = app.Args[i];
            if (string.IsNullOrEmpty(arg)) continue;
            string value = i + 1 < app.Args.Length ? app.Args[i + 1] : null;
            bool pair = arg.Length > 1 && arg[0] == '-' && arg != "--" && arg.IndexOf('=') < 0 &&
                !string.IsNullOrEmpty(value) && value[0] != '-';
            while (position < args.Length &&
                (args[position] != arg || (pair && (position + 1 == args.Length || args[position + 1] != value))))
                position++;
            if (position >= args.Length) return false;
            position += pair ? 2 : 1;
            if (pair) i++;
        }
        return exactPath || position > 1;
    }

    internal static string[] ParseCommandLine(string command)
    {
        int count;
        IntPtr argv = Native.CommandLineToArgvW(command, out count);
        if (argv == IntPtr.Zero) return new string[0];
        try { return Enumerable.Range(0, count).Select(i => Argument(argv, i)).ToArray(); }
        finally { Native.LocalFree(argv); }
    }

    internal static Listener ReadPort(int port = 4173)
    {
        var exact = new HashSet<int>();
        bool wildcard = CollectListeners(2, port, exact) | CollectListeners(23, port, exact);
        if (exact.Count == 1) return new Listener(ServerMode.Occupied, exact.First());
        return new Listener(exact.Count > 0 || wildcard ? ServerMode.Occupied : ServerMode.Off);
    }

    internal static Dictionary<int, int> FindPortPids(IEnumerable<int> ports)
    {
        return ScanPorts(ports).All;
    }

    internal enum BindAddress { Other, IPv4Loopback, IPv4Wildcard, IPv4Mapped, IPv6Loopback, IPv6Wildcard }

    internal sealed class PortScan
    {
        internal readonly Dictionary<int, int> All = new Dictionary<int, int>();
        internal readonly Dictionary<int, int> IPv4 = new Dictionary<int, int>();
        internal readonly Dictionary<int, int> Localhost = new Dictionary<int, int>();

        internal void Add(int port, int pid, BindAddress address)
        {
            AddOwner(All, port, pid);
            if (address == BindAddress.Other) return;
            AddOwner(Localhost, port, pid);
            if (address != BindAddress.IPv6Loopback && address != BindAddress.IPv6Wildcard) AddOwner(IPv4, port, pid);
        }

        private static void AddOwner(Dictionary<int, int> owners, int port, int pid)
        {
            // A zero owner denotes multiple listeners. An ambiguous port still blocks a new launch.
            int previous;
            owners[port] = owners.TryGetValue(port, out previous) && previous != pid ? 0 : pid;
        }
    }

    internal static PortScan ScanPorts(IEnumerable<int> ports)
    {
        var requested = new HashSet<int>(ports);
        var scan = new PortScan();
        if (requested.Count != 0)
        {
            Action<int, int, BindAddress> collect = (port, pid, address) =>
            {
                if (requested.Contains(port)) scan.Add(port, pid, address);
            };
            ReadListeners(2, collect);
            ReadListeners(23, collect);
        }
        return scan;
    }

    internal static int? FindPortPid(int port)
    {
        int pid;
        return FindPortPids(new[] { port }).TryGetValue(port, out pid) ? pid : (int?)null;
    }

    private static bool CollectListeners(int family, int port, HashSet<int> exact)
    {
        bool wildcard = false;
        ReadListeners(family, delegate(int localPort, int pid, BindAddress address)
        {
            if (localPort != port) return;
            if (address == BindAddress.IPv4Loopback) exact.Add(pid);
            else if (address != BindAddress.Other && address != BindAddress.IPv6Loopback) wildcard = true;
        });
        return wildcard;
    }

    internal static BindAddress ClassifyAddress(bool v4, long first, long second)
    {
        if (v4)
        {
            if (first == 0x0100007f) return BindAddress.IPv4Loopback;
            return first == 0 ? BindAddress.IPv4Wildcard : BindAddress.Other;
        }
        if (first != 0) return BindAddress.Other;
        if (second == 0) return BindAddress.IPv6Wildcard;
        if (second == 0x0100000000000000L) return BindAddress.IPv6Loopback;
        if (second == 0x00000000ffff0000L || second == 0x0100007fffff0000L) return BindAddress.IPv4Mapped;
        return BindAddress.Other;
    }

    private static void ReadListeners(int family, Action<int, int, BindAddress> visit)
    {
        // TCP_TABLE_OWNER_PID_LISTENER = 3. Native rows have only byte arrays and 32-bit fields.
        const uint insufficientBuffer = 122;
        int size = 0;
        uint result = Native.GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, 3, 0);
        while (result == insufficientBuffer && size >= 4 && size <= 16 * 1024 * 1024)
        {
            IntPtr table = Marshal.AllocHGlobal(size);
            try
            {
                result = Native.GetExtendedTcpTable(table, ref size, false, family, 3, 0);
                if (result != 0) continue;
                bool v4 = family == 2;
                int stride = v4 ? 24 : 56;
                int count = Marshal.ReadInt32(table);
                for (int row = 4, i = 0; i < count && row <= size - stride; i++, row += stride)
                {
                    int portOffset = row + (v4 ? 8 : 20);
                    int localPort = (Marshal.ReadByte(table, portOffset) << 8) | Marshal.ReadByte(table, portOffset + 1);
                    var address = v4 ? ClassifyAddress(true, Marshal.ReadInt32(table, row + 4), 0)
                        : ClassifyAddress(false, Marshal.ReadInt64(table, row), Marshal.ReadInt64(table, row + 8));
                    visit(localPort, Marshal.ReadInt32(table, row + (v4 ? 20 : 52)), address);
                }
                return;
            }
            finally { Marshal.FreeHGlobal(table); }
        }
        if (family == 23 && result == 50) return; // IPv6 support can be disabled.
        throw new InvalidOperationException("Unable to check port ownership.");
    }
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
        new LocalAiPreset("comfyui", "ComfyUI", ":8188 · Image studio", 8188, "http://127.0.0.1:8188/"),
        new LocalAiPreset("everyweeb", "Everyweeb", ":8765 · Local AI UI", 8765, "http://127.0.0.1:8765/"),
        new LocalAiPreset("subloom", "SubLoom", ":8766 · Subtitle studio", 8766, "http://127.0.0.1:8766/")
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

internal sealed class AppConfig
{
    internal const string OfficeId = "relaydock";
    internal readonly string Id, Name, Subtitle, Exe, Cwd;
    internal readonly string IconPath;
    internal readonly string[] Args;
    internal readonly int Port;
    internal readonly Uri Url;
    internal bool HasExe { get { return !string.IsNullOrEmpty(Exe); } }

    internal AppConfig(string id, string name, string subtitle, string exe, string[] args, string cwd, int port, Uri url,
        string iconPath = null)
    {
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
}

internal sealed class AppRegistry
{
    private const int MaxBytes = 256 * 1024;
    private const int MaxApps = 12;
    private const string RegistryPath = @"visual-office\office-apps.json";
    private const string ReadFailure = "Could not read office-apps.json.";
    private static readonly object presetWriteLock = new object();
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
        try
        {
            object[] items;
            int appsEnd;
            using (var file = OpenRegistryReader(Path.Combine(repoPath, RegistryPath)))
                ReadRegistry(file, serializer, out items, out appsEnd);
            if (items.Length > MaxApps) throw new FormatException();
            var registry = new AppRegistry();
            var ids = new HashSet<string>(StringComparer.Ordinal);
            foreach (object item in items)
            {
                AppConfig app = Validate(Json.Map(item));
                if (app != null && ids.Add(app.Id)) registry.Apps.Add(app);
            }
            return registry.Apps.Count == items.Length ? registry : WithInvalidEntries(registry);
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

    private static FileStream OpenRegistryReader(string path)
    {
        return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
    }

    private static FileStream OpenRegistryForPreset(string path)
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

        // Locate the end of the apps array while checking the strict JSON grammar.
        int cursor = 0;
        appsEnd = -1;
        if (NextJsonToken(json, ref cursor) != '{') throw new FormatException();
        char next;
        do
        {
            int keyStart = cursor;
            if (NextJsonToken(json, ref cursor) != '"') throw new FormatException();
            string key = serializer.Deserialize<string>(json.Substring(keyStart, cursor - keyStart));
            if (NextJsonToken(json, ref cursor) != ':' || !ReadJsonValue(json, ref cursor, 1)) throw new FormatException();
            if (key == "apps")
            {
                if (appsEnd >= 0 || json[cursor - 1] != ']') throw new FormatException();
                appsEnd = cursor - 1;
            }
            next = NextJsonToken(json, ref cursor);
        } while (next == ',');
        if (next != '}' || appsEnd < 0 || json.Skip(cursor).Any(ch => " \t\r\n".IndexOf(ch) < 0)) throw new FormatException();
        items = Json.Get(Json.Map(serializer.DeserializeObject(json)), "apps") as object[];
        if (items == null) throw new FormatException();
        return json;
    }

    internal static bool AddPreset(string repoPath, LocalAiPreset preset, JavaScriptSerializer serializer, out string notice)
    {
        notice = "Invalid local AI preset.";
        if (preset == null) return false;
        var entry = new Dictionary<string, object>
        {
            { "id", preset.Id }, { "name", preset.Name }, { "subtitle", preset.Subtitle },
            { "port", preset.Port }, { "url", preset.Url }
        };
        if (Validate(entry) == null) return false;

        lock (presetWriteLock)
        {
            notice = ReadFailure;
            try
            {
                string path = Path.Combine(repoPath, RegistryPath);
                using (var file = OpenRegistryForPreset(path))
                {
                    string json = null;
                    int appsEnd = 0, appCount = 0;
                    if (file != null)
                    {
                        object[] items;
                        json = ReadRegistry(file, serializer, out items, out appsEnd);
                        if (items.Select(Json.Map).Any(app => Json.Text(app, "id") == preset.Id || Equals(Json.Get(app, "port"), preset.Port)))
                        {
                            notice = preset.Name + " is already in office-apps.json.";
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
                    string item = serializer.Serialize(entry);
                    if (file == null) json = "{\"apps\":[" + item + "]}";
                    else
                    {
                        // Insert before trailing array whitespace so existing entries and metadata stay intact.
                        while (" \t\r\n".IndexOf(json[appsEnd - 1]) >= 0) appsEnd--;
                        json = json.Insert(appsEnd, (appCount == 0 ? "" : ",\r\n    ") + item);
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
                notice = "Added " + preset.Name + " (:" + preset.Port + ").";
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

    private static bool ReadJsonValue(string json, ref int cursor, int depth)
    {
        return ReadJsonValue(json, ref cursor, depth, NextJsonToken(json, ref cursor));
    }

    private static bool ReadJsonValue(string json, ref int cursor, int depth, char token)
    {
        if (depth >= 32) return false;
        if (token != '{' && token != '[') return token == '"' || token == '-' ||
            (token >= '0' && token <= '9') || token == 't' || token == 'f' || token == 'n';
        bool map = token == '{';
        char end = map ? '}' : ']';
        char next = NextJsonToken(json, ref cursor);
        if (next == end) return true;
        while (true)
        {
            if (map)
            {
                if (next != '"' || NextJsonToken(json, ref cursor) != ':') return false;
                next = NextJsonToken(json, ref cursor);
            }
            if (!ReadJsonValue(json, ref cursor, depth + 1, next)) return false;
            next = NextJsonToken(json, ref cursor);
            if (next != ',') return next == end;
            next = NextJsonToken(json, ref cursor);
        }
    }

    private static AppConfig Validate(Dictionary<string, object> entry)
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
        string exe = null, cwd = null;
        string[] args = new string[0];
        if (!monitorOnly)
        {
            exe = SafePath(Json.Text(entry, "exe"));
            if (exe == null || string.IsNullOrEmpty(Path.GetFileName(exe))) return null;
            cwd = entry.TryGetValue("cwd", out value) ? SafePath(value as string) : Path.GetDirectoryName(exe);
            if (cwd == null) return null;
            if (entry.TryGetValue("args", out value))
            {
                var raw = value as object[];
                if (raw == null || raw.Length > 48) return null;
                args = raw.Select(item => item as string).ToArray();
                if (args.Any(arg => arg == null || arg.Length > 512 || arg.IndexOfAny(new[] { '\0', '\r', '\n' }) >= 0))
                    return null;
            }
        }
        int port = 0;
        if (entry.TryGetValue("port", out value))
        {
            if (!(value is int) || (int)value < 1024 || (int)value > 65535) return null;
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
        return new AppConfig(id, name, subtitle, exe, args, cwd, port, url, iconPath);
    }

    private static string Normalize(string value, bool stripControls)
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

    private static string SafePath(string value)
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
        const int extendedLimitInformation = 9;
        const uint killOnJobClose = 0x2000;
        var limits = new Native.JobExtendedLimitInformation();
        limits.BasicLimitInformation.LimitFlags = killOnJobClose;
        int size = Marshal.SizeOf(limits);
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            handle = Native.CreateJobObjectW(IntPtr.Zero, null);
            if (handle == IntPtr.Zero) throw new Win32Exception();
            Marshal.StructureToPtr(limits, buffer, false);
            if (!Native.SetInformationJobObject(handle, extendedLimitInformation, buffer, (uint)size))
                throw new Win32Exception();
        }
        catch
        {
            Dispose();
            throw;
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

    private readonly string repo;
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
    {
        this.repo = repo;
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
            if (AppRegistry.AddPreset(repo, LocalAiCatalog.Find(presetId), Json.Serializer(), out notice)) ReloadSlots();
            Notice = notice;
        });
    }

    private void ReloadSlots()
    {
        configGeneration++;
        var registry = AppRegistry.Load(repo, Json.Serializer());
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
                int? owner = config.Port > 0 ? Listener.FindPortPid(config.Port) : null;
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
                var child = new ManagedAppProcess(config.Exe,
                    string.Join(" ", config.Args.Select(ManagedAppProcess.QuoteArg)), config.Cwd);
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
            if (slot == null || !slot.Config.HasExe || !expected.Config.HasExe) return;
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
        var idle = slots.Where(slot => slot.Child == null && slot.Config.Port > 0).ToArray();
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
            if (slot.Config.HasExe != slot.NextConfig.HasExe)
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

internal static class AppIcons
{
    internal static bool IsIconExtension(string extension)
    {
        return string.Equals(extension, ".png", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(extension, ".ico", StringComparison.OrdinalIgnoreCase);
    }

    internal static Bitmap Load(string path)
    {
        if (path == null) return null;
        try
        {
            string extension = Path.GetExtension(path);
            if (!IsIconExtension(extension) || !File.Exists(path)) return null;
            // Hold a shared read handle only while checking the size and copying the bytes.
            byte[] bytes;
            using (var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (file.Length == 0 || file.Length > 512 * 1024) return null;
                bytes = File.ReadAllBytes(path);
            }
            using (var stream = new MemoryStream(bytes, false))
            {
                if (string.Equals(extension, ".ico", StringComparison.OrdinalIgnoreCase))
                {
                    using (var icon = new Icon(stream, 128, 128)) return icon.ToBitmap();
                }
                // Check the PNG signature and IHDR dimensions before handing the file to GDI+.
                if (bytes.Length < 33 || !bytes.Take(16).SequenceEqual(
                    new byte[] { 137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82 }) ||
                    !SafePngDimension(bytes, 16) || !SafePngDimension(bytes, 20)) return null;
                using (var bitmap = new Bitmap(stream))
                {
                    const int maxCachedEdge = 256;
                    int edge = Math.Max(bitmap.Width, bitmap.Height);
                    if (edge <= maxCachedEdge) return new Bitmap(bitmap);
                    int width = Math.Max(1, bitmap.Width * maxCachedEdge / edge);
                    int height = Math.Max(1, bitmap.Height * maxCachedEdge / edge);
                    return new Bitmap(bitmap, width, height);
                }
            }
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (ArgumentException) { return null; }
        catch (Win32Exception) { return null; }
        catch (ExternalException) { return null; }
        catch (OutOfMemoryException) { return null; } // GDI+ can report malformed images this way.
    }

    private static bool SafePngDimension(byte[] bytes, int offset)
    {
        int size = (bytes[offset + 2] << 8) | bytes[offset + 3];
        return bytes[offset] == 0 && bytes[offset + 1] == 0 && size > 0 && size <= 2048;
    }
}

internal sealed class GpuMetrics
{
    internal readonly string Name;
    internal readonly int UsedMiB, TotalMiB;
    internal readonly int? Utilization, TemperatureC;

    internal GpuMetrics(string name, int used, int total, int? utilization, int? temperatureC)
    {
        Name = name;
        UsedMiB = used;
        TotalMiB = total;
        Utilization = utilization;
        TemperatureC = temperatureC;
    }
}

internal static class SystemMetrics
{
    private static readonly object CpuLock = new object();
    private static long previousIdle, previousKernel, previousUser;
    private static bool hasCpuSample;

    internal static int ReadCpuPercent()
    {
        lock (CpuLock)
        {
            long idle, kernel, user;
            if (!Native.GetSystemTimes(out idle, out kernel, out user)) return -1;
            long total = (kernel - previousKernel) + (user - previousUser);
            long idleDelta = idle - previousIdle;
            bool deltaAvailable = hasCpuSample && total > 0 && idleDelta >= 0;
            previousIdle = idle;
            previousKernel = kernel;
            previousUser = user;
            hasCpuSample = true;
            // Windows includes idle time in the kernel counter.
            return deltaAvailable ? (int)Math.Round(Math.Max(0, Math.Min(100, 100d * (total - idleDelta) / total))) : -1;
        }
    }

    internal static Native.MemoryStatus ReadRam()
    {
        var memory = new Native.MemoryStatus { Length = (uint)Marshal.SizeOf(typeof(Native.MemoryStatus)) };
        if (!Native.GlobalMemoryStatusEx(ref memory)) return default(Native.MemoryStatus);
        return memory;
    }

    internal static string FormatMemory(double used, double total)
    {
        return string.Format(CultureInfo.InvariantCulture, "{0:0.0} / {1:0.0} GB", used, total);
    }

    internal static string ShortGpuName(string name)
    {
        string text = (name ?? "").Trim();
        foreach (string prefix in new[] { "NVIDIA GeForce ", "NVIDIA ", "AMD Radeon " })
            if (text.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return text.Substring(prefix.Length).Trim();
        return text;
    }

    internal static GpuMetrics ParseNvidiaSmi(string csv)
    {
        if (string.IsNullOrWhiteSpace(csv) || csv.Length > 4096) return null;
        string first = csv.Trim().Split('\n')[0].Trim();
        // Read from the numeric end so a product name containing a comma is accepted only when quoted.
        var fields = Regex.Match(first, @"\A\s*(?:""((?:[^""]|"""")+?)""|([^,""]+)),\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+|N/A|\[N/A\])\s*(?:,\s*(\d+(?:\.\d+)?|N/A|\[N/A\])\s*)?\z",
            RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
        if (!fields.Success) return null;
        string name = LogBuffer.Sanitize(fields.Groups[1].Success
            ? fields.Groups[1].Value.Replace("\"\"", "\"") : fields.Groups[2].Value);
        int used, total;
        if (name.Length == 0 || name.Length > 80 ||
            !int.TryParse(fields.Groups[3].Value, NumberStyles.None, CultureInfo.InvariantCulture, out used) ||
            !int.TryParse(fields.Groups[4].Value, NumberStyles.None, CultureInfo.InvariantCulture, out total) ||
            total <= 0 || used > total) return null;
        int? utilization = null, temperature = null;
        string utilText = fields.Groups[5].Value, tempText = fields.Groups[6].Value;
        if (HasGpuNumber(utilText))
        {
            int number;
            if (!int.TryParse(utilText, NumberStyles.None, CultureInfo.InvariantCulture, out number) || number > 100) return null;
            utilization = number;
        }
        if (HasGpuNumber(tempText))
        {
            // Some NVIDIA drivers emit fractional temperatures even in nounits mode.
            decimal number;
            if (!decimal.TryParse(tempText, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out number) ||
                number > 130) return null;
            temperature = (int)Math.Round(number, MidpointRounding.AwayFromZero);
        }
        return new GpuMetrics(name, used, total, utilization, temperature);
    }

    private static bool HasGpuNumber(string text)
    {
        return text.Length > 0 && text.IndexOf("N/A", StringComparison.OrdinalIgnoreCase) < 0;
    }

    internal static GpuMetrics ProbeGpu()
    {
        string exe = Path.Combine(Environment.SystemDirectory, "nvidia-smi.exe");
        if (!File.Exists(exe))
            exe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                @"NVIDIA Corporation\NVSMI\nvidia-smi.exe");
        if (!File.Exists(exe)) return null;
        return RunGpuProbe(exe,
            "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu --format=csv,noheader,nounits", 2000);
    }

    internal static GpuMetrics RunGpuProbe(string exe, string args, int timeout)
    {
        try
        {
            // Disposal kills the job before closing both pipe readers, including after a probe timeout.
            using (var process = new ManagedAppProcess(exe, args, Path.GetDirectoryName(exe)))
            {
                var elapsed = Stopwatch.StartNew();
                var output = ReadProbeOutput(process.StandardOutput);
                var error = ReadProbeOutput(process.StandardError);
                int remaining = Math.Max(0, timeout - (int)elapsed.ElapsedMilliseconds);
                if (!process.WaitForExit(remaining)) return null;
                remaining = Math.Max(0, timeout - (int)elapsed.ElapsedMilliseconds);
                return process.ExitCode == 0 && Task.WaitAll(new Task[] { output, error }, remaining) &&
                    output.Result != null && output.Result.Length < 4096
                    ? ParseNvidiaSmi(output.Result) : null;
            }
        }
        catch (Win32Exception) { return null; }
        catch (IOException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (AggregateException) { return null; }
    }

    internal static async Task<string> ReadProbeOutput(TextReader reader)
    {
        var buffer = new char[4096];
        int count = 0;
        try
        {
            while (count < buffer.Length)
            {
                int read = await reader.ReadAsync(buffer, count, buffer.Length - count).ConfigureAwait(false);
                if (read == 0) break;
                count += read;
            }
            return new string(buffer, 0, count);
        }
        catch (IOException) { return null; }
        catch (ObjectDisposedException) { return null; }
    }
}

internal sealed class ServerLogTail
{
    private readonly string path;
    private long offset;
    private readonly LogBuffer log;

    internal ServerLogTail(string path, LogBuffer log)
    {
        this.path = path;
        this.log = log;
    }

    internal void Reset() { offset = 0; }

    internal void Read()
    {
        const int maxRead = 32 * 1024;
        try
        {
            using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                long length = file.Length;
                if (length < offset) offset = 0;
                if (length == offset) return;
                long start = Math.Max(offset, length - maxRead);
                file.Position = start;
                byte[] buffer = new byte[(int)(length - start)];
                int count = 0, read;
                while (count < buffer.Length && (read = file.Read(buffer, count, buffer.Length - count)) > 0) count += read;
                int lineStart = 0;
                if (start != offset)
                {
                    int firstBreak = Array.IndexOf(buffer, (byte)'\n', 0, count);
                    lineStart = firstBreak < 0 ? count : firstBreak + 1;
                }
                for (int i = lineStart; i < count; i++)
                {
                    if (buffer[i] != '\n') continue;
                    log.Add(Encoding.UTF8.GetString(buffer, lineStart, i - lineStart));
                    lineStart = i + 1;
                }
                offset = start + lineStart;
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}

internal sealed class ServerReading
{
    internal readonly ServerMode Mode;
    internal readonly int UnexpectedStops;
    internal readonly string Notice;

    internal ServerReading(ServerMode mode, int unexpectedStops, string notice)
    {
        Mode = mode;
        UnexpectedStops = unexpectedStops;
        Notice = notice;
    }
}

internal sealed class ServerMonitor : IDisposable
{
    internal const string StartFailure = "Could not start the server. See desktop-control.err.log in the lab directory.";
    private readonly string repo, vite;
    private readonly Func<Listener> inspect;
    private readonly Telemetry telemetry;
    private readonly Thread thread;
    private readonly object sync = new object();
    private readonly AutoResetEvent wake = new AutoResetEvent(false);
    private readonly ServerLogTail stdout, stderr;
    private volatile bool closing;
    private int command;
    private Process launcher;
    private Stopwatch launching;
    private bool wasRunning;
    private int unexpectedStops;
    private string notice = "";
    internal volatile bool ExitRequested;
    internal volatile ServerReading Reading = new ServerReading(ServerMode.Unknown, 0, "");
    internal volatile bool LogsVisible;
    internal readonly LogBuffer Log = new LogBuffer();

    internal ServerMonitor(string repo, Telemetry telemetry, Func<Listener> inspect = null)
    {
        this.repo = repo;
        this.telemetry = telemetry;
        string lab = Path.Combine(repo, @"runs\phase3a-lab");
        stdout = new ServerLogTail(Path.Combine(lab, "desktop-control.out.log"), Log);
        stderr = new ServerLogTail(Path.Combine(lab, "desktop-control.err.log"), Log);
        vite = Path.Combine(repo, @"runs\phase3a-lab\app\node_modules\vite\bin\vite.js");
        this.inspect = inspect ?? delegate { return Listener.Inspect(vite); };
        thread = new Thread(Work) { IsBackground = true, Name = "RelayDock server control" };
        thread.Start();
    }

    internal bool Busy { get { return Volatile.Read(ref command) != 0; } }

    internal void Request(ServerAction action)
    {
        lock (sync)
            if (!closing && Interlocked.CompareExchange(ref command, (int)action, 0) == 0) wake.Set();
    }

    internal Listener Inspect()
    {
        try { return inspect(); }
        catch (Exception) { return new Listener(ServerMode.Unknown); }
    }

    private void Work()
    {
        try
        {
            while (!closing)
            {
                var action = (ServerAction)Volatile.Read(ref command);
                var mode = Observe(action);
                if (LogsVisible)
                {
                    stdout.Read();
                    stderr.Read();
                }
                if (action != ServerAction.None) Interlocked.Exchange(ref command, 0);
                wake.WaitOne(mode == ServerMode.Starting ? 750 : 3000);
            }
        }
        finally
        {
            if (launcher != null) launcher.Dispose();
            lock (sync) wake.Dispose();
        }
    }

    private ServerMode Observe(ServerAction action)
    {
        if (action != ServerAction.None)
        {
            notice = "";
            try { Act(action); }
            catch (Exception) { notice = "Could not control the server. Try again."; }
        }

        Listener bound = Inspect();

        ServerMode mode = bound.Mode;
        if (bound.Mode == ServerMode.Off && wasRunning)
        {
            unexpectedStops++;
            wasRunning = false;
        }
        else if (bound.Mode == ServerMode.Running) wasRunning = true;
        else if (bound.Mode == ServerMode.Occupied) wasRunning = false;

        if (launcher != null)
        {
            if (bound.Mode == ServerMode.Running || launcher.HasExited)
            {
                if (bound.Mode != ServerMode.Running)
                    notice = StartFailure;
                launcher.Dispose();
                launcher = null;
            }
            else if (bound.Mode == ServerMode.Off)
            {
                mode = ServerMode.Starting;
                if (launching.ElapsedMilliseconds >= 30000) notice = "The server is taking longer than expected to start.";
            }
        }
        telemetry.SetServer(bound.Pid);
        Reading = new ServerReading(mode, unexpectedStops, notice);
        return mode;
    }

    private void Act(ServerAction action)
    {
        if (launcher != null || closing) return;
        if (action == ServerAction.Start)
        {
            Start();
            return;
        }

        var current = Inspect();
        if (current.Mode == ServerMode.Off && action == ServerAction.Restart)
        {
            notice = "The server is off. Use Start server to turn it back on.";
            return;
        }
        if (current.Mode != ServerMode.Off &&
            (current.Mode != ServerMode.Running ||
            !Listener.Stop(current.Pid, vite, delegate { wasRunning = false; telemetry.SetServer(0); })))
        {
            notice = "Could not confirm that the RelayDock server stopped.";
            return;
        }
        wasRunning = false;
        if (action == ServerAction.Restart) Start();
        if (action == ServerAction.StopAndExit) ExitRequested = true;
    }

    private void Start()
    {
        if (closing) return;
        if (Inspect().Mode != ServerMode.Off)
        {
            notice = "Port 4173 must be free to start the server.";
            return;
        }
        try
        {
            launcher = StartLauncher(repo);
            stdout.Reset();
            stderr.Reset();
            launching = Stopwatch.StartNew();
        }
        catch (Exception) { notice = StartFailure; }
    }

    internal static Process StartLauncher(string repo)
    {
        string lab = Path.Combine(repo, @"runs\phase3a-lab");
        Directory.CreateDirectory(lab);
        // Redirect native handles so Windows PowerShell does not turn native stderr into terminating errors.
        // The shell and its descendants own the handles independently of the tray.
        const string script = "$ErrorActionPreference = 'Stop'; Set-Location -LiteralPath $env:RELAYDOCK_LAUNCH_REPO; " +
            "& $env:RELAYDOCK_LAUNCH_SCRIPT; exit $LASTEXITCODE";
        var start = new ProcessStartInfo
        {
            FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe"),
            Arguments = "/d /v:off /s /c \"\"%RELAYDOCK_LAUNCH_PS%\" -NoProfile -NonInteractive -Command \"" +
                script + "\" 1>\"%RELAYDOCK_LAUNCH_LOGS%\\desktop-control.out.log\" 2>\"%RELAYDOCK_LAUNCH_LOGS%\\desktop-control.err.log\"\"",
            WorkingDirectory = Environment.SystemDirectory,
            UseShellExecute = false,
            CreateNoWindow = true
        };
        start.EnvironmentVariables["RELAYDOCK_LAUNCH_PS"] =
            Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
        start.EnvironmentVariables["RELAYDOCK_LAUNCH_REPO"] = repo;
        start.EnvironmentVariables["RELAYDOCK_LAUNCH_SCRIPT"] = Path.Combine(repo, Program.LauncherPath);
        start.EnvironmentVariables["RELAYDOCK_LAUNCH_LOGS"] = lab;
        return Process.Start(start);
    }

    public void Dispose()
    {
        lock (sync)
        {
            if (closing) return;
            closing = true;
            wake.Set();
        }
        thread.Join(3500);
    }
}

internal struct TelemetryReading
{
    internal readonly Snapshot Snapshot;
    internal readonly bool IsStale;

    internal TelemetryReading(Snapshot snapshot, bool isStale)
    {
        Snapshot = snapshot;
        IsStale = isStale;
    }
}

internal sealed class Telemetry : IDisposable
{
    internal const string BaseUrl = "http://127.0.0.1:4173";
    private readonly object sync = new object();
    private readonly AutoResetEvent wake = new AutoResetEvent(false);
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private readonly string baseUrl;
    private readonly int sseStaleMilliseconds, staleAfterMilliseconds;
    private readonly Action updated;
    private readonly System.Threading.Timer staleDeadline;
    private readonly JavaScriptSerializer serializer = Json.Serializer();
    private readonly Thread thread;
    private HttpWebRequest request;
    private bool closing;
    private int serverPid, generation;
    private Snapshot snapshot;
    private long receivedAt;

    internal Telemetry(string baseUrl = BaseUrl, int sseStaleMilliseconds = 10000, int staleAfterMilliseconds = 20000,
        Action updated = null)
    {
        this.baseUrl = baseUrl;
        this.sseStaleMilliseconds = sseStaleMilliseconds;
        this.staleAfterMilliseconds = staleAfterMilliseconds;
        this.updated = updated;
        if (updated != null)
            staleDeadline = new System.Threading.Timer(OnStaleDeadline, null, Timeout.Infinite, Timeout.Infinite);
        thread = new Thread(Work) { IsBackground = true, Name = "RelayDock telemetry" };
        thread.Start();
    }

    internal TelemetryReading Reading
    {
        get
        {
            lock (sync)
                return new TelemetryReading(snapshot, snapshot != null && clock.ElapsedMilliseconds - receivedAt > staleAfterMilliseconds);
        }
    }

    internal void SetServer(int pid)
    {
        HttpWebRequest abort;
        bool hadSnapshot;
        lock (sync)
        {
            if (closing || serverPid == pid) return;
            serverPid = pid;
            generation++;
            hadSnapshot = snapshot != null;
            snapshot = null;
            receivedAt = 0;
            if (staleDeadline != null) staleDeadline.Change(Timeout.Infinite, Timeout.Infinite);
            abort = request;
            wake.Set();
        }
        if (abort != null) abort.Abort();
        if (hadSnapshot && updated != null) updated();
    }

    private void Work()
    {
        try { Watch(); }
        finally { lock (sync) wake.Dispose(); }
    }

    private void Watch()
    {
        var backoff = new[] { 3000, 5000, 10000 };
        while (true)
        {
            int epoch, pid;
            lock (sync)
            {
                if (closing) return;
                epoch = generation;
                pid = serverPid;
            }
            if (pid == 0)
            {
                wake.WaitOne();
                continue;
            }

            int attempt = 0;
            long retryAt = 0, pollAt = 0;
            while (IsCurrent(epoch))
            {
                long now = clock.ElapsedMilliseconds;
                if (now >= retryAt)
                {
                    bool sawSnapshot = false;
                    Fetch(epoch, true, ref sawSnapshot);
                    if (sawSnapshot) attempt = 0;
                    retryAt = clock.ElapsedMilliseconds + backoff[attempt];
                    attempt = Math.Min(attempt + 1, backoff.Length - 1);
                }
                else if (now >= pollAt)
                {
                    bool sawSnapshot = false;
                    pollAt = now + 3000;
                    Fetch(epoch, false, ref sawSnapshot);
                }
                else wake.WaitOne((int)(Math.Min(retryAt, pollAt) - now));
            }
        }
    }

    private bool IsCurrent(int epoch)
    {
        lock (sync) return !closing && generation == epoch;
    }

    private bool Publish(int epoch, string payload)
    {
        var parsed = Snapshot.Parse(payload, serializer);
        lock (sync)
        {
            if (closing || generation != epoch) return false;
            snapshot = parsed;
            receivedAt = clock.ElapsedMilliseconds;
            if (staleDeadline != null) staleDeadline.Change((long)staleAfterMilliseconds + 1, Timeout.Infinite);
        }
        if (updated != null) updated();
        return true;
    }

    private void OnStaleDeadline(object state)
    {
        lock (sync)
        {
            if (closing || snapshot == null) return;
            // A queued deadline can run after Publish has refreshed the reading.
            long remaining = staleAfterMilliseconds - (clock.ElapsedMilliseconds - receivedAt);
            if (remaining >= 0)
            {
                staleDeadline.Change(remaining + 1, Timeout.Infinite);
                return;
            }
        }
        updated();
    }

    private void Fetch(int epoch, bool stream, ref bool sawSnapshot)
    {
        var http = (HttpWebRequest)WebRequest.Create(baseUrl + (stream ? "/__izu/stream" : "/__izu/watch"));
        http.Proxy = null;
        http.KeepAlive = true;
        http.AllowAutoRedirect = false;
        http.Timeout = 3000;
        http.ReadWriteTimeout = stream ? Math.Max(1000, sseStaleMilliseconds) : 3000;
        http.Accept = stream ? "text/event-stream" : "application/json";
        lock (sync)
        {
            if (closing || generation != epoch) return;
            request = http;
        }

        try
        {
            using (var response = (HttpWebResponse)http.GetResponse())
            {
                if (response.StatusCode != HttpStatusCode.OK ||
                    !response.ContentType.StartsWith(http.Accept, StringComparison.OrdinalIgnoreCase)) return;
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    if (stream) ReadStreamWithDeadline(http, reader, epoch, ref sawSnapshot);
                    else sawSnapshot = Publish(epoch, ReadPayload(reader));
                }
            }
        }
        catch (WebException ex) { if (ex.Response != null) ex.Response.Dispose(); }
        catch (IOException) { }
        catch (FormatException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        finally
        {
            lock (sync) request = null;
        }
    }

    private void ReadStreamWithDeadline(HttpWebRequest http, StreamReader reader, int epoch, ref bool sawSnapshot)
    {
        long startedAt = clock.ElapsedMilliseconds;
        System.Threading.Timer deadline = null;
        deadline = new System.Threading.Timer(delegate
        {
            lock (sync)
            {
                if (deadline == null || closing || generation != epoch) return;
                long remaining = sseStaleMilliseconds - (clock.ElapsedMilliseconds - Math.Max(startedAt, receivedAt));
                if (remaining > 0)
                {
                    deadline.Change((int)remaining, Timeout.Infinite);
                    return;
                }
            }
            http.Abort();
        }, null, Timeout.Infinite, Timeout.Infinite);
        try
        {
            deadline.Change(sseStaleMilliseconds, Timeout.Infinite);
            ReadStream(reader, epoch, ref sawSnapshot);
        }
        finally
        {
            lock (sync)
            {
                deadline.Dispose();
                deadline = null;
            }
            http.Abort();
        }
    }

    private static string ReadPayload(StreamReader reader)
    {
        var text = new StringBuilder();
        var chunk = new char[4096];
        int count;
        while ((count = reader.Read(chunk, 0, chunk.Length)) > 0)
        {
            if (text.Length + count > Json.Limit) throw new FormatException("Telemetry is too large.");
            text.Append(chunk, 0, count);
        }
        return text.ToString();
    }

    private void ReadStream(StreamReader reader, int epoch, ref bool sawSnapshot)
    {
        var chunk = new char[4096];
        var line = new StringBuilder();
        var data = new StringBuilder();
        string eventName = "";
        bool skipLf = false;
        int count;
        while (IsCurrent(epoch) && (count = reader.Read(chunk, 0, chunk.Length)) > 0)
        {
            int offset = 0;
            while (offset < count)
            {
                if (skipLf)
                {
                    skipLf = false;
                    if (chunk[offset] == '\n') { offset++; continue; }
                }

                int start = offset;
                while (offset < count && chunk[offset] != '\r' && chunk[offset] != '\n') offset++;
                int length = offset - start;
                if (line.Length + length > Json.Limit) throw new FormatException("SSE line is too large.");
                line.Append(chunk, start, length);
                if (offset == count) break;
                skipLf = chunk[offset++] == '\r';

                if (line.Length == 0)
                {
                    if (data.Length > 0 && (eventName == "snapshot" || eventName.Length == 0))
                        sawSnapshot |= Publish(epoch, data.ToString());
                    data.Clear();
                    eventName = "";
                    continue;
                }

                string field = line.ToString(0, Math.Min(6, line.Length));
                if (field == "event:") eventName = line.ToString(6, line.Length - 6).Trim();
                else if (field.StartsWith("data:", StringComparison.Ordinal))
                {
                    int valueStart = field == "data: " ? 6 : 5;
                    int valueLength = line.Length - valueStart;
                    int separator = data.Length == 0 ? 0 : 1;
                    if (data.Length + separator + valueLength > Json.Limit) throw new FormatException("SSE event is too large.");
                    if (separator != 0) data.Append('\n');
                    data.Append(line.ToString(valueStart, valueLength));
                }
                line.Clear();
            }
        }
    }

    public void Dispose()
    {
        HttpWebRequest abort;
        lock (sync)
        {
            if (closing) return;
            closing = true;
            if (staleDeadline != null) staleDeadline.Dispose();
            abort = request;
            wake.Set();
        }
        if (abort != null) abort.Abort();
        thread.Join(3500);
    }
}

internal static class Theme
{
    internal static readonly Color Background = Color.FromArgb(0x0F, 0x16, 0x14);
    internal static readonly Color Card = Color.FromArgb(0x15, 0x1F, 0x1C);
    internal static readonly Color Border = Color.FromArgb(0x26, 0x37, 0x32);
    internal static readonly Color Primary = Color.FromArgb(0xE7, 0xF0, 0xEB);
    internal static readonly Color Muted = Color.FromArgb(0x8D, 0xA0, 0x97);
    internal static readonly Color Slate = Color.FromArgb(0x7F, 0x93, 0x8A);
    internal static readonly Color Brass = Color.FromArgb(0xD4, 0x9A, 0x2A);
    internal static readonly Color Green = Color.FromArgb(0x34, 0xD3, 0x99);
    internal static readonly Color Blue = Color.FromArgb(0x60, 0xA5, 0xFA);
    internal static readonly Color Cyan = Color.FromArgb(0x22, 0xD3, 0xEE);
    internal static readonly Color Amber = Color.FromArgb(0xF5, 0x9E, 0x0B);
    internal static readonly Color Red = Color.FromArgb(0xF8, 0x51, 0x49);

    internal static Color AgentAccent(string role)
    {
        switch (role)
        {
            case "neon": return Brass;
            case "claude": return Green;
            case "codex": return Blue;
            default: return Cyan;
        }
    }

    internal static string Status(ServerMode mode)
    {
        switch (mode)
        {
            case ServerMode.Running: return "Running · :4173";
            case ServerMode.Off: return "Off";
            case ServerMode.Occupied: return "Port 4173 busy";
            case ServerMode.Starting: return "Starting…";
            default: return "Unknown status";
        }
    }

    internal static string Tooltip(ServerMode mode, int active, bool overdue)
    {
        string title = AppBrand.OfficeName + " — " + Status(mode);
        if (active > 0) title += " · " + active + " active";
        if (overdue) title += " · 5m+";
        return title.Length <= 63 ? title : title.Substring(0, 63);
    }

    internal static Color Tone(ServerMode mode, bool active, bool overdue)
    {
        if (mode == ServerMode.Occupied) return Red;
        if (overdue || mode == ServerMode.Starting) return Amber;
        if (mode == ServerMode.Running) return active ? Blue : Green;
        return Slate;
    }
}

internal static class Glass
{
    internal static readonly Color Recessed = Color.FromArgb(0x09, 0x10, 0x0e);
    internal static readonly Color Card = Color.FromArgb(0x14, 0x21, 0x1d);
    internal static readonly Color Hover = Color.FromArgb(0x1a, 0x2b, 0x26);
    internal static readonly Color Active = Color.FromArgb(0x1c, 0x2f, 0x29);
    internal static readonly Color Edge = Color.FromArgb(0x26, 0x3b, 0x34);
    internal static readonly Color Console = Color.FromArgb(0x0a, 0x11, 0x0f);
    internal static readonly Color ConsoleText = Color.FromArgb(0xc9, 0xdb, 0xd4);
    internal static readonly Color Rose = Color.FromArgb(0xfb, 0x83, 0x91);
    internal static readonly TextFormatFlags TextFlags = TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine |
        TextFormatFlags.EndEllipsis | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding;

    internal static GraphicsPath Rounded(RectangleF box, float radius)
    {
        var path = new GraphicsPath();
        float diameter = Math.Min(radius * 2f, Math.Min(box.Width, box.Height));
        if (diameter <= 1)
        {
            path.AddRectangle(box);
            return path;
        }
        path.AddArc(box.X, box.Y, diameter, diameter, 180, 90);
        path.AddArc(box.Right - diameter, box.Y, diameter, diameter, 270, 90);
        path.AddArc(box.Right - diameter, box.Bottom - diameter, diameter, diameter, 0, 90);
        path.AddArc(box.X, box.Bottom - diameter, diameter, diameter, 90, 90);
        path.CloseFigure();
        return path;
    }

    internal static void Fill(Graphics g, RectangleF area, float radius, Color color)
    {
        if (area.Width <= 0 || area.Height <= 0) return;
        using (var path = Rounded(area, radius))
        using (var brush = new SolidBrush(color))
            g.FillPath(brush, path);
    }

    internal static void Stroke(Graphics g, RectangleF area, float radius, Color color)
    {
        if (area.Width <= 0 || area.Height <= 0) return;
        using (var path = Rounded(area, radius))
        using (var pen = new Pen(color))
            g.DrawPath(pen, path);
    }

    internal static void Emblem(Graphics g, Rectangle bounds, Color dot)
    {
        var state = g.Save();
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TranslateTransform(bounds.Left, bounds.Top);
        g.ScaleTransform(bounds.Width / 256f, bounds.Height / 256f);
        Fill(g, new RectangleF(8, 8, 240, 240), 56, Color.FromArgb(0x0f, 0x1b, 0x18));
        using (var outline = new GraphicsPath())
        using (var emerald = new SolidBrush(Theme.Green))
        using (var pulse = new SolidBrush(Color.FromArgb(0xec, 0xf7, 0xf2)))
        using (var beacon = new SolidBrush(dot))
        {
            outline.AddLine(140, 52, 84, 52);
            outline.AddBezier(84, 52, 66.327f, 52, 52, 66.327f, 52, 84);
            outline.AddLine(52, 84, 52, 172);
            outline.AddBezier(52, 172, 52, 189.673f, 66.327f, 204, 84, 204);
            outline.AddLine(84, 204, 172, 204);
            outline.AddBezier(172, 204, 189.673f, 204, 204, 189.673f, 204, 172);
            outline.AddLines(new[] { new Point(204, 172), new Point(204, 116), new Point(176, 116), new Point(176, 172) });
            outline.AddBezier(176, 172, 176, 174.209f, 174.209f, 176, 172, 176);
            outline.AddLine(172, 176, 84, 176);
            outline.AddBezier(84, 176, 81.791f, 176, 80, 174.209f, 80, 172);
            outline.AddLine(80, 172, 80, 84);
            outline.AddBezier(80, 84, 80, 81.791f, 81.791f, 80, 84, 80);
            outline.AddLine(84, 80, 140, 80);
            outline.CloseFigure();
            g.FillPath(emerald, outline);
            g.FillEllipse(pulse, 104, 104, 48, 48);
            g.FillEllipse(beacon, 164, 48, 44, 44);
        }
        g.Restore(state);
    }
}

internal sealed class TrayIconImage : IDisposable
{
    private readonly IntPtr handle;
    internal readonly Icon Icon;
    private int disposed;

    internal TrayIconImage(Color tone, int size)
    {
        using (var bitmap = new Bitmap(size, size))
        using (var graphics = Graphics.FromImage(bitmap))
        {
            Glass.Emblem(graphics, new Rectangle(0, 0, size, size), tone);
            handle = bitmap.GetHicon();
        }

        try { Icon = Icon.FromHandle(handle); }
        catch
        {
            Native.DestroyIcon(handle);
            throw;
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        try { Icon.Dispose(); }
        finally { Native.DestroyIcon(handle); }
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

internal enum PopupTab { Apps, Logs, Agents }

internal sealed class Popup : Form
{
    private const string StaleNotice = "Telemetry stale (>20s) — reconnecting…";
    private const double SettledOpacity = .94, AnimationMs = 180;
    private const int Columns = 4, StreamsPerPage = 4;
    private static readonly Color SurfaceTop = Color.FromArgb(0x0d, 0x16, 0x14);
    private static readonly Color SurfaceBottom = Color.FromArgb(0x0a, 0x11, 0x10);
    private static readonly Color DockSurface = Color.FromArgb(0x10, 0x1a, 0x17);
    private static readonly Color DockEdge = Color.FromArgb(0x20, 0x33, 0x2d);
    private static readonly Color TileHover = Color.FromArgb(0x18, 0x28, 0x23);
    private static readonly Color Highlight = Color.FromArgb(22, 255, 255, 255);
    private static readonly Color[] IconAccents = {
        Color.FromArgb(0x73, 0xcf, 0xba), Color.FromArgb(0x97, 0xa8, 0xf7),
        Color.FromArgb(0xe6, 0xb7, 0x7f), Color.FromArgb(0xe4, 0x9e, 0xb9)
    };
    private static readonly string[] TabLabels = { "Apps", "Logs", "Agents" };
    private readonly Font bodyFont = new Font("Segoe UI", 9f);
    private readonly Font boldFont = new Font("Segoe UI", 9f, FontStyle.Bold);
    private readonly Font smallFont = new Font("Segoe UI", 8f);
    private readonly Font chipFont = new Font("Segoe UI", 7f, FontStyle.Bold);
    private readonly Font titleFont = new Font("Segoe UI", 13f, FontStyle.Bold);
    private readonly Font monogramFont = new Font("Segoe UI", 17f, FontStyle.Bold);
    private readonly Font consoleFont = new Font("Consolas", 8.5f);
    private readonly Icon windowIcon;
    private readonly TextBox console;
    private readonly AppSupervisor supervisor;
    private readonly Action toggleMute, openMap, togglePower, restartServer, quitTray;
    private readonly float zoom;
    private readonly System.Windows.Forms.Timer animation, pulse;
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private readonly Func<long> trayClickClock;
    private readonly List<HitTarget> targets = new List<HitTarget>();
    private readonly Dictionary<string, Bitmap> icons = new Dictionary<string, Bitmap>(StringComparer.OrdinalIgnoreCase);
    private long deactivatedAt = -1000, animatedAt, lastProbe = -2500, lastSample = -1000, iconGeneration = -1;
    private Point anchor;
    private double progress, animationFrom;
    private bool closing, muted, busy, stale, keyboardFocus;
    private Rectangle work;
    private Point pointer = new Point(-1, -1);
    private HitTarget pressed;
    private string focused, streamId = AppConfig.OfficeId, copyLabel = "Copy", logNotice = "No output yet.";
    private int logVersion = -1, gpuBusy, disposed, appScroll, agentScroll, streamPage, cpu = -1;
    private LogBuffer shownLog, officeLog;
    private volatile GpuMetrics gpu;
    private volatile bool gpuProbed;
    private Native.MemoryStatus ram;
    private Snapshot displayed;
    private ServerReading server = new ServerReading(ServerMode.Off, 0, "");
    private DateTimeOffset now;
    private AppReading[] appReadings = new AppReading[0];
    private AppDockSnapshot dockSnapshot;
    private DiscoveredApp[] discoveredApps = new DiscoveredApp[0];
    private int[] livePresetPorts = new int[0];
    private string supervisorNotice = "";
    private bool addingApp;
    private int presetScroll;

    private sealed class HitTarget
    {
        internal readonly string Key;
        internal readonly Rectangle Bounds;
        internal readonly Action Invoke;

        internal HitTarget(string key, Rectangle bounds, Action invoke)
        {
            Key = key;
            Bounds = bounds;
            Invoke = invoke;
        }
    }

    internal struct CanvasLayout
    {
        internal Rectangle Header, Metrics, Tabs, Body, Footer;
    }

    internal Popup(Action toggleMute, Action openMap, Action togglePower, Action restartServer,
        AppSupervisor supervisor = null, Action quitTray = null, Func<long> trayClickClock = null)
    {
        this.toggleMute = toggleMute;
        this.openMap = openMap;
        this.togglePower = togglePower;
        this.restartServer = restartServer;
        this.supervisor = supervisor;
        this.quitTray = quitTray ?? Dismiss;
        this.trayClickClock = trayClickClock ?? (() => clock.ElapsedMilliseconds);
        using (var graphics = Graphics.FromHwnd(IntPtr.Zero)) zoom = graphics.DpiX / 96f;
        AutoScaleMode = AutoScaleMode.None;
        Text = AppBrand.OfficeName;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        BackColor = SurfaceBottom;
        Font = bodyFont;
        DoubleBuffered = true;
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint |
            ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);

        console = new TextBox
        {
            ReadOnly = true, Multiline = true, WordWrap = true, ScrollBars = ScrollBars.Vertical,
            BackColor = Glass.Console, ForeColor = Glass.ConsoleText, Font = consoleFont,
            BorderStyle = BorderStyle.None, ShortcutsEnabled = true, AccessibleName = "Console output", Visible = false
        };
        console.HandleCreated += delegate
        {
            try { Native.SetWindowTheme(console.Handle, "DarkMode_Explorer", null); }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
        };
        Controls.Add(console);
        animation = new System.Windows.Forms.Timer { Interval = 16 };
        animation.Tick += delegate { Animate(); };
        pulse = new System.Windows.Forms.Timer { Interval = 200 };
        pulse.Tick += delegate { RefreshVisible(); };
        Size = new Size(Scale(520), Scale(468));
        Icon = windowIcon = AppBrand.LoadWindowIcon();
    }

    internal PopupTab ActiveTab { get; private set; }
    internal bool Pinned { get; set; }
    internal bool WasVisibleOnTrayClick { get { return (Visible && !closing) || trayClickClock() - deactivatedAt < 180; } }
    internal bool IsClosing { get { return closing; } }

    private int Scale(int px) { return (int)Math.Round(px * zoom); }

    private static Rectangle Inset(Rectangle area, int x, int y)
    {
        x = Math.Min(x, area.Width / 2);
        y = Math.Min(y, area.Height / 2);
        return Rectangle.Inflate(area, -x, -y);
    }

    private static Rectangle Segment(Rectangle area, int index, int count)
    {
        int left = area.Width * index / count;
        int right = area.Width * (index + 1) / count;
        return new Rectangle(area.X + left, area.Y, right - left, area.Height);
    }

    internal CanvasLayout LayoutCanvas()
    {
        int width = ClientSize.Width, height = ClientSize.Height;
        int x = Math.Min(Scale(16), width / 12);
        bool compact = height < Scale(300);
        int pad = Math.Min(Scale(compact ? 3 : 14), height / 18);
        int gap = Math.Min(Scale(compact ? 2 : 9), height / 30);
        int w = width - 2 * x;
        int footer = Math.Min(Scale(compact ? 19 : 30), height / 8);
        int header = Math.Min(Scale(compact ? 25 : 36), height / 6);
        int metrics = Math.Min(Scale(compact ? 38 : 92), height / 4);
        int tabs = Math.Min(Scale(compact ? 19 : 34), height / 8);
        int bodyY = pad + header + metrics + tabs + gap * 3;
        int footerY = height - pad - footer;
        return new CanvasLayout
        {
            Header = new Rectangle(x, pad, w, header),
            Metrics = new Rectangle(x, pad + header + gap, w, metrics),
            Tabs = new Rectangle(x, pad + header + metrics + 2 * gap, w, tabs),
            Body = new Rectangle(x, bodyY, w, Math.Max(0, footerY - gap - bodyY)),
            Footer = new Rectangle(x, footerY, w, footer)
        };
    }

    private int LogsSelectorHeight(Rectangle body) { return Math.Min(Scale(28), body.Height / 3); }

    private Rectangle LogFrame(Rectangle body)
    {
        int top = LogsSelectorHeight(body) + Math.Min(Scale(8), body.Height / 10);
        return new Rectangle(body.X, body.Y + top, body.Width, body.Height - top);
    }

    private void LayoutConsole()
    {
        if (console == null) return;
        var frame = Inset(LogFrame(LayoutCanvas().Body), Scale(10), Scale(7));
        int notice = console.TextLength == 0 ? Math.Min(Scale(20), frame.Height / 2) : 0;
        console.Bounds = new Rectangle(frame.X, frame.Y + notice, frame.Width, frame.Height - notice);
        console.Visible = ActiveTab == PopupTab.Logs && frame.Width > 0 && frame.Height > 0;
    }

    protected override void OnSizeChanged(EventArgs e)
    {
        base.OnSizeChanged(e);
        LayoutConsole();
    }

    internal void SelectTab(PopupTab tab)
    {
        ActiveTab = tab;
        if (tab != PopupTab.Apps) addingApp = false;
        focused = "tab:" + (int)tab;
        if (tab == PopupTab.Logs) RenderLogs();
        LayoutConsole();
        Invalidate();
    }

    private void SelectStream(string id)
    {
        streamId = id;
        streamPage = (Array.FindIndex(appReadings, app => app.Config.Id == id) + 1) / StreamsPerPage;
        SelectTab(PopupTab.Logs);
        focused = "stream:" + id;
    }

    private void RenderApps()
    {
        if (supervisor == null) return;
        var current = supervisor.DockSnapshot;
        if (ReferenceEquals(dockSnapshot, current)) return;
        dockSnapshot = current;
        appReadings = current.Readings;
        discoveredApps = current.Discovered;
        livePresetPorts = current.LivePresetPorts;
        supervisorNotice = current.Notice;
        long generation = appReadings.Length == 0 ? -1 : appReadings[0].Generation;
        if (generation != iconGeneration)
        {
            DisposeIcons();
            iconGeneration = generation;
        }
        foreach (var app in appReadings)
        {
            string path = app.Config.IconPath;
            if (path != null && !icons.ContainsKey(path)) icons.Add(path, AppIcons.Load(path));
        }
        foreach (string path in icons.Keys.Where(path => !appReadings.Any(app =>
            string.Equals(path, app.Config.IconPath, StringComparison.OrdinalIgnoreCase))).ToArray())
        {
            if (icons[path] != null) icons[path].Dispose();
            icons.Remove(path);
        }
        if (streamId != AppConfig.OfficeId && !appReadings.Any(app => app.Config.Id == streamId))
        {
            streamId = AppConfig.OfficeId;
            streamPage = 0;
        }
    }

    private void DisposeIcons()
    {
        foreach (Bitmap icon in icons.Values)
            if (icon != null) icon.Dispose();
        icons.Clear();
    }

    private bool AppStillCurrent(AppReading expected)
    {
        var reading = supervisor.Readings.FirstOrDefault(app => app.Config.Id == expected.Config.Id);
        return reading != null && reading.Config == expected.Config && reading.Generation == expected.Generation &&
            reading.State == expected.State && reading.Pid == expected.Pid && reading.StartedAt == expected.StartedAt;
    }

    private void ToggleApp(AppReading expected)
    {
        if (!expected.CanToggle || !AppStillCurrent(expected)) return;
        if (expected.IsOn) supervisor.Stop(expected);
        else supervisor.Start(expected.Config.Id, expected.Generation);
    }

    private void OpenApp(AppReading expected)
    {
        if (!AppStillCurrent(expected)) return;
        Dismiss();
        supervisor.OpenUrl(expected);
    }

    private bool Running { get { return server.Mode == ServerMode.Running; } }
    private bool CanToggleOffice { get { return !busy && (Running || server.Mode == ServerMode.Off); } }

    private static AppState OfficeState(ServerMode mode, bool busy)
    {
        if (mode == ServerMode.Occupied) return AppState.Occupied;
        if (mode == ServerMode.Running) return AppState.Running;
        return mode == ServerMode.Starting || busy ? AppState.Starting : AppState.Stopped;
    }

    internal static string ActiveAppsSummary(bool officeRunning, IEnumerable<AppReading> readings, out bool active)
    {
        var names = new List<string>();
        if (officeRunning) names.Add(AppBrand.OfficeName);
        names.AddRange(readings.Where(app => app.IsOn).Select(app => app.Config.Name));
        active = names.Count > 0;
        return active ? names.Count + " open · " + string.Join(", ", names) : "All quiet";
    }

    private static Color AppTone(AppState state)
    {
        switch (state)
        {
            case AppState.Running:
            case AppState.External: return Theme.Green;
            case AppState.Starting:
            case AppState.Occupied: return Theme.Amber;
            case AppState.Error: return Glass.Rose;
            default: return Theme.Slate;
        }
    }

    private static string AppStatus(AppState state, int port)
    {
        string endpoint = port > 0 ? ":" + port + " · " : "";
        switch (state)
        {
            case AppState.Running: return endpoint + "On";
            case AppState.External: return endpoint + "Ext";
            case AppState.Starting: return "Starting…";
            case AppState.Occupied: return "Port busy";
            case AppState.Error: return "Error";
            default: return "Stopped";
        }
    }

    internal void Render(ServerReading state, TelemetryReading telemetry, DateTimeOffset clock, bool muted, bool busy, LogBuffer log)
    {
        server = state;
        displayed = telemetry.Snapshot;
        stale = telemetry.IsStale;
        now = clock;
        officeLog = log;
        this.muted = muted;
        this.busy = busy;
        RenderApps();
        RenderLogs();
        Invalidate();
    }

    private void CopyLogs()
    {
        if (shownLog == null) return;
        string text = shownLog.SnapshotText();
        if (text.Length == 0) return;
        try
        {
            Clipboard.SetText(text);
            copyLabel = "Copied";
        }
        catch (ExternalException) { copyLabel = "Retry"; }
        Invalidate();
    }

    private void ClearLogs()
    {
        if (shownLog != null) shownLog.Clear();
        RenderLogs();
        Invalidate();
    }

    private void RenderLogs()
    {
        if (ActiveTab != PopupTab.Logs) return;
        var selected = appReadings.FirstOrDefault(app => app.Config.Id == streamId);
        logNotice = selected != null && selected.State == AppState.External
            ? "This listener was started outside RelayDock." : "No output yet.";
        var buffer = selected == null ? officeLog : selected.Log;
        int version = buffer == null ? 0 : buffer.Version;
        bool switched = shownLog != buffer;
        if (!switched && logVersion == version) return;
        shownLog = buffer;
        logVersion = version;
        string text = buffer == null ? "" : buffer.SnapshotText();
        int caret = console.SelectionStart, length = console.SelectionLength;
        bool follow = switched || (length == 0 && caret == console.TextLength && ConsoleAtBottom());
        const int firstVisibleLine = 0xce, lineScroll = 0xb6;
        int top = !console.IsHandleCreated ? 0 : (int)Native.SendMessage(console.Handle, firstVisibleLine, IntPtr.Zero, IntPtr.Zero);
        console.Text = text;
        if (follow)
        {
            console.Select(text.Length, 0);
            console.ScrollToCaret();
        }
        else
        {
            console.Select(Math.Min(caret, text.Length), Math.Min(length, Math.Max(0, text.Length - caret)));
            int current = (int)Native.SendMessage(console.Handle, firstVisibleLine, IntPtr.Zero, IntPtr.Zero);
            Native.SendMessage(console.Handle, lineScroll, IntPtr.Zero, new IntPtr(top - current));
        }
        copyLabel = "Copy";
        LayoutConsole();
    }

    private bool ConsoleAtBottom()
    {
        if (!console.IsHandleCreated) return true;
        var scroll = new Native.ScrollInfo
        {
            Size = (uint)Marshal.SizeOf(typeof(Native.ScrollInfo)),
            Mask = 7 // SIF_RANGE | SIF_PAGE | SIF_POS
        };
        return !Native.GetScrollInfo(console.Handle, 1, ref scroll) ||
            scroll.Position >= scroll.Max - Math.Max(0, (int)scroll.Page - 1);
    }

    internal static Rectangle AnchorAboveTaskbar(Rectangle work, Size size, int margin)
    {
        int padX = Math.Min(Math.Max(0, margin), Math.Max(0, (work.Width - 1) / 2));
        int padY = Math.Min(Math.Max(0, margin), Math.Max(0, (work.Height - 1) / 2));
        int width = Math.Max(1, Math.Min(size.Width, work.Width - padX * 2));
        int height = Math.Max(1, Math.Min(size.Height, work.Height - padY * 2));
        return new Rectangle(work.Right - width - padX, work.Bottom - height - padY, width, height);
    }

    internal void ShowPopover(Rectangle area)
    {
        addingApp = false;
        presetScroll = 0;
        if (!Visible || closing)
        {
            appScroll = 0;
            pointer = new Point(-1, -1);
            keyboardFocus = false;
            SelectTab(PopupTab.Apps);
        }
        bool animates = SystemInformation.UIEffectsEnabled;
        closing = false;
        if (!Visible) progress = animates ? 0 : 1;
        work = area;
        var bounds = AnchorAboveTaskbar(work, new Size(Scale(520), Scale(468)), Scale(area.Height < Scale(300) ? 5 : 17));
        anchor = bounds.Location;
        Size = bounds.Size;
        PaintFrame(progress);
        Show();
        Activate();
        if (animates && progress < 1) BeginAnimation();
        else PaintFrame(1);
        lastProbe = -2500;
        RefreshVisible();
        pulse.Start();
    }

    internal void Dismiss()
    {
        Pinned = false;
        if (!Visible || closing) return;
        closing = true;
        pressed = null;
        Capture = false;
        pulse.Stop();
        if (SystemInformation.UIEffectsEnabled && progress > 0) BeginAnimation();
        else FinishDismiss();
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        if (!Visible) return;
        deactivatedAt = trayClickClock();
        if (!Pinned) Dismiss();
    }

    private void BeginAnimation()
    {
        animatedAt = clock.ElapsedMilliseconds;
        animationFrom = progress;
        animation.Start();
    }

    private void Animate()
    {
        double step = Math.Min(1, (clock.ElapsedMilliseconds - animatedAt) / AnimationMs);
        double target = closing ? 0 : 1;
        PaintFrame(animationFrom + (target - animationFrom) * EaseOutCubic(step));
        if (step < 1) return;
        animation.Stop();
        if (closing) FinishDismiss();
    }

    private void PaintFrame(double amount)
    {
        progress = amount;
        int offset = (int)Math.Round((1 - amount) * Scale(14));
        var point = new Point(anchor.X, Math.Min(anchor.Y + offset, work.Bottom - Height));
        if (Location != point) Location = point;
        double alpha = amount * SettledOpacity;
        if (Opacity != alpha) Opacity = alpha;
    }

    private void FinishDismiss()
    {
        animation.Stop();
        Hide();
        progress = 0;
    }

    internal static double EaseOutCubic(double t)
    {
        double remaining = 1 - Math.Max(0, Math.Min(1, t));
        return 1 - remaining * remaining * remaining;
    }

    private void RefreshVisible()
    {
        RenderApps();
        RenderLogs();
        long elapsed = clock.ElapsedMilliseconds;
        if (elapsed - lastSample >= 1000)
        {
            lastSample = elapsed;
            ram = SystemMetrics.ReadRam();
            cpu = SystemMetrics.ReadCpuPercent();
        }
        Invalidate();
        if (elapsed - lastProbe < 2500 || Interlocked.CompareExchange(ref gpuBusy, 1, 0) != 0) return;
        lastProbe = elapsed;
        ThreadPool.QueueUserWorkItem(delegate
        {
            try
            {
                if (Volatile.Read(ref disposed) == 0)
                {
                    gpu = SystemMetrics.ProbeGpu();
                    gpuProbed = true;
                }
            }
            finally { Interlocked.Exchange(ref gpuBusy, 0); }
        });
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            // Keep a standard shadow-capable frame while handing its client layout to WinForms.
            parameters.Style |= 0x00040000; // WS_THICKFRAME
            return parameters;
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == 0x0083) // WM_NCCALCSIZE: extend the painted client to the window bounds.
        {
            m.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
        if (m.Msg == 0x0084 && m.Result.ToInt64() >= 10 && m.Result.ToInt64() <= 17)
            m.Result = new IntPtr(1); // WM_NCHITTEST: treat resize edges as HTCLIENT.
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            int dark = 1, round = 2, border = ColorTranslator.ToWin32(Glass.Edge);
            Native.DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
            Native.DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));
            Native.DwmSetWindowAttribute(Handle, 34, ref border, sizeof(int));
        }
        catch (DllNotFoundException) { }
        catch (EntryPointNotFoundException) { }
    }

    protected override void OnPaintBackground(PaintEventArgs e) { }

    protected override void OnPaint(PaintEventArgs e)
    {
        if (ClientSize.Width <= 0 || ClientSize.Height <= 0) return;
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.HighQuality;
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        using (var background = new LinearGradientBrush(ClientRectangle, SurfaceTop, SurfaceBottom, LinearGradientMode.Vertical))
            g.FillRectangle(background, ClientRectangle);
        Glass.Stroke(g, new RectangleF(.5f, .5f, ClientSize.Width - 1, ClientSize.Height - 1), Scale(8), Glass.Edge);
        Specular(g, ClientRectangle, Scale(11));
        targets.Clear();
        var layout = LayoutCanvas();
        DrawHeader(g, layout.Header);
        DrawMetrics(g, layout.Metrics);
        Glass.Fill(g, layout.Tabs, Scale(16), Glass.Recessed);
        var segments = Inset(layout.Tabs, Scale(4), Math.Min(Scale(4), layout.Tabs.Height / 10));
        for (int i = 0; i < TabLabels.Length; i++)
        {
            var tab = (PopupTab)i;
            Pill(g, "tab:" + i, TabLabels[i], Inset(Segment(segments, i, 3), Scale(2), 0),
                () => SelectTab(tab), ActiveTab == tab, false);
        }
        switch (ActiveTab)
        {
            case PopupTab.Apps: DrawApps(g, layout.Body, layout.Footer); break;
            case PopupTab.Logs: DrawLogs(g, layout.Body, layout.Footer); break;
            case PopupTab.Agents: DrawAgents(g, layout.Body, layout.Footer); break;
        }
        UpdateCursor();
        base.OnPaint(e);
    }

    private static void DrawText(Graphics g, string text, Font font, Rectangle area, Color color,
        TextFormatFlags alignment = TextFormatFlags.Left)
    {
        if (area.Width <= 0 || area.Height <= 0 || string.IsNullOrEmpty(text)) return;
        TextRenderer.DrawText(g, text, font, area, color, Glass.TextFlags |
            TextFormatFlags.PreserveGraphicsClipping | alignment);
    }

    private static void Specular(Graphics g, Rectangle area, int inset)
    {
        if (area.Width <= inset * 2 || area.Height <= 2) return;
        using (var pen = new Pen(Highlight))
            g.DrawLine(pen, area.Left + inset, area.Top + 1.5f, area.Right - inset, area.Top + 1.5f);
    }

    private void AddHit(string key, Rectangle bounds, Action action)
    {
        if (action != null && bounds.Width > 0 && bounds.Height > 0) targets.Add(new HitTarget(key, bounds, action));
    }

    private void Pill(Graphics g, string key, string label, Rectangle bounds, Action action,
        bool selected = false, bool fill = true, Font font = null, Rectangle? clip = null)
    {
        if (bounds.Width <= 0 || bounds.Height <= 0) return;
        var hitBounds = clip.HasValue ? Rectangle.Intersect(bounds, clip.Value) : bounds;
        AddHit(key, hitBounds, action);
        bool hover = action != null && hitBounds.Contains(pointer);
        float radius = bounds.Height / 2f;
        if (hover && pressed != null && pressed.Key == key) Glass.Fill(g, bounds, radius, Glass.Edge);
        else if (selected) Glass.Fill(g, bounds, radius, hover ? Glass.Hover : Glass.Active);
        else if (hover || fill) Glass.Fill(g, bounds, radius, hover ? Glass.Hover : Glass.Card);
        if (action != null && keyboardFocus && focused == key)
            Glass.Stroke(g, Inset(bounds, 1, 1), radius, Theme.Green);
        int textInset = bounds.Width < Scale(30) ? 0 : Math.Min(Scale(6), bounds.Width / 5);
        DrawText(g, label, font ?? (selected ? boldFont : bodyFont), Inset(bounds, textInset, 0),
            action == null ? Theme.Slate : Theme.Primary, TextFormatFlags.HorizontalCenter);
    }

    private void DrawHeader(Graphics g, Rectangle area)
    {
        int gap = Math.Min(Scale(6), area.Width / 20);
        int muteW = Math.Min(Scale(64), area.Width / 5), mapW = Math.Min(Scale(46), area.Width / 6);
        int pinW = Math.Min(Scale(58), area.Width / 5);
        int buttonH = Math.Min(Scale(28), area.Height);
        int buttonY = area.Y + (area.Height - buttonH) / 2;
        var muteBounds = new Rectangle(area.Right - muteW, buttonY, muteW, buttonH);
        var pinBounds = new Rectangle(muteBounds.Left - gap - pinW, buttonY, pinW, buttonH);
        var mapBounds = new Rectangle(pinBounds.Left - gap - mapW, buttonY, mapW, buttonH);
        Pill(g, "map", "Map", mapBounds, Running ? openMap : null);
        Pill(g, "pin", Pinned ? "Pinned" : "Pin", pinBounds, TogglePinned, Pinned);
        if (Pinned) Glass.Stroke(g, Inset(pinBounds, 1, 1), buttonH / 2f, Color.FromArgb(110, Theme.Green));
        Pill(g, "mute", muted ? "Unmute" : "Mute", muteBounds, toggleMute, muted);

        int mark = Math.Min(Scale(30), Math.Min(area.Height, area.Width / 9));
        if (mark > 0)
            Glass.Emblem(g, new Rectangle(area.X, area.Y + (area.Height - mark) / 2, mark, mark),
                AppTone(OfficeState(server.Mode, busy)));
        int titleX = area.X + mark + gap;
        int left = Math.Max(0, mapBounds.Left - gap - titleX);
        int titleW = Math.Min(left, TextRenderer.MeasureText(AppBrand.OfficeName, titleFont).Width);
        bool active;
        string summary = ActiveAppsSummary(Running, appReadings, out active);
        int pillW = Math.Min(Math.Max(0, left - titleW - gap),
            TextRenderer.MeasureText(summary, smallFont).Width + Scale(20));
        if (pillW >= Scale(42))
        {
            int pillH = Math.Min(Scale(24), area.Height);
            var pill = new Rectangle(titleX + titleW + gap, area.Y + (area.Height - pillH) / 2, pillW, pillH);
            Glass.Fill(g, pill, pillH / 2f, Glass.Card);
            DrawDot(g, pill.Left + Scale(9), pill.Top + pill.Height / 2, active ? Theme.Green : Theme.Slate, false);
            DrawText(g, summary, smallFont, new Rectangle(pill.Left + Scale(16), pill.Top,
                pill.Width - Scale(22), pill.Height), active ? Theme.Primary : Theme.Muted);
            DrawText(g, AppBrand.OfficeName, titleFont, new Rectangle(titleX, area.Y, titleW, area.Height), Theme.Primary);
        }
        else
        {
            int topH = area.Height * 3 / 5;
            DrawText(g, AppBrand.OfficeName, boldFont, new Rectangle(titleX, area.Y, left, topH), Theme.Primary);
            DrawDot(g, titleX + Scale(3), area.Y + topH + (area.Height - topH) / 2,
                active ? Theme.Green : Theme.Slate, false);
            DrawText(g, summary, smallFont, new Rectangle(titleX + Scale(9), area.Y + topH,
                Math.Max(0, left - Scale(9)), area.Height - topH), Theme.Muted);
        }
    }

    private void TogglePinned()
    {
        Pinned = !Pinned;
        Invalidate();
    }

    internal static string VramLabel(bool probed, GpuMetrics currentGpu)
    {
        if (!probed) return "Checking GPU…";
        if (currentGpu == null) return "No NVIDIA GPU";
        return SystemMetrics.FormatMemory(currentGpu.UsedMiB / 1024d, currentGpu.TotalMiB / 1024d);
    }

    private void DrawMetrics(Graphics g, Rectangle area)
    {
        Glass.Fill(g, area, Scale(14), Glass.Card);
        Glass.Stroke(g, Inset(area, 1, 1), Scale(14), DockEdge);
        Specular(g, area, Scale(14));
        bool probed = gpuProbed;
        var currentGpu = probed ? gpu : null;
        int? temp = currentGpu == null ? null : currentGpu.TemperatureC;
        int? util = currentGpu == null ? null : currentGpu.Utilization;
        string vram = VramLabel(probed, currentGpu);
        string memory = ram.TotalPhysical == 0 ? "—" : SystemMetrics.FormatMemory(
            (ram.TotalPhysical - Math.Min(ram.AvailablePhysical, ram.TotalPhysical)) / 1073741824d,
            ram.TotalPhysical / 1073741824d);
        string gpuText = temp.HasValue ? temp.Value + "°C" : "—";
        if (util.HasValue) gpuText += " · " + util.Value + "%";
        int topHeight = area.Height / 2;
        var top = new Rectangle(area.X, area.Y, area.Width, topHeight);
        var bottom = new Rectangle(area.X, area.Y + topHeight, area.Width, area.Height - topHeight);
        double video = currentGpu == null ? -1 : 100d * currentGpu.UsedMiB / currentGpu.TotalMiB;
        DrawMetric(g, Segment(top, 0, 2), "VRAM", vram, video, PressureColor(video),
            currentGpu == null ? null : SystemMetrics.ShortGpuName(currentGpu.Name));
        DrawMetric(g, Segment(top, 1, 2), "RAM", memory, ram.TotalPhysical == 0 ? -1 : (double)ram.MemoryLoad,
            PressureColor(ram.MemoryLoad));
        DrawMetric(g, Segment(bottom, 0, 2), "CPU", cpu < 0 ? "—" : cpu + "%", cpu, PressureColor(cpu));
        DrawMetric(g, Segment(bottom, 1, 2), "GPU", gpuText, temp.GetValueOrDefault(-1),
            temp >= 85 ? Glass.Rose : temp >= 72 ? Theme.Amber : Theme.Green);
    }

    private static Color PressureColor(double percent)
    {
        return percent > 92 ? Glass.Rose : percent > 80 ? Theme.Amber : Theme.Green;
    }

    private void DrawMetric(Graphics g, Rectangle area, string tag, string value, double percent, Color color,
        string prefix = null)
    {
        bool narrow = area.Width < Scale(190);
        var cell = Inset(area, Math.Min(Scale(narrow ? 5 : 12), area.Width / 12), Math.Min(Scale(6), area.Height / 8));
        int barH = Math.Min(Scale(4), cell.Height / 4);
        int labelH = Math.Min(Scale(20), Math.Max(0, cell.Height - barH - Scale(2)));
        int chipW = Math.Min(Scale(tag == "VRAM" ? 37 : narrow ? 26 : 32), cell.Width / 2);
        var badge = new Rectangle(cell.X, cell.Y, chipW, labelH);
        Glass.Fill(g, badge, Scale(6), Glass.Active);
        DrawText(g, tag, chipFont, badge, Theme.Green, TextFormatFlags.HorizontalCenter);
        int start = Math.Min(cell.Right, badge.Right + Scale(narrow ? 3 : 6));
        var label = new Rectangle(start, cell.Y, cell.Right - start, labelH);
        Font font = narrow ? smallFont : bodyFont;
        if (prefix != null)
        {
            string combined = prefix + " · " + value;
            if (TextRenderer.MeasureText(combined, font, Size.Empty, TextFormatFlags.NoPadding).Width <= label.Width)
                value = combined;
        }
        DrawText(g, value, font, label, percent >= 0 || value != "—" && tag == "GPU" ? Theme.Primary : Theme.Muted);
        var track = new RectangleF(cell.X, cell.Bottom - barH - Math.Min(Scale(3), cell.Height / 8), cell.Width, barH);
        Glass.Fill(g, track, Scale(2), DockEdge);
        track.Width *= (float)(Math.Max(0, Math.Min(100, percent)) / 100);
        Glass.Fill(g, track, Scale(2), color);
    }

    private Rectangle DockViewport(Rectangle body)
    {
        return Inset(body, Math.Min(Scale(8), body.Width / 16),
            Math.Min(Scale(body.Height < Scale(105) ? 3 : 7), body.Height / 10));
    }

    private int AppRowHeight(Rectangle view)
    {
        if (view.Height < Scale(105)) return Scale(69);
        return Math.Min(Scale(154), Math.Max(Scale(114), view.Height));
    }

    private int AppScrollLimit(Rectangle view)
    {
        if (addingApp)
            return Math.Max(0, LocalAiCatalog.Presets.Length * PresetRowHeight(view) - PresetList(view).Height);
        int rows = (appReadings.Length + discoveredApps.Length + Columns) / Columns;
        return Math.Max(0, rows * AppRowHeight(view) - view.Height);
    }

    private int PresetRowHeight(Rectangle view) { return Scale(view.Height < Scale(140) ? 32 : 42); }

    private int PresetHeaderHeight(Rectangle view)
    {
        return Math.Min(Scale(view.Height < Scale(140) ? 20 : 26), view.Height / 3);
    }

    private Rectangle PresetList(Rectangle view)
    {
        int header = PresetHeaderHeight(view);
        return new Rectangle(view.X, view.Y + header, view.Width, view.Height - header);
    }

    private void ToggleAddApp()
    {
        addingApp = !addingApp;
        presetScroll = 0;
        pressed = null;
        Invalidate();
    }

    private void CloseAddApp()
    {
        addingApp = false;
        focused = "add-app";
        pressed = null;
        Invalidate();
    }

    private void DrawApps(Graphics g, Rectangle body, Rectangle footer)
    {
        Glass.Fill(g, body, Scale(16), DockSurface);
        Glass.Stroke(g, Inset(body, 1, 1), Scale(16), DockEdge);
        Specular(g, body, Scale(15));
        if (addingApp) DrawAddPresetPicker(g, body, footer);
        else DrawDockGrid(g, body);

        int gap = Math.Min(Scale(4), footer.Width / 40);
        int addW = Math.Min(Scale(86), footer.Width * 2 / 5);
        int reloadW = Math.Min(Scale(62), footer.Width / 4);
        int quitW = Math.Min(Scale(55), Math.Max(0, footer.Width - addW - reloadW - gap));
        Pill(g, "add-app", "+ Add App", new Rectangle(footer.X, footer.Y, addW, footer.Height),
            supervisor == null ? (Action)null : ToggleAddApp, addingApp);
        int reloadX = footer.X + addW + gap;
        Pill(g, "reload", "Reload", new Rectangle(reloadX, footer.Y, reloadW, footer.Height),
            supervisor == null ? (Action)null : supervisor.Reload);
        Pill(g, "quit", "Quit", new Rectangle(footer.Right - quitW, footer.Y, quitW, footer.Height), quitTray);
        string notice = server.Notice.Length != 0 || supervisor == null ? server.Notice : supervisorNotice;
        var noticeArea = Inset(new Rectangle(reloadX + reloadW, footer.Y,
            Math.Max(0, footer.Right - quitW - reloadX - reloadW), footer.Height), Scale(7), 0);
        if (noticeArea.Width >= Scale(48))
            DrawText(g, notice, smallFont, noticeArea, Theme.Amber, TextFormatFlags.HorizontalCenter);
    }

    private void DrawDockGrid(Graphics g, Rectangle body)
    {
        var view = DockViewport(body);
        int maxScroll = AppScrollLimit(view);
        appScroll = Math.Min(appScroll, maxScroll);
        if (maxScroll > 0) view.Width = Math.Max(0, view.Width - Scale(7));
        int rowHeight = AppRowHeight(view);
        var clip = g.Save();
        g.SetClip(view, CombineMode.Intersect);
        DrawAppTile(g, view, 0, rowHeight, null);
        for (int i = 0; i < appReadings.Length; i++) DrawAppTile(g, view, i + 1, rowHeight, appReadings[i]);
        for (int i = 0; i < discoveredApps.Length; i++)
            DrawDiscoveredTile(g, view, appReadings.Length + i + 1, rowHeight, discoveredApps[i]);
        g.Restore(clip);
        DrawScrollBar(g, body, view, appScroll, maxScroll);
    }

    private void DrawAddPresetPicker(Graphics g, Rectangle body, Rectangle footer)
    {
        var view = DockViewport(body);
        var header = new Rectangle(view.X, view.Y, view.Width, PresetHeaderHeight(view));
        int doneW = Math.Min(Scale(52), header.Width / 3);
        DrawText(g, "Local AI Presets", boldFont, new Rectangle(header.X + Scale(4), header.Y,
            header.Width - doneW - Scale(8), header.Height), Theme.Primary);
        Pill(g, "add-app-done", "Done", new Rectangle(header.Right - doneW, header.Y, doneW,
            Math.Max(0, header.Height - Scale(2))), CloseAddApp, font: smallFont);

        var list = PresetList(view);
        int maxScroll = AppScrollLimit(view);
        presetScroll = Math.Min(presetScroll, maxScroll);
        int rowHeight = PresetRowHeight(view);
        bool compact = view.Height < Scale(140);
        if (maxScroll > 0) list.Width = Math.Max(0, list.Width - Scale(7));
        var clip = g.Save();
        g.SetClip(list, CombineMode.Intersect);
        for (int i = 0; i < LocalAiCatalog.Presets.Length; i++)
        {
            var row = new Rectangle(list.X, list.Y + i * rowHeight - presetScroll, list.Width, rowHeight);
            if (row.IntersectsWith(list)) DrawPresetRow(g, list, row, LocalAiCatalog.Presets[i], compact);
        }
        g.Restore(clip);
        DrawScrollBar(g, body, list, presetScroll, maxScroll);
    }

    private void DrawPresetRow(Graphics g, Rectangle list, Rectangle row, LocalAiPreset preset, bool compact)
    {
        var card = Inset(row, 0, Scale(compact ? 1 : 2));
        bool hover = Rectangle.Intersect(list, card).Contains(pointer);
        Glass.Fill(g, card, Scale(10), hover ? TileHover : Glass.Card);
        Glass.Stroke(g, Inset(card, 1, 1), Scale(10), DockEdge);

        bool live = Array.IndexOf(livePresetPorts, preset.Port) >= 0;
        DrawDot(g, card.X + Scale(12), card.Y + card.Height / 2, live ? Theme.Green : Theme.Slate, live);

        int pillW = Math.Min(Scale(52), card.Width / 4);
        int pillH = Math.Min(Scale(22), Math.Max(0, card.Height - Scale(4)));
        var button = new Rectangle(card.Right - pillW - Scale(6), card.Y + (card.Height - pillH) / 2, pillW, pillH);
        int textX = card.X + Scale(24), textW = Math.Max(0, button.Left - Scale(6) - textX), half = card.Height / 2;
        DrawText(g, preset.Name, boldFont, new Rectangle(textX, card.Y, textW, half), Theme.Primary);
        var subtitle = new Rectangle(textX, card.Y + half, textW, card.Height - half);
        DrawText(g, preset.Subtitle, smallFont, subtitle, Theme.Muted);
        if (live)
        {
            int used = TextRenderer.MeasureText(preset.Subtitle, smallFont, Size.Empty, TextFormatFlags.NoPadding).Width;
            int needed = TextRenderer.MeasureText(" · Live", smallFont, Size.Empty, TextFormatFlags.NoPadding).Width;
            if (used + needed <= textW)
                DrawText(g, " · Live", smallFont, new Rectangle(textX + used, subtitle.Y, needed, subtitle.Height), Theme.Green);
        }

        bool added = appReadings.Any(app => !app.Removed &&
            (app.Config.Id == preset.Id || app.Config.Port == preset.Port));
        if (added) Pill(g, "preset-added:" + preset.Id, "Added", button, null, fill: false, font: smallFont, clip: list);
        else if (appReadings.Count(app => !app.Removed) >= 12)
            Pill(g, "preset-full:" + preset.Id, "Full", button, null, fill: false, font: smallFont, clip: list);
        else
        {
            string id = preset.Id;
            Pill(g, "preset-add:" + id, "+ Add", button, () => supervisor.AddPreset(id), true, font: smallFont, clip: list);
        }
    }

    private void DrawDiscoveredTile(Graphics g, Rectangle view, int index, int rowHeight, DiscoveredApp discovered)
    {
        bool dense;
        var tile = TileBounds(view, index, rowHeight, out dense);
        var clipped = Rectangle.Intersect(view, tile);
        if (clipped.IsEmpty || clipped.Width <= 0 || clipped.Height <= 0) return;

        LocalAiPreset preset = discovered.Preset;
        bool hover = clipped.Contains(pointer);
        Glass.Fill(g, tile, Scale(13), hover ? TileHover : Glass.Card);
        using (var path = Glass.Rounded(Inset(tile, 1, 1), Scale(13)))
        using (var pen = new Pen(Color.FromArgb(hover ? 140 : 88, Theme.Green)))
        {
            pen.DashStyle = DashStyle.Dash;
            g.DrawPath(pen, path);
        }

        bool compact = rowHeight < Scale(146) || tile.Width < Scale(74);
        int size = Math.Min(Math.Max(0, tile.Width - Scale(8)), Scale(dense ? 22 : compact ? 39 : 64));
        int center = tile.Left + tile.Width / 2;
        int iconTop = tile.Top + Scale(dense ? 3 : compact ? 5 : 8);
        if (size > 0)
            DrawMonogram(g, new Rectangle(center - size / 2, iconTop - (hover ? Scale(dense ? 1 : 2) : 0), size, size),
                preset.Name, IconAccents[(index - 1) % IconAccents.Length]);
        DrawDot(g, center, iconTop + size + Scale(dense ? 3 : compact ? 5 : 8), Theme.Green, true, dense ? 2 : 3);

        int nameTop = iconTop + size + Scale(dense ? 6 : compact ? 9 : 11);
        int nameHeight = Scale(dense ? 12 : compact ? 15 : 18);
        int statusHeight = Scale(dense ? 9 : compact ? 14 : 15);
        var label = Inset(tile, Scale(dense ? 1 : 4), 0);
        Font statusFont = dense ? chipFont : smallFont;
        string status = ":" + preset.Port + " · Detected";
        if (TextRenderer.MeasureText(status, statusFont, Size.Empty, TextFormatFlags.NoPadding).Width > label.Width)
            status = ":" + preset.Port;
        DrawText(g, preset.Name, dense ? smallFont : boldFont, new Rectangle(label.X, nameTop, label.Width, nameHeight),
            Theme.Primary, TextFormatFlags.HorizontalCenter);
        DrawText(g, status, statusFont, new Rectangle(label.X, nameTop + nameHeight, label.Width, statusHeight),
            Theme.Green, TextFormatFlags.HorizontalCenter);

        // Dense pills stay under Pill's 30px text-inset threshold so "Open" and "+ Add" are not ellipsized.
        int actionWidth = Math.Min(dense ? Scale(30) - 1 : Scale(44), Math.Max(0, (tile.Width - Scale(dense ? 2 : 9)) / 2));
        int actionGap = Scale(dense ? 2 : 4);
        int actionX = center - (actionWidth * 2 + actionGap) / 2;
        int actionHeight = Scale(dense ? 13 : compact ? 18 : 22);
        int actionY = tile.Bottom - actionHeight - Scale(dense ? 2 : compact ? 3 : 8);
        TileAction(g, view, "discovered-open:" + preset.Id, "Open",
            new Rectangle(actionX, actionY, actionWidth, actionHeight),
            () => { Dismiss(); supervisor.OpenDiscoveredUrl(preset); }, dense);
        bool full = appReadings.Count(app => !app.Removed) >= 12;
        TileAction(g, view, (full ? "discovered-full:" : "discovered-add:") + preset.Id, full ? "Full" : "+ Add",
            new Rectangle(actionX + actionWidth + actionGap, actionY, actionWidth, actionHeight),
            full ? (Action)null : () => supervisor.AddPreset(preset.Id), dense);
    }

    private Rectangle TileBounds(Rectangle view, int index, int rowHeight, out bool dense)
    {
        int rowY = view.Y + index / Columns * rowHeight - appScroll;
        var row = new Rectangle(view.X, rowY, view.Width, rowHeight);
        dense = rowHeight == Scale(69);
        return Inset(Segment(row, index % Columns, Columns), Scale(3), Scale(dense ? 1 : 3));
    }

    private void DrawAppTile(Graphics g, Rectangle view, int index, int rowHeight, AppReading app)
    {
        bool dense;
        var tile = TileBounds(view, index, rowHeight, out dense);
        var clipped = Rectangle.Intersect(view, tile);
        if (clipped.IsEmpty || clipped.Width <= 0 || clipped.Height <= 0) return;

        bool office = app == null;
        string id = office ? AppConfig.OfficeId : app.Config.Id;
        string name = office ? AppBrand.OfficeName : app.Config.Name;
        AppState state = office ? OfficeState(server.Mode, busy) : app.State;
        Color tone = AppTone(state);
        bool running = state == AppState.Running || state == AppState.External;
        bool hover = clipped.Contains(pointer);
        Action toggle = office ? (CanToggleOffice ? togglePower : null) : (app.CanToggle ? (Action)(() => ToggleApp(app)) : null);
        string tileKey = "tile:" + id + ":" + state + (office ? "" : ":" + app.Generation);
        AddHit(tileKey, clipped, toggle);
        if (hover || running)
        {
            Glass.Fill(g, tile, Scale(13), hover ? TileHover : Glass.Card);
            Glass.Stroke(g, Inset(tile, 1, 1), Scale(13), Color.FromArgb(hover ? 102 : 68, running ? tone : IconAccents[(index + 2) % 4]));
        }
        if (keyboardFocus && focused == tileKey && toggle != null)
            Glass.Stroke(g, Inset(tile, 1, 1), Scale(13), Theme.Green);

        bool compact = rowHeight < Scale(146) || tile.Width < Scale(74);
        int size = Math.Min(Math.Max(0, tile.Width - Scale(8)), Scale(dense ? 22 : compact ? 39 : 64));
        int center = tile.Left + tile.Width / 2;
        int iconTop = tile.Top + Scale(dense ? 3 : compact ? 5 : 8);
        var icon = new Rectangle(center - size / 2, iconTop - (hover ? Scale(dense ? 1 : 2) : 0), size, size);
        if (size > 0)
        {
            if (office) Glass.Emblem(g, icon, tone);
            else DrawAppIcon(g, icon, app.Config, IconAccents[(index - 1) % IconAccents.Length]);
        }
        if (state != AppState.Stopped)
            DrawDot(g, center, iconTop + size + Scale(dense ? 3 : compact ? 5 : 8), tone, running, dense ? 2 : 3);

        int nameTop = iconTop + size + Scale(dense ? 6 : compact ? 9 : 11);
        int nameHeight = Scale(dense ? 12 : compact ? 15 : 18);
        int statusHeight = Scale(dense ? 9 : compact ? 14 : 15);
        var label = Inset(tile, Scale(dense ? 1 : 4), 0);
        DrawText(g, name, dense ? smallFont : boldFont, new Rectangle(label.X, nameTop, label.Width, nameHeight),
            Theme.Primary, TextFormatFlags.HorizontalCenter);
        DrawText(g, app != null && app.Removed ? "Removed from config" : AppStatus(state, office ? 4173 : app.Config.Port),
            dense ? chipFont : smallFont, new Rectangle(label.X, nameTop + nameHeight, label.Width, statusHeight),
            state == AppState.Error || state == AppState.Occupied ? tone : Theme.Muted, TextFormatFlags.HorizontalCenter);

        bool canOpen = running && (office || app.Config.Url != null);
        int actionWidth = Math.Min(Scale(44), Math.Max(0, (tile.Width - Scale(dense ? 2 : 9)) / (canOpen ? 2 : 1)));
        int actionGap = canOpen ? Scale(dense ? 2 : 4) : 0;
        int actionX = center - (actionWidth * (canOpen ? 2 : 1) + actionGap) / 2;
        int actionHeight = Scale(dense ? 13 : compact ? 18 : 22);
        int actionY = tile.Bottom - actionHeight - Scale(dense ? 2 : compact ? 3 : 8);
        if (canOpen)
        {
            Action open = office ? openMap : (Action)(() => OpenApp(app));
            TileAction(g, view, "open:" + id, "Open", new Rectangle(actionX, actionY, actionWidth, actionHeight), open, dense);
            actionX += actionWidth + actionGap;
        }
        TileAction(g, view, "logs:" + id, "Logs", new Rectangle(actionX, actionY, actionWidth, actionHeight),
            () => SelectStream(id), dense);
    }

    private void TileAction(Graphics g, Rectangle view, string key, string label, Rectangle button, Action action, bool dense)
    {
        if (view.IntersectsWith(button)) Pill(g, key, label, button, action, font: dense ? chipFont : smallFont, clip: view);
    }

    private void DrawDot(Graphics g, int x, int y, Color tone, bool glow, int logicalRadius = 3)
    {
        int radius = Math.Max(1, Scale(logicalRadius));
        if (glow)
        {
            int halo = radius * 2;
            using (var brush = new SolidBrush(Color.FromArgb(40, tone)))
                g.FillEllipse(brush, x - halo, y - halo, halo * 2, halo * 2);
        }
        using (var brush = new SolidBrush(tone))
            g.FillEllipse(brush, x - radius, y - radius, radius * 2, radius * 2);
    }

    private void DrawAppIcon(Graphics g, Rectangle area, AppConfig config, Color accent)
    {
        Bitmap bitmap;
        if (config.IconPath != null && icons.TryGetValue(config.IconPath, out bitmap) && bitmap != null)
        {
            float scale = Math.Min(area.Width / (float)bitmap.Width, area.Height / (float)bitmap.Height);
            var destination = new RectangleF(area.X + (area.Width - bitmap.Width * scale) / 2,
                area.Y + (area.Height - bitmap.Height * scale) / 2, bitmap.Width * scale, bitmap.Height * scale);
            var clip = g.Save();
            using (var path = Squircle(area))
            using (var imageAttributes = new System.Drawing.Imaging.ImageAttributes())
            {
                g.SetClip(path, CombineMode.Intersect);
                imageAttributes.SetWrapMode(WrapMode.TileFlipXY);
                g.DrawImage(bitmap, Rectangle.Round(destination), 0, 0, bitmap.Width, bitmap.Height,
                    GraphicsUnit.Pixel, imageAttributes);
            }
            g.Restore(clip);
            return;
        }
        DrawMonogram(g, area, config.Name, accent);
    }

    private void DrawMonogram(Graphics g, Rectangle area, string name, Color accent)
    {
        using (var path = Squircle(area))
        using (var brush = new LinearGradientBrush(area, Color.FromArgb(accent.R / 4, accent.G / 4, accent.B / 4),
            DockSurface, LinearGradientMode.Vertical))
        using (var pen = new Pen(Color.FromArgb(128, accent)))
        {
            g.FillPath(brush, path);
            g.DrawPath(pen, path);
        }
        Specular(g, area, area.Width / 4);
        string[] words = name.Split(new[] { ' ', '-', '_' }, StringSplitOptions.RemoveEmptyEntries);
        string letters = words.Length >= 2 ? FirstLetters(words[0], 1) + FirstLetters(words[1], 1) : FirstLetters(name, 2);
        DrawText(g, letters.ToUpperInvariant(), area.Width < Scale(48) ? boldFont : monogramFont, area,
            accent, TextFormatFlags.HorizontalCenter);
    }

    private static string FirstLetters(string text, int count)
    {
        var elements = StringInfo.ParseCombiningCharacters(text);
        return elements.Length <= count ? text : text.Substring(0, elements[count]);
    }

    private static GraphicsPath Squircle(Rectangle area)
    {
        var path = new GraphicsPath();
        float x = area.X + .5f, y = area.Y + .5f, size = area.Width - 1f;
        if (size <= 1)
        {
            path.AddRectangle(area);
            return path;
        }
        float r = size * .38f, c = size * .06f, right = x + size, bottom = y + size;
        path.AddLine(x + r, y, right - r, y);
        path.AddBezier(right - r, y, right - c, y, right, y + c, right, y + r);
        path.AddLine(right, y + r, right, bottom - r);
        path.AddBezier(right, bottom - r, right, bottom - c, right - c, bottom, right - r, bottom);
        path.AddLine(right - r, bottom, x + r, bottom);
        path.AddBezier(x + r, bottom, x + c, bottom, x, bottom - c, x, bottom - r);
        path.AddLine(x, bottom - r, x, y + r);
        path.AddBezier(x, y + r, x, y + c, x + c, y, x + r, y);
        path.CloseFigure();
        return path;
    }

    private int StreamPages { get { return (appReadings.Length + StreamsPerPage) / StreamsPerPage; } }

    private void DrawLogs(Graphics g, Rectangle body, Rectangle footer)
    {
        var selector = new Rectangle(body.X, body.Y, body.Width, LogsSelectorHeight(body));
        streamPage = Math.Min(streamPage, StreamPages - 1);
        int pageStart = streamPage * StreamsPerPage;
        int count = Math.Min(StreamsPerPage, 1 + appReadings.Length - pageStart);
        if (StreamPages > 1)
        {
            int arrowW = Math.Min(Scale(26), selector.Width / 8);
            int x = selector.Right - 2 * arrowW;
            DrawStreamArrow(g, new Rectangle(x, selector.Y, arrowW, selector.Height), -1);
            DrawStreamArrow(g, new Rectangle(x + arrowW, selector.Y, arrowW, selector.Height), 1);
            selector.Width -= 2 * arrowW;
        }
        for (int i = 0; i < count; i++)
        {
            int index = pageStart + i;
            var config = index == 0 ? null : appReadings[index - 1].Config;
            string id = config == null ? AppConfig.OfficeId : config.Id;
            string name = config == null ? AppBrand.OfficeName : config.Name;
            Pill(g, "stream:" + id, name, Inset(Segment(selector, i, count), Scale(2), 0),
                () => SelectStream(id), streamId == id, font: smallFont);
        }
        var frame = LogFrame(body);
        Glass.Fill(g, frame, Scale(12), Glass.Console);
        Glass.Stroke(g, Inset(frame, 1, 1), Scale(12), DockEdge);
        if (console.TextLength == 0)
        {
            var inner = Inset(frame, Scale(10), Scale(7));
            inner.Height = Math.Min(Scale(20), inner.Height / 2);
            DrawText(g, logNotice, smallFont, inner, Theme.Muted);
        }

        int buttonW = Math.Min(Scale(69), footer.Width / 3);
        bool hasText = console.TextLength > 0;
        Pill(g, "copy", copyLabel, new Rectangle(footer.X, footer.Y, buttonW, footer.Height),
            hasText ? (Action)CopyLogs : null);
        Pill(g, "clear", "Clear", new Rectangle(footer.X + buttonW + Math.Min(Scale(6), footer.Width / 3),
            footer.Y, buttonW, footer.Height), hasText ? (Action)ClearLogs : null);
    }

    private void DrawStreamArrow(Graphics g, Rectangle bounds, int direction)
    {
        string key = direction < 0 ? "streams-previous" : "streams-next";
        bool enabled = streamPage + direction >= 0 && streamPage + direction < StreamPages;
        var area = Inset(bounds, Scale(1), 0);
        Pill(g, key, "", area, enabled ? (Action)(() => ScrollStreams(direction)) : null);
        int x = area.X + area.Width / 2, y = area.Y + area.Height / 2;
        int delta = Math.Min(Scale(3), Math.Min(area.Width, area.Height) / 4);
        if (delta <= 0) return;
        using (var pen = new Pen(enabled ? Theme.Primary : Theme.Slate, Math.Max(1, Scale(2))))
            g.DrawLines(pen, new[] { new Point(x - direction * delta, y - delta), new Point(x + direction * delta, y),
                new Point(x - direction * delta, y + delta) });
    }

    private void ScrollStreams(int step)
    {
        streamPage = Math.Max(0, Math.Min(StreamPages - 1, streamPage + step));
        Invalidate();
    }

    private Rectangle AgentViewport(Rectangle body)
    {
        int summary = Math.Min(Scale(28), body.Height / 3);
        return new Rectangle(body.X, body.Y + summary, body.Width, body.Height - summary);
    }

    private void DrawAgents(Graphics g, Rectangle body, Rectangle footer)
    {
        int count = displayed == null ? 0 : displayed.Agents.Count;
        var view = AgentViewport(body);
        var summary = new Rectangle(body.X, body.Y, body.Width, view.Y - body.Y);
        string counts = displayed == null ? "— projects · — active · — gates" :
            displayed.Projects + " projects · " + displayed.ActiveWorkers + " active · " + displayed.Gates + " gates";
        string notice = Running && stale && server.Notice.Length == 0 ? StaleNotice : server.Notice;
        if (notice.Length > 0 && summary.Width >= Scale(300))
        {
            DrawText(g, counts, bodyFont, Segment(summary, 0, 2), Theme.Muted);
            DrawText(g, notice, smallFont, Segment(summary, 1, 2), Theme.Amber, TextFormatFlags.Right);
        }
        else DrawText(g, notice.Length == 0 ? counts : notice, bodyFont, summary, notice.Length == 0 ? Theme.Muted : Theme.Amber);

        int rowHeight = Scale(44);
        int maxScroll = Math.Max(0, count * rowHeight - view.Height);
        agentScroll = Math.Min(agentScroll, maxScroll);
        if (count == 0)
        {
            Glass.Fill(g, view, Scale(12), DockSurface);
            string empty = server.Mode == ServerMode.Off ? "Start the server to watch agents."
                : server.Mode == ServerMode.Occupied ? "Port 4173 is busy."
                : Running && displayed != null ? "No active agents." : "Waiting for data…";
            DrawText(g, empty, bodyFont, Inset(view, Scale(8), 0), Theme.Muted, TextFormatFlags.HorizontalCenter);
        }
        else
        {
            if (maxScroll > 0) view.Width = Math.Max(0, view.Width - Scale(7));
            var clip = g.Save();
            g.SetClip(view, CombineMode.Intersect);
            for (int i = agentScroll / rowHeight; i < count; i++)
            {
                int y = view.Y + i * rowHeight - agentScroll;
                if (y >= view.Bottom) break;
                DrawAgentRow(g, new Rectangle(view.X, y, view.Width, rowHeight - Scale(4)), displayed.Agents[i]);
            }
            g.Restore(clip);
            DrawScrollBar(g, body, view, agentScroll, maxScroll);
        }
        Pill(g, "agent-map", "Open Map", Inset(Segment(footer, 0, 3), Scale(2), 0), Running ? openMap : null);
        Pill(g, "agent-power", Running ? "Stop server" : "Start server", Inset(Segment(footer, 1, 3), Scale(2), 0),
            CanToggleOffice ? togglePower : null);
        Pill(g, "agent-restart", "Restart", Inset(Segment(footer, 2, 3), Scale(2), 0), Running && !busy ? restartServer : null);
    }

    private void DrawAgentRow(Graphics g, Rectangle bounds, AgentRow row)
    {
        Glass.Fill(g, bounds, Scale(9), Glass.Card);
        var inner = Inset(bounds, Scale(10), Scale(3));
        int timerWidth = Math.Min(Scale(68), inner.Width / 3), half = inner.Height / 2;
        long seconds = row.Elapsed(now);
        DrawText(g, row.Project + " · " + row.DisplayLabel, boldFont,
            new Rectangle(inner.X, inner.Y, inner.Width - timerWidth, half), Theme.Primary);
        DrawText(g, row.Focus, smallFont,
            new Rectangle(inner.X, inner.Y + half, inner.Width - timerWidth, inner.Height - half), Theme.Muted);
        DrawText(g, ElapsedText(seconds), boldFont, new Rectangle(inner.Right - timerWidth, inner.Y, timerWidth, inner.Height),
            seconds >= 300 ? Theme.Amber : Theme.AgentAccent(row.Role), TextFormatFlags.Right);
    }

    private void DrawScrollBar(Graphics g, Rectangle body, Rectangle view, int offset, int limit)
    {
        if (limit <= 0 || view.Height < 2 || body.Width < Scale(14)) return;
        int thumb = Math.Min(view.Height, Math.Max(Scale(13), view.Height * view.Height / (view.Height + limit)));
        int x = view.Right + Scale(2), y = view.Y + (view.Height - thumb) * offset / limit;
        var rail = new Rectangle(x, view.Y, Scale(3), view.Height);
        Glass.Fill(g, rail, Scale(2), DockEdge);
        Glass.Fill(g, new Rectangle(x, y, rail.Width, thumb), Scale(2), Theme.Slate);
    }

    internal static string ElapsedText(long seconds)
    {
        return seconds < 0 ? "—" : string.Format(CultureInfo.InvariantCulture, "{0:00}m {1:00}s", seconds / 60, seconds % 60);
    }

    private HitTarget HitAt(Point point)
    {
        for (int i = targets.Count - 1; i >= 0; i--)
            if (targets[i].Bounds.Contains(point)) return targets[i];
        return null;
    }

    private void UpdateCursor()
    {
        Cursor desired = !closing && HitAt(pointer) != null ? Cursors.Hand : Cursors.Default;
        if (Cursor != desired) Cursor = desired;
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        if (pointer == e.Location) return;
        pointer = e.Location;
        UpdateCursor();
        Invalidate();
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (closing || e.Button != MouseButtons.Left) return;
        pointer = e.Location;
        Update();
        var hit = HitAt(pointer);
        keyboardFocus = false;
        pressed = hit;
        if (hit != null)
        {
            ActiveControl = null;
            focused = hit.Key;
            Capture = true;
        }
        Invalidate();
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
        base.OnMouseUp(e);
        if (e.Button != MouseButtons.Left) return;
        pointer = e.Location;
        var down = pressed;
        pressed = null;
        Capture = false;
        Update();
        var hit = HitAt(pointer);
        if (!closing && down != null && hit != null && hit.Key == down.Key) down.Invoke();
        if (!IsDisposed) Invalidate();
    }

    protected override void OnMouseCaptureChanged(EventArgs e)
    {
        base.OnMouseCaptureChanged(e);
        if (!Capture && pressed != null)
        {
            pressed = null;
            Invalidate();
        }
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        pointer = new Point(-1, -1);
        UpdateCursor();
        Invalidate();
    }

    private void ScrollBody(Rectangle body, int steps)
    {
        if (ActiveTab == PopupTab.Apps && addingApp)
        {
            var view = DockViewport(body);
            int step = Math.Max(1, Math.Min(PresetRowHeight(view), PresetList(view).Height));
            presetScroll = Math.Max(0, Math.Min(AppScrollLimit(view), presetScroll + steps * step));
        }
        else if (ActiveTab == PopupTab.Apps)
        {
            var view = DockViewport(body);
            int row = AppRowHeight(view);
            int step = view.Height >= row ? row : Math.Max(1, view.Height / 2);
            appScroll = Math.Max(0, Math.Min(AppScrollLimit(view), appScroll + steps * step));
        }
        else if (ActiveTab == PopupTab.Agents)
        {
            int viewport = AgentViewport(body).Height;
            int row = Scale(44);
            int count = displayed == null ? 0 : displayed.Agents.Count;
            agentScroll = Math.Max(0, Math.Min(Math.Max(0, count * row - viewport),
                agentScroll + steps * Math.Max(1, Math.Min(row * 2, viewport))));
        }
        else ScrollStreams(steps);
        pressed = null;
        Invalidate();
    }

    protected override void OnMouseWheel(MouseEventArgs e)
    {
        base.OnMouseWheel(e);
        var body = LayoutCanvas().Body;
        if (closing || e.Delta == 0 || !body.Contains(e.Location)) return;
        pointer = e.Location;
        ScrollBody(body, -Math.Sign(e.Delta) * Math.Max(1, Math.Abs(e.Delta) / SystemInformation.MouseWheelScrollDelta));
    }

    protected override bool ProcessDialogKey(Keys keyData)
    {
        if (keyData == Keys.Tab || keyData == (Keys.Shift | Keys.Tab))
        {
            int direction = keyData == Keys.Tab ? 1 : -1;
            int index = keyboardFocus ? targets.FindIndex(hit => hit.Key == focused) : -1;
            int next = index < 0 ? (direction > 0 ? 0 : targets.Count - 1) : index + direction;
            if (targets.Count == 0) return base.ProcessDialogKey(keyData);
            if (console.Focused)
            {
                ActiveControl = null;
                next = direction > 0 ? 0 : targets.Count - 1;
            }
            else if ((next < 0 || next >= targets.Count) && console.Visible)
            {
                keyboardFocus = false;
                console.Focus();
                Invalidate();
                return true;
            }
            keyboardFocus = true;
            focused = targets[(next + targets.Count) % targets.Count].Key;
            Invalidate();
            return true;
        }
        if (!console.Focused && (keyData == Keys.Enter || keyData == Keys.Space))
        {
            var hit = keyboardFocus ? targets.Find(item => item.Key == focused) : null;
            if (!closing && hit != null)
            {
                hit.Invoke();
                return true;
            }
        }
        return base.ProcessDialogKey(keyData);
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == Keys.Escape && ActiveTab == PopupTab.Apps && addingApp)
        {
            CloseAddApp();
            return true;
        }
        if (keyData == Keys.Escape)
        {
            Dismiss();
            return true;
        }
        if (!console.Focused && (keyData == Keys.PageUp || keyData == Keys.PageDown))
        {
            ScrollBody(LayoutCanvas().Body, keyData == Keys.PageUp ? -1 : 1);
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && Interlocked.Exchange(ref disposed, 1) != 0) return;
        if (disposing)
        {
            animation.Dispose();
            pulse.Dispose();
            DisposeIcons();
        }
        base.Dispose(disposing);
        if (disposing)
        {
            windowIcon.Dispose();
            bodyFont.Dispose();
            boldFont.Dispose();
            smallFont.Dispose();
            chipFont.Dispose();
            titleFont.Dispose();
            monogramFont.Dispose();
            consoleFont.Dispose();
        }
    }
}



internal sealed class MiniHud : Form
{
    internal const int MaxRows = 4;
    private const string BrandLabel = "RELAY";
    private const int ConduitWidth = 44, AgentWidth = 190, RowHeight = 30;
    private const int WmMouseActivate = 0x0021, MaNoActivate = 3;
    private const int ExTopMost = 0x00000008, ExToolWindow = 0x00000080, ExNoActivate = 0x08000000;
    private const double RestOpacity = 0.94, DimmedOpacity = 0.58;
    private const int AutoDimDelayMs = 30000, FadeDurationMs = 280;
    private static readonly Color HudEdge = Color.FromArgb(95, 52, 211, 153);
    private static readonly Stopwatch IdleClock = Stopwatch.StartNew();
    private const TextFormatFlags LineFlags = TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine |
        TextFormatFlags.EndEllipsis | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding;

    private readonly Font bodyFont = new Font("Segoe UI", 8.5f);
    private readonly Font boldFont = new Font("Segoe UI", 8.5f, FontStyle.Bold);
    private readonly Icon windowIcon;
    private readonly System.Windows.Forms.Timer flowTimer, dimTimer, fadeTimer;
    private readonly Func<long> monotonicMs;
    private readonly Func<bool> pointerOverHud;
    private readonly float zoom;
    private readonly Action toggle, openMap, showMenu, moved, toggleDock;
    private List<AgentRow> visibleRows = new List<AgentRow>();
    private DateTimeOffset now;
    private string summary = "", empty = "";
    private Color dot = Theme.Slate, summaryTone = Theme.Muted;
    private int overflow, disposed, openApps;
    private bool expanded, stale, watchdog, toggleHot, togglePressed, dockHot, dockPressed, clickStartedOnButton, pressed, dragging;
    private bool autoDimEnabled = true, dimmed, menuOpen;
    private long idleSince, fadeStarted;
    private double fadeFrom;
    private float flowPhase;
    private Point pressCursor, pressLocation;

    internal bool Expanded
    {
        get { return expanded; }
        set { expanded = value; UpdateFlowTimerState(); }
    }

    internal bool FlowAnimationActive { get { return disposed == 0 && flowTimer.Enabled; } }
    internal bool IsDimmed { get { return dimmed; } }
    internal bool AutoDimTimersActive { get { return dimTimer.Enabled || fadeTimer.Enabled; } }

    internal bool AutoDimEnabled
    {
        get { return autoDimEnabled; }
        set
        {
            if (autoDimEnabled == value) return;
            autoDimEnabled = value;
            Wake();
        }
    }

    internal bool MenuOpen
    {
        get { return menuOpen; }
        set
        {
            if (menuOpen == value) return;
            menuOpen = value;
            Wake();
        }
    }

    // Where the user left the collapsed pill. Expanding re-clamps from here, so collapsing returns to it.
    internal Point? PillAnchor { get; set; }

    internal MiniHud(Action toggle, Action openMap, Action showMenu, Action moved,
        Func<long> monotonicMs = null, Func<bool> pointerOverHud = null, Action toggleDock = null)
    {
        this.toggle = toggle;
        this.openMap = openMap;
        this.showMenu = showMenu;
        this.moved = moved;
        this.toggleDock = toggleDock;
        this.monotonicMs = monotonicMs ?? delegate { return IdleClock.ElapsedMilliseconds; };
        this.pointerOverHud = pointerOverHud ?? delegate { return ClientRectangle.Contains(PointToClient(Cursor.Position)); };
        using (var graphics = Graphics.FromHwnd(IntPtr.Zero)) zoom = graphics.DpiX / 96f;
        dimTimer = new System.Windows.Forms.Timer { Interval = 250 };
        dimTimer.Tick += delegate { SyncOpacity(); };
        fadeTimer = new System.Windows.Forms.Timer { Interval = 33 };
        fadeTimer.Tick += delegate { AdvanceFade(); };
        flowTimer = new System.Windows.Forms.Timer { Interval = 66 };
        flowTimer.Tick += delegate
        {
            flowPhase = (flowPhase + 0.066f) % 1f;
            Invalidate(new Rectangle(Scale(10) + Scale(AgentWidth), Scale(32) + 1,
                Scale(ConduitWidth), visibleRows.Count * Scale(RowHeight)));
        };
        AutoScaleMode = AutoScaleMode.None;
        Text = AppBrand.OfficeName + " Mini-HUD";
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        BackColor = Color.FromArgb(0x0c, 0x15, 0x13);
        DoubleBuffered = true;
        AllowTransparency = true; // Keeps the layered style stable while hover changes the opacity.
        Opacity = RestOpacity;
        Size = new Size(CollapsedWidth, Scale(32));
        Icon = windowIcon = AppBrand.LoadWindowIcon();
    }

    protected override bool ShowWithoutActivation { get { return true; } }
    internal bool ActivationSuppressed { get { return ShowWithoutActivation; } }

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            parameters.ExStyle |= ExNoActivate | ExToolWindow | ExTopMost;
            return parameters;
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WmMouseActivate)
        {
            m.Result = (IntPtr)MaNoActivate;
            return;
        }
        base.WndProc(ref m);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        const int cornerPreference = 33;
        int round = 2;
        try { Native.DwmSetWindowAttribute(Handle, cornerPreference, ref round, sizeof(int)); }
        catch (DllNotFoundException) { }
        catch (EntryPointNotFoundException) { }
    }

    private int Scale(int px) { return (int)Math.Round(px * zoom); }

    internal int CollapsedWidth { get { return Scale(368); } }
    internal int ExpandedWidth { get { return Scale(420); } }
    private Rectangle ToggleBounds { get { return new Rectangle(ClientSize.Width - Scale(26), 0, Scale(26), Scale(32)); } }
    internal Rectangle DockBounds
    {
        get
        {
            int width = Math.Min(Scale(80), ClientSize.Width / 3);
            return new Rectangle(ToggleBounds.Left - Scale(4) - width, Scale(5), width, Scale(22));
        }
    }
    internal string DockLabel { get { return openApps > 0 ? "Apps · " + openApps : "Apps"; } }

    private static bool Overdue(AgentRow row, DateTimeOffset at) { return row.Role != "neon" && row.Elapsed(at) >= 300; }

    internal static string FormatAgentLabel(AgentRow row, bool compact)
    {
        int separator = row.Label.IndexOf(" · ", StringComparison.Ordinal);
        string label = separator < 0 ? row.Label : row.Label.Substring(separator + 3);
        string suffix = row.WorkerSuffix;
        int available = (compact ? 14 : 28) - suffix.Length;
        if (label.Length > available && label.EndsWith(")", StringComparison.Ordinal))
        {
            int detail = label.LastIndexOf(" (", StringComparison.Ordinal);
            if (detail > 0) label = label.Substring(0, detail);
        }
        return (label.Length <= available ? label : label.Substring(0, available - 1).TrimEnd() + "…") + suffix;
    }

    internal static string FormatPillSummary(ServerMode mode, TelemetryReading observed, DateTimeOffset at)
    {
        if (mode == ServerMode.Off) return "Off";
        if (mode == ServerMode.Occupied) return "Port 4173 busy";
        if (mode == ServerMode.Starting) return "Starting…";
        if (mode != ServerMode.Running) return "Unknown status";

        var snapshot = observed.Snapshot;
        int count = snapshot == null ? 0 : snapshot.ActiveWorkers;
        if (observed.IsStale) return count > 0 ? count + " active · Stale >20s" : "Stale >20s";
        if (snapshot == null) return "Waiting for data…";
        if (count == 0) return "Running · 0 active";

        var lead = snapshot.Agents.Where(row => Overdue(row, at)).OrderByDescending(row => row.Elapsed(at)).FirstOrDefault()
            ?? snapshot.Agents.FirstOrDefault(row => row.Role != "neon") ?? snapshot.Agents[0];
        return count + " active · " + FormatAgentLabel(lead, true) + " " + Popup.ElapsedText(lead.Elapsed(at));
    }

    internal static List<AgentRow> SelectVisibleRows(IList<AgentRow> agents, DateTimeOffset at, int limit)
    {
        // OrderBy is stable: each group keeps its snapshot order.
        return agents.OrderBy(row => Overdue(row, at) ? 0 : 1).Take(limit).ToList();
    }

    internal static Rectangle SnapAndClamp(Rectangle bounds, Rectangle work, int snapMargin, int edgePadding)
    {
        int x = bounds.X, y = bounds.Y;
        if (bounds.Left - work.Left <= snapMargin) x = work.Left + edgePadding;
        else if (work.Right - bounds.Right <= snapMargin) x = work.Right - edgePadding - bounds.Width;
        if (bounds.Top - work.Top <= snapMargin) y = work.Top + edgePadding;
        else if (work.Bottom - bounds.Bottom <= snapMargin) y = work.Bottom - edgePadding - bounds.Height;
        x = Math.Max(work.Left, Math.Min(x, work.Right - bounds.Width));
        y = Math.Max(work.Top, Math.Min(y, work.Bottom - bounds.Height));
        return new Rectangle(x, y, bounds.Width, bounds.Height);
    }

    // Preserve a shared edge for both sizes when the card is dropped against the right or bottom.
    internal static Point AnchorFor(Rectangle dropped, Rectangle work, Size pill, int edgePadding)
    {
        bool right = dropped.Right >= work.Right - edgePadding && dropped.Left > work.Left + edgePadding;
        bool bottom = dropped.Bottom >= work.Bottom - edgePadding && dropped.Top > work.Top + edgePadding;
        return new Point(right ? dropped.Right - pill.Width : dropped.X, bottom ? dropped.Bottom - pill.Height : dropped.Y);
    }

    internal void Render(ServerMode mode, TelemetryReading observed, DateTimeOffset clock, bool overdue, int openApps = 0)
    {
        now = clock;
        this.openApps = openApps;
        var snapshot = mode == ServerMode.Running ? observed.Snapshot : null;
        int count = snapshot == null ? 0 : snapshot.Agents.Count;
        stale = mode == ServerMode.Running && observed.IsStale;
        watchdog = overdue;
        summary = FormatPillSummary(mode, observed, now);
        dot = stale ? Theme.Slate : Theme.Tone(mode, count > 0, watchdog);
        summaryTone = watchdog && !stale ? Theme.Amber : Theme.Muted;
        visibleRows = count == 0 ? new List<AgentRow>() : SelectVisibleRows(snapshot.Agents, now, MaxRows);
        overflow = count - visibleRows.Count;
        empty = mode == ServerMode.Off ? "Start the server to watch agents."
            : mode == ServerMode.Occupied ? "Port 4173 is busy."
            : mode == ServerMode.Starting ? "Starting…"
            : mode != ServerMode.Running ? "Unknown status."
            : snapshot == null ? "Waiting for data…" : "No active agents.";
        AccessibleName = AppBrand.OfficeName + " · " + summary + " · " + DockLabel;
        UpdateFlowTimerState();
        Invalidate();
    }

    private void UpdateFlowTimerState()
    {
        if (flowTimer == null || disposed != 0) return;
        flowTimer.Enabled = Visible && Expanded && !stale && !dimmed && visibleRows.Count > 0;
        if (!flowTimer.Enabled) flowPhase = 0;
    }

    protected override void OnVisibleChanged(EventArgs e)
    {
        base.OnVisibleChanged(e);
        if (dimTimer == null || disposed != 0) return;
        if (Visible) Wake();
        else
        {
            dimTimer.Stop();
            fadeTimer.Stop();
            dimmed = false;
            UpdateFlowTimerState();
        }
    }

    private int ContentHeight()
    {
        if (!Expanded) return Scale(32);
        int height = Scale(32) + 1 + Scale(RowHeight) * Math.Max(1, visibleRows.Count) + Scale(4);
        if (overflow > 0) height += Scale(20);
        if (stale) height += Scale(20);
        return height;
    }

    internal Rectangle CurrentWork()
    {
        return PillAnchor.HasValue
            ? Screen.FromRectangle(new Rectangle(PillAnchor.Value, new Size(CollapsedWidth, Scale(32)))).WorkingArea
            : Screen.PrimaryScreen.WorkingArea;
    }

    internal void Place(Rectangle work)
    {
        var size = new Size(Math.Min(Expanded ? ExpandedWidth : CollapsedWidth, work.Width), Math.Min(ContentHeight(), work.Height));
        UpdateFlowTimerState();
        if (dragging)
        {
            Size = size;
            SyncOpacity();
            return;
        }
        int padding = Scale(14);
        Point origin = PillAnchor ?? new Point(work.Right - Math.Min(CollapsedWidth, work.Width) - padding, work.Top + padding);
        Rectangle next = SnapAndClamp(new Rectangle(origin, size), work, Scale(16), padding);
        if (Bounds != next) Bounds = next;
        SyncOpacity();
    }

    private bool HoldingPointer { get { return dragging || pressed || ((togglePressed || dockPressed) && Capture); } }
    private bool IsInteracting() { return HoldingPointer || pointerOverHud(); }

    internal void Wake() { if (disposed == 0 && Visible) Wake(IsInteracting()); }

    private void Wake(bool interacting)
    {
        if (disposed != 0 || !Visible) return;
        dimmed = false;
        fadeTimer.Stop();
        idleSince = monotonicMs();
        double opacity = interacting ? 1.0 : RestOpacity;
        if (Opacity != opacity) Opacity = opacity;
        dimTimer.Enabled = autoDimEnabled && !menuOpen;
        UpdateFlowTimerState();
    }

    private void SyncOpacity()
    {
        if (disposed != 0 || !Visible) return;
        if (IsInteracting())
        {
            if (dimmed || Opacity != 1.0) Wake(true);
            else idleSince = monotonicMs();
            return;
        }
        if (Opacity == 1.0) Wake(false);
        if (!autoDimEnabled || menuOpen || dimmed) return;
        long current = monotonicMs();
        if (current - idleSince < AutoDimDelayMs) return;
        dimmed = true;
        UpdateFlowTimerState();
        dimTimer.Stop();
        fadeFrom = Opacity;
        fadeStarted = current;
        fadeTimer.Start();
    }

    internal void AdvanceFade()
    {
        if (disposed != 0 || !fadeTimer.Enabled) return;
        if (IsInteracting()) { Wake(true); return; }
        double progress = (monotonicMs() - fadeStarted) / (double)FadeDurationMs;
        if (progress >= 1.0)
        {
            Opacity = DimmedOpacity;
            fadeTimer.Stop();
        }
        else Opacity = fadeFrom + (DimmedOpacity - fadeFrom) * progress;
    }

    private void SetButtonHot(bool toggle, bool dock)
    {
        if (toggleHot == toggle && dockHot == dock) return;
        toggleHot = toggle;
        dockHot = dock;
        Cursor = toggle || dock ? Cursors.Hand : Cursors.Default;
        Invalidate();
    }

    protected override void OnMouseEnter(EventArgs e)
    {
        base.OnMouseEnter(e);
        Wake(true);
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        SetButtonHot(false, false);
        Wake(HoldingPointer);
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        Wake(true);
        if (e.Button != MouseButtons.Left) return;
        togglePressed = ToggleBounds.Contains(e.Location);
        dockPressed = toggleDock != null && DockBounds.Contains(e.Location);
        // Expanding can slide other content under the pointer between the two clicks of a double-click.
        if (e.Clicks == 1) clickStartedOnButton = togglePressed || dockPressed;
        pressed = !togglePressed && !dockPressed;
        SetButtonHot(togglePressed, dockPressed);
        if (dockPressed) Invalidate(DockBounds);
        pressCursor = Cursor.Position;
        pressLocation = Location;
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        if (!pressed)
        {
            SetButtonHot(ToggleBounds.Contains(e.Location), toggleDock != null && DockBounds.Contains(e.Location));
            return;
        }
        Point cursor = Cursor.Position;
        int dx = cursor.X - pressCursor.X, dy = cursor.Y - pressCursor.Y;
        Size threshold = SystemInformation.DragSize;
        if (!dragging && Math.Abs(dx) <= threshold.Width / 2 && Math.Abs(dy) <= threshold.Height / 2) return;
        dragging = true;
        Location = new Point(pressLocation.X + dx, pressLocation.Y + dy);
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
        base.OnMouseUp(e);
        if (e.Button == MouseButtons.Right)
        {
            Wake();
            showMenu();
            return;
        }
        if (e.Button != MouseButtons.Left) { Wake(); return; }
        bool clickedToggle = togglePressed && ToggleBounds.Contains(e.Location);
        bool clickedDock = dockPressed && DockBounds.Contains(e.Location);
        togglePressed = dockPressed = false;
        Invalidate(DockBounds);
        FinishDrag();
        if (clickedToggle) toggle();
        if (clickedDock) toggleDock();
    }

    protected override void OnMouseCaptureChanged(EventArgs e)
    {
        base.OnMouseCaptureChanged(e);
        if (Capture) return;
        if (dockPressed) Invalidate(DockBounds);
        togglePressed = dockPressed = false;
        if (pressed || dragging) FinishDrag();
    }

    private void FinishDrag()
    {
        pressed = false;
        if (!dragging) { Wake(); return; }
        dragging = false;
        Rectangle work = Screen.FromPoint(Cursor.Position).WorkingArea;
        Bounds = SnapAndClamp(Bounds, work, Scale(16), Scale(14));
        PillAnchor = AnchorFor(Bounds, work, new Size(CollapsedWidth, Scale(32)), Scale(14));
        Wake();
        moved();
    }

    protected override void OnMouseDoubleClick(MouseEventArgs e)
    {
        base.OnMouseDoubleClick(e);
        if (e.Button == MouseButtons.Left && !clickStartedOnButton &&
            !ToggleBounds.Contains(e.Location) && !DockBounds.Contains(e.Location)) openMap();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        var graphics = e.Graphics;
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        int width = ClientSize.Width, header = Scale(32);
        Rectangle button = ToggleBounds;
        Rectangle dock = DockBounds;
        if (toggleHot)
            using (var brush = new SolidBrush(Theme.Border)) graphics.FillRectangle(brush, button);
        var emblem = new Rectangle(Scale(8), (header - Scale(16)) / 2, Scale(16), Scale(16));
        Glass.Emblem(graphics, emblem, dot);

        int left = emblem.Right + Scale(6);
        int brand = TextRenderer.MeasureText(graphics, BrandLabel, boldFont, Size.Empty,
            TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine | TextFormatFlags.NoPadding).Width;
        int brandWidth = Math.Min(brand, dock.Left - left - Scale(6));
        if (brandWidth > 0)
            TextRenderer.DrawText(graphics, BrandLabel, boldFont, new Rectangle(left, 0, brandWidth, header), Theme.Primary, LineFlags);
        left += brand + Scale(8);
        if (!Expanded && !stale)
        {
            foreach (AgentRow row in visibleRows)
            {
                if (left + Scale(9) >= dock.Left) break;
                FillDot(graphics, Theme.AgentAccent(row.Role), left, header / 2, Scale(5));
                left += Scale(9);
            }
            if (visibleRows.Count > 0) left += Scale(4);
        }
        int summaryWidth = dock.Left - left - Scale(6);
        if (summaryWidth > 0)
            TextRenderer.DrawText(graphics, summary, bodyFont, new Rectangle(left, 0, summaryWidth, header), summaryTone, LineFlags);
        PaintDockButton(graphics, dock);
        TextRenderer.DrawText(graphics, Expanded ? "▴" : "▾", boldFont, button, toggleHot ? Theme.Primary : Theme.Muted,
            LineFlags | TextFormatFlags.HorizontalCenter);

        if (Expanded) PaintCard(graphics, e.ClipRectangle, width, header);
        Glass.Stroke(graphics, new RectangleF(.5f, .5f, width - 1, ClientSize.Height - 1), Scale(8),
            watchdog ? Theme.Amber : HudEdge);
    }

    private void PaintDockButton(Graphics graphics, Rectangle dock)
    {
        float radius = dock.Height / 2f;
        Glass.Fill(graphics, dock, radius, dockHot && dockPressed ? Glass.Edge : dockHot ? Glass.Hover : Glass.Card);
        Glass.Stroke(graphics, Rectangle.Inflate(dock, -1, -1), radius, dockHot ? Theme.Green : HudEdge);
        int dotInset = openApps > 0 ? Scale(12) : 0;
        if (dock.Width <= dotInset) return;
        if (openApps > 0) FillDot(graphics, Theme.Green, dock.Left + Scale(11), dock.Top + dock.Height / 2, Scale(6));
        TextRenderer.DrawText(graphics, DockLabel, boldFont,
            new Rectangle(dock.Left + dotInset, dock.Top, dock.Width - dotInset, dock.Height), Theme.Primary,
            LineFlags | TextFormatFlags.HorizontalCenter);
    }

    private void PaintCard(Graphics graphics, Rectangle clip, int width, int header)
    {
        using (var pen = new Pen(Theme.Border)) graphics.DrawLine(pen, 0, header, width, header);
        int y = header + 1, inset = Scale(10), rowHeight = Scale(RowHeight), pillHeight = Scale(22);
        foreach (AgentRow row in visibleRows)
        {
            Color accent = Theme.AgentAccent(row.Role);
            int top = y + (rowHeight - pillHeight) / 2, center = y + rowHeight / 2;
            var agent = new Rectangle(inset, top, Scale(AgentWidth), pillHeight);
            var conduit = new Rectangle(agent.Right, y, Scale(ConduitWidth), rowHeight);
            var project = new Rectangle(conduit.Right, top, width - inset - conduit.Right, pillHeight);
            if (clip.IntersectsWith(agent))
            {
                PaintPill(graphics, agent, Color.FromArgb(105, accent));
                FillDot(graphics, accent, agent.Left + Scale(7), center, Scale(6));
                int labelX = agent.Left + Scale(18);
                TextRenderer.DrawText(graphics, FormatAgentLabel(row, false), bodyFont,
                    new Rectangle(labelX, top, agent.Right - labelX - Scale(6), pillHeight), Theme.Primary, LineFlags);
            }
            if (clip.IntersectsWith(conduit)) PaintConduit(graphics, conduit, accent, center);
            if (project.Width > Scale(20) && clip.IntersectsWith(project))
            {
                PaintPill(graphics, project, Theme.Border);
                int textPadding = Scale(8), timerWidth = Math.Min(Scale(76), project.Width - 2 * textPadding);
                var timer = new Rectangle(project.Right - textPadding - timerWidth, top, timerWidth, pillHeight);
                int labelX = project.Left + textPadding;
                var label = new Rectangle(labelX, top, Math.Max(0, timer.Left - labelX - Scale(6)), pillHeight);
                if (label.Width > 0)
                    TextRenderer.DrawText(graphics, FitProjectLabel(graphics, row.Project, label.Width), bodyFont,
                        label, Theme.Primary, LineFlags);
                long seconds = row.Elapsed(now);
                TextRenderer.DrawText(graphics, Popup.ElapsedText(seconds), boldFont, timer,
                    seconds >= 300 ? Theme.Amber : accent, LineFlags | TextFormatFlags.Right);
            }
            y += rowHeight;
        }
        int lineWidth = Math.Max(1, width - 2 * inset);
        if (visibleRows.Count == 0)
        {
            TextRenderer.DrawText(graphics, empty, bodyFont, new Rectangle(inset, y, lineWidth, rowHeight), Theme.Muted, LineFlags);
            y += rowHeight;
        }
        if (overflow > 0)
        {
            TextRenderer.DrawText(graphics, "+" + overflow + " more · Double-click for Flow Map", bodyFont,
                new Rectangle(inset, y, lineWidth, Scale(20)), Theme.Muted, LineFlags);
            y += Scale(20);
        }
        if (stale)
            TextRenderer.DrawText(graphics, "Stale (>20s) — reconnecting…", bodyFont,
                new Rectangle(inset, y, lineWidth, Scale(20)), Theme.Amber, LineFlags);
    }

    private string FitProjectLabel(Graphics graphics, string label, int width)
    {
        if (TextRenderer.MeasureText(graphics, label, bodyFont, Size.Empty, LineFlags).Width <= width) return label;
        foreach (int start in StringInfo.ParseCombiningCharacters(label))
        {
            if (start == 0) continue;
            string suffix = "…" + label.Substring(start);
            if (TextRenderer.MeasureText(graphics, suffix, bodyFont, Size.Empty, LineFlags).Width <= width) return suffix;
        }
        return "…";
    }

    private void PaintPill(Graphics graphics, Rectangle bounds, Color border)
    {
        var previous = graphics.SmoothingMode;
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        int diameter = Scale(10);
        using (var shape = new GraphicsPath())
        using (var fill = new SolidBrush(Theme.Card))
        using (var pen = new Pen(border, Scale(1)))
        {
            shape.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
            shape.AddArc(bounds.Right - diameter - 1, bounds.Top, diameter, diameter, 270, 90);
            shape.AddArc(bounds.Right - diameter - 1, bounds.Bottom - diameter - 1, diameter, diameter, 0, 90);
            shape.AddArc(bounds.Left, bounds.Bottom - diameter - 1, diameter, diameter, 90, 90);
            shape.CloseFigure();
            graphics.FillPath(fill, shape);
            graphics.DrawPath(pen, shape);
        }
        graphics.SmoothingMode = previous;
    }

    private void PaintConduit(Graphics graphics, Rectangle conduit, Color accent, int center)
    {
        var previous = graphics.SmoothingMode;
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        int start = conduit.Left + Scale(6), tip = conduit.Right - Scale(5), wing = Scale(4);
        using (var pen = new Pen(accent, 1.5f * zoom))
        {
            graphics.DrawLine(pen, start, center, tip, center);
            graphics.DrawLine(pen, tip - wing, center - wing, tip, center);
            graphics.DrawLine(pen, tip - wing, center + wing, tip, center);
        }
        if (!stale)
        {
            int x = start + (int)Math.Round(flowPhase * (tip - wing - start));
            int glow = Scale(9), core = Scale(5);
            FillDot(graphics, Color.FromArgb(100, accent), x - glow / 2, center, glow);
            FillDot(graphics, Theme.Primary, x - core / 2, center, core);
        }
        graphics.SmoothingMode = previous;
    }

    private static void FillDot(Graphics graphics, Color color, int x, int centerY, int size)
    {
        var previous = graphics.SmoothingMode;
        graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using (var brush = new SolidBrush(color)) graphics.FillEllipse(brush, x, centerY - size / 2, size, size);
        graphics.SmoothingMode = previous;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && Interlocked.Exchange(ref disposed, 1) != 0) return;
        if (disposing)
        {
            dimTimer.Dispose();
            fadeTimer.Dispose();
            flowTimer.Dispose();
        }
        base.Dispose(disposing);
        if (disposing)
        {
            windowIcon.Dispose();
            bodyFont.Dispose();
            boldFont.Dispose();
        }
    }
}

internal sealed class TrayMenuColors : ProfessionalColorTable
{
    public override Color ToolStripDropDownBackground { get { return Theme.Card; } }
    public override Color MenuBorder { get { return Theme.Border; } }
    public override Color MenuItemBorder { get { return Theme.Border; } }
    public override Color MenuItemSelected { get { return Theme.Border; } }
    public override Color ImageMarginGradientBegin { get { return Theme.Card; } }
    public override Color ImageMarginGradientMiddle { get { return Theme.Card; } }
    public override Color ImageMarginGradientEnd { get { return Theme.Card; } }
    public override Color CheckBackground { get { return Theme.Blue; } }
    public override Color CheckSelectedBackground { get { return Theme.Blue; } }
    public override Color SeparatorDark { get { return Theme.Border; } }
    public override Color SeparatorLight { get { return Theme.Card; } }
}

internal sealed class HotkeyWindow : NativeWindow, IDisposable
{
    private const int HotkeyId = 1, WmHotkey = 0x0312;
    private const uint ModAlt = 0x0001, ModControl = 0x0002, ModNoRepeat = 0x4000, VkI = 0x49;
    private readonly Action toggleDock;

    internal HotkeyWindow(Action toggleDock)
    {
        this.toggleDock = toggleDock;
        CreateHandle(new CreateParams { Parent = new IntPtr(-3) }); // HWND_MESSAGE
        // A shortcut already registered by another app leaves the tray and HUD controls available.
        Native.RegisterHotKey(Handle, HotkeyId, ModControl | ModAlt | ModNoRepeat, VkI);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WmHotkey && m.WParam == new IntPtr(HotkeyId)) toggleDock();
        else base.WndProc(ref m);
    }

    public void Dispose()
    {
        if (Handle == IntPtr.Zero) return;
        try { Native.UnregisterHotKey(Handle, HotkeyId); }
        finally { DestroyHandle(); }
    }
}

internal sealed class TrayApp : ApplicationContext
{
    private const string Map = "/?view=map&theme=dark";
    private const string Board = "/?view=board&theme=dark";
    private readonly string statePath;
    private readonly NotifyIcon tray;
    private readonly ContextMenuStrip menu;
    private readonly Popup popup;
    private readonly ToolStripMenuItem pin, autoDim, power, restart, mute, stopExit;
    private readonly MiniHud hud;
    private readonly bool interactive;
    private static readonly Keys[] HudMenuMouseButtons = { Keys.LButton, Keys.RButton, Keys.MButton };
    private readonly System.Windows.Forms.Timer tick, signalPoll, menuWatch;
    private readonly HotkeyWindow hotkey;
    private IntPtr menuForeground;
    private readonly EventWaitHandle showSignal;
    private readonly Telemetry telemetry;
    private readonly ServerMonitor monitor;
    private readonly AppSupervisor apps;
    private readonly SynchronizationContext ui;
    private readonly AlertLedger alerts = new AlertLedger();
    private TrayIconImage icon;
    private Color iconTone;
    private TrayPreferences preferences;
    private bool popupBeforeClick;
    private string popupNotice = "";
    private int disposed;

    internal TrayApp(string repo, EventWaitHandle showSignal, bool showIcon = true, Func<Listener> inspect = null)
    {
        this.showSignal = showSignal;
        statePath = Path.Combine(repo, @"runs\phase3a-lab\relaydock-state.json");
        preferences = TrayState.LoadPreferences(statePath);
        interactive = showIcon;
        apps = new AppSupervisor(repo);
        popup = new Popup(ToggleMute, delegate { Open(Map); }, TogglePower,
            delegate { Request(ServerAction.Restart); }, apps, ExitThread);
        ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
        hud = new MiniHud(ToggleHudExpanded, delegate { Open(Map); }, ShowHudMenu, SaveHudPosition, toggleDock: TogglePopup);
        // Catch up on changes that arrived before the HUD had a handle to post to.
        hud.HandleCreated += delegate { OnTelemetryChanged(); };
        hud.Expanded = preferences.HudExpanded;
        hud.AutoDimEnabled = preferences.HudAutoDim;
        if (preferences.HudX.HasValue && preferences.HudY.HasValue)
            hud.PillAnchor = new Point(preferences.HudX.Value, preferences.HudY.Value);
        menu = new ContextMenuStrip { Renderer = new ToolStripProfessionalRenderer(new TrayMenuColors()) };
        menuWatch = new System.Windows.Forms.Timer { Interval = 30 };
        menuWatch.Tick += delegate { DismissHudMenu(); };
        menu.Closed += delegate { menuWatch.Stop(); hud.MenuOpen = false; };
        AddItem("Toggle Apps Dock (Ctrl+Alt+I)", TogglePopup);
        AddItem("Reload Apps", apps.Reload);
        pin = AddItem("Pin Mini-HUD", ToggleHudPinned);
        autoDim = AddItem("Auto-dim after 30s", ToggleHudAutoDim);
        AddItem("Reset Mini-HUD position", ResetHudPosition);
        AddItem("Open Flow Map (Dark)", delegate { Open(Map); });
        AddItem("Open Work Board", delegate { Open(Board); });
        menu.Items.Add(new ToolStripSeparator());
        power = AddItem("Start server :4173", TogglePower);
        restart = AddItem("Restart server", delegate { Request(ServerAction.Restart); });
        menu.Items.Add(new ToolStripSeparator());
        mute = AddItem("Mute alerts", ToggleMute);
        AddItem("Exit tray (keep server)", ExitThread);
        stopExit = AddItem("Stop server & Exit", delegate { Request(ServerAction.StopAndExit); });
        menu.Opening += delegate { UpdateMenu(); };

        tray = new NotifyIcon { ContextMenuStrip = menu };
        tray.MouseDown += delegate(object sender, MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left) popupBeforeClick = popup.WasVisibleOnTrayClick;
        };
        tray.MouseClick += delegate(object sender, MouseEventArgs e)
        {
            if (!ShouldHandleTrayLeftClick(e)) return;
            if (popupBeforeClick) popup.Dismiss(); else ShowPopup();
        };
        tray.MouseDoubleClick += delegate(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            Open(Map);
        };
        tray.BalloonTipClicked += delegate { Open(Map); };

        telemetry = new Telemetry(updated: interactive ? (Action)OnTelemetryChanged : null);
        monitor = new ServerMonitor(repo, telemetry, inspect);
        tick = new System.Windows.Forms.Timer { Interval = 1000 };
        tick.Tick += delegate { Update(); };
        signalPoll = new System.Windows.Forms.Timer { Interval = 150 };
        signalPoll.Tick += delegate { CheckShowSignal(); };
        if (interactive) hotkey = new HotkeyWindow(TogglePopup);
        tray.Visible = showIcon;
        Update();
        CheckShowSignal();
        tick.Start();
        signalPoll.Start();
    }

    internal static bool ShouldHandleTrayLeftClick(MouseEventArgs e)
    {
        return e.Button == MouseButtons.Left;
    }

    private void CheckShowSignal()
    {
        if (showSignal.WaitOne(0)) ShowPopup();
    }

    private ToolStripMenuItem AddItem(string text, Action click)
    {
        var item = new ToolStripMenuItem(text) { ForeColor = Theme.Primary };
        item.Click += delegate { click(); };
        menu.Items.Add(item);
        return item;
    }

    internal void ShowPopup()
    {
        if (!interactive) return;
        apps.RefreshExternalStates();
        RenderPopup();
        popup.ShowPopover(Screen.FromPoint(Cursor.Position).WorkingArea);
    }

    private void TogglePopup()
    {
        if (popup.Visible && !popup.IsClosing) popup.Dismiss(); else ShowPopup();
    }

    private void UpdateMenu()
    {
        var mode = monitor.Reading.Mode;
        bool running = mode == ServerMode.Running;
        power.Text = running ? "Stop server :4173" : "Start server :4173";
        power.Enabled = !monitor.Busy && (running || mode == ServerMode.Off);
        stopExit.Enabled = restart.Enabled = !monitor.Busy && running;
        mute.Checked = preferences.Muted;
        pin.Checked = preferences.HudPinned;
        autoDim.Checked = preferences.HudAutoDim;
    }

    internal bool PopupVisible { get { return popup.Visible; } }
    internal bool HudVisible { get { return hud.Visible; } }

    private void OnTelemetryChanged()
    {
        if (!interactive || Volatile.Read(ref disposed) != 0 || hud.IsDisposed || !hud.IsHandleCreated) return;
        try
        {
            hud.BeginInvoke((Action)delegate
            {
                if (disposed == 0) SyncHud();
            });
        }
        catch (InvalidOperationException) { } // Includes ObjectDisposedException if teardown races BeginInvoke.
    }

    private void SyncHud()
    {
        // Headless runs (self-test teardown) must never put a window on screen.
        if (!interactive || !preferences.HudPinned)
        {
            hud.Hide();
            return;
        }
        var reading = monitor.Reading;
        var observed = reading.Mode == ServerMode.Running ? telemetry.Reading : default(TelemetryReading);
        int openApps = (reading.Mode == ServerMode.Running ? 1 : 0) + apps.Readings.Count(app => app.IsOn);
        hud.Render(reading.Mode, observed, DateTimeOffset.UtcNow, alerts.HasWatchdog && observed.Snapshot != null, openApps);
        hud.Place(hud.CurrentWork());
        if (!hud.Visible) hud.Show();
    }

    private void ToggleHudPinned()
    {
        var next = preferences.Copy();
        next.HudPinned = !next.HudPinned;
        SaveHud(next);
    }

    private void ToggleHudExpanded()
    {
        var next = preferences.Copy();
        next.HudExpanded = !next.HudExpanded;
        hud.Expanded = next.HudExpanded;
        hud.Wake();
        SaveHud(next);
    }

    private void ToggleHudAutoDim()
    {
        var next = preferences.Copy();
        next.HudAutoDim = !next.HudAutoDim;
        SaveHud(next);
    }

    private void ResetHudPosition()
    {
        hud.PillAnchor = null;
        var next = preferences.Copy();
        next.HudX = null;
        next.HudY = null;
        next.HudPinned = true;
        SaveHud(next);
    }

    private void SaveHudPosition()
    {
        var next = preferences.Copy();
        next.HudX = hud.PillAnchor.Value.X;
        next.HudY = hud.PillAnchor.Value.Y;
        SaveHud(next);
    }

    private void SaveHud(TrayPreferences next)
    {
        // The HUD follows the user's action even when it cannot be persisted.
        preferences = next;
        hud.AutoDimEnabled = next.HudAutoDim;
        try
        {
            TrayState.Write(statePath, next);
            popupNotice = "";
        }
        catch (IOException) { popupNotice = "Could not save Mini-HUD settings."; }
        catch (UnauthorizedAccessException) { popupNotice = "Could not save Mini-HUD settings."; }
        SyncHud();
        if (popup.Visible) RenderPopup();
        UpdateMenu();
    }

    private void ShowHudMenu()
    {
        hud.Wake();
        menuForeground = Native.GetForegroundWindow();
        menu.Show(Cursor.Position);
        if (!menu.Visible) return;
        hud.MenuOpen = true;
        FlushHudMenuInput(Native.GetAsyncKeyState);
        menuWatch.Start();
    }

    internal static void FlushHudMenuInput(Func<int, short> keyState)
    {
        foreach (Keys button in HudMenuMouseButtons) keyState((int)button);
        keyState((int)Keys.Escape);
    }

    // The HUD never activates this app, so WinForms may not see outside clicks and would leave the menu open.
    private void DismissHudMenu()
    {
        if (!menu.Visible)
        {
            menuWatch.Stop();
            return;
        }
        if (HudMenuInputDismisses(Native.GetAsyncKeyState, !menu.Bounds.Contains(Cursor.Position)) ||
            Native.GetForegroundWindow() != menuForeground)
        {
            menu.Close();
        }
    }

    internal static bool HudMenuInputDismisses(Func<int, short> keyState, bool cursorOutside)
    {
        // Consume clicks while inside the menu too, so they cannot dismiss it on a later tick.
        bool mousePressed = false;
        foreach (Keys button in HudMenuMouseButtons) mousePressed |= (keyState((int)button) & 0x8001) != 0;
        return (keyState((int)Keys.Escape) & 0x8001) != 0 || (cursorOutside && mousePressed);
    }

    private void Update()
    {
        if (monitor.ExitRequested) { ExitThread(); return; }
        var reading = monitor.Reading;
        var observed = reading.Mode == ServerMode.Running ? telemetry.Reading : default(TelemetryReading);
        var snapshot = observed.Snapshot;
        int count = snapshot == null ? 0 : snapshot.ActiveWorkers;
        var messages = alerts.Update(snapshot, reading.Mode, reading.UnexpectedStops, DateTimeOffset.UtcNow,
            preferences.Muted, observed.IsStale);
        if (alerts.FreshWatchdog) hud.Wake();
        bool watchdog = alerts.HasWatchdog && snapshot != null;
        Color tone = watchdog || reading.Mode == ServerMode.Starting ? Theme.Amber :
            reading.Mode == ServerMode.Running ? Theme.Green : Theme.Slate;
        if (icon == null || iconTone != tone)
        {
            int size = SystemInformation.SmallIconSize.Width > 16 ? 32 : 16;
            var next = new TrayIconImage(tone, size);
            try { tray.Icon = next.Icon; }
            catch { next.Dispose(); throw; }
            if (icon != null) icon.Dispose();
            icon = next;
            iconTone = tone;
        }
        string tooltip = Theme.Tooltip(reading.Mode, count, watchdog);
        if (tray.Text != tooltip) tray.Text = tooltip;
        if (messages.Count > 0 && tray.Visible)
            tray.ShowBalloonTip(4500, AppBrand.OfficeName, string.Join(Environment.NewLine, messages), ToolTipIcon.Warning);

        bool dockOpen = popup.Visible && !popup.IsClosing;
        if (dockOpen || (interactive && preferences.HudPinned)) apps.RefreshExternalStates();
        SyncHud();
        monitor.LogsVisible = dockOpen && popup.ActiveTab == PopupTab.Logs;
        if (dockOpen) RenderPopup();
    }

    private void RenderPopup()
    {
        var reading = monitor.Reading;
        var observed = reading.Mode == ServerMode.Running ? telemetry.Reading : default(TelemetryReading);
        var display = popupNotice.Length == 0 ? reading : new ServerReading(reading.Mode, reading.UnexpectedStops, popupNotice);
        popup.Render(display, observed, DateTimeOffset.UtcNow, preferences.Muted, monitor.Busy, monitor.Log);
    }

    internal void Request(ServerAction action)
    {
        popupNotice = "";
        monitor.Request(action);
        if (popup.Visible) RenderPopup();
    }

    private void TogglePower()
    {
        var mode = monitor.Reading.Mode;
        if (mode == ServerMode.Running) Request(ServerAction.Stop);
        else if (mode == ServerMode.Off) Request(ServerAction.Start);
    }

    private void ToggleMute()
    {
        var next = preferences.Copy();
        next.Muted = !next.Muted;
        preferences = next;
        try
        {
            TrayState.Write(statePath, next);
            popupNotice = "";
        }
        catch (IOException) { popupNotice = "Could not save alert settings."; }
        catch (UnauthorizedAccessException) { popupNotice = "Could not save alert settings."; }
        if (popup.Visible) RenderPopup();
        UpdateMenu();
    }

    private void Open(string page)
    {
        ThreadPool.QueueUserWorkItem(delegate
        {
            if (Volatile.Read(ref disposed) != 0) return;
            var mode = monitor.Inspect().Mode;
            try
            {
                ui.Post(delegate
                {
                    if (disposed == 0) OpenWhenRunning(mode, delegate { OpenBrowser(page); }, ShowPopup);
                }, null);
            }
            catch (InvalidOperationException) { }
        });
    }

    internal static void OpenWhenRunning(ServerMode mode, Action openBrowser, Action showPopup)
    {
        if (mode == ServerMode.Running) openBrowser();
        else showPopup();
    }

    private void OpenBrowser(string page)
    {
        popup.Dismiss();
        try
        {
            using (Process.Start(new ProcessStartInfo(Telemetry.BaseUrl + page) { UseShellExecute = true })) { }
        }
        catch (System.ComponentModel.Win32Exception)
        {
            popupNotice = "Could not open the browser.";
            ShowPopup();
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && Interlocked.Exchange(ref disposed, 1) != 0) return;
        if (disposing)
        {
            tick.Dispose();
            signalPoll.Dispose();
            if (hotkey != null) hotkey.Dispose();
            tray.Visible = false;
            tray.Icon = null;
            tray.Dispose();
            if (icon != null) icon.Dispose();
            hud.Dispose();
            menu.Dispose();
            menuWatch.Dispose();
            popup.Dispose();
            apps.Dispose();
            monitor.Dispose();
            telemetry.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal static class SelfTest
{
    internal static int Run()
    {
        if (!Console.IsOutputRedirected) Native.AttachConsole(uint.MaxValue);
        var serializer = Json.Serializer();
        var passed = new List<string>();
        try
        {
            var now = new DateTimeOffset(2026, 12, 3, 8, 5, 0, TimeSpan.Zero);
            const string payload = @"{
              ""observedAt"":""2026-12-03T08:05:00Z"",
              ""catalog"":[{""id"":""lab"",""name"":""Lab test"",""brain"":""Ignore"",""root"":""C:\\private""}],
              ""projects"":{
                ""izu"":{""sharedBrain"":{""status"":""open"",""gates"":[""One"",""Two""]},""roles"":{
                  ""neon"":{""active"":true,""startedAt"":""2026-12-03T07:45:00Z"",""focus"":""Coordinating""},
                  ""claude"":{""active"":true,""model"":""claude-sonnet-5-5"",""startedAt"":""2026-12-03T08:01:00Z""},
                  ""codex"":{""active"":false,""workers"":1,""startedAt"":""2026-12-03T08:01:00Z"",""activity"":""Verifying""}
                }, ""delegations"":[
                  {""id"":""same"",""target"":""sol"",""state"":""running"",""startedAt"":""2026-12-03T08:01:00Z""},
                  {""id"":""running"",""target"":""secret"",""state"":""running"",""startedAt"":""2026-12-03T08:00:00Z"",""label"":""C:\\private\\token""},
                  {""id"":""done"",""target"":""sol"",""state"":""ended"",""startedAt"":""2026-12-03T07:50:00Z""}
                ]},
                ""lab"":{""claude"":{""active"":false},""delegations"":[],""sharedBrain"":{""gates"":null},""roles"":{
                  ""claude"":{""active"":true,""model"":""claude-opus-5-5"",""startedAt"":""2026-12-03T08:02:00Z""},
                  ""extras"":[
                    {""id"":""luna"",""name"":""Codex · Luna"",""active"":true,""startedAt"":""2026-12-03T08:00:00Z"",""focus"":""Editing code""},
                    {""id"":""unsafe"",""name"":""sk-fake-secret"",""active"":true,""focus"":""C:\\private""}
                  ]
                }}
              }
            }";
            var snapshot = Snapshot.Parse(payload, serializer);
            Check(snapshot.Projects == 2 && snapshot.Gates == 2 && snapshot.Agents.Count == 7, "snapshot totals");
            Check(snapshot.Agents.Any(row => row.Label == "Antigravity · Neon" && row.Focus == "Coordinating"), "Neon focus");
            Check(snapshot.Agents.Any(row => row.Label == "Claude · Sonnet" && row.Project == "RelayDock"), "Sonnet role");
            Check(snapshot.Agents.Any(row => row.Label == "Claude · Opus" && row.Project == "Lab test"), "Opus catalog");
            Check(snapshot.Agents.Count(row => row.Label == "Codex · Sol" && row.Focus == "Verifying") == 1, "Codex worker folding");
            Check(snapshot.Agents.Any(row => row.Label == "Codex · Luna" && row.Focus == "Editing code"), "extra role");
            Check(snapshot.Agents.Any(row => row.Label == "External agent" && row.Focus == "Working" && row.Elapsed(now) == -1)
                && snapshot.Agents.Any(row => row.Role == "delegation" && row.Label == "Dispatched agent" &&
                    row.Focus == "Executing dispatched task"), "redacted metadata");
            passed.Add("snapshot");

            CheckCatalogReplacement(serializer);
            passed.Add("catalog-replacement");

            CheckCanonicalLanes(serializer);
            passed.Add("lanes");

            CheckParallelWorkers(serializer, now);
            passed.Add("parallel-workers");

            CheckHudAgentLabels(now);
            passed.Add("hud-agent-labels");

            var ledger = new AlertLedger();
            Check(ledger.Update(snapshot, ServerMode.Running, 0, now.AddSeconds(-1), false).Count == 0, "watchdog before threshold");
            Check(ledger.Update(snapshot, ServerMode.Running, 0, now, false).Single() ==
                "2 agents running over 5 minutes. Click to open RelayDock.", "watchdog at threshold");
            Check(ledger.Update(snapshot, ServerMode.Running, 0, now, false).Count == 0, "watchdog deduplication");
            ledger.Update(null, ServerMode.Running, 0, now, false);
            ledger.Update(null, ServerMode.Off, 0, now, false);
            Check(ledger.Update(snapshot, ServerMode.Running, 0, now, false).Count == 0, "watchdog after telemetry loss");
            ledger.Update(Snapshot.Parse("{\"projects\":{}}", serializer), ServerMode.Running, 0, now, false);
            Check(ledger.Update(snapshot, ServerMode.Running, 0, now, false).Count == 1, "watchdog rearmed");
            CheckUnverifiedWatchdog(now, serializer);
            var privateProject = Snapshot.Parse(@"{""catalog"":[{""id"":""fixture"",""name"":""Private Project""}],
                ""projects"":{""fixture"":{""claude"":{""active"":false},""delegations"":[],
                    ""roles"":{""codex"":{""active"":true,""startedAt"":""2026-12-03T08:00:00Z""}}}}}", serializer);
            Check(privateProject.Agents.Single().Project == "Private Project" &&
                new AlertLedger().Update(privateProject, ServerMode.Running, 0, now, false).Single() ==
                    "An agent has been running over 5 minutes. Click to open RelayDock.", "fixed OS notification text");
            Check(new AlertLedger().Update(snapshot, ServerMode.Occupied, 1, now, true).Count == 0, "mute");
            var mutedLedger = new AlertLedger();
            var mutedSnapshot = Snapshot.Parse("{\"projects\":{}}", serializer);
            mutedSnapshot.Agents.Add(new AgentRow("first", "Fixture", "Sol", "Working", "codex", now.AddSeconds(-300)));
            Check(mutedLedger.Update(mutedSnapshot, ServerMode.Running, 0, now.AddSeconds(-1), true).Count == 0 &&
                !mutedLedger.FreshWatchdog, "muted watchdog before threshold");
            Check(mutedLedger.Update(mutedSnapshot, ServerMode.Running, 0, now, true).Count == 0 &&
                mutedLedger.FreshWatchdog, "muted watchdog wakes HUD at threshold");
            Check(mutedLedger.Update(mutedSnapshot, ServerMode.Running, 0, now, true).Count == 0 &&
                !mutedLedger.FreshWatchdog, "muted watchdog wakes HUD once per lane");
            mutedSnapshot.Agents.Add(new AgentRow("second", "Fixture", "Sonnet", "Working", "claude", now.AddSeconds(-300)));
            Check(mutedLedger.Update(mutedSnapshot, ServerMode.Running, 0, now, true, stale: true).Count == 0 &&
                !mutedLedger.FreshWatchdog, "stale telemetry cannot wake HUD");
            Check(mutedLedger.Update(mutedSnapshot, ServerMode.Running, 0, now, true).Count == 0 &&
                mutedLedger.FreshWatchdog, "another muted watchdog wakes HUD");
            mutedLedger.Update(null, ServerMode.Running, 0, now, true);
            Check(!mutedLedger.FreshWatchdog, "missing telemetry resets the fresh watchdog signal");
            var conflicts = new AlertLedger();
            Check(conflicts.Update(null, ServerMode.Occupied, 0, now, false).Single() == "Port 4173 is busy.", "occupied alert");
            Check(conflicts.Update(null, ServerMode.Occupied, 0, now, false).Count == 0, "occupied deduplication");
            Check(conflicts.Update(null, ServerMode.Off, 1, now, false).Single() ==
                "RelayDock server stopped unexpectedly.", "unexpected stop");
            Check(conflicts.Update(null, ServerMode.Off, 1, now, false).Count == 0, "stop deduplication");
            passed.Add("alerts");

            Check(Popup.ElapsedText(300) == "05m 00s" && Popup.ElapsedText(-1) == "—", "elapsed text");
            Check(Theme.Tooltip(ServerMode.Running, 2, true) == "RelayDock — Running · :4173 · 2 active · 5m+", "tooltip text");
            foreach (ServerMode mode in Enum.GetValues(typeof(ServerMode)))
                Check(Theme.Tooltip(mode, int.MaxValue, true).Length <= 63, "tooltip length");
            passed.Add("tooltip");

            foreach (Color tone in new[] { Theme.Slate, Theme.Green, Theme.Blue, Theme.Amber, Theme.Red })
                foreach (int size in new[] { 16, 32 })
                    using (var image = new TrayIconImage(tone, size))
                        Check(image.Icon.Width == size && image.Icon.Height == size, "icon dimensions");
            passed.Add("icons");

            string stateDir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "relaydock-state-test-" + Guid.NewGuid().ToString("N"));
            string state = Path.Combine(stateDir, "state.json");
            try
            {
                Check(!Directory.Exists(stateDir) && !TrayState.Read(state), "missing state and parent directory");
                TrayState.Write(state, true);
                Check(TrayState.Read(state), "mute saved in a new parent directory");
                TrayState.Write(state, false);
                Check(!TrayState.Read(state) && !File.Exists(state + ".tmp"), "unmute saved");
                File.WriteAllText(state, "{");
                Check(!TrayState.Read(state), "invalid state");
            }
            finally
            {
                if (File.Exists(state)) File.Delete(state);
                if (Directory.Exists(stateDir)) Directory.Delete(stateDir);
            }
            passed.Add("state");

            const string expectedVite = @"C:\Lab Space\runs\phase3a-lab\app\node_modules\vite\bin\vite.js";
            const string command = @"""C:\Program Files\nodejs\node.exe"" ""C:\Lab Space\runs\phase3a-lab\app\node_modules\.bin\..\vite\bin\vite.js"" --host 127.0.0.1 --port 4173 --strictPort";
            Check(Listener.IsViteCommand("node.exe", command, expectedVite), "owned Vite command");
            Check(!Listener.IsViteCommand("other.exe", command, expectedVite)
                && !Listener.IsViteCommand("node.exe", command.Replace("4173", "41730"), expectedVite)
                && !Listener.IsViteCommand("node.exe", command.Replace("Lab Space", "Other Lab"), expectedVite)
                && !Listener.IsViteCommand("node.exe", command + " --port 9000", expectedVite)
                && !Listener.IsViteCommand("node.exe", @"node.exe C:\other.js " + command.Substring(command.IndexOf(" \"C:\\Lab")), expectedVite),
                "foreign commands");
            Check(Listener.IsFullyQualifiedWindowsPath(expectedVite) && Listener.IsFullyQualifiedWindowsPath("G:/lab/vite.js") &&
                Listener.IsFullyQualifiedWindowsPath(@"\\server\share") && !Listener.IsFullyQualifiedWindowsPath(@"\\server") &&
                !Listener.IsFullyQualifiedWindowsPath(@"\\?\G:\lab\vite.js"), "fully qualified Windows paths");
            foreach (string relativeVite in new[] {
                @"\Workspaces\RelayDock\runs\phase3a-lab\app\node_modules\vite\bin\vite.js",
                @"G:runs\phase3a-lab\app\node_modules\vite\bin\vite.js" })
            {
                Check(!Listener.IsViteCommand("node.exe", "node.exe \"" + relativeVite + "\" --port 4173",
                    Path.GetFullPath(relativeVite)), "reject drive-relative Vite path");
            }
            passed.Add("server-identity");

            CheckTransport();
            passed.Add("transport");

            CheckStaleTelemetry(now);
            passed.Add("stale-20s");

            CheckFixture(passed);
            CheckBrowserGuard();
            passed.Add("browser-guard");

            CheckTrayPalette();
            passed.Add("tray-palette");

            CheckMiniHud(now, serializer);
            passed.Add("mini-hud");

            CheckAppRegistry(serializer);
            passed.Add("app-registry");

            CheckLocalAiPresets(serializer);
            passed.Add("local-ai-presets");

            CheckAppJob();
            passed.Add("app-job");

            CheckMetrics();
            passed.Add("metrics");

            CheckGlassPopup();
            passed.Add("glass-popup");

            Console.WriteLine(serializer.Serialize(new { result = "PASS", checks = passed }));
            return 0;
        }
        catch (Exception ex)
        {
            Console.WriteLine(serializer.Serialize(new { result = "FAIL", checks = passed, error = ex.Message }));
            return 1;
        }
    }

    private static void Check(bool success, string check)
    {
        if (!success) throw new InvalidOperationException(check);
    }

    private static Dictionary<string, object> LaneFixture(string id, string name, string kind = "external",
        string provider = "external", string status = "running")
    {
        string role;
        switch (kind)
        {
            case "core": role = id == "neon" ? "Coordinator" : id == "claude" ? "Lead Coder" : "Backend & Audit"; break;
            case "parallel": role = "Parallel lane"; break;
            case "model": role = "Dynamic model"; break;
            case "ide": role = "IDE Agent"; break;
            default: role = "External agent"; break;
        }
        return new Dictionary<string, object>
        {
            { "id", id }, { "name", name }, { "kind", kind }, { "provider", provider },
            { "role", role }, { "short", "Agent" }, { "status", status }, { "active", status == "running" }
        };
    }

    private static void CheckParallelWorkers(JavaScriptSerializer serializer, DateTimeOffset now)
    {
        var hydrogen = LaneFixture("model-gemini-4-hydrogen-high", "Hydrogen 4 (High)", "model", "antigravity");
        hydrogen["workers"] = 5;
        hydrogen["startedAt"] = now.AddMinutes(-6).ToString("o", CultureInfo.InvariantCulture);
        var solHigh = LaneFixture("model-gpt-6-2-sol-high", "Sol 6.2 (High)", "model", "codex");
        solHigh["workers"] = 2;
        solHigh["effort"] = "HIGH";
        var solMedium = LaneFixture("model-gpt-6-2-sol-medium", "Sol 6.2 (Medium)", "model", "codex");
        solMedium["effort"] = "medium";
        var lunaHigh = LaneFixture("model-gpt-6-luna-high", "Luna 6 (High)", "model", "codex");
        lunaHigh["effort"] = "high";
        var lunaMax = LaneFixture("model-gpt-6-luna-max", "Luna 6 (Max)", "model", "codex");
        lunaMax["effort"] = "max";
        var astra = LaneFixture("model-gpt-6-2-astra", "Astra 6.2", "model", "codex");
        var sonnet = LaneFixture("claude", "Claude · Sonnet (High)", "core", "claude");
        sonnet["workers"] = 2;
        sonnet["effort"] = "high";
        var opusLow = LaneFixture("model-claude-opus-low", "Claude · Opus (Low)", "model", "claude");
        opusLow["workers"] = 2;
        opusLow["effort"] = "low";
        var opusMedium = LaneFixture("model-claude-opus-medium", "Claude · Opus (Medium)", "model", "claude");
        opusMedium["effort"] = "medium";
        var cursor = LaneFixture("cursor", "Cursor · Agent", "ide", "cursor");
        cursor["short"] = "Cursor";
        cursor["workers"] = 3;
        var deepseek = LaneFixture("deepseek", "DeepSeek", "external", "external");
        deepseek["workers"] = 2;
        var cursorModel = LaneFixture("model-cursor-fixture", "Cursor model", "model", "cursor");
        cursorModel["effort"] = "xlow";
        var ignored = LaneFixture("quiet-lane", "Quiet", status: "quiet");
        ignored["workers"] = 999;
        var input = new { projects = new {
            alpha = new { lanes = new[] { hydrogen, solHigh, solMedium, lunaHigh, lunaMax, astra, sonnet, opusLow, opusMedium, cursor, deepseek } },
            beta = new { lanes = new[] { solMedium, cursorModel } },
            gamma = new { lanes = new[] { lunaMax, opusMedium } },
            delta = new { lanes = new[] { astra, ignored } }
        } };
        var snapshot = Snapshot.Parse(serializer.Serialize(input), serializer);
        Check(snapshot.Projects == 4 && snapshot.Agents.Count == 16 && snapshot.ActiveWorkers == 26, "parallel worker totals across four projects");
        var row = snapshot.Agents.Single(agent => agent.Role == "model-gemini-4-hydrogen-high");
        Check(row.Workers == 5 && row.DisplayLabel == "Hydrogen 4 (High) ×5", "parallel lane display label");
        Check(snapshot.Agents.Single(agent => agent.Role == "model-gpt-6-2-sol-high").Effort == "high" &&
            snapshot.Agents.Single(agent => agent.Role == "model-claude-opus-low").Effort == "low" &&
            snapshot.Agents.Single(agent => agent.Role == "model-cursor-fixture").Effort == "xlow", "model effort readback");
        Check(MiniHud.FormatPillSummary(ServerMode.Running, new TelemetryReading(snapshot, false), now).StartsWith("26 active · "), "HUD active worker total");
        Check(Theme.Tooltip(ServerMode.Running, snapshot.ActiveWorkers, false).Contains("26 active"), "tooltip active worker total");

        var ledger = new AlertLedger();
        ledger.Update(snapshot, ServerMode.Running, 0, now, false);
        hydrogen["workers"] = 3;
        var scaled = Snapshot.Parse(serializer.Serialize(input), serializer);
        Check(scaled.ActiveWorkers == 24 && scaled.Agents.Single(agent => agent.Role == row.Role).Key == row.Key &&
            ledger.Update(scaled, ServerMode.Running, 0, now, false).Count == 0, "worker scaling keeps the watchdog identity");
        hydrogen["workers"] = 1000;
        hydrogen["effort"] = "invalid";
        deepseek["workers"] = 0;
        var bounded = Snapshot.Parse(serializer.Serialize(input), serializer);
        Check(bounded.Agents.Single(agent => agent.Role == row.Role).Workers == 999 &&
            bounded.Agents.Single(agent => agent.Role == row.Role).Effort == null &&
            bounded.Agents.Single(agent => agent.Role == "deepseek").Workers == 1, "worker clamp and invalid effort");
    }

    private static void CheckHudAgentLabels(DateTimeOffset now)
    {
        var hydrogen = new AgentRow("hydrogen", "Fixture", "Hydrogen 4 (High)", "Working", "model-gemini-4-hydrogen-high", now, 5, "high");
        var sonnet = new AgentRow("sonnet", "Fixture", "Claude · Sonnet (High)", "Working", "claude", now, 5, "high");
        var singleSonnet = new AgentRow("single", "Fixture", sonnet.Label, sonnet.Focus, sonnet.Role, now, 1, "high");
        Check(MiniHud.FormatAgentLabel(hydrogen, false) == "Hydrogen 4 (High) ×5" &&
            MiniHud.FormatAgentLabel(sonnet, false) == "Sonnet (High) ×5", "expanded HUD keeps effort and worker count");
        Check(MiniHud.FormatAgentLabel(hydrogen, true) == "Hydrogen 4 ×5" &&
            MiniHud.FormatAgentLabel(sonnet, true) == "Sonnet ×5" &&
            MiniHud.FormatAgentLabel(singleSonnet, true) == "Sonnet (High)", "compact HUD removes effort only when needed");
    }

    private static void CheckCatalogReplacement(JavaScriptSerializer serializer)
    {
        const string projects = @"""projects"":{
            ""room"":{""claude"":{""active"":false},""delegations"":[],""roles"":{""claude"":{""active"":true}}},
            ""izu"":{""claude"":{""active"":false},""delegations"":[],
                ""roles"":{""claude"":{""active"":true}},""sharedBrain"":{""gates"":[""Outside catalog""]}},
            ""lab"":{""claude"":{""active"":false},""delegations"":[],""roles"":{""claude"":{""active"":true}}},
            ""nodata"":null,
            ""unassigned"":{},
            ""constructor"":{},
            ""Bad Id"":{}
        }";
        const string catalog = @"""catalog"":[{""id"":""room"",""name"":""Custom Room""},{""id"":""lab"",""name"":""Lab test""}],";
        Func<string, Snapshot> replace = entries => Snapshot.Parse(
            @"{""replaceCatalog"":true,""catalog"":" + entries + "," + projects + "}", serializer);
        var replaced = Snapshot.Parse(@"{""replaceCatalog"":true," + catalog + projects + "}", serializer);
        Check(replaced.Projects == 2 && replaced.Gates == 0 &&
            replaced.Agents.Select(row => row.Project).SequenceEqual(new[] { "Lab test", "Custom Room" }),
            "replacement only includes projects from the validated catalog");

        bool malformedClosed = false;
        try
        {
            Snapshot.Parse(@"{""replaceCatalog"":true,""catalog"":[{""id"":""room"",""name"":""Custom Room""}],
                ""projects"":{""room"":{}}}", serializer);
        }
        catch (FormatException error) { malformedClosed = error.Message == "Empty replacement catalog."; }
        Check(malformedClosed, "replacement fails closed for an empty watch project");

        foreach (string flag in new[] { "", @"""replaceCatalog"":false,", @"""replaceCatalog"":""true""," })
        {
            var appended = Snapshot.Parse("{" + flag + catalog + projects + "}", serializer);
            Check(appended.Agents.Select(row => row.Project).SequenceEqual(new[] { "RelayDock", "Lab test", "Custom Room" }),
                "an additive catalog supplies project names alongside the fallback");
        }
        foreach (string id in new[] { "relay", "izu" })
        {
            string project = @"""projects"":{""" + id + @""":{""claude"":{""active"":false},""delegations"":[],
                ""roles"":{""claude"":{""active"":true}}}}";
            Check(Snapshot.Parse("{" + project + "}", serializer).Agents.Single().Project == "RelayDock",
                "project ID falls back to RelayDock");
            string named = @"{""catalog"":[{""id"":""" + id + @""",""name"":""Workspace Demo""}]," + project + "}";
            Check(Snapshot.Parse(named, serializer).Agents.Single().Project == "Workspace Demo",
                "a validated catalog name takes precedence over RelayDock");
        }
        foreach (string entries in new[] { "[]", "[null]", "[{}]", @"[{""id"":""missing"",""name"":""Missing""}]",
            @"[{""id"":""nodata"",""name"":""Missing""},{""id"":""unassigned"",""name"":""Reserved""},
              {""id"":""constructor"",""name"":""Prototype""},{""id"":""Bad Id"",""name"":""Invalid Id""}]",
            @"[{""id"":""lab"",""name"":""Bad+Name""},{""id"":""room"",""name"":""Bad Brain"",""brain"":null}]",
            "[" + string.Join(",", Enumerable.Repeat("null", 12)) + @",{""id"":""room"",""name"":""Over Limit""}]" })
        {
            bool closed = false;
            try { replace(entries); }
            catch (FormatException error) { closed = error.Message == "Empty replacement catalog."; }
            Check(closed, "replacement fails closed when no valid entries remain");
        }

        foreach (string secret in new[] { "pk-synthetic", "rk-synthetic", "sk-synthetic", "ghp_synthetic", "gho_synthetic",
            "ghu_synthetic", "ghs_synthetic", "ghr_synthetic", "github_pat_synthetic", "glpat-synthetic", "npm_synthetic",
            "xoxa-synthetic", "xoxb-synthetic", "xoxp-synthetic", "xoxr-synthetic", "xoxs-synthetic",
            "AKIA0123456789AB", "ASIA0123456789AB", "AIDA0123456789AB", "AROA0123456789AB" })
        {
            foreach (string name in new[] { secret, "Room (." + secret + ".)" })
            {
                string entries = @"[{""id"":""room"",""name"":""Custom Room""},{""id"":""lab"",""name"":""" + name + @"""}]";
                var filtered = replace(entries);
                Check(filtered.Projects == 1 && filtered.Agents.Single().Project == "Custom Room",
                    "secret-shaped catalog names are dropped in replacement mode");
                var additive = Snapshot.Parse(@"{""catalog"":" + entries + "," + projects + "}", serializer);
                Check(additive.Agents.Select(row => row.Project).SequenceEqual(new[] { "RelayDock", "lab", "Custom Room" }),
                    "secret-shaped catalog names are dropped in additive mode");
            }
        }

        var duplicate = replace(@"[{""id"":""lab"",""name"":""Cafe\u0301""},{""id"":""lab"",""name"":""Duplicate""}]");
        Check(duplicate.Projects == 1 && duplicate.Agents.Single().Project == "Café", "first valid catalog name wins and is normalized");
    }

    private static void CheckCanonicalLanes(JavaScriptSerializer serializer)
    {
        const string start = "2026-12-03T08:00:00Z";
        var cursor = LaneFixture("cursor", "Cursor · Agent", "ide", "cursor");
        cursor["short"] = "Cursor";
        cursor["startedAt"] = start;
        var blockedCursor = new Dictionary<string, object>(cursor);
        blockedCursor["status"] = "unknown";
        blockedCursor["active"] = false;
        blockedCursor["partial"] = true;
        var cursorSnapshot = Snapshot.Parse(serializer.Serialize(new {
            catalog = new[] { new { id = "lab", name = "Synthèse".Normalize(NormalizationForm.FormD) } },
            projects = new {
                lab = new { claude = new { active = false }, delegations = new object[0], lanes = new[] { cursor } },
                room = new { lanes = new[] { blockedCursor } }
            }
        }), serializer);
        Check(cursorSnapshot.Agents.Count == 1 && cursorSnapshot.Agents[0].Role == "cursor" &&
            cursorSnapshot.Agents[0].Project == "Synthèse" &&
            cursorSnapshot.Agents[0].Label == "Cursor · Agent" && cursorSnapshot.Agents[0].Started == DateTimeOffset.Parse(start) &&
            cursorSnapshot.PartialLanes == 1, "canonical Cursor running lane, NFC catalog and partial health");
        var agyModel = LaneFixture("model-gemini-4-hydrogen-xhigh", "Hydrogen 4 (XHigh)", "model", "antigravity");
        agyModel["short"] = "Hydrogen";
        agyModel["startedAt"] = start;
        var spoofedModel = LaneFixture("model-gemini-4-spoof", "Spoofed", "model", "claude");
        var spoofedExternal = LaneFixture("external-agy", "Spoofed External", "external", "antigravity");
        var agySnapshot = Snapshot.Parse(serializer.Serialize(new { projects = new {
            fixture = new { lanes = new[] { agyModel, spoofedModel, spoofedExternal } }
        } }), serializer);
        Check(agySnapshot.Agents.Count == 1 && agySnapshot.Agents[0].Role == "model-gemini-4-hydrogen-xhigh" &&
            agySnapshot.Agents[0].Label == "Hydrogen 4 (XHigh)" && agySnapshot.Agents[0].Started == DateTimeOffset.Parse(start),
            "canonical antigravity model lane accepted and spoofed providers rejected");
        var neon = LaneFixture("neon", "Antigravity · Neon", "core", "antigravity");
        neon["activity"] = "Coordinating";
        var claude = LaneFixture("claude", "Claude · Opus", "core", "claude");
        claude["short"] = "Opus";
        var codex = LaneFixture("codex", "Codex · gpt-6.2-sol", "core", "codex");
        codex["activity"] = "Auditing";
        codex["startedAt"] = start;
        var parallel = LaneFixture("codex-slot-2", "Codex · Sol 2", "parallel", "codex");
        parallel["startedAt"] = start;
        parallel["activity"] = "C:\\private";
        parallel["focus"] = "Reading code";
        var model = LaneFixture("model-gpt-6-2-astra", "Codex · gpt-6.2-astra", "model", "codex");
        model["partial"] = true;
        var external = LaneFixture("synthesis", "Synthèse".Normalize(NormalizationForm.FormD));
        external["short"] = "Synthèse".Normalize(NormalizationForm.FormD);
        external["activity"] = "Editing code";
        external["focus"] = "Auditing";
        var recent = LaneFixture("short-run", "Short run", status: "recent");
        recent["workers"] = 3;
        var unknown = LaneFixture("partially-unknown", "Partially unknown", status: "unknown");
        unknown["partial"] = true;
        var quiet = LaneFixture("quiet-lane", "Quiet lane", status: "quiet");
        quiet["partial"] = true;
        var mismatch = LaneFixture("active-mismatch", "Active mismatch", status: "recent");
        mismatch["active"] = true;
        var wrongType = LaneFixture("active-string", "Active string");
        wrongType["active"] = "true";
        var prototype = LaneFixture("bad-property", "Bad property");
        prototype["__proto__"] = true;
        var wrongRole = LaneFixture("wrong-role", "Wrong role");
        wrongRole["role"] = "Lead Coder";
        var missingRole = LaneFixture("synthesis", "Missing role");
        missingRole.Remove("role");
        var missingShort = LaneFixture("last-slot", "Missing short");
        missingShort.Remove("short");
        var wrongShort = LaneFixture("wrong-short", "Wrong short");
        wrongShort["short"] = new string('s', 17);

        var legacy = new { claude = new { active = true, model = "opus" } };
        var catalog = new[] { new { id = "lab", name = "Test project" } };
        var canonical = new
        {
            claude = new { active = false },
            roles = legacy,
            lanes = new object[] {
                null, 1, "lane", new object[0], prototype, mismatch, wrongType, wrongRole, missingRole, missingShort, wrongShort,
                LaneFixture("constructor", "Prototype id"), LaneFixture("prototype", "Prototype id"),
                LaneFixture("__proto__", "Prototype id"), LaneFixture("bad ID", "Bad id"),
                LaneFixture("secret-lane", "Lane (.rk-fixture.)"), LaneFixture("path-lane", "C:\\private"),
                LaneFixture("wrong-kind", "Wrong kind", "worker"), LaneFixture("wrong-status", "Wrong status", status: "busy"),
                LaneFixture("wrong-provider", "Wrong provider", provider: "private"),
                LaneFixture("wrong-combination", "Wrong combination", provider: "codex"),
                LaneFixture("model-mismatch", "Model mismatch"), LaneFixture("wrong-slot", "Wrong slot", "parallel", "codex"),
                neon, claude, codex, parallel, model, external, LaneFixture("synthesis", "Duplicate"), recent, unknown,
                quiet, LaneFixture("unknown-lane", "Unknown lane", status: "unknown"),
                LaneFixture("filler-a", "Quiet", status: "quiet"), LaneFixture("filler-b", "Quiet", status: "quiet"),
                LaneFixture("filler-c", "Quiet", status: "quiet"), LaneFixture("filler-d", "Quiet", status: "quiet"),
                LaneFixture("last-slot", "Last slot"), LaneFixture("overflow", "Overflow")
            },
            delegations = new[] {
                new { id = "same-codex", target = "sol", state = "running", startedAt = start, label = "Ignore" },
                new { id = "same-parallel", target = "codex-slot-2", state = "running", startedAt = start, label = "Ignore" },
                new { id = "unrepresented", target = "unregistered", state = "running", startedAt = start, label = "C:\\private" },
                new { id = "complete", target = "unregistered", state = "ended", startedAt = start, label = "Ignore" }
            }
        };
        var snapshot = Snapshot.Parse(serializer.Serialize(new { catalog = catalog, projects = new { lab = canonical } }), serializer);
        Check(snapshot.Agents.Select(row => row.Role).SequenceEqual(new[] {
            "neon", "claude", "codex", "codex-slot-2", "model-gpt-6-2-astra", "synthesis", "last-slot", "delegation"
        }), "canonical lane ordering, validation, active filtering, capacity and delegation deduplication");
        Check(snapshot.PartialLanes == 4, "canonical partial count");
        Check(snapshot.Agents.All(row => row.Project == "Test project") && snapshot.Agents[0].Focus == "Coordinating",
            "canonical catalog, role and core activity");
        Check(snapshot.Agents[2].Label == "Codex · gpt-6.2-sol" && snapshot.Agents[2].Started == DateTimeOffset.Parse(start) &&
            snapshot.Agents[2].Focus == "Auditing", "canonical display name, start timestamp and worker activity");
        Check(snapshot.Agents[3].Focus == "Reading code" && snapshot.Agents[4].Focus == "Working" &&
            snapshot.Agents[5].Label == "Synthèse" && snapshot.Agents[5].Focus == "Editing code", "canonical NFC display name and activity fallback");
        Check(snapshot.Agents[5].Label == "Synthèse" && snapshot.Agents[6].Label == "Last slot",
            "missing role or short leaves the ID and dynamic capacity available for valid siblings");
        Check(snapshot.Agents.Last().Label == "Dispatched agent", "canonical redacted delegation fallback");

        var invalidClaude = LaneFixture("claude", "Invalid Claude", "core", "claude");
        invalidClaude.Remove("short");
        var fallback = Snapshot.Parse(serializer.Serialize(new { projects = new {
            absent = new { roles = legacy }, invalid = new { roles = legacy, lanes = "invalid" },
            empty = new { roles = legacy, lanes = new object[0] },
            missing = new { roles = legacy, lanes = new[] { codex } },
            malformed = new { roles = legacy, lanes = new[] { invalidClaude } },
            quiet = new { roles = legacy, lanes = new[] { LaneFixture("claude", "Claude", "core", "claude", "quiet") } },
            recent = new { roles = legacy, lanes = new[] { LaneFixture("claude", "Claude", "core", "claude", "recent") } },
            unknown = new { roles = legacy, lanes = new[] { LaneFixture("claude", "Claude", "core", "claude", "unknown") } }
        } }), serializer);
        var fallbackClaude = fallback.Agents.Where(row => row.Role == "claude").ToArray();
        Check(fallbackClaude.Select(row => row.Project).SequenceEqual(new[] { "absent", "empty", "invalid", "malformed", "missing" }) &&
            fallbackClaude.All(row => row.Label == "Claude · Opus"), "per-ID fallback preserves only unrepresented legacy Claude");

        var merged = Snapshot.Parse(serializer.Serialize(new { projects = new { lab = new {
            lanes = Enumerable.Range(1, 11).Select(i => LaneFixture((i <= 7 ? "extra-" : "filler-") + i, "Canonical", status: "quiet")).ToArray(),
            roles = new { extras = new[] {
                new { id = "extra-1", name = "Shadowed", active = true },
                new { id = "extra-8", name = "Fallback", active = true },
                new { id = "extra-9", name = "Overflow", active = true }
            } }
        } } }), serializer);
        Check(merged.Agents.Single().Role == "extra-8", "canonical and fallback extras share the dynamic lane cap");

        var first = new { id = "first", target = "sol", state = "running", startedAt = start };
        var second = new { id = "second", target = "sol", state = "running", startedAt = start };
        var delegations = new[] { first, first, second, second };
        var parallelDelegations = Snapshot.Parse(serializer.Serialize(new { projects = new {
            delegated = new { delegations = delegations },
            matched = new { lanes = new[] { codex }, delegations = delegations }
        } }), serializer);
        Check(parallelDelegations.Agents.Where(row => row.Project == "delegated").Select(row => row.Key).Distinct().Count() == 2 &&
            parallelDelegations.Agents.Count(row => row.Project == "delegated") == 2,
            "same-time Sol delegations deduplicate by ID");
        var matched = parallelDelegations.Agents.Where(row => row.Project == "matched").ToArray();
        Check(matched.Select(row => row.Role).SequenceEqual(new[] { "codex", "delegation" }) &&
            matched[0].Key != matched[1].Key, "one Codex lane absorbs only one distinct same-time delegation");

        var dateOnly = LaneFixture("date-only", "Date only");
        dateOnly["startedAt"] = "2026-12-03";
        var offset = LaneFixture("with-offset", "With offset");
        offset["startedAt"] = "2026-12-03T15:00:00.125000000+07:00";
        var timestamps = Snapshot.Parse(serializer.Serialize(new { projects = new { lab = new {
            lanes = new[] { dateOnly, offset },
            roles = new { codex = new { active = true, startedAt = "2026-12-03" } }
        } } }), serializer);
        Check(timestamps.Agents[0].Started == null && timestamps.Agents[0].Elapsed(DateTimeOffset.Parse(start)) == -1 &&
            timestamps.Agents[1].Started == DateTimeOffset.Parse(start).AddMilliseconds(125) &&
            timestamps.Agents[2].Started.HasValue, "strict ISO start time for canonical lanes with legacy date compatibility");
    }

    private static void CheckUnverifiedWatchdog(DateTimeOffset now, JavaScriptSerializer serializer)
    {
        Func<string, bool, Snapshot> readLane = (status, partial) =>
        {
            var lane = LaneFixture("codex", "Codex", "core", "codex", status);
            lane["startedAt"] = "2026-12-03T08:00:00Z";
            lane["partial"] = partial;
            return Snapshot.Parse(serializer.Serialize(new { projects = new { lab = new { lanes = new[] { lane } } } }), serializer);
        };
        var ledger = new AlertLedger();
        var running = readLane("running", false);
        var partialRun = readLane("running", true);
        Check(new AlertLedger().Update(partialRun, ServerMode.Running, 0, now, false).Count == 0,
            "unverified running lane cannot raise a new watchdog");
        Check(ledger.Update(running, ServerMode.Running, 0, now, false).Count == 1, "watchdog fires for verified run");
        foreach (var unverified in new[] { readLane("unknown", false), readLane("quiet", true), partialRun })
        {
            Check(ledger.Update(unverified, ServerMode.Running, 0, now, false).Count == 0 && ledger.HasWatchdog,
                "unverified lane preserves watchdog without alerting");
            Check(ledger.Update(running, ServerMode.Running, 0, now, false).Count == 0,
                "same run does not re-alert after lane becomes verified");
        }
        Check(ledger.Update(readLane("quiet", false), ServerMode.Running, 0, now, false).Count == 0 && !ledger.HasWatchdog &&
            ledger.Update(running, ServerMode.Running, 0, now, false).Count == 1, "verified quiet re-arms the watchdog");
        var legacy = Snapshot.Parse(@"{""projects"":{""lab"":{""roles"":{""neon"":{""partial"":true}}}}}", serializer);
        Check(legacy.UnverifiedLanePrefixes.SetEquals(new[] { "lab\0neon\0" }), "legacy partial Neon is unverified");
    }

    private static void CheckFixture(List<string> passed)
    {
        string repo = Path.Combine(Path.GetTempPath(), "RelayDock & %PATH% ! fixture " + Guid.NewGuid().ToString("N"));
        string launcher = Path.Combine(repo, Program.LauncherPath);
        string lab = Path.Combine(repo, @"runs\phase3a-lab");
        string stdout = Path.Combine(lab, "desktop-control.out.log");
        string stderr = Path.Combine(lab, "desktop-control.err.log");
        Directory.CreateDirectory(Path.GetDirectoryName(launcher));
        try
        {
            string parsed;
            Check(!Program.TryGetRepo(new[] { "--repo" }, out parsed) &&
                !Program.TryGetRepo(new[] { "--repo", "--show" }, out parsed) &&
                !Program.TryGetRepo(new[] { "--repo", repo }, out parsed), "invalid repo arguments");
            File.WriteAllText(launcher, "$ErrorActionPreference = 'Stop'\r\nWrite-Host 'fixture host output'\r\n"
                + "cmd.exe /d /c 'echo fixture native stderr 1>&2'\r\nWrite-Output 'fixture stdout'\r\nthrow 'fixture stderr'\r\n");
            Check(Program.TryGetRepo(new[] { "--repo", repo, "--show" }, out parsed) && parsed == repo, "valid repo argument");
            Check(!Program.TryGetRepo(new[] { "--repo", repo, "--repo" }, out parsed), "duplicate repo argument");
            passed.Add("repo-arguments");

            using (var child = ServerMonitor.StartLauncher(repo))
            {
                if (!child.WaitForExit(5000))
                {
                    child.Kill();
                    child.WaitForExit(2000);
                    throw new InvalidOperationException("launcher failed to exit");
                }
                Check(child.ExitCode == 1, "launcher exit code");
            }
            string output = File.ReadAllText(stdout);
            string error = File.ReadAllText(stderr);
            Check(output.Contains("fixture stdout") && output.Contains("fixture host output") &&
                error.Contains("fixture stderr") && error.Contains("fixture native stderr") &&
                !output.Contains("fixture stderr") && !output.Contains("fixture native stderr") &&
                ServerMonitor.StartFailure.Contains("desktop-control.err.log"), "launcher logs");
            passed.Add("launcher-logs");

            CheckTeardown(repo);
            passed.Add("teardown");
        }
        finally
        {
            File.Delete(launcher);
            Directory.Delete(Path.GetDirectoryName(launcher));
            if (Directory.Exists(lab))
            {
                File.Delete(stdout);
                File.Delete(stderr);
                Directory.Delete(lab);
                Directory.Delete(Path.GetDirectoryName(lab));
            }
            Directory.Delete(repo);
        }
    }

    private static void CheckTeardown(string repo)
    {
        using (var image = new TrayIconImage(Theme.Green, 16))
            image.Dispose();
        using (var telemetry = new Telemetry())
        {
            telemetry.Dispose();
            telemetry.SetServer(1);
        }
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        foreach (bool stop in new[] { false, true })
        {
            using (var signal = new EventWaitHandle(false, EventResetMode.AutoReset))
            using (var app = new TrayApp(repo, signal, false, delegate { return new Listener(ServerMode.Off); }))
            using (var timer = new System.Windows.Forms.Timer { Interval = stop ? 4000 : 1 })
            {
                bool timedOut = false;
                timer.Tick += delegate
                {
                    timer.Stop();
                    timedOut = stop;
                    app.ExitThread();
                };
                if (stop) app.Request(ServerAction.StopAndExit);
                timer.Start();
                Application.Run(app);
                app.Dispose();
                Check(!timedOut, "stop and exit teardown");
            }
        }
    }

    private static void CheckBrowserGuard()
    {
        foreach (ServerMode mode in Enum.GetValues(typeof(ServerMode)))
        {
            bool opened = false, showedPopup = false;
            TrayApp.OpenWhenRunning(mode, delegate { opened = true; }, delegate { showedPopup = true; });
            Check(opened == (mode == ServerMode.Running) && showedPopup != opened, "browser route for " + mode);
        }
    }

    private static void CheckTrayPalette()
    {
        Check(Theme.AgentAccent("neon") == Color.FromArgb(0xD4, 0x9A, 0x2A) &&
            Theme.AgentAccent("claude") == Color.FromArgb(0x34, 0xD3, 0x99) &&
            Theme.AgentAccent("codex") == Color.FromArgb(0x60, 0xA5, 0xFA), "core agent accents");
        Check(new[] { "hydrogen", "cursor", "external", "delegation" }.All(role =>
            Theme.AgentAccent(role) == Color.FromArgb(0x22, 0xD3, 0xEE)), "dynamic agent accents");
        Check(!typeof(Theme).Assembly.GetReferencedAssemblies().Any(assembly =>
            assembly.Name.IndexOf("WebView2", StringComparison.OrdinalIgnoreCase) >= 0), "native tray dependencies");
    }

    private static void CheckAppRegistry(JavaScriptSerializer serializer)
    {
        string[] arguments = { "", "two words", "a\"quote", @"C:\folder with spaces\", "slashes\\\\\"quote" };
        string command = "app.exe " + string.Join(" ", arguments.Select(ManagedAppProcess.QuoteArg));
        Check(Listener.ParseCommandLine(command).Skip(1).SequenceEqual(arguments), "argument quoting round trip");
        Uri rejectedUrl;
        Check(!AppRegistry.TryLoopbackUrl("http://127.0.0.1:8000@evil.com/", out rejectedUrl), "reject URL userinfo");

        string repo = Path.Combine(Path.GetTempPath(), "relaydock-apps-test-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(repo);
            var missing = AppRegistry.Load(repo, serializer);
            Check(missing.Apps.Count == 0 && missing.Notice.Length == 0, "missing registry is empty");

            string folder = Path.Combine(repo, "visual-office");
            string file = Path.Combine(folder, "office-apps.json");
            Directory.CreateDirectory(folder);
            Func<string, AppRegistry> load = json =>
            {
                File.WriteAllText(file, json, new UTF8Encoding(false));
                return AppRegistry.Load(repo, serializer);
            };
            Func<string, string> entry = fields =>
                "{\"apps\":[{\"id\":\"demo-app\",\"name\":\"Demo\",\"exe\":\"C:\\\\Tools\\\\demo.exe\"" + fields + "}]}";

            var valid = load("{\"apps\":[" +
                "{\"id\":\"demo-app\",\"name\":\"Demo\",\"subtitle\":\"Local tool\",\"exe\":\"C:\\\\Tools\\\\demo.exe\"," +
                "\"args\":[\"--port\",\"5100\"],\"cwd\":\"C:\\\\Tools\",\"port\":5100,\"url\":\"http://127.0.0.1:5100/\"}," +
                "{\"id\":\"second-app\",\"name\":\"Second\",\"exe\":\"D:\\\\Apps\\\\run.exe\"}]}");
            Check(valid.Notice.Length == 0 && valid.Apps.Count == 2 && valid.Apps[0].Id == "demo-app" &&
                valid.Apps[0].Port == 5100 && valid.Apps[0].Args.Length == 2 && valid.Apps[0].Url != null &&
                valid.Apps[0].Url.IsLoopback && valid.Apps[1].Port == 0 && valid.Apps[1].Cwd == @"D:\Apps", "valid registry");
            Check(valid.Apps.All(app => app.IconPath == null), "icon path is optional");
            foreach (string path in new[] { @"C:\Tools\Demo.png", @"D:\Icons\Demo.ICO" })
            {
                var registry = load(entry(",\"icon\":" + serializer.Serialize(path)));
                Check(registry.Apps.Count == 1 && registry.Apps[0].IconPath == path, "accept a local PNG or ICO");
            }
            foreach (string path in new[] { @"C:\Tools\Demo.exe", @"\\server\share\Demo.png", @"C:\Tools\..\Demo.png",
                @"C:\Tools\NUL.ico", @"C:\Tools\Demo.png:other", @"Icons\Demo.ico", "" })
                Check(load(entry(",\"icon\":" + serializer.Serialize(path))).Apps.Count == 0, "reject unsafe icon path");
            Check(load(entry(",\"icon\":null")).Apps.Count == 0, "reject non-string icon path");

            string png = Path.Combine(folder, "demo.png"), ico = Path.Combine(folder, "demo.ico");
            using (var bitmap = new Bitmap(16, 16))
            {
                bitmap.SetPixel(0, 0, Color.Red);
                bitmap.Save(png, System.Drawing.Imaging.ImageFormat.Png);
            }
            using (var fileStream = File.Create(ico)) SystemIcons.Application.Save(fileStream);
            using (var loadedPng = AppIcons.Load(png))
            using (var loadedIco = AppIcons.Load(ico))
            {
                Check(loadedPng != null && loadedIco != null && loadedPng.GetPixel(0, 0).ToArgb() == Color.Red.ToArgb(),
                    "load detached PNG and ICO bitmaps");
                File.Delete(png);
                File.Delete(ico);
                Check(!File.Exists(png) && !File.Exists(ico), "cached bitmaps leave both source files unlocked");
            }
            File.WriteAllText(png, "invalid image");
            Check(AppIcons.Load(png) == null && AppIcons.Load(ico) == null, "missing and invalid icon use fallback");
            using (var original = new Bitmap(640, 320))
                original.Save(png, System.Drawing.Imaging.ImageFormat.Png);
            using (var cached = AppIcons.Load(png))
                Check(cached != null && cached.Width == 256 && cached.Height == 128, "icon cache retains a bounded bitmap");
            using (var oversized = File.Create(png)) oversized.SetLength(512 * 1024 + 1);
            Check(AppIcons.Load(png) == null, "oversized icon uses fallback");

            string[] rejected = {
                entry("").Replace("C:\\\\Tools\\\\demo.exe", "\\\\\\\\server\\\\share\\\\demo.exe"),
                entry("").Replace("C:\\\\Tools\\\\demo.exe", "C:\\\\Tools\\\\..\\\\demo.exe"),
                entry(",\"cwd\":\"C:\\\\Tools\\\\..\\\\Other\""),
                entry(",\"url\":\"https://example.com/\""),
                entry(",\"url\":\"http://example.com:5100/\""),
                entry("").Replace("demo-app", "relaydock"),
                entry("").Replace("demo-app", "izu-office"),
                entry("").Replace("Demo", "sk-live-abc123"),
                entry(",\"port\":80"),
                entry(",\"port\":70000")
            };
            foreach (string json in rejected)
            {
                var result = load(json);
                Check(result.Apps.Count == 0 && result.Notice == "Some apps in office-apps.json were skipped.",
                    "invalid registry entry rejected");
            }
            foreach (string path in new[] { @"C:\Tools\CON.exe", @"C:\Tools\NUL", @"C:\Tools\COM" + '\u00b9' + ".exe",
                @"C:\Tools\aux .log\run.exe", @"C:\Tools\LPT" + '\u00b3' + @"\run.exe" })
            {
                string json = entry("").Replace(serializer.Serialize(@"C:\Tools\demo.exe"), serializer.Serialize(path));
                Check(load(json).Apps.Count == 0, "reject reserved device path");
            }

            var duplicate = load("{\"apps\":[{\"id\":\"demo-app\",\"name\":\"One\",\"exe\":\"C:\\\\Tools\\\\a.exe\"}," +
                "{\"id\":\"demo-app\",\"name\":\"Two\",\"exe\":\"C:\\\\Tools\\\\b.exe\"}]}");
            Check(duplicate.Apps.Count == 1 && duplicate.Apps[0].Name == "One" && duplicate.Notice.Length > 0,
                "duplicate id rejected");

            string[] malformed = {
                "{",
                "",
                "{\"apps\":[{\"id\":\"demo-app\",\"name\":\"Demo\",\"exe\":\"C:\\\\Tools\\\\demo.exe\"},]}",
                "{apps:[]}",
                "{'apps':[]}",
                "{\"apps\":[]} trailing",
                "{\"apps\":[]}" + new string(' ', 300 * 1024)
            };
            foreach (string json in malformed)
            {
                var result = load(json);
                Check(result.Apps.Count == 0 && result.Notice == "Could not read office-apps.json.",
                    "malformed registry fails closed");
            }
        }
        finally
        {
            if (Directory.Exists(repo)) Directory.Delete(repo, true);
        }
    }

    private static void CheckLocalAiPresets(JavaScriptSerializer serializer)
    {
        var presets = LocalAiCatalog.Presets;
        Check(presets.Select(preset => preset.Id).SequenceEqual(new[] { "ollama", "lm-studio", "comfyui", "everyweeb", "subloom" }) &&
            presets.Select(preset => preset.Name).SequenceEqual(new[] { "Ollama", "LM Studio", "ComfyUI", "Everyweeb", "SubLoom" }) &&
            presets.Select(preset => preset.Subtitle).SequenceEqual(new[] { ":11434 · Local LLM", ":1234 · LLM server",
                ":8188 · Image studio", ":8765 · Local AI UI", ":8766 · Subtitle studio" }) &&
            presets.Select(preset => preset.Port).SequenceEqual(new[] { 11434, 1234, 8188, 8765, 8766 }), "preset catalog order and metadata");
        foreach (var preset in presets)
        {
            Uri url;
            Check(preset == LocalAiCatalog.Find(preset.Id) && preset.Url == "http://127.0.0.1:" + preset.Port + "/" &&
                AppRegistry.TryLoopbackUrl(preset.Url, out url, true) && url.Port == preset.Port, "preset loopback URL");
        }
        Check(LocalAiCatalog.Find("unknown") == null, "unknown preset");
        CheckLocalAiListenerAddresses();

        string repo = Path.Combine(Path.GetTempPath(), "relaydock-presets-test-" + Guid.NewGuid().ToString("N"));
        string file = Path.Combine(repo, @"visual-office\office-apps.json");
        string temp = file + ".tmp";
        var ollama = presets[0];
        try
        {
            string notice;
            Check(!AppRegistry.AddPreset(repo, null, serializer, out notice) && !File.Exists(file), "reject null preset");
            Check(AppRegistry.AddPreset(repo, ollama, serializer, out notice) && notice == "Added Ollama (:11434)." &&
                !File.Exists(temp), "create atomic preset registry");
            AppConfig app = AppRegistry.Load(repo, serializer).Apps.Single();
            Check(app.Id == ollama.Id && !app.HasExe && app.Exe == null && app.Cwd == null && app.Args.Length == 0 &&
                app.Port == ollama.Port && app.Url.AbsoluteUri == ollama.Url, "load monitor-only registry entry");
            var stored = Json.Map(Json.ArrayOf(Json.Map(serializer.DeserializeObject(File.ReadAllText(file))), "apps").Single());
            Check(stored.Keys.OrderBy(key => key).SequenceEqual(new[] { "id", "name", "port", "subtitle", "url" }),
                "preset persistence contains public metadata only");

            const string monitor = @"{""id"":""monitor-fixture"",""name"":""Monitor""";
            const string portField = @",""port"":5100";
            const string urlField = @",""url"":""http://localhost:5100/""";
            Func<string, AppRegistry> load = fields =>
            {
                File.WriteAllText(file, "{\"apps\":[" + monitor + fields + "}]}");
                return AppRegistry.Load(repo, serializer);
            };
            Check(!load(portField + urlField).Apps.Single().HasExe, "localhost monitor URL accepted");
            foreach (string fields in new[] { portField, urlField, @",""port"":1023" + urlField,
                @",""port"":65536" + urlField, @",""port"":""5100""" + urlField,
                portField + @",""url"":""http://example.com:5100/""", portField + @",""url"":""http://localhost:5101/""",
                portField + @",""url"":""http://localhost:5100/path""", portField + urlField + @",""exe"":""""",
                portField + urlField + @",""exe"":null", portField + urlField + @",""cwd"":""C:\\Tools""",
                portField + urlField + @",""cwd"":null", portField + urlField + @",""args"":[]",
                portField + urlField + @",""exe"":""C:\\Tools\\fixture.exe"",""args"":null" })
                Check(load(fields).Apps.Count == 0, "invalid monitor or managed declaration rejected");

            const string managed = @"{""id"":""managed-fixture"", ""name"":""Managed"", ""exe"":""C:\\Tools\\fixture.exe"",""args"":[""--example""]}";
            const string original = "{\"apps\":[" + managed + "  ], \"$comment\":\"Original · comment\", \"extra\":{\"keep\":true}}";
            File.WriteAllText(file, original, new UTF8Encoding(true));
            Check(AppRegistry.AddPreset(repo, ollama, serializer, out notice) && !File.Exists(temp), "append to existing registry");
            byte[] updated = File.ReadAllBytes(file);
            var loaded = AppRegistry.Load(repo, serializer);
            Check(updated[0] == '{' && Encoding.UTF8.GetString(updated).Contains(managed) &&
                Encoding.UTF8.GetString(updated).Contains("\"$comment\":\"Original · comment\", \"extra\":{\"keep\":true}") &&
                loaded.Apps.Count == 2 && loaded.Apps[0].HasExe && loaded.Apps[0].Args.Single() == "--example" &&
                loaded.Apps[1].Id == ollama.Id && !loaded.Apps[1].HasExe, "preserve entries and comments with no BOM");

            foreach (string existing in new[] { monitor.Replace("monitor-fixture", "ollama") + portField + urlField,
                monitor + @",""port"":11434,""url"":""http://localhost:11434/""" })
            {
                string duplicate = "{\"apps\":[" + existing + "}]}";
                File.WriteAllText(file, duplicate);
                Check(!AppRegistry.AddPreset(repo, ollama, serializer, out notice) &&
                    notice == "Ollama is already in office-apps.json." && File.ReadAllText(file) == duplicate &&
                    !File.Exists(temp), "duplicate by id or port preserves registry");
            }

            string full = serializer.Serialize(new { apps = Enumerable.Range(0, 12).Select(i => new
                { id = "fixture-" + i, name = "Fixture", exe = @"C:\Tools\fixture.exe" }).ToArray() });
            File.WriteAllText(file, full);
            Check(!AppRegistry.AddPreset(repo, ollama, serializer, out notice) && notice == "App dock limit (12) reached." &&
                File.ReadAllText(file) == full && !File.Exists(temp), "12-app cap preserves registry");

            foreach (string invalid in new[] { "{", "{apps:[]}", "{\"apps\":[],}", "{\"apps\":{}}",
                "{\"apps\":[],\"\\u0061pps\":[]}", "{\"apps\":[]}" + new string(' ', 256 * 1024) })
            {
                File.WriteAllText(file, invalid);
                Check(!AppRegistry.AddPreset(repo, ollama, serializer, out notice) && notice == "Could not read office-apps.json." &&
                    File.ReadAllText(file) == invalid && !File.Exists(temp), "malformed registry fails closed");
            }
            File.WriteAllText(file, "{\"apps\":[]}");
            using (var held = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.None))
                Check(!AppRegistry.AddPreset(repo, ollama, serializer, out notice) && notice == "Could not read office-apps.json." &&
                    !File.Exists(temp), "unreadable registry fails closed");
            using (var held = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                Check(!AppRegistry.AddPreset(repo, ollama, serializer, out notice) && notice == "Could not write office-apps.json." &&
                    !File.Exists(temp), "failed atomic replacement cleans up temporary file");
            Check(File.ReadAllText(file) == "{\"apps\":[]}", "locked registry stays intact");

            const string externalEdit = "{\"apps\":[],\"$comment\":\"external edit\"}";
            using (var writer = new FileStream(file, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
            {
                byte[] edit = Encoding.UTF8.GetBytes(externalEdit);
                writer.Write(edit, 0, edit.Length);
                writer.Flush(true);
                Check(!AppRegistry.AddPreset(repo, ollama, serializer, out notice) && notice == "Could not write office-apps.json." &&
                    !File.Exists(temp), "add refuses a concurrent writer that permits replacing the file");
            }
            Check(File.ReadAllText(file) == externalEdit, "concurrent writer's registry stays intact");
            Check(!AppRegistry.CreateRegistry(file, Encoding.UTF8.GetBytes("{\"apps\":[]}")) &&
                File.ReadAllText(file) == externalEdit && !File.Exists(temp), "another creator wins registry publication");

            File.WriteAllText(file, "{\"apps\":[" + monitor.Replace("monitor-fixture", "ollama") + portField + urlField + "}," +
                monitor + @",""port"":8188,""url"":""http://localhost:8188/""}]}");
            CheckLocalAiSupervisor(repo);
        }
        finally { if (Directory.Exists(repo)) Directory.Delete(repo, true); }
    }

    private static void CheckLocalAiListenerAddresses()
    {
        Func<string, Listener.BindAddress> classify = text =>
        {
            byte[] bytes = IPAddress.Parse(text).GetAddressBytes();
            return bytes.Length == 4 ? Listener.ClassifyAddress(true, BitConverter.ToInt32(bytes, 0), 0)
                : Listener.ClassifyAddress(false, BitConverter.ToInt64(bytes, 0), BitConverter.ToInt64(bytes, 8));
        };
        Check(classify("127.0.0.1") == Listener.BindAddress.IPv4Loopback &&
            classify("0.0.0.0") == Listener.BindAddress.IPv4Wildcard &&
            classify("::ffff:127.0.0.1") == Listener.BindAddress.IPv4Mapped &&
            classify("::ffff:0.0.0.0") == Listener.BindAddress.IPv4Mapped &&
            classify("::1") == Listener.BindAddress.IPv6Loopback && classify("::") == Listener.BindAddress.IPv6Wildcard &&
            classify("192.0.2.1") == Listener.BindAddress.Other && classify("::ffff:192.0.2.1") == Listener.BindAddress.Other &&
            classify("2001:db8::1") == Listener.BindAddress.Other, "classify loopback, wildcard, and other bind addresses");

        var v4 = new TcpListener(IPAddress.Loopback, 0);
        var v6 = Socket.OSSupportsIPv6 ? new TcpListener(IPAddress.IPv6Loopback, 0) : null;
        try
        {
            v4.Start();
            int v4Port = ((IPEndPoint)v4.LocalEndpoint).Port;
            var ports = new List<int> { v4Port };
            if (v6 != null)
            {
                v6.Start();
                ports.Add(((IPEndPoint)v6.LocalEndpoint).Port);
            }
            var scan = Listener.ScanPorts(ports);
            Check(scan.All.ContainsKey(v4Port) && scan.IPv4.ContainsKey(v4Port) && scan.Localhost.ContainsKey(v4Port),
                "IPv4 loopback listener is reachable for a preset and localhost");
            if (v6 != null)
            {
                int v6Port = ports[1];
                Check(v6Port != v4Port && scan.All.ContainsKey(v6Port) && !scan.IPv4.ContainsKey(v6Port) &&
                    scan.Localhost.ContainsKey(v6Port), "IPv6-only listener occupies the port and is reachable only via localhost");
            }
        }
        finally
        {
            v4.Stop();
            if (v6 != null) v6.Stop();
        }
    }

    private static void CheckLocalAiSupervisor(string repo)
    {
        var owners = new ConcurrentDictionary<int, int>();
        owners[11434] = owners[1234] = owners[8188] = int.MaxValue;
        owners[8765] = 0;
        var scans = new ConcurrentQueue<int[]>();
        var opened = new ConcurrentQueue<string>();
        using (var adding = new ManualResetEventSlim())
        using (var finishScan = new ManualResetEventSlim())
        using (var supervisor = new AppSupervisor(repo, ports =>
        {
            int[] requested = ports.ToArray();
            scans.Enqueue(requested);
            if (scans.Count == 2)
            {
                adding.Set();
                if (!finishScan.Wait(5000)) throw new TimeoutException();
            }
            var scan = new Listener.PortScan();
            foreach (var pair in owners.Where(pair => requested.Contains(pair.Key)))
                scan.Add(pair.Key, pair.Value, Listener.BindAddress.IPv4Loopback);
            scan.Add(8766, int.MaxValue, Listener.BindAddress.IPv6Loopback);
            return scan;
        }, url => opened.Enqueue(url.AbsoluteUri)))
        {
            Action<Action> publish = command =>
            {
                var previous = supervisor.DockSnapshot;
                command();
                Check(SpinWait.SpinUntil(() => supervisor.DockSnapshot != previous, 5000), "supervisor command published");
            };
            Check(SpinWait.SpinUntil(() => supervisor.DockSnapshot.Readings.Length == 2, 5000), "initial preset scan published");
            var snapshot = supervisor.DockSnapshot;
            Check(scans.Single().OrderBy(port => port).SequenceEqual(new[] { 1234, 5100, 8188, 8765, 8766, 11434 }) &&
                snapshot.LivePresetPorts.SequenceEqual(new[] { 11434, 1234, 8188, 8765 }) &&
                snapshot.Discovered.Select(app => app.Preset.Id).SequenceEqual(new[] { "lm-studio", "everyweeb" }) &&
                snapshot.Discovered.All(app => app.IsLive) && snapshot.Discovered[0].Pid == int.MaxValue &&
                snapshot.Discovered[1].Pid == 0, "one scan detects live ports and excludes configured ids or ports");
            var monitor = snapshot.Readings.Single(app => app.Config.Port == 8188);
            Check(monitor.State == AppState.External && monitor.IsOn && !monitor.CanToggle && monitor.Pid == 0 &&
                monitor.StartedAt == default(DateTime), "live monitor is openable with no process identity");
            publish(() => supervisor.OpenUrl(monitor));
            publish(() => supervisor.OpenDiscoveredUrl(new LocalAiPreset("invalid", "Invalid", "", 1234, "http://example.com:1234/")));
            publish(() => supervisor.OpenDiscoveredUrl(snapshot.Discovered[0].Preset));
            Check(opened.SequenceEqual(new[] { "http://localhost:8188/", "http://127.0.0.1:1234/" }), "only valid loopback URLs open");
            publish(() => supervisor.Start(monitor.Config.Id, monitor.Generation));
            publish(() => supervisor.Stop(monitor));
            Check(monitor.Log.SnapshotText().Contains("Monitor-only preset; start this app externally.") &&
                supervisor.Readings.Single(app => app.Config.Port == 8188).State == AppState.External && scans.Count == 1,
                "starting and stopping a live monitor leave its state alone");

            var beforeAdd = supervisor.DockSnapshot;
            supervisor.AddPreset("lm-studio");
            try
            {
                Check(adding.Wait(5000) && supervisor.DockSnapshot == beforeAdd, "no partial publication during add reload");
            }
            finally { finishScan.Set(); }
            Check(SpinWait.SpinUntil(() => supervisor.DockSnapshot != beforeAdd, 5000), "preset add published");
            snapshot = supervisor.DockSnapshot;
            var added = snapshot.Readings.Single(app => app.Config.Id == "lm-studio");
            Check(added.Generation == monitor.Generation + 1 && added.State == AppState.External && !added.CanToggle &&
                snapshot.Discovered.Single().Preset.Id == "everyweeb" && snapshot.LivePresetPorts.Contains(1234) &&
                snapshot.Notice == "Added LM Studio (:1234)." && scans.Count == 2, "add moves preset into readings in one publication");

            int ignored;
            owners.TryRemove(8188, out ignored);
            publish(supervisor.RefreshExternalStates);
            monitor = supervisor.Readings.Single(app => app.Config.Port == 8188);
            Check(!supervisor.LivePresetPorts.Contains(8188) && monitor.State == AppState.Stopped && !monitor.IsOn &&
                !monitor.CanToggle, "quiet monitor returns to stopped");
            publish(() => supervisor.Start(monitor.Config.Id, monitor.Generation));
            publish(() => supervisor.OpenUrl(monitor));
            Check(supervisor.Readings.Single(app => app.Config.Port == 8188).State == AppState.Stopped && opened.Count == 2 &&
                scans.Count == 3, "quiet monitor cannot spawn or open a URL");
        }
    }

    private static void CheckAppJob()
    {
        Check(LogBuffer.Sanitize(@"open C:\Users\alice\secret.txt") == @"open C:\Users\[user]\secret.txt", "user path masked");
        Check(LogBuffer.Sanitize(@"""C:\Users\sample-user""") == @"""C:\Users\[user]""", "quoted profile root masked");
        Check(LogBuffer.Sanitize("left\tright C:/Users/alice/secret /Users/alice/folder /home/bob/file") ==
            "left right C:/Users/[user]/secret /Users/[user]/folder /home/[user]/file" &&
            LogBuffer.Sanitize("open ~/secret") == "open ~/[redacted]", "tab spacing and profile paths");
        const string basic = "dXNlcjpwYXNzKysvPQ==";
        foreach (string line in new[] { "Basic\t" + basic, "Authorization: Basic " + basic,
            "{\"Authorization\": \"Basic " + basic + "\"}" })
            Check(!LogBuffer.Sanitize(line).Contains(basic) && LogBuffer.Sanitize(line).Contains("[redacted]"), "Basic auth masked");
        Check(LogBuffer.Sanitize("{\\\"Authorization\\\": \\\"Custom secret\\\"}") == "{[redacted]}" &&
            LogBuffer.Sanitize("{\"Authorization\": \"a \\\"b\\\" c\"}") == "{[redacted]}", "escaped JSON auth masked");
        string masked = LogBuffer.Sanitize("token=abc123 Authorization: Bearer xyz789 key sk-live-abc123");
        Check(masked.IndexOf("abc123", StringComparison.Ordinal) < 0 && masked.IndexOf("xyz789", StringComparison.Ordinal) < 0 &&
            masked.Contains("[redacted]"), "credentials masked");
        Check(LogBuffer.Sanitize("\u001b[31mred\u001b[0m text") == "red text", "ANSI stripped");

        var ring = new LogBuffer();
        for (int i = 0; i < 350; i++) ring.Add("row-" + i + "-end");
        string[] kept = ring.SnapshotText().Split(new[] { Environment.NewLine }, StringSplitOptions.None);
        Check(kept.Length == 300 && kept[0].EndsWith("row-50-end", StringComparison.Ordinal) &&
            kept[299].EndsWith("row-349-end", StringComparison.Ordinal), "log ring cap");

        var log = new LogBuffer();
        string cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        string shell = TestPowerShell();
        string arguments = PowerShellArguments("$child = Start-Process -FilePath '" + shell.Replace("'", "''") +
            "' -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 30' -PassThru -WindowStyle Hidden; " +
            "[Console]::WriteLine('grandchild=' + $child.Id); $child.WaitForExit()");
        string command = "/d /c echo relaydock-job-ok & echo relaydock-job-error 1>&2 & " + ManagedAppProcess.QuoteArg(shell) + " " + arguments;
        using (var child = new ManagedAppProcess(cmd, command, Environment.SystemDirectory))
        using (var parent = Process.GetProcessById(child.Pid))
        {
            child.Observe(log, delegate { });
            Check(SpinWait.SpinUntil(() => Regex.IsMatch(log.SnapshotText(), @"grandchild=\d+") &&
                log.SnapshotText().Contains("relaydock-job-error"), 5000), "capture stdout and stderr from the job");
            string captured = log.SnapshotText();
            Check(captured.Contains("relaydock-job-ok"), "parent output captured");
            int pid = int.Parse(Regex.Match(captured, @"grandchild=(\d+)").Groups[1].Value, CultureInfo.InvariantCulture);
            using (var grandchild = Process.GetProcessById(pid))
            {
                Check(parent.Handle != IntPtr.Zero && !parent.HasExited, "job parent is alive");
                Check(grandchild.Handle != IntPtr.Zero && !grandchild.HasExited, "job grandchild is alive");
                Check(child.Stop() && parent.WaitForExit(1500) && grandchild.WaitForExit(1500), "job terminates parent and grandchild");
            }
        }

        const string basePython = @"C:\Python\python.exe";
        const string venvPython = @"C:\Lab\.venv\Scripts\python.exe";
        const string model = @"C:\Models\Foo Bar";
        var venv = new AppConfig("demo", "Demo", "", venvPython, new[] { "-m", "package.server", "--model", model }, @"C:\Lab", 0, null);
        string venvCommand = basePython + " -u -m package.server --model " + ManagedAppProcess.QuoteArg(model);
        Check(Listener.MatchesAppCommand(basePython, venvCommand, venv) &&
            Listener.MatchesAppCommand(@"c:\LAB\.venv\Scripts\.\PYTHON.EXE", venvCommand, venv) &&
            !Listener.MatchesAppCommand(venvPython, null, venv), "exact and venv paths require matching arguments");
        Check(!Listener.MatchesAppCommand(basePython, venvCommand.Replace("-m package.server", "-c package.server"), venv) &&
            !Listener.MatchesAppCommand(basePython, venvCommand.Replace("Foo Bar", "Other Model"), venv) &&
            !Listener.MatchesAppCommand(@"C:\Foreign\other.exe", venvCommand, venv), "foreign executable, module and model rejected");
        var live = new AppConfig("live", "Live", "", venvPython,
            new[] { "-X", "utf8", "-u", "-m", "Live.server", "--preload-models" }, @"C:\Lab", 0, null);
        Check(!Listener.MatchesAppCommand(venvPython, venvPython + " -X utf8 -u -m other.service --preload-models", live) &&
            Listener.MatchesAppCommand(basePython, basePython + " -X utf8 -u -m Live.server --preload-models", live),
            "Live.server arguments required for direct and venv interpreter paths");
        var portApp = new AppConfig("demo", "Demo", "", venvPython, new[] { "--port", "8766" }, @"C:\Lab", 0, null);
        Check(Listener.MatchesAppCommand(basePython, basePython + " --port 8766", portApp) &&
            !Listener.MatchesAppCommand(venvPython, venvPython + " --other 8766", portApp) &&
            !Listener.MatchesAppCommand(basePython, basePython + " --port 9999 --other 8766", portApp),
            "option and configured value must match consecutively");
        var noArgs = new AppConfig("demo", "Demo", "", venvPython, new string[0], @"C:\Lab", 0, null);
        Check(!Listener.MatchesAppCommand(basePython, venvCommand, noArgs) &&
            Listener.MatchesAppCommand(venvPython, null, noArgs), "empty args require the exact executable");
        const string script = @"C:\Lab Space\serve.py";
        var scriptApp = new AppConfig("demo", "Demo", "", venvPython, new[] { script, "--verbose" }, @"C:\Lab Space", 0, null);
        Check(Listener.MatchesAppCommand(basePython, basePython + " " + ManagedAppProcess.QuoteArg(script) + " --verbose", scriptApp) &&
            !Listener.MatchesAppCommand(basePython, basePython + " " + ManagedAppProcess.QuoteArg(script + ".bak") + " --verbose", scriptApp) &&
            !Listener.MatchesAppCommand(basePython, basePython + " " + ManagedAppProcess.QuoteArg(script), scriptApp),
            "venv script and standalone flag must match complete arguments");
        CheckAppListeners(cmd);
    }

    private static string TestPowerShell()
    {
        return Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
    }

    private static string PowerShellArguments(string script)
    {
        return "-NoProfile -NonInteractive -EncodedCommand " + Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
    }

    private static void CheckAppListeners(string foreignExe)
    {
        const string script = "$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); " +
            "$listener.Start(); [Console]::WriteLine($listener.LocalEndpoint.Port); [Threading.Thread]::Sleep(30000)";
        string exe = TestPowerShell();
        string repo = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "relaydock-listener-test-" + Guid.NewGuid().ToString("N"));
        string directory = Path.Combine(repo, "visual-office");
        string file = Path.Combine(directory, "office-apps.json");
        var serializer = Json.Serializer();
        try
        {
            Directory.CreateDirectory(directory);
            using (var listener = new ManagedAppProcess(exe, PowerShellArguments(script), Environment.SystemDirectory))
            {
                var output = listener.StandardOutput.ReadLineAsync();
                int port = 0;
                Check(output.Wait(5000) && int.TryParse(output.Result, out port) && port > 0, "synthetic listener started");
                Check(Listener.FindPortPid(port) == listener.Pid, "synthetic listener port ownership");
                Action<string> write = appExe => File.WriteAllText(file, serializer.Serialize(new
                {
                    apps = new[] { new { id = "test-app", name = "Test", exe = appExe, port = port } }
                }));
                write(foreignExe);
                using (var supervisor = new AppSupervisor(repo))
                {
                    Check(SpinWait.SpinUntil(() => supervisor.Readings.Length == 1, 5000), "foreign listener reading published");
                    AppReading foreign = supervisor.Readings.Single();
                    Check(foreign.State == AppState.Occupied && !foreign.CanToggle &&
                        !Listener.MatchesApp(listener.Pid, foreign.Config), "occupied port cannot be stopped");
                    supervisor.Stop(foreign);
                    write(exe);
                    supervisor.Reload();
                    supervisor.Start(foreign.Config.Id, foreign.Generation);
                    Check(SpinWait.SpinUntil(() => supervisor.Readings.Single().Generation != foreign.Generation &&
                        foreign.Log.SnapshotText().Contains("Configuration reloaded; click again to start."),
                        5000), "stale Start rejected after Reload");
                    AppReading external = supervisor.Readings.Single();
                    Check(external.State == AppState.External && external.CanToggle && external.Pid == listener.Pid &&
                        Listener.MatchesApp(listener.Pid, external.Config) && !listener.WaitForExit(0),
                        "matching listener is external and foreign Stop left the process alive");
                }
                Check(!listener.WaitForExit(0), "supervisor disposal leaves the external listener running");
                using (var supervisor = new AppSupervisor(repo))
                {
                    Check(SpinWait.SpinUntil(() => supervisor.Readings.Length == 1, 5000), "matching listener reading published");
                    supervisor.Stop(supervisor.Readings.Single());
                    Check(listener.WaitForExit(5000), "explicit Stop terminates the verified listener");
                    Parallel.Invoke(supervisor.Reload, supervisor.RefreshExternalStates, supervisor.Dispose);
                }
            }
        }
        finally { if (Directory.Exists(repo)) Directory.Delete(repo, true); }
    }

    private static void CheckMetrics()
    {
        var gpu = SystemMetrics.ParseNvidiaSmi("NVIDIA GeForce RTX 5070 Ti, 10655, 16303, 42");
        Check(gpu != null && gpu.Name == "NVIDIA GeForce RTX 5070 Ti" && gpu.UsedMiB == 10655 &&
            gpu.TotalMiB == 16303 && gpu.Utilization == 42 && gpu.TemperatureC == null, "legacy nvidia-smi CSV");
        var quoted = SystemMetrics.ParseNvidiaSmi("\"Acme GPU, Pro\", 100, 200, 5, 44\nOther GPU, 2, 4, 8, 55");
        Check(quoted != null && quoted.Name == "Acme GPU, Pro" && quoted.UsedMiB == 100 &&
            quoted.Utilization == 5 && quoted.TemperatureC == 44, "first GPU with quoted name and temperature");
        var unavailable = SystemMetrics.ParseNvidiaSmi("Acme GPU, 1, 2, N/A, [N/A]");
        Check(unavailable != null && unavailable.Utilization == null && unavailable.TemperatureC == null,
            "N/A utilization and temperature");
        Check(SystemMetrics.ParseNvidiaSmi("Acme GPU, 1, 2, N/A, 0").TemperatureC == 0 &&
            SystemMetrics.ParseNvidiaSmi("Acme GPU, 1, 2, 100, 130").TemperatureC == 130, "temperature endpoints");
        Check(SystemMetrics.ParseNvidiaSmi("Acme GPU, 1, 2, 3, 37.25").TemperatureC == 37 &&
            SystemMetrics.ParseNvidiaSmi("Acme GPU, 1, 2, 3, 37.75").TemperatureC == 38, "fractional driver temperatures");
        foreach (string bad in new[] { "Acme, 20, 10, 1", "Acme, -1, 10, 1", "Acme, 1, 0, 1", "Acme, 1, 2, 101",
            "Acme, 1, 2, 1, 130.01", "Acme, 1, 2, 1, -1", "Acme, 1, 2, 1,", "Acme, 1, 2, 1, 44, 12",
            "Acme, 1, 2", "Acme, 1, 2, ", "Acme, 1, 2, , 44", "", "   ", "not csv", new string('a', 4097) })
            Check(SystemMetrics.ParseNvidiaSmi(bad) == null, "malformed nvidia-smi CSV");
        Check(Popup.VramLabel(false, null) == "Checking GPU…" && Popup.VramLabel(true, null) == "No NVIDIA GPU" &&
            Popup.VramLabel(true, gpu) == "10.4 / 15.9 GB", "VRAM label distinguishes first probe, no GPU, and a sample");
        Check(SystemMetrics.FormatMemory(10.65, 16.3) == "10.7 / 16.3 GB", "memory format");
        Check(SystemMetrics.ReadRam().TotalPhysical > 0, "system RAM");
        Check(SystemMetrics.ReadCpuPercent() == -1, "first CPU sample has no delta");
        int cpu = -1;
        SpinWait.SpinUntil(() => (cpu = SystemMetrics.ReadCpuPercent()) >= 0, 1000);
        Check(cpu >= 0 && cpu <= 100, "CPU delta returns a system usage in range");
        Check(SystemMetrics.ShortGpuName(gpu.Name) == "RTX 5070 Ti" &&
            SystemMetrics.ShortGpuName(" AMD Radeon RX 7900 ") == "RX 7900" &&
            SystemMetrics.ShortGpuName("Acme GPU, Pro") == "Acme GPU, Pro", "short GPU names");
        using (var reader = new StringReader(new string('a', 4096) + "remaining"))
            Check(SystemMetrics.ReadProbeOutput(reader).GetAwaiter().GetResult() == new string('a', 4096) &&
                reader.Peek() == 'r', "GPU probe reader stops at 4096 characters");
        string cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        const string csv = "/d /c echo Acme GPU, 1, 2, 10, 44 & echo probe warning 1>&2";
        var probe = SystemMetrics.RunGpuProbe(cmd, csv, 2000);
        Check(probe != null && probe.Utilization == 10 && probe.TemperatureC == 44, "probe reads a successful process");
        var elapsed = Stopwatch.StartNew();
        Check(SystemMetrics.RunGpuProbe(TestPowerShell(), PowerShellArguments("Start-Sleep -Seconds 30"), 150) == null &&
            elapsed.ElapsedMilliseconds >= 150 && elapsed.ElapsedMilliseconds < 3000, "probe times out and closes its pipes");
    }

    private static void CheckGlassPopup()
    {
        Check(TrayApp.ShouldHandleTrayLeftClick(new MouseEventArgs(MouseButtons.Left, 0, 0, 0, 0)) &&
            !TrayApp.ShouldHandleTrayLeftClick(new MouseEventArgs(MouseButtons.Right, 0, 0, 0, 0)),
            "tray MouseClick handles only the left button when Clicks is zero");
        Check(Popup.EaseOutCubic(0) == 0 && Popup.EaseOutCubic(1) == 1 && Popup.EaseOutCubic(-5) == 0 &&
            Popup.EaseOutCubic(5) == 1 && Popup.EaseOutCubic(.5) > .5, "popup easing");
        var work = new Rectangle(0, 0, 1920, 1040);
        Check(Popup.AnchorAboveTaskbar(work, new Size(520, 468), 17) == new Rectangle(1383, 555, 520, 468),
            "popup anchored above the taskbar");
        bool active;
        Check(Popup.ActiveAppsSummary(false, new AppReading[0], out active) == "All quiet" && !active, "quiet apps pill");
        var config = new AppConfig("fixture-tool", "Fixture Tool", "", @"C:\Tools\demo.exe", new string[0], @"C:\Tools", 8765, null);
        var external = new AppReading(config, AppState.External, 5, null, DateTime.UtcNow, "", false, new LogBuffer(), 0);
        var starting = new AppReading(config, AppState.Starting, 0, null, default(DateTime), "", false, new LogBuffer(), 0);
        Check(Popup.ActiveAppsSummary(true, new[] { external, starting }, out active) == "2 open · RelayDock, Fixture Tool" &&
            active, "active apps pill includes running office and external apps");

        int muteClicks = 0, powerClicks = 0;
        long trayClickMs = 0;
        var deactivate = typeof(Popup).GetMethod("OnDeactivate", BindingFlags.Instance | BindingFlags.NonPublic);
        using (var popup = new Popup(() => muteClicks++, delegate { }, () => powerClicks++, delegate { },
            trayClickClock: () => trayClickMs))
        {
            Check(popup.Text == "RelayDock" && popup.Icon != null, "popup title and window icon");
            Check(!popup.WasVisibleOnTrayClick, "a new popup is not treated as recently deactivated");
            Check(popup.Controls.Count == 1 && popup.Controls[0] is TextBox, "the console is the popup's only child");
            var console = (TextBox)popup.Controls[0];
            Check(popup.ActiveTab == PopupTab.Apps && !console.Visible, "default Apps tab keeps console hidden");
            Check(console.WordWrap && console.ScrollBars == ScrollBars.Vertical && console.BorderStyle == BorderStyle.None &&
                console.BackColor.ToArgb() == Color.FromArgb(10, 17, 15).ToArgb(), "console appearance");
            var log = new LogBuffer();
            Action<ServerMode> render = mode => popup.Render(new ServerReading(mode, 0, ""), new TelemetryReading(null, false),
                DateTimeOffset.UtcNow, false, false, log);
            render(ServerMode.Off);
            Check(popup.ActiveTab == PopupTab.Apps, "render keeps the active tab");

            var smallWorkArea = new Rectangle(100, 100, 300, 200);
            popup.ShowPopover(smallWorkArea);
            Check(SpinWait.SpinUntil(() =>
            {
                Application.DoEvents();
                return popup.Visible && !popup.IsClosing && popup.Opacity >= .935;
            }, 2000), "show popover and settle");
            Check(smallWorkArea.Contains(popup.Bounds) && Math.Abs(popup.Opacity - .94) < .01,
                "shown popover stays in the small work area and settles at 94 percent opacity");
            if (SystemInformation.UIEffectsEnabled)
            {
                trayClickMs += 180;
                popup.Dismiss();
                Check(popup.Visible && popup.IsClosing && !popup.WasVisibleOnTrayClick,
                    "tray click treats an explicitly fading popover as closed");
                popup.ShowPopover(smallWorkArea);
                Check(popup.Visible && !popup.IsClosing, "popover can reopen during fade-out");
            }
            var layout = popup.LayoutCanvas();
            foreach (var area in new[] { layout.Header, layout.Metrics, layout.Tabs, layout.Body, layout.Footer })
                Check(area.Width > 0 && area.Height > 0 && popup.ClientRectangle.Contains(area), "tiny canvas section fits");
            Check(layout.Header.Bottom <= layout.Metrics.Top && layout.Metrics.Bottom <= layout.Tabs.Top &&
                layout.Tabs.Bottom <= layout.Body.Top && layout.Body.Bottom <= layout.Footer.Top, "tiny canvas sections do not overlap");

            using (var paint = new Bitmap(popup.Width, popup.Height))
            {
                popup.DrawToBitmap(paint, popup.ClientRectangle);
                var mute = new Point(layout.Header.Right - layout.Header.Width / 10, layout.Header.Top + layout.Header.Height / 2);
                SendFormClick(popup, mute);
                Check(muteClicks == 1, "canvas routes a complete click to the mute action");
                var pin = new Point(layout.Header.Right - layout.Header.Width * 3 / 10, mute.Y);
                SendFormClick(popup, pin);
                Check(popup.Pinned && muteClicks == 1, "canvas routes a click to Pin without changing Mute");
                Check(PreprocessPopupKey(popup, Keys.Tab) && PreprocessPopupKey(popup, Keys.Enter) && !popup.Pinned,
                    "Tab focuses Pin and Enter unpins");
                Check(PreprocessPopupKey(popup, Keys.Space) && popup.Pinned, "Space activates the focused Pin");
                deactivate.Invoke(popup, new object[] { EventArgs.Empty });
                Check(popup.Visible && !popup.IsClosing && popup.Pinned, "pinned popup stays open on deactivation");
                var officeTile = new Point(layout.Body.X + layout.Body.Width / 8, layout.Body.Y + layout.Body.Height / 4);
                SendFormClick(popup, officeTile);
                Check(powerClicks == 1, "canvas routes a tile click to power");
                render(ServerMode.Occupied);
                popup.DrawToBitmap(paint, popup.ClientRectangle);
                SendFormClick(popup, officeTile);
                Check(powerClicks == 1, "occupied tile rejects a canvas click");

                popup.SelectTab(PopupTab.Logs);
                popup.DrawToBitmap(paint, popup.ClientRectangle);
                Check(popup.ActiveTab == PopupTab.Logs && console.Visible && layout.Body.Contains(console.Bounds),
                    "Logs tab shows its console within the canvas frame");
                for (int i = 0; i < 40; i++) log.Add("output line " + i);
                render(ServerMode.Off);
                const int firstVisibleLine = 0xce, lineScroll = 0xb6;
                Func<int> firstLine = () => (int)Native.SendMessage(console.Handle, firstVisibleLine, IntPtr.Zero, IntPtr.Zero);
                int tail = firstLine();
                Check(tail > 5 && console.SelectionStart == console.TextLength, "console follows new output at the tail");
                Native.SendMessage(console.Handle, lineScroll, IntPtr.Zero, new IntPtr(5 - tail));
                Check(firstLine() == 5, "console is scrolled up while the caret remains at the tail");
                log.Add("output received while scrolled up");
                render(ServerMode.Off);
                Check(firstLine() == 5, "console preserves viewport on append");
                popup.SelectTab(PopupTab.Agents);
                popup.DrawToBitmap(paint, popup.ClientRectangle);
                Check(popup.ActiveTab == PopupTab.Agents && !console.Visible, "Agents tab hides console");
                popup.SelectTab(PopupTab.Apps);
                Check(popup.ActiveTab == PopupTab.Apps && !console.Visible, "back to Apps tab");
            }
            popup.Dismiss();
            Check(SpinWait.SpinUntil(() =>
            {
                Application.DoEvents();
                return !popup.Visible;
            }, 2000) && !popup.Pinned, "explicit dismissal closes and unpins the popover");
            popup.ShowPopover(smallWorkArea);
            Check(popup.Visible && !popup.IsClosing && popup.ActiveTab == PopupTab.Apps, "reopen dismissed popover");
            trayClickMs += 180; // Expire the earlier pinned deactivation before exercising the unpinned path.
            deactivate.Invoke(popup, new object[] { EventArgs.Empty });
            trayClickMs += 179;
            Check(!popup.Pinned && popup.IsClosing && popup.WasVisibleOnTrayClick,
                "tray click treats an unpinned popup as visible 179 ms after deactivation");
            trayClickMs++;
            Check(!popup.WasVisibleOnTrayClick, "tray click debounce expires 180 ms after deactivation");
            popup.ShowPopover(smallWorkArea);
            popup.Pinned = true;
            Check(PreprocessPopupKey(popup, Keys.Escape) && !popup.Pinned && (popup.IsClosing || !popup.Visible),
                "Escape dismisses a pinned popup");
        }
        CheckGlassPopupLocalAi();
    }

    private static void CheckGlassPopupLocalAi()
    {
        string repo = Path.Combine(Path.GetTempPath(), "relaydock-dock-ui-test-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(Path.Combine(repo, "visual-office"));
            var owners = new Dictionary<int, int> { { 11434, int.MaxValue }, { 1234, int.MaxValue } };
            var opened = new ConcurrentQueue<string>();
            using (var supervisor = new AppSupervisor(repo, ports =>
            {
                var scan = new Listener.PortScan();
                foreach (var pair in owners) scan.Add(pair.Key, pair.Value, Listener.BindAddress.IPv4Loopback);
                return scan;
            },
                url => opened.Enqueue(url.AbsoluteUri)))
            using (var popup = new Popup(delegate { }, delegate { }, delegate { }, delegate { }, supervisor))
            {
                Check(SpinWait.SpinUntil(() => supervisor.DockSnapshot.Discovered.Length == 2, 5000), "dock UI initial scan");
                var log = new LogBuffer();
                Action render = () => popup.Render(new ServerReading(ServerMode.Off, 0, ""),
                    new TelemetryReading(null, false), DateTimeOffset.UtcNow, false, false, log);
                var work = new Rectangle(0, 0, 1920, 1040);
                Action show = () =>
                {
                    popup.ShowPopover(work);
                    popup.Pinned = true;
                };
                show();
                Size standard = popup.Size;
                var compact = new Size(standard.Width * 320 / 520, standard.Height * 220 / 468);
                var targetsField = typeof(Popup).GetField("targets", BindingFlags.Instance | BindingFlags.NonPublic);
                var addingField = typeof(Popup).GetField("addingApp", BindingFlags.Instance | BindingFlags.NonPublic);
                var scrollField = typeof(Popup).GetField("presetScroll", BindingFlags.Instance | BindingFlags.NonPublic);
                Func<bool> adding = () => (bool)addingField.GetValue(popup);

                // Paints the current size and returns every hit target, rejecting clipped or overlapping controls.
                Func<Dictionary<string, Rectangle>> paint = () =>
                {
                    render();
                    using (var bitmap = new Bitmap(popup.Width, popup.Height))
                        popup.DrawToBitmap(bitmap, popup.ClientRectangle);
                    var found = new Dictionary<string, Rectangle>(StringComparer.Ordinal);
                    foreach (object hit in (System.Collections.IEnumerable)targetsField.GetValue(popup))
                    {
                        var key = (string)hit.GetType().GetField("Key", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(hit);
                        var bounds = (Rectangle)hit.GetType().GetField("Bounds", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(hit);
                        Check(popup.ClientRectangle.Contains(bounds), "dock control stays inside the popup: " + key);
                        // A tile is deliberately underneath its own action pills.
                        if (!key.StartsWith("tile:", StringComparison.Ordinal))
                            Check(!found.Any(other => !other.Key.StartsWith("tile:", StringComparison.Ordinal) &&
                                other.Value.IntersectsWith(bounds)), "dock controls do not overlap: " + key);
                        found.Add(key, bounds);
                    }
                    return found;
                };
                Action<string> click = key =>
                {
                    Rectangle bounds;
                    Check(paint().TryGetValue(key, out bounds), "dock control is registered: " + key);
                    SendFormClick(popup, new Point(bounds.X + bounds.Width / 2, bounds.Y + bounds.Height / 2));
                };
                Func<string, bool> configured = id => SpinWait.SpinUntil(() =>
                    supervisor.DockSnapshot.Readings.Any(app => app.Config.Id == id), 5000);

                foreach (Size size in new[] { standard, compact })
                {
                    popup.Size = size;
                    var grid = paint();
                    Check(new[] { "add-app", "reload", "quit", "discovered-open:ollama", "discovered-add:ollama",
                        "discovered-open:lm-studio", "discovered-add:lm-studio" }.All(grid.ContainsKey),
                        "detected apps and footer controls paint at both sizes");
                }

                popup.Size = standard;
                click("discovered-open:ollama");
                Check(SpinWait.SpinUntil(() => opened.Count == 1, 5000) && opened.Single() == "http://127.0.0.1:11434/" &&
                    !popup.Pinned, "detected Open dismisses and opens the loopback URL");
                show();
                click("discovered-add:lm-studio");
                Check(configured("lm-studio") && !paint().ContainsKey("discovered-add:lm-studio"),
                    "detected + Add moves the app into the dock");

                click("add-app");
                var picker = paint();
                Check(adding() && picker.ContainsKey("add-app-done") && picker.ContainsKey("preset-add:ollama") &&
                    picker.ContainsKey("preset-add:comfyui") && !picker.ContainsKey("preset-add:lm-studio") &&
                    !picker.Keys.Any(key => key.StartsWith("tile:", StringComparison.Ordinal) ||
                        key.StartsWith("discovered-", StringComparison.Ordinal)), "preset picker replaces the dock grid");
                click("preset-add:comfyui");
                Check(configured("comfyui") && !paint().ContainsKey("preset-add:comfyui") && adding(),
                    "preset + Add adds the app and keeps the picker open");

                popup.Size = compact;
                Check(!paint().ContainsKey("preset-add:subloom") && (int)scrollField.GetValue(popup) == 0,
                    "compact picker starts at the top");
                for (int i = 0; i < 6; i++) PreprocessPopupKey(popup, Keys.PageDown);
                Check((int)scrollField.GetValue(popup) > 0 && paint().ContainsKey("preset-add:subloom"),
                    "PageDown reaches the last preset");
                Native.SendMessage(popup.Handle, 0x0100, new IntPtr((int)Keys.PageUp), IntPtr.Zero);
                Check(PreprocessPopupKey(popup, Keys.Tab) && PreprocessPopupKey(popup, Keys.Tab), "Tab cycles in the picker");

                Check(PreprocessPopupKey(popup, Keys.Escape) && !adding() && popup.Visible && !popup.IsClosing && popup.Pinned,
                    "Escape closes the picker before the popup");
                click("add-app");
                popup.SelectTab(PopupTab.Agents);
                Check(!adding(), "leaving the Apps tab closes the picker");
                popup.SelectTab(PopupTab.Apps);
                click("add-app");
                show();
                Check(!adding() && (int)scrollField.GetValue(popup) == 0, "ShowPopover resets the picker");
                popup.Size = standard;
                click("add-app");
                click("add-app-done");
                Check(!adding() && paint().ContainsKey("discovered-add:ollama"), "Done returns to the dock grid");

                File.WriteAllText(Path.Combine(repo, @"visual-office\office-apps.json"), Json.Serializer().Serialize(new
                {
                    apps = Enumerable.Range(0, 12).Select(i => new
                        { id = "fixture-" + i, name = "Fixture " + i, exe = @"C:\Tools\fixture.exe" }).ToArray()
                }));
                supervisor.Reload();
                Check(SpinWait.SpinUntil(() => supervisor.DockSnapshot.Readings.Length == 12, 5000), "full dock loaded");
                paint();
                for (int i = 0; i < 6; i++) PreprocessPopupKey(popup, Keys.PageDown);
                var fullGrid = paint();
                Check(fullGrid.ContainsKey("discovered-open:ollama") && fullGrid.ContainsKey("discovered-open:lm-studio") &&
                    !fullGrid.Keys.Any(key => key.StartsWith("discovered-add:", StringComparison.Ordinal)),
                    "visible detected tiles offer no add when the dock is full");
                click("add-app");
                Check(!paint().Keys.Any(key => key.StartsWith("preset-add:", StringComparison.Ordinal)),
                    "a full dock offers no preset add");
                popup.Size = compact;
                paint();
            }
        }
        finally { if (Directory.Exists(repo)) Directory.Delete(repo, true); }
    }

    private static bool PreprocessPopupKey(Popup popup, Keys key)
    {
        var message = Message.Create(popup.Handle, 0x0100, new IntPtr((int)key), IntPtr.Zero); // WM_KEYDOWN
        return popup.PreProcessMessage(ref message);
    }

    private static void SendFormClick(Form form, Point location)
    {
        var point = new IntPtr((location.Y << 16) | location.X);
        Native.SendMessage(form.Handle, 0x0201, new IntPtr(1), point);
        Native.SendMessage(form.Handle, 0x0202, IntPtr.Zero, point);
    }

    private static void CheckMiniHud(DateTimeOffset now, JavaScriptSerializer serializer)
    {
        CheckHudPreferences();
        CheckHudMenuInput();

        var work = new Rectangle(0, 0, 1920, 1040);
        Func<int, int, int, Rectangle> snap = (x, y, height) =>
            MiniHud.SnapAndClamp(new Rectangle(x, y, 300, height), work, 16, 14);
        Check(snap(-500, -500, 32) == new Rectangle(14, 14, 300, 32) &&
            snap(5000, 5000, 32) == new Rectangle(1606, 994, 300, 32), "HUD off-screen clamp");
        Check(snap(16, 500, 32).X == 14 && snap(17, 500, 32).X == 17 && snap(1604, 500, 32).X == 1606 &&
            snap(1603, 500, 32).X == 1603 && snap(500, 16, 32).Y == 14 && snap(500, 992, 32).Y == 994 &&
            snap(500, 991, 32).Y == 991, "HUD 16px edge snap");
        Check(snap(500, 994, 130) == new Rectangle(500, 896, 300, 130), "HUD grows upward at the bottom edge");
        Check(MiniHud.SnapAndClamp(new Rectangle(-2500, 950, 300, 130), new Rectangle(-1920, 0, 1920, 1040), 0, 0) ==
            new Rectangle(-1920, 910, 300, 130), "HUD clamp on a negative-origin monitor");
        var pillSize = new Size(352, 32);
        Check(MiniHud.AnchorFor(new Rectangle(500, 896, 300, 130), work, pillSize, 14) == new Point(500, 994) &&
            MiniHud.AnchorFor(new Rectangle(500, 400, 300, 130), work, pillSize, 14) == new Point(500, 400) &&
            MiniHud.AnchorFor(new Rectangle(1486, 896, 420, 130), work, pillSize, 14) == new Point(1554, 994), "HUD drop anchor");

        Func<string, string, int, AgentRow> row = (role, label, seconds) =>
            new AgentRow(role + label, "RelayDock", label, "Working", role, now.AddSeconds(-seconds));
        var neon = row("neon", "Antigravity · Neon", 900);
        var sonnet = row("claude", "Claude · Sonnet", 45);
        var sol = row("codex", "Codex · Sol", 312);
        var luna = row("luna", "Codex · Luna", 400);
        var extra = row("extra", "Synthesis", 10);
        Func<AgentRow[], Snapshot> snapshotOf = agents =>
        {
            var result = Snapshot.Parse("{\"projects\":{}}", serializer);
            result.Agents.AddRange(agents);
            return result;
        };
        Func<ServerMode, Snapshot, bool, string> pill = (mode, snapshot, old) =>
            MiniHud.FormatPillSummary(mode, new TelemetryReading(snapshot, old), now);
        Check(pill(ServerMode.Running, snapshotOf(new[] { sonnet }), false) == "1 active · Sonnet 00m 45s", "HUD single agent");
        Check(pill(ServerMode.Running, snapshotOf(new[] { neon, sonnet, sol }), false) == "3 active · Sol 05m 12s",
            "HUD overdue priority");
        Check(pill(ServerMode.Running, snapshotOf(new[] { sol, luna }), false) == "2 active · Luna 06m 40s", "HUD longest overdue");
        Check(pill(ServerMode.Running, snapshotOf(new[] { neon, sonnet }), false) == "2 active · Sonnet 00m 45s" &&
            pill(ServerMode.Running, snapshotOf(new[] { neon }), false) == "1 active · Neon 15m 00s", "HUD lead fallback");
        Check(pill(ServerMode.Running, snapshotOf(new AgentRow[0]), false) == "Running · 0 active" &&
            pill(ServerMode.Running, null, false) == "Waiting for data…", "HUD idle");
        Check(pill(ServerMode.Running, snapshotOf(new[] { sonnet, sol }), true) == "2 active · Stale >20s" &&
            pill(ServerMode.Running, snapshotOf(new AgentRow[0]), true) == "Stale >20s", "HUD stale");
        Check(pill(ServerMode.Off, null, false) == "Off" && pill(ServerMode.Occupied, null, false) == "Port 4173 busy" &&
            pill(ServerMode.Starting, null, false) == "Starting…" &&
            pill(ServerMode.Unknown, null, false) == "Unknown status", "HUD server states");

        var all = new[] { neon, sonnet, sol, extra, luna };
        var visible = MiniHud.SelectVisibleRows(all, now, MiniHud.MaxRows);
        Check(MiniHud.MaxRows == 4 && visible.SequenceEqual(new[] { sol, luna, neon, sonnet }) &&
            all.Length - visible.Count == 1, "HUD visible rows");
        Check(MiniHud.SelectVisibleRows(new[] { sonnet }, now, MiniHud.MaxRows).Single() == sonnet, "HUD short list");

        long monotonicMs = 0;
        bool hovered = false;
        int dockClicks = 0, moves = 0;
        using (var hud = new MiniHud(delegate { }, delegate { }, delegate { }, () => moves++,
            () => monotonicMs, () => hovered, () => dockClicks++))
        {
            Check(hud.Text == "RelayDock Mini-HUD" && hud.Icon != null, "HUD title and window icon");
            Check(hud.ActivationSuppressed, "HUD shows without activation");
            Check(Native.SendMessage(hud.Handle, 0x0021, IntPtr.Zero, IntPtr.Zero) == (IntPtr)3, "HUD refuses mouse activation");
            var observed = new TelemetryReading(snapshotOf(all), false);
            hud.Render(ServerMode.Running, observed, now, true);
            hud.Place(work);
            Rectangle initial = hud.Bounds;
            Check(initial.Width == hud.CollapsedWidth && work.Contains(initial) && initial.Right < work.Right &&
                initial.Top > work.Top, "HUD default position");
            Check(hud.DockLabel == "Apps", "HUD Dock button label with zero open apps");
            hud.Render(ServerMode.Running, observed, now, true, 2);
            Check(hud.DockLabel == "Apps · 2", "HUD Dock button label with two open apps");
            var dock = hud.DockBounds;
            Check(dock.Width > 0 && hud.ClientRectangle.Contains(dock) && dock.Right < hud.ClientSize.Width,
                "HUD Apps hit area fits before the chevron");
            var dockCenter = new Point(dock.Left + dock.Width / 2, dock.Top + dock.Height / 2);
            Native.SendMessage(hud.Handle, 0x0200, IntPtr.Zero, new IntPtr((dockCenter.Y << 16) | dockCenter.X));
            Check(hud.Cursor == Cursors.Hand, "HUD Apps hover uses a hand cursor");
            SendFormClick(hud, new Point(dock.Left - 1, dockCenter.Y));
            Check(dockClicks == 0, "HUD ignores a click outside Apps");
            SendFormClick(hud, dockCenter);
            Check(dockClicks == 1 && moves == 0 && hud.Bounds == initial, "HUD Apps click toggles the Dock immediately without dragging");
            hud.Expanded = true;
            hud.Place(work);
            Check(hud.Width == hud.ExpandedWidth && work.Contains(hud.Bounds) && hud.Right == initial.Right &&
                hud.Top == initial.Top && !hud.FlowAnimationActive, "HUD default expansion and hidden timer");
            hud.Expanded = false;
            hud.PillAnchor = new Point(work.Right - initial.Width, work.Bottom - initial.Height);
            hud.Place(work);
            Rectangle low = hud.Bounds;
            hud.Expanded = true;
            hud.Place(work);
            Check(work.Contains(hud.Bounds) && hud.Width == hud.ExpandedWidth && hud.Width > low.Width &&
                hud.Height > low.Height && hud.Bottom == low.Bottom && hud.Right == low.Right, "HUD expands upward and leftward");
            int freshHeight = hud.Height;
            using (var bitmap = new Bitmap(hud.Width, hud.Height))
                hud.DrawToBitmap(bitmap, new Rectangle(Point.Empty, hud.Size));
            hud.Show();
            Check(hud.Visible && hud.FlowAnimationActive, "visible expanded HUD animates");
            hud.Render(ServerMode.Running, new TelemetryReading(observed.Snapshot, true), now, false);
            Check(!hud.FlowAnimationActive, "rendering stale telemetry stops animation immediately");
            hud.Place(work);
            Check(hud.Height > freshHeight, "HUD stale row");
            hud.Render(ServerMode.Running, observed, now, false);
            Check(hud.FlowAnimationActive, "fresh HUD resumes animation");
            hud.Render(ServerMode.Running, new TelemetryReading(snapshotOf(new AgentRow[0]), false), now, false);
            Check(!hud.FlowAnimationActive, "rendering an empty snapshot stops animation immediately");
            hud.Render(ServerMode.Running, observed, now, false);
            hud.Expanded = false;
            Check(!hud.FlowAnimationActive, "collapsing stops animation immediately");
            hud.Place(work);
            hud.Expanded = true;
            Check(hud.FlowAnimationActive, "expanding resumes animation");
            hud.Hide();
            Check(!hud.FlowAnimationActive, "hiding stops animation");
            hud.Expanded = false;
            hud.Place(work);
            Check(hud.Bounds == low && !hud.Visible, "HUD collapses to its anchor");
            hud.Expanded = true;
            hud.Place(work);
            hud.Show();

            Action<long> tick = at =>
            {
                monotonicMs = at;
                hud.Render(ServerMode.Running, observed, now, true);
                hud.Place(work);
            };
            Func<double, bool> hasOpacity = value => Math.Abs(hud.Opacity - value) < 0.00001;
            Func<bool> atRest = () => !hud.IsDimmed && hasOpacity(0.94) && hud.FlowAnimationActive;
            Check(hud.AutoDimEnabled && atRest() && hud.AutoDimTimersActive, "HUD awake at 0ms");
            tick(29999);
            Check(atRest(), "HUD awake at 29999ms");
            tick(30000);
            Check(hud.IsDimmed && hasOpacity(0.94) && !hud.FlowAnimationActive && hud.AutoDimTimersActive,
                "HUD starts fade and pauses flow at 30000ms");
            for (int elapsed = 33; elapsed <= 297; elapsed += 33)
            {
                double previous = hud.Opacity;
                tick(30000 + elapsed);
                Check(hasOpacity(previous), "HUD ticks leave the fade to its timer");
                hud.AdvanceFade();
                Check(hud.Opacity < previous && (elapsed < 280 ? hud.Opacity > 0.58 : hasOpacity(0.58)),
                    "HUD fades monotonically to 0.58");
            }
            tick(35000);
            Check(hud.IsDimmed && hasOpacity(0.58) && !hud.FlowAnimationActive && !hud.AutoDimTimersActive,
                "HUD holds dim opacity across render and place");
            hud.Wake();
            Check(atRest(), "HUD watchdog wakes immediately at rest opacity");
            tick(64999);
            Check(atRest(), "HUD watchdog resets the full countdown");
            tick(65000);
            Check(hud.IsDimmed, "HUD dims again 30s after watchdog wake");
            hud.AutoDimEnabled = false;
            Check(atRest() && !hud.AutoDimTimersActive, "disabling auto-dim cancels the fade and resumes flow");
            tick(96000);
            Check(atRest(), "HUD stays awake when auto-dim is disabled");

            hud.AutoDimEnabled = true;
            tick(126000);
            hovered = true;
            hud.Place(work);
            Check(!hud.IsDimmed && hasOpacity(1.0) && hud.FlowAnimationActive, "hover cancels dimming immediately");
            tick(157000);
            Check(!hud.IsDimmed && hasOpacity(1.0), "HUD stays awake while hovered");
            hovered = false;
            hud.Place(work);
            Check(atRest(), "leaving hover restores rest opacity");
            tick(186999);
            Check(atRest(), "leaving hover starts a full countdown");
            hud.MenuOpen = true;
            tick(218000);
            Check(atRest() && !hud.AutoDimTimersActive, "HUD stays awake while its menu is open");
            hud.MenuOpen = false;
            tick(248000);
            Check(hud.IsDimmed && hud.AutoDimTimersActive, "closing HUD menu rearms dimming");
            hud.Hide();
            Check(!hud.IsDimmed && !hud.AutoDimTimersActive && !hud.FlowAnimationActive, "hiding cancels dimming and stops timers");
            tick(280000);
            hud.Show();
            Check(atRest() && hud.AutoDimTimersActive, "showing HUD starts awake with a fresh countdown");
            tick(310000);
            Check(hud.IsDimmed && hud.AutoDimTimersActive, "HUD has an active fade before disposal");
            hud.Dispose();
            Check(hud.IsDisposed && !hud.FlowAnimationActive && !hud.AutoDimTimersActive, "HUD dispose stops all timers");
        }
    }

    private static void CheckHudPreferences()
    {
        string repo = Path.Combine(Path.GetTempPath(), "RelayDock HUD fixture " + Guid.NewGuid().ToString("N"));
        string runs = Path.Combine(repo, "runs");
        string lab = Path.Combine(runs, "phase3a-lab");
        string state = Path.Combine(lab, "relaydock-state.json");
        string legacyState = Path.Combine(lab, "izu-tray-state.json");
        Directory.CreateDirectory(lab);
        try
        {
            var missing = TrayState.LoadPreferences(state);
            Check(!missing.Muted && missing.HudPinned && !missing.HudExpanded && missing.HudAutoDim &&
                missing.HudX == null && missing.HudY == null && !File.Exists(state), "HUD defaults");
            const string legacyJson = "{\"muted\":true,\"hudPinned\":false,\"hudExpanded\":true,\"hudAutoDim\":false,\"hudX\":-1500,\"hudY\":20}";
            File.WriteAllText(legacyState, legacyJson);
            var migrated = TrayState.LoadPreferences(state);
            Check(migrated.Muted && !migrated.HudPinned && migrated.HudExpanded && !migrated.HudAutoDim &&
                migrated.HudX == -1500 && migrated.HudY == 20 && File.Exists(state) &&
                File.ReadAllText(legacyState) == legacyJson, "legacy HUD preferences migrate to the new state file");
            File.WriteAllText(legacyState, "{\"muted\":false}");
            Check(TrayState.LoadPreferences(state).Muted, "migrated preferences take precedence over the legacy file");
            TrayState.Write(state, new TrayPreferences
                { HudPinned = true, HudExpanded = true, HudAutoDim = false, HudX = -1500, HudY = 20 });
            TrayState.Write(state, true);
            var saved = TrayState.ReadPreferences(state);
            Check(saved.Muted && saved.HudPinned && saved.HudExpanded && !saved.HudAutoDim &&
                saved.HudX == -1500 && saved.HudY == 20 && !File.Exists(state + ".tmp"), "HUD preferences round-trip with auto-dim off");
            saved.HudAutoDim = true;
            TrayState.Write(state, saved);
            Check(TrayState.ReadPreferences(state).HudAutoDim && File.ReadAllText(state).Contains("\"hudAutoDim\":true"),
                "HUD preferences round-trip with auto-dim on");
            using (var signal = new EventWaitHandle(true, EventResetMode.AutoReset))
            using (var app = new TrayApp(repo, signal, false, delegate { return new Listener(ServerMode.Off); }))
                Check(!signal.WaitOne(0) && !app.PopupVisible && !app.HudVisible,
                    "headless app consumes the show signal and keeps the popup and pinned HUD hidden");
            File.WriteAllText(state, "{\"muted\":true}");
            var legacy = TrayState.ReadPreferences(state);
            Check(legacy.Muted && legacy.HudPinned && !legacy.HudExpanded && legacy.HudAutoDim && legacy.HudX == null,
                "legacy tray state");
            File.WriteAllText(state, "{\"hudPinned\":false}");
            TrayState.Write(state, true);
            Check(!TrayState.ReadPreferences(state).HudPinned && File.ReadAllText(state).Contains("\"hudPinned\":false"),
                "an explicit unpinned HUD survives a preference round-trip");
            File.WriteAllText(state, "{\"hudAutoDim\":\"false\"}");
            Check(TrayState.ReadPreferences(state).HudAutoDim, "invalid auto-dim value defaults to on");
            File.WriteAllText(state, "{");
            var corrupt = TrayState.LoadPreferences(state);
            Check(!corrupt.Muted && corrupt.HudPinned && corrupt.HudAutoDim, "corrupt tray state");
        }
        finally
        {
            File.Delete(state);
            File.Delete(legacyState);
            Directory.Delete(lab);
            Directory.Delete(runs);
            Directory.Delete(repo);
        }
    }

    private static void CheckHudMenuInput()
    {
        var transitions = new Dictionary<int, short> { { 0x01, 1 }, { 0x02, 1 }, { 0x04, 1 }, { (int)Keys.Escape, 1 } };
        Func<int, short> read = key =>
        {
            short state = transitions[key];
            transitions[key] = (short)(state & ~1);
            return state;
        };
        TrayApp.FlushHudMenuInput(read);
        Check(transitions.Values.All(state => state == 0), "HUD menu clears pre-opening key transitions");
        foreach (int button in new[] { 0x01, 0x02, 0x04 })
        {
            transitions[button] = 1;
            Check(!TrayApp.HudMenuInputDismisses(read, false) && !TrayApp.HudMenuInputDismisses(read, true),
                "an inside tap is consumed without closing the HUD menu");
            transitions[button] = 1;
            Check(TrayApp.HudMenuInputDismisses(read, true), "a fast outside tap closes the HUD menu");
        }
        transitions[(int)Keys.Escape] = 1;
        Check(TrayApp.HudMenuInputDismisses(read, false), "a fast Escape tap closes the HUD menu");
        transitions[0x01] = short.MinValue;
        Check(TrayApp.HudMenuInputDismisses(read, true), "a held outside button still closes the HUD menu");
    }

    private static void CheckTransport()
    {
        // Use an ephemeral loopback port. The live lab and interactive tray are never contacted.
        var server = new TcpListener(IPAddress.Loopback, 0);
        server.Start();
        try
        {
            int port = ((IPEndPoint)server.LocalEndpoint).Port;
            using (var process = Process.GetCurrentProcess())
                Check(Listener.ReadPort(port).Pid == process.Id, "IPv4 listener owner");
            using (var telemetry = new Telemetry("http://127.0.0.1:" + port))
            {
                telemetry.SetServer(1);
                using (var first = Accept(server, "stream", port))
                    WriteResponse(first, "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");

                const string poll = "{\"projects\":{\"fixture\":{}}}";
                using (var fallback = Accept(server, "watch", port))
                    WriteResponse(fallback, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: "
                        + poll.Length + "\r\n\r\n" + poll);
                Check(SpinWait.SpinUntil(delegate
                {
                    var current = telemetry.Reading.Snapshot;
                    return current != null && current.Projects == 1;
                }, 1500), "watch fallback");

                using (var retry = Accept(server, "stream", port))
                {
                    WriteResponse(retry, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
                        + ": heartbeat\r\nevent: snapshot\r\ndata: {\"projects\":{}}\r\n\r\n");
                    Check(SpinWait.SpinUntil(delegate
                    {
                        var current = telemetry.Reading.Snapshot;
                        return current != null && current.Projects == 0;
                    }, 1500), "SSE recovery");
                    telemetry.SetServer(0);
                    var cleared = telemetry.Reading;
                    Check(cleared.Snapshot == null && !cleared.IsStale, "discard snapshot after ownership changes");
                }
            }
        }
        finally { server.Stop(); }

        CheckStreamFallback("SSE heartbeat without snapshot", 800, delegate(TcpClient stream, TcpListener listener)
        {
            var waiting = Stopwatch.StartNew();
            while (waiting.ElapsedMilliseconds < 1500 && !listener.Server.Poll(0, SelectMode.SelectRead))
            {
                WriteResponse(stream, ": heartbeat\n\n");
                if (listener.Server.Poll(100000, SelectMode.SelectRead)) break;
            }
        });
        CheckStreamFallback("oversized unterminated SSE line", 15000, delegate(TcpClient stream, TcpListener listener)
        {
            WriteResponse(stream, ":" + new string('x', Json.Limit + 4096));
        });
        CheckStreamFallback("oversized SSE event", 15000, delegate(TcpClient stream, TcpListener listener)
        {
            string line = "data: " + new string('x', Json.Limit / 2) + "\n";
            WriteResponse(stream, line + line);
        });
        CheckStreamFallback("deadline after the last valid SSE snapshot", 1200, delegate(TcpClient stream, TcpListener listener)
        {
            for (int i = 0; i < 5; i++)
            {
                WriteResponse(stream, "event: snapshot\r\ndata: {\"projects\":{}}\r\n\r\n");
                Check(!listener.Server.Poll(350000, SelectMode.SelectRead), "valid snapshots must refresh the deadline");
            }
        });
    }

    private static void CheckStreamFallback(string check, int staleMilliseconds, Action<TcpClient, TcpListener> send)
    {
        var server = new TcpListener(IPAddress.Loopback, 0);
        server.Start();
        try
        {
            int port = ((IPEndPoint)server.LocalEndpoint).Port;
            using (var telemetry = new Telemetry("http://127.0.0.1:" + port, staleMilliseconds))
            {
                telemetry.SetServer(1);
                using (var stream = Accept(server, "stream", port))
                {
                    stream.SendTimeout = 2000;
                    WriteResponse(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n");
                    try { send(stream, server); }
                    catch (IOException) { } // The client can abort while the fixture is still writing.
                    Check(server.Server.Poll(3000000, SelectMode.SelectRead), check + " never fell back to watch");
                    const string poll = "{\"projects\":{\"fixture\":{}}}";
                    using (var fallback = Accept(server, "watch", port))
                        WriteResponse(fallback, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: "
                            + poll.Length + "\r\n\r\n" + poll);
                    Check(SpinWait.SpinUntil(delegate
                    {
                        var current = telemetry.Reading.Snapshot;
                        return current != null && current.Projects == 1;
                    }, 1500), check + " watch snapshot");
                }
            }
        }
        finally { server.Stop(); }
    }

    private static void CheckStaleTelemetry(DateTimeOffset now)
    {
        const string headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
        const string projects = "\"fixture\":{\"roles\":{\"codex\":{\"active\":true,\"startedAt\":\"2026-12-03T08:00:00Z\"},"
            + "\"claude\":{\"active\":true,\"startedAt\":\"2026-12-03T08:00:01Z\"}}}";
        const string first = "event: snapshot\r\ndata: {\"projects\":{" + projects + "}}\r\n\r\n";
        const string next = "event: snapshot\r\ndata: {\"projects\":{" + projects + ",\"second\":{}}}\r\n\r\n";
        const string empty = "event: snapshot\r\ndata: {\"projects\":{}}\r\n\r\n";
        var server = new TcpListener(IPAddress.Loopback, 0);
        server.Start();
        try
        {
            int port = ((IPEndPoint)server.LocalEndpoint).Port;
            using (var changedSignal = new AutoResetEvent(false))
            using (var telemetry = new Telemetry("http://127.0.0.1:" + port, staleAfterMilliseconds: 750,
                updated: delegate { changedSignal.Set(); }))
            {
                telemetry.SetServer(1);
                using (var stream = Accept(server, "stream", port))
                {
                    WriteResponse(stream, headers + first);
                    Check(changedSignal.WaitOne(1500), "initial telemetry snapshot notification");
                    var fresh = telemetry.Reading;
                    Check(!fresh.IsStale && fresh.Snapshot.Agents.Count == 2, "fresh telemetry reading");
                    var ledger = new AlertLedger();
                    Check(ledger.Update(fresh.Snapshot, ServerMode.Running, 0, now, false, fresh.IsStale).Count == 1 &&
                        ledger.HasWatchdog, "initial watchdog alert");

                    Check(changedSignal.WaitOne(2500), "stale notification without further snapshots");
                    var stale = telemetry.Reading;
                    Check(stale.IsStale && ReferenceEquals(fresh.Snapshot, stale.Snapshot), "retain snapshot while stale");
                    var later = now.AddSeconds(1);
                    Check(ledger.Update(stale.Snapshot, ServerMode.Running, 0, later, false, stale.IsStale).Count == 0 &&
                        ledger.HasWatchdog, "stale reading suppresses new alerts and preserves the watchdog");

                    WriteResponse(stream, next);
                    Check(changedSignal.WaitOne(1500), "recovered telemetry notification");
                    var recovered = telemetry.Reading;
                    Check(recovered.Snapshot != null && recovered.Snapshot.Projects == 2 && !recovered.IsStale,
                        "fresh snapshot clears staleness");
                    Check(ledger.Update(recovered.Snapshot, ServerMode.Running, 0, later, false, recovered.IsStale).Single() ==
                        "An agent has been running over 5 minutes. Click to open RelayDock." &&
                        ledger.Update(recovered.Snapshot, ServerMode.Running, 0, later, false).Count == 0,
                        "recovery alerts once for newly overdue agents");

                    WriteResponse(stream, empty);
                    Check(changedSignal.WaitOne(1500), "empty snapshot notification");
                    var noAgents = telemetry.Reading;
                    Check(noAgents.Snapshot != null && noAgents.Snapshot.Agents.Count == 0 && !noAgents.IsStale,
                        "notification sees the fresh empty snapshot");

                    telemetry.SetServer(2);
                    Check(changedSignal.WaitOne(0), "PID replacement notification");
                    var changed = telemetry.Reading;
                    Check(changed.Snapshot == null && !changed.IsStale, "PID replacement clears the reading");
                }
                using (var stream = Accept(server, "stream", port))
                {
                    WriteResponse(stream, headers + first);
                    Check(changedSignal.WaitOne(1500) && telemetry.Reading.Snapshot != null, "replacement owner snapshot notification");
                    Check(changedSignal.WaitOne(2500) && telemetry.Reading.IsStale, "replacement owner stale notification");
                    telemetry.SetServer(0);
                    Check(changedSignal.WaitOne(0), "server stop notification");
                    var stopped = telemetry.Reading;
                    Check(stopped.Snapshot == null && !stopped.IsStale, "stopping clears stale telemetry");
                }
            }
        }
        finally { server.Stop(); }
    }

    private static TcpClient Accept(TcpListener server, string endpoint, int port)
    {
        Check(server.Server.Poll(5000000, SelectMode.SelectRead), "request for " + endpoint);
        var client = server.AcceptTcpClient();
        try
        {
            var stream = client.GetStream();
            stream.ReadTimeout = 2000;
            using (var reader = new StreamReader(stream, Encoding.ASCII, false, 1024, true))
            {
                Check(reader.ReadLine() == "GET /__izu/" + endpoint + " HTTP/1.1", "request path");
                bool host = false, origin = false;
                string line;
                while (!string.IsNullOrEmpty(line = reader.ReadLine()))
                {
                    host |= string.Equals(line, "Host: 127.0.0.1:" + port, StringComparison.OrdinalIgnoreCase);
                    origin |= line.StartsWith("Origin:", StringComparison.OrdinalIgnoreCase);
                }
                Check(host && !origin, "loopback request headers");
            }
            return client;
        }
        catch
        {
            client.Dispose();
            throw;
        }
    }

    private static void WriteResponse(TcpClient client, string response)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(response);
        client.GetStream().Write(bytes, 0, bytes.Length);
    }
}
