using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed class Tray : ApplicationContext
{
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 65536, RecursionLimit = 12 };
    private readonly NotifyIcon tray = new NotifyIcon();
    private readonly ContextMenuStrip menu = new ContextMenuStrip();
    private readonly Control dispatch = new Control();
    private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 500 };
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private readonly Dictionary<string, ToolStripMenuItem> actions = new Dictionary<string, ToolStripMenuItem>();
    private readonly ToolStripMenuItem workspace = new ToolStripMenuItem("Workbench");
    private readonly ToolStripMenuItem host = new ToolStripMenuItem();
    private readonly ToolStripMenuItem kernel = new ToolStripMenuItem();
    private readonly ToolStripMenuItem running = new ToolStripMenuItem();
    private readonly ToolStripMenuItem detail = new ToolStripMenuItem();
    private readonly ToolStripMenuItem login = new ToolStripMenuItem("Start IPAB Tray at login");
    private readonly Process bridge;
    private readonly StreamWriter input;
    private long inSeq, outSeq, revision, requestId, pending, ageLimit, pendingLimit, lastTick;
    private string scope, canonicalScope, pendingAction;
    private DesktopSession desktop;
    private bool scopeVerified;
    private bool launched, stopping, confirming;
    private object[] allowed = new object[0];

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try
        {
            if (args.Length != 0 && (args.Length != 2 || args[0] != "--state-dir"))
                throw new InvalidDataException();
            using (var context = new Tray(args)) Application.Run(context);
            return 0;
        }
        catch (IOException)
        {
            return StartupFailure();
        }
        catch (System.ComponentModel.Win32Exception)
        {
            return StartupFailure();
        }
        catch (UnauthorizedAccessException)
        {
            return StartupFailure();
        }
    }

    private static int StartupFailure()
    {
        MessageBox.Show("Could not start the local client. Check the tray installation, Node path and --state-dir.",
            "IPAB Tray", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return 1;
    }

    private Tray(string[] args)
    {
        var root = AppDomain.CurrentDomain.BaseDirectory;
        var node = File.ReadAllText(Path.Combine(root, "node-path.txt"), Utf8).TrimEnd('\r', '\n');
        if (!Regex.IsMatch(node, @"\A[A-Za-z]:\\") || !File.Exists(node))
            throw new InvalidDataException();
        var script = Path.Combine(root, "dist", "bridge.js");
        if (!File.Exists(script)) throw new FileNotFoundException();
        var start = new ProcessStartInfo(node, Quote(script) +
            (args.Length == 0 ? "" : " --state-dir " + Quote(args[1]))) {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = root,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        var environment = new List<string>();
        foreach (DictionaryEntry item in start.EnvironmentVariables)
            environment.Add((string)item.Key);
        foreach (var name in environment)
            if (name.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase))
                start.EnvironmentVariables.Remove(name);

        foreach (var label in new[] { workspace, host, kernel, running, detail })
        {
            label.Enabled = false;
            menu.Items.Add(label);
        }
        menu.Items.Add(new ToolStripSeparator());
        AddAction("openConsole", "Open System Console");
        AddAction("start", "Start Host");
        AddAction("stop", "Stop Host");
        AddAction("restart", "Restart Host");
        menu.Items.Add(new ToolStripSeparator());
        AddAction("state", "Open state directory");
        AddAction("logs", "Open Host logs");
        menu.Items.Add(new ToolStripSeparator());
        login.Enabled = false;
        login.Click += delegate { Login(true); };
        menu.Opening += delegate { Login(false); };
        menu.Items.Add(login);
        menu.Items.Add("Exit IPAB Tray", null, delegate { ExitThread(); });
        tray.ContextMenuStrip = menu;
        Status("Checking", "Unknown", "Unknown", "Waiting for local IPC", SystemIcons.Information);

        var handle = dispatch.Handle;
        bridge = Process.Start(start);
        input = new StreamWriter(bridge.StandardInput.BaseStream, Utf8) { AutoFlush = true, NewLine = "\n" };
        bridge.ErrorDataReceived += delegate { };
        bridge.BeginErrorReadLine();
        var reader = new Thread(ReadBridge) { IsBackground = true };
        reader.Start();
        timer.Tick += delegate { Tick(); };
        timer.Start();
        tray.Visible = true;
    }

    internal static string Quote(string value)
    {
        return "\"" + Regex.Replace(value, "(\\\\*)(\"|$)", delegate(Match match) {
            return new string('\\', match.Groups[1].Length * 2) +
                (match.Groups[2].Value == "\"" ? "\\\"" : "");
        }) + "\"";
    }

    private void ReadBridge()
    {
        try
        {
            using (var stream = new BufferedStream(bridge.StandardOutput.BaseStream))
            {
                var bytes = new byte[65536];
                var length = 0;
                int next;
                while ((next = stream.ReadByte()) != -1)
                {
                    if (next != 10)
                    {
                        if (length == bytes.Length) throw new InvalidDataException();
                        bytes[length++] = (byte)next;
                        continue;
                    }
                    var frame = json.DeserializeObject(Utf8.GetString(bytes, 0, length)) as Dictionary<string, object>;
                    length = 0;
                    if (frame == null) throw new InvalidDataException();
                    dispatch.Invoke(new Action(delegate { Receive(frame); }));
                }
            }
        }
        catch (IOException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        catch (System.Reflection.TargetInvocationException) { }
        finally
        {
            try { dispatch.BeginInvoke(new Action(Disconnected)); }
            catch (InvalidOperationException) { }
        }
    }

    private static object Field(Dictionary<string, object> frame, string key)
    {
        object item;
        return frame.TryGetValue(key, out item) ? item : null;
    }

    private static long Number(Dictionary<string, object> frame, string key)
    {
        var value = Field(frame, key);
        if (value is int) return (int)value;
        return value is long ? (long)value : 0;
    }

    private void Receive(Dictionary<string, object> frame)
    {
        if (stopping) return;
        var sequence = Number(frame, "seq");
        if (Number(frame, "v") != 1 || sequence <= 0) throw new InvalidDataException();
        if (sequence <= inSeq) return;
        inSeq = sequence;
        var kind = Field(frame, "kind") as string;
        if (kind == "snapshot")
        {
            var sample = Number(frame, "sampledAt");
            var receivedAge = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds - sample;
            if (receivedAge < 0 || receivedAge >= 7000) return;
            revision = Number(frame, "revision");
            var label = Field(frame, "scopeLabel") as string;
            var state = Field(frame, "host") as string;
            var l0 = Field(frame, "kernel") as string;
            var count = Field(frame, "running");
            var permitted = Field(frame, "allowed") as object[];
            if (label == null || revision <= 0 || permitted == null ||
                (scope != null && scope != label) ||
                Array.IndexOf(new[] { "online", "checking", "fault", "off", "starting", "recovering", "stopping" }, state) < 0 ||
                (l0 != "healthy" && l0 != "unhealthy" && l0 != "unknown") ||
                (count != null && (!(count is int) || (int)count < 0)))
                throw new InvalidDataException();
            foreach (var action in permitted)
            {
                var name = action as string;
                if (name == null || !actions.ContainsKey(name))
                    throw new InvalidDataException();
            }
            scope = label;
            var directory = Field(frame, "scopeDirectory") as string;
            if (directory != null && (!Path.IsPathRooted(directory) ||
                (canonicalScope != null && canonicalScope != directory)))
                throw new InvalidDataException();
            scopeVerified = directory != null;
            if (scopeVerified && desktop == null)
            {
                canonicalScope = directory;
                try
                {
                    desktop = new DesktopSession(Application.ExecutablePath, directory,
                        Environment.GetFolderPath(Environment.SpecialFolder.Startup));
                }
                catch (UnauthorizedAccessException)
                {
                    Disconnected("Cannot acquire the tray session lock; reopen IPAB Tray");
                    return;
                }
                if (!desktop.Acquired)
                {
                    MessageBox.Show("IPAB Tray is already running for this workbench.", "IPAB Tray",
                        MessageBoxButtons.OK, MessageBoxIcon.Information);
                    ExitThread();
                    return;
                }
            }
            workspace.Text = "Workbench: " + scope.Replace("&", "&&");
            allowed = permitted;
            ageLimit = clock.ElapsedMilliseconds + 7000 - receivedAge;
            Status(state == "off" ? "Not running" : Char.ToUpperInvariant(state[0]) + state.Substring(1),
                l0, count == null ? "Unknown" : count.ToString(),
                pending != 0 ? "Working…" : Hint(Field(frame, "reason") as string), state == "online" ? SystemIcons.Information :
                    state == "fault" ? SystemIcons.Warning : state == "off" ? SystemIcons.Error : SystemIcons.Question);
            login.Enabled = scopeVerified;
        }
        else if (kind == "reply" || kind == "launch")
        {
            if (pending == 0 || Number(frame, "id") != pending || clock.ElapsedMilliseconds >= pendingLimit) return;
            if (kind == "reply")
            {
                var result = Field(frame, "result") as string;
                detail.Text = result == "done" ? (ControlSeconds(pendingAction) != 0 ?
                    "Managed Host action completed" : "Handed off to the default application") :
                    Hint(Field(frame, "code") as string);
                pending = 0;
                EnableActions();
            }
            else if (!launched && ControlSeconds(pendingAction) == 0)
            {
                launched = true;
                var ok = Launch(Field(frame, "target") as string, Field(frame, "value") as string);
                Send(new { kind = "ack", id = pending, launched = ok });
            }
        }
        else throw new InvalidDataException();
    }

    private static string Hint(string code)
    {
        switch (code)
        {
            case null: return "";
            case "MANAGED_UNAVAILABLE": return "Check Host registration with ipab host service-status";
            case "MANAGED_CONFLICT": return "Managed Host changed; review its status and retry";
            case "MANAGED_FAILED":
            case "START_UNCONFIRMED":
            case "STOP_UNCONFIRMED": return "Managed action not confirmed; check ipab host service-status";
            case "CONSOLE_NOT_INSTALLED": return "Install a compatible System Console in this workbench";
            case "TRUST_DENIED": return "Check System Console trust for this workbench";
            case "NO_WEB_URL": return "No browser entry; check the Console version and session";
            case "LOGS_UNAVAILABLE": return "No accessible Host logs; use System Console or CLI";
            case "DISPATCH_FAILED": return "Check the system default browser or file manager";
            case "STATE_UNAVAILABLE": return "State directory unavailable; check the path and permissions";
            case "scope-mismatch": return "Workbench identity changed; reopen IPAB Tray";
            case "TIMEOUT":
            case "ACTION_TIMEOUT": return "Action timed out; try again after checking Host status";
            default: return "Not ready; check ipab host status --json";
        }
    }

    private bool Launch(string target, string value)
    {
        if (value == null) return false;
        try
        {
            if (pendingAction == "openConsole")
            {
                var match = Regex.Match(value, @"\Ahttp://127\.0\.0\.1:([1-9][0-9]{0,4})/a/(?!\.{1,2}#)(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2})+#v1\.[A-Za-z0-9_-]{43}\z");
                if (target != "browser" || !match.Success || int.Parse(match.Groups[1].Value) > 65535) return false;
            }
            else
            {
                var expected = pendingAction == "logs" ? Path.Combine(canonicalScope, "logs") : canonicalScope;
                if (target != "directory" || !Directory.Exists(value) ||
                    (File.GetAttributes(value) & FileAttributes.ReparsePoint) != 0 ||
                    !String.Equals(Path.GetFullPath(value).TrimEnd('\\'), Path.GetFullPath(expected).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
                    return false;
            }
            using (Process.Start(new ProcessStartInfo(value) { UseShellExecute = true, ErrorDialog = false })) { }
            return true;
        }
        catch (System.ComponentModel.Win32Exception) { return false; }
        catch (ArgumentException) { return false; }
        catch (InvalidOperationException) { return false; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private void AddAction(string name, string text)
    {
        actions.Add(name, new ToolStripMenuItem(text, null, delegate {
            if (confirming || pending != 0 || clock.ElapsedMilliseconds >= ageLimit || Array.IndexOf(allowed, name) < 0) return;
            var observedRevision = revision;
            var confirmed = name == "stop" || name == "restart";
            if (confirmed)
            {
                confirming = true;
                DialogResult choice;
                try
                {
                    choice = MessageBox.Show(text + "?\n\nWorkbench: " + canonicalScope +
                        "\n\nThis interrupts sessions and running services.", "IPAB Tray",
                        MessageBoxButtons.OKCancel, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
                }
                finally { confirming = false; }
                if (choice != DialogResult.OK || stopping) return;
                if (observedRevision != revision || clock.ElapsedMilliseconds >= ageLimit || Array.IndexOf(allowed, name) < 0)
                {
                    detail.Text = Hint("MANAGED_CONFLICT");
                    return;
                }
            }
            pendingAction = name;
            pending = ++requestId;
            var seconds = ControlSeconds(name);
            pendingLimit = clock.ElapsedMilliseconds + (seconds != 0 ? 1000 * seconds :
                name == "openConsole" ? 10000 : 5000);
            launched = false;
            detail.Text = "Working…";
            EnableActions();
            Send(new { kind = "request", id = pending, revision = observedRevision, action = name, confirmed });
        }));
        menu.Items.Add(actions[name]);
    }

    private static int ControlSeconds(string name)
    {
        return name == "restart" ? 90 : name == "start" ? 60 : name == "stop" ? 30 : 0;
    }

    private void EnableActions()
    {
        foreach (var item in actions)
            item.Value.Enabled = pending == 0 && Array.IndexOf(allowed, item.Key) >= 0;
    }

    private void Login(bool toggle)
    {
        login.Text = "Start IPAB Tray at login";
        login.Enabled = scopeVerified && desktop != null && clock.ElapsedMilliseconds < ageLimit;
        if (!login.Enabled)
        {
            login.Checked = false;
            return;
        }
        try
        {
            login.Checked = toggle ? desktop.Toggle() : desktop.Enabled();
        }
        catch (IOException) { LoginUnavailable(); }
        catch (UnauthorizedAccessException) { LoginUnavailable(); }
        catch (System.Runtime.InteropServices.COMException) { LoginUnavailable(); }
    }

    private void LoginUnavailable()
    {
        login.Text = "Start IPAB Tray at login (check Startup folder)";
        login.Checked = false;
        login.Enabled = false;
    }

    private void Send(object message)
    {
        var frame = json.Deserialize<Dictionary<string, object>>(json.Serialize(message));
        frame["v"] = 1;
        frame["seq"] = ++outSeq;
        try { input.WriteLine(json.Serialize(frame)); }
        catch (IOException) { Disconnected(); }
    }

    private void Status(string state, string l0, string count, string message, Icon icon)
    {
        host.Text = "Host: " + state;
        kernel.Text = "Kernel: " + l0;
        running.Text = "Running services: " + count;
        detail.Text = message;
        tray.Text = "IPAB Host: " + state;
        tray.Icon = icon;
        EnableActions();
    }

    private void Tick()
    {
        var now = clock.ElapsedMilliseconds;
        if (lastTick != 0 && now - lastTick > 2000)
        {
            allowed = new object[0];
            ageLimit = 0;
            Status("Checking", "Unknown", "Unknown", "Refreshing local IPC", SystemIcons.Question);
            Login(false);
            Send(new { kind = "refresh" });
        }
        lastTick = now;
        if (ageLimit != 0 && now >= ageLimit)
        {
            ageLimit = 0;
            allowed = new object[0];
            Status("Fault", "Unknown", "Unknown", "Local status expired", SystemIcons.Warning);
            Login(false);
        }
        if (pending != 0 && now >= pendingLimit)
        {
            pending = 0;
            detail.Text = Hint("ACTION_TIMEOUT");
            EnableActions();
        }
    }

    private void Disconnected()
    {
        Disconnected("Local client disconnected; reopen IPAB Tray");
    }

    private void Disconnected(string message)
    {
        if (stopping) return;
        allowed = new object[0];
        pending = ageLimit = 0;
        timer.Stop();
        Status("Fault", "Unknown", "Unknown", message, SystemIcons.Warning);
        Login(false);
        try { input.Dispose(); }
        catch (IOException) { }
    }

    protected override void ExitThreadCore()
    {
        stopping = true;
        timer.Dispose();
        if (desktop != null) desktop.Dispose();
        tray.Visible = false;
        tray.Dispose();
        menu.Dispose();
        try { input.Dispose(); }
        catch (IOException) { }
        bridge.Dispose();
        dispatch.Dispose();
        base.ExitThreadCore();
    }
}
