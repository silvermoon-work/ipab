using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal static class WindowsHostSupervisor
{
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        internal int cb;
        internal IntPtr reserved, desktop, title;
        internal int x, y, xSize, ySize, xChars, yChars, fill, flags;
        internal short show, reservedBytes;
        internal IntPtr reservedPtr, stdin, stdout, stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        internal StartupInfo startup;
        internal IntPtr attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        internal IntPtr process, thread;
        internal uint pid, tid;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr information, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int type, IntPtr information, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr data, IntPtr size, IntPtr prev, IntPtr returned);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInformation process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll")]
    private static extern uint SetErrorMode(uint mode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int length, out int returned);
    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(int kind, IntPtr data, int length, out int returned);

    private sealed class Manifest
    {
        public string generation { get; set; }
        public string owner { get; set; }
        public string key { get; set; }
        public string[] argv { get; set; }
    }

    private sealed class Intent
    {
        public string generation { get; set; }
        public string desired { get; set; }
        public string pausedSession { get; set; }
        public string startEpoch { get; set; }
    }

    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly string DirectoryPath = AppDomain.CurrentDomain.BaseDirectory;

    private static void Check(bool success, string step)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), step);
    }

    private static string Quote(string arg)
    {
        StringBuilder builder = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') builder.Append('\\', slashes + 1);
            builder.Append('\\', slashes).Append(c);
            slashes = 0;
        }
        return builder.Append('\\', slashes * 2).Append('"').ToString();
    }

    private static string[] Identity()
    {
        using (WindowsIdentity user = WindowsIdentity.GetCurrent())
        {
            string owner = user.User.Value;
            if (owner == "S-1-5-18" || owner == "S-1-5-19" || owner == "S-1-5-20" ||
                new WindowsPrincipal(user).IsInRole(WindowsBuiltInRole.Administrator) ||
                Process.GetCurrentProcess().SessionId == 0)
                throw new InvalidOperationException("Run as a non-elevated interactive workbench user.");

            if (!new WindowsPrincipal(user).IsInRole(new SecurityIdentifier("S-1-5-4")))
                throw new InvalidOperationException("Interactive logon unavailable.");
            IntPtr buffer = Marshal.AllocHGlobal(64);
            try
            {
                int returned;
                Check(GetTokenInformation(user.Token, 10, buffer, 64, out returned), "read authentication LUID");
                long logon = Marshal.ReadInt64(buffer, 8);
                int status = NtQuerySystemInformation(90, buffer, 64, out returned);
                if (status != 0) throw new InvalidOperationException("Boot identifier unavailable: " + status.ToString("X8"));
                byte[] guid = new byte[16];
                Marshal.Copy(buffer, guid, 0, guid.Length);
                return new string[] { owner, new Guid(guid).ToString("N") + "-" + logon.ToString("x16") };
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
    }

    private static void VerifyDirectory(string owner)
    {
        if ((File.GetAttributes(DirectoryPath) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidOperationException("Registration directory is a reparse point.");
        DirectorySecurity acl = Directory.GetAccessControl(DirectoryPath);
        if (acl.GetOwner(typeof(SecurityIdentifier)).Value != owner)
            throw new InvalidOperationException("Registration directory owner changed.");
        bool inheritable = false;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            if (rule.IdentityReference.Value != owner || rule.AccessControlType != AccessControlType.Allow)
                throw new InvalidOperationException("Registration directory DACL is not private.");
            if ((rule.FileSystemRights & FileSystemRights.FullControl) == FileSystemRights.FullControl &&
                rule.InheritanceFlags == (InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit) &&
                rule.PropagationFlags == PropagationFlags.None) inheritable = true;
        }
        if (!inheritable) throw new InvalidOperationException("Registration directory lacks private inheritable access.");
    }

    private static T Read<T>(string name)
    {
        using (FileStream stream = new FileStream(Path.Combine(DirectoryPath, name),
            FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (StreamReader reader = new StreamReader(stream))
            return Json.Deserialize<T>(reader.ReadToEnd());
    }

    private static Intent ReadIntent(Manifest manifest, string session)
    {
        Intent intent = Read<Intent>("intent.json");
        return intent.generation == manifest.generation && intent.desired == "enabled" &&
            intent.pausedSession != session ? intent : null;
    }

    private static void Observe(Manifest manifest, Intent intent, string session, string phase, string code, int attempt, uint exitCode)
    {
        string target = Path.Combine(DirectoryPath, "supervisor.json");
        string temp = Path.Combine(DirectoryPath, "supervisor." + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            using (FileStream file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                byte[] bytes = Encoding.UTF8.GetBytes(Json.Serialize(new
                {
                    generation = manifest.generation, startEpoch = intent.startEpoch,
                    session = session, phase = phase, code = code, attempt = attempt, lastExit = exitCode,
                    pid = Process.GetCurrentProcess().Id, updatedAt = DateTime.UtcNow.ToString("O")
                }));
                file.Write(bytes, 0, bytes.Length);
                file.Flush(true);
            }
            if (File.Exists(target)) File.Replace(temp, target, null);
            else File.Move(temp, target);
        }
        finally { File.Delete(temp); }
    }

    private static ProcessInformation Launch(IntPtr job, string[] args, IntPtr data)
    {
        IntPtr bytes = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
        Check(bytes != IntPtr.Zero, "size attribute list");
        IntPtr list = Marshal.AllocHGlobal(bytes);
        try
        {
            Check(InitializeProcThreadAttributeList(list, 1, 0, ref bytes), "initialize attribute list");
            try
            {
                Marshal.WriteIntPtr(data, job);
                Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x0002000D), data, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "bind Job at process creation");
                StartupInfoEx startup = new StartupInfoEx();
                startup.startup.cb = Marshal.SizeOf(typeof(StartupInfoEx));
                startup.attributes = list;
                StringBuilder command = new StringBuilder(String.Join(" ", Array.ConvertAll(args, Quote)));
                ProcessInformation process;
                Check(CreateProcessW(args[0], command, IntPtr.Zero, IntPtr.Zero, false,
                    0x08080004, IntPtr.Zero, DirectoryPath, ref startup, out process), "CreateProcessW");
                return process;
            }
            finally { DeleteProcThreadAttributeList(list); }
        }
        finally { Marshal.FreeHGlobal(list); }
    }

    private static int Active(IntPtr job, IntPtr data)
    {
        Check(QueryInformationJobObject(job, 1, data, 48, IntPtr.Zero), "query Job accounting");
        return Marshal.ReadInt32(data, 40);
    }

    private static uint RunGeneration(Manifest manifest)
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        Check(job != IntPtr.Zero, "create Job");
        IntPtr data = IntPtr.Zero;
        try
        {
            data = Marshal.AllocHGlobal(144);
            for (int i = 0; i < 144; i += 4) Marshal.WriteInt32(data, i, 0);
            Marshal.WriteInt32(data, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            Check(SetInformationJobObject(job, 9, data, 144), "set kill-on-close");
            ProcessInformation process = Launch(job, manifest.argv, data);
            uint exitCode;
            string claim = Path.Combine(DirectoryPath, "windows-child.txt");
            try
            {
                File.WriteAllText(claim, manifest.generation + ":" + process.pid);
                Check(ResumeThread(process.thread) != UInt32.MaxValue, "resume Job member");
                Check(WaitForSingleObject(process.process, UInt32.MaxValue) == 0, "wait on L1");
                Check(GetExitCodeProcess(process.process, out exitCode), "read L1 exit");
            }
            finally
            {
                CloseHandle(process.thread);
                CloseHandle(process.process);
                File.Delete(claim);
            }
            if (Active(job, data) != 0)
            {
                Check(TerminateJobObject(job, 1), "terminate remaining Job members");
                Stopwatch timer = Stopwatch.StartNew();
                while (Active(job, data) != 0)
                {
                    if (timer.ElapsedMilliseconds >= 9900) throw new TimeoutException("Job did not drain; refusing to restart.");
                    Thread.Sleep(20);
                }
            }
            File.WriteAllText(Path.Combine(DirectoryPath, "job-drained.txt"),
                DateTime.UtcNow.ToString("O") + " pid=" + process.pid + " ActiveProcesses=0");
            return exitCode;
        }
        finally
        {
            CloseHandle(job);
            if (data != IntPtr.Zero) Marshal.FreeHGlobal(data);
        }
    }

    private static int Main(string[] args)
    {
        SetErrorMode(0x8003);
        Manifest manifest = null;
        Intent intent = null;
        string session = null;
        try
        {
            string[] identity = Identity();
            if (args.Length == 1 && args[0] == "--identity")
            {
                Console.WriteLine(identity[0] + " " + identity[1]);
                return 0;
            }
            session = identity[1];
            VerifyDirectory(identity[0]);
            manifest = Read<Manifest>("manifest.json");
            if (args.Length != 1 || args[0] != manifest.key || identity[0] != manifest.owner)
                throw new InvalidOperationException("Registration identity mismatch.");
            FileStream lease;
            try
            {
                lease = new FileStream(Path.Combine(DirectoryPath, "supervisor.lock"),
                    FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException ex)
            {
                if ((ex.HResult & 65535) == 32) return 0;
                throw;
            }
            using (lease)
            {
                Environment.SetEnvironmentVariable("NODE_OPTIONS", null);
                Queue<long> starts = new Queue<long>();
                Stopwatch timer = Stopwatch.StartNew();
                string epoch = null;
                uint exitCode = 0;
                while ((intent = ReadIntent(manifest, session)) != null)
                {
                    if (intent.startEpoch != epoch) { epoch = intent.startEpoch; starts.Clear(); }
                    while (starts.Count != 0 && timer.ElapsedMilliseconds - starts.Peek() >= 120000) starts.Dequeue();
                    if (starts.Count >= 5)
                    {
                        Observe(manifest, intent, session, "failed", "RESTART_LIMIT", starts.Count, exitCode);
                        return 1;
                    }
                    starts.Enqueue(timer.ElapsedMilliseconds);
                    Observe(manifest, intent, session, "starting", "", starts.Count, exitCode);
                    exitCode = RunGeneration(manifest);
                    if (exitCode == 0 || exitCode == 2 || exitCode == 3)
                    {
                        Observe(manifest, intent, session, exitCode == 0 ? "stopped" : "failed",
                            exitCode == 0 ? "" : "START_REJECTED", starts.Count, exitCode);
                        return (int)exitCode;
                    }
                    if (ReadIntent(manifest, session) == null) break;
                    Observe(manifest, intent, session, "recovering", "", starts.Count, exitCode);
                    int delay = Math.Min(30, 5 << (starts.Count - 1)) * 1000;
                    for (int elapsed = 0; elapsed < delay; elapsed += 200)
                    {
                        Thread.Sleep(200);
                        Intent next = ReadIntent(manifest, session);
                        if (next == null || next.startEpoch != epoch) break;
                    }
                }
                return 0;
            }
        }
        catch (Exception ex)
        {
            if (manifest != null && intent != null)
                Observe(manifest, intent, session, "failed", "SUPERVISOR_ERROR", 0, (uint)ex.HResult);
            else if (args.Length == 1 && args[0] == "--identity")
                Console.Error.WriteLine(ex.Message);
            return 1;
        }
    }
}
