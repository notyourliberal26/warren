using System.Diagnostics;
using System.Text.Json;

namespace Warren;

/// <summary>Hands a prompt to Claude Code in one of the allowed folders, and drops the answer back to whoever asked.</summary>
sealed class ClaudeRunner(Config cfg, Func<string, string, Task> tell, Action changed)
{
    public const string Group = "Claude";
    static readonly Dictionary<string, string> Modes = new() { ["look"] = "plan", ["edit"] = "acceptEdits", ["act"] = "auto" };
    readonly Lock _gate = new();
    readonly Dictionary<string, string> _chats = new(StringComparer.OrdinalIgnoreCase); // folder -> last session
    Process? _proc;
    bool _busy, _stopped;
    DateTime _since;
    string _where = "";

    string? Exe()
    {
        string[] places = [cfg.ClaudePath, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @".local\bin\claude.exe"),
            .. (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries).Select(p => Path.Combine(p.Trim('"'), "claude.exe"))];
        return Array.Find(places, p => p != "" && File.Exists(p));
    }

    List<string> Folders() => cfg.ClaudeFolders.Where(Directory.Exists).ToList();
    static string Short(string folder) => Path.GetFileName(Path.TrimEndingDirectorySeparator(folder)) is { Length: > 0 } n ? n : folder;

    public (string, bool)? Note()
    {
        if (!cfg.ClaudeOn) return null;
        lock (_gate)
            return _busy ? ($"Working in {_where} for {(DateTime.Now - _since).TotalMinutes:0} min", true)
                : Exe() == null ? ("Claude Code is not installed on this PC", false) : ("Ready", true);
    }

    public IEnumerable<Deed> Deeds()
    {
        var folders = Folders();
        if (!cfg.ClaudeOn || folders.Count == 0 || Exe() == null) yield break;
        bool busy; lock (_gate) busy = _busy;
        if (busy) { yield return new Deed("claude-stop", "Stop", Group, Stop, true) { Owner = true }; yield break; }
        yield return new Deed("claude", "Ask Claude", Group, Ask, false,
            new Param("prompt", "What should Claude do?", "long"),
            new Param("folder", "Folder", "choice", Options: folders.Select(f => new Option(f, Short(f))).ToList()),
            new Param("may", "Allowed to", "choice", Options: [new("look", "Only look"), new("edit", "Change files"), new("act", "Change files and run commands")]),
            new Param("chat", "Chat", "choice", Options: [new("new", "New chat"), new("same", "Carry on the last one")])) { Owner = true };
    }

    Task<string> Ask(JsonElement a, string from)
    {
        // Checked again here, so only folders and modes chosen on this PC can ever be used.
        var folder = Folders().Find(f => f == a.GetProperty("folder").GetString()) ?? throw new InvalidOperationException("Claude is not allowed in that folder.");
        if (!Modes.TryGetValue(a.GetProperty("may").GetString() ?? "", out var mode)) throw new InvalidOperationException("Pick what Claude may do.");
        var prompt = a.GetProperty("prompt").GetString()!;
        var exe = Exe() ?? throw new InvalidOperationException("Claude Code is not installed on this PC.");
        string? chat = null;
        lock (_gate)
        {
            if (_busy) throw new InvalidOperationException("Claude is still busy with the last one.");
            if (a.GetProperty("chat").GetString() == "same" && !_chats.TryGetValue(folder, out chat)) throw new InvalidOperationException("There is no earlier chat from the Warren in that folder. Pick New chat.");
            (_busy, _stopped, _since, _where) = (true, false, DateTime.Now, Short(folder));
        }
        changed();
        _ = Task.Run(async () =>
        {
            string said;
            try { said = await Work(exe, folder, mode, prompt, chat); }
            catch (Exception e) { said = "Something went wrong: " + e.Message; }
            lock (_gate) { if (_stopped) said = "Stopped before it finished. Anything it had already changed is still changed."; _busy = false; _proc = null; }
            Log.Write($"Claude finished in {folder}");
            changed();
            await tell(from, $"Claude in {Short(folder)} on {cfg.Name}\n> {(prompt.Length > 200 ? prompt[..200] + "…" : prompt)}\n\n{said}");
        });
        return Task.FromResult("Claude is on it. The answer will land in your drops.");
    }

    async Task<string> Work(string exe, string folder, string mode, string prompt, string? chat)
    {
        var info = Quiet.Info(exe, "-p", "--output-format", "json", "--permission-mode", mode);
        if (chat != null) { info.ArgumentList.Add("--resume"); info.ArgumentList.Add(chat); }
        info.WorkingDirectory = folder;
        // If Warren itself was started from Claude Code, its settings must not leak into this run.
        foreach (var k in info.Environment.Keys.Where(k => k.StartsWith("CLAUDE", StringComparison.OrdinalIgnoreCase) || k.StartsWith("ANTHROPIC", StringComparison.OrdinalIgnoreCase)).ToList()) info.Environment.Remove(k);
        var r = await Quiet.Run(info, TimeSpan.FromHours(1), prompt, p => { lock (_gate) { _proc = p; if (_stopped) p.Kill(true); } });
        try
        {
            using var j = JsonDocument.Parse(r.Out);
            var o = j.RootElement;
            var failed = o.TryGetProperty("is_error", out var e) && e.ValueKind == JsonValueKind.True;
            if (!failed && o.TryGetProperty("session_id", out var id) && Guid.TryParse(id.GetString(), out var g)) lock (_gate) _chats[folder] = g.ToString();
            var words = o.TryGetProperty("result", out var w) ? w.GetString() ?? "" : "";
            if (words.Contains("/login")) words = "Claude Code is not signed in on this PC. Run claude in a terminal there once and sign in.";
            return words != "" ? words : failed ? "Claude stopped with an error." : "Done. Claude had nothing to add.";
        }
        catch (JsonException)
        {
            var why = (r.Err.Trim() != "" ? r.Err : r.Out).Trim();
            return $"Claude Code did not answer properly (code {r.Code}). {(why.Length > 800 ? why[^800..] : why)}";
        }
    }

    Task<string> Stop(JsonElement _, string __) { Kill(); return Task.FromResult("Claude was told to stop."); }

    public void Kill()
    {
        lock (_gate)
        {
            if (!_busy) return;
            _stopped = true;
            try { _proc?.Kill(true); } catch (InvalidOperationException) { } // it had just finished
        }
    }
}
