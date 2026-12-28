using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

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
            case ServerMode.Standalone: return "Standalone";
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

internal sealed class StartMenuPicker : Form
{
    private readonly TextBox search = new TextBox();
    private readonly ListBox apps = new ListBox { IntegralHeight = false };
    private readonly TextBox path = new TextBox { ReadOnly = true, TabStop = false };
    private readonly Button add = new Button { Text = "Add App", Enabled = false, DialogResult = DialogResult.OK };
    private List<StartMenuEntry> entries = new List<StartMenuEntry>();
    internal StartMenuEntry Selected { get { return apps.SelectedItem as StartMenuEntry; } }

    internal StartMenuPicker()
    {
        Text = "Add My App · Start Menu";
        Font = SystemFonts.MessageBoxFont;
        StartPosition = FormStartPosition.CenterScreen;
        ShowInTaskbar = false;
        MinimizeBox = false;
        ClientSize = new Size(540, 420);
        MinimumSize = new Size(400, 300);
        var label = new Label { Text = "Scanning Start Menu...", AutoSize = true };
        var cancel = new Button { Text = "Cancel", DialogResult = DialogResult.Cancel };
        var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true };
        buttons.Controls.AddRange(new Control[] { add, cancel });
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 5, Padding = new Padding(12) };
        foreach (var control in new Control[] { label, search, apps, path, buttons })
        {
            layout.RowStyles.Add(control == apps ? new RowStyle(SizeType.Percent, 100) : new RowStyle(SizeType.AutoSize));
            control.Dock = DockStyle.Fill;
            layout.Controls.Add(control);
        }
        Controls.Add(layout);
        CancelButton = cancel;
        search.TextChanged += delegate { FilterApps(); };
        apps.SelectedIndexChanged += delegate
        {
            add.Enabled = Selected != null;
            path.Text = Selected == null ? "" : Selected.Target;
        };
        Shown += delegate
        {
            search.Focus();
            var ui = SynchronizationContext.Current;
            var scan = new Thread(new ThreadStart(delegate
            {
                var results = StartMenuDiscovery.Scan();
                ui.Post(delegate
                {
                    if (IsDisposed || Disposing) return;
                    entries = results;
                    label.Text = entries.Count == 0 ? "No apps found. Try Browse .exe..." :
                        "Search apps · Only the executable will be added, without shortcut arguments.";
                    FilterApps();
                }, null);
            })) { IsBackground = true };
            scan.SetApartmentState(ApartmentState.STA);
            scan.Start();
        };
    }

    private void FilterApps()
    {
        apps.BeginUpdate();
        apps.Items.Clear();
        add.Enabled = false;
        path.Clear();
        foreach (var entry in entries)
            if (entry.Name.IndexOf(search.Text.Trim(), StringComparison.OrdinalIgnoreCase) >= 0) apps.Items.Add(entry);
        apps.EndUpdate();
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
    internal Action ShowSchedules { get; set; }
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

    private bool pickingApp;

    private void PickApp(bool scan)
    {
        pickingApp = true;
        try
        {
            if (scan)
            {
                using (var picker = new StartMenuPicker())
                {
                    if (picker.ShowDialog(this) != DialogResult.OK || picker.Selected == null) return;
                    supervisor.AddCustom(picker.Selected.Target, picker.Selected.Name);
                }
            }
            else
            {
                using (var picker = new OpenFileDialog {
                    Title = "Add My App", RestoreDirectory = true, CheckFileExists = true,
                    Filter = "Executable files (*.exe;*.cmd;*.bat)|*.exe;*.cmd;*.bat"
                })
                {
                    if (picker.ShowDialog(this) != DialogResult.OK) return;
                    supervisor.AddCustom(picker.FileName, null);
                }
            }
            CloseAddApp();
        }
        finally { pickingApp = false; }
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        if (!Visible || pickingApp) return;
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
            return Math.Max(0, (LocalAiCatalog.Presets.Length + 1) * PresetRowHeight(view) - PresetList(view).Height);
        int rows = (appReadings.Length + discoveredApps.Length + OfficeTiles + Columns - 1) / Columns;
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
        int scheduleX = reloadX + reloadW + gap;
        int scheduleW = Math.Min(Scale(88), Math.Max(0, footer.Right - quitW - gap - scheduleX));
        Pill(g, "schedules", "Schedules", new Rectangle(scheduleX, footer.Y, scheduleW, footer.Height),
            ShowSchedules, font: smallFont);
        var noticeArea = Inset(new Rectangle(scheduleX + scheduleW, footer.Y,
            Math.Max(0, footer.Right - quitW - scheduleX - scheduleW), footer.Height), Scale(7), 0);
        if (noticeArea.Width >= Scale(48))
            DrawText(g, notice, smallFont, noticeArea, Theme.Amber, TextFormatFlags.HorizontalCenter);
    }

    private int OfficeTiles { get { return server.Mode == ServerMode.Standalone ? 0 : 1; } }

    private void DrawDockGrid(Graphics g, Rectangle body)
    {
        var view = DockViewport(body);
        int maxScroll = AppScrollLimit(view);
        appScroll = Math.Min(appScroll, maxScroll);
        if (maxScroll > 0) view.Width = Math.Max(0, view.Width - Scale(7));
        int rowHeight = AppRowHeight(view);
        var clip = g.Save();
        g.SetClip(view, CombineMode.Intersect);
        if (OfficeTiles != 0) DrawAppTile(g, view, 0, rowHeight, null);
        else if (appReadings.Length + discoveredApps.Length == 0)
            DrawText(g, "Use + Add App to get started.", bodyFont, view, Theme.Muted, TextFormatFlags.HorizontalCenter);
        for (int i = 0; i < appReadings.Length; i++) DrawAppTile(g, view, i + OfficeTiles, rowHeight, appReadings[i]);
        for (int i = 0; i < discoveredApps.Length; i++)
            DrawDiscoveredTile(g, view, appReadings.Length + i + OfficeTiles, rowHeight, discoveredApps[i]);
        g.Restore(clip);
        DrawScrollBar(g, body, view, appScroll, maxScroll);
    }

    private void DrawAddPresetPicker(Graphics g, Rectangle body, Rectangle footer)
    {
        var view = DockViewport(body);
        var header = new Rectangle(view.X, view.Y, view.Width, PresetHeaderHeight(view));
        int doneW = Math.Min(Scale(52), header.Width / 3);
        DrawText(g, "Add My App", boldFont, new Rectangle(header.X + Scale(4), header.Y,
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
        var actions = new Rectangle(list.X, list.Y + LocalAiCatalog.Presets.Length * rowHeight - presetScroll,
            list.Width, rowHeight);
        if (actions.IntersectsWith(list))
        {
            Pill(g, "browse-app", "Browse .exe...", Inset(Segment(actions, 0, 2), Scale(2), Scale(4)),
                () => PickApp(false), font: smallFont, clip: list);
            Pill(g, "scan-app", "Scan Start Menu...", Inset(Segment(actions, 1, 2), Scale(2), Scale(4)),
                () => PickApp(true), font: smallFont, clip: list);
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
                preset.Name, IconAccents[(index - OfficeTiles) % IconAccents.Length]);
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
            else DrawAppIcon(g, icon, app.Config, IconAccents[(index - OfficeTiles) % IconAccents.Length]);
        }
        if (state != AppState.Stopped)
            DrawDot(g, center, iconTop + size + Scale(dense ? 3 : compact ? 5 : 8), tone, running, dense ? 2 : 3);

        int nameTop = iconTop + size + Scale(dense ? 6 : compact ? 9 : 11);
        int nameHeight = Scale(dense ? 12 : compact ? 15 : 18);
        int statusHeight = Scale(dense ? 9 : compact ? 14 : 15);
        var label = Inset(tile, Scale(dense ? 1 : 4), 0);
        DrawText(g, name, dense ? smallFont : boldFont, new Rectangle(label.X, nameTop, label.Width, nameHeight),
            Theme.Primary, TextFormatFlags.HorizontalCenter);
        DrawText(g, app != null && app.Removed ? "Removed from config" :
            !office && app.Config.Mode == AppLaunchMode.LaunchOnly && state == AppState.Stopped ? "Launch" :
            AppStatus(state, office ? 4173 : app.Config.Port),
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
            string empty = server.Mode == ServerMode.Standalone ? "Agent monitoring requires Office Mode."
                : server.Mode == ServerMode.Off ? "Start the server to watch agents."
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
        if (mode == ServerMode.Standalone) return "Standalone";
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
        empty = mode == ServerMode.Standalone ? "Open the dock to launch apps."
            : mode == ServerMode.Off ? "Start the server to watch agents."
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
    private readonly ScheduleEngine schedules;
    private ScheduleDialog manager;

    private void OpenSchedules()
    {
        if (popup.Visible) popup.Dismiss();
        if (manager == null || manager.IsDisposed) manager = new ScheduleDialog(schedules, apps.Reload);
        manager.Show();
        manager.WindowState = FormWindowState.Normal;
        manager.Activate();
    }
    internal static string GetConfigFolderTarget(RuntimeConfig runtime)
    {
        return Path.GetDirectoryName(runtime.RegistryFile);
    }

    private readonly StartupRegistration startup;
    private readonly ToolStripMenuItem startupItem;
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
        : this(new RuntimeConfig(repo), showSignal, showIcon, inspect) { }

    internal TrayApp(RuntimeConfig runtime, EventWaitHandle showSignal, bool showIcon = true, Func<Listener> inspect = null,
        StartupRegistration registration = null)
    {
        string repo = runtime.Repo;
        if (repo == null || runtime.OverrideDir != null) runtime.EnsureDirectories();
        this.showSignal = showSignal;
        statePath = runtime.State;
        preferences = TrayState.LoadPreferences(statePath);
        interactive = showIcon;
        if (interactive && !File.Exists(statePath))
        {
            try { TrayState.Write(statePath, preferences); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        apps = new AppSupervisor(runtime);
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
        AddItem("Schedules...", OpenSchedules);
        AddItem("Export Config...", () => ScheduleDialog.Transfer(null, schedules, false, apps.Reload));
        AddItem("Import Config...", () => ScheduleDialog.Transfer(null, schedules, true, apps.Reload));
        popup.ShowSchedules = OpenSchedules;
        AddItem("Open Config Folder", delegate
        {
            try
            {
                runtime.EnsureDirectories();
                string explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
                using (Process.Start(new ProcessStartInfo(explorer, ManagedAppProcess.QuoteArg(GetConfigFolderTarget(runtime)))
                    { UseShellExecute = false })) { }
            }
            catch (Exception) { MessageBox.Show("Could not open the config folder.", AppBrand.OfficeName); }
        });
        startup = registration ?? (interactive ? StartupRegistration.Windows(runtime) : null);
        startupItem = AddItem("Start with Windows", ToggleStartup);
        pin = AddItem("Pin Mini-HUD", ToggleHudPinned);
        autoDim = AddItem("Auto-dim after 30s", ToggleHudAutoDim);
        AddItem("Reset Mini-HUD position", ResetHudPosition);
        if (repo != null)
        {
            AddItem("Open Flow Map (Dark)", delegate { Open(Map); });
            AddItem("Open Work Board", delegate { Open(Board); });
            menu.Items.Add(new ToolStripSeparator());
        }
        power = AddItem("Start server :4173", TogglePower);
        restart = AddItem("Restart server", delegate { Request(ServerAction.Restart); });
        menu.Items.Add(new ToolStripSeparator());
        mute = AddItem("Mute alerts", ToggleMute);
        AddItem(repo == null ? "Exit RelayDock" : "Exit tray (keep server)", ExitThread);
        stopExit = AddItem("Stop server & Exit", delegate { Request(ServerAction.StopAndExit); });
        power.Available = restart.Available = stopExit.Available = repo != null;
        menu.Opening += delegate { UpdateMenu(); };

        tray = new NotifyIcon { ContextMenuStrip = menu };
        schedules = new ScheduleEngine(runtime, interactive, message => ui.Post(delegate
        {
            if (disposed == 0 && interactive && !preferences.Muted)
                tray.ShowBalloonTip(4500, "RelayDock · Schedules", message, ToolTipIcon.Warning);
        }, null));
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

        if (repo != null) telemetry = new Telemetry(updated: interactive ? (Action)OnTelemetryChanged : null);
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

    private void ToggleStartup()
    {
        try
        {
            bool enable = !startupItem.Checked;
            if (!startup.SetEnabled(enable) && enable && interactive &&
                MessageBox.Show("Another RelayDock command owns Windows startup. Replace it with this profile?",
                    AppBrand.OfficeName, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2)
                    == DialogResult.Yes)
                startup.SetEnabled(true, force: true);
        }
        catch (Exception)
        {
            if (interactive) tray.ShowBalloonTip(4500, AppBrand.OfficeName,
                "Could not change Windows startup settings.", ToolTipIcon.Warning);
        }
        UpdateMenu();
    }

    private void UpdateMenu()
    {
        try
        {
            startupItem.Checked = startup != null && startup.Enabled;
            startupItem.Enabled = startup != null;
            startupItem.ToolTipText = "";
        }
        catch (Exception)
        {
            startupItem.Checked = startupItem.Enabled = false;
            startupItem.ToolTipText = "Could not read Windows startup settings.";
        }
        var mode = monitor.Reading.Mode;
        bool running = mode == ServerMode.Running;
        power.Text = mode == ServerMode.Starting ? "Cancel server startup" : running ? "Stop server :4173" : "Start server :4173";
        power.Enabled = !monitor.Busy && (running || mode == ServerMode.Off || mode == ServerMode.Starting);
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
        if (mode == ServerMode.Running || mode == ServerMode.Starting) Request(ServerAction.Stop);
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
            schedules.Dispose();
            if (manager != null) manager.Dispose();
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
            if (telemetry != null) telemetry.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal sealed class ScheduleDialog : Form
{
    private readonly ScheduleEngine engine;
    private readonly DataGridView grid = new DataGridView();
    private readonly System.Windows.Forms.Timer refresh = new System.Windows.Forms.Timer { Interval = 1000 };
    private readonly Button pause, quiet, toggle, cancel, run, delete, dry, history;
    private readonly Label hint;
    private readonly string help = "Times are local. Tray pause, quiet hours and history exclude automatic Windows runs.";

    internal static void Transfer(Form owner, ScheduleEngine engine, bool import, Action reload)
    {
        try
        {
            using (FileDialog picker = import ? (FileDialog)new OpenFileDialog() :
                new SaveFileDialog { FileName = "relaydock-backup-v2.json", DefaultExt = "json" })
            {
                picker.Filter = "RelayDock configuration|*.json";
                picker.RestoreDirectory = true;
                if (picker.ShowDialog(owner) != DialogResult.OK) return;
                if (!import) { engine.Export(picker.FileName); return; }
                var bundle = ConfigBundle.Read(picker.FileName);
                string summary = string.Format("Replace current configuration with {0} apps and {1} schedules?\r\n\r\n" +
                    "All imported schedules start paused. Review targets before resuming. {2} use Windows Task Scheduler when resumed.\r\n\r\n" +
                    "Only import files you trust. Apps and schedules can run programs.",
                    bundle.AppCount, bundle.Jobs.Count, bundle.Jobs.Count(j => j.syncToWindowsTaskScheduler));
                if (MessageBox.Show(owner, summary, "Import Config", MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
                engine.Import(bundle);
                if (reload != null) reload();
            }
        }
        catch (Exception ex) { MessageBox.Show(owner, ex.Message, "RelayDock Config", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
    }

    private static void Style(Form form, string title, int width, int height)
    {
        form.Text = title + "  ·  RelayDock";
        form.Font = new Font("Segoe UI", 10);
        form.BackColor = Theme.Background;
        form.ForeColor = Theme.Primary;
        form.StartPosition = FormStartPosition.CenterScreen;
        form.ClientSize = new Size(width, height);
        form.Padding = new Padding(16);
        form.AutoScaleMode = AutoScaleMode.Dpi;
    }

    private static Button Command(Control bar, string text, Action click, Color? color = null)
    {
        var button = new Button { Text = text, AutoSize = true, FlatStyle = FlatStyle.Flat,
            BackColor = Theme.Card, ForeColor = color ?? Theme.Primary, Padding = new Padding(7, 3, 7, 3),
            Margin = new Padding(0, 3, 8, 3) };
        button.FlatAppearance.BorderColor = Theme.Border;
        button.FlatAppearance.MouseOverBackColor = Theme.Border;
        button.Click += delegate
        {
            try { click(); }
            catch (Exception ex) { MessageBox.Show(button.FindForm(), ex.Message, "Schedules", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
        };
        bar.Controls.Add(button);
        return button;
    }

    private ScheduleJob Selected { get { return grid.CurrentRow == null ? null : (ScheduleJob)grid.CurrentRow.Tag; } }

    internal ScheduleDialog(ScheduleEngine engine, Action reload = null)
    {
        this.engine = engine;
        Style(this, "Schedules", 910, 475);
        MinimumSize = new Size(760, 350);
        var top = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true, Padding = new Padding(0, 0, 0, 10) };
        var bottom = new FlowLayoutPanel { Dock = DockStyle.Bottom, AutoSize = true, Padding = new Padding(0, 10, 0, 0) };
        hint = new Label { Dock = DockStyle.Top, Height = 30, ForeColor = Theme.Muted };
        Command(top, "+ Add Schedule", AddSchedule, Theme.Green);
        pause = Command(top, "Pause Tray", () => { engine.Toggle(false); UpdateRows(); });
        quiet = Command(top, "Quiet Hours", () => { engine.Toggle(true); UpdateRows(); });
        Command(top, "Export Config...", () => Transfer(this, engine, false, reload));
        Command(top, "Import Config...", () => { Transfer(this, engine, true, reload); UpdateRows(); });
        run = Command(bottom, "Run Now", () => { engine.RunNow(Selected.id); UpdateRows(); }, Theme.Green);
        toggle = Command(bottom, "Pause", delegate
        {
            var job = Selected;
            if (!job.enabled && job.syncToWindowsTaskScheduler &&
                MessageBox.Show(this, "Register this Windows task under your current account?\r\n" + Describe(engine.Preview(job)),
                    "Resume Windows task", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                    MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            engine.Change(job.id, false);
            UpdateRows();
        });
        cancel = Command(bottom, "Cancel", () => engine.CancelJob(Selected.id), Theme.Amber);
        dry = Command(bottom, "Dry Run", () => Details("Dry Run", Describe(engine.Preview(Selected))));
        history = Command(bottom, "History", ShowHistory);
        delete = Command(bottom, "Delete", delegate
        {
            var job = Selected;
            if (MessageBox.Show(this, "Delete " + job.name + " and its history?", "Schedules",
                MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes)
            { engine.Change(job.id, true); UpdateRows(); }
        }, Theme.Red);

        grid.Dock = DockStyle.Fill;
        grid.BackgroundColor = Theme.Card;
        grid.GridColor = Theme.Border;
        grid.BorderStyle = BorderStyle.None;
        grid.RowHeadersVisible = grid.AllowUserToAddRows = grid.AllowUserToDeleteRows =
            grid.AllowUserToResizeRows = grid.MultiSelect = grid.EnableHeadersVisualStyles = false;
        grid.ReadOnly = true;
        grid.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
        grid.DefaultCellStyle = new DataGridViewCellStyle { BackColor = Theme.Card, ForeColor = Theme.Primary,
            SelectionBackColor = Theme.Border, SelectionForeColor = Theme.Green, Padding = new Padding(5, 0, 0, 0) };
        grid.ColumnHeadersDefaultCellStyle = new DataGridViewCellStyle { BackColor = Theme.Background,
            ForeColor = Theme.Muted, SelectionBackColor = Theme.Background, Padding = new Padding(5, 0, 0, 0) };
        grid.RowTemplate.Height = 38;
        grid.ColumnHeadersHeight = 34;
        grid.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
        foreach (var title in new[] { "Name", "Trigger", "Next Run", "Last Result", "Enabled" })
            grid.Columns.Add(new DataGridViewTextBoxColumn { HeaderText = title, FillWeight =
                title == "Enabled" ? 55 : title == "Last Result" ? 160 : 100, SortMode = DataGridViewColumnSortMode.NotSortable });
        grid.SelectionChanged += delegate { Actions(); };
        Controls.AddRange(new Control[] { grid, hint, top, bottom });
        refresh.Tick += delegate { UpdateRows(); };
        UpdateRows();
        refresh.Start();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) refresh.Dispose();
        base.Dispose(disposing);
    }

    private void Actions()
    {
        var job = Selected;
        bool busy = job != null && engine.Running(job.id);
        run.Enabled = delete.Enabled = job != null && !busy;
        cancel.Enabled = busy && job.launchMode == "ManagedProcess";
        toggle.Enabled = history.Enabled = dry.Enabled = job != null;
        toggle.Text = job != null && !job.enabled ? "Resume" : "Pause";
    }

    private static string Result(string status, int? code, long ms)
    {
        return status == null ? "—" : status + " · " + ms + " ms" + (code.HasValue ? " · exit " + code : "");
    }

    private void UpdateRows()
    {
        if (engine.Error != null)
        {
            refresh.Stop();
            hint.Text = "Scheduler stopped · " + engine.Error;
            hint.ForeColor = Theme.Red;
            foreach (Control c in Controls) if (c != hint) c.Enabled = false;
            return;
        }
        var state = engine.Snapshot();
        var jobs = engine.Jobs.jobs;
        hint.Text = jobs.Count == 0 ? "No schedules yet. " + help : help;
        pause.Text = state.globalPaused ? "Resume Tray" : "Pause Tray";
        quiet.Text = string.Format("Quiet Hours ({0:00}:00–{1:00}:00) · {2}", state.quietStartHour,
            state.quietEndHour, state.quietHoursEnabled ? "On" : "Off");
        quiet.ForeColor = state.quietHoursEnabled ? Theme.Green : Theme.Primary;
        if (grid.RowCount != jobs.Count) grid.RowCount = jobs.Count;
        for (int i = 0; i < jobs.Count; i++)
        {
            var j = jobs[i];
            var last = state.State(j.id);
            string trigger = j.trigger == "Interval" ? "Every " + j.intervalMinutes + " min" :
                j.trigger == "Logon" ? "Logon" : string.Format("{0} {1:00}:{2:00}", j.trigger, j.hour, j.minute);
            string next = !j.enabled ? "Paused" : j.syncToWindowsTaskScheduler ? "Windows" :
                state.globalPaused ? "Paused" : j.trigger == "Logon" ? "Next sign-in" :
                ScheduleEngine.ComputeNextRuns(j, DateTime.UtcNow, 1, TimeZoneInfo.Local)[0].ToLocalTime().ToString("ddd dd MMM HH:mm");
            var row = grid.Rows[i];
            row.Tag = j;
            row.SetValues(j.name, (j.syncToWindowsTaskScheduler ? "Windows · " : "") + trigger, next, engine.Running(j.id) ? "Running" :
                Result(last.lastRunStatus, last.lastExitCode, last.lastDurationMs), j.enabled ? "Yes" : "No");
        }
        Actions();
    }

    internal static string Describe(SchedulePlan plan)
    {
        return plan.Mode + " · Timeout: " + (plan.Mode == "LaunchOnly" ? "N/A" : plan.TimeoutSeconds + " s") + " · " + plan.Policy + "\r\n\r\n" +
            string.Join("\r\n\r\n", plan.Steps.Select((p, i) => (i + 1) + ". " + p.FileName + " " + p.Arguments +
                (p.UseShellExecute ? "" : "\r\nWorking directory · " + p.WorkingDirectory))) +
            "\r\n\r\nNext runs · " + (plan.Next.Length == 0 ? "Next Windows sign-in" :
                string.Join("   /   ", plan.Next.Select(t => t.ToLocalTime().ToString("yyyy-MM-dd HH:mm"))));
    }

    private void ShowHistory()
    {
        var rows = engine.Snapshot().State(Selected.id).history;
        Details("History · " + Selected.name, rows.Count == 0 ? "No runs yet." :
            string.Join("\r\n\r\n", rows.Select(r => r.timestampUtc.ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss") +
                "   " + Result(r.status, r.exitCode, r.durationMs) + "   " + r.reason)));
    }

    private void Details(string title, string text)
    {
        using (var form = new Form())
        {
            Style(form, title, 710, 360);
            form.Controls.Add(new TextBox { Multiline = true, ReadOnly = true, Text = text, Dock = DockStyle.Fill,
                BackColor = Theme.Card, ForeColor = Theme.Primary, BorderStyle = BorderStyle.None, ScrollBars = ScrollBars.Vertical });
            form.ShowDialog(this);
        }
    }

    private static ComboBox Choice(params string[] options)
    {
        var combo = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, FlatStyle = FlatStyle.Flat };
        combo.Items.AddRange(options);
        combo.SelectedIndex = 0;
        return combo;
    }

    private static NumericUpDown Number(int min, int max, int value)
    {
        return new NumericUpDown { Minimum = min, Maximum = max, Value = value, Width = 72,
            BackColor = Theme.Card, ForeColor = Theme.Primary };
    }

    private static Label Field(TableLayoutPanel table, string title, Control input)
    {
        int row = table.RowCount++;
        var label = new Label { Text = title, AutoSize = true, Anchor = AnchorStyles.Left, ForeColor = Theme.Muted };
        input.Dock = DockStyle.Fill;
        input.BackColor = Theme.Card;
        input.ForeColor = Theme.Primary;
        input.Margin = new Padding(3, 4, 3, 5);
        table.Controls.Add(label, 0, row);
        table.Controls.Add(input, 1, row);
        return label;
    }

    internal static void BindTimeout(ComboBox mode, NumericUpDown timeout)
    {
        mode.SelectedIndexChanged += delegate { timeout.Enabled = mode.Text != "LaunchOnly"; };
        timeout.Enabled = mode.Text != "LaunchOnly";
    }

    internal static void BindWindowsSync(ComboBox kind, ComboBox trigger, CheckBox sync)
    {
        EventHandler updateSync = delegate
        {
            sync.Enabled = kind.SelectedIndex != 2 && trigger.Text != "Logon";
            if (!sync.Enabled) sync.Checked = false;
        };
        trigger.SelectedIndexChanged += updateSync;
        kind.SelectedIndexChanged += updateSync;
        updateSync(null, EventArgs.Empty);
    }

    private void AddSchedule()
    {
        using (var form = new Form())
        {
            Style(form, "Add Schedule", 660, 670);
            form.AutoScroll = true;
            var table = new TableLayoutPanel { Dock = DockStyle.Top, ColumnCount = 2, AutoSize = true };
            table.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 157));
            table.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            form.Controls.Add(table);
            var name = new TextBox { MaxLength = 80 };
            var kind = Choice("Executable", "App or URL", "Warmup Sequence");
            var target = new TextBox { Multiline = true, Height = 65, ScrollBars = ScrollBars.Vertical, WordWrap = false };
            var args = new TextBox();
            var cwd = new TextBox();
            var mode = Choice("ManagedProcess", "LaunchOnly");
            var trigger = Choice("Daily", "Weekdays", "Interval", "Logon");
            var hour = Number(0, 23, 9);
            var minute = Number(0, 59, 0);
            var interval = Number(1, 1440, 60);
            var timeout = Number(5, 3600, 300);
            BindTimeout(mode, timeout);
            var missed = Choice("Skip", "RunOnceOnWake");
            var notify = new CheckBox { Text = "Notify on failure", Checked = true, AutoSize = true };
            Field(table, "Name", name);
            Field(table, "Kind", kind);
            var targetLabel = Field(table, "Target", target);
            var browseBar = new FlowLayoutPanel { AutoSize = true };
            Field(table, "", browseBar);
            var browse = Command(browseBar, "Browse .exe...", delegate
            {
                using (var picker = new OpenFileDialog { Filter = "Programs|*.exe|Batch scripts|*.cmd;*.bat", RestoreDirectory = true })
                    if (picker.ShowDialog(form) == DialogResult.OK)
                        target.Text = kind.SelectedIndex == 2 && target.TextLength > 0 ?
                            target.Text.TrimEnd() + Environment.NewLine + picker.FileName : picker.FileName;
            });
            Field(table, "Arguments", args);
            Field(table, "Working directory", cwd);
            Field(table, "Launch mode", mode);
            Field(table, "Trigger", trigger);
            var time = new FlowLayoutPanel { AutoSize = true };
            time.Controls.AddRange(new Control[] { hour, new Label { Text = ":", AutoSize = true }, minute, interval });
            var timeLabel = Field(table, "Time (HH:mm)", time);
            Field(table, "Timeout (seconds)", timeout);
            Field(table, "Missed run", missed);
            Field(table, "", notify);
            var sync = new CheckBox { AutoSize = true, Text = "Run when RelayDock is closed (Windows Task Scheduler)" };
            Field(table, "", sync);
            Field(table, "", new Label { AutoSize = true, ForeColor = Theme.Muted, MaximumSize = new Size(440, 0),
                Text = "Runs as the current Windows user while signed in, without Admin. Windows handles automatic runs without tray limits or quiet hours." });
            BindWindowsSync(kind, trigger, sync);
            kind.SelectedIndexChanged += delegate
            {
                targetLabel.Text = new[] { "Target", "App ID, .exe or URL", "2–6 paths, app IDs or URLs, one per line" }[kind.SelectedIndex];
                args.Enabled = kind.SelectedIndex != 2;
                mode.SelectedIndex = kind.SelectedIndex == 0 ? 0 : 1;
            };
            Action timing = delegate
            {
                interval.Visible = trigger.SelectedIndex == 2;
                hour.Visible = minute.Visible = time.Controls[1].Visible = trigger.SelectedIndex < 2;
                timeLabel.Text = new[] { "Time (HH:mm)", "Time (HH:mm)", "Interval (minutes)", "Next sign-in" }[trigger.SelectedIndex];
                missed.Enabled = trigger.SelectedIndex != 3;
            };
            trigger.SelectedIndexChanged += delegate { timing(); };
            timing();
            var bar = new FlowLayoutPanel { AutoSize = true };
            Field(table, "", bar);
            Command(bar, "Review & Save", delegate
            {
                var job = new ScheduleJob { id = Guid.NewGuid().ToString("N"), name = name.Text.Trim(),
                    kind = new[] { "Executable", "AppOrUrl", "WarmupSequence" }[kind.SelectedIndex],
                    target = kind.SelectedIndex == 2 ? null : target.Text.Trim(),
                    sequenceTargets = kind.SelectedIndex == 2 ? target.Lines.Select(s => s.Trim()).Where(s => s.Length > 0).ToArray() : null,
                    arguments = args.Enabled ? args.Text : "", workingDir = cwd.Text.Trim(), launchMode = mode.Text,
                    trigger = trigger.Text, hour = (int)hour.Value, minute = (int)minute.Value,
                    intervalMinutes = (int)interval.Value, timeoutSeconds = (int)timeout.Value,
                    missedRunPolicy = missed.Text, notifyOnFailure = notify.Checked, syncToWindowsTaskScheduler = sync.Checked };
                string summary = Describe(engine.Preview(job));
                if (MessageBox.Show(form, "Save schedule “" + job.name + "”?\r\n\r\n" + summary, "Confirm schedule",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
                engine.Add(job);
                form.Close();
                UpdateRows();
            }, Theme.Green);
            form.CancelButton = Command(bar, "Cancel", form.Close);
            form.ShowDialog(this);
        }
    }
}
