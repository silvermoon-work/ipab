using System;
using System.IO;
using System.Threading;

internal static class DesktopSessionTest
{
    [STAThread]
    private static void Main()
    {
        var root = Path.Combine(Path.GetTempPath(), "ipab-tray-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var exe = typeof(DesktopSessionTest).Assembly.Location;
            var scope = Path.Combine(root, "\u5de5\u4f5c\u53f0 with spaces");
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
            Console.WriteLine("Windows desktop session contracts passed");
        }
        finally { Directory.Delete(root, true); }
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
}
