using System.Text.Json;

namespace Warren;

sealed record Param(string Name, string Label, string Type, double Min = 0, double Max = 100, IReadOnlyList<Option>? Options = null);
sealed record Option(string Value, string Label);
sealed record Deed(string Id, string Label, string Group, Func<JsonElement, string, Task<string>> Do, bool Confirm = false, params Param[] Params)
{
    /// <summary>Only a device with the owner role may ask for this.</summary>
    public bool Owner { get; init; }
}

/// <summary>The full list of things other devices may ask of this PC. Nothing outside it can run.</summary>
sealed class Deeds(Config cfg, Control ui, Func<string, string, string, Task> sendFile, Func<string, string, Task> tell, Action changed)
{
    readonly AppMixer _apps = new(cfg);
    readonly Steam _steam = new();
    readonly AppUpdates _updates = new(tell, changed);
    readonly ClaudeRunner _claude = new(cfg, tell, changed);

    /// <summary>Looks at Steam again. True when the buttons should change.</summary>
    public bool Refresh() => _steam.Scan();

    /// <summary>One line per group for the page: "@Group" is the words, "!Group" whether all is well.</summary>
    public void Notes(Dictionary<string, object> s)
    {
        void Add(string group, (string Words, bool Well)? n) { if (n is { } v) { s["@" + group] = v.Words; s["!" + group] = v.Well; } }
        Add(Steam.Group, _steam.Note());
        Add(AppUpdates.Group, _updates.Note());
        Add(ClaudeRunner.Group, _claude.Note());
    }

    public void Stop() => _claude.Kill();

    string Volume(double v)
    {
        if (cfg.VolumeByApps) { var n = _apps.Set(v); return $"Volume is {v:0}% across {n} apps."; }
        Machine.SetVolume(v);
        return $"Volume is {v:0}%.";
    }

    static Task<string> Ok(Action go, string said) { go(); return Task.FromResult(said); }

    public List<Deed> All()
    {
        var list = new List<Deed>
        {
            new("lock", "Lock", "Power", (_, _) => Ok(Machine.Lock, "Locked.")),
            new("screens-off", "Screens off", "Power", (_, _) => Ok(Machine.ScreensOff, "Screens are off.")),
            new("sleep", "Sleep", "Power", (_, _) => Ok(Machine.SleepSoon, "Going to sleep."), Confirm: true),

            new("volume", "Volume", "Sound", (a, _) => Task.FromResult(Volume(a.GetProperty("level").GetDouble())), false, new Param("level", "Volume", "range")),
            new("mute", "Mute / unmute", "Sound", (_, _) => Task.FromResult((cfg.VolumeByApps ? _apps.ToggleMute() : Machine.ToggleMute()) ? "Muted." : "Unmuted.")),
            new("previous", "Previous", "Sound", (_, _) => Ok(() => Machine.MediaKey(0xB1), "Previous track.")),
            new("play", "Play / pause", "Sound", (_, _) => Ok(() => Machine.MediaKey(0xB3), "Play / pause pressed.")),
            new("next", "Next", "Sound", (_, _) => Ok(() => Machine.MediaKey(0xB0), "Next track.")),

            new("screenshot", "Take a screenshot", "Screen", Shoot),
            new("open", "Open a link", "Screen", (a, _) => { var u = Link(a.GetProperty("url").GetString()); return Ok(() => Machine.Open(u), "Link opened."); }, false, new Param("url", "Web link", "url")),
            new("clipboard", "Put on clipboard", "Screen", (a, _) => { var t = a.GetProperty("text").GetString()!; return Ok(() => ui.Invoke(() => Clipboard.SetText(t)), "On the clipboard."); }, false, new Param("text", "Text", "text")),
        };
        foreach (var app in Config.Apps())
            list.Add(new Deed("app-" + app.Id, app.Label, "Apps", (_, _) => Ok(() => Machine.Open(app.Path, app.Args), $"Opened {app.Label}.")));
        list.AddRange(_steam.Deeds());
        list.AddRange(_updates.Deeds());
        list.AddRange(_claude.Deeds());
        list.RemoveAll(d => cfg.Disabled.Contains(d.Id));
        return list;
    }

    // Checked again here, so a confused hub still cannot make this PC open a local file.
    static string Link(string? s) => Uri.TryCreate(s, UriKind.Absolute, out var u) && (u.Scheme == "https" || u.Scheme == "http")
        ? u.AbsoluteUri : throw new InvalidOperationException("Only http and https links can be opened.");

    async Task<string> Shoot(JsonElement _, string from)
    {
        var file = Machine.Screenshot();
        try { await sendFile(file, $"{cfg.Name} {DateTime.Now:yyyy-MM-dd HH.mm.ss}.png", from); }
        finally { File.Delete(file); }
        return "Screenshot sent to your drops.";
    }
}
