using NAudio.CoreAudioApi;

namespace Warren;

/// <summary>What one app is set to: its own level at full volume, and what Warren last gave it.</summary>
sealed class AppShare
{
    public double Own { get; set; }
    public double Given { get; set; }
}

/// <summary>
/// Volume for outputs that ignore Windows' master volume (such as some USB DACs). Scales every app's own volume
/// together. An app moved by hand in the Windows mixer keeps that new balance.
/// </summary>
sealed class AppMixer(Config cfg, Func<AudioSessionControl, bool>? only = null)
{
    readonly Lock _gate = new();

    double Factor => cfg.AppsMuted ? 0 : cfg.AppsLevel / 100;

    /// <summary>The app's own level, worked out from where its slider is now.</summary>
    internal static double Own(AppShare? known, double now, double factor)
    {
        if (known == null) return now;                                 // never scaled by Warren yet
        if (Math.Abs(now - known.Given) < 0.006) return known.Own;     // untouched since last time
        return factor > 0.01 ? Math.Min(1, now / factor) : now;        // moved by hand
    }

    public int Set(double level) { lock (_gate) return Apply(() => { cfg.AppsLevel = Math.Clamp(level, 0, 100); cfg.AppsMuted = false; }); }
    public bool ToggleMute() { lock (_gate) { Apply(() => cfg.AppsMuted = !cfg.AppsMuted); return cfg.AppsMuted; } }

    /// <summary>Puts every app back to its own level, for when this mode is switched off.</summary>
    public void Restore() { lock (_gate) { Apply(() => { cfg.AppsLevel = 100; cfg.AppsMuted = false; }); cfg.Shares.Clear(); cfg.Save(); } }

    int Apply(Action change)
    {
        using var all = new MMDeviceEnumerator();
        using var speaker = all.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
        var list = speaker.AudioSessionManager.Sessions;
        var apps = new Dictionary<string, List<AudioSessionControl>>();
        for (var i = 0; i < list.Count; i++)
        {
            var s = list[i];
            if (only != null && !only(s)) continue;
            var key = s.GetSessionIdentifier;
            if (!apps.TryGetValue(key, out var same)) apps[key] = same = [];
            same.Add(s);
        }
        var before = Factor;
        var own = apps.ToDictionary(a => a.Key, a => Own(cfg.Shares.GetValueOrDefault(a.Key), a.Value.Max(s => s.SimpleAudioVolume.Volume), before));
        change();
        foreach (var (key, sessions) in apps)
        {
            var give = Math.Clamp(own[key] * Factor, 0, 1);
            foreach (var s in sessions) s.SimpleAudioVolume.Volume = (float)give;
            cfg.Shares[key] = new AppShare { Own = own[key], Given = give };
        }
        cfg.Save();
        return apps.Count;
    }
}
