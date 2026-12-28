using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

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

internal enum ServerMode { Unknown, Off, Running, Occupied, Starting, Standalone }
internal enum ServerAction { None, Start, Stop, Restart, StopAndExit }

internal sealed class Listener
{
    private static readonly Regex AbsoluteWindowsPath = new Regex(
        @"\A(?:[A-Za-z]:[\\/]|\\\\(?!\.{1,2}\\)[^\\/?*:]+\\(?!\.{1,2}(?:[\\/]|\z))[^\\/?*:]+(?=[\\/]|\z))");

    internal readonly ServerMode Mode;
    internal readonly int Pid;

    internal Listener(ServerMode mode, int pid = 0) { Mode = mode; Pid = pid; }

    internal static Listener Inspect(string labApp)
    {
        var bound = ReadPort();
        if (bound.Pid != 0 && IsServer(bound.Pid, labApp)) return new Listener(ServerMode.Running, bound.Pid);
        return new Listener(bound.Mode);
    }

    internal static bool Stop(int expectedPid, string labApp, Action terminating)
    {
        var bound = ReadPort();
        if (bound.Mode == ServerMode.Off) return true;
        if (expectedPid == 0 || bound.Pid != expectedPid) return false;
        using (var process = Process.GetProcessById(bound.Pid))
        {
            // A held process handle pins the original process object through the WMI and listener rechecks.
            IntPtr handle = process.Handle;
            if (process.HasExited || !IsServer(bound.Pid, labApp) || ReadPort().Pid != bound.Pid) return false;
            if (!Native.TerminateProcess(handle, 1)) return false;
            terminating();
            return process.WaitForExit(2500);
        }
    }

    internal static bool IsServerCommand(string name, string command, string labApp)
    {
        if (!string.Equals(name, "node.exe", StringComparison.OrdinalIgnoreCase) || string.IsNullOrWhiteSpace(command)) return false;
        int count;
        IntPtr argv = Native.CommandLineToArgvW(command, out count);
        if (argv == IntPtr.Zero) return false;
        try
        {
            if (count < 4) return false;
            string script = Argument(argv, 1);
            if (!IsFullyQualifiedWindowsPath(script)) return false;
            script = Path.GetFullPath(script);
            if (!string.Equals(script, Path.Combine(labApp, "server.mjs"), StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(script, Path.Combine(labApp, @"node_modules\vite\bin\vite.js"), StringComparison.OrdinalIgnoreCase))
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

    private static bool IsServer(int pid, string labApp)
    {
        var options = new EnumerationOptions { Timeout = TimeSpan.FromSeconds(2), ReturnImmediately = true };
        using (var search = new ManagementObjectSearcher(new ManagementScope(@"root\cimv2"),
            new ObjectQuery("SELECT Name, CommandLine FROM Win32_Process WHERE ProcessId=" + pid), options))
        using (var results = search.Get())
        {
            foreach (ManagementBaseObject item in results)
                using (item) return IsServerCommand(item["Name"] as string, item["CommandLine"] as string, labApp);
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
    private readonly string repo, labApp;
    private readonly Func<Listener> inspect;
    private readonly Telemetry telemetry;
    private readonly Thread thread;
    private readonly object sync = new object();
    private readonly AutoResetEvent wake = new AutoResetEvent(false);
    private readonly ServerLogTail stdout, stderr;
    private volatile bool closing;
    private int command;
    private Process launcher;
    private AppJob launchJob;
    private Stopwatch launching;
    private readonly Func<long> elapsed;
    private bool wasRunning;
    private int unexpectedStops;
    private string notice = "";
    internal volatile bool ExitRequested;
    internal volatile ServerReading Reading = new ServerReading(ServerMode.Unknown, 0, "");
    internal volatile bool LogsVisible;
    internal readonly LogBuffer Log = new LogBuffer();

    internal ServerMonitor(string repo, Telemetry telemetry, Func<Listener> inspect = null, Func<long> elapsed = null)
    {
        this.elapsed = elapsed ?? (() => launching.ElapsedMilliseconds);
        this.repo = repo;
        this.telemetry = telemetry;
        if (repo == null)
        {
            Reading = new ServerReading(ServerMode.Standalone, 0, "");
            return;
        }
        string lab = Path.Combine(repo, @"runs\phase3a-lab");
        stdout = new ServerLogTail(Path.Combine(lab, "desktop-control.out.log"), Log);
        stderr = new ServerLogTail(Path.Combine(lab, "desktop-control.err.log"), Log);
        labApp = Path.Combine(repo, @"runs\phase3a-lab\app");
        this.inspect = inspect ?? delegate { return Listener.Inspect(labApp); };
        thread = new Thread(Work) { IsBackground = true, Name = "RelayDock server control" };
        thread.Start();
    }

    internal bool Busy { get { return Volatile.Read(ref command) != 0; } }

    internal void Request(ServerAction action)
    {
        if (repo == null) return;
        lock (sync)
            if (!closing && Interlocked.CompareExchange(ref command, (int)action, 0) == 0) wake.Set();
    }

    internal Listener Inspect()
    {
        if (repo == null) return new Listener(ServerMode.Standalone);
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
            if (launcher != null) CancelStart();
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
            if (bound.Mode == ServerMode.Running)
            {
                // A healthy Office server must survive closing the tray.
                try { launchJob.SetKillOnClose(false); FinishStart(); notice = ""; }
                catch (Win32Exception) { CancelStart(); notice = StartFailure; }
            }
            else if (launcher.HasExited) { CancelStart(); notice = StartFailure; }
            else if (elapsed() >= 60000) { CancelStart(); notice = "Server startup timed out after 60 seconds."; }
            else
            {
                mode = ServerMode.Starting;
                if (elapsed() >= 30000) notice = "The server is taking longer than expected to start.";
            }
        }
        telemetry.SetServer(bound.Pid);
        Reading = new ServerReading(mode, unexpectedStops, notice);
        return mode;
    }

    private void FinishStart()
    {
        launchJob.Dispose();
        launcher.Dispose();
        launchJob = null;
        launcher = null;
        launching = null;
    }

    private void CancelStart()
    {
        launchJob.TerminateAndDispose();
        FinishStart();
        notice = "Server startup cancelled.";
    }

    private void Act(ServerAction action)
    {
        if (closing) return;
        if (launcher != null)
        {
            if (action == ServerAction.Stop || action == ServerAction.StopAndExit)
            {
                CancelStart();
                if (action == ServerAction.StopAndExit) ExitRequested = true;
            }
            return;
        }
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
            !Listener.Stop(current.Pid, labApp, delegate { wasRunning = false; telemetry.SetServer(0); })))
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
            launchJob = new AppJob();
            launcher = StartLauncher(repo, launchJob);
            stdout.Reset();
            stderr.Reset();
            launching = Stopwatch.StartNew();
        }
        catch (Exception)
        {
            if (launcher != null) CancelStart();
            else if (launchJob != null) { launchJob.Dispose(); launchJob = null; }
            notice = StartFailure;
        }
    }

    internal static Process StartLauncher(string repo, AppJob job)
    {
        if (repo == null) return null;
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
        // Assign before resuming cmd so even its earliest descendants are owned.
        var variables = start.EnvironmentVariables;
        string environment = string.Join("\0", variables.Keys.Cast<string>().OrderBy(key => key, StringComparer.OrdinalIgnoreCase)
            .Select(key => key + "=" + variables[key])) + "\0";
        IntPtr block = Marshal.StringToHGlobalUni(environment);
        var info = new Native.StartupInfoEx();
        info.Startup.Size = Marshal.SizeOf(typeof(Native.StartupInfo));
        var child = new Native.ProcessInformation();
        Process process = null;
        try
        {
            const uint suspended = 4, unicode = 0x400, noWindow = 0x08000000;
            var commandLine = new StringBuilder(ManagedAppProcess.QuoteArg(start.FileName) + " " + start.Arguments);
            if (!Native.CreateProcessW(start.FileName, commandLine, IntPtr.Zero, IntPtr.Zero, false,
                suspended | unicode | noWindow, block, start.WorkingDirectory, ref info, out child))
                throw new Win32Exception();
            if (!job.Assign(child.Process)) throw new Win32Exception();
            process = Process.GetProcessById(child.Pid);
            // Hold a process handle even if the launcher exits immediately after resume.
            if (process.Handle == IntPtr.Zero || Native.ResumeThread(child.Thread) == uint.MaxValue)
                throw new Win32Exception();
            return process;
        }
        catch
        {
            if (child.Process != IntPtr.Zero) Native.TerminateProcess(child.Process, 1);
            if (process != null) process.Dispose();
            throw;
        }
        finally
        {
            if (child.Thread != IntPtr.Zero) Native.CloseHandle(child.Thread);
            if (child.Process != IntPtr.Zero) Native.CloseHandle(child.Process);
            Marshal.FreeHGlobal(block);
        }
    }

    public void Dispose()
    {
        lock (sync)
        {
            if (closing) return;
            closing = true;
            if (thread == null) { wake.Dispose(); return; }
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
