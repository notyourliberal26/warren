using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using NAudio.CoreAudioApi;

namespace Warren;

/// <summary>Everything that touches Windows itself: readings, power, sound, screen.</summary>
static class Machine
{
    [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(ref MemoryStatus m);
    [DllImport("user32.dll", SetLastError = true)] static extern bool LockWorkStation();
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

    [StructLayout(LayoutKind.Sequential)]
    struct MemoryStatus { public uint Length, Load; public ulong Total, Avail, TotalPage, AvailPage, TotalVirtual, AvailVirtual, AvailExtended; }

    static long _idle, _total;

    /// <summary>One cheap reading. Only called while someone is looking at the Warren.</summary>
    public static Dictionary<string, object> Status()
    {
        var s = new Dictionary<string, object>();
        if (GetSystemTimes(out var idle, out var kernel, out var user))
        {
            var total = kernel + user;
            if (_total != 0 && total > _total) s["cpu"] = Math.Clamp(Math.Round(100.0 * (1 - (double)(idle - _idle) / (total - _total))), 0, 100);
            (_idle, _total) = (idle, total);
        }
        var m = new MemoryStatus { Length = (uint)Marshal.SizeOf<MemoryStatus>() };
        if (GlobalMemoryStatusEx(ref m)) s["ram"] = m.Load;
        try
        {
            var d = new DriveInfo(Path.GetPathRoot(Environment.SystemDirectory)!);
            s["disk"] = Math.Round(100.0 * (d.TotalSize - d.TotalFreeSpace) / d.TotalSize);
        }
        catch (IOException) { }
        s["uptime"] = Environment.TickCount64 / 1000;
        var p = SystemInformation.PowerStatus;
        if (!p.BatteryChargeStatus.HasFlag(BatteryChargeStatus.NoSystemBattery) && p.BatteryLifePercent <= 1)
        {
            s["battery"] = Math.Round(p.BatteryLifePercent * 100);
            s["charging"] = p.PowerLineStatus == PowerLineStatus.Online;
        }
        try { WithSpeaker(v => { s["volume"] = Math.Round(v.MasterVolumeLevelScalar * 100); s["muted"] = v.Mute; }); }
        catch (COMException) { } // no sound output, which is normal on the bot PC
        return s;
    }

    static void WithSpeaker(Action<AudioEndpointVolume> use)
    {
        using var all = new MMDeviceEnumerator();
        using var speaker = all.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
        use(speaker.AudioEndpointVolume);
    }

    public static void SetVolume(double level) => WithSpeaker(v => v.MasterVolumeLevelScalar = (float)Math.Clamp(level / 100, 0, 1));
    public static bool ToggleMute() { var muted = false; WithSpeaker(v => muted = v.Mute = !v.Mute); return muted; }

    public static void MediaKey(byte vk) { keybd_event(vk, 0, 1, 0); keybd_event(vk, 0, 3, 0); }

    public static void Lock() { if (!LockWorkStation()) throw new InvalidOperationException("Windows refused to lock."); }
    public static void ScreensOff() => PostMessage(0xffff, 0x0112, 0xF170, 2);
    public static void SleepSoon() => _ = Task.Delay(1500).ContinueWith(_ => Application.SetSuspendState(PowerState.Suspend, false, false));

    public static string Screenshot()
    {
        var area = SystemInformation.VirtualScreen;
        var file = Path.Combine(Path.GetTempPath(), $"warren-{Guid.NewGuid():N}.png");
        using var bmp = new Bitmap(area.Width, area.Height);
        try { using var g = Graphics.FromImage(bmp); g.CopyFromScreen(area.Location, Point.Empty, area.Size); }
        catch (System.ComponentModel.Win32Exception) { throw new InvalidOperationException("The screen cannot be captured while it is locked."); }
        bmp.Save(file, ImageFormat.Png);
        return file;
    }

    public static void Open(string what, string args = "")
    {
        using var _ = Process.Start(new ProcessStartInfo(what, args)
        {
            UseShellExecute = true,
            WorkingDirectory = Path.IsPathRooted(what) ? Path.GetDirectoryName(what)! : "",
        });
    }
}
