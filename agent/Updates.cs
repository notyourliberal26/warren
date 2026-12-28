using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace Warren;

/// <summary>Runs a program without a window and collects what it says.</summary>
static class Quiet
{
    public static ProcessStartInfo Info(string exe, params string[] args)
    {
        var i = new ProcessStartInfo(exe) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
        foreach (var a in args) i.ArgumentList.Add(a);
        return i;
    }

    public static async Task<(int Code, string Out, string Err)> Run(ProcessStartInfo info, TimeSpan limit, string? input = null, Action<Process>? started = null)
    {
        if (input != null) { info.RedirectStandardInput = true; info.StandardInputEncoding = new UTF8Encoding(false); }
        using var p = Process.Start(info) ?? throw new InvalidOperationException("It would not start.");
        started?.Invoke(p);
        var (o, e) = (p.StandardOutput.ReadToEndAsync(), p.StandardError.ReadToEndAsync());
        if (input != null) { try { await p.StandardInput.WriteAsync(input); p.StandardInput.Close(); } catch (IOException) { } }
        using var late = new CancellationTokenSource(limit);
        try { await p.WaitForExitAsync(late.Token); }
        catch (OperationCanceledException)
        {
            p.Kill(true);
            throw new InvalidOperationException($"It took longer than {limit.TotalMinutes:0} minutes, so I stopped it.");
        }
        return (p.ExitCode, await o, await e);
    }
}

/// <summary>Reads Steam's own notes about each game, and asks Steam to update the ones that are waiting.</summary>
sealed partial class Steam
{
    public const string Group = "Steam games";
    sealed record Game(string Id, string Name, bool Waiting);
    volatile List<Game> _games = [];

    [GeneratedRegex("\"([^\"]+)\"\\s+\"((?:[^\"\\\\]|\\\\.)*)\"")]
    private static partial Regex Pair();

    public bool Scan()
    {
        var before = _games;
        var now = new List<Game>();
        using var k = Registry.CurrentUser.OpenSubKey(@"Software\Valve\Steam");
        if (k?.GetValue("SteamPath") is string root)
        {
            var folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { Path.GetFullPath(root) };
            foreach (Match m in Pair().Matches(Read(Path.Combine(root, "steamapps", "libraryfolders.vdf"))))
                if (m.Groups[1].Value == "path") folders.Add(Path.GetFullPath(m.Groups[2].Value.Replace(@"\\", @"\")));
            foreach (var f in folders)
            {
                var apps = Path.Combine(f, "steamapps");
                if (!Directory.Exists(apps)) continue;
                foreach (var file in Directory.EnumerateFiles(apps, "appmanifest_*.acf"))
                {
                    var v = new Dictionary<string, string>();
                    foreach (Match m in Pair().Matches(Read(file))) v.TryAdd(m.Groups[1].Value, m.Groups[2].Value);
                    if (!v.TryGetValue("appid", out var id) || !id.All(char.IsAsciiDigit) || !v.TryGetValue("name", out var name)) continue;
                    // 4: installed, 2: Steam knows of an update it has not done yet
                    var flags = int.TryParse(v.GetValueOrDefault("StateFlags"), out var n) ? n : 0;
                    now.Add(new Game(id, name, (flags & 6) == 6));
                }
            }
        }
        now = now.DistinctBy(g => g.Id).OrderBy(g => g.Name, StringComparer.OrdinalIgnoreCase).ToList();
        _games = now;
        return !before.Where(g => g.Waiting).SequenceEqual(now.Where(g => g.Waiting)) || (before.Count == 0) != (now.Count == 0);
    }

    static string Read(string file)
    {
        try { using var s = new StreamReader(new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)); return s.ReadToEnd(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return ""; }
    }

    public (string, bool)? Note()
    {
        var all = _games;
        if (all.Count == 0) return null;
        var n = all.Count(g => g.Waiting);
        return n == 0 ? ($"All {all.Count} are up to date", true) : ($"{n} of {all.Count} waiting for an update", false);
    }

    public IEnumerable<Deed> Deeds()
    {
        var waiting = _games.Where(g => g.Waiting).ToList();
        if (waiting.Count == 0) yield break;
        var options = new List<Option>();
        if (waiting.Count > 1) options.Add(new("all", $"All {waiting.Count} waiting games"));
        options.AddRange(waiting.Select(g => new Option(g.Id, g.Name)));
        yield return new Deed("steam-update", "Update", Group, Update, false, new Param("game", "Game", "choice", Options: options));
    }

    async Task<string> Update(JsonElement a, string _)
    {
        var pick = a.GetProperty("game").GetString();
        var list = _games.Where(g => g.Waiting && (pick == "all" || g.Id == pick)).ToList();
        if (list.Count == 0) throw new InvalidOperationException("That game is not waiting for an update any more.");
        // Checking a game's files makes Steam bring it up to date straight away, instead of at its own planned time.
        foreach (var g in list) { Machine.Open("steam://validate/" + g.Id); if (list.Count > 1) await Task.Delay(700); }
        return list.Count == 1 ? $"Asked Steam to update {list[0].Name}." : $"Asked Steam to update {list.Count} games.";
    }
}

/// <summary>App updates through winget, one app at a time.</summary>
sealed partial class AppUpdates(Func<string, string, Task> tell, Action changed)
{
    public const string Group = "App updates";
    sealed record App(string Id, string Name, string Now, string Next);
    static readonly string Winget = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Microsoft\WindowsApps\winget.exe");
    volatile List<App>? _apps;
    volatile string? _doing;
    int _busy;

    // Name, id, version (sometimes "< 1.2"), new version, source. Only the name can hold spaces.
    [GeneratedRegex(@"^(\S.*?)\s+(\S+)\s+((?:[<>] )?\S+)\s+(\S+)\s+(winget|msstore)\s*$")]
    private static partial Regex Row();

    static List<App> Parse(string text) => text.Split('\n').Select(l => Row().Match(l.TrimEnd().Split('\r')[^1]))
        .Where(m => m.Success && !m.Groups[2].Value.Contains('…'))
        .Select(m => new App(m.Groups[2].Value, m.Groups[1].Value.TrimEnd('…'), m.Groups[3].Value, m.Groups[4].Value)).DistinctBy(a => a.Id).ToList();

    public (string, bool)? Note() => !File.Exists(Winget) ? null
        : _doing is { } d ? (d, true)
        : _apps is not { } a ? ("Not checked yet", true)
        : a.Count == 0 ? ("Everything is up to date", true) : ($"{a.Count} app{(a.Count == 1 ? " has" : "s have")} an update", false);

    public IEnumerable<Deed> Deeds()
    {
        if (!File.Exists(Winget)) yield break;
        yield return new Deed("apps-check", "Check for updates", Group, (_, _) => Begin("Checking for updates", Check, "Checking. The list appears here in a moment."));
        if (_apps is { Count: > 0 } a)
            yield return new Deed("apps-update", "Update", Group, Update, true, new Param("app", "App", "choice", Options: a.Select(x => new Option(x.Id, $"{x.Name} ({x.Now} to {x.Next})")).ToList()));
    }

    Task<string> Begin(string doing, Func<Task> work, string said)
    {
        if (Interlocked.Exchange(ref _busy, 1) == 1) throw new InvalidOperationException("Still busy: " + _doing);
        _doing = doing;
        _ = Task.Run(async () =>
        {
            try { await work(); }
            catch (Exception e) { Log.Write(doing + " failed: " + e.Message); }
            finally { _doing = null; Volatile.Write(ref _busy, 0); changed(); }
        });
        return Task.FromResult(said);
    }

    async Task Check()
    {
        var r = await Quiet.Run(Quiet.Info(Winget, "upgrade", "--accept-source-agreements", "--disable-interactivity"), TimeSpan.FromMinutes(3));
        var found = Parse(r.Out);
        if (r.Code != 0 && found.Count == 0) Log.Write($"winget upgrade ended with 0x{r.Code:X8}");
        _apps = found;
    }

    Task<string> Update(JsonElement a, string from)
    {
        var app = _apps?.Find(x => x.Id == a.GetProperty("app").GetString()) ?? throw new InvalidOperationException("That update is not in the list any more.");
        return Begin("Updating " + app.Name, async () =>
        {
            string said;
            try
            {
                var r = await Quiet.Run(Quiet.Info(Winget, "upgrade", "--id", app.Id, "--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"), TimeSpan.FromMinutes(30));
                var last = r.Out.Split('\n').Select(l => l.Trim().Split('\r')[^1].Trim()).LastOrDefault(l => l != "") ?? "";
                if (r.Code == 0) _apps = _apps?.Where(x => x.Id != app.Id).ToList();
                said = r.Code == 0 ? $"{app.Name} was updated to {app.Next}." : $"{app.Name} was not updated: {last} (0x{r.Code:X8})";
            }
            catch (Exception e) { said = $"{app.Name} was not updated: {e.Message}"; }
            Log.Write(said);
            await tell(from, said);
        }, $"Updating {app.Name}. Windows may ask for a yes at the PC. The result will land in your drops.");
    }
}
