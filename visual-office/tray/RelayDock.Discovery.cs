using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

internal static class CustomAppBuilder
{
    internal static bool Batch(string path)
    {
        return path.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase) ||
            path.EndsWith(".bat", StringComparison.OrdinalIgnoreCase);
    }

    internal static bool Supported(string path)
    {
        return path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ||
            (Batch(path) && path.IndexOf('%') < 0);
    }

    internal static AppConfig Build(string path, string name, IEnumerable<string> ids)
    {
        path = AppRegistry.SafePath(path);
        if (path == null || !Supported(path) || !File.Exists(path)) return null;
        if (string.IsNullOrWhiteSpace(name) && !Batch(path))
        {
            try { name = FileVersionInfo.GetVersionInfo(path).FileDescription; }
            catch (Exception) { name = null; }
        }
        name = AppRegistry.Normalize(name, true);
        if (string.IsNullOrWhiteSpace(name)) name = Path.GetFileNameWithoutExtension(path);
        name = Regex.Replace(name.Trim(), @"\s+", " ");
        if (name.Length > 40) name = name.Substring(0, char.IsHighSurrogate(name[39]) ? 39 : 40).TrimEnd();

        string slug = Regex.Replace(name.ToLowerInvariant(), "[^a-z0-9]+", "-").Trim('-');
        if (slug.Length < 2) slug = "app";
        var used = new HashSet<string>(ids, StringComparer.OrdinalIgnoreCase) { AppConfig.OfficeId, "izu-office" };
        used.UnionWith(LocalAiCatalog.Presets.Select(preset => preset.Id));
        for (int n = 1; ; n++)
        {
            string suffix = n == 1 ? "" : "-" + n.ToString(CultureInfo.InvariantCulture);
            string id = slug.Substring(0, Math.Min(slug.Length, 32 - suffix.Length)).TrimEnd('-') + suffix;
            if (used.Contains(id) || Snapshot.IsPrototypeKey(id)) continue;
            var app = new AppConfig(id, name, "Launch only", path, new string[0], Path.GetDirectoryName(path),
                0, null, mode: AppLaunchMode.LaunchOnly);
            return AppRegistry.Validate(app.ToEntry());
        }
    }
}

internal sealed class StartMenuEntry
{
    internal readonly string Name, Target;
    internal StartMenuEntry(string name, string target) { Name = name; Target = target; }
    public override string ToString() { return Name; }
}

internal static class StartMenuDiscovery
{
    private static readonly Regex Skip = new Regex(@"unins|setup|help|read[ _-]?me|uninstall|installer",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    internal static List<StartMenuEntry> Normalize(IEnumerable<StartMenuEntry> entries)
    {
        var valid = new List<StartMenuEntry>();
        foreach (var entry in entries)
        {
            string target = AppRegistry.SafePath(entry.Target);
            string name = AppRegistry.Normalize(entry.Name, true);
            if (string.IsNullOrWhiteSpace(name) || Skip.IsMatch(name) || target == null ||
                !target.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || Skip.IsMatch(Path.GetFileName(target))) continue;
            valid.Add(new StartMenuEntry(name.Trim(), target));
        }
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return valid.OrderBy(e => e.Name, StringComparer.OrdinalIgnoreCase).ThenBy(e => e.Name, StringComparer.Ordinal)
            .ThenBy(e => e.Target, StringComparer.Ordinal).Where(e => seen.Add(e.Target)).ToList();
    }

    internal static List<StartMenuEntry> Scan()
    {
        var entries = new List<StartMenuEntry>();
        object shell = null;
        try
        {
            var type = Type.GetTypeFromProgID("WScript.Shell");
            if (type != null)
            {
                shell = Activator.CreateInstance(type);
                foreach (var folder in new[] { Environment.SpecialFolder.Programs, Environment.SpecialFolder.CommonPrograms })
                    Visit(Environment.GetFolderPath(folder), 0, shell, entries);
            }
        }
        catch (Exception) { /* Windows Script Host may be disabled. */ }
        finally { Release(shell); }
        return Normalize(entries).Where(e => File.Exists(e.Target)).ToList();
    }

    private static void Visit(string directory, int depth, object shell, List<StartMenuEntry> entries)
    {
        try
        {
            if (AppRegistry.SafePath(directory) == null || (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) return;
            foreach (var file in new DirectoryInfo(directory).EnumerateFileSystemInfos())
            {
                if ((file.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                if (file is DirectoryInfo)
                {
                    if (depth < 3) Visit(file.FullName, depth + 1, shell, entries);
                }
                else if (file.Extension.Equals(".lnk", StringComparison.OrdinalIgnoreCase) && !Skip.IsMatch(file.Name))
                {
                    string target = Resolve(shell, file.FullName);
                    if (target != null) entries.Add(new StartMenuEntry(Path.GetFileNameWithoutExtension(file.Name), target));
                }
            }
        }
        catch (Exception) { /* Skip inaccessible or disappearing directories. */ }
    }

    private static string Resolve(object shell, string path)
    {
        object link = null;
        try
        {
            link = shell.GetType().InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { path });
            return link.GetType().InvokeMember("TargetPath", BindingFlags.GetProperty, null, link, null) as string;
        }
        catch (Exception) { return null; }
        finally { Release(link); }
    }

    private static void Release(object value)
    {
        try { if (value != null && Marshal.IsComObject(value)) Marshal.ReleaseComObject(value); }
        catch (Exception) { }
    }
}
