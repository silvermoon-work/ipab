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
using Microsoft.Win32;

internal sealed class Tray : ApplicationContext
{
    private const int MaxFrame = 65536, MaxSampleAge = 7000, ActionAuthorityMs = 7000,
        RefreshTimeoutMs = 7000, WakeGap = 2000;
    private const string ProtocolError = "Local protocol error; reopen IPAB Tray";
    private const string StatusChanged = "Status changed; reopen menu";
    private const string MissingDiagnostics = "DIAGNOSTICS_UNAVAILABLE: Check the private directory permissions and reopen IPAB Tray.";
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
    private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = MaxFrame, RecursionLimit = 12 };
    private readonly NotifyIcon tray = new NotifyIcon();
    private readonly ContextMenuStrip menu = new ContextMenuStrip();
    private readonly Control dispatch = new Control();
    private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 500 };
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private readonly Process bridge;
    private readonly TextWriter input;
    private readonly BlockingCollection<string> outbound;
    private Thread writerThread;
    private readonly string startupDirectory;
    private readonly Action<string> notify, workbench, copyPath;
    private readonly Action<string> launch;
    private readonly Func<string, string, bool> confirm;
    private readonly Func<long> monotonicNow, wallNow;
    private long inSeq, outSeq, revision, requestId, actionAuthorityUntil, lastTick, refreshLimit, latestSample;
    private long sampleFloor, wakeGeneration, lastWall, lastMonotonic;
    private int systemWake;
    private string scope, canonicalScope, scopeDirectory, diagnosticDirectory;
    private DesktopSession desktop;
    private MenuModel rendered;
    private ToolStripMenuItem login;
    private Pending control, desktopAction;
    private bool disconnected, stopping, confirming, refreshAgain, awaitingWake;

    private sealed class Pending
    {
        internal long Id, Deadline, Revision, Generation;
        internal string Action, Directory;
        internal bool Launched, Expired;
    }

    private sealed class MenuModel
    {
        internal string State, Text;
        internal string[] Primary, Children;
        internal Dictionary<string, string> Labels;
    }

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
        catch (IOException error) { return StartupFailure(error.Message); }
        catch (InvalidDataException error) { return StartupFailure(error.Message); }
        catch (System.ComponentModel.Win32Exception error) { return StartupFailure(error.Message); }
        catch (UnauthorizedAccessException error) { return StartupFailure(error.Message); }
    }

    private static int StartupFailure(string reason)
    {
        MessageBox.Show("Could not start the local client.\n\n" + reason,
            "IPAB Tray", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return 1;
    }

    internal Tray(TextWriter writer, string startupDirectory, Action<string> notify,
        Action<string> workbench, Action<string> launch, Func<string, string, bool> confirm,
        Func<long> monotonicNow = null, Action<string> copyPath = null, Func<long> wallNow = null, bool background = false)
        : this(startupDirectory, notify, workbench, launch, confirm, monotonicNow, copyPath, wallNow)
    {
        input = writer;
        if (background)
        {
            outbound = new BlockingCollection<string>(2);
            StartWriter();
            StartTimer();
        }
    }

    private Tray(string startupDirectory, Action<string> notify, Action<string> workbench,
        Action<string> launch, Func<string, string, bool> confirm, Func<long> monotonicNow,
        Action<string> copyPath, Func<long> wallNow)
    {
        this.startupDirectory = startupDirectory;
        this.notify = notify ?? (message => tray.ShowBalloonTip(3000, "IPAB Tray", message, ToolTipIcon.Warning));
        this.workbench = workbench ?? (path => MessageBox.Show(path, "Workbench", MessageBoxButtons.OK, MessageBoxIcon.Information));
        this.copyPath = copyPath ?? CopyPath;
        this.launch = launch ?? (value => { using (Process.Start(new ProcessStartInfo(value) {
            UseShellExecute = true, ErrorDialog = false })) { } });
        this.confirm = confirm;
        this.monotonicNow = monotonicNow ?? (() => clock.ElapsedMilliseconds);
        this.wallNow = wallNow ?? (() => (long)(DateTime.UtcNow - Epoch).TotalMilliseconds);
        lastWall = this.wallNow();
        lastTick = lastMonotonic = this.monotonicNow();
        menu.Opening += delegate
        {
            CheckWake();
            Login(false);
            Refresh();
        };
        tray.ContextMenuStrip = menu;
        InvalidateMenu("Checking");
    }

    private Tray(ProcessStartInfo start)
        : this(Environment.GetFolderPath(Environment.SpecialFolder.Startup), null, null, null, null, null, null, null)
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
        SystemEvents.PowerModeChanged += PowerModeChanged;
        SystemEvents.TimeChanged += TimeChanged;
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
        timer.Tick += delegate { Tick(); };
        timer.Start();
    }

    internal ContextMenuStrip Menu { get { return menu; } }

    internal static void CopyPath(string path) { Clipboard.SetText(path, TextDataFormat.UnicodeText); }

    internal static string Quote(string value)
    {
        return "\"" + Regex.Replace(value, "(\\\\*)(\"|$)", delegate(Match match) {
            return new string('\\', match.Groups[1].Length * 2) +
                (match.Groups[2].Value == "\"" ? "\\\"" : "");
        }) + "\"";
    }

    private void ReadBridge(Stream output)
    {
        var error = "Local client disconnected; reopen IPAB Tray";
        try
        {
            using (var stream = new BufferedStream(output))
                foreach (var frame in ReadFrames(stream))
                    dispatch.Invoke(new Action(delegate { Receive(frame); }));
        }
        catch (IOException) { }
        catch (InvalidDataException) { error = ProtocolError; }
        catch (ArgumentException) { error = ProtocolError; }
        catch (InvalidOperationException) { error = ProtocolError; }
        catch (System.Reflection.TargetInvocationException) { error = ProtocolError; }
        finally
        {
            PostDisconnect(error);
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

    private void PostDisconnect(string reason = "Local client disconnected; reopen IPAB Tray")
    {
        try { dispatch.BeginInvoke(new Action(delegate { Disconnected(reason); })); }
        catch (InvalidOperationException) { }
    }

    internal static IEnumerable<Dictionary<string, object>> ReadFrames(Stream stream)
    {
        var decoder = new JavaScriptSerializer { MaxJsonLength = MaxFrame, RecursionLimit = 12 };
        var bytes = new byte[MaxFrame];
        var length = 0;
        int next;
        while ((next = stream.ReadByte()) != -1)
        {
            if (next != 10)
            {
                Require(length < bytes.Length);
                bytes[length++] = (byte)next;
                continue;
            }
            var frame = decoder.DeserializeObject(Utf8.GetString(bytes, 0, length)) as Dictionary<string, object>;
            Require(frame != null);
            length = 0;
            yield return frame;
        }
        Require(length == 0);
    }

    private static void Require(bool valid)
    {
        if (!valid) throw new InvalidDataException(ProtocolError);
    }

    private static object Field(Dictionary<string, object> record, string key)
    {
        object item;
        return record.TryGetValue(key, out item) ? item : null;
    }

    private static void Keys(Dictionary<string, object> record, params string[] expected)
    {
        Require(record != null && record.Count == expected.Length);
        foreach (var key in expected) Require(record.ContainsKey(key));
    }

    private static long Number(Dictionary<string, object> record, string key)
    {
        var value = Field(record, key);
        var number = value is int ? (int)value : value is long ? (long)value : 0;
        Require(number > 0 && number <= 9007199254740991L);
        return number;
    }

    private static string Text(Dictionary<string, object> record, string key, int limit)
    {
        var value = Field(record, key) as string;
        Require(!String.IsNullOrWhiteSpace(value) && value.Length <= limit);
        foreach (var ch in value) Require(!Char.IsControl(ch));
        return value;
    }

    private static string OptionalPath(Dictionary<string, object> frame, string key)
    {
        if (!frame.ContainsKey(key)) return null;
        var value = Field(frame, key) as string;
        Require(RuntimePreflight.IsAbsolutePath(value));
        return value;
    }

    internal void Receive(Dictionary<string, object> frame)
    {
        if (stopping || disconnected) return;
        CheckWake();
        if (disconnected) return;
        try
        {
            Require(frame != null && Number(frame, "v") == 2);
            var sequence = Number(frame, "seq");
            if (sequence <= inSeq) return;
            inSeq = sequence;
            var kind = Field(frame, "kind") as string;
            if (kind == "snapshot") ReceiveSnapshot(frame);
            else if (kind == "reply") ReceiveReply(frame);
            else if (kind == "launch") ReceiveLaunch(frame);
            else Require(false);
        }
        catch (InvalidDataException)
        {
            Disconnected(ProtocolError);
            throw;
        }
    }

    private void ReceiveSnapshot(Dictionary<string, object> frame)
    {
        var keys = new List<string> { "v", "seq", "kind", "revision", "sampledAt", "scopeLabel", "state", "menu" };
        foreach (var key in new[] { "scopeDirectory", "diagnosticDirectory" })
            if (frame.ContainsKey(key)) keys.Add(key);
        Keys(frame, keys.ToArray());
        var sample = Number(frame, "sampledAt");
        var receivedAge = wallNow() - sample;
        var nextRevision = Number(frame, "revision");
        var label = Text(frame, "scopeLabel", 32767);
        var directory = OptionalPath(frame, "scopeDirectory");
        var diagnostic = OptionalPath(frame, "diagnosticDirectory");
        Require((scope == null || scope == label) && (canonicalScope == null || directory == null || canonicalScope == directory));
        var protectedScope = directory ?? canonicalScope;
        Require(diagnostic == null || (diagnostic != Path.GetPathRoot(diagnostic) &&
            (protectedScope == null || (!SamePath(diagnostic, protectedScope) &&
                !SamePath(diagnostic, Path.Combine(protectedScope, "logs"))))));
        var model = ReadMenu(frame, directory != null);
        if (receivedAge < 0 || receivedAge >= MaxSampleAge || sample < latestSample ||
            (awaitingWake && (sample <= sampleFloor || nextRevision <= revision))) return;
        Require(nextRevision >= revision);
        if (directory != null && desktop == null)
        {
            try { desktop = new DesktopSession(Application.ExecutablePath, directory, startupDirectory); }
            catch (UnauthorizedAccessException)
            {
                Disconnected("Cannot acquire tray session lock; reopen IPAB Tray");
                return;
            }
            if (!desktop.Acquired)
            {
                notify("IPAB Tray is already running for this workbench.");
                ExitThread();
                return;
            }
        }
        var changed = actionAuthorityUntil == 0 || nextRevision != revision || !SameMenu(model, rendered) ||
            scopeDirectory != directory || diagnosticDirectory != diagnostic;
        scope = label;
        canonicalScope = directory ?? canonicalScope;
        scopeDirectory = directory;
        diagnosticDirectory = diagnostic;
        revision = nextRevision;
        latestSample = sample;
        awaitingWake = false;
        actionAuthorityUntil = monotonicNow() + ActionAuthorityMs - receivedAge;
        if (changed) Render(model);
        CompleteRefresh();
    }

    private static MenuModel ReadMenu(Dictionary<string, object> frame, bool verified)
    {
        var state = Field(frame, "state") as string;
        var root = Field(frame, "menu") as object[];
        Require(root != null && root.Length >= 5 && root.Length <= 7);
        var info = root[0] as Dictionary<string, object>;
        Keys(info, "type", "text");
        Require(Field(info, "type") as string == "info");
        var text = Text(info, "text", 160);
        string[] order;
        switch (state)
        {
            case "Unregistered":
                Require(text == "Host: Not installed");
                order = new[] { "install" };
                break;
            case "Stopped":
                Require(text == "Host: Stopped");
                order = new[] { "start" };
                break;
            case "Transitioning":
                Require(text == "Host: Starting\u2026" || text == "Host: Stopping\u2026");
                order = new string[0];
                break;
            case "Running":
                Require(Regex.IsMatch(text, @"\AHost: Running \u00b7 (?:Services: Unknown|(?:0|[1-9][0-9]{0,15}) services?)\z"));
                order = new[] { "openConsole", "restart", "stop" };
                break;
            case "Error":
                Require(text.StartsWith("Host: Error \u00b7 ", StringComparison.Ordinal) && text.Length > "Host: Error \u00b7 ".Length);
                order = new[] { "restart", "open-logs" };
                break;
            default: throw new InvalidDataException(ProtocolError);
        }
        var primary = new List<string>();
        var labels = new Dictionary<string, string>();
        for (var i = 1; i < root.Length - 3; i++)
        {
            var item = root[i] as Dictionary<string, object>;
            Require(item != null);
            if (Field(item, "type") as string == "separator")
            {
                Keys(item, "type");
                Require(root.Length == 5);
            }
            else
            {
                var id = ReadCommand(item, labels);
                var position = Array.IndexOf(order, id);
                Require(verified && position >= 0 &&
                    (primary.Count == 0 || position > Array.IndexOf(order, primary[primary.Count - 1])));
                primary.Add(id);
            }
        }
        if (state == "Unregistered" || state == "Stopped") Require(primary.Count == 1);

        var diagnostics = root[root.Length - 3] as Dictionary<string, object>;
        Keys(diagnostics, "type", "id", "label", "children");
        Require(Field(diagnostics, "type") as string == "submenu" &&
            Field(diagnostics, "id") as string == "diagnostics-menu" &&
            Field(diagnostics, "label") as string == "Diagnostics");
        var children = Field(diagnostics, "children") as object[];
        Require(children != null && children.Length >= 3 && children.Length <= 5);
        var childIds = Array.ConvertAll(children, node => ReadCommand(node as Dictionary<string, object>, labels));
        Require(childIds[0] == "workbench" && childIds[1] == "copy" && childIds[childIds.Length - 1] == "diagnostics");
        var positions = new[] { "state", "logs" };
        var previous = -1;
        for (var i = 2; i < childIds.Length - 1; i++)
        {
            var position = Array.IndexOf(positions, childIds[i]);
            Require(verified && position > previous);
            previous = position;
        }
        Require(state != "Error" || primary.Contains("open-logs") == (Array.IndexOf(childIds, "logs") >= 0));

        var check = root[root.Length - 2] as Dictionary<string, object>;
        Keys(check, "type", "id", "label");
        Require(Field(check, "type") as string == "check" && Field(check, "id") as string == "login" &&
            Field(check, "label") as string == "Start at Login");
        Require(ReadCommand(root[root.Length - 1] as Dictionary<string, object>, labels) == "quit");
        return new MenuModel { State = state, Text = text, Primary = primary.ToArray(), Children = childIds, Labels = labels };
    }

    private static string ReadCommand(Dictionary<string, object> item, Dictionary<string, string> labels)
    {
        Keys(item, "type", "id", "label", "action");
        var id = Text(item, "id", 24);
        Require(Field(item, "type") as string == "command" &&
            Field(item, "action") as string == ActionFor(id) && !labels.ContainsKey(id));
        labels.Add(id, Text(item, "label", 80));
        return id;
    }

    private static string ActionFor(string id) { return id == "open-logs" ? "logs" : id; }
    private static bool SameMenu(MenuModel x, MenuModel y)
    {
        if (x.State != y.State || x.Text != y.Text ||
            String.Join(",", x.Primary) != String.Join(",", y.Primary) ||
            String.Join(",", x.Children) != String.Join(",", y.Children)) return false;
        foreach (var pair in x.Labels)
            if (y.Labels[pair.Key] != pair.Value) return false;
        return true;
    }

    private void ReceiveReply(Dictionary<string, object> frame)
    {
        var hasCode = frame.ContainsKey("code");
        if (hasCode) Keys(frame, "v", "seq", "kind", "id", "result", "code");
        else Keys(frame, "v", "seq", "kind", "id", "result");
        var id = Number(frame, "id");
        var result = Field(frame, "result") as string;
        Require(Array.IndexOf(new[] { "done", "failed", "busy", "denied", "timeout" }, result) >= 0);
        var code = hasCode ? Text(frame, "code", 80) : null;
        var pending = control != null && control.Id == id ? control : desktopAction != null && desktopAction.Id == id ? desktopAction : null;
        if (pending == null) return;
        if (pending == control) control = null;
        else desktopAction = null;
        if (pending.Expired) return;
        if (monotonicNow() >= pending.Deadline) Expired(pending);
        else if (result != "done") notify(Hint(pending.Action, result, code));
    }

    private void ReceiveLaunch(Dictionary<string, object> frame)
    {
        Keys(frame, "v", "seq", "kind", "id", "target", "value");
        var id = Number(frame, "id");
        var target = Field(frame, "target") as string;
        Require(target == "browser" || target == "directory");
        var value = Text(frame, "value", 32767);
        var pending = desktopAction;
        if (pending == null || pending.Id != id || pending.Launched || monotonicNow() >= pending.Deadline) return;
        pending.Launched = true;
        Send(new { kind = "ack", id, launched = Launch(pending, target, value) });
    }

    private static string Hint(string action, string result, string code)
    {
        switch (code)
        {
            case "ACTION_IN_PROGRESS":
            case "BUSY": return "Busy; try again shortly";
            case "STALE_REVISION":
            case "STATUS_CHANGED":
            case "ACTION_UNAVAILABLE":
            case "MANAGED_CONFLICT": return StatusChanged;
            case "MANAGED_UNAVAILABLE": return "Host registration unavailable; view diagnostics";
            case "INSTALL_FAILED": return "Install failed; view diagnostics";
            case "START_FAILED":
            case "START_UNCONFIRMED": return action == "restart" ? "Restart failed; view diagnostics" : "Start failed; view diagnostics";
            case "RESTART_FAILED": return "Restart failed; view diagnostics";
            case "STOP_TIMEOUT":
            case "STOP_UNCONFIRMED": return "Stop unconfirmed; view diagnostics";
            case "INCOMPLETE_SETUP": return "Incomplete setup; view diagnostics";
            case "CONFLICT": return "Conflict; view diagnostics";
            case "ACCESS_DENIED": return "Access denied; view diagnostics";
            case "CHECK_TIMEOUT":
            case "CHECK_TIMED_OUT": return "Check timed out; view diagnostics";
            case "RESTART_LIMIT": return "Restart limit; view diagnostics";
            case "RUNTIME_UNAVAILABLE": return "Runtime unavailable; repair the preview";
            case "CONSOLE_NOT_INSTALLED": return "System Console is not installed";
            case "TRUST_DENIED": return "Check System Console trust for this workbench";
            case "NO_WEB_URL": return "No browser entry; check System Console";
            case "LOGS_UNAVAILABLE": return "No accessible Host logs; view diagnostics";
            case "DISPATCH_FAILED": return "Check the system default browser or file manager";
            case "DIAGNOSTICS_UNAVAILABLE": return MissingDiagnostics;
            case "STATE_UNAVAILABLE": return "State directory unavailable; reopen menu";
            case "SCOPE_MISMATCH":
            case "scope-mismatch": return "Workbench identity changed; reopen IPAB Tray";
            case "TIMEOUT":
            case "ACTION_TIMEOUT": return "Action timed out; view diagnostics";
        }
        if (result == "busy") return "Busy; try again shortly";
        if (result == "timeout") return "Action timed out; view diagnostics";
        if (result == "denied") return StatusChanged;
        return ControlSeconds(action) == 0 ? "Action failed; view diagnostics" :
            Char.ToUpperInvariant(action[0]) + action.Substring(1) + " failed; view diagnostics";
    }

    private bool Launch(Pending pending, string target, string value)
    {
        try
        {
            if (!Fresh || pending.Generation != wakeGeneration) return false;
            if (pending.Action == "openConsole")
            {
                var match = Regex.Match(value, @"\Ahttp://127\.0\.0\.1:([1-9][0-9]{0,4})/a/(?!\.{1,2}#)(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2})+#v1\.[A-Za-z0-9_-]{43}\z");
                if (target != "browser" || scopeDirectory != pending.Directory || pending.Revision != revision ||
                    !match.Success || int.Parse(match.Groups[1].Value) > 65535) return false;
            }
            else if (pending.Action == "diagnostics")
            {
                if (target != "directory" || diagnosticDirectory != pending.Directory ||
                    !MatchesDiagnosticDirectory(pending.Directory, value)) return false;
            }
            else
            {
                if (target != "directory" || scopeDirectory == null || scopeDirectory != pending.Directory) return false;
                var expected = pending.Action == "logs" ? Path.Combine(scopeDirectory, "logs") : scopeDirectory;
                if (!RuntimePreflight.IsAbsolutePath(value) || !SamePath(expected, value) || !RealDirectory(value)) return false;
            }
            launch(value);
            return true;
        }
        catch (System.ComponentModel.Win32Exception) { return false; }
        catch (ArgumentException) { return false; }
        catch (InvalidOperationException) { return false; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private static bool SamePath(string left, string right)
    {
        return String.Equals(left.TrimEnd('\\'), right.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
    }

    internal static bool MatchesDiagnosticDirectory(string expected, string value)
    {
        return expected != null && String.Equals(expected, value, StringComparison.Ordinal) &&
            RuntimePreflight.IsAbsolutePath(value) && RealDirectory(value);
    }

    private static bool RealDirectory(string path)
    {
        try
        {
            for (var current = path; current != null; current = Path.GetDirectoryName(current))
                if ((File.GetAttributes(current) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                    return false;
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private bool Fresh { get { return !disconnected && actionAuthorityUntil != 0 && monotonicNow() < actionAuthorityUntil; } }

    private void Render(MenuModel model)
    {
        rendered = model;
        menu.SuspendLayout();
        try
        {
            while (menu.Items.Count != 0) menu.Items[0].Dispose();
            menu.Items.Add(new ToolStripLabel(model.Text.Replace("&", "&&")));
            if (model.Primary.Length == 0) menu.Items.Add(new ToolStripSeparator());
            foreach (var id in model.Primary) menu.Items.Add(Command(id));
            var diagnostics = new ToolStripMenuItem("Diagnostics") { Name = "diagnostics-menu" };
            foreach (var id in model.Children) diagnostics.DropDownItems.Add(Command(id));
            menu.Items.Add(diagnostics);
            var item = new ToolStripMenuItem("Start at Login") { Name = "login" };
            item.Click += delegate { if (item == login) Login(true); };
            menu.Items.Add(login = item);
            menu.Items.Add(Command("quit"));
            Login(false);
        }
        finally { menu.ResumeLayout(); }
        tray.Text = "IPAB Tray: " + model.State;
        tray.Icon = model.State == "Error" ? SystemIcons.Warning :
            model.State == "Running" ? SystemIcons.Information : SystemIcons.Question;
    }

    private ToolStripMenuItem Command(string id)
    {
        var displayed = rendered;
        var displayedRevision = revision;
        return new ToolStripMenuItem(displayed.Labels[id].Replace("&", "&&"), null, delegate
        {
            if (stopping) return;
            if (id != "quit") CheckWake();
            if (displayed != rendered)
            {
                notify(StatusChanged);
                return;
            }
            var name = ActionFor(id);
            switch (name)
            {
                case "quit": ExitThread(); return;
                case "workbench":
                case "copy": ShowPath(name == "copy"); return;
                case "diagnostics":
                    if (diagnosticDirectory == null || !Fresh) { notify(MissingDiagnostics); return; }
                    break;
            }
            InvokeAction(name, displayedRevision, displayed);
        }) { Name = id };
    }

    private void ShowPath(bool copy)
    {
        var path = canonicalScope ?? scope;
        if (path == null) { notify("Workbench path unavailable; reopen IPAB Tray"); return; }
        if (!copy) { workbench(path); return; }
        try { copyPath(path); }
        catch (System.Runtime.InteropServices.ExternalException) { notify("Clipboard unavailable; try again"); }
    }

    private static bool Confirm(string label, string path)
    {
        return MessageBox.Show(label + "?\n\nWorkbench: " + path +
            "\n\nThis interrupts sessions and running services.", "IPAB Tray",
            MessageBoxButtons.OKCancel, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.OK;
    }

    private void InvokeAction(string name, long observedRevision, MenuModel observed)
    {
        if (!Fresh || revision != observedRevision || observed != rendered)
        {
            notify(StatusChanged);
            return;
        }
        var seconds = ControlSeconds(name);
        if (seconds == 0 ? desktopAction != null : confirming || control != null)
        {
            notify("Busy; try again shortly");
            return;
        }
        var confirmed = name == "stop" || name == "restart";
        if (confirmed)
        {
            confirming = true;
            bool ok;
            try { ok = confirm == null ? Confirm(observed.Labels[name], canonicalScope) : confirm(name, canonicalScope); }
            finally { confirming = false; }
            if (!ok || stopping) return;
            CheckWake();
            if (!Fresh || revision != observedRevision || observed != rendered)
            {
                notify(StatusChanged);
                return;
            }
        }
        var remaining = actionAuthorityUntil - monotonicNow();
        if (remaining <= 0) { Wake(); notify(StatusChanged); return; }
        var validBefore = Math.Min(latestSample + ActionAuthorityMs, wallNow() + remaining);
        var pending = new Pending {
            Id = ++requestId, Action = name, Revision = observedRevision,
            Generation = wakeGeneration,
            Deadline = monotonicNow() + (seconds != 0 ? seconds * 1000 + 2000 : name == "openConsole" ? 12000 : 7000),
            Directory = name == "diagnostics" ? diagnosticDirectory : scopeDirectory
        };
        if (seconds == 0) desktopAction = pending;
        else control = pending;
        Send(new { kind = "request", id = pending.Id, revision = observedRevision, action = name, confirmed, validBefore });
    }

    private static int ControlSeconds(string name)
    {
        return name == "restart" || name == "install" ? 90 : name == "start" ? 60 : name == "stop" ? 30 : 0;
    }

    private void Login(bool toggle)
    {
        if (stopping) return;
        if (toggle) CheckWake();
        if (desktop == null || scopeDirectory == null || !Fresh)
        {
            login.CheckState = CheckState.Indeterminate;
            if (toggle) notify("Start at Login unavailable; reopen menu");
            return;
        }
        bool failed = false;
        try
        {
            if (toggle)
            {
                desktop.Enabled();
                desktop.Toggle();
            }
        }
        catch (IOException) { failed = true; }
        catch (UnauthorizedAccessException) { failed = true; }
        catch (System.Runtime.InteropServices.COMException) { failed = true; }
        try { login.Checked = desktop.Enabled(); }
        catch (IOException) { LoginUnknown(ref failed); }
        catch (UnauthorizedAccessException) { LoginUnknown(ref failed); }
        catch (System.Runtime.InteropServices.COMException) { LoginUnknown(ref failed); }
        if (toggle && failed) notify("Start at Login unavailable; check the Startup folder");
    }

    private void LoginUnknown(ref bool failed)
    {
        login.CheckState = CheckState.Indeterminate;
        failed = true;
    }

    private bool Send(object message, bool poll = false)
    {
        if (stopping || disconnected || (poll && outbound != null && outbound.Count != 0)) return false;
        var frame = json.Deserialize<Dictionary<string, object>>(json.Serialize(message));
        frame["v"] = 2;
        frame["seq"] = outSeq + 1;
        if (outbound != null)
        {
            if (!outbound.TryAdd(json.Serialize(frame)))
            {
                if (!poll) Disconnected("Local client disconnected; reopen IPAB Tray");
                return false;
            }
        }
        else
        {
            try { input.WriteLine(json.Serialize(frame)); }
            catch (IOException) { Disconnected("Local client disconnected; reopen IPAB Tray"); return false; }
            catch (ObjectDisposedException) { Disconnected("Local client disconnected; reopen IPAB Tray"); return false; }
        }
        outSeq++;
        return true;
    }

    private void Refresh()
    {
        if (disconnected || stopping || awaitingWake) return;
        if (refreshLimit != 0) { refreshAgain = true; return; }
        if (Send(new { kind = "poll" }, poll: true)) refreshLimit = monotonicNow() + RefreshTimeoutMs;
    }

    private void CompleteRefresh()
    {
        refreshLimit = 0;
        var again = refreshAgain;
        refreshAgain = false;
        if (again) Refresh();
    }

    private void InvalidateMenu(string reason)
    {
        actionAuthorityUntil = 0;
        scopeDirectory = diagnosticDirectory = null;
        Render(new MenuModel { State = "Error", Text = "Host: Error \u00b7 " + reason, Primary = new string[0],
            Children = new[] { "workbench", "copy", "diagnostics" },
            Labels = new Dictionary<string, string> {
                { "workbench", "Workbench" }, { "copy", "Copy Path" }, { "diagnostics", "Tray Diagnostics" }, { "quit", "Quit" }
            } });
    }

    internal void Tick()
    {
        if (stopping || disconnected) return;
        CheckWake();
        var now = monotonicNow();
        lastTick = now;
        if (refreshLimit != 0 && now >= refreshLimit) CompleteRefresh();
        if (control != null && !control.Expired && now >= control.Deadline) Expired(control);
        if (desktopAction != null && now >= desktopAction.Deadline)
        {
            Expired(desktopAction);
            desktopAction = null;
        }
    }

    private void PowerModeChanged(object sender, PowerModeChangedEventArgs args)
    {
        if (args.Mode == PowerModes.Resume) QueueWake();
    }

    private void TimeChanged(object sender, EventArgs args) { QueueWake(); }

    private void QueueWake()
    {
        Interlocked.Exchange(ref systemWake, 1);
        try { dispatch.BeginInvoke(new Action(CheckWake)); }
        catch (InvalidOperationException) { }
    }

    private void CheckWake()
    {
        if (stopping || disconnected) return;
        var now = monotonicNow();
        var wall = wallNow();
        var elapsed = now - lastMonotonic;
        var wallElapsed = wall - lastWall;
        if (Interlocked.Exchange(ref systemWake, 0) != 0 || now - lastTick > WakeGap ||
            elapsed < 0 || wallElapsed < 0 || Math.Abs(wallElapsed - elapsed) > WakeGap) Wake();
        lastWall = wall;
        lastMonotonic = now;
    }

    internal void Wake()
    {
        if (stopping || disconnected) return;
        wakeGeneration++;
        awaitingWake = true;
        sampleFloor = wallNow();
        // A fresh bridge generation advances its revision even when the menu is unchanged.
        latestSample = 0;
        lastTick = lastMonotonic = monotonicNow();
        lastWall = sampleFloor;
        refreshLimit = 0;
        refreshAgain = false;
        InvalidateMenu("Checking");
        Send(new { kind = "refresh" });
    }

    private void Expired(Pending pending)
    {
        pending.Expired = true;
        if (ControlSeconds(pending.Action) != 0) InvalidateMenu("Action timed out");
        notify("Action timed out; view diagnostics");
        Refresh();
    }

    internal void Disconnected(string reason)
    {
        if (stopping || disconnected) return;
        disconnected = true;
        timer.Stop();
        if (control != null || desktopAction != null) notify("Action not confirmed; local client disconnected");
        control = desktopAction = null;
        InvalidateMenu(reason);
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
        control = desktopAction = null;
        timer.Dispose();
        if (desktop != null) desktop.Dispose();
        tray.Visible = false;
        tray.Dispose();
        menu.Dispose();
        if (outbound != null)
        {
            outbound.CompleteAdding();
            if (bridge != null)
            {
                SystemEvents.PowerModeChanged -= PowerModeChanged;
                SystemEvents.TimeChanged -= TimeChanged;
                ThreadPool.QueueUserWorkItem(delegate { CloseBridge(); });
            }
        }
        else
        {
            try { input.Dispose(); }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
        }
        dispatch.Dispose();
        base.ExitThreadCore();
    }
}
