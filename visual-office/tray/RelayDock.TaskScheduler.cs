using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

internal sealed class WindowsTaskSchedulerSync
{
    private const string Prefix = @"\RelayDock\";
    private readonly Func<string, string, int> run;

    internal WindowsTaskSchedulerSync(Func<string, string, int> runner) { run = runner ?? Run; }

    internal static bool ValidateTaskName(string name)
    {
        return name != null && name.StartsWith(Prefix, StringComparison.Ordinal) &&
            Regex.IsMatch(name.Substring(Prefix.Length), @"\A[A-Za-z0-9][A-Za-z0-9_-]{0,63}\z");
    }

    internal static string TaskName(string id)
    {
        string name = Prefix + id;
        if (!ValidateTaskName(name)) throw new ArgumentException("Unsafe Windows task ID. Use letters, digits, '-' or '_'.");
        return name;
    }

    internal static string CreateArguments(ScheduleJob job, SchedulePlan plan)
    {
        string name = TaskName(job.id);
        if ((job.kind != "Executable" && job.kind != "AppOrUrl") || plan.Steps.Count != 1 ||
            (job.sequenceTargets != null && job.sequenceTargets.Length != 0))
            throw new ArgumentException("Windows tasks support one executable or HTTP(S) URL, not warmup sequences.");
        var step = plan.Steps[0];
        string action;
        if (step.UseShellExecute)
        {
            var uri = new Uri(step.FileName);
            if ((uri.Scheme != "http" && uri.Scheme != "https") || uri.UserInfo.Length != 0)
                throw new ArgumentException("Use an HTTP(S) URL without credentials.");
            action = ManagedAppProcess.QuoteArg(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                "explorer.exe")) + " " + ManagedAppProcess.QuoteArg(uri.AbsoluteUri);
        }
        else
        {
            string exe = step.FileName;
            if (AppRegistry.SafePath(exe) == null || !exe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ||
                Path.GetFileName(exe).Equals("cmd.exe", StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("Windows tasks require a local .exe, not scripts or shells.");
            if (!string.IsNullOrEmpty(job.workingDir) ||
                !string.Equals(Path.GetDirectoryName(exe), step.WorkingDirectory, StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("Windows tasks cannot set a working directory. Leave it blank.");
            action = ManagedAppProcess.QuoteArg(exe);
            if (step.Arguments.Length != 0)
            {
                if (step.Arguments.Contains("\"")) throw new ArgumentException("Quoted Windows task arguments are unsupported.");
                action += " " + step.Arguments;
            }
        }
        if (action.Length > 261 || action.Any(char.IsControl) || action.IndexOfAny("&|<>^%\u0060".ToCharArray()) >= 0 ||
            Regex.IsMatch(action, @"(?i)(?:^|\s)/(?:RL|RU|RP|TN|TR|SC|S|U|P)(?:\s|$)"))
            throw new ArgumentException("Windows task action is too long or contains unsafe characters.");
        string time = string.Format(CultureInfo.InvariantCulture, "{0:00}:{1:00}", job.hour, job.minute);
        string schedule;
        switch (job.trigger)
        {
            case "Daily": schedule = "DAILY /ST " + time; break;
            case "Weekdays": schedule = "WEEKLY /D MON,TUE,WED,THU,FRI /ST " + time; break;
            case "Interval":
                if (job.intervalMinutes < 1 || job.intervalMinutes > 1439)
                    throw new ArgumentException("Windows task intervals must be 1 to 1439 minutes.");
                schedule = "MINUTE /MO " + job.intervalMinutes.ToString(CultureInfo.InvariantCulture); break;
            case "Logon": throw new ArgumentException("For Logon jobs, use RelayDock's Start with Windows instead of Task Scheduler.");
            default: throw new ArgumentException("Unsupported Windows trigger.");
        }
        return "/Create /F /TN " + ManagedAppProcess.QuoteArg(name) + " /SC " + schedule +
            " /IT /RL LIMITED /TR " + ManagedAppProcess.QuoteArg(action);
    }

    internal void Apply(ScheduleJob job, SchedulePlan plan)
    {
        string name = TaskName(job.id);
        string args = plan == null ? "/Delete /F /TN " + ManagedAppProcess.QuoteArg(name) : CreateArguments(job, plan);
        int code = run(Path.Combine(Environment.SystemDirectory, "schtasks.exe"), args);
        if (code != 0 && !(plan == null && (code == 2 || code == unchecked((int)0x80070002))))
            throw new InvalidOperationException("Windows task sync failed for " + name + " (schtasks exit " + code + "). Check Task Scheduler permissions.");
    }

    private static int Run(string exe, string args)
    {
        var info = new ProcessStartInfo(exe, args) { UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardError = true, RedirectStandardInput = true, WorkingDirectory = Environment.SystemDirectory };
        using (var process = Process.Start(info))
        {
            process.StandardInput.Close();
            var error = process.StandardError.ReadToEndAsync();
            if (!process.WaitForExit(10000))
            {
                process.Kill();
                throw new TimeoutException("Windows task sync timed out. Check Task Scheduler.");
            }
            if (args.StartsWith("/Delete ", StringComparison.Ordinal) && process.ExitCode == 1 &&
                error.Result.IndexOf(new System.ComponentModel.Win32Exception(2).Message, StringComparison.OrdinalIgnoreCase) >= 0)
                return 0;
            return process.ExitCode;
        }
    }
}

internal sealed class ConfigBundle
{
    private const string Schema = "relaydock-config";
    private static readonly string[] AppKeys = { "id", "name", "subtitle", "exe", "cwd", "args", "mode", "url", "icon", "port" };
    private static readonly Regex Sensitive = new Regex(
        @"(?i)(?:password|passwd|secret|token|api[-_ ]?key|authorization|bearer|credentials?|private[-_ ]?key|" +
        @"(?:^|[\s?&-])(?:key|sig|signature|auth|pwd|session|cookie|pass|p)(?:[=:\s]|$)|https?://[^/\s]*@)");
    private readonly List<Dictionary<string, object>> apps = new List<Dictionary<string, object>>();
    internal readonly List<ScheduleJob> Jobs = new List<ScheduleJob>();
    internal int AppCount { get { return apps.Count; } }

    internal static void WriteAtomic(string path, string text)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var writer = new StreamWriter(file, new UTF8Encoding(false, true)))
            {
                writer.Write(text);
                writer.Flush();
                file.Flush(true);
            }
            const int replaceExisting = 1, writeThrough = 8;
            if (!Native.MoveFileEx(temp, path, replaceExisting | writeThrough))
                throw new IOException("Cannot replace " + Path.GetFileName(path));
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    private static void CheckText(string value)
    {
        if (string.IsNullOrEmpty(value)) return;
        string decoded = Uri.UnescapeDataString(value);
        if (Sensitive.IsMatch(decoded) || LogBuffer.Sanitize(decoded).Contains("[redacted]") ||
            decoded.Any(char.IsControl) || decoded.Length > 4096)
            throw new InvalidDataException("Remove sensitive values or unsafe text before transferring configuration.");
    }

    private static object[] ArrayField(Dictionary<string, object> root, string key)
    {
        var values = Json.Get(root, key) as object[];
        if (values == null) throw new InvalidDataException("Expected an array for " + key + ".");
        return values;
    }

    private static Dictionary<string, object> CleanApp(object item)
    {
        var entry = Json.Map(item);
        if (entry == null) throw new InvalidDataException("Invalid application.");
        return entry.Where(p => AppKeys.Contains(p.Key)).ToDictionary(p => p.Key, p => p.Value);
    }

    internal static void Export(RuntimeConfig runtime, List<ScheduleJob> jobs, string path)
    {
        if (new[] { runtime.RegistryFile, runtime.ScheduleFile, runtime.ScheduleStateFile, runtime.State }
            .Contains(Path.GetFullPath(path), StringComparer.OrdinalIgnoreCase))
            throw new IOException("Choose a separate backup file.");
        var json = Json.Serializer();
        var registry = AppRegistry.Load(runtime, json);
        if (registry.Notice.Length != 0) throw new InvalidDataException(registry.Notice);
        var entries = File.Exists(runtime.RegistryFile)
            ? ArrayField(Json.Map(json.DeserializeObject(File.ReadAllText(runtime.RegistryFile))), "apps")
            : new object[0];
        string text = json.Serialize(new { schema = Schema, version = 2,
            exportedUtc = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture),
            apps = entries.Select(CleanApp).ToArray(), schedules = jobs });
        Parse(text);
        WriteAtomic(path, text);
    }

    internal static ConfigBundle Read(string path)
    {
        if (new FileInfo(path).Length > Json.Limit) throw new InvalidDataException("Backup exceeds 1 MiB.");
        return Parse(File.ReadAllText(path, new UTF8Encoding(false, true)));
    }

    internal static ConfigBundle Parse(string text)
    {
        var json = Json.Serializer();
        if (Encoding.UTF8.GetByteCount(text) > Json.Limit) throw new InvalidDataException("Backup exceeds 1 MiB.");
        AppRegistry.Upgrade(text, json, "apps"); // Strict grammar, unique keys and supported versions.
        var root = Json.Map(json.DeserializeObject(text));
        if (Json.Text(root, "schema") != Schema || !(Equals(Json.Get(root, "version"), 1) || Equals(Json.Get(root, "version"), 2)) ||
            !Json.IsoDate(root, "exportedUtc").HasValue)
            throw new InvalidDataException("Invalid RelayDock backup schema, timestamp or version.");
        var bundle = new ConfigBundle();
        var executables = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in ArrayField(root, "apps"))
        {
            var entry = CleanApp(item);
            string id = Json.Text(entry, "id").Trim().ToLowerInvariant();
            entry["id"] = id;
            var app = AppRegistry.Validate(entry);
            if (app == null || (app.HasExe && (!CustomAppBuilder.Supported(app.Exe) ||
                !File.Exists(app.Exe) || !Directory.Exists(app.Cwd))))
                throw new InvalidDataException("Invalid app ID, mode, URL or local path.");
            // Validate already normalized local executable paths via SafePath / GetFullPath.
            if (app.HasExe && !executables.Add(app.Exe))
                throw new InvalidDataException("Duplicate executable path.");
            var preset = LocalAiCatalog.Find(id);
            if (preset != null && (app.HasExe || app.Port != preset.Port || app.Url.AbsoluteUri != preset.Url))
                throw new InvalidDataException("Reserved Local AI preset ID.");
            foreach (object value in entry.Values) CheckText(value as string);
            foreach (string arg in app.Args) CheckText(arg);
            bundle.apps.Add(entry);
        }
        var registry = AppRegistry.FromItems(bundle.apps.ToArray());
        if (bundle.AppCount > AppRegistry.MaxApps || registry.Notice.Length != 0)
            throw new InvalidDataException("Too many apps or duplicate app ID.");
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in ArrayField(root, "schedules"))
        {
            var entry = Json.Map(item);
            if (entry == null) throw new InvalidDataException("Invalid schedule.");
            foreach (var field in entry)
            {
                var member = typeof(ScheduleJob).GetField(field.Key);
                Type type = field.Key == "timeoutSeconds" ? typeof(int) : member == null ? null : member.FieldType;
                if (type == typeof(string[]))
                {
                    if (field.Value != null && ArrayField(entry, field.Key).Any(v => !(v is string)))
                        throw new InvalidDataException("Invalid warmup steps.");
                }
                else if (type == null || !(field.Value == null && type == typeof(string)) && !type.IsInstanceOfType(field.Value))
                    throw new InvalidDataException("Invalid schedule field.");
                CheckText(field.Value as string);
            }
            var job = json.ConvertToType<ScheduleJob>(entry);
            if (entry.ContainsKey("timeoutSeconds") && !Equals(entry["timeoutSeconds"], job.timeoutSeconds))
                throw new InvalidDataException("Schedule timeout must be between 5 and 3600 seconds.");
            if (!string.IsNullOrEmpty(job.workingDir) && !Directory.Exists(AppRegistry.SafePath(job.workingDir)))
                throw new InvalidDataException("Invalid working directory.");
            if (job.kind != "WarmupSequence" && job.sequenceTargets != null ||
                job.kind == "WarmupSequence" && !string.IsNullOrEmpty(job.target))
                throw new InvalidDataException("Use a single target or a warmup sequence.");
            if (!ids.Add(job.id) || Snapshot.IsPrototypeKey(job.id ?? "") ||
                !WindowsTaskSchedulerSync.ValidateTaskName(@"\RelayDock\" + job.id))
                throw new InvalidDataException("Unsafe or duplicate schedule ID.");
            if (job.sequenceTargets != null) foreach (string target in job.sequenceTargets) CheckText(target);
            ScheduleEngine.BuildDryRun(job, registry, DateTime.UtcNow, TimeZoneInfo.Local);
            job.enabled = false; // Review and resume individually on the destination machine.
            bundle.Jobs.Add(job);
        }
        return bundle;
    }

    internal void Install(RuntimeConfig runtime, string schedules)
    {
        var json = Json.Serializer();
        var existingApps = AppRegistry.Load(runtime, json).Apps;
        foreach (var app in AppRegistry.FromItems(apps.ToArray()).Apps.Where(a => a.HasExe))
            if (existingApps.Any(a => !string.Equals(a.Id, app.Id, StringComparison.OrdinalIgnoreCase) &&
                string.Equals(a.Exe, app.Exe, StringComparison.OrdinalIgnoreCase)))
                throw new InvalidDataException("Executable already registered under a different app ID.");
        string registry = json.Serialize(new { version = 2, apps = apps });
        if (Encoding.UTF8.GetByteCount(registry) > AppRegistry.MaxBytes)
            throw new InvalidDataException("App registry exceeds 256 KiB.");
        // Office mode can store these in different directories. Replace each file on its own volume.
        string path = runtime.RegistryFile;
        string backup = path + "." + Guid.NewGuid().ToString("N") + ".bak";
        bool existing = File.Exists(path);
        if (existing) File.Copy(path, backup);
        try { WriteAtomic(path, registry); }
        catch { if (existing) File.Delete(backup); throw; }
        try { WriteAtomic(runtime.ScheduleFile, schedules); }
        catch
        {
            if (!existing) File.Delete(path);
            else if (!Native.MoveFileEx(backup, path, 1 | 8))
                throw new IOException("Import rollback failed. Restore the original registry from " + backup);
            throw;
        }
        if (existing)
        {
            // The pair is committed. Cleanup failure must not leave the engine on the previous config.
            try { File.Delete(backup); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}
