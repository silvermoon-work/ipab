using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class DesktopSessionTest
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--version")
        {
            if (Path.GetFileNameWithoutExtension(typeof(DesktopSessionTest).Assembly.Location) == "slow-runtime")
                Thread.Sleep(15000);
            File.WriteAllText("runtime-ran", Environment.GetEnvironmentVariable("NODE_OPTIONS") ?? "clean");
            Console.WriteLine("not Node");
            return 0;
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try { Run(args); return 0; }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.GetType().FullName + ": " + error.Message + "\n" + error.StackTrace);
            return 1;
        }
    }

    private static void Run(string[] args)
    {
        var root = Path.GetFullPath("ipab-tray-test-" + Guid.NewGuid().ToString("N"));
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        using (var identity = WindowsIdentity.GetCurrent())
            acl.AddAccessRule(new FileSystemAccessRule(identity.User, FileSystemRights.FullControl,
                InheritanceFlags.ObjectInherit | InheritanceFlags.ContainerInherit, PropagationFlags.None,
                AccessControlType.Allow));
        Directory.CreateDirectory(root, acl);
        try
        {
            Session(root);
            Replay(root, args.Length == 1 || args.Length == 3 ? args[args.Length - 1] : @"apps\tray\native\menu-replay.json",
                args.Length != 1);
            if (args.Length != 1) Preflight(root, args);
            Console.WriteLine("Windows desktop session and protocol replay passed" +
                (args.Length == 1 ? "" : "; runtime preflight passed"));
        }
        finally { Directory.Delete(root, true); }
    }

    private static void Session(string root)
    {
        var exe = typeof(DesktopSessionTest).Assembly.Location;
        var scope = Path.Combine(root, "\u5de5\u4f5c\u53f0 \U0001f680 with spaces");
        using (var desktop = new DesktopSession(exe, scope, root))
        {
            Assert(desktop.Acquired && !desktop.Enabled(), "Initial login is off");
            bool competing = true;
            var thread = new Thread(delegate() {
                using (var other = new DesktopSession(exe, scope, root))
                    competing = other.Acquired;
            });
            thread.Start();
            thread.Join();
            Assert(!competing, "Duplicate tray session was acquired");
            using (var different = new DesktopSession(exe, Path.Combine(root, "other"), root))
                Assert(different.Acquired, "A different workbench should be independent");
            Assert(desktop.Toggle() && desktop.Enabled(), "Shortcut round-trip");
            Assert(!desktop.Toggle() && !desktop.Enabled(), "Shortcut removal");
            Assert(desktop.Toggle(), "Restore shortcut for conflict case");
            var entry = Directory.GetFiles(root, "*.lnk")[0];
            using (var identity = WindowsIdentity.GetCurrent())
            {
                var owner = File.GetAccessControl(entry, AccessControlSections.Owner);
                Assert(identity.User.Equals(owner.GetOwner(typeof(SecurityIdentifier))),
                    "A shortcut created by the tray belongs to the user's SID, not the token's default owner");
                if (new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
                {
                    var administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
                    owner.SetOwner(administrators);
                    File.SetAccessControl(entry, owner);
                    try
                    {
                        Rejected(delegate { desktop.Toggle(); }, "Unexpected tray startup entry");
                        Assert(File.Exists(entry), "A shortcut belonging to another owner must not be removed");
                    }
                    finally
                    {
                        owner.SetOwner(identity.User);
                        File.SetAccessControl(entry, owner);
                    }
                }
            }
            var otherStartup = Directory.CreateDirectory(Path.Combine(root, "other-startup")).FullName;
            using (var other = new DesktopSession(exe, Path.Combine(root, "other"), otherStartup))
                Assert(other.Toggle(), "Create an owned shortcut with different arguments");
            var foreign = File.ReadAllBytes(Directory.GetFiles(otherStartup, "*.lnk")[0]);
            File.WriteAllBytes(entry, foreign);
            Rejected(delegate { desktop.Toggle(); }, "Conflicting tray startup entry");
            Assert(File.ReadAllBytes(entry).SequenceEqual(foreign),
                "A shortcut for a different workbench must remain intact");
            var conflict = new byte[] { 1, 2, 3 };
            File.WriteAllBytes(entry, conflict);
            var rejected = false;
            try { desktop.Toggle(); }
            catch (UnauthorizedAccessException) { rejected = true; }
            catch (System.Runtime.InteropServices.COMException) { rejected = true; }
            Assert(rejected && File.ReadAllBytes(entry).Length == conflict.Length,
                "A conflicting shortcut must remain intact");
        }
        using (var reopened = new DesktopSession(exe, scope, root))
            Assert(reopened.Acquired, "Exit releases only the tray session lock");
    }

    private static void Replay(string root, string fixture, bool preflight)
    {
        var diagnostics = Directory.CreateDirectory(Path.Combine(root, "diagnostics")).FullName;
        var other = Directory.CreateDirectory(Path.Combine(root, "state")).FullName;
        Assert(Tray.MatchesDiagnosticDirectory(diagnostics, diagnostics), "Exact, real diagnostics directory is accepted");
        Assert(!Tray.MatchesDiagnosticDirectory(diagnostics, diagnostics.ToUpperInvariant()), "Path aliases are not exact");
        Assert(!Tray.MatchesDiagnosticDirectory(diagnostics, other), "State is not a diagnostics target");
        var file = Path.Combine(root, "file");
        File.WriteAllText(file, "");
        Assert(!Tray.MatchesDiagnosticDirectory(file, file), "A file is not a diagnostics directory");
        var junction = Path.Combine(root, "junction");
        Directory.CreateDirectory(Path.Combine(diagnostics, "child"));
        try
        {
            using (var command = Process.Start(RuntimePreflight.HiddenStart(Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                "/d /c mklink /J " + Tray.Quote(junction) + " " + Tray.Quote(diagnostics), root)))
            {
                var completed = command.WaitForExit(5000);
                if (!completed) command.Kill();
                Assert(completed && command.ExitCode == 0, "Create reparse-point fixture");
            }
            Assert(!Tray.MatchesDiagnosticDirectory(junction, junction), "Diagnostics must not follow a junction");
            Assert(!Tray.MatchesDiagnosticDirectory(Path.Combine(junction, "child"), Path.Combine(junction, "child")),
                "Diagnostics must not follow a reparse-point ancestor");
            if (preflight)
                Rejected(delegate { new RuntimePreflight().CheckAbsolutePath(junction, true, true); }, "reparse point");
        }
        finally { if (Directory.Exists(junction)) Directory.Delete(junction); }

        using (var stream = new MemoryStream(Encoding.UTF8.GetBytes("{\"v\":2}\n{\"v\":2}\n")))
            Assert(Tray.ReadFrames(stream).Count() == 2, "UTF-8 newline framing preserves adjacent frames");
        using (var stream = new MemoryStream(Encoding.UTF8.GetBytes("{\"v\":2}")))
            Rejected(delegate { Tray.ReadFrames(stream).ToArray(); }, "protocol error");
        using (var stream = new MemoryStream(new byte[65537]))
            Rejected(delegate { Tray.ReadFrames(stream).ToArray(); }, "protocol error");
        using (var stream = new MemoryStream(new byte[] { 0xff, 0x0a }))
        {
            bool rejected = false;
            try { Tray.ReadFrames(stream).ToArray(); }
            catch (DecoderFallbackException) { rejected = true; }
            Assert(rejected, "Invalid UTF-8 is not repaired before protocol decoding");
        }
        using (var replay = new MenuReplay(root, fixture))
            replay.Run();
    }

    private sealed class MenuReplay : IDisposable
    {
        private readonly JavaScriptSerializer json = new JavaScriptSerializer();
        private readonly StringWriter writer = new StringWriter();
        private readonly string scope, logs, diagnostics, startup;
        private readonly List<string> notices = new List<string>(), viewed = new List<string>(), opened = new List<string>();
        private readonly List<string> copied = new List<string>();
        private readonly Dictionary<string, object>[] snapshots;
        private readonly Tray tray;
        private int sequence, revision;
        private long now = 1;
        private bool useClipboard;
        private Func<string, string, bool> confirm = (action, path) => false;

        internal MenuReplay(string root, string fixture)
        {
            scope = Directory.CreateDirectory(Path.Combine(root, "\u5de5\u4f5c\u53f0 \U0001f680 & spaces")).FullName;
            logs = Directory.CreateDirectory(Path.Combine(scope, "logs")).FullName;
            diagnostics = Directory.CreateDirectory(Path.Combine(root, "diagnostics")).FullName;
            startup = Directory.CreateDirectory(Path.Combine(root, "replay-startup")).FullName;
            snapshots = json.Deserialize<Dictionary<string, object>[]>(File.ReadAllText(fixture));
            tray = new Tray(writer, startup, notices.Add, viewed.Add, opened.Add,
                (action, path) => confirm(action, path), () => now, path =>
                {
                    Assert(Thread.CurrentThread.GetApartmentState() == ApartmentState.STA, "Copy dispatch stays on STA");
                    if (useClipboard) Tray.CopyPath(path);
                    copied.Add(path);
                });
        }

        private Dictionary<string, object> Frame(string kind)
        {
            return new Dictionary<string, object> { { "v", 2 }, { "seq", ++sequence }, { "kind", kind } };
        }

        private Dictionary<string, object> Sample(Dictionary<string, object> source)
        {
            var snapshot = (Dictionary<string, object>)json.DeserializeObject(json.Serialize(source));
            snapshot["seq"] = ++sequence;
            snapshot["revision"] = ++revision;
            snapshot["sampledAt"] = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            snapshot["scopeLabel"] = scope.ToUpperInvariant();
            if (snapshot.ContainsKey("scopeDirectory")) snapshot["scopeDirectory"] = scope;
            if (snapshot.ContainsKey("diagnosticDirectory")) snapshot["diagnosticDirectory"] = diagnostics;
            return snapshot;
        }

        private Dictionary<string, object> Source(string state)
        {
            return snapshots.First(item => Equals(item["state"], state));
        }

        private void Show(string state) { tray.Receive(Sample(Source(state))); }

        private ToolStripMenuItem Item(string id)
        {
            return (ToolStripMenuItem)tray.Menu.Items.Find(id, true).Single();
        }

        private void Click(string id) { Item(id).PerformClick(); }

        private Dictionary<string, object>[] Sent()
        {
            return writer.ToString().Split(new[] { Environment.NewLine }, StringSplitOptions.RemoveEmptyEntries)
                .Select(line => json.Deserialize<Dictionary<string, object>>(line)).ToArray();
        }

        private Dictionary<string, object> CheckSent(int before, string kind)
        {
            var messages = Sent();
            Assert(messages.Length == before + 1 && Equals(messages[before]["kind"], kind) &&
                Equals(messages[before]["v"], 2) && Equals(messages[before]["seq"], before + 1), "Expected one " + kind + " frame");
            return messages[before];
        }

        private int Request(string item, string action, bool confirmed = false)
        {
            var before = Sent().Length;
            Click(item);
            var request = CheckSent(before, "request");
            Assert(Equals(request["action"], action) && Equals(request["revision"], revision) &&
                Equals(request["confirmed"], confirmed), "Click binds " + item + " to the displayed revision and action");
            return (int)request["id"];
        }

        private void Reply(int id, string result = "done", string code = null)
        {
            var frame = Frame("reply");
            frame.Add("id", id);
            frame.Add("result", result);
            if (code != null) frame.Add("code", code);
            tray.Receive(frame);
        }

        private Dictionary<string, object> LaunchFrame(int id, string target, string value)
        {
            var frame = Frame("launch");
            frame.Add("id", id);
            frame.Add("target", target);
            frame.Add("value", value);
            return frame;
        }

        private void Launch(int id, string target, string value, bool success = true)
        {
            var before = Sent().Length;
            var count = opened.Count;
            tray.Receive(LaunchFrame(id, target, value));
            var ack = CheckSent(before, "ack");
            Assert(Equals(ack["id"], id) && Equals(ack["launched"], success), "Launch must acknowledge only its own target and request");
            Assert(opened.Count == count + (success ? 1 : 0) && (!success || opened.Last() == value),
                "Only a valid launch invokes the shell handoff with the exact target");
        }

        private static void CheckItems(ToolStripItemCollection actual, object[] expected)
        {
            Assert(actual.Count == expected.Length, "Native menu has exactly the projected rows");
            for (var i = 0; i < expected.Length; i++)
            {
                var item = actual[i];
                var node = (Dictionary<string, object>)expected[i];
                switch ((string)node["type"])
                {
                    case "info":
                        Assert(item is ToolStripLabel && !item.CanSelect && item.Text == (string)node["text"], "Status is a non-action label");
                        break;
                    case "separator":
                        Assert(item is ToolStripSeparator && item.Available, "Separator is a real visible row");
                        break;
                    default:
                        Assert(item is ToolStripMenuItem && item.Enabled && item.Name == (string)node["id"] &&
                            item.Text == (string)node["label"], "Native item preserves the projected ID, label and availability");
                        if (Equals(node["type"], "submenu"))
                            CheckItems(((ToolStripMenuItem)item).DropDownItems, (object[])node["children"]);
                        break;
                }
            }
        }

        private void OpenMenu()
        {
            tray.Menu.Show(new System.Drawing.Point(20, 20));
            tray.Menu.Close();
        }

        internal void Run()
        {
            var states = new HashSet<string>();
            foreach (var source in snapshots)
            {
                var sample = Sample(source);
                var old = tray.Menu.Items[0];
                tray.Receive(sample);
                Assert(old.Owner == null, "Rebuilding disposes prior native rows");
                CheckItems(tray.Menu.Items, (object[])sample["menu"]);
                states.Add((string)sample["state"]);
            }
            Assert(states.SetEquals(new[] { "Unregistered", "Transitioning", "Running", "Stopped", "Error" }),
                "Shared replay exercises all five projected states");

            Show("Unregistered");
            var install = Request("install", "install");
            var before = Sent().Length;
            Click("install");
            Assert(Sent().Length == before && notices.Last().StartsWith("Busy"), "Duplicate controls are busy");
            Show("Transitioning");
            Click("workbench");
            Assert(viewed.Single() == scope, "Workbench dialog receives the exact canonical Unicode path");
            IDataObject original = null;
            try { original = Clipboard.GetDataObject(); useClipboard = true; }
            catch (System.Runtime.InteropServices.ExternalException error)
            {
                if ((uint)error.ErrorCode != 0x800401D0) throw;
                Console.WriteLine("Windows clipboard could not be opened; replay checks STA clipboard dispatch without a system clipboard round-trip.");
            }
            try
            {
                Click("copy");
                Assert(copied.Single() == scope, "Copy dispatch receives the exact unescaped Unicode path");
                if (useClipboard)
                    Assert(Clipboard.GetText(TextDataFormat.UnicodeText) == scope, "STA clipboard stores the full Unicode path");
            }
            finally
            {
                if (useClipboard)
                {
                    if (original == null) Clipboard.Clear();
                    else Clipboard.SetDataObject(original, true, 10, 100);
                }
            }
            var state = Request("state", "state");
            before = Sent().Length;
            Click("logs");
            tray.Receive(LaunchFrame(install, "directory", diagnostics));
            Assert(Sent().Length == before && notices.Last().StartsWith("Busy"), "Desktop slot is busy independently and ignores control launch");
            Launch(state, "directory", scope);
            Reply(state);
            Show("Stopped");
            before = Sent().Length;
            Click("start");
            Assert(Sent().Length == before, "Desktop reply does not free a pending control slot");
            Reply(install);
            Reply(Request("start", "start"));

            Show("Running");
            before = Sent().Length;
            Click("stop");
            Click("restart");
            Assert(Sent().Length == before, "Cancelled stop and restart emit no request");
            confirm = (action, path) => { Show("Stopped"); return true; };
            Click("stop");
            Assert(Sent().Length == before && notices.Last().StartsWith("Status changed"), "Confirmation must revalidate the displayed revision");
            Show("Running");
            confirm = (action, path) => path == scope;
            Reply(Request("stop", "stop", true));
            Reply(Request("restart", "restart", true));
            var consoleUrl = "http://127.0.0.1:45123/a/local-console#v1." + new String('a', 43);
            var console = Request("openConsole", "openConsole");
            Launch(console, "directory", consoleUrl, false);
            before = Sent().Length;
            tray.Receive(LaunchFrame(console, "browser", consoleUrl));
            Assert(Sent().Length == before, "A duplicate launch cannot retry a handoff");
            Reply(console, "failed", "DISPATCH_FAILED");
            Assert(notices.Last().Contains("default browser"), "A failed handoff gets a short local notice");
            console = Request("openConsole", "openConsole");
            Launch(console, "browser", consoleUrl);
            Reply(console);

            Show("Error");
            var rootLogs = Request("open-logs", "logs");
            Launch(rootLogs, "directory", logs);
            Reply(rootLogs);
            var childLogs = Request("logs", "logs");
            Launch(childLogs, "directory", logs);
            Reply(childLogs);
            var diagnosticsId = Request("diagnostics", "diagnostics");
            Launch(diagnosticsId, "directory", scope, false);
            Reply(diagnosticsId);
            var lost = snapshots.Last(item => !item.ContainsKey("scopeDirectory"));
            state = Request("state", "state");
            tray.Receive(Sample(lost));
            Launch(state, "directory", scope, false);
            Reply(state, "failed", "STATE_UNAVAILABLE");
            Assert(notices.Last() == "State directory unavailable; reopen menu",
                "State failure reports a short recovery hint without exposing the path");
            Assert(tray.Menu.Items.Find("state", true).Length == 0 && tray.Menu.Items.Find("open-logs", true).Length == 0 &&
                tray.Menu.Items.Find("logs", true).Length == 0, "Scope loss removes every unverified directory entry");
            diagnosticsId = Request("diagnostics", "diagnostics");
            Launch(diagnosticsId, "directory", diagnostics);
            Reply(diagnosticsId);
            var withoutPrivate = Sample(lost);
            withoutPrivate.Remove("diagnosticDirectory");
            tray.Receive(withoutPrivate);
            before = Sent().Length;
            Click("diagnostics");
            Assert(Sent().Length == before && notices.Last().StartsWith("DIAGNOSTICS_UNAVAILABLE") &&
                !notices.Last().Contains(scope), "Offline missing storage produces a redacted local recovery notice");

            Show("Running");
            before = Sent().Length;
            OpenMenu();
            OpenMenu();
            CheckSent(before, "refresh");
            var unchanged = Sample(Source("Running"));
            unchanged["revision"] = --revision;
            var stillDisplayed = Item("openConsole");
            before = Sent().Length;
            tray.Receive(unchanged);
            CheckSent(before, "refresh");
            Assert(ReferenceEquals(stillDisplayed, Item("openConsole")), "Repeated refreshes retain unchanged native rows");
            tray.Receive(unchanged);
            Assert(ReferenceEquals(stillDisplayed, Item("openConsole")), "Duplicate sequence does not replace a valid menu");
            var outOfOrder = Sample(Source("Stopped"));
            outOfOrder["seq"] = (int)unchanged["seq"] - 1;
            revision--;
            tray.Receive(outOfOrder);
            Assert(ReferenceEquals(stillDisplayed, Item("openConsole")), "Out-of-order snapshots cannot replace the current menu");

            Assert(!Item("login").Checked, "Login initially reflects missing Startup shortcut");
            Click("login");
            var entry = Directory.GetFiles(startup, "*.lnk").Single();
            Assert(Item("login").Checked, "Check follows the actual Startup shortcut");
            File.Delete(entry);
            OpenMenu();
            Assert(!Item("login").Checked, "Opening rereads the actual Startup shortcut");
            var invalid = new byte[] { 1, 2, 3 };
            File.WriteAllBytes(entry, invalid);
            Click("login");
            Assert(Item("login").CheckState == CheckState.Indeterminate && notices.Last().StartsWith("Start at Login unavailable") &&
                File.ReadAllBytes(entry).SequenceEqual(invalid), "Unknown login state neither pretends checked nor rewrites conflicting registration");
            File.Delete(entry);
            Click("login");

            var restart = Request("restart", "restart", true);
            now += 93000;
            tray.Tick();
            var warnings = notices.Count;
            Assert(notices.Last().StartsWith("Action timed out") && tray.Menu.Items.Find("stop", true).Length == 0,
                "Watchdog drops expired control authority and reports timeout");
            Show("Running");
            before = Sent().Length;
            Click("stop");
            Assert(Sent().Length == before && notices.Last().StartsWith("Busy"), "Timeout alone cannot admit another write");
            Reply(restart);
            Assert(notices.Count == warnings + 1, "Late success cannot report anything");
            Request("stop", "stop", true);
            before = Sent().Length;
            Click("quit");
            Assert(Sent().Length == before && File.Exists(entry), "Quit sends no service command and preserves login");
            using (var reopened = new DesktopSession(Application.ExecutablePath, scope, startup))
                Assert(reopened.Acquired && reopened.Enabled(), "Quit released the session and preserves the valid login shortcut");

            RejectFrames();
        }

        private void RejectFrames()
        {
            Action<Dictionary<string, object>>[] corruptions = {
                frame => frame["v"] = 1,
                frame => frame["extra"] = true,
                frame => frame.Remove("scopeLabel"),
                frame => frame["state"] = "Unknown",
                frame => frame["revision"] = (int)frame["revision"] - 2,
                frame => frame["diagnosticDirectory"] = @"C:relative",
                frame => ((Dictionary<string, object>)((object[])frame["menu"])[1])["action"] = "execute",
                frame => { var root = (object[])frame["menu"]; root[2] = root[1]; },
                frame => {
                    var root = (object[])frame["menu"];
                    var children = (object[])((Dictionary<string, object>)root[root.Length - 3])["children"];
                    children[2] = root[root.Length - 3];
                }
            };
            foreach (var corrupt in corruptions)
            {
                var output = new StringWriter();
                using (var isolated = new Tray(output, startup, notice => { }, null, null, null))
                {
                    try
                    {
                        isolated.Receive(Sample(Source("Running")));
                        var invalid = Sample(Source("Running"));
                        corrupt(invalid);
                        Rejected(delegate { isolated.Receive(invalid); }, "protocol error");
                        Assert(isolated.Menu.Items.Find("openConsole", true).Length == 0 &&
                            isolated.Menu.Items[0].Text.Contains("protocol error") && output.ToString() == "",
                            "An invalid frame revokes active native commands and reports a local protocol error");
                    }
                    finally { isolated.ExitThread(); }
                }
            }
        }

        public void Dispose() { tray.ExitThread(); tray.Dispose(); }
    }

    private static void Preflight(string root, string[] args)
    {
        var checker = new RuntimePreflight();
        var artifact = Directory.CreateDirectory(Path.Combine(root, "artifact")).FullName;
        var runtime = Directory.CreateDirectory(Path.Combine(root, "runtime")).FullName;
        var fake = Path.Combine(runtime, "bad-runtime.exe");
        File.Copy(typeof(DesktopSessionTest).Assembly.Location, fake);
        var config = Path.Combine(artifact, "node-path.txt");
        var marker = Path.Combine(artifact, "runtime-ran");
        var dependency = Path.Combine(artifact, @"node_modules\@ipab\host-client\dist\index.js");
        foreach (var file in new[] { dependency, Path.Combine(artifact, @"dist\bridge.js"),
            Path.Combine(artifact, "package.json"), Path.Combine(artifact, @"node_modules\@ipab\host-client\package.json"),
            Path.Combine(artifact, @"node_modules\@ipab\host\package.json"),
            Path.Combine(artifact, @"node_modules\@ipab\host\dist\l1-os-service-manager.js") })
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            File.WriteAllText(file, "");
        }
        File.WriteAllText(config, fake + "\n");
        var version = Path.Combine(artifact, "node-version.txt");
        File.WriteAllText(version, "v1.2.3\n");
        foreach (var file in new[] { config, version, dependency, fake })
        {
            var unsafeAcl = File.GetAccessControl(file);
            var unsafeRule = new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null),
                file == fake ? FileSystemRights.Delete : FileSystemRights.WriteData, AccessControlType.Allow);
            unsafeAcl.AddAccessRule(unsafeRule);
            File.SetAccessControl(file, unsafeAcl);
            try { Rejected(delegate { checker.Bridge(artifact, new string[0]); }, "Unsafe tray runtime permissions"); }
            finally
            {
                unsafeAcl.RemoveAccessRuleSpecific(unsafeRule);
                File.SetAccessControl(file, unsafeAcl);
            }
            Assert(!File.Exists(marker), "Untrusted ACL must fail before running the configured executable");
        }
        var unsafeRoot = Directory.GetAccessControl(root);
        var unsafeRootRule = new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null),
            FileSystemRights.DeleteSubdirectoriesAndFiles, AccessControlType.Allow);
        unsafeRoot.AddAccessRule(unsafeRootRule);
        Directory.SetAccessControl(root, unsafeRoot);
        try { Rejected(delegate { checker.Bridge(artifact, new string[0]); }, "Unsafe tray runtime permissions"); }
        finally
        {
            unsafeRoot.RemoveAccessRuleSpecific(unsafeRootRule);
            Directory.SetAccessControl(root, unsafeRoot);
        }
        Assert(!File.Exists(marker), "Ancestor replacement rights must be rejected before execution");
        var options = Environment.GetEnvironmentVariable("NODE_OPTIONS");
        Environment.SetEnvironmentVariable("NODE_OPTIONS", "--require invalid-option");
        try { Rejected(delegate { checker.Bridge(artifact, new string[0]); }, "valid Node version"); }
        finally { Environment.SetEnvironmentVariable("NODE_OPTIONS", options); }
        Assert(File.ReadAllText(marker) == "clean", "The hidden version probe strips NODE_ variables");

        var slow = Path.Combine(runtime, "slow-runtime.exe");
        File.Copy(typeof(DesktopSessionTest).Assembly.Location, slow);
        var clock = Stopwatch.StartNew();
        Rejected(delegate { checker.VerifyNode(slow, artifact, "v1.2.3"); }, "timed out");
        Assert(clock.ElapsedMilliseconds < 10000, "Node version probe must be bounded");

        if (args.Length == 2 || args.Length == 3)
        {
            File.WriteAllText(config, args[0] + "\n");
            Rejected(delegate { checker.Bridge(artifact, new string[0]); }, "Node version mismatch");
            File.WriteAllText(version, args[1] + "\n");
            var start = checker.Bridge(artifact, new string[0]);
            Assert(start.FileName == args[0] && start.CreateNoWindow && !start.UseShellExecute,
                "Verified artifact launches the real exact-version Node without a window or shell");
        }
    }

    private static void Rejected(Action action, string message)
    {
        try { action(); }
        catch (InvalidDataException error) { Assert(error.Message.Contains(message), error.Message); return; }
        catch (UnauthorizedAccessException error) { Assert(error.Message.Contains(message), error.Message); return; }
        catch (IOException error) { Assert(error.Message.Contains(message), error.Message); return; }
        throw new InvalidOperationException("Expected rejection: " + message);
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
}
