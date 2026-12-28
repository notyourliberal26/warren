using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text.Json;

namespace Warren;

/// <summary>The wire to the hub. Reconnects by itself, forever, unless the hub says this device was removed.</summary>
sealed class HubLink : IDisposable
{
    static readonly JsonSerializerOptions Opt = new(JsonSerializerDefaults.Web);
    readonly Config _cfg;
    readonly Deeds _deeds;
    readonly HttpClient _http = new() { Timeout = Timeout.InfiniteTimeSpan };
    readonly SemaphoreSlim _sending = new(1, 1);
    readonly SemaphoreSlim _saving = new(1, 1);
    readonly HashSet<string> _handled = [];
    readonly CancellationTokenSource _stop = new();
    ClientWebSocket? _ws;
    CancellationTokenSource? _watch;

    public event Action<string>? StateChanged;
    /// <summary>title, text, and the saved file if there is one</summary>
    public event Action<string, string, string?>? Arrived;

    public HubLink(Config cfg, Control ui)
    {
        _cfg = cfg;
        _deeds = new Deeds(cfg, ui, SendFile, Tell, () => _ = Task.Run(async () => { try { await Hello(); } catch (Exception e) { Log.Write("Could not update the buttons: " + e.Message); } }));
    }

    public static async Task Pair(Config cfg, string hub, string code, string name)
    {
        var root = Root(hub);
        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };
        using var r = await http.PostAsJsonAsync(new Uri(root, "api/pair"), new { code, name, only = "device", kind = SystemInformation.PowerStatus.BatteryChargeStatus.HasFlag(BatteryChargeStatus.NoSystemBattery) ? "pc" : "laptop" });
        var body = await r.Content.ReadFromJsonAsync<JsonElement>();
        if (!r.IsSuccessStatusCode) throw new InvalidOperationException(body.GetProperty("message").GetString());
        if (body.GetProperty("role").GetString() != "device") throw new InvalidOperationException("That code was for a remote or an owner. Make one for \"Can be controlled\".");
        cfg.Hub = root.ToString();
        cfg.Name = name;
        cfg.SetKey(body.GetProperty("key").GetString()!);
        cfg.Save();
    }

    static Uri Root(string hub)
    {
        hub = hub.Trim();
        if (!hub.Contains("://")) hub = (hub.StartsWith("localhost") || hub.StartsWith("127.") ? "http://" : "https://") + hub;
        if (!Uri.TryCreate(hub, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https")) throw new InvalidOperationException("That hub address does not look right.");
        // The key travels on every connection, so plain http is only for a hub on this same PC.
        if (u.Scheme == "http" && !u.IsLoopback) throw new InvalidOperationException("A hub on another machine needs an https address.");
        return new Uri(u.GetLeftPart(UriPartial.Authority) + "/");
    }

    public void Start() => _ = Task.Run(Loop);

    async Task Loop()
    {
        var wait = 1;
        while (!_stop.IsCancellationRequested)
        {
            var key = _cfg.GetKey();
            if (key == null || _cfg.Hub == "") { StateChanged?.Invoke("Not paired"); return; }
            try
            {
                var root = Root(_cfg.Hub);
                _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", key);
                using var ws = new ClientWebSocket();
                ws.Options.SetRequestHeader("Authorization", "Bearer " + key);
                ws.Options.CollectHttpResponseDetails = true;
                ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
                ws.Options.KeepAliveTimeout = TimeSpan.FromSeconds(20);
                try { await ws.ConnectAsync(new UriBuilder(root) { Scheme = root.Scheme == "https" ? "wss" : "ws", Path = "/ws" }.Uri, _stop.Token); }
                catch (WebSocketException) when (ws.HttpStatusCode == HttpStatusCode.Unauthorized) { Removed(); return; }
                _ws = ws;
                wait = 1;
                _deeds.Refresh();
                await Hello();
                Log.Write("Connected to " + root);
                StateChanged?.Invoke("Connected");
                await Listen(ws);
                if ((int?)ws.CloseStatus == 4001) { Removed(); return; }
            }
            catch (OperationCanceledException) when (_stop.IsCancellationRequested) { return; }
            catch (Exception e) { Log.Write("Connection: " + e.Message); }
            finally { _ws = null; Watch(false); }
            StateChanged?.Invoke("Looking for the hub");
            try { await Task.Delay(TimeSpan.FromSeconds(wait), _stop.Token); } catch (OperationCanceledException) { return; }
            wait = Math.Min(wait * 2, 30);
        }
    }

    void Removed()
    {
        Log.Write("The hub no longer knows this device.");
        _cfg.Key = "";
        _cfg.Save();
        StateChanged?.Invoke("Removed from the Warren");
    }

    /// <summary>Tells the hub what this PC can do. Sent again whenever that changes.</summary>
    public Task Hello() => Send(new
    {
        type = "hello",
        paused = _cfg.Paused,
        info = new { host = Environment.MachineName, os = "Windows " + (Environment.OSVersion.Version.Build >= 22000 ? "11" : "10"), version = Application.ProductVersion.Split('+')[0] },
        actions = _deeds.All().Select(d => new { d.Id, d.Label, d.Group, d.Confirm, d.Owner, Params = d.Params }),
    });

    async Task Send(object msg)
    {
        var ws = _ws;
        if (ws?.State != WebSocketState.Open) return;
        var data = JsonSerializer.SerializeToUtf8Bytes(msg, Opt);
        await _sending.WaitAsync(_stop.Token);
        try { await ws.SendAsync(data, WebSocketMessageType.Text, true, _stop.Token); }
        finally { _sending.Release(); }
    }

    async Task Listen(ClientWebSocket ws)
    {
        var buf = new byte[16 * 1024];
        using var all = new MemoryStream();
        while (true)
        {
            var r = await ws.ReceiveAsync(buf, _stop.Token);
            if (r.MessageType == WebSocketMessageType.Close) return;
            all.Write(buf, 0, r.Count);
            if (all.Length > 1024 * 1024) throw new InvalidOperationException("The hub sent something far too big.");
            if (!r.EndOfMessage) continue;
            var m = JsonSerializer.Deserialize<JsonElement>(all.GetBuffer().AsSpan(0, (int)all.Length));
            all.SetLength(0);
            switch (m.GetProperty("type").GetString())
            {
                case "watch": Watch(m.GetProperty("on").GetBoolean()); break;
                case "run": _ = Task.Run(() => Run(m)); break;
                case "drop": _ = Task.Run(() => Receive(m.GetProperty("drop"))); break;
            }
        }
    }

    async Task Run(JsonElement m)
    {
        var id = m.GetProperty("id").GetString();
        var action = m.GetProperty("action").GetString();
        var who = m.GetProperty("fromName").GetString();
        bool ok; string said;
        try
        {
            if (_cfg.Paused) throw new InvalidOperationException("Remote control is paused on this PC.");
            var deed = _deeds.All().Find(d => d.Id == action) ?? throw new InvalidOperationException("This PC no longer offers that.");
            if (deed.Owner && !(m.TryGetProperty("role", out var role) && role.GetString() == "owner")) throw new InvalidOperationException("Only an owner device can do that.");
            said = await deed.Do(m.GetProperty("args"), m.GetProperty("from").GetString()!);
            ok = true;
        }
        catch (Exception e) { ok = false; said = e.Message; }
        Log.Write($"{who} ran {action}: {(ok ? "ok" : "failed")} {said}");
        try { await Send(new { type = "result", id, ok, message = said }); } catch (Exception e) { Log.Write("Could not answer: " + e.Message); }
    }

    Dictionary<string, object> Status()
    {
        var s = Machine.Status();
        if (_cfg.VolumeByApps) { s["volume"] = Math.Round(_cfg.AppsLevel); s["muted"] = _cfg.AppsMuted; }
        _deeds.Notes(s);
        return s;
    }

    void Watch(bool on)
    {
        if (on == (_watch != null)) return;
        _watch?.Cancel();
        _watch = on ? new CancellationTokenSource() : null;
        if (_watch is { } w) _ = Task.Run(async () =>
        {
            Machine.Status(); // first reading only sets the CPU baseline
            try
            {
                await Task.Delay(500, w.Token);
                for (var i = 0; ; i++)
                {
                    if (i % 10 == 0 && _deeds.Refresh()) await Hello();
                    await Send(new { type = "status", status = Status() });
                    await Task.Delay(3000, w.Token);
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception e) { Log.Write("Readings stopped: " + e.Message); }
        });
    }

    // ---- drops
    public static string DropFolder => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads", "Warren");
    public string Folder { get; init; } = DropFolder;

    async Task Receive(JsonElement d)
    {
        var id = d.GetProperty("id").GetString()!;
        await _saving.WaitAsync();
        try
        {
            if (!_handled.Contains(id))
            {
                var from = d.GetProperty("fromName").GetString()!;
                if (d.TryGetProperty("file", out var f) && f.ValueKind == JsonValueKind.Object)
                {
                    var path = await Save(id, f.GetProperty("name").GetString()!);
                    Arrived?.Invoke($"{from} left you a file", Path.GetFileName(path), path);
                }
                else Arrived?.Invoke($"A whisper from {from}", d.GetProperty("text").GetString()!, null);
                _handled.Add(id);
            }
            await Send(new { type = "ack", id });
        }
        catch (Exception e) { Log.Write("Drop failed, will retry on reconnect: " + e.Message); }
        finally { _saving.Release(); }
    }

    async Task<string> Save(string id, string name)
    {
        Directory.CreateDirectory(Folder);
        using var r = await _http.GetAsync(new Uri(new Uri(_cfg.Hub), "api/files/" + id), HttpCompletionOption.ResponseHeadersRead, _stop.Token);
        r.EnsureSuccessStatusCode();
        var part = Path.Combine(Folder, id + ".part");
        try
        {
            await using (var to = File.Create(part)) await r.Content.CopyToAsync(to, _stop.Token);
            var path = FreePath(Folder, SafeName(name));
            File.Move(part, path);
            return path;
        }
        catch { File.Delete(part); throw; }
    }

    internal static string SafeName(string name)
    {
        foreach (var c in Path.GetInvalidFileNameChars()) name = name.Replace(c, '_');
        name = name.Trim().TrimEnd('.', ' ');
        var stem = name.Split('.')[0].Trim().ToUpperInvariant();
        if (stem is "" or "CON" or "PRN" or "AUX" or "NUL" || (stem.Length == 4 && (stem.StartsWith("COM") || stem.StartsWith("LPT")))) name = "_" + name;
        return name;
    }

    static string FreePath(string dir, string name)
    {
        var path = Path.Combine(dir, name);
        for (var i = 2; File.Exists(path); i++) path = Path.Combine(dir, $"{Path.GetFileNameWithoutExtension(name)} ({i}){Path.GetExtension(name)}");
        return path;
    }

    async Task SendFile(string file, string name, string to)
    {
        await using var s = File.OpenRead(file);
        using var req = new HttpRequestMessage(HttpMethod.Post, new Uri(new Uri(_cfg.Hub), "api/file?to=" + Uri.EscapeDataString(to))) { Content = new StreamContent(s) };
        req.Headers.Add("X-Warren-Name", Uri.EscapeDataString(name));
        using var r = await _http.SendAsync(req, _stop.Token);
        if (!r.IsSuccessStatusCode) throw new InvalidOperationException("The hub would not take the file.");
    }

    /// <summary>Leaves words in someone's drops. Tries for a while, because long jobs can end while the hub is away.</summary>
    async Task Tell(string to, string text)
    {
        if (text.Length > 19000) text = text[..19000] + "\n\n(cut short, it was too long)";
        for (var i = 0; ; i++)
        {
            try
            {
                using var r = await _http.PostAsJsonAsync(new Uri(new Uri(_cfg.Hub), "api/drop"), new { to, text }, _stop.Token);
                if (r.IsSuccessStatusCode) return;
                if ((int)r.StatusCode < 500) { Log.Write($"The hub refused a message ({(int)r.StatusCode})."); return; }
            }
            catch (HttpRequestException) { }
            catch (OperationCanceledException) { return; }
            if (i == 20) { Log.Write("Gave up on a message for the hub."); return; }
            try { await Task.Delay(15000, _stop.Token); } catch (OperationCanceledException) { return; }
        }
    }

    public void Dispose() { _deeds.Stop(); _stop.Cancel(); _http.Dispose(); }
}
