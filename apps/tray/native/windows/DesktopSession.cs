using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;

internal sealed class DesktopSession : IDisposable
{
    private readonly string executable, arguments, directory, entry;
    private readonly SecurityIdentifier user;
    private readonly Mutex mutex;

    internal DesktopSession(string exe, string scope, string startupDirectory)
    {
        executable = exe;
        arguments = "--state-dir " + Tray.Quote(scope);
        directory = startupDirectory;
        using (var identity = WindowsIdentity.GetCurrent())
            user = identity.User;
        string key;
        using (var hash = SHA256.Create())
            key = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(scope.ToUpperInvariant())))
                .Replace("-", "").ToLowerInvariant();
        entry = Path.Combine(directory, "IPAB-Tray-" + key + ".lnk");
        var access = new MutexSecurity();
        access.AddAccessRule(new MutexAccessRule(user, MutexRights.FullControl, AccessControlType.Allow));
        bool created;
        mutex = new Mutex(false, "Local\\IPAB-Tray-" + user.Value + "-" + key, out created, access);
        try { Acquired = mutex.WaitOne(0); }
        catch (AbandonedMutexException) { Acquired = true; }
    }

    internal bool Acquired { get; private set; }

    internal bool Enabled()
    {
        CheckDirectory();
        FileAttributes flags;
        try { flags = File.GetAttributes(entry); }
        catch (FileNotFoundException) { return false; }
        if ((flags & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0 ||
            !user.Equals(File.GetAccessControl(entry, AccessControlSections.Owner).GetOwner(typeof(SecurityIdentifier))))
            throw new UnauthorizedAccessException("Unexpected tray startup entry");
        return WithLink(entry, delegate(dynamic link) {
            if (!String.Equals((string)link.TargetPath, executable, StringComparison.OrdinalIgnoreCase) ||
                !String.Equals((string)link.Arguments, arguments, StringComparison.Ordinal))
                throw new UnauthorizedAccessException("Conflicting tray startup entry");
            return true;
        });
    }

    internal bool Toggle()
    {
        if (!Acquired) throw new InvalidOperationException("Tray instance is not owned");
        if (Enabled())
        {
            File.Delete(entry);
            return false;
        }
        var temporary = Path.Combine(directory, ".ipab-tray-" + Guid.NewGuid().ToString("N") + ".lnk");
        try
        {
            WithLink(temporary, delegate(dynamic link) {
                link.TargetPath = executable;
                link.Arguments = arguments;
                link.WorkingDirectory = Path.GetDirectoryName(executable);
                link.Description = "IPAB Tray";
                link.Save();
                return true;
            });
            // An elevated token can default to Administrators rather than the current user's SID.
            var owner = File.GetAccessControl(temporary, AccessControlSections.Owner);
            owner.SetOwner(user);
            File.SetAccessControl(temporary, owner);
            File.Move(temporary, entry);
            return Enabled();
        }
        finally { File.Delete(temporary); }
    }

    private void CheckDirectory()
    {
        if (!Path.IsPathRooted(directory) || !Directory.Exists(directory) ||
            (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Startup directory unavailable");
    }

    private static bool WithLink(string path, Func<dynamic, bool> action)
    {
        var type = Type.GetTypeFromProgID("WScript.Shell", true);
        dynamic shell = Activator.CreateInstance(type);
        try
        {
            dynamic link = shell.CreateShortcut(path);
            try { return action(link); }
            finally { Marshal.FinalReleaseComObject(link); }
        }
        finally { Marshal.FinalReleaseComObject(shell); }
    }

    public void Dispose()
    {
        if (Acquired)
        {
            mutex.ReleaseMutex();
            Acquired = false;
        }
        mutex.Dispose();
    }
}
