namespace Warren;

/// <summary>The small window that asks for the hub address and a code.</summary>
sealed class PairForm : Form
{
    static readonly Color Bg = Color.FromArgb(0x1b, 0x13, 0x20), Box = Color.FromArgb(0x2e, 0x22, 0x36), Ink = Color.FromArgb(0x1a, 0x0d, 0x1f),
        Words = Color.FromArgb(0xf4, 0xe9, 0xef), Muted = Color.FromArgb(0xa6, 0x90, 0xac), Pink = Color.FromArgb(0xff, 0xb0, 0xd6), Blood = Color.FromArgb(0xff, 0x6b, 0x84);

    public PairForm(Config cfg, Icon icon)
    {
        Text = "Join the Warren"; Icon = icon; BackColor = Bg; ForeColor = Words;
        Font = new Font("Segoe UI", 10f);
        AutoScaleMode = AutoScaleMode.Dpi; AutoSize = true; AutoSizeMode = AutoSizeMode.GrowAndShrink;
        FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = MinimizeBox = false; StartPosition = FormStartPosition.CenterScreen;
        var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true, Padding = new Padding(22, 16, 22, 20), Dock = DockStyle.Fill };
        Controls.Add(flow);
        flow.Controls.Add(new Label { Text = "Something is waiting on the other end.", AutoSize = true, ForeColor = Pink, Font = new Font("Segoe UI Semibold", 12f), Margin = new Padding(0, 0, 0, 8) });

        TextBox Field(string label, string value)
        {
            flow.Controls.Add(new Label { Text = label, AutoSize = true, ForeColor = Muted, Margin = new Padding(0, 8, 0, 3) });
            var t = new TextBox { Text = value, Width = 340, BackColor = Box, ForeColor = Words, BorderStyle = BorderStyle.FixedSingle, Margin = new Padding(0), AccessibleName = label };
            flow.Controls.Add(t);
            return t;
        }
        var name = Field("Name for this PC", cfg.Name != "" ? cfg.Name : Environment.MachineName);
        var hub = Field("Hub address", cfg.Hub != "" ? cfg.Hub : "http://localhost:8420");
        var code = Field("Step 2: a code from the Keys page (not the one in your browser)", "");
        var error = new Label { AutoSize = true, MaximumSize = new Size(340, 0), ForeColor = Blood, Margin = new Padding(0, 8, 0, 0) };
        flow.Controls.Add(error);
        var go = new Button { Text = "Join", AutoSize = true, Padding = new Padding(18, 4, 18, 4), BackColor = Pink, ForeColor = Ink, FlatStyle = FlatStyle.Flat, Margin = new Padding(0, 12, 0, 0) };
        go.FlatAppearance.BorderSize = 0;
        flow.Controls.Add(go);
        AcceptButton = go;
        Shown += (_, _) => code.Focus();
        go.Click += async (_, _) =>
        {
            go.Enabled = false; error.Text = "";
            try { await HubLink.Pair(cfg, hub.Text, code.Text, name.Text.Trim()); DialogResult = DialogResult.OK; }
            catch (HttpRequestException) { error.Text = "Nobody answered at that address. Is the hub running?"; }
            catch (Exception ex) { error.Text = ex.Message; }
            go.Enabled = true;
        };
    }
}
