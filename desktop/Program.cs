using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace MeshTalk
{
    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
#if COMPACT
            if (PortableUpdate.HandleArguments(args)) return;
#endif
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var vault = new Vault();
            string suffix;
            using (var sha = System.Security.Cryptography.SHA256.Create())
            {
                suffix = BitConverter.ToString(sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(vault.Folder.ToUpperInvariant()))).Replace("-", "");
            }
            // A second launch brings the running window back (it may be hidden in the tray).
            using (var reveal = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\MeshTalk.Show." + suffix))
            using (var mutex = new Mutex(true, "Local\\MeshTalk.Desktop." + suffix, out bool first))
            {
                if (!first) { reveal.Set(); return; }
                Shell.Reveal = reveal;
#if COMPACT
                try { CompactClient.Prepare(vault.Folder); }
                catch (Exception e)
                {
                    MessageBox.Show("Не удалось подготовить файлы Mira в папке профиля.\n" + e.Message, "Mira");
                    return;
                }
#endif
                RunShell(vault);
            }
        }

        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
        static void RunShell(Vault vault)
        {
#if COMPACT
            CoreWebView2Environment.SetLoaderDllFolderPath(CompactClient.AssetDirectory);
#endif
            Application.Run(new Shell(vault));
        }
    }
    sealed class Shell : Form
    {
        const string AppOrigin = "https://meshtalk.invalid";
        static readonly Size PreferredMinimum = new Size(1260, 800);
        readonly WebView2 browser = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.Black };
        readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 600000, RecursionLimit = 24 };
        readonly Vault vault;
        Discovery lan;
        int lanUsers;
        readonly PortMapper ports = new PortMapper();
        // Mouse 4/5, Ctrl, Alt, Caps Lock, `, V, F8 and F9 - the choices offered in the settings.
        static readonly int[] PttKeys = { 5, 6, 162, 163, 164, 165, 20, 192, 86, 119, 120 };
        readonly System.Windows.Forms.Timer pttTimer = new System.Windows.Forms.Timer { Interval = 20 };
        int pttKey;
        bool pttDown;
        readonly Resources resources = new Resources();
        TaskCompletionSource<bool> closing;
        bool mayClose;
        bool quitting;
        bool maximized;
        bool trayHinted;
        public static EventWaitHandle Reveal;
        NotifyIcon tray;
        // Custom message: really quit (the tray menu's «Выйти» and automated tests use it).
        const int QuitMessage = 0x8000 + 0x51;
#if COMPACT
        readonly PortableUpdate updater = new PortableUpdate();
#endif
        public Shell(Vault vault)
        {
            this.vault = vault;
            Text = "Mira";
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            AutoScaleMode = AutoScaleMode.Dpi;
            // Test windows open on a secondary monitor when there is one, away from the user's work.
            var screen = QaBackground ? (Array.Find(Screen.AllScreens, s => !s.Primary) ?? Screen.PrimaryScreen) : Screen.FromPoint(Cursor.Position);
            var workArea = screen.WorkingArea;
            var minimum = new Size(Math.Min(PreferredMinimum.Width, workArea.Width),
                Math.Min(PreferredMinimum.Height, workArea.Height));
            StartPosition = FormStartPosition.Manual;
            MinimumSize = minimum;
            Bounds = new Rectangle(workArea.Left + (workArea.Width - minimum.Width) / 2,
                workArea.Top + (workArea.Height - minimum.Height) / 2, minimum.Width, minimum.Height);
            WindowState = FormWindowState.Maximized;
            pttTimer.Tick += (_, __) => PollPtt();
            Controls.Add(browser); Shown += async (_, __) => { if (QaBackground) SendToBack(); await Start(); };
            Resize += (_, __) => { bool max = WindowState == FormWindowState.Maximized; if (max != maximized) { maximized = max; Post(new { kind = "window", value = max }); } };
            FormClosing += ClosingRoom;
            CreateTray();
            if (Reveal != null)
                ThreadPool.RegisterWaitForSingleObject(Reveal, (_, __) => { try { BeginInvoke((Action)ShowFromTray); } catch (InvalidOperationException) { } }, null, -1, false);
            FormClosed += (_, __) => { if (tray != null) { tray.Visible = false; tray.Dispose(); } pttTimer.Dispose(); NetworkChange.NetworkAddressChanged -= NetworkChanged; lan?.Dispose(); ports.Dispose(); };
        }
        async void ClosingRoom(object sender, FormClosingEventArgs e)
        {
            if (mayClose || browser.CoreWebView2 == null || e.CloseReason == CloseReason.WindowsShutDown) return;
            e.Cancel = true;
            // The close button, Alt+F4 and the taskbar's «Закрыть окно» only hide Mira to the tray.
            if (!quitting) { HideToTray(); return; }
            if (closing != null) return;
            closing = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            try
            {
                Post(new { kind = "closing" });
                await Task.WhenAny(closing.Task, Task.Delay(6500));
            }
            finally { mayClose = true; BeginInvoke((Action)Close); }
        }
        void Quit() { quitting = true; Close(); }
        void HideToTray()
        {
            Hide();
            if (trayHinted || tray == null || !tray.Visible) return;
            trayHinted = true;
            tray.ShowBalloonTip(4000, "Mira работает в трее", "Звонок продолжается. Выйти — правой кнопкой по значку.", ToolTipIcon.None);
        }
        void ShowFromTray()
        {
            if (IsDisposed) return;
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = maximized ? FormWindowState.Maximized : FormWindowState.Normal;
            Activate();
        }
        void CreateTray()
        {
            // The tray menu in the app's own look: the dark panel, rounded corners and a soft
            // outline from Windows 11, roomy rows that light up as rounded pills, and line icons.
            var menu = new ContextMenuStrip { ShowImageMargin = false, ShowCheckMargin = false, Renderer = new TrayRenderer(), Font = new Font("Segoe UI", 10f), DropShadowEnabled = false };
            float scale = menu.DeviceDpi / 96f;
            int Px(float value) => (int)Math.Round(value * scale);
            menu.Padding = new Padding(Px(6), Px(6), Px(6), Px(6));
            var open = new ToolStripMenuItem("Открыть Mira", null, (_, __) => ShowFromTray()) { Font = new Font("Segoe UI Semibold", 10f), Tag = "\uE8A7" };
            var quit = new ToolStripMenuItem("Выйти из Mira", null, (_, __) => Quit()) { Tag = "\uE7E8", ForeColor = TrayRenderer.Danger };
            foreach (var item in new[] { open, quit })
            {
                item.Padding = new Padding(Px(36), Px(7), Px(26), Px(7));
                item.Margin = new Padding(0, Px(1), 0, Px(1));
            }
            // The same breathing room above the first row and below the last as at the sides.
            open.Margin = new Padding(0, Px(4), 0, Px(1));
            quit.Margin = new Padding(0, Px(1), 0, Px(4));
            menu.Items.AddRange(new ToolStripItem[] { open, new ToolStripSeparator { Margin = new Padding(0, Px(1), 0, Px(1)) }, quit });
            menu.HandleCreated += (_, __) => TrayRenderer.Frame(menu.Handle);
            tray = new NotifyIcon { Text = "Mira", Icon = Icon ?? SystemIcons.Application, ContextMenuStrip = menu, Visible = !QaBackground };
            tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) ShowFromTray(); };
            tray.BalloonTipClicked += (_, __) => ShowFromTray();
            // Tests only (MESHTALK_QA_TRAY_SHOT=file.png): open the menu on the second screen,
            // photograph it with its corners and outline, and close it again.
            var shot = Environment.GetEnvironmentVariable("MESHTALK_QA_TRAY_SHOT");
            if (QaBackground && !string.IsNullOrEmpty(shot))
            {
                var screen = Array.Find(Screen.AllScreens, s => !s.Primary) ?? Screen.PrimaryScreen;
                var timer = new System.Windows.Forms.Timer { Interval = 1500 };
                timer.Tick += (_, __) =>
                {
                    timer.Stop();
                    var at = new Point(screen.Bounds.Left + screen.Bounds.Width / 2, screen.Bounds.Top + screen.Bounds.Height / 2);
                    menu.Show(at);
                    if (Environment.GetEnvironmentVariable("MESHTALK_QA_TRAY_HOVER") == "1") open.Select();
                    var snap = new System.Windows.Forms.Timer { Interval = 700 };
                    snap.Tick += (___, ____) =>
                    {
                        snap.Stop();
                        var area = Rectangle.Inflate(menu.Bounds, Px(16), Px(16));
                        using (var image = new Bitmap(area.Width, area.Height))
                        {
                            using (var g = Graphics.FromImage(image)) g.CopyFromScreen(area.Location, Point.Empty, area.Size);
                            image.Save(shot, System.Drawing.Imaging.ImageFormat.Png);
                        }
                        menu.Close();
                    };
                    snap.Start();
                };
                timer.Start();
            }
        }
        sealed class TrayRenderer : ToolStripRenderer
        {
            internal static readonly Color Back = Color.FromArgb(27, 30, 39), Hover = Color.FromArgb(255, 255, 255, 255), Line = Color.FromArgb(44, 48, 62),
                Text = Color.FromArgb(232, 234, 242), Icon = Color.FromArgb(165, 170, 189), Danger = Color.FromArgb(236, 139, 139);
            [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
            static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
            // Windows 11 rounds the popup, draws a thin outline in our colour and gives it its
            // shadow; older Windows keeps square corners and ignores this.
            internal static void Frame(IntPtr handle)
            {
                int dark = 1, round = 2 /* DWMWCP_ROUND */, border = Line.R | Line.G << 8 | Line.B << 16;
                DwmSetWindowAttribute(handle, 20, ref dark, sizeof(int));   // DWMWA_USE_IMMERSIVE_DARK_MODE
                DwmSetWindowAttribute(handle, 33, ref round, sizeof(int));  // DWMWA_WINDOW_CORNER_PREFERENCE
                DwmSetWindowAttribute(handle, 34, ref border, sizeof(int)); // DWMWA_BORDER_COLOR
            }
            static System.Drawing.Drawing2D.GraphicsPath Pill(RectangleF box, float radius)
            {
                var path = new System.Drawing.Drawing2D.GraphicsPath();
                float d = radius * 2;
                path.AddArc(box.Left, box.Top, d, d, 180, 90);
                path.AddArc(box.Right - d, box.Top, d, d, 270, 90);
                path.AddArc(box.Right - d, box.Bottom - d, d, d, 0, 90);
                path.AddArc(box.Left, box.Bottom - d, d, d, 90, 90);
                path.CloseFigure();
                return path;
            }
            protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
            {
                using (var brush = new SolidBrush(Back)) e.Graphics.FillRectangle(brush, e.AffectedBounds);
            }
            protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e) { }
            protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
            {
                if (!e.Item.Selected || !e.Item.Enabled) return;
                float scale = e.ToolStrip.DeviceDpi / 96f;
                // Measured from the menu's own edges: Windows makes the rows wider than the visible menu.
                float inset = 6 * scale, x = e.Item.Bounds.X;
                var box = new RectangleF(inset - x, scale, e.ToolStrip.ClientSize.Width - 2 * inset, e.Item.Height - 2 * scale);
                bool danger = e.Item.ForeColor == Danger;
                e.Graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                using (var path = Pill(box, 8 * scale))
                using (var brush = new SolidBrush(danger ? Color.FromArgb(31, Danger) : Color.FromArgb(18, Hover)))
                    e.Graphics.FillPath(brush, path);
            }
            protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
            {
                float scale = e.ToolStrip.DeviceDpi / 96f;
                int y = e.Item.Height / 2, inset = (int)(14 * scale), x = e.Item.Bounds.X;
                using (var pen = new Pen(Line)) e.Graphics.DrawLine(pen, inset - x, y, e.ToolStrip.ClientSize.Width - inset - x, y);
            }
            protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
            {
                // The icon, from the Windows icon font, in the left padding of the row; the label after it.
                bool danger = e.Item.ForeColor == Danger;
                float scale = e.ToolStrip.DeviceDpi / 96f;
                int left = e.Item.Padding.Left;
                var row = new Rectangle(left, 0, Math.Max(0, e.Item.Width - left), e.Item.Height);
                TextRenderer.DrawText(e.Graphics, e.Text, e.TextFont, row, danger ? Danger : Text,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding);
                if (!(e.Item.Tag is string glyph)) return;
                using (var font = new Font(IconFont, 10.5f))
                {
                    var icon = new Rectangle((int)(14 * scale), 0, left - (int)(14 * scale), e.Item.Height);
                    TextRenderer.DrawText(e.Graphics, glyph, font, icon, danger ? Danger : Icon,
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPadding);
                }
            }
            static readonly string IconFont = new System.Drawing.Text.InstalledFontCollection().Families.Any(f => f.Name == "Segoe Fluent Icons") ? "Segoe Fluent Icons" : "Segoe MDL2 Assets";
        }
        async Task Start()
        {
            try
            {
                try { CoreWebView2Environment.GetAvailableBrowserVersionString(); }
                catch (WebView2RuntimeNotFoundException)
                {
#if COMPACT
                    if (MessageBox.Show("Для звонков нужен Microsoft Edge WebView2 Runtime. Открыть страницу Microsoft? После установки запустите Mira ещё раз.", "Mira", MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
                        Process.Start(new ProcessStartInfo("https://developer.microsoft.com/microsoft-edge/webview2/#download") { UseShellExecute = true });
                    mayClose = true;
                    Close();
                    return;
#else
                    if (MessageBox.Show("Для Mira требуется Microsoft Edge WebView2. Скачать и установить среду Microsoft для текущего пользователя?", "Mira", MessageBoxButtons.YesNo, MessageBoxIcon.Information) != DialogResult.Yes) { mayClose = true; Close(); return; }
                    var installer = new ProcessStartInfo(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "MicrosoftEdgeWebview2Setup.exe"), "/silent /install") { UseShellExecute = false, CreateNoWindow = true };
                    using (var process = Process.Start(installer))
                    {
                        await Task.Run(() => process.WaitForExit());
                        if (process.ExitCode != 0) throw new InvalidOperationException("WebView2 Runtime install");
                    }
#endif
                }
                var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(vault.Folder, "WebView"));
                await browser.EnsureCoreWebView2Async(env);
                var core = browser.CoreWebView2;
                core.Settings.AreHostObjectsAllowed = false; core.Settings.AreDefaultContextMenusEnabled = false;
                core.Settings.IsStatusBarEnabled = false; core.Settings.AreDevToolsEnabled = false;
                core.Settings.IsPasswordAutosaveEnabled = false; core.Settings.IsGeneralAutofillEnabled = false;
#if COMPACT
                var assetDirectory = CompactClient.AssetDirectory;
#else
                var assetDirectory = AppDomain.CurrentDomain.BaseDirectory;
#endif
                core.SetVirtualHostNameToFolderMapping("meshtalk.invalid", Path.Combine(assetDirectory, "web"), CoreWebView2HostResourceAccessKind.DenyCors);
                core.NavigationStarting += (_, e) => { if (e.Uri != AppOrigin + "/index.html") e.Cancel = true; };
                core.NewWindowRequested += (_, e) => e.Handled = true;
                // A shared screen opened full screen covers the whole monitor, then the window comes back as it was.
                core.ContainsFullScreenElementChanged += (_, __) => FullScreen(core.ContainsFullScreenElement);
                core.DownloadStarting += (_, e) => e.Cancel = true;
                core.PermissionRequested += (_, e) =>
                {
                    bool local = Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) && uri.GetLeftPart(UriPartial.Authority) == AppOrigin;
                    // Mira is a voice app: its own page gets the microphone without a prompt
                    // (Windows privacy settings still decide); everything else is denied.
                    e.State = local && e.PermissionKind == CoreWebView2PermissionKind.Microphone
                        ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
                };
                // Older versions asked; a «Блокировать» answer was saved in the profile. Undo it.
                try { await core.Profile.SetPermissionStateAsync(CoreWebView2PermissionKind.Microphone, AppOrigin, CoreWebView2PermissionState.Allow); }
                catch (Exception) { }
                core.WebMessageReceived += Message;
                NetworkChange.NetworkAddressChanged += NetworkChanged;
                core.Navigate(AppOrigin + "/index.html");
            }
            catch (Exception e)
            {
                MessageBox.Show("Не удалось запустить Mira. Проверьте установку Microsoft Edge WebView2 Runtime.\n" + e.GetType().Name, "Mira");
                Close();
            }
        }
        void NetworkChanged(object sender, EventArgs e)
        {
            if (!IsHandleCreated || IsDisposed) return;
            try
            {
                BeginInvoke((Action)(() =>
                {
                    if (lan != null) { lan.Dispose(); lan = null; try { StartLan(); } catch { } }
                    ports.Forget();
                    Post(new { kind = "network" });
                }));
            }
            catch (InvalidOperationException) { }
        }
        void Post(object data) { if (!IsDisposed && browser.CoreWebView2 != null) browser.CoreWebView2.PostWebMessageAsJson(json.Serialize(data)); }
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern short GetAsyncKeyState(int key);
        // Automated tests set MESHTALK_QA_BACKGROUND=1: their windows open behind whatever the user
        // is working in and never take the keyboard focus. Ordinary launches are unaffected.
        static readonly bool QaBackground = Environment.GetEnvironmentVariable("MESHTALK_QA_BACKGROUND") == "1";
        protected override bool ShowWithoutActivation { get { return QaBackground; } }
        protected override CreateParams CreateParams
        {
            get
            {
                var parameters = base.CreateParams;
                if (QaBackground) parameters.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
                return parameters;
            }
        }
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int cx, int cy, uint flags);
        new void SendToBack() { SetWindowPos(Handle, new IntPtr(1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010); }
        // The window keeps its Windows frame (shadow, snapping, resize edges) but loses the caption:
        // the web top bar is the title bar and draws its own minimise, maximise and close buttons.
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool IsZoomed(IntPtr window);
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern bool ReleaseCapture();
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        static extern IntPtr SendMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);
        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020); // SWP_FRAMECHANGED
        }
        protected override void WndProc(ref System.Windows.Forms.Message m)
        {
            if (m.Msg == QuitMessage) { Quit(); return; }
            if (m.Msg == 0x0083 && m.WParam != IntPtr.Zero) // WM_NCCALCSIZE
            {
                int left = System.Runtime.InteropServices.Marshal.ReadInt32(m.LParam, 0);
                int top = System.Runtime.InteropServices.Marshal.ReadInt32(m.LParam, 4);
                base.WndProc(ref m);
                // Drop the caption. A maximised window hangs its frame off screen, so keep that much inset.
                int inset = IsZoomed(Handle) ? System.Runtime.InteropServices.Marshal.ReadInt32(m.LParam, 0) - left : 0;
                System.Runtime.InteropServices.Marshal.WriteInt32(m.LParam, 4, top + inset);
                m.Result = IntPtr.Zero;
                return;
            }
            base.WndProc(ref m);
        }
        bool full;
        FormWindowState beforeFull;
        Rectangle boundsBeforeFull;
        void FullScreen(bool on)
        {
            if (on == full) return;
            full = on;
            if (on)
            {
                beforeFull = WindowState;
                boundsBeforeFull = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                FormBorderStyle = FormBorderStyle.None;
                WindowState = FormWindowState.Normal;
                Bounds = Screen.FromControl(this).Bounds;
            }
            else
            {
                FormBorderStyle = FormBorderStyle.Sizable;
                Bounds = boundsBeforeFull;
                WindowState = beforeFull;
            }
        }
        object WindowCommand(string action)
        {
            switch (action)
            {
                case "min": WindowState = FormWindowState.Minimized; break;
                case "max": WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized; break;
                case "close": BeginInvoke((Action)HideToTray); break;
                case "drag":
                    BeginInvoke((Action)(() =>
                    {
                        if ((GetAsyncKeyState(SystemInformation.MouseButtonsSwapped ? 0x02 : 0x01) & 0x8000) == 0) return; // already released
                        ReleaseCapture();
                        SendMessage(Handle, 0x00A1, new IntPtr(2), IntPtr.Zero); // WM_NCLBUTTONDOWN on the caption
                    }));
                    break;
                case "state": break;
                default: throw new ArgumentException();
            }
            return WindowState == FormWindowState.Maximized;
        }
        void PollPtt()
        {
            bool down = (GetAsyncKeyState(pttKey) & 0x8000) != 0;
            if (down == pttDown) return;
            pttDown = down;
            Post(new { kind = "ptt", value = down });
        }
        void WatchPtt(int key)
        {
            if (key != 0 && !PttKeys.Contains(key)) throw new ArgumentException();
            if (key == pttKey) return;
            pttTimer.Stop();
            if (pttDown) { pttDown = false; Post(new { kind = "ptt", value = false }); }
            pttKey = key;
            if (key != 0) pttTimer.Start();
        }
        void StartLan() { if (lan == null) lan = new Discovery(value => Post(new { kind = "lan", value })); }
        async void Message(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            int id = 0;
            try
            {
                if (e.Source != AppOrigin + "/index.html" || e.WebMessageAsJson.Length > 120000) return;
                var m = json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson);
                id = Convert.ToInt32(m["id"]); string op = m["op"] as string;
                m.TryGetValue("value", out var v); object result = null;
                switch (op)
                {
#if COMPACT
                    case "updateCheck": result = await updater.Check(); break;
                    case "updateStart": await updater.Start(); break;
#endif
                    case "updateSupported":
#if COMPACT
                        result = true;
#else
                        result = false;
#endif
                        break;
                    case "window": result = WindowCommand(v as string); break;
                    case "closeReady": closing?.TrySetResult(true); break;
                    case "load": result = vault.Read("preferences.dpapi"); break;
                    case "accountName": result = Environment.UserName; break;
                    case "save": if (!(v is string s) || s.Length > 16000) throw new ArgumentException(); vault.Write("preferences.dpapi", s); break;
                    case "identity": result = vault.Identity(); break;
                    case "roomList":
                        result = Directory.GetFiles(vault.Folder, "room-*.dpapi").Select(Path.GetFileNameWithoutExtension)
                            .Select(name => name.Substring(5)).Where(name => Guid.TryParseExact(name, "D", out _)).ToArray(); break;
                    case "roomLoad": case "roomSave": case "roomForget": case "chatLoad": case "chatSave":
                        // A room and, beside it, the last messages of its chat; forgetting the room drops both.
                        var record = v as Dictionary<string, object>;
                        if (record == null || !Guid.TryParseExact(record["room"] as string, "D", out var roomId)) throw new ArgumentException();
                        bool chat = op.StartsWith("chat");
                        string file = "room-" + roomId.ToString("D") + ".dpapi", chatFile = "chat-" + roomId.ToString("D") + ".dpapi";
                        if (op == "roomLoad" || op == "chatLoad") result = vault.Read(chat ? chatFile : file);
                        else if (op == "roomForget") { File.Delete(Path.Combine(vault.Folder, file)); File.Delete(Path.Combine(vault.Folder, chatFile)); }
                        else if (record["data"] is string data && data.Length <= (chat ? 240000 : 80000)) vault.Write(chat ? chatFile : file, data);
                        else throw new ArgumentException();
                        break;
                    case "pttWatch": WatchPtt(Convert.ToInt32(v)); break;
                    case "lanStart": StartLan(); lanUsers++; break;
                    case "lanStop": if (lanUsers > 0 && --lanUsers == 0) { lan?.Dispose(); lan = null; } break;
                    case "lanSend": if (lan != null) await lan.Send(v as string); break;
                    // The home router opens a port for one call connection, and closes it after.
                    case "portMap":
                        var want = v as Dictionary<string, object>;
                        if (want == null) throw new ArgumentException();
                        result = await ports.Map(want["ip"] as string, Convert.ToInt32(want["port"])); break;
                    case "portUnmap": await ports.Unmap(Convert.ToInt32(v)); break;
                    case "openLink":
                        // Only plain web links from the chat, opened in the default browser.
                        if (!(v is string link) || link.Length > 2048 || !Uri.TryCreate(link, UriKind.Absolute, out var target)
                            || (target.Scheme != Uri.UriSchemeHttp && target.Scheme != Uri.UriSchemeHttps) || target.UserInfo.Length > 0)
                            throw new ArgumentException();
                        Process.Start(new ProcessStartInfo(target.AbsoluteUri) { UseShellExecute = true })?.Dispose(); break;
                    case "copy": if (!(v is string clip) || clip.Length > 8500) throw new ArgumentException(); Clipboard.SetText(clip); break;
                    case "resources":
                        var ids = browser.CoreWebView2.Environment.GetProcessInfos().Select(p => p.ProcessId).ToList();
                        using (var shell = Process.GetCurrentProcess()) ids.Add(shell.Id);
                        result = resources.Sample(ids); break;
                    default: return;
                }
                if (id != 0) Post(new { id, value = result });
#if COMPACT
                if (op == "updateStart") BeginInvoke((Action)Quit);
#endif
            }
            catch (Exception ex)
            {
                if (id != 0) Post(new { id, error = "Операция Windows завершилась ошибкой (" + ex.GetType().Name + ")" });
            }
        }
    }
}
