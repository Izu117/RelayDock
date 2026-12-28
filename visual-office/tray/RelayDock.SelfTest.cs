#if RELAYDOCK_SELF_TEST
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class SelfTest
{
    private static void DeleteTempDirectory(string path)
    {
        // Windows may briefly retain handles after a test. Cleanup is best effort.
        for (int attempt = 0; attempt < 10; attempt++)
        {
            if (attempt > 0) Thread.Sleep(100);
            try
            {
                Directory.Delete(path, true);
                return;
            }
            catch (DirectoryNotFoundException) { return; }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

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

            const string labApp = @"C:\Lab Space\runs\phase3a-lab\app";
            const string standalone = @"node.exe ""C:\Lab Space\runs\phase3a-lab\app\server.mjs"" --port 4173";
            Check(Listener.IsServerCommand("node.exe", standalone, labApp) &&
                !Listener.IsServerCommand("node.exe", standalone.Replace("server.mjs", "other.mjs"), labApp) &&
                !Listener.IsServerCommand("node.exe", standalone.Replace("Lab Space", "Other Lab"), labApp) &&
                !Listener.IsServerCommand("node.exe", standalone.Replace("4173", "4174"), labApp) &&
                !Listener.IsServerCommand("other.exe", standalone, labApp), "standalone server identity");
            const string expectedVite = @"C:\Lab Space\runs\phase3a-lab\app\node_modules\vite\bin\vite.js";
            const string command = @"""C:\Program Files\nodejs\node.exe"" ""C:\Lab Space\runs\phase3a-lab\app\node_modules\.bin\..\vite\bin\vite.js"" --host 127.0.0.1 --port 4173 --strictPort";
            Check(Listener.IsServerCommand("node.exe", command, labApp), "owned Vite command");
            Check(!Listener.IsServerCommand("other.exe", command, labApp)
                && !Listener.IsServerCommand("node.exe", command.Replace("4173", "41730"), labApp)
                && !Listener.IsServerCommand("node.exe", command.Replace("Lab Space", "Other Lab"), labApp)
                && !Listener.IsServerCommand("node.exe", command + " --port 9000", labApp)
                && !Listener.IsServerCommand("node.exe", @"node.exe C:\other.js " + command.Substring(command.IndexOf(" \"C:\\Lab")), labApp),
                "foreign commands");
            Check(Listener.IsFullyQualifiedWindowsPath(expectedVite) && Listener.IsFullyQualifiedWindowsPath("G:/lab/vite.js") &&
                Listener.IsFullyQualifiedWindowsPath(@"\\server\share") && !Listener.IsFullyQualifiedWindowsPath(@"\\server") &&
                !Listener.IsFullyQualifiedWindowsPath(@"\\?\G:\lab\vite.js"), "fully qualified Windows paths");
            foreach (string relativeVite in new[] {
                @"\Workspaces\RelayDock\runs\phase3a-lab\app\node_modules\vite\bin\vite.js",
                @"G:runs\phase3a-lab\app\node_modules\vite\bin\vite.js" })
            {
                Check(!Listener.IsServerCommand("node.exe", "node.exe \"" + relativeVite + "\" --port 4173",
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

            CheckStandalone(passed);
            CheckSchedules(passed);

            Console.WriteLine(serializer.Serialize(new { result = "PASS", checks = passed }));
            return 0;
        }
        catch (Exception ex)
        {
            Console.WriteLine(serializer.Serialize(new { result = "FAIL", checks = passed, error = ex.Message }));
            return 1;
        }
    }

    private static void CheckSchedules(List<string> passed)
    {
        var utc = TimeZoneInfo.Utc;
        var fri = new DateTime(2026, 12, 4, 9, 30, 0, DateTimeKind.Utc);
        var job = new ScheduleJob { id = "fixture", name = "Test", hour = 9, minute = 30,
            target = Path.Combine(Environment.SystemDirectory, "cmd.exe"), arguments = "/c exit 0" };
        Check(ScheduleEngine.ComputeNextRuns(job, fri, 3, utc).SequenceEqual(new[] {
            fri.AddDays(1), fri.AddDays(2), fri.AddDays(3) }), "daily strict cursor");
        job.trigger = "Weekdays";
        Check(ScheduleEngine.ComputeNextRuns(job, fri, 1, utc).Single() == fri.AddDays(3), "weekday rollover");
        job.trigger = "Logon";
        Check(ScheduleEngine.ComputeNextRuns(job, fri, 3, utc).Length == 0, "event trigger");
        job.trigger = "Interval";
        job.intervalMinutes = 15;
        Check(ScheduleEngine.ComputeNextRuns(job, fri.AddMinutes(2), 2, utc).SequenceEqual(new[] {
            fri.AddMinutes(15), fri.AddMinutes(30) }), "stable interval");
        passed.Add("schedule-triggers");

        string dir = Path.Combine(Path.GetTempPath(), "RelayDock schedules " + Guid.NewGuid().ToString("N"));
        var runtime = new RuntimeConfig(null, dir);
        runtime.EnsureDirectories();
        try
        {
            var slot = new DateTime(2026, 12, 4, 23, 0, 0, DateTimeKind.Local).ToUniversalTime();
            var signIn = new RuntimeConfig(null, Path.Combine(dir, "logon"));
            using (var engine = new ScheduleEngine(signIn, false))
            {
                engine.Add(new ScheduleJob { id = "login", name = "Login", trigger = "Logon",
                    target = job.target, arguments = job.arguments });
                engine.Toggle(true);
                engine.TestTick(slot, "session-1");
                engine.TestTick(slot.AddMinutes(1), "session-1");
                Check(engine.Snapshot().State("login").history.Count == 1, "once per sign-in");
            }
            using (var engine = new ScheduleEngine(signIn, false))
            {
                engine.TestTick(slot.AddMinutes(2), "session-1");
                engine.TestTick(slot.AddMinutes(3), "session-2");
                var runs = engine.Snapshot().State("login").history;
                Check(runs.Count == 2 && runs[0].scheduledUtc == slot.AddMinutes(3) &&
                    runs.All(r => r.status == "SkippedQuiet"), "sign-in survives restart");
            }
            using (var engine = new ScheduleEngine(runtime, false))
            {
                Check(engine.Error == null, "scheduler init " + engine.Error);
                engine.Add(job);
                engine.Toggle(true);
                for (int i = 0; i < 52; i++) engine.TestSlot(job.id, slot.AddMinutes(i));
            }
            using (var engine = new ScheduleEngine(runtime, false))
            {
                Check(engine.Error == null, "ledger reload " + engine.Error);
                engine.TestSlot(job.id, slot.AddMinutes(51));
                var ledger = engine.Snapshot();
                var state = ledger.State(job.id);
                Check(ledger.version == 1 && ledger.quietHoursEnabled && state.history.Count == 50 &&
                    state.history.Last().scheduledUtc == slot.AddMinutes(2) && state.lastScheduledUtc == slot.AddMinutes(51) &&
                    state.history.First().status == "SkippedQuiet" && Directory.GetFiles(dir, "*.tmp").Length == 0,
                    "durable claim / history");
                engine.Toggle(true);
                passed.Add("schedule-ledger");

                var registry = AppRegistry.Load(runtime, Json.Serializer());
                var plan = ScheduleEngine.BuildDryRun(job, registry, fri, utc);
                Check(plan.Steps.Single().FileName == job.target && plan.Steps[0].Arguments == job.arguments &&
                    plan.Steps[0].WorkingDirectory == Environment.SystemDirectory && plan.TimeoutSeconds == 300 &&
                    plan.Mode == "ManagedProcess" && plan.Policy == "Skip" &&
                    plan.Next.SequenceEqual(new[] { fri.AddMinutes(15), fri.AddMinutes(30), fri.AddMinutes(45) }) &&
                    !engine.Running(job.id), "dry plan");
                var sequence = new ScheduleJob { id = "seq", name = "Warmup", kind = "WarmupSequence",
                    launchMode = "LaunchOnly", sequenceTargets = new[] { "https://example.org/", "http://localhost/" } };
                Check(engine.Preview(sequence).Steps.All(p => p.UseShellExecute && !p.CreateNoWindow), "URL sequence");
                sequence.sequenceTargets[1] = "file:///C:/invalid";
                bool rejected = false;
                try { engine.Preview(sequence); } catch (ArgumentException) { rejected = true; }
                Check(rejected, "reject file URL");
                passed.Add("schedule-dry-run");

                Check(ledger.Quiet(22) && ledger.Quiet(6) && !ledger.Quiet(7) && !ledger.Quiet(21), "quiet wrap");
                Check(!ScheduleEngine.Due(job, fri, fri.AddMinutes(35), utc).HasValue, "skip missed");
                job.missedRunPolicy = "RunOnceOnWake";
                Check(ScheduleEngine.Due(job, fri.AddDays(-2), fri.AddMinutes(35), utc) == fri.AddMinutes(30),
                    "single latest catch-up");
                foreach (string id in new[] { "timeout", "cancel", "excess" })
                {
                    engine.Add(new ScheduleJob { id = id, name = id, timeoutSeconds = id == "timeout" ? 5 : 30,
                        target = Assembly.GetExecutingAssembly().Location, arguments = "--schedule-test-wait" });
                    engine.RunNow(id);
                }
                engine.RunNow("cancel");
                var snapshot = engine.Snapshot();
                Check(snapshot.State("excess").lastRunStatus == "ConcurrencyCap" &&
                    snapshot.State("cancel").lastRunStatus == "SkippedOverlap", "scheduler admission");
                passed.Add("schedule-safety");

                Check(SpinWait.SpinUntil(() => engine.TestPid("timeout") > 0 && engine.TestPid("cancel") > 0, 3500),
                    "scheduled process start " + string.Join(", ", engine.Snapshot().State("timeout").history
                        .Select(r => r.status + " " + r.reason + " " + r.exitCode)));
                using (var timed = Process.GetProcessById(engine.TestPid("timeout")))
                using (var cancelled = Process.GetProcessById(engine.TestPid("cancel")))
                {
                    engine.CancelJob("cancel");
                    Check(SpinWait.SpinUntil(() => !engine.Running("cancel"), 3000) && cancelled.HasExited &&
                        engine.Snapshot().State("cancel").lastRunStatus == "Cancelled", "scheduled cancellation");
                    DateTime fire = slot.AddDays(1);
                    engine.TestSlot(job.id, fire);
                    engine.TestSlot(job.id, fire);
                    Check(SpinWait.SpinUntil(() => !engine.Running(job.id), 3000), "scheduled exit");
                    var done = engine.Snapshot().State(job.id);
                    Check(done.lastRunStatus == "Succeeded" && done.lastExitCode == 0 && done.lastDurationMs >= 0 &&
                        done.history.Count(r => r.scheduledUtc == fire) == 1, "managed success once");
                    Check(SpinWait.SpinUntil(() => !engine.Running("timeout"), 8000) && timed.HasExited &&
                        engine.Snapshot().State("timeout").lastRunStatus == "TimedOut", "scheduled timeout");
                }
            }
            using (var engine = new ScheduleEngine(runtime, false))
            {
                Check(engine.Error == null, "execution reload " + engine.Error);
                engine.TestSlot(job.id, slot.AddDays(1));
                Check(!engine.Running(job.id) && engine.Snapshot().State(job.id).lastRunStatus == "Succeeded",
                    "restart does not repeat");
                using (var dialog = new ScheduleDialog(engine))
                    Check(dialog.Controls.OfType<DataGridView>().Single().RowCount == 4, "schedule manager rows");
            }
            passed.Add("schedule-execution");
            CheckScheduleRegressions(passed, dir, slot, job);
            CheckPortableSchedules(passed, dir);
        }
        finally { DeleteTempDirectory(dir); }
    }

    private static void RejectConfig(Action action, string label)
    {
        try { action(); }
        catch (ArgumentException) { return; }
        catch (FormatException) { return; }
        catch (InvalidDataException) { return; }
        throw new InvalidOperationException("Accepted " + label);
    }

    private static void CheckPortableSchedules(List<string> passed, string dir)
    {
        var runtime = new RuntimeConfig(null, Path.Combine(dir, "portable"));
        runtime.EnsureDirectories();
        var commands = new List<string>();
        var warnings = new List<string>();
        int exit = 0;
        Func<string, string, int> fake = (exe, args) => {
            Check(exe == Path.Combine(Environment.SystemDirectory, "schtasks.exe"), "system scheduler");
            commands.Add(args);
            return exit;
        };
        // Assembly.Location can retain an 8.3 alias (RUNNER~1) that SafePath expands in the launch plan.
        string testExe = Path.GetFullPath(Assembly.GetExecutingAssembly().Location);
        var job = new ScheduleJob { id = "demo-1", name = "Demo", target = testExe,
            hour = 7, minute = 5, intervalMinutes = 15 };
        using (var engine = new ScheduleEngine(runtime, false, warnings.Add, null, fake))
        {
            engine.Add(job);
            engine.Change(job.id, true);
            Check(commands.Count == 0, "default opt-out");
            job.syncToWindowsTaskScheduler = true;
            foreach (string name in new[] { @"\Other\demo", @"\RelayDock\", @"\RelayDock\..\Other",
                @"\RelayDock\a\b", "\\RelayDock\\a\n", @"\RelayDock\bad id", @"\RelayDock\*" })
                Check(!WindowsTaskSchedulerSync.ValidateTaskName(name), "strict task prefix");
            job.id = "../other";
            RejectConfig(() => engine.Add(job), "unsafe task ID");
            job.id = "demo-1";
            job.arguments = "\" /RL HIGHEST";
            RejectConfig(() => engine.Add(job), "unsafe task arguments");
            job.arguments = "";
            job.kind = "WarmupSequence";
            job.sequenceTargets = new[] { job.target, job.target };
            RejectConfig(() => engine.Add(job), "Windows warmup");
            job.sequenceTargets = null;
            job.kind = "Executable";
            job.trigger = "Logon";
            RejectConfig(() => engine.Add(job), "Windows logon");
            job.trigger = "Interval";
            job.intervalMinutes = 1440;
            RejectConfig(() => engine.Add(job), "Windows interval limit");
            job.intervalMinutes = 1439;
            Check(commands.Count == 0, "no unsafe task calls");
            foreach (var trigger in new Dictionary<string, string> { { "Daily", "DAILY /ST 07:05" },
                { "Weekdays", "WEEKLY /D MON,TUE,WED,THU,FRI /ST 07:05" },
                { "Interval", "MINUTE /MO 1439" } })
            {
                job.trigger = trigger.Key;
                engine.Add(job);
                string create = "/Create /F /TN \"\\RelayDock\\demo-1\" /SC " + trigger.Value +
                    " /IT /RL LIMITED /TR " + ManagedAppProcess.QuoteArg(ManagedAppProcess.QuoteArg(job.target));
                const string remove = "/Delete /F /TN \"\\RelayDock\\demo-1\"";
                Check(engine.Snapshot().State(job.id).taskSchedulerSynced, "task created");
                engine.Change(job.id, false);
                Check(!engine.Snapshot().State(job.id).taskSchedulerSynced, "task ownership cleared");
                engine.Change(job.id, false);
                engine.Change(job.id, true);
                Check(commands.SequenceEqual(new[] { create, remove, create, remove }) &&
                    !create.Contains("HIGHEST"), "task lifecycle " + trigger.Key);
                commands.Clear();
            }
            job.kind = "AppOrUrl";
            job.launchMode = "LaunchOnly";
            job.target = "https://example.org/";
            exit = 5;
            bool failed = false;
            try { engine.Add(job); } catch (InvalidOperationException) { failed = true; }
            Check(failed && warnings.Single().Contains("exit 5") && engine.Jobs.jobs.Count == 0 &&
                commands.Single().Contains("explorer.exe") && commands.Single().Contains(job.target), "sync warning and rollback");
            exit = 0;
            engine.Add(job);
            engine.TestTick(DateTime.UtcNow, "another-session");
            Check(engine.Snapshot().State(job.id).history.Count == 0, "no duplicate tray run");
            exit = 5;
            failed = false;
            try { engine.Change(job.id, false); } catch (InvalidOperationException) { failed = true; }
            Check(failed && engine.Jobs.jobs.Single().enabled && warnings.Count == 2, "failed delete remains retryable");
            exit = 2;
            engine.Change(job.id, true);
        }
        using (var kind = new ComboBox())
        using (var trigger = new ComboBox())
        using (var sync = new CheckBox())
        {
            kind.Items.AddRange(new object[] { "Executable", "App or URL", "Warmup Sequence" });
            trigger.Items.AddRange(new object[] { "Daily", "Logon" });
            kind.SelectedIndex = trigger.SelectedIndex = 0;
            ScheduleDialog.BindWindowsSync(kind, trigger, sync);
            sync.Checked = true;
            trigger.SelectedIndex = 1;
            Check(!sync.Enabled && !sync.Checked, "disable Windows sync at logon");
            kind.SelectedIndex = 2;
            trigger.SelectedIndex = 0;
            Check(!sync.Enabled, "warmup still blocks sync");
            kind.SelectedIndex = 1;
            Check(sync.Enabled && !sync.Checked, "restore Windows sync choice");
        }
        passed.Add("task-scheduler-sync");

        var json = Json.Serializer();
        var app = new { id = "demo-app", name = "Demo", exe = testExe,
            mode = "LaunchOnly", pid = 321, secret = "private-value", extension = "keep" };
        var legacy = new { id = "daily", name = "Daily", kind = "AppOrUrl", target = app.id,
            launchMode = "LaunchOnly", hour = 8, minute = 11, timeoutSeconds = 90, extension = "keep" };
        foreach (string version in new[] { "", "\"version\":1," })
        {
            string apps = "{" + version + "\"apps\":[" + json.Serialize(app) + "],\"meta\":true}";
            string jobs = "{" + version + "\"jobs\":[" + json.Serialize(legacy) + "],\"meta\":true}";
            File.WriteAllText(runtime.RegistryFile, apps);
            File.WriteAllText(runtime.ScheduleFile, jobs);
            using (var engine = new ScheduleEngine(runtime, false, warnings.Add, null, fake))
            {
                var migrated = engine.Jobs.jobs.Single();
                Check(engine.Error == null && engine.Jobs.version == 2 && !migrated.syncToWindowsTaskScheduler &&
                    migrated.timeoutSeconds == 90 && engine.Preview(migrated).Steps.Single().FileName == app.exe &&
                    AppRegistry.Load(runtime, json).Apps.Single().Mode == AppLaunchMode.LaunchOnly &&
                    File.ReadAllText(runtime.RegistryFile) == "{\"version\":2," + apps.Substring(version.Length + 1) &&
                    File.ReadAllText(runtime.ScheduleFile) == "{\"version\":2," + jobs.Substring(version.Length + 1),
                    "lossless schema migration");
                engine.Change(migrated.id, false);
                Check(File.ReadAllText(runtime.ScheduleFile).Contains("keep"), "retain extensions on edit");
            }
        }
        passed.Add("schema-migration");

        string path = Path.Combine(dir, "relaydock-backup-v2.json");
        using (var engine = new ScheduleEngine(runtime, false, warnings.Add, null, fake))
        {
            engine.Export(path);
            string text = File.ReadAllText(path);
            Check(!new[] { "pid", "history", "ledger", "private-value", "extension", "lastScheduledUtc" }.Any(text.Contains),
                "exclude runtime and secrets");
            var bundle = ConfigBundle.Read(path);
            Check(bundle.AppCount == 1 && bundle.Jobs.Single().target == app.id && !bundle.Jobs[0].enabled, "portable config");
            RejectConfig(() => ConfigBundle.Parse(text.Replace(app.id, "ollama")), "reserved preset");
            RejectConfig(() => ConfigBundle.Parse(text.Replace("\"version\":2", "\"version\":3")), "future bundle");
            RejectConfig(() => ConfigBundle.Parse("{broken"), "corrupt bundle");
            RejectConfig(() => ConfigBundle.Parse(text.Replace("\"hour\":8", "\"hour\":9,\"hour\":8")), "ambiguous JSON");
            RejectConfig(() => ConfigBundle.Parse(text.Replace("\"version\":2,", "")), "missing bundle version");
            RejectConfig(() => ConfigBundle.Parse(text.Replace("\"timeoutSeconds\":90", "\"timeoutSeconds\":-1")), "invalid timeout");
            RejectConfig(() => ConfigBundle.Parse(text.Replace("LaunchOnly", "Unsafe")), "invalid mode");
            RejectConfig(() => ConfigBundle.Parse(text.Replace("\"arguments\":null", "\"arguments\":\"--token abc\"")), "credentials");
            var root = Json.Map(json.DeserializeObject(text));
            Check(ConfigBundle.Parse(text.Replace("\"version\":2", "\"version\":1")).AppCount == 1, "v1 backup");
            foreach (string key in new[] { "apps", "schedules" })
            {
                var values = Json.ArrayOf(root, key);
                root[key] = values.Concat(values).ToArray();
                RejectConfig(() => ConfigBundle.Parse(json.Serialize(root)), "duplicate " + key);
                root[key] = values;
            }
            var originalApps = Json.ArrayOf(root, "apps");
            var alias = new Dictionary<string, object>(Json.Map(originalApps.Single()));
            alias["id"] = "another-app";
            alias["exe"] = Path.Combine(Path.GetDirectoryName(app.exe), ".", Path.GetFileName(app.exe).ToUpperInvariant());
            root["apps"] = new object[] { originalApps.Single(), alias };
            RejectConfig(() => ConfigBundle.Parse(json.Serialize(root)), "duplicate normalized executable");
            RejectConfig(() => engine.Import(ConfigBundle.Parse(text.Replace(app.id, "another-app"))), "existing executable");
            byte[] before = File.ReadAllBytes(runtime.RegistryFile);
            bool failed = false;
            using (File.Open(runtime.ScheduleFile, FileMode.Open, FileAccess.Read, FileShare.Read))
                try { engine.Import(bundle); } catch (IOException) { failed = true; }
            Check(failed && before.SequenceEqual(File.ReadAllBytes(runtime.RegistryFile)), "rollback partial import");
            engine.Import(bundle);
        }
        using (var engine = new ScheduleEngine(runtime, false, warnings.Add, null, fake))
            Check(engine.Preview(engine.Jobs.jobs.Single()).Steps.Single().FileName == app.exe &&
                !File.ReadAllText(runtime.RegistryFile).Contains("private-value"), "restored after restart");
        var stale = new ScheduleLedger();
        stale.State(legacy.id).taskSchedulerSynced = true;
        File.WriteAllText(runtime.ScheduleStateFile, json.Serialize(stale));
        File.WriteAllText(runtime.ScheduleFile, "{broken");
        warnings.Clear();
        commands.Clear();
        exit = 0;
        using (var engine = new ScheduleEngine(runtime, false, warnings.Add, null, fake))
        {
            Check(engine.Error == null && warnings.Count == 1 && engine.Jobs.jobs.Count == 0 &&
                File.ReadAllText(runtime.ScheduleFile) == "{broken", "recover invalid schedules without overwriting");
            var paused = ConfigBundle.Parse(File.ReadAllText(path).Replace(
                "\"syncToWindowsTaskScheduler\":false", "\"syncToWindowsTaskScheduler\":true"));
            Check(paused.Jobs.Single().syncToWindowsTaskScheduler, "import Windows preference");
            engine.Import(paused);
        }
        using (var engine = new ScheduleEngine(runtime, false, warnings.Add, null, fake))
        {
            var imported = engine.Jobs.jobs.Single();
            Check(!imported.enabled && !engine.Snapshot().State(imported.id).taskSchedulerSynced, "paused unowned import");
            engine.Change(imported.id, true);
            Check(commands.Count == 0, "no delete for unowned task");
        }
        passed.Add("config-export-import");
    }

    private static void CheckScheduleRegressions(List<string> passed, string dir, DateTime slot, ScheduleJob fixture)
    {
        var runtime = new RuntimeConfig(null, Path.Combine(dir, "recovery"));
        var now = slot.AddMinutes(-1);
        var failures = new List<string>();
        Func<string, ScheduleJob> make = id => new ScheduleJob { id = id, name = id,
            target = fixture.target, arguments = fixture.arguments, trigger = "Interval", intervalMinutes = 1 };
        using (var engine = new ScheduleEngine(runtime, false, failures.Add, () => now))
        {
            engine.Add(make("manual"));
            engine.Toggle(true);
            now = slot;
            engine.TestTick(now, "session");
            Check(engine.Snapshot().State("manual").lastRunStatus == "SkippedQuiet", "quiet automatic tick");
            engine.RunNow("manual");
            Check(SpinWait.SpinUntil(() => !engine.Running("manual"), 3000), "manual completion");
            var runs = engine.Snapshot().State("manual").history;
            Check(runs.Count == 2 && runs[0].status == "Succeeded" && !runs[0].scheduledUtc.HasValue &&
                runs[1].scheduledUtc == slot && failures.Count == 0, "manual during quiet hours");
        }
        passed.Add("schedule-manual-quiet");

        File.WriteAllText(runtime.ScheduleStateFile, "{broken");
        using (var engine = new ScheduleEngine(runtime, false, failures.Add))
        {
            Check(engine.Error == null && failures.Count == 1 && engine.Snapshot().jobs.Count == 0 &&
                engine.Jobs.jobs.Count == 1, "corrupt ledger warning and fallback");
            engine.TestTick(slot.AddSeconds(-5), "session");
            using (File.Open(runtime.ScheduleStateFile, FileMode.Open, FileAccess.Read, FileShare.Read))
                engine.TestTick(slot, "session");
            Check(failures.Count == 2 && engine.Error == null && !engine.Running("manual") &&
                !engine.Snapshot().State("manual").lastScheduledUtc.HasValue, "failed claim rolled back");
            engine.TestTick(slot.AddSeconds(10), "session");
            Check(SpinWait.SpinUntil(() => !engine.Running("manual"), 3000), "retry completion");
            var run = engine.Snapshot().State("manual").history.Single();
            Check(run.scheduledUtc == slot && run.status == "Succeeded", "same minute retry");
        }
        passed.Add("schedule-recovery");

        runtime = new RuntimeConfig(null, Path.Combine(dir, "eligibility"));
        now = slot.AddMinutes(-1);
        using (var engine = new ScheduleEngine(runtime, false, null, () => now))
        {
            engine.Add(make("existing"));
            engine.Add(make("resumed"));
            engine.Change("resumed", false);
            engine.Toggle(true);
            engine.TestTick(now, "session");
            now = slot.AddSeconds(3);
            engine.Add(make("new"));
            engine.Change("resumed", false);
        }
        using (var engine = new ScheduleEngine(runtime, false))
        {
            engine.TestTick(slot.AddSeconds(30), "session");
            var ledger = engine.Snapshot();
            Check(ledger.State("existing").history.Single().scheduledUtc == slot, "existing cursor unchanged");
            engine.TestTick(slot.AddMinutes(1), "session");
            foreach (string id in new[] { "new", "resumed" })
                Check(ledger.State(id).eligibleFromUtc == now.ToString("o", CultureInfo.InvariantCulture) &&
                    ledger.State(id).history.Count == 0 &&
                    engine.Snapshot().State(id).history.Single().scheduledUtc == slot.AddMinutes(1), "eligible " + id);
        }
        passed.Add("schedule-eligibility");

        using (var release = new ManualResetEventSlim())
        using (var engine = new ScheduleEngine(runtime, false))
        {
            var wait = make("wait");
            wait.target = Assembly.GetExecutingAssembly().Location;
            wait.arguments = "--schedule-test-wait";
            engine.Add(wait);
            engine.TestBeforeCompletion = () => release.Wait(8000);
            engine.RunNow(wait.id);
            try
            {
                Check(SpinWait.SpinUntil(() => engine.TestPid(wait.id) > 0, 3000), "shutdown child started");
                var watch = Stopwatch.StartNew();
                engine.Dispose();
                Check(watch.ElapsedMilliseconds < 5000 && engine.Running(wait.id), "bounded shutdown");
            }
            finally { release.Set(); }
            Check(SpinWait.SpinUntil(() => !engine.Running(wait.id), 3000) &&
                engine.Snapshot().State(wait.id).lastRunStatus == "Cancelled", "shutdown cancellation");
        }
        passed.Add("schedule-shutdown");

        using (var mode = new ComboBox())
        using (var timeout = new NumericUpDown())
        {
            mode.Items.AddRange(new object[] { "ManagedProcess", "LaunchOnly" });
            mode.SelectedIndex = 0;
            ScheduleDialog.BindTimeout(mode, timeout);
            var plan = new SchedulePlan { Next = new DateTime[0], Mode = "LaunchOnly", TimeoutSeconds = 300 };
            mode.SelectedIndex = 1;
            Check(!timeout.Enabled && ScheduleDialog.Describe(plan).Contains("Timeout: N/A"), "launch timeout disabled");
            mode.SelectedIndex = 0;
            plan.Mode = "ManagedProcess";
            Check(timeout.Enabled && ScheduleDialog.Describe(plan).Contains("Timeout: 300 s"), "managed timeout restored");
        }
        passed.Add("schedule-launch-only");
    }

    private static void CheckStandalone(List<string> passed)
    {
        string root = Path.Combine(Path.GetTempPath(), "rd " + Guid.NewGuid().ToString("N").Substring(0, 8));
        string lab = Path.Combine(root, @"runs\phase3a-lab");
        string data = Path.Combine(root, "user data");
        string launcher = Path.Combine(root, Program.LauncherPath);
        string exe = Path.Combine(lab, "RelayDock.exe");
        RuntimeConfig runtime;
        try
        {
            Check(Program.TryGetRuntimeConfig(new string[0], lab, out runtime) && runtime.Repo == null &&
                runtime.DataDir == Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "RelayDock"), "outside checkout defaults to standalone");
            Directory.CreateDirectory(Path.GetDirectoryName(launcher));
            File.WriteAllText(launcher, "");
            Check(Program.TryGetRuntimeConfig(new string[0], lab, out runtime) && runtime.Repo == root &&
                runtime.DataDir == lab && runtime.RegistryFile == Path.Combine(root, @"visual-office\office-apps.json") &&
                runtime.Icons == Path.Combine(lab, "icons"), "auto office paths");
            string stored = null;
            Func<RuntimeConfig, StartupRegistration> registration = config =>
                new StartupRegistration(exe, config, () => stored, value => stored = value);
            Check(registration(runtime).Command == "\"" + exe + "\" --background --repo \"" + root + "\"", "office startup");
            Check(registration(new RuntimeConfig(null)).Command == "\"" + exe + "\" --background", "standalone startup");
            foreach (var invalid in new[] {
                new[] { "--data-dir" }, new[] { "--data-dir", " " }, new[] { "--data-dir", launcher },
                new[] { "--data-dir", data, "--data-dir", data }, new[] { "--standalone", "--repo", root },
                new[] { "--standalone", "--standalone" }, new[] { "--data-dir", "--standalone" }
            }) Check(!Program.TryGetRuntimeConfig(invalid, lab, out runtime), "reject ambiguous runtime arguments");
            Check(Program.TryGetRuntimeConfig(new[] { "--standalone", "--data-dir", data }, lab, out runtime) &&
                runtime.Repo == null && runtime.DataDir == data, "force standalone inside checkout");
            passed.Add("runtime-config");
            Check(TrayApp.GetConfigFolderTarget(runtime) == Path.Combine(data, "launchers") &&
                TrayApp.GetConfigFolderTarget(new RuntimeConfig(root)) == Path.Combine(root, "visual-office"),
                "config folder follows active registry");
            passed.Add("config-folder-target");
            var office = new RuntimeConfig(root, data);
            string active = Program.ProfileKey(office);
            Check(!Program.Conflicts(active, runtime, new string[0]) &&
                !Program.Conflicts(active, new RuntimeConfig(root.ToUpperInvariant() + "\\", data), new[] { "--repo", "--data-dir" }) &&
                !Program.Conflicts(active, runtime, new[] { "--data-dir" }) &&
                Program.Conflicts(active, runtime, new[] { "--standalone" }) &&
                Program.Conflicts(active, new RuntimeConfig(lab), new[] { "--repo" }) &&
                Program.Conflicts(active, new RuntimeConfig(root), new[] { "--data-dir" }), "explicit profile mismatch");
            passed.Add("profile-conflict");
            var plain = new string[0];
            Check(Program.ShouldShow(plain, true, false) && Program.ShouldShow(plain, false, true) &&
                !Program.ShouldShow(plain, false, false) && Program.ShouldShow(new[] { "--show" }, false, false) &&
                !Program.ShouldShow(new[] { "--background" }, true, false) &&
                !Program.ShouldShow(new[] { "--background", "--show" }, false, true), "popup activation policy");
            passed.Add("dock-activation");

            var startup = registration(runtime);
            Check(startup.Command == "\"" + exe + "\" --background --standalone --data-dir \"" + data + "\"" &&
                !startup.Enabled, "portable startup command");
            stored = startup.Command + " --show";
            Check(!startup.Enabled, "reject different startup arguments");
            // Avoid repeating the temp path a third time in the simulated Run entry.
            string foreign = registration(new RuntimeConfig(@"C:\rd repo", data)).Command;
            stored = foreign;
            Check(startup.State == StartupRegistrationState.OwnedByOtherProfile &&
                !startup.SetEnabled(false, force: true) && !startup.SetEnabled(true) && stored == foreign &&
                startup.SetEnabled(true, force: true) && stored == startup.Command && startup.Enabled &&
                startup.SetEnabled(false) && startup.State == StartupRegistrationState.Disabled, "protect foreign startup");
            passed.Add("startup-ownership");
            using (var signal = new AutoResetEvent(false))
            using (var app = new TrayApp(runtime, signal, false, null, startup))
            {
                foreach (ServerAction action in Enum.GetValues(typeof(ServerAction))) app.Request(action);
                const BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic;
                var monitor = (ServerMonitor)typeof(TrayApp).GetField("monitor", flags).GetValue(app);
                Check(!monitor.Busy && !monitor.ExitRequested && monitor.Inspect().Mode == ServerMode.Standalone &&
                    typeof(TrayApp).GetField("telemetry", flags).GetValue(app) == null, "no office worker or commands");
                typeof(TrayApp).GetMethod("RenderPopup", flags).Invoke(app, null);
                typeof(TrayApp).GetMethod("UpdateMenu", flags).Invoke(app, null);
                var menu = (ContextMenuStrip)typeof(TrayApp).GetField("menu", flags).GetValue(app);
                var items = menu.Items.OfType<ToolStripMenuItem>().Where(item => item.Available).ToArray();
                Check(!items.Any(item => item.Text.Contains("server") || item.Text.Contains("Board") ||
                    item.Text.Contains("Map")), "standalone menu hides office commands");
                Check(items.Any(item => item.Text == "Open Config Folder"), "config folder command");
                Check(items.Any(item => item.Text == "Schedules..."), "standalone schedule manager");
                var itemStartup = items.Single(item => item.Text == "Start with Windows");
                itemStartup.PerformClick();
                Check(itemStartup.Checked && stored == startup.Command, "enable startup via tray");
                itemStartup.PerformClick();
                Check(!itemStartup.Checked && stored == null, "disable startup via tray");
            }
            passed.Add("windows-startup");
            Check(Directory.Exists(runtime.Icons) && Directory.Exists(Path.Combine(data, "launchers")) &&
                runtime.State == Path.Combine(data, "relaydock-state.json"), "standalone directories");
            TrayState.Write(runtime.State, true);
            string notice;
            Check(TrayState.Read(runtime.State) && AppRegistry.AddPreset(runtime, LocalAiCatalog.Presets[0],
                Json.Serializer(), out notice) && File.Exists(Path.Combine(data, @"launchers\office-apps.json")),
                "isolated state and preset");
            Check(MiniHud.FormatPillSummary(ServerMode.Standalone, default(TelemetryReading), DateTimeOffset.UtcNow)
                == "Standalone", "standalone HUD");
            passed.Add("standalone");
            CheckLaunchModes(runtime);
            passed.Add("launch-modes");
            Check(!AppSupervisor.LaunchOnlyInfo(exe, "", lab).CreateNoWindow, "visible console for LaunchOnly");
            passed.Add("launch-only-console");

            var customRuntime = new RuntimeConfig(null, Path.Combine(root, "custom"));
            string target = Path.Combine(root, "My Tool!.exe");
            File.WriteAllText(target, "");
            var appEntry = CustomAppBuilder.Build(target, null, new[] { "my-tool", "my-tool-2" });
            Check(appEntry != null && appEntry.Id == "my-tool-3" && appEntry.Name == "My Tool!" &&
                appEntry.Cwd == root && appEntry.Mode == AppLaunchMode.LaunchOnly, "custom launcher defaults");
            foreach (var bad in new[] { target + ".missing.exe", @"\\host\share\bad.exe", "bad.exe",
                Path.Combine(root, @"x\..\My Tool!.exe"), target + ":bad.exe", launcher })
                Check(CustomAppBuilder.Build(bad, null, new string[0]) == null, "reject unsafe custom target");
            foreach (var ext in new[] { ".exe", ".cmd", ".bat" })
            {
                string file = Path.ChangeExtension(target, ext);
                File.WriteAllText(file, "");
                Check(AppRegistry.AddCustom(customRuntime, file, null, out notice), "write custom launcher");
            }
            var saved = AppRegistry.Load(customRuntime, Json.Serializer()).Apps;
            Check(saved.Select(a => a.Id).SequenceEqual(new[] { "my-tool", "my-tool-2", "my-tool-3" }) &&
                saved.All(a => a.Mode == AppLaunchMode.LaunchOnly), "custom registry round trip");
            passed.Add("custom-app-add");
            byte[] original = File.ReadAllBytes(customRuntime.RegistryFile);
            foreach (string duplicate in new[] { target, target.ToUpperInvariant(), Path.Combine(root, @".\My Tool!.exe"),
                Path.Combine(root, @"custom\..\My Tool!.exe"), target + "\\", target + "/" })
            {
                Check(!AppRegistry.AddCustom(customRuntime, duplicate, "Another name", out notice) &&
                    notice == "This executable is already in office-apps.json." &&
                    original.SequenceEqual(File.ReadAllBytes(customRuntime.RegistryFile)), "reject duplicate executable");
            }
            passed.Add("duplicate-exe-path");

            foreach (var preset in LocalAiCatalog.Presets)
            foreach (bool presetFirst in new[] { false, true })
            {
                var isolated = new RuntimeConfig(null, Path.Combine(root, preset.Id + "-" + presetFirst));
                if (presetFirst)
                    Check(AppRegistry.AddPreset(isolated, preset, Json.Serializer(), out notice), "add preset first");
                Check(AppRegistry.AddCustom(isolated, target, preset.Name, out notice), "add custom with preset name");
                if (!presetFirst)
                    Check(AppRegistry.AddPreset(isolated, preset, Json.Serializer(), out notice), "add preset after custom");
                var pair = AppRegistry.Load(isolated, Json.Serializer()).Apps;
                Check(pair.Any(a => a.Id == preset.Id && a.Port == preset.Port) &&
                    pair.Any(a => a.Id == preset.Id + "-2" && a.Exe == target), "reserve preset ID in both orders");
            }
            passed.Add("reserved-preset-ids");

            var links = new[] {
                new StartMenuEntry("Zulu", target), new StartMenuEntry("alpha", TestPowerShell()),
                new StartMenuEntry("Zulu duplicate", target.ToUpperInvariant()),
                new StartMenuEntry("Uninstall Tool", exe), new StartMenuEntry("Tool", @"C:\unins000.exe"),
                new StartMenuEntry("Setup", exe), new StartMenuEntry("Help", exe),
                new StartMenuEntry("Readme", exe), new StartMenuEntry("Docs", @"C:\notes.txt")
            };
            var found = StartMenuDiscovery.Normalize(links.Reverse());
            Check(found.Select(e => e.Name).SequenceEqual(new[] { "alpha", "Zulu" }) &&
                found.All(e => CustomAppBuilder.Build(e.Target, e.Name, new string[0]).Mode == AppLaunchMode.LaunchOnly),
                "filter, sort and deduplicate Start Menu targets");
            passed.Add("start-menu-discovery");
        }
        finally { DeleteTempDirectory(root); }
    }

    private static void CheckLaunchModes(RuntimeConfig runtime)
    {
        var serializer = Json.Serializer();
        string token = "RelayDock" + Guid.NewGuid().ToString("N");
        string script = "$e=[Threading.EventWaitHandle];if($e::OpenExisting('" + token +
            "').WaitOne(8000)){$e::OpenExisting('" + token + "Done').Set()}";
        string shell = TestPowerShell();
        var args = new[] { "-NoProfile", "-NonInteractive", "-Command", script };
        Func<object[], AppRegistry> load = entries =>
        {
            File.WriteAllText(runtime.RegistryFile, serializer.Serialize(new { apps = entries }));
            return AppRegistry.Load(runtime, serializer);
        };
        var modes = load(new object[] {
            new { id = "legacy", name = "Legacy", exe = shell },
            new { id = "server", name = "Server", exe = shell, mode = "MANAGED" },
            new { id = "monitor", name = "Monitor", mode = "MonitorOnly", port = 5123, url = "http://localhost:5123/" },
            new { id = "utility", name = "Utility", mode = "LAUNCHONLY", exe = shell, args, port = 0 }
        });
        Check(modes.Apps.Select(a => a.Mode).SequenceEqual(new[] { AppLaunchMode.ManagedProcess,
            AppLaunchMode.ManagedProcess, AppLaunchMode.MonitorOnly, AppLaunchMode.LaunchOnly }), "parse launcher modes");
        var entriesOut = modes.Apps.Select(a => a.ToEntry()).ToArray();
        Check(entriesOut.Select(e => e["mode"]).SequenceEqual(new object[] { "managed", "managed", "monitorOnly", "launchOnly" })
            && load(entriesOut).Apps.Count == 4, "round trip all launcher modes");
        Check(load(new object[] {
            new { id = "bad", name = "Unknown", mode = "desktop", exe = shell },
            new { id = "mixed", name = "Mixed", mode = "monitorOnly", exe = shell },
            new { id = "missing", name = "Missing", mode = "launchOnly", exe = shell + ".missing.exe" },
            new { id = "unsafe", name = "Unsafe", mode = "launchOnly", exe = shell, args = new[] { "bad\narg" } },
            new { id = "badcwd", name = "Unsafe", mode = "launchOnly", exe = shell, cwd = ".." },
            new { id = "noexe", name = "None", mode = "launchOnly", port = 5123, url = "http://localhost:5123/" }
        }).Apps.Count == 0, "reject invalid launcher modes and fields");
        string icon = Path.Combine(runtime.Icons, "utility.png");
        using (var bitmap = new Bitmap(8, 8)) bitmap.Save(icon, System.Drawing.Imaging.ImageFormat.Png);
        Check(load(new object[] { entriesOut[3] }).Apps.Single().IconPath == icon, "standalone cached icon");
        using (var release = new EventWaitHandle(false, EventResetMode.ManualReset, token))
        using (var done = new EventWaitHandle(false, EventResetMode.ManualReset, token + "Done"))
        {
            using (var supervisor = new AppSupervisor(runtime, ports => new Listener.PortScan()))
            {
                Check(SpinWait.SpinUntil(() => supervisor.Readings.Length == 1, 5000), "portable launcher loaded");
                var app = supervisor.Readings.Single();
                supervisor.Start(app.Config.Id, app.Generation);
                Check(SpinWait.SpinUntil(() => supervisor.Readings.Single() != app &&
                    supervisor.Readings.Single().State == AppState.Stopped && app.Log.SnapshotText().Contains("[launched PID"),
                    5000), "desktop app returns to ready without a listener");
                var before = supervisor.Readings;
                supervisor.Stop(before.Single());
                Check(SpinWait.SpinUntil(() => supervisor.Readings != before, 5000) &&
                    supervisor.Readings.Single().CanToggle, "desktop stop ignored");
            }
            release.Set();
            Check(done.WaitOne(5000), "detached desktop child responds after supervisor disposal");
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

    private static string ReadFixtureLog(string path)
    {
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                using (var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var reader = new StreamReader(stream))
                    return reader.ReadToEnd();
            }
            catch (IOException)
            {
                if (attempt >= 9) throw;
                Thread.Sleep(100);
            }
        }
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

            using (var job = new AppJob())
            using (var child = ServerMonitor.StartLauncher(repo, job))
            {
                if (!child.WaitForExit(15000))
                {
                    job.Dispose(); // Kill the shell and descendants holding the log handles.
                    child.WaitForExit(2000);
                    throw new InvalidOperationException("launcher failed to exit");
                }
                Check(child.ExitCode == 1, "launcher exit code");
            }
            string output = ReadFixtureLog(stdout);
            string error = ReadFixtureLog(stderr);
            Check(output.Contains("fixture stdout") && output.Contains("fixture host output") &&
                error.Contains("fixture stderr") && error.Contains("fixture native stderr") &&
                !output.Contains("fixture stderr") && !output.Contains("fixture native stderr") &&
                ServerMonitor.StartFailure.Contains("desktop-control.err.log"), "launcher logs");
            passed.Add("launcher-logs");

            File.WriteAllText(launcher, "Start-Sleep -Seconds 120");
            int clock = 30000;
            using (var telemetry = new Telemetry())
            using (var monitor = new ServerMonitor(repo, telemetry, () => new Listener(ServerMode.Off),
                () => Volatile.Read(ref clock)))
            {
                Func<string, bool> observed = message => SpinWait.SpinUntil(() => !monitor.Busy &&
                    monitor.Reading.Mode == ServerMode.Off && monitor.Reading.Notice.Contains(message), 5000);
                monitor.Request(ServerAction.Start);
                Check(SpinWait.SpinUntil(() => !monitor.Busy && monitor.Reading.Mode == ServerMode.Starting &&
                    monitor.Reading.Notice.Contains("longer"), 5000), "slow startup warning");
                Volatile.Write(ref clock, 60000);
                Check(observed("timed out"), "deadline resets launcher");
                passed.Add("launcher-timeout");
                Volatile.Write(ref clock, 0);
                monitor.Request(ServerAction.Start);
                Check(SpinWait.SpinUntil(() => !monitor.Busy && monitor.Reading.Mode == ServerMode.Starting, 5000),
                    "retry after timeout");
                monitor.Request(ServerAction.Stop);
                Check(observed("cancelled"), "stop cancels pending launcher");
                passed.Add("launcher-cancel");
            }

            CheckTeardown(repo);
            passed.Add("teardown");
        }
        finally { DeleteTempDirectory(repo); }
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
            DeleteTempDirectory(repo);
        }
    }

    private static void CheckLocalAiPresets(JavaScriptSerializer serializer)
    {
        var presets = LocalAiCatalog.Presets;
        Check(presets.Select(preset => preset.Id).SequenceEqual(new[] { "ollama", "lm-studio", "comfyui" }) &&
            presets.Select(preset => preset.Name).SequenceEqual(new[] { "Ollama", "LM Studio", "ComfyUI" }) &&
            presets.Select(preset => preset.Subtitle).SequenceEqual(new[] { ":11434 · Local LLM", ":1234 · LLM server",
                ":8188 · Image studio" }) &&
            presets.Select(preset => preset.Port).SequenceEqual(new[] { 11434, 1234, 8188 }), "preset catalog order and metadata");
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
        finally { DeleteTempDirectory(repo); }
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
            Check(scans.Single().OrderBy(port => port).SequenceEqual(new[] { 1234, 5100, 8188, 11434 }) &&
                snapshot.LivePresetPorts.SequenceEqual(new[] { 11434, 1234, 8188 }) &&
                snapshot.Discovered.Select(app => app.Preset.Id).SequenceEqual(new[] { "lm-studio" }) &&
                snapshot.Discovered.All(app => app.IsLive) && snapshot.Discovered[0].Pid == int.MaxValue, "one scan detects live ports and excludes configured ids or ports");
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
                !snapshot.Discovered.Any() && snapshot.LivePresetPorts.Contains(1234) &&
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
        finally { DeleteTempDirectory(repo); }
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
                ServerMode dockMode = ServerMode.Off;
                Action render = () => popup.Render(new ServerReading(dockMode, 0, ""),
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

                dockMode = ServerMode.Standalone;
                var standalone = paint();
                Check(standalone.ContainsKey("discovered-add:ollama") && standalone.ContainsKey("add-app") &&
                    !standalone.ContainsKey("map") && !standalone.Keys.Any(key => key.StartsWith("tile:relaydock:")),
                    "standalone dock keeps discovery without office controls");
                dockMode = ServerMode.Off;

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
                Check(picker.ContainsKey("browse-app") && picker.ContainsKey("scan-app"), "custom app picker actions");
                Check(adding() && picker.ContainsKey("add-app-done") && picker.ContainsKey("preset-add:ollama") &&
                    picker.ContainsKey("preset-add:comfyui") && !picker.ContainsKey("preset-add:lm-studio") &&
                    !picker.Keys.Any(key => key.StartsWith("tile:", StringComparison.Ordinal) ||
                        key.StartsWith("discovered-", StringComparison.Ordinal)), "preset picker replaces the dock grid");
                popup.Size = new Size(compact.Width, standard.Height * 180 / 468);
                Check(!paint().ContainsKey("preset-add:comfyui") && (int)scrollField.GetValue(popup) == 0,
                    "compact picker starts at the top");
                for (int i = 0; i < 6; i++) PreprocessPopupKey(popup, Keys.PageDown);
                Check((int)scrollField.GetValue(popup) > 0 && paint().ContainsKey("preset-add:comfyui"),
                    "PageDown reaches the last preset");
                Native.SendMessage(popup.Handle, 0x0100, new IntPtr((int)Keys.PageUp), IntPtr.Zero);
                popup.Size = standard;
                paint();
                click("preset-add:comfyui");
                Check(configured("comfyui") && !paint().ContainsKey("preset-add:comfyui") && adding(),
                    "preset + Add adds the app and keeps the picker open");

                popup.Size = compact;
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
        finally { DeleteTempDirectory(repo); }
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
#endif
