using System;
using System.Collections.Concurrent;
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
    private readonly ToolStripMenuItem actionDetail = new ToolStripMenuItem { Available = false };
    private readonly ToolStripMenuItem login = new ToolStripMenuItem("Start IPAB Tray at login");
    private readonly Process bridge;
    private readonly TextWriter input;
    private readonly BlockingCollection<string> outbound;
    private Thread writerThread;
    private long inSeq, outSeq, revision, requestId, pending, ageLimit, pendingLimit, lastTick, sampleFloor;
    private string scope, canonicalScope, diagnosticDirectory, pendingAction, pendingDiagnosticDirectory;
    private DesktopSession desktop;
    private bool scopeVerified;
    private bool launched, stopping, confirming, disconnected;
    private object[] allowed = new object[0];

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try
        {
            if (args.Length != 0 && (args.Length != 2 || args[0] != "--state-dir"))
                throw new InvalidDataException("Use IPAB Tray with no arguments, or with --state-dir and an absolute workbench path.");
            var start = new RuntimePreflight().Bridge(AppDomain.CurrentDomain.BaseDirectory, args);
            using (var context = new Tray(start)) Application.Run(context);
            return 0;
        }
        catch (IOException error)
        {
            return StartupFailure(error.Message);
        }
        catch (InvalidDataException error)
        {
            return StartupFailure(error.Message);
        }
        catch (System.ComponentModel.Win32Exception error)
        {
            return StartupFailure(error.Message);
        }
        catch (UnauthorizedAccessException error)
        {
            return StartupFailure(error.Message);
        }
    }

    private static int StartupFailure(string reason)
    {
        MessageBox.Show("Could not start the local client.\n\n" + reason,
            "IPAB Tray", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return 1;
    }

    internal Tray(TextWriter writer, bool background = false) : this()
    {
        input = writer;
        if (background)
        {
            outbound = new BlockingCollection<string>(2);
            StartWriter();
            StartTimer();
        }
    }

    private Tray()
    {
        foreach (var label in new[] { workspace, host, kernel, running, detail, actionDetail })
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
        AddAction("diagnostics", "Open Tray diagnostics");
        menu.Items.Add(new ToolStripSeparator());
        login.Enabled = false;
        login.Click += delegate { Login(true); };
        menu.Opening += delegate { Login(false); };
        menu.Items.Add(login);
        menu.Items.Add("Exit IPAB Tray", null, delegate { ExitThread(); });
        tray.ContextMenuStrip = menu;
        Status("Checking", "Unknown", "Unknown", "Waiting for local IPC", SystemIcons.Information);
    }

    private Tray(ProcessStartInfo start) : this()
    {
        bridge = Process.Start(start);
        input = new StreamWriter(bridge.StandardInput.BaseStream, Utf8) { NewLine = "\n" };
        var output = bridge.StandardOutput.BaseStream;
        outbound = new BlockingCollection<string>(2);
        bridge.ErrorDataReceived += delegate { };
        bridge.BeginErrorReadLine();
        StartWriter();
        new Thread(delegate() { ReadBridge(output); }) { IsBackground = true }.Start();
        StartTimer();
        tray.Visible = true;
    }

    private void StartWriter()
    {
        var handle = dispatch.Handle;
        writerThread = new Thread(WriteBridge) { IsBackground = true };
        writerThread.Start();
    }

    internal bool WaitForBridgeWriter(int milliseconds) { return writerThread.Join(milliseconds); }

    private void StartTimer()
    {
        ageLimit = clock.ElapsedMilliseconds + 7000;
        timer.Tick += delegate { Tick(); };
        timer.Start();
    }

    internal static string Quote(string value)
    {
        return "\"" + Regex.Replace(value, "(\\\\*)(\"|$)", delegate(Match match) {
            return new string('\\', match.Groups[1].Length * 2) +
                (match.Groups[2].Value == "\"" ? "\\\"" : "");
        }) + "\"";
    }

    private void ReadBridge(Stream output)
    {
        var decoder = new JavaScriptSerializer { MaxJsonLength = 65536, RecursionLimit = 12 };
        try
        {
            using (var stream = new BufferedStream(output))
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
                    var frame = decoder.DeserializeObject(Utf8.GetString(bytes, 0, length)) as Dictionary<string, object>;
                    length = 0;
                    if (frame == null) throw new InvalidDataException();
                    dispatch.Invoke(new Action(delegate { Receive(frame); }));
                }
            }
        }
        catch (IOException) { }
        catch (InvalidDataException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        catch (System.Reflection.TargetInvocationException) { }
        finally
        {
            PostDisconnect();
        }
    }

    private void WriteBridge()
    {
        try
        {
            foreach (var line in outbound.GetConsumingEnumerable())
            {
                if (outbound.IsAddingCompleted) break;
                input.WriteLine(line);
                input.Flush();
            }
        }
        catch (IOException) { PostDisconnect(); }
        catch (ObjectDisposedException) { PostDisconnect(); }
        finally
        {
            try { input.Dispose(); }
            catch (IOException) { PostDisconnect(); }
            catch (ObjectDisposedException) { PostDisconnect(); }
        }
    }

    private void PostDisconnect()
    {
        try { dispatch.BeginInvoke(new Action(Disconnected)); }
        catch (InvalidOperationException) { }
    }

    private static long WallMilliseconds()
    {
        return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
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

    internal void Receive(Dictionary<string, object> frame)
    {
        if (stopping || disconnected) return;
        var sequence = Number(frame, "seq");
        if (Number(frame, "v") != 1 || sequence <= 0) throw new InvalidDataException();
        if (sequence <= inSeq) return;
        inSeq = sequence;
        var kind = Field(frame, "kind") as string;
        if (kind == "snapshot")
        {
            var sample = Number(frame, "sampledAt");
            var now = WallMilliseconds();
            if (sampleFloor > now) sampleFloor = 0;
            var receivedAge = now - sample;
            if (sample < sampleFloor || receivedAge < 0 || receivedAge >= 7000) return;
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
            sampleFloor = sample;
            var directory = Field(frame, "scopeDirectory") as string;
            if (directory != null && (!Path.IsPathRooted(directory) ||
                (canonicalScope != null && canonicalScope != directory)))
                throw new InvalidDataException();
            var diagnosticField = Field(frame, "diagnosticDirectory");
            var diagnostic = diagnosticField as string;
            if ((diagnosticField != null && (!RuntimePreflight.IsAbsolutePath(diagnostic) ||
                    diagnostic == Path.GetPathRoot(diagnostic))) ||
                (diagnostic == null && Array.IndexOf(permitted, "diagnostics") >= 0) ||
                (diagnostic != null && directory != null &&
                    (String.Equals(diagnostic.TrimEnd('\\'), directory.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) ||
                     String.Equals(diagnostic.TrimEnd('\\'), Path.Combine(directory, "logs"), StringComparison.OrdinalIgnoreCase))))
                throw new InvalidDataException();
            diagnosticDirectory = diagnostic;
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
                Hint(Field(frame, "reason") as string), state == "online" ? SystemIcons.Information :
                    state == "fault" ? SystemIcons.Warning : state == "off" ? SystemIcons.Error : SystemIcons.Question);
            login.Enabled = scopeVerified;
        }
        else if (kind == "reply" || kind == "launch")
        {
            if (pending == 0 || Number(frame, "id") != pending || clock.ElapsedMilliseconds >= pendingLimit) return;
            if (kind == "reply")
            {
                var result = Field(frame, "result") as string;
                ActionStatus(result == "done" ? (ControlSeconds(pendingAction) != 0 ?
                    "Managed Host action completed" : "Handed off to the default application") :
                    Hint(Field(frame, "code") as string));
                pending = 0;
                EnableActions();
            }
            else if (!launched && ControlSeconds(pendingAction) == 0)
            {
                launched = true;
                var ok = clock.ElapsedMilliseconds < ageLimit && Array.IndexOf(allowed, pendingAction) >= 0 &&
                    Launch(Field(frame, "target") as string, Field(frame, "value") as string);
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
            case "managed-ipc-conflict": return "Managed Host and local IPC disagree; check ipab host service-status";
            case "MANAGED_CONFLICT": return "Managed Host changed; review its status and retry";
            case "MANAGED_FAILED":
            case "START_UNCONFIRMED":
            case "STOP_UNCONFIRMED": return "Managed action not confirmed; check ipab host service-status";
            case "CONSOLE_NOT_INSTALLED": return "Install a compatible System Console in this workbench";
            case "TRUST_DENIED": return "Check System Console trust for this workbench";
            case "NO_WEB_URL": return "No browser entry; check the Console version and session";
            case "LOGS_UNAVAILABLE": return "No accessible Host logs; use System Console or CLI";
            case "DISPATCH_FAILED": return "Check the system default browser or file manager";
            case "DIAGNOSTICS_UNAVAILABLE": return "Tray diagnostics unavailable; check the path and permissions";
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
            else if (pendingAction == "diagnostics")
            {
                if (target != "directory" || diagnosticDirectory != pendingDiagnosticDirectory ||
                    !MatchesDiagnosticDirectory(pendingDiagnosticDirectory, value)) return false;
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

    internal static bool MatchesDiagnosticDirectory(string expected, string value)
    {
        if (expected == null || !String.Equals(expected, value, StringComparison.Ordinal) ||
            !RuntimePreflight.IsAbsolutePath(value)) return false;
        try
        {
            for (var current = value; current != null; current = Path.GetDirectoryName(current))
                if ((File.GetAttributes(current) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                    return false;
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    internal string ActionResultText { get { return actionDetail.Text; } }
    internal string StatusDetailText { get { return detail.Text; } }
    internal ContextMenuStrip Menu { get { return menu; } }

    private void ActionStatus(string message)
    {
        actionDetail.Text = "Action: " + message.Replace("&", "&&");
        actionDetail.Available = true;
    }

    private void AddAction(string name, string text)
    {
        actions.Add(name, new ToolStripMenuItem(text, null, delegate { InvokeAction(name); }));
        menu.Items.Add(actions[name]);
    }

    internal void InvokeAction(string name)
    {
        if (confirming || pending != 0 || clock.ElapsedMilliseconds >= ageLimit || Array.IndexOf(allowed, name) < 0) return;
        var observedRevision = revision;
        var confirmed = name == "stop" || name == "restart";
        if (confirmed)
        {
            confirming = true;
            DialogResult choice;
            try
            {
                choice = MessageBox.Show(actions[name].Text + "?\n\nWorkbench: " + canonicalScope +
                    "\n\nThis interrupts sessions and running services.", "IPAB Tray",
                    MessageBoxButtons.OKCancel, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
            }
            finally { confirming = false; }
            if (choice != DialogResult.OK || stopping) return;
            if (observedRevision != revision || clock.ElapsedMilliseconds >= ageLimit || Array.IndexOf(allowed, name) < 0)
            {
                ActionStatus(Hint("MANAGED_CONFLICT"));
                return;
            }
        }
        pendingAction = name;
        pendingDiagnosticDirectory = name == "diagnostics" ? diagnosticDirectory : null;
        pending = ++requestId;
        var seconds = ControlSeconds(name);
        pendingLimit = clock.ElapsedMilliseconds + (seconds != 0 ? 1000 * seconds :
            name == "openConsole" ? 10000 : 5000);
        launched = false;
        ActionStatus("Working…");
        EnableActions();
        var validBefore = WallMilliseconds() + Math.Max(0, ageLimit - clock.ElapsedMilliseconds);
        Send(new { kind = "request", id = pending, revision = observedRevision, action = name, confirmed, validBefore });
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

    private void Send(object message, bool refresh = false)
    {
        if (stopping || disconnected || (refresh && outbound != null && outbound.Count != 0)) return;
        var frame = json.Deserialize<Dictionary<string, object>>(json.Serialize(message));
        frame["v"] = 1;
        frame["seq"] = ++outSeq;
        if (outbound != null)
        {
            if (!outbound.TryAdd(json.Serialize(frame)) && !refresh) Disconnected();
            return;
        }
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
            Wake();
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
            ActionStatus(Hint("ACTION_TIMEOUT"));
            EnableActions();
        }
    }

    internal void Wake()
    {
        if (stopping || disconnected) return;
        allowed = new object[0];
        scopeVerified = false;
        sampleFloor = WallMilliseconds();
        if (ageLimit == 0) ageLimit = clock.ElapsedMilliseconds;
        Status("Checking", "Unknown", "Unknown", "Refreshing local IPC", SystemIcons.Question);
        Login(false);
        Send(new { kind = "refresh" }, refresh: true);
    }

    private void Disconnected()
    {
        Disconnected("Local client disconnected; reopen IPAB Tray");
    }

    private void Disconnected(string message)
    {
        if (stopping || disconnected) return;
        disconnected = true;
        allowed = new object[0];
        if (pending != 0) ActionStatus("Action not confirmed; local client disconnected");
        pending = ageLimit = 0;
        timer.Stop();
        Status("Fault", "Unknown", "Unknown", message, SystemIcons.Warning);
        Login(false);
        if (outbound != null)
        {
            outbound.CompleteAdding();
            if (bridge != null) StopBridge();
        }
    }

    private void StopBridge()
    {
        try { bridge.Kill(); }
        catch (InvalidOperationException) { }
        catch (System.ComponentModel.Win32Exception) { Trace.TraceWarning("Could not terminate the local client."); }
    }

    private void CloseBridge()
    {
        // Let the writer close stdin first; a stalled child may need to be stopped to unblock it.
        if (!WaitForBridgeWriter(1000)) StopBridge();
        writerThread.Join();
        bridge.Dispose();
    }

    protected override void ExitThreadCore()
    {
        if (stopping) return;
        stopping = true;
        timer.Dispose();
        if (desktop != null) desktop.Dispose();
        tray.Visible = false;
        tray.Dispose();
        menu.Dispose();
        if (outbound != null)
        {
            outbound.CompleteAdding();
            if (bridge != null) ThreadPool.QueueUserWorkItem(delegate { CloseBridge(); });
        }
        else input.Dispose();
        dispatch.Dispose();
        base.ExitThreadCore();
    }
}
