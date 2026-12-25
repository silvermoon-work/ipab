using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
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
        VerifyLink(entry);
        return true;
    }

    private void VerifyLink(string path)
    {
        WithLink(delegate(IShellLinkW link, IPersistFile file) {
            file.Load(path, 0); // STGM_READ
            var target = new StringBuilder(32768);
            var savedArguments = new StringBuilder(32768);
            link.GetPath(target, target.Capacity, IntPtr.Zero, 0);
            link.GetArguments(savedArguments, savedArguments.Capacity);
            if (!String.Equals(target.ToString(), executable, StringComparison.OrdinalIgnoreCase) ||
                !String.Equals(savedArguments.ToString(), arguments, StringComparison.Ordinal))
                throw new UnauthorizedAccessException("Conflicting tray startup entry");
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
            WithLink(delegate(IShellLinkW link, IPersistFile file) {
                link.SetPath(executable);
                link.SetArguments(arguments);
                link.SetWorkingDirectory(Path.GetDirectoryName(executable));
                link.SetDescription("IPAB Tray");
                file.Save(temporary, true);
            });
            // An elevated token can default to Administrators rather than the current user's SID.
            var owner = File.GetAccessControl(temporary, AccessControlSections.Owner);
            owner.SetOwner(user);
            File.SetAccessControl(temporary, owner);
            VerifyLink(temporary);
            File.Move(temporary, entry);
            return true;
        }
        finally { File.Delete(temporary); }
    }

    private void CheckDirectory()
    {
        if (!Path.IsPathRooted(directory) || !Directory.Exists(directory) ||
            (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Startup directory unavailable");
    }

    private static void WithLink(Action<IShellLinkW, IPersistFile> action)
    {
        var link = new ShellLink();
        try { action((IShellLinkW)link, (IPersistFile)link); }
        finally { Marshal.FinalReleaseComObject(link); }
    }

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink { }

    // Use the Unicode interface directly; WScript.Shell can lose characters in the arguments.
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"),
        InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, IntPtr findData, uint flags);
        void GetIDList(out IntPtr idList);
        void SetIDList(IntPtr idList);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder description, int length);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string description);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string path);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int length);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
        void GetHotkey(out short hotkey);
        void SetHotkey(short hotkey);
        void GetShowCmd(out int command);
        void SetShowCmd(int command);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr window, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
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
