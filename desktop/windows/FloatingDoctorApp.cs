using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace AgentCtxDoctor
{
    internal static class Win32
    {
        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);

        public const uint SWP_NOMOVE = 0x0002;
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;

        public const int SW_HIDE = 0;
        public const int SW_SHOWNORMAL = 1;
        public const int SW_RESTORE = 9;
        public const uint WM_CLOSE = 0x0010;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool DestroyIcon(IntPtr handle);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }
    }

    internal sealed class FloatingTrayContext : ApplicationContext
    {
        // Explicit Unicode escapes keep Chinese labels intact regardless of build host codepage
        private const string APP_TITLE_ZH = "AI\u5065\u5eb7\u5c0f\u533b\u751f";
        private const string MENU_SHOW_HIDE = "\u663e\u793a / \u9690\u85cf\u60ac\u6d6e\u7a97";
        private const string MENU_TOPMOST = "\u59cb\u7ec8\u6700\u524d\u7aef\u7f6e\u9876 (Always on Top)";
        private const string MENU_REOPEN = "\u91cd\u65b0\u5524\u51fa\u60ac\u6d6e\u9762\u677f";
        private const string MENU_QUIT = "\u9000\u51fa AI\u5065\u5eb7\u5c0f\u533b\u751f";
        private const string STATUS_GOOD = "\u5065\u5eb7";
        private const string STATUS_ALERT = "\u5f85\u5904\u7406";

        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _pinMenuItem;
        private readonly System.Windows.Forms.Timer _pollTimer;

        private Process _nodeProcess;
        private Process _browserProcess;
        private IntPtr _hudHwnd = IntPtr.Zero;
        private IntPtr _currentIconHandle = IntPtr.Zero;

        private string _serverUrl;
        private bool _isPinned = true;
        private bool _isHidden = false;
        private int _targetLogicalW = 396;
        private int _targetLogicalH = 316;
        private int _appliedLogicalW = 0;
        private int _appliedLogicalH = 0;
        private bool _appliedPinned = false;
        private int _lastScore = -1;
        private int _lastUrgent = -1;
        private bool _launchedHud = false;

        public FloatingTrayContext()
        {
            var menu = new ContextMenuStrip();
            var showItem = new ToolStripMenuItem(MENU_SHOW_HIDE);
            showItem.Click += (s, e) => ToggleHudVisibility();

            _pinMenuItem = new ToolStripMenuItem(MENU_TOPMOST) { Checked = true };
            _pinMenuItem.Click += (s, e) => SetPinned(!_isPinned);

            var reopenItem = new ToolStripMenuItem(MENU_REOPEN);
            reopenItem.Click += (s, e) => EnsureHudWindowOpen(forceReopen: true);

            var quitItem = new ToolStripMenuItem(MENU_QUIT);
            quitItem.Click += (s, e) => CleanExit();

            menu.Items.Add(showItem);
            menu.Items.Add(_pinMenuItem);
            menu.Items.Add(reopenItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(quitItem);

            _trayIcon = new NotifyIcon
            {
                Icon = BuildDynamicIcon(false),
                Text = APP_TITLE_ZH + " (v0.5.1)",
                ContextMenuStrip = menu,
                Visible = true
            };
            _trayIcon.MouseClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left)
                {
                    ToggleHudVisibility();
                }
            };

            if (!StartNodeBackend())
            {
                CleanExit();
                return;
            }

            _pollTimer = new System.Windows.Forms.Timer { Interval = 320 };
            _pollTimer.Tick += OnPollTick;
            _pollTimer.Start();
        }

        public static Icon CreateMedicalIconStatic(bool urgent, out IntPtr rawHandle)
        {
            using (var bmp = new Bitmap(32, 32))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                Color ringColor = urgent ? Color.FromArgb(244, 63, 94) : Color.FromArgb(16, 185, 129);
                Color borderColor = Color.FromArgb(56, 189, 248);

                using (var bgBrush = new SolidBrush(Color.FromArgb(14, 20, 36)))
                using (var borderPen = new Pen(borderColor, 1.8f))
                using (var ringPen = new Pen(ringColor, 3.0f))
                using (var crossBrush = new SolidBrush(Color.FromArgb(241, 245, 249)))
                {
                    g.FillEllipse(bgBrush, 1, 1, 29, 29);
                    g.DrawEllipse(borderPen, 1, 1, 29, 29);
                    g.DrawArc(ringPen, 5, 5, 21, 21, -60, 295);
                    g.FillRectangle(crossBrush, 14, 10, 4, 12);
                    g.FillRectangle(crossBrush, 10, 14, 12, 4);
                }

                rawHandle = bmp.GetHicon();
                return (Icon)Icon.FromHandle(rawHandle).Clone();
            }
        }

        private Icon BuildDynamicIcon(bool urgent)
        {
            IntPtr nextHandle;
            Icon cloned = CreateMedicalIconStatic(urgent, out nextHandle);
            if (_currentIconHandle != IntPtr.Zero)
            {
                Win32.DestroyIcon(_currentIconHandle);
            }
            _currentIconHandle = nextHandle;
            return cloned;
        }

        public static string FindNodeBinary()
        {
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string nvmLink = Environment.GetEnvironmentVariable("NVM_SYMLINK") ?? "";

            string[] candidates = new string[]
            {
                Path.Combine(pf, "nodejs", "node.exe"),
                Path.Combine(pf86, "nodejs", "node.exe"),
                string.IsNullOrEmpty(nvmLink) ? "" : Path.Combine(nvmLink, "node.exe"),
                Path.Combine(localApp, "Programs", "nodejs", "node.exe"),
                Path.Combine(localApp, "Volta", "bin", "node.exe")
            };

            foreach (string c in candidates)
            {
                if (!string.IsNullOrEmpty(c) && File.Exists(c)) return c;
            }

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(';'))
            {
                string trimmed = dir.Trim();
                if (string.IsNullOrEmpty(trimmed)) continue;
                try
                {
                    string p = Path.Combine(trimmed, "node.exe");
                    if (File.Exists(p)) return p;
                }
                catch { }
            }
            return null;
        }

        public static string FindChromiumBinary()
        {
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

            string[] candidates = new string[]
            {
                Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(localApp, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(pf86, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(localApp, "Google", "Chrome", "Application", "chrome.exe")
            };

            foreach (string c in candidates)
            {
                if (!string.IsNullOrEmpty(c) && File.Exists(c)) return c;
            }
            return null;
        }

        private bool StartNodeBackend()
        {
            string nodeExe = FindNodeBinary();
            if (string.IsNullOrEmpty(nodeExe))
            {
                MessageBox.Show(
                    "Node.js (>= 18) was not found on this Windows PC.\n\u672a\u68c0\u6d4b\u5230 Node.js (>= 18) \u8fd0\u884c\u73af\u5883\uff0c\u8bf7\u5148\u4ece https://nodejs.org \u5b89\u88c5 Node.js LTS \u540e\u518d\u53cc\u51fb\u542f\u52a8\u3002",
                    APP_TITLE_ZH,
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning
                );
                return false;
            }

            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            string bundledCli = Path.Combine(exeDir, "app", "bin", "cli.js");
            string adjacentCli = Path.Combine(exeDir, "agent-ctx-doctor", "bin", "cli.js");
            string repoCli = Path.GetFullPath(Path.Combine(exeDir, "..", "..", "bin", "cli.js"));

            string cliPath = File.Exists(bundledCli) ? bundledCli : (File.Exists(adjacentCli) ? adjacentCli : repoCli);
            if (!File.Exists(cliPath))
            {
                MessageBox.Show("Cannot locate bundled cli.js at:\n" + bundledCli, APP_TITLE_ZH, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }

            string defaultWorkspace = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string desktopDir = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            if (!string.IsNullOrEmpty(desktopDir) && Directory.Exists(desktopDir))
            {
                defaultWorkspace = desktopDir;
            }

            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = string.Format("\"{0}\" ui --port 0 --no-open -d \"{1}\"", cliPath, defaultWorkspace),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8
            };
            psi.EnvironmentVariables["NO_COLOR"] = "1";

            try
            {
                _nodeProcess = new Process { StartInfo = psi, EnableRaisingEvents = true };
                _nodeProcess.OutputDataReceived += OnNodeOutput;
                _nodeProcess.ErrorDataReceived += OnNodeOutput;
                _nodeProcess.Start();
                _nodeProcess.BeginOutputReadLine();
                _nodeProcess.BeginErrorReadLine();
                return true;
            }
            catch (Exception ex)
            {
                MessageBox.Show("Failed to start local engine: " + ex.Message, APP_TITLE_ZH, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }
        }

        private void OnNodeOutput(object sender, DataReceivedEventArgs e)
        {
            if (string.IsNullOrEmpty(e.Data) || _serverUrl != null) return;
            var m = Regex.Match(e.Data, @"http://127\.0\.0\.1:\d+");
            if (m.Success)
            {
                _serverUrl = m.Value;
            }
        }

        private void EnsureHudWindowOpen(bool forceReopen)
        {
            if (string.IsNullOrEmpty(_serverUrl)) return;
            if (!forceReopen && _hudHwnd != IntPtr.Zero && Win32.IsWindow(_hudHwnd))
            {
                _isHidden = false;
                Win32.ShowWindow(_hudHwnd, Win32.SW_RESTORE);
                Win32.SetForegroundWindow(_hudHwnd);
                return;
            }

            string url = _serverUrl + "/?native=1&win=1";
            string browserExe = FindChromiumBinary();
            Rectangle workArea = Screen.PrimaryScreen.WorkingArea;
            int outerW = _targetLogicalW + 16;
            int outerH = _targetLogicalH + 46;
            int posX = Math.Max(16, workArea.Right - outerW - 18);
            int posY = Math.Max(16, workArea.Top + 18);

            if (!string.IsNullOrEmpty(browserExe))
            {
                string profileDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "agent-ctx-doctor",
                    "win-hud-profile"
                );
                Directory.CreateDirectory(profileDir);

                var bPsi = new ProcessStartInfo
                {
                    FileName = browserExe,
                    Arguments = string.Format(
                        "--app=\"{0}\" --user-data-dir=\"{1}\" --no-first-run --no-default-browser-check --disable-extensions --window-size={2},{3} --window-position={4},{5}",
                        url, profileDir, outerW, outerH, posX, posY
                    ),
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                try
                {
                    _browserProcess = Process.Start(bPsi);
                    _launchedHud = true;
                    _appliedLogicalW = 0;
                }
                catch { }
            }
            else
            {
                try
                {
                    Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                    _launchedHud = true;
                }
                catch { }
            }
        }

        private IntPtr LocateHudHwnd()
        {
            if (_hudHwnd != IntPtr.Zero && Win32.IsWindow(_hudHwnd))
            {
                return _hudHwnd;
            }
            IntPtr found = IntPtr.Zero;
            Win32.EnumWindows((hWnd, lParam) =>
            {
                if (!Win32.IsWindowVisible(hWnd)) return true;
                var sb = new StringBuilder(256);
                if (Win32.GetWindowText(hWnd, sb, sb.Capacity) > 0)
                {
                    string title = sb.ToString();
                    if (title.IndexOf("agent-ctx-doctor", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        found = hWnd;
                        return false;
                    }
                }
                return true;
            }, IntPtr.Zero);

            if (found != IntPtr.Zero)
            {
                _hudHwnd = found;
            }
            return _hudHwnd;
        }

        private void ApplyWindowGeometryAndPin(bool forcePosition)
        {
            IntPtr hwnd = LocateHudHwnd();
            if (hwnd == IntPtr.Zero || _isHidden) return;

            bool sizeChanged = (_appliedLogicalW != _targetLogicalW) || (_appliedLogicalH != _targetLogicalH);
            bool pinChanged = (_appliedPinned != _isPinned);
            if (!forcePosition && !sizeChanged && !pinChanged) return;

            int outerW = _targetLogicalW + 16;
            int outerH = _targetLogicalH + 46;
            IntPtr zOrder = _isPinned ? Win32.HWND_TOPMOST : Win32.HWND_NOTOPMOST;

            Win32.RECT curRect;
            Rectangle workArea = Screen.PrimaryScreen.WorkingArea;
            int nextX = Math.Max(16, workArea.Right - outerW - 18);
            int nextY = Math.Max(16, workArea.Top + 18);

            if (Win32.GetWindowRect(hwnd, out curRect) && _appliedLogicalW > 0)
            {
                // Keep top-right corner anchored when expanding/collapsing drawer
                int rightEdge = curRect.Right;
                nextX = Math.Max(12, Math.Min(workArea.Right - outerW, rightEdge - outerW));
                nextY = Math.Max(12, Math.Min(workArea.Bottom - 80, curRect.Top));
            }

            uint flags = Win32.SWP_NOACTIVATE | (sizeChanged ? 0u : (Win32.SWP_NOMOVE | Win32.SWP_NOSIZE));
            Win32.SetWindowPos(hwnd, zOrder, nextX, nextY, outerW, outerH, flags);

            _appliedLogicalW = _targetLogicalW;
            _appliedLogicalH = _targetLogicalH;
            _appliedPinned = _isPinned;
        }

        private void SetPinned(bool pinned)
        {
            _isPinned = pinned;
            _pinMenuItem.Checked = pinned;
            ApplyWindowGeometryAndPin(forcePosition: true);
        }

        private void ToggleHudVisibility()
        {
            IntPtr hwnd = LocateHudHwnd();
            if (hwnd == IntPtr.Zero)
            {
                EnsureHudWindowOpen(forceReopen: true);
                return;
            }

            if (!_isHidden && Win32.IsWindowVisible(hwnd))
            {
                _isHidden = true;
                Win32.ShowWindow(hwnd, Win32.SW_HIDE);
            }
            else
            {
                _isHidden = false;
                Win32.ShowWindow(hwnd, Win32.SW_RESTORE);
                Win32.SetForegroundWindow(hwnd);
                ApplyWindowGeometryAndPin(forcePosition: true);
            }
        }

        private void OnPollTick(object sender, EventArgs e)
        {
            if (string.IsNullOrEmpty(_serverUrl)) return;
            if (!_launchedHud)
            {
                EnsureHudWindowOpen(forceReopen: false);
                return;
            }

            // Poll local loopback bridge state (<0.5ms on 127.0.0.1)
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(_serverUrl + "/api/native-bridge");
                req.Timeout = 220;
                req.ReadWriteTimeout = 220;
                req.Proxy = null;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string json = sr.ReadToEnd();
                    var mPin = Regex.Match(json, "\"pinned\"\\s*:\\s*(true|false)");
                    var mW = Regex.Match(json, "\"width\"\\s*:\\s*(\\d+)");
                    var mH = Regex.Match(json, "\"height\"\\s*:\\s*(\\d+)");
                    var mScore = Regex.Match(json, "\"score\"\\s*:\\s*(\\d+)");
                    var mUrgent = Regex.Match(json, "\"urgentCount\"\\s*:\\s*(\\d+)");

                    if (mPin.Success)
                    {
                        bool webPinned = mPin.Groups[1].Value == "true";
                        if (webPinned != _isPinned)
                        {
                            _isPinned = webPinned;
                            _pinMenuItem.Checked = webPinned;
                        }
                    }
                    if (mW.Success && mH.Success)
                    {
                        int w = int.Parse(mW.Groups[1].Value);
                        int h = int.Parse(mH.Groups[1].Value);
                        if (w >= 320 && w <= 1200 && h >= 240 && h <= 1000)
                        {
                            _targetLogicalW = w;
                            _targetLogicalH = h;
                        }
                    }
                    if (mScore.Success && mUrgent.Success)
                    {
                        int score = int.Parse(mScore.Groups[1].Value);
                        int urgent = int.Parse(mUrgent.Groups[1].Value);
                        if (score != _lastScore || urgent != _lastUrgent)
                        {
                            bool wasUrgent = _lastUrgent > 0;
                            bool nowUrgent = urgent > 0;
                            if (_lastScore == -1 || wasUrgent != nowUrgent)
                            {
                                _trayIcon.Icon = BuildDynamicIcon(nowUrgent);
                            }
                            string stateWord = nowUrgent ? (urgent + " " + STATUS_ALERT) : STATUS_GOOD;
                            string tip = string.Format("{0} — {1}/100 ({2})", APP_TITLE_ZH, score, stateWord);
                            _trayIcon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
                            _lastScore = score;
                            _lastUrgent = urgent;
                        }
                    }
                }
            }
            catch { }

            ApplyWindowGeometryAndPin(forcePosition: false);
        }

        private void CleanExit()
        {
            try
            {
                if (_pollTimer != null) _pollTimer.Stop();
            }
            catch { }

            try
            {
                if (_hudHwnd != IntPtr.Zero && Win32.IsWindow(_hudHwnd))
                {
                    Win32.SendMessage(_hudHwnd, Win32.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                }
            }
            catch { }

            try
            {
                if (_browserProcess != null && !_browserProcess.HasExited)
                {
                    _browserProcess.Kill();
                }
            }
            catch { }

            try
            {
                if (_nodeProcess != null && !_nodeProcess.HasExited)
                {
                    _nodeProcess.Kill();
                }
            }
            catch { }

            try
            {
                if (_trayIcon != null)
                {
                    _trayIcon.Visible = false;
                    _trayIcon.Dispose();
                }
                if (_currentIconHandle != IntPtr.Zero)
                {
                    Win32.DestroyIcon(_currentIconHandle);
                    _currentIconHandle = IntPtr.Zero;
                }
            }
            catch { }

            Application.Exit();
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            try { Win32.SetProcessDPIAware(); } catch { }

            if (args != null && args.Length > 0 && args[0] == "--smoke-test")
            {
                IntPtr h;
                using (Icon ic = FloatingTrayContext.CreateMedicalIconStatic(false, out h))
                {
                    if (ic == null || ic.Width <= 0) return 2;
                }
                if (h != IntPtr.Zero) Win32.DestroyIcon(h);
                Console.WriteLine("SMOKE_TEST_OK node=" + (FloatingTrayContext.FindNodeBinary() ?? "none") +
                                  " browser=" + (FloatingTrayContext.FindChromiumBinary() ?? "none"));
                return 0;
            }

            bool createdNew;
            using (new Mutex(true, "Local\\AgentCtxDoctorFloatingHudWin", out createdNew))
            {
                if (!createdNew)
                {
                    return 0;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new FloatingTrayContext());
                return 0;
            }
        }
    }
}
