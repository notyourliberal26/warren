using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Warren;

/// <summary>An app the other devices may open. Only what is listed in apps.json can be launched.</summary>
sealed class AppEntry
{
    public string Id { get; set; } = "";
    public string Label { get; set; } = "";
    public string Path { get; set; } = "";
    public string Args { get; set; } = "";
}

sealed class Config
{
    public string Hub { get; set; } = "";
    public string Name { get; set; } = "";
    /// <summary>The device key, encrypted so only this Windows account can read it.</summary>
    public string Key { get; set; } = "";
    public bool Paused { get; set; }
    /// <summary>Action ids to hide from the Warren, e.g. "screenshot".</summary>
    public List<string> Disabled { get; set; } = [];

    /// <summary>True when the output ignores Windows' volume, so volume and mute act on every app instead.</summary>
    public bool VolumeByApps { get; set; }
    public double AppsLevel { get; set; } = 100;
    public bool AppsMuted { get; set; }
    public Dictionary<string, AppShare> Shares { get; set; } = [];

    /// <summary>Off until someone switches it on at this PC, from the tray.</summary>
    public bool ClaudeOn { get; set; }
    /// <summary>The only folders Claude may be started in.</summary>
    public List<string> ClaudeFolders { get; set; } = [];
    /// <summary>Where claude.exe is, if it is somewhere unusual.</summary>
    public string ClaudePath { get; set; } = "";

    static readonly Lock Saving = new();
    static readonly JsonSerializerOptions Opt = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    public static string Dir { get; private set; } = System.IO.Path.Combine(AppContext.BaseDirectory, "data");
    static string File => System.IO.Path.Combine(Dir, "config.json");
    static string AppsFile => System.IO.Path.Combine(Dir, "apps.json");

    public static Config Load(string? dir)
    {
        if (dir != null) Dir = System.IO.Path.GetFullPath(dir);
        Directory.CreateDirectory(Dir);
        return System.IO.File.Exists(File)
            ? JsonSerializer.Deserialize<Config>(System.IO.File.ReadAllText(File), Opt) ?? new Config()
            : new Config();
    }

    public void Save()
    {
        lock (Saving)
        {
            System.IO.File.WriteAllText(File + ".tmp", JsonSerializer.Serialize(this, Opt));
            System.IO.File.Move(File + ".tmp", File, true);
        }
    }

    public void SetKey(string key) => Key = Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(key), null, DataProtectionScope.CurrentUser));

    public string? GetKey()
    {
        if (Key == "") return null;
        try { return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(Key), null, DataProtectionScope.CurrentUser)); }
        catch (Exception e) when (e is CryptographicException or FormatException) { Log.Write("The saved key cannot be read on this account."); return null; }
    }

    public static List<AppEntry> Apps()
    {
        if (!System.IO.File.Exists(AppsFile)) System.IO.File.WriteAllText(AppsFile, "[]");
        try
        {
            var list = JsonSerializer.Deserialize<List<AppEntry>>(System.IO.File.ReadAllText(AppsFile), Opt) ?? [];
            return list.Where(a => a.Id != "" && a.Label != "" && System.IO.File.Exists(a.Path)).ToList();
        }
        catch (JsonException e) { Log.Write("apps.json is not valid: " + e.Message); return []; }
    }

    public static string AppsPath { get { Apps(); return AppsFile; } }
}

static class Log
{
    static readonly Lock Gate = new();
    public static void Write(string line)
    {
        lock (Gate)
        {
            try
            {
                var f = Path.Combine(Config.Dir, "agent.log");
                if (File.Exists(f) && new FileInfo(f).Length > 512 * 1024) File.Move(f, f + ".old", true);
                File.AppendAllText(f, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss}  {line}{Environment.NewLine}");
            }
            catch (IOException) { }
        }
    }
}
