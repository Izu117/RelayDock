using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal sealed class ScheduleJob
{
    public string id, name, kind = "Executable", target, arguments, workingDir;
    public string[] sequenceTargets;
    public string launchMode = "ManagedProcess", trigger = "Daily", missedRunPolicy = "Skip";
    public bool enabled = true, notifyOnFailure = true;
    public bool syncToWindowsTaskScheduler = false;
    public int hour, minute, intervalMinutes = 60;
    private int timeout = 300;
    public int timeoutSeconds { get { return timeout; } set { timeout = Math.Max(5, Math.Min(3600, value)); } }
}

internal sealed class ScheduleFile
{
    public int version = 2;
    public List<ScheduleJob> jobs = new List<ScheduleJob>();
}

internal sealed class ScheduleRun
{
    public DateTime timestampUtc;
    public DateTime? scheduledUtc;
    public string status, reason;
    public int? exitCode;
    public long durationMs;
}

internal sealed class ScheduleState
{
    public bool taskSchedulerSynced;
    public DateTime? lastScheduledUtc;
    public string eligibleFromUtc;

    internal DateTime Cursor(DateTime previous)
    {
        DateTime eligible;
        return DateTime.TryParseExact(eligibleFromUtc, "o", CultureInfo.InvariantCulture,
            DateTimeStyles.RoundtripKind, out eligible) && eligible > previous ? eligible : previous;
    }

    internal ScheduleState Copy()
    {
        var copy = (ScheduleState)MemberwiseClone();
        copy.history = new List<ScheduleRun>(history);
        return copy;
    }
    public string lastRunStatus, logon;
    public int? lastExitCode;
    public long lastDurationMs;
    public List<ScheduleRun> history = new List<ScheduleRun>();

    internal void Record(ScheduleRun run)
    {
        lastRunStatus = run.status;
        lastExitCode = run.exitCode;
        lastDurationMs = run.durationMs;
        history.Insert(0, run);
        if (history.Count > 50) history.RemoveRange(50, history.Count - 50);
    }
}

internal sealed class ScheduleLedger
{
    public int version = 1;
    public bool globalPaused = false, quietHoursEnabled = false;
    public int quietStartHour = 22, quietEndHour = 7;
    public DateTime? lastEvaluatedUtc;
    public Dictionary<string, ScheduleState> jobs = new Dictionary<string, ScheduleState>();

    internal bool Quiet(int hour)
    {
        return quietHoursEnabled && (quietStartHour > quietEndHour
            ? hour >= quietStartHour || hour < quietEndHour
            : hour >= quietStartHour && hour < quietEndHour);
    }

    internal ScheduleState State(string id)
    {
        ScheduleState result;
        if (!jobs.TryGetValue(id, out result)) jobs[id] = result = new ScheduleState();
        return result;
    }
}

internal sealed class SchedulePlan
{
    internal readonly List<ProcessStartInfo> Steps = new List<ProcessStartInfo>();
    internal DateTime[] Next;
    internal string Mode, Policy;
    internal int TimeoutSeconds;
}

internal sealed class ScheduleEngine : IDisposable
{
    private readonly RuntimeConfig runtime;
    private readonly object gate = new object();
    private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 16777216 };
    private ScheduleFile config;
    private readonly WindowsTaskSchedulerSync windows;
    private string scheduleText;
    private readonly ScheduleLedger ledger;
    private readonly Timer timer;
    private readonly string logon;
    private long evaluatedMinute = -1;
    private bool closed;
    private readonly Dictionary<string, ActiveRun> active = new Dictionary<string, ActiveRun>();
    internal event Action<string> Failure;
    internal string Error { get; private set; }

    private sealed class ActiveRun
    {
        internal volatile bool Cancel;
        internal Task Worker;
        internal bool Managed;
        internal int Pid;
    }

    // AuthenticationId survives tray restarts. WindowsIdentity.Groups can omit the logon SID.
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int type, [Out] byte[] buffer, int size, out int length);

    private static string CurrentLogon()
    {
        const int tokenStatistics = 10;
        var bytes = new byte[64];
        int length;
        using (var user = WindowsIdentity.GetCurrent())
        {
            if (!GetTokenInformation(user.Token, tokenStatistics, bytes, bytes.Length, out length) || length < 16)
                throw new System.ComponentModel.Win32Exception();
            return BitConverter.ToString(bytes, 8, 8);
        }
    }

    private readonly Func<DateTime> utcNow;

    internal ScheduleEngine(RuntimeConfig runtime, bool start, Action<string> failure = null, Func<DateTime> clock = null,
        Func<string, string, int> runner = null)
    {
        windows = new WindowsTaskSchedulerSync(runner);
        this.runtime = runtime;
        Failure += failure;
        utcNow = clock ?? (() => DateTime.UtcNow);
        try
        {
            config = Read<ScheduleFile>(runtime.ScheduleFile);
            ledger = Read<ScheduleLedger>(runtime.ScheduleStateFile);
            if (config.version != 2 || ledger.version != 1 || config.jobs == null || ledger.jobs == null ||
                ledger.quietStartHour < 0 || ledger.quietStartHour > 23 || ledger.quietEndHour < 0 || ledger.quietEndHour > 23)
                throw new InvalidDataException("Invalid schedule file or version.");
            var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var job in config.jobs)
            {
                Validate(job);
                if (job.syncToWindowsTaskScheduler) WindowsTaskSchedulerSync.TaskName(job.id);
                if (!ids.Add(job.id)) throw new InvalidDataException("Duplicate schedule ID.");
            }
            if (scheduleText != null)
            {
                var upgraded = AppRegistry.Upgrade(scheduleText, json, "jobs");
                if (upgraded != scheduleText)
                {
                    ConfigBundle.WriteAtomic(runtime.ScheduleFile, upgraded);
                    scheduleText = upgraded;
                }
            }
            foreach (var state in ledger.jobs.Values)
            {
                if (state.history.Count > 50) state.history.RemoveRange(50, state.history.Count - 50);
                if (state.lastRunStatus == "Running")
                    state.Record(new ScheduleRun { timestampUtc = DateTime.UtcNow, scheduledUtc = state.lastScheduledUtc,
                        status = "Cancelled", reason = "Tray session ended unexpectedly" });
            }
            logon = CurrentLogon();
            if (start) timer = new Timer(Tick, null, 0, 10000);
        }
        catch (Exception ex) { Error = ex.Message; Report(Error); }
    }

    private void Report(string message)
    {
        var notify = Failure;
        if (notify != null) notify(message);
    }

    private T Read<T>(string path) where T : new()
    {
        string text;
        try { text = File.ReadAllText(path); }
        catch (FileNotFoundException) { return new T(); }
        catch (DirectoryNotFoundException) { return new T(); }
        try
        {
            var map = json.Deserialize<Dictionary<string, object>>(text);
            if (typeof(T) == typeof(ScheduleFile))
            {
                if (map != null && map.ContainsKey("version") && !Equals(map["version"], 1) && !Equals(map["version"], 2))
                    throw new InvalidDataException("Unsupported schedule version.");
                var schedules = json.Deserialize<T>(AppRegistry.Upgrade(text, json, "jobs"));
                scheduleText = text;
                return schedules;
            }
            if (map != null && map.ContainsKey("version") && !object.Equals(map["version"], 1))
                throw new InvalidDataException("Unsupported schedule version.");
            if (map == null || !map.ContainsKey("version") || !map.ContainsKey("jobs") || map["jobs"] == null)
                throw new ArgumentException("Missing version or jobs.");
            var data = json.ConvertToType<T>(map);
            var state = data as ScheduleLedger;
            if (state != null && state.jobs.Values.Any(s => s == null || s.history == null))
                throw new ArgumentException("Invalid job history.");
            return data;
        }
        catch (InvalidDataException) { throw; }
        catch (Exception ex)
        {
            Report("Invalid " + Path.GetFileName(path) + ". Using empty data. " + ex.Message);
            return new T();
        }
    }

    private void Save(string path, object data)
    {
        try { ConfigBundle.WriteAtomic(path, json.Serialize(data)); }
        catch (Exception ex) { Report(ex.Message); throw; }
    }

    private void Persist() { Save(runtime.ScheduleStateFile, ledger); }

    private static void Validate(ScheduleJob job)
    {
        if (job == null || string.IsNullOrWhiteSpace(job.id) || string.IsNullOrWhiteSpace(job.name) ||
            job.hour < 0 || job.hour > 23 || job.minute < 0 || job.minute > 59 ||
            job.intervalMinutes < 1 || job.intervalMinutes > 1440 ||
            !new[] { "Daily", "Weekdays", "Interval", "Logon" }.Contains(job.trigger) ||
            !new[] { "Executable", "AppOrUrl", "WarmupSequence" }.Contains(job.kind) ||
            (job.launchMode != "ManagedProcess" && job.launchMode != "LaunchOnly") ||
            (job.missedRunPolicy != "Skip" && job.missedRunPolicy != "RunOnceOnWake"))
            throw new ArgumentException("Invalid schedule name, time, mode or policy.");
    }

    // Strictly after the cursor. Intervals use a stable UTC grid even across restarts and DST.
    internal static DateTime[] ComputeNextRuns(ScheduleJob job, DateTime fromUtc, int count, TimeZoneInfo tz)
    {
        if (job.trigger == "Logon" || count <= 0) return new DateTime[0];
        if (job.trigger == "Interval")
        {
            long period = TimeSpan.FromMinutes(job.intervalMinutes).Ticks;
            long origin = new DateTime(1970, 1, 1).Ticks;
            long first = fromUtc.Ticks + period - ((fromUtc.Ticks - origin) % period + period) % period;
            return Enumerable.Range(0, count).Select(i => new DateTime(first + i * period, DateTimeKind.Utc)).ToArray();
        }
        var times = new List<DateTime>();
        var local = DateTime.SpecifyKind(TimeZoneInfo.ConvertTimeFromUtc(fromUtc, tz).Date, DateTimeKind.Unspecified)
            .AddHours(job.hour).AddMinutes(job.minute);
        for (; times.Count < count; local = local.AddDays(1))
        {
            if (job.trigger == "Weekdays" && (local.DayOfWeek == DayOfWeek.Saturday || local.DayOfWeek == DayOfWeek.Sunday))
                continue;
            if (tz.IsInvalidTime(local)) continue;
            var slot = TimeZoneInfo.ConvertTimeToUtc(local, tz);
            if (slot > fromUtc) times.Add(slot);
        }
        return times.ToArray();
    }

    internal static SchedulePlan BuildDryRun(ScheduleJob job, AppRegistry registry, DateTime nowUtc, TimeZoneInfo tz)
    {
        Validate(job);
        var plan = new SchedulePlan { Next = ComputeNextRuns(job, nowUtc, 3, tz), Mode = job.launchMode,
            TimeoutSeconds = job.timeoutSeconds, Policy = job.missedRunPolicy };
        bool sequence = job.kind == "WarmupSequence";
        var targets = sequence ? job.sequenceTargets : new[] { job.target };
        if (sequence && (targets == null || targets.Length < 2 || targets.Length > 6 || !string.IsNullOrEmpty(job.arguments)))
            throw new ArgumentException("Use 2–6 steps without shared arguments.");
        foreach (string target in targets)
        {
            if (string.IsNullOrWhiteSpace(target) || target.Any(char.IsControl))
                throw new ArgumentException("Enter a valid target.");
            string exe = target, args = job.arguments ?? "", cwd = job.workingDir;
            if (job.kind != "Executable" && AppRegistry.SafePath(target) == null)
            {
                var app = registry.Apps.FirstOrDefault(a => a.Id == target);
                if (app != null && app.HasExe && app.Mode != AppLaunchMode.MonitorOnly)
                {
                    exe = app.Exe;
                    if (string.IsNullOrEmpty(cwd)) cwd = app.Cwd;
                    args = (string.Join(" ", app.Args.Select(ManagedAppProcess.QuoteArg)) + " " + args).Trim();
                }
                else
                {
                    Uri url;
                    string value = app != null && app.Url != null ? app.Url.AbsoluteUri : target;
                    if (!(value.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
                        value.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) ||
                        !Uri.TryCreate(value, UriKind.Absolute, out url) || string.IsNullOrEmpty(url.Host) ||
                        value.Contains("\"") || value.Contains("\\") || args.Length != 0 || job.launchMode != "LaunchOnly")
                        throw new ArgumentException("Use an app ID or HTTP(S) URL. URLs require LaunchOnly and no arguments.");
                    plan.Steps.Add(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true, CreateNoWindow = false });
                    continue;
                }
            }
            exe = AppRegistry.SafePath(exe);
            if (exe == null || !CustomAppBuilder.Supported(exe) || !File.Exists(exe))
                throw new ArgumentException("Select an existing local .exe, .cmd or .bat file.");
            cwd = string.IsNullOrEmpty(cwd) ? Path.GetDirectoryName(exe) : AppRegistry.SafePath(cwd);
            if (!Directory.Exists(cwd)) throw new ArgumentException("Working directory does not exist.");
            string tool = Path.GetFileNameWithoutExtension(exe).ToLowerInvariant();
            if (args.Any(char.IsControl) || (CustomAppBuilder.Batch(exe) && args.Length != 0) ||
                (tool == "cmd" && !System.Text.RegularExpressions.Regex.IsMatch(args, @"\A/c exit [0-9]{1,3}\z")) ||
                new[] { "powershell", "pwsh", "wscript", "cscript", "mshta", "bash", "sh", "wsl",
                    "codex", "claude", "gemini", "agy", "antigravity", "opencode", "aider", "copilot" }.Contains(tool))
                throw new ArgumentException("Shell commands, script arguments and agent dispatch are unsupported.");
            plan.Steps.Add(AppSupervisor.LaunchOnlyInfo(exe, args, cwd));
        }
        if (job.syncToWindowsTaskScheduler) WindowsTaskSchedulerSync.CreateArguments(job, plan);
        return plan;
    }

    internal SchedulePlan Preview(ScheduleJob job)
    {
        return BuildDryRun(job, AppRegistry.Load(runtime, Json.Serializer()), DateTime.UtcNow, TimeZoneInfo.Local);
    }

    private void Ready()
    {
        if (closed || Error != null) throw new InvalidOperationException(Error ?? "Scheduler is closed.");
    }

    internal ScheduleFile Jobs
    {
        get { lock (gate) return json.Deserialize<ScheduleFile>(json.Serialize(config)); }
    }

    internal ScheduleLedger Snapshot()
    {
        lock (gate) return json.Deserialize<ScheduleLedger>(json.Serialize(ledger));
    }

    internal void Add(ScheduleJob job)
    {
        var plan = Preview(job);
        lock (gate)
        {
            Ready();
            if (config.jobs.Any(j => string.Equals(j.id, job.id, StringComparison.OrdinalIgnoreCase)))
                throw new ArgumentException("Duplicate schedule.");
            ledger.State(job.id).logon = logon;
            var now = utcNow();
            ledger.State(job.id).eligibleFromUtc = now.ToString("o", CultureInfo.InvariantCulture);
            if (config.jobs.Count == 0) ledger.lastEvaluatedUtc = now;
            Persist();
            var added = json.Deserialize<ScheduleJob>(json.Serialize(job));
            config.jobs.Add(added);
            try { SaveChange(added, false, plan); }
            catch { config.jobs.Remove(added); throw; }
        }
    }

    internal void Change(string id, bool delete)
    {
        lock (gate)
        {
            Ready();
            var job = config.jobs.Single(j => j.id == id);
            int index = config.jobs.IndexOf(job);
            if (delete)
            {
                if (active.ContainsKey(id)) throw new InvalidOperationException("Cancel the run before deleting.");
                config.jobs.Remove(job);
            }
            else
            {
                if (!job.enabled)
                {
                    var state = ledger.State(id);
                    state.eligibleFromUtc = utcNow().ToString("o", CultureInfo.InvariantCulture);
                    state.logon = logon;
                    Persist();
                }
                job.enabled = !job.enabled;
            }
            try { SaveChange(job, delete, null); }
            catch
            {
                if (delete) config.jobs.Insert(index, job);
                else job.enabled = !job.enabled;
                throw;
            }
            if (delete) { ledger.jobs.Remove(id); Persist(); }
        }
    }

    private void SaveChange(ScheduleJob job, bool delete, SchedulePlan plan)
    {
        // Merge known fields into the original objects so later edits retain v1 extensions.
        var root = scheduleText == null ? new Dictionary<string, object>() : Json.Map(json.DeserializeObject(scheduleText));
        var old = Json.ArrayOf(root, "jobs").Select(Json.Map).ToDictionary(m => Json.Text(m, "id"));
        root["version"] = 2;
        root["jobs"] = config.jobs.Select(j => {
            Dictionary<string, object> entry;
            if (!old.TryGetValue(j.id, out entry)) return (object)j;
            entry["enabled"] = j.enabled;
            return entry;
        }).ToArray();
        string next = json.Serialize(root);
        bool create = !delete && job.enabled;
        var state = ledger.State(job.id);
        bool owned = state.taskSchedulerSynced;
        bool sync = create ? job.syncToWindowsTaskScheduler : owned && plan == null;
        if (sync)
        {
            try { windows.Apply(job, create ? plan ?? Preview(job) : null); }
            catch (Exception ex) { Report(ex.Message); throw; }
        }
        try
        {
            if (sync)
            {
                state.taskSchedulerSynced = create;
                Persist();
            }
            ConfigBundle.WriteAtomic(runtime.ScheduleFile, next);
            scheduleText = next;
        }
        catch
        {
            if (sync && owned != create)
            {
                try
                {
                    windows.Apply(job, create ? null : Preview(job));
                    state.taskSchedulerSynced = owned;
                    Persist();
                }
                catch (Exception ex) { Report("Windows rollback failed: " + ex.Message); }
            }
            throw;
        }
    }

    internal void Export(string path)
    {
        lock (gate)
        lock (AppRegistry.registryWriteLock)
        {
            Ready();
            ConfigBundle.Export(runtime, config.jobs, path);
        }
    }

    internal void Import(ConfigBundle bundle)
    {
        lock (gate)
        lock (AppRegistry.registryWriteLock)
        {
            Ready();
            if (active.Count != 0 || config.jobs.Any(j => j.syncToWindowsTaskScheduler && j.enabled))
                throw new InvalidOperationException("Finish active runs and pause Windows schedules before replacing configuration.");
            var next = new ScheduleFile { jobs = bundle.Jobs };
            string text = json.Serialize(next);
            // Imported IDs must never inherit permission to remove a Windows task.
            var previous = ledger.jobs.Values.Where(s => s.taskSchedulerSynced).ToArray();
            try
            {
                foreach (var state in previous) state.taskSchedulerSynced = false;
                if (previous.Length != 0) Persist();
                bundle.Install(runtime, text);
            }
            catch
            {
                foreach (var state in previous) state.taskSchedulerSynced = true;
                if (previous.Length != 0) Persist();
                throw;
            }
            config = next;
            scheduleText = text;
        }
    }

    internal void Toggle(bool quiet)
    {
        lock (gate)
        {
            Ready();
            if (quiet) ledger.quietHoursEnabled = !ledger.quietHoursEnabled;
            else ledger.globalPaused = !ledger.globalPaused;
            Persist();
        }
    }

    internal static DateTime? Due(ScheduleJob job, DateTime previous, DateTime now, TimeZoneInfo tz)
    {
        if (previous >= now || job.trigger == "Logon") return null;
        DateTime cursor = now.AddHours(-24);
        if (cursor < previous) cursor = previous;
        // Only the latest slot matters, even after a full day of one-minute intervals.
        if (job.trigger == "Interval" && cursor < now.AddMinutes(-job.intervalMinutes))
            cursor = now.AddMinutes(-job.intervalMinutes);
        DateTime slot = ComputeNextRuns(job, cursor, 1, tz)[0];
        if (slot > now) return null;
        if (job.trigger != "Interval")
        {
            var next = ComputeNextRuns(job, slot, 1, tz)[0];
            if (next <= now) slot = next;
        }
        return now - slot < TimeSpan.FromMinutes(1) || job.missedRunPolicy == "RunOnceOnWake" ? slot : (DateTime?)null;
    }

    private void Tick(object unused)
    {
        Evaluate(DateTime.UtcNow, logon);
    }

    private void Evaluate(DateTime now, string session)
    {
        lock (gate)
        {
            if (closed || Error != null || config.jobs.Count == 0) return;
            // All time triggers have minute resolution. Avoid rewriting the ledger on idle polls.
            long minute = now.Ticks / TimeSpan.TicksPerMinute;
            if (minute <= evaluatedMinute) return;
            try
            {
                var previous = ledger.lastEvaluatedUtc ?? now.AddSeconds(-10);
                foreach (var job in config.jobs)
                {
                    if (job.syncToWindowsTaskScheduler) continue; // Windows owns timed runs, even with the tray open.
                    var state = ledger.State(job.id);
                    string priorSession = state.logon;
                    DateTime? slot;
                    if (job.trigger == "Logon")
                    {
                        if (state.logon == session) continue;
                        state.logon = session;
                        slot = now;
                    }
                    else slot = Due(job, state.Cursor(previous), now, TimeZoneInfo.Local);
                    if (slot.HasValue && job.enabled && !ledger.globalPaused)
                    {
                        try { Start(job, slot, now); }
                        catch { ledger.State(job.id).logon = priorSession; throw; }
                    }
                }
                ledger.lastEvaluatedUtc = now;
                Persist();
                evaluatedMinute = minute;
            }
            catch (IOException) { } // Save reported the failure. Retry on the next poll.
            catch (UnauthorizedAccessException) { }
            catch (Exception ex) { Report(ex.Message); }
        }
    }

    internal void RunNow(string id)
    {
        lock (gate)
        {
            Ready();
            Start(config.jobs.Single(j => j.id == id), null, utcNow());
        }
    }

    // The gate covers both admission and durable claim. Manual runs never consume a timed slot.
    private void Start(ScheduleJob job, DateTime? slot, DateTime now)
    {
        var state = ledger.State(job.id);
        var before = state.Copy();
        if (slot.HasValue)
        {
            if (state.lastScheduledUtc >= slot) return;
            state.lastScheduledUtc = slot;
        }
        var run = new ScheduleRun { timestampUtc = now, scheduledUtc = slot };
        bool managed = job.launchMode == "ManagedProcess";
        string skip = slot.HasValue && ledger.Quiet(now.ToLocalTime().Hour) ? "SkippedQuiet" :
            active.ContainsKey(job.id) ? "SkippedOverlap" :
            managed && active.Values.Count(a => a.Managed) >= 2 ? "ConcurrencyCap" : null;
        if (skip != null)
        {
            run.status = run.reason = skip;
            state.Record(run);
        }
        else
        {
            state.lastRunStatus = "Running";
            state.lastExitCode = null;
            state.lastDurationMs = 0;
        }
        try { Persist(); }
        catch { ledger.jobs[job.id] = before; throw; }
        if (skip != null) return;
        var entry = new ActiveRun { Managed = managed };
        active.Add(job.id, entry);
        entry.Worker = Task.Factory.StartNew(() => Execute(job, entry, run), CancellationToken.None,
            TaskCreationOptions.LongRunning, TaskScheduler.Default);
    }

    private void Execute(ScheduleJob job, ActiveRun entry, ScheduleRun run)
    {
        var watch = Stopwatch.StartNew();
        try
        {
            var plan = Preview(job);
            run.status = entry.Managed ? "Succeeded" : "Launched";
            foreach (var step in plan.Steps)
            {
                if (entry.Cancel) break;
                run.exitCode = null;
                if (!entry.Managed)
                {
                    using (var launched = Process.Start(step))
                        if (launched == null && !step.UseShellExecute) throw new InvalidOperationException("Launch failed.");
                    continue;
                }
                if (watch.ElapsedMilliseconds >= plan.TimeoutSeconds * 1000) { run.status = "TimedOut"; break; }
                // ManagedAppProcess creates its own kill-on-close AppJob and assigns the suspended child.
                using (var child = new ManagedAppProcess(step.FileName, step.Arguments, step.WorkingDirectory))
                {
                    Volatile.Write(ref entry.Pid, child.Pid);
                    child.Observe(new LogBuffer(), delegate { });
                    while (!entry.Cancel)
                    {
                        long left = plan.TimeoutSeconds * 1000 - watch.ElapsedMilliseconds;
                        if (left <= 0) { run.status = "TimedOut"; break; }
                        if (!child.WaitForExit((int)Math.Min(left, 50))) continue;
                        run.exitCode = child.ExitCode;
                        if (run.exitCode != 0) { run.status = "Failed"; run.reason = "Exit " + run.exitCode; }
                        break;
                    }
                }
                if (run.status != "Succeeded") break;
            }
        }
        catch (Exception ex) { run.status = "Failed"; run.reason = ex.Message; }
#if RELAYDOCK_SELF_TEST
        if (TestBeforeCompletion != null) TestBeforeCompletion();
#endif
        lock (gate)
        {
            if (entry.Cancel) { run.status = "Cancelled"; run.reason = "Cancellation requested"; }
            if (run.status == "TimedOut") run.reason = "Exceeded " + job.timeoutSeconds + " seconds";
            run.durationMs = watch.ElapsedMilliseconds;
            ledger.State(job.id).Record(run);
            active.Remove(job.id);
            try { Persist(); }
            catch (Exception) { /* Save reported the failure. Keep the result for the next tick. */ }
            if (!closed && job.notifyOnFailure && (run.status == "Failed" || run.status == "TimedOut") &&
                !ledger.Quiet(DateTime.Now.Hour) && Failure != null) Failure(job.name + " · " + run.status);
        }
    }

    internal bool Running(string id)
    {
        lock (gate) return active.ContainsKey(id);
    }

    internal void CancelJob(string id)
    {
        lock (gate)
        {
            ActiveRun run;
            if (active.TryGetValue(id, out run) && run.Managed) run.Cancel = true;
        }
    }

#if RELAYDOCK_SELF_TEST
    internal Action TestBeforeCompletion { get; set; }
    internal void TestTick(DateTime now, string session) { Evaluate(now, session); }

    internal void TestSlot(string id, DateTime slot)
    {
        lock (gate) Start(config.jobs.Single(j => j.id == id), slot, slot);
    }

    internal int TestPid(string id)
    {
        lock (gate) return active.ContainsKey(id) ? Volatile.Read(ref active[id].Pid) : 0;
    }
#endif

    public void Dispose()
    {
        Task[] workers;
        lock (gate)
        {
            closed = true;
            if (timer != null) timer.Dispose();
            foreach (var run in active.Values) run.Cancel = true;
            workers = active.Values.Select(a => a.Worker).ToArray();
        }
        Task.WaitAll(workers, 3000);
    }
}
