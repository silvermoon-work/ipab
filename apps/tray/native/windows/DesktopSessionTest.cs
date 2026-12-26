using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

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
            Replay(root);
            SlowHostReplay();
            Backpressure(false);
            Backpressure(true);
            ClosedInputOnExit();
            Preflight(root, args);
            Console.WriteLine("Windows desktop session, protocol replay and runtime preflight passed");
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

    private static Dictionary<string, object> Snapshot(int sequence, string state, string diagnostics, string reason)
    {
        return new Dictionary<string, object> {
            { "v", 1 }, { "seq", sequence }, { "kind", "snapshot" }, { "revision", sequence },
            { "scopeLabel", "Replay" }, { "host", state }, { "kernel", "unknown" }, { "running", null },
            { "sampledAt", (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds },
            { "diagnosticDirectory", diagnostics }, { "allowed", new object[] { "diagnostics" } }, { "reason", reason }
        };
    }

    private static void Replay(string root)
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
            Rejected(delegate { new RuntimePreflight().CheckAbsolutePath(junction, true, true); }, "reparse point");
        }
        finally { if (Directory.Exists(junction)) Directory.Delete(junction); }

        var writer = new StringWriter();
        using (var tray = new Tray(writer))
        {
            try
            {
                tray.Receive(Snapshot(1, "off", diagnostics, null));
                tray.InvokeAction("diagnostics");
                tray.Receive(new Dictionary<string, object> {
                    { "v", 1 }, { "seq", 2 }, { "kind", "launch" }, { "id", 1 }, { "target", "directory" }, { "value", other }
                });
                var sent = writer.ToString().Split(new[] { Environment.NewLine }, StringSplitOptions.RemoveEmptyEntries);
                var json = new JavaScriptSerializer();
                Assert(sent.Length == 2 && (string)json.Deserialize<Dictionary<string, object>>(sent[0])["action"] == "diagnostics"
                    && !(bool)json.Deserialize<Dictionary<string, object>>(sent[1])["launched"],
                    "Diagnostics can be requested while Host is off but must reject an unrelated handoff");
                tray.Receive(new Dictionary<string, object> {
                    { "v", 1 }, { "seq", 3 }, { "kind", "reply" }, { "id", 1 }, { "result", "failed" }, { "code", "DISPATCH_FAILED" }
                });
                tray.Receive(Snapshot(4, "fault", diagnostics, "MANAGED_UNAVAILABLE"));
                Assert(tray.ActionResultText.Contains("default browser or file manager") &&
                    tray.StatusDetailText.Contains("host service-status"), "Reply then snapshot retains action feedback separately");
                Rejected(delegate { tray.Receive(Snapshot(5, "off", @"C:relative", null)); }, "");
            }
            finally { tray.ExitThread(); }
        }
    }

    private sealed class StalledWriter : StreamWriter
    {
        internal readonly ManualResetEventSlim Entered = new ManualResetEventSlim();
        internal readonly ManualResetEventSlim Finished = new ManualResetEventSlim();

        internal StalledWriter(Stream output) : base(output) { AutoFlush = true; }

        public override void WriteLine(string line)
        {
            Entered.Set();
            base.WriteLine(line);
            Finished.Set();
        }
    }

    private static void SlowHostReplay()
    {
        using (var tray = new Tray(new StringWriter()))
        using (var tick = new System.Windows.Forms.Timer { Interval = 25 })
        using (var timedOut = new ManualResetEventSlim())
        {
            var clock = Stopwatch.StartNew();
            var host = new Thread(delegate() {
                Thread.Sleep(2500);
                timedOut.Set();
            }) { IsBackground = true };
            var online = Snapshot(1, "online", null, null);
            online["allowed"] = new object[0];
            online["running"] = 4;
            tray.Receive(online);
            long response = 0;
            Exception failure = null;
            tick.Tick += delegate {
                try
                {
                    if (response == 0)
                    {
                        tray.Menu.Show(30, 30);
                        tray.Menu.Close(ToolStripDropDownCloseReason.Keyboard);
                        tray.Menu.Show(30, 30);
                        response = clock.ElapsedMilliseconds;
                        Assert(tray.Menu.Visible && !timedOut.IsSet && response <= 1000,
                            "Native menu responds while awaiting the Host replay");
                    }
                    if (!timedOut.IsSet) return;
                    var fault = Snapshot(2, "fault", null, "timed-out");
                    fault["allowed"] = new object[0];
                    tray.Receive(fault);
                    Assert(tray.Menu.Visible && tray.Menu.Items[1].Text == "Host: Fault" &&
                        tray.Menu.Items[3].Text == "Running services: Unknown", "Deadline result updates the live menu");
                    online["seq"] = 3;
                    online["sampledAt"] = fault["sampledAt"];
                    online["running"] = 8;
                    tray.Receive(online);
                    Assert(tray.Menu.Visible && tray.Menu.Items[3].Text == "Running services: 8",
                        "A fresh Host result recovers the live menu");
                    tray.ExitThread();
                }
                catch (Exception error) { failure = error; tray.ExitThread(); }
            };
            host.Start();
            tick.Start();
            Application.Run(tray);
            host.Join();
            if (failure != null) throw failure;
            Assert(response != 0, "Complete slow Host menu replay");
            Console.WriteLine("Windows slow Host replay: menu open/close/reopen in {0} ms before the 2500 ms timeout",
                response);
        }
    }

    private static void Backpressure(bool exitWhileBlocked)
    {
        using (var pipe = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None, 4096))
        using (var client = new AnonymousPipeClientStream(PipeDirection.In,
            new SafePipeHandle(pipe.ClientSafePipeHandle.DangerousGetHandle(), false)))
        using (var restore = new ManualResetEventSlim())
        {
            var fill = new byte[4096];
            pipe.Write(fill, 0, fill.Length);
            var writer = new StalledWriter(pipe);
            var clock = Stopwatch.StartNew();
            var reader = new Thread(delegate() {
                restore.Wait(12000);
                client.Read(fill, 0, fill.Length);
            }) { IsBackground = true };
            using (var tray = new Tray(writer, background: true))
            using (var tick = new System.Windows.Forms.Timer { Interval = 25 })
            {
                reader.Start();
                try
                {
                    var online = Snapshot(1, "online", null, null);
                    online["running"] = 4;
                    online["allowed"] = new object[0];
                    tray.Receive(online);
                    long started = 0, firstResponse = 0, expired = 0, restored = 0;
                    Exception failure = null;
                    tick.Tick += delegate {
                        try
                        {
                            if (started == 0)
                            {
                                started = clock.ElapsedMilliseconds;
                                tray.Wake();
                                return;
                            }
                            if (firstResponse == 0 && writer.Entered.IsSet)
                            {
                                Assert(!writer.Finished.IsSet, "Windows test requires the pipe write to be blocked");
                                var input = clock.ElapsedMilliseconds;
                                tray.Menu.Show(30, 30);
                                Assert(tray.Menu.Visible, "Native menu opens");
                                tray.Menu.Close(ToolStripDropDownCloseReason.Keyboard);
                                Assert(!tray.Menu.Visible, "Native menu closes on its keyboard path");
                                tray.Menu.Show(30, 30);
                                Assert(tray.Menu.Visible && !writer.Finished.IsSet, "Native menu reopens during backpressure");
                                firstResponse = clock.ElapsedMilliseconds;
                                Assert(firstResponse - input <= 1000 && firstResponse - started <= 1000,
                                    "Menu input exceeded 1 second with refresh blocked");
                                if (exitWhileBlocked)
                                    tray.Menu.Items[tray.Menu.Items.Count - 1].PerformClick();
                            }
                            if (expired == 0 && tray.StatusDetailText == "Local status expired")
                            {
                                expired = clock.ElapsedMilliseconds;
                                Assert(tray.Menu.Visible && tray.Menu.Items[3].Text == "Running services: Unknown" &&
                                    !writer.Finished.IsSet && expired <= 10000, "Expire values while the menu remains open and the pipe blocked");
                                restore.Set();
                            }
                            if (expired != 0 && writer.Finished.IsSet)
                            {
                                var fresh = Snapshot(2, "online", null, null);
                                fresh["running"] = 8;
                                fresh["allowed"] = new object[0];
                                tray.Receive(fresh);
                                restored = clock.ElapsedMilliseconds;
                                Assert(tray.Menu.Visible && tray.Menu.Items[3].Text == "Running services: 8",
                                    "Recovery updates the open native menu");
                                tray.Menu.Items[tray.Menu.Items.Count - 1].PerformClick();
                            }
                            else if (clock.ElapsedMilliseconds > 10500)
                                throw new InvalidOperationException("No native menu expiry/recovery");
                        }
                        catch (Exception error) { failure = error; tray.ExitThread(); }
                    };
                    tick.Start();
                    Application.Run(tray);
                    if (failure != null) throw failure;
                    if (exitWhileBlocked)
                    {
                        Assert(firstResponse != 0 && !writer.Finished.IsSet && clock.ElapsedMilliseconds - started <= 1000,
                            "Menu exit must not wait for the blocked pipe");
                        Console.WriteLine("Windows stalled input: menu exit in {0} ms with write still blocked",
                            clock.ElapsedMilliseconds - started);
                        return;
                    }
                    Assert(firstResponse != 0 && expired != 0 && restored != 0, "Complete native menu timeline");
                    Console.WriteLine("Windows stalled input: menu open/close/reopen {0} ms after wake; expiry {1} ms, recovery {2} ms",
                        firstResponse - started, expired, restored);
                }
                finally
                {
                    tray.ExitThread();
                    restore.Set();
                    reader.Join();
                    Assert(tray.WaitForBridgeWriter(5000), "Bridge writer finishes before the pipe fixture is disposed");
                }
            }
        }
    }

    private static void ClosedInputOnExit()
    {
        using (var pipe = new AnonymousPipeServerStream(PipeDirection.Out))
        using (var tray = new Tray(new StreamWriter(pipe), background: true))
        {
            pipe.Dispose();
            tray.ExitThread();
            Assert(tray.WaitForBridgeWriter(5000), "Bridge writer exits even if the pipe is already closed");
        }
        Console.WriteLine("Windows bridge shutdown: closed input did not escape writer disposal");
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

        if (args.Length == 2)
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
