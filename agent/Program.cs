using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;

namespace Warren;

static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        string? Arg(string n) { var i = Array.IndexOf(args, n); return i >= 0 && i + 1 < args.Length ? args[i + 1] : null; }
        var cfg = Config.Load(Arg("--data"));

        // One agent per data folder.
        var id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Config.Dir.ToLowerInvariant())))[..16];
        using var one = new Mutex(true, "Warren-" + id, out var first);
        if (!first) return;

        ApplicationConfiguration.Initialize();
        if (Arg("--pair") is { } code)
        {
            try { HubLink.Pair(cfg, Arg("--hub") ?? "localhost:8420", code, Arg("--name") ?? Environment.MachineName).GetAwaiter().GetResult(); }
            catch (Exception e) { Log.Write("Pairing failed: " + e.Message); Environment.ExitCode = 1; return; }
        }
        Application.Run(new Tray(cfg, Arg("--drops"), args.Contains("--quiet")));
    }
}

sealed class Tray : ApplicationContext
{
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    readonly Config _cfg;
    readonly string _folder;
    readonly bool _quiet;
    readonly NotifyIcon _icon;
    readonly Control _ui = new();
    readonly ToolStripMenuItem _state = new("Starting") { Enabled = false };
    readonly ToolStripMenuItem _pause = new("Hide (pause remote control)") { CheckOnClick = true };
    readonly ToolStripMenuItem _byApps = new("Volume turns apps up and down") { CheckOnClick = true, ToolTipText = "For sound devices that ignore the Windows volume" };
    readonly ToolStripMenuItem _boot = new("Start with Windows") { CheckOnClick = true };
    readonly ToolStripMenuItem _claude = new("Let my owner devices ask Claude Code") { CheckOnClick = true, ToolTipText = "Claude can then change files or run commands here, in the folders you add" };
    HubLink? _link;
    string? _lastFile, _lastText;

    public Tray(Config cfg, string? folder, bool quiet)
    {
        _cfg = cfg;
        _quiet = quiet;
        _folder = folder ?? HubLink.DropFolder;
        _ = _ui.Handle; // makes it usable for Invoke
        using var ico = typeof(Tray).Assembly.GetManifestResourceStream("warren.ico")!;
        var menu = new ContextMenuStrip();
        menu.Items.Add(_state);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Open the Warren", null, (_, _) => OpenHub());
        menu.Items.Add("Open drops folder", null, (_, _) => { Directory.CreateDirectory(_folder); Machine.Open(_folder); });
        menu.Items.Add("Edit allowed apps", null, (_, _) => Machine.Open("notepad.exe", $"\"{Config.AppsPath}\""));
        menu.Items.Add("Reload allowed apps", null, async (_, _) => { if (_link != null) await _link.Hello(); });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(_pause);
        menu.Items.Add(_byApps);
        menu.Items.Add(_boot);
        menu.Items.Add(_claude);
        menu.Items.Add("Add a folder for Claude", null, async (_, _) => { if (AddClaudeFolder() && _link != null) await _link.Hello(); });
        menu.Items.Add("Pair with a hub", null, (_, _) => Pair());
        menu.Items.Add("Quit", null, (_, _) => ExitThread());
        _pause.Checked = cfg.Paused;
        _pause.CheckedChanged += async (_, _) => { _cfg.Paused = _pause.Checked; _cfg.Save(); if (_link != null) await _link.Hello(); };
        _byApps.Checked = cfg.VolumeByApps;
        _byApps.CheckedChanged += (_, _) =>
        {
            try { if (!_byApps.Checked) new AppMixer(_cfg).Restore(); }
            catch (System.Runtime.InteropServices.COMException e) { Log.Write("Could not put app volumes back: " + e.Message); }
            _cfg.VolumeByApps = _byApps.Checked;
            _cfg.Save();
        };
        _claude.Checked = cfg.ClaudeOn;
        _claude.CheckedChanged += async (_, _) =>
        {
            if (_claude.Checked && _cfg.ClaudeFolders.Count == 0 && !AddClaudeFolder()) { _claude.Checked = false; return; }
            _cfg.ClaudeOn = _claude.Checked;
            _cfg.Save();
            if (_link != null) await _link.Hello();
        };
        using (var k = Registry.CurrentUser.OpenSubKey(RunKey)) _boot.Checked = k?.GetValue("Warren") != null;
        _boot.CheckedChanged += (_, _) =>
        {
            using var k = Registry.CurrentUser.CreateSubKey(RunKey);
            if (_boot.Checked) k.SetValue("Warren", $"\"{Environment.ProcessPath}\""); else k.DeleteValue("Warren", false);
        };
        _icon = new NotifyIcon { Icon = new Icon(ico, SystemInformation.SmallIconSize), Text = "Warren", ContextMenuStrip = menu, Visible = true };
        _icon.DoubleClick += (_, _) => OpenHub();
        _icon.BalloonTipClicked += (_, _) =>
        {
            // Never opens the file itself, only shows where it landed.
            if (_lastFile != null) Machine.Open("explorer.exe", $"/select,\"{_lastFile}\"");
            else if (_lastText != null) Clipboard.SetText(_lastText);
        };
        if (cfg.GetKey() == null && !quiet) _ui.BeginInvoke(Pair); else Connect();
    }

    void Connect()
    {
        _link?.Dispose();
        _link = new HubLink(_cfg, _ui) { Folder = _folder };
        _link.StateChanged += s => _ui.BeginInvoke(() => { _state.Text = s; _icon.Text = "Warren: " + s; });
        _link.Arrived += (title, text, file) => _ui.BeginInvoke(() =>
        {
            (_lastFile, _lastText) = (file, text);
            if (_quiet) return;
            var body = text.Length > 200 ? text[..200] + "…" : text;
            _icon.ShowBalloonTip(5000, title, body + (file == null ? "\n(click to copy)" : "\n(click to show it)"), ToolTipIcon.None);
        });
        _link.Start();
    }

    bool AddClaudeFolder()
    {
        using var d = new FolderBrowserDialog { Description = "Pick a folder Claude may work in", UseDescriptionForTitle = true };
        if (d.ShowDialog() != DialogResult.OK) return false;
        if (!_cfg.ClaudeFolders.Contains(d.SelectedPath, StringComparer.OrdinalIgnoreCase)) _cfg.ClaudeFolders.Add(d.SelectedPath);
        _cfg.Save();
        return true;
    }

    void OpenHub() { if (_cfg.Hub != "") Machine.Open(_cfg.Hub); else Pair(); }

    void Pair()
    {
        using var f = new PairForm(_cfg, _icon.Icon!);
        if (f.ShowDialog() == DialogResult.OK) Connect();
    }

    protected override void ExitThreadCore() { _icon.Visible = false; _link?.Dispose(); base.ExitThreadCore(); }
}
