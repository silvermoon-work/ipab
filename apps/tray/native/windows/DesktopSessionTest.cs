using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Web.Script.Serialization;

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
