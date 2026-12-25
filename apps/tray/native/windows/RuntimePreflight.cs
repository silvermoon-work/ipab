using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal sealed class RuntimePreflight
{
    private const int ProbeMilliseconds = 3000;
    private const int MaxVersionLength = 128;
    private const uint OwnerAndDacl = 0x5;
    private const int ReplaceOrRetarget = 0x000D0110; // DELETE, WRITE_DAC, WRITE_OWNER, WRITE_ATTRIBUTES, WRITE_EA
    private const int DeleteChild = 0x40;
    private const int WriteContents = 0x6; // WRITE_DATA and APPEND_DATA (or ADD_FILE and ADD_SUBDIRECTORY)
    private const int GenericWrite = 0x40000000;
    private const int GenericAll = 0x10000000;
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly Regex Absolute = new Regex(@"\A[A-Za-z]:\\");
    private static readonly Regex Version = new Regex(@"\Av[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?\z");
    private readonly HashSet<SecurityIdentifier> trusted = new HashSet<SecurityIdentifier> {
        new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
        // Windows servicing authority (NT SERVICE\TrustedInstaller), not a localized account name.
        new SecurityIdentifier("S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464")
    };

    internal RuntimePreflight()
    {
        using (var identity = WindowsIdentity.GetCurrent())
            trusted.Add(identity.User);
    }

    internal ProcessStartInfo Bridge(string root, string[] args)
    {
        root = root.TrimEnd('\\');
        CheckAbsolutePath(root, true, true);
        for (var pending = new Stack<string>(Directory.GetFileSystemEntries(root)); pending.Count != 0;)
        {
            var entry = pending.Pop();
            if (CheckEntry(entry, null, true, false))
                foreach (var child in Directory.GetFileSystemEntries(entry)) pending.Push(child);
        }

        var script = Path.Combine(root, "dist", "bridge.js");
        foreach (var required in new[] { script, Path.Combine(root, "package.json"),
            Path.Combine(root, "node_modules", "@ipab", "host-client", "package.json"),
            Path.Combine(root, @"node_modules\@ipab\host-client\dist\index.js"),
            Path.Combine(root, "node_modules", "@ipab", "host", "package.json"),
            Path.Combine(root, @"node_modules\@ipab\host\dist\l1-os-service-manager.js") })
            if (!File.Exists(required))
                throw new FileNotFoundException("Tray artifact file is missing: " + required);

        var expected = ReadSetting(root, "node-version.txt");
        if (!Version.IsMatch(expected))
            throw new InvalidDataException("Tray node-version.txt does not contain an exact Node version.");
        var node = ReadSetting(root, "node-path.txt");
        if (!IsAbsolutePath(node) || !String.Equals(Path.GetExtension(node), ".exe", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Tray node-path.txt must name an absolute, canonical local Node executable.");

        VerifyNode(node, root, expected);
        return HiddenStart(node, Tray.Quote(script) +
            (args.Length == 0 ? "" : " --state-dir " + Tray.Quote(args[1])), root);
    }

    internal void VerifyNode(string node, string root, string expected)
    {
        var directory = Path.GetDirectoryName(node);
        CheckAbsolutePath(directory, true, true);
        CheckEntry(node, false, true, false);
        foreach (var dll in Directory.EnumerateFiles(directory, "*.dll"))
            CheckEntry(dll, false, true, false);
        var actual = ProbeVersion(node, root);
        if (!String.Equals(expected, actual, StringComparison.Ordinal))
            throw new InvalidDataException("Node version mismatch: the tray requires " + expected + ", but found " + actual + ".");
    }

    internal static ProcessStartInfo HiddenStart(string node, string args, string root)
    {
        var start = new ProcessStartInfo(node, args) {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = root,
            WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        var environment = new List<string>();
        foreach (DictionaryEntry item in start.EnvironmentVariables)
            environment.Add((string)item.Key);
        foreach (var name in environment)
            if (name.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase))
                start.EnvironmentVariables.Remove(name);
        return start;
    }

    internal static bool IsAbsolutePath(string path)
    {
        if (String.IsNullOrEmpty(path) || !Absolute.IsMatch(path) ||
            path.IndexOfAny(new[] { '/', '*', '?', '"', '|', '<', '>' }) >= 0 || path.IndexOf(':', 2) >= 0)
            return false;
        foreach (var ch in path)
            if (Char.IsControl(ch)) return false;
        foreach (var segment in path.Substring(3).Split('\\'))
        {
            if (segment.EndsWith(".", StringComparison.Ordinal) || segment.EndsWith(" ", StringComparison.Ordinal) ||
                Regex.IsMatch(segment, @"\A(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|\z)",
                    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                return false;
        }
        try { return String.Equals(path, Path.GetFullPath(path), StringComparison.Ordinal); }
        catch (ArgumentException) { return false; }
        catch (IOException) { return false; }
        catch (NotSupportedException) { return false; }
    }

    internal void CheckAbsolutePath(string path, bool directory, bool content)
    {
        if (!IsAbsolutePath(path))
            throw new InvalidDataException("Tray runtime path is not a canonical local path: " + path);
        var volume = Path.GetPathRoot(path);
        var drive = new DriveInfo(volume);
        if (drive.DriveType != DriveType.Fixed || (drive.DriveFormat != "NTFS" && drive.DriveFormat != "ReFS"))
            throw new InvalidDataException("Tray runtime path is not on a local ACL-capable volume: " + path);

        var parts = path.Substring(volume.Length).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
        var current = volume;
        CheckEntry(current, true, parts.Length == 0 && content, true);
        for (var index = 0; index < parts.Length; index++)
        {
            current = Path.Combine(current, parts[index]);
            var last = index == parts.Length - 1;
            CheckEntry(current, !last || directory, last && content, false);
        }
    }

    // Read type, owner and DACL from the same non-following handle, without sharing deletion.
    private bool CheckEntry(string path, bool? directory, bool content, bool volumeRoot)
    {
        using (var handle = CreateFile(path, 0x00020080, FileShare.Read, IntPtr.Zero,
            FileMode.Open, 0x02200000, IntPtr.Zero))
        {
            if (handle.IsInvalid) throw InspectFailure(path, Marshal.GetLastWin32Error());
            AttributeTag info;
            if (!GetFileInformationByHandleEx(handle, 9, out info, 8))
                throw InspectFailure(path, Marshal.GetLastWin32Error());
            if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException("Tray runtime must not use a reparse point: " + path);
            var isDirectory = (info.Attributes & FileAttributes.Directory) != 0;
            if (directory.HasValue && directory.Value != isDirectory)
                throw new InvalidDataException("Tray runtime entry has the wrong file type: " + path);

            int length;
            if (!GetKernelObjectSecurity(handle, OwnerAndDacl, null, 0, out length) &&
                Marshal.GetLastWin32Error() != 122)
                throw InspectFailure(path, Marshal.GetLastWin32Error());
            var buffer = new byte[length];
            if (!GetKernelObjectSecurity(handle, OwnerAndDacl, buffer, buffer.Length, out length))
                throw InspectFailure(path, Marshal.GetLastWin32Error());
            var acl = new RawSecurityDescriptor(buffer, 0);
            if (!trusted.Contains(acl.Owner) || acl.DiscretionaryAcl == null)
                throw new UnauthorizedAccessException("Unsafe tray runtime permissions (untrusted owner or missing DACL): " + path);

            var dangerous = ReplaceOrRetarget | (isDirectory ? DeleteChild : 0) | (content ? WriteContents : 0);
            if (volumeRoot) dangerous &= ~0x00010000; // The fixed volume root itself cannot be renamed.
            foreach (GenericAce entry in acl.DiscretionaryAcl)
            {
                if ((entry.AceFlags & AceFlags.InheritOnly) != 0) continue;
                var rule = entry as QualifiedAce;
                if (rule != null && rule.AceQualifier == AceQualifier.AccessDenied) continue;
                // Do not infer effective denial or group membership from another ACE.
                if (rule == null || (!trusted.Contains(rule.SecurityIdentifier) &&
                    (rule.AccessMask & (dangerous | GenericWrite | GenericAll)) != 0))
                    throw new UnauthorizedAccessException("Unsafe tray runtime permissions (another user can modify or replace it): " + path);
            }
            return isDirectory;
        }
    }

    private static IOException InspectFailure(string path, int error)
    {
        return new IOException("Cannot verify tray runtime file or permissions: " + path + " (" +
            new Win32Exception(error).Message + ")");
    }

    private static string ReadSetting(string root, string name)
    {
        try
        {
            using (var reader = new StreamReader(Path.Combine(root, name), Utf8, false))
            {
                var value = ReadBounded(reader, name == "node-path.txt" ? 1024 : MaxVersionLength);
                if (value != null) return value;
            }
        }
        catch (FileNotFoundException) { throw new FileNotFoundException("Tray runtime configuration is missing: " + name); }
        catch (DecoderFallbackException) { }
        throw new InvalidDataException("Invalid tray runtime configuration: " + name);
    }

    private static string ReadBounded(TextReader reader, int limit)
    {
        var buffer = new char[limit + 1];
        var size = reader.ReadBlock(buffer, 0, buffer.Length);
        if (size > limit) return null;
        var value = new string(buffer, 0, size);
        if (value.EndsWith("\r\n", StringComparison.Ordinal)) return value.Substring(0, value.Length - 2);
        if (value.EndsWith("\n", StringComparison.Ordinal)) return value.Substring(0, value.Length - 1);
        return value;
    }

    private static string ProbeVersion(string node, string root)
    {
        var clock = Stopwatch.StartNew();
        Process probe;
        try { probe = Process.Start(HiddenStart(node, "--version", root)); }
        catch (Win32Exception error)
        {
            throw new IOException("Could not run --version on the configured Node executable: " + error.Message, error);
        }
        using (var process = probe)
        {
            if (process == null) throw new IOException("Could not start the configured Node executable.");
            process.StandardInput.Close();
            string output = null, error = null;
            var stdout = Capture(process.StandardOutput, delegate(string value) { output = value; });
            var stderr = Capture(process.StandardError, delegate(string value) { error = value; });
            if (!process.WaitForExit(Remaining(clock)) || !stdout.Join(Remaining(clock)) || !stderr.Join(Remaining(clock)))
            {
                try { process.Kill(); }
                catch (Win32Exception) { }
                catch (InvalidOperationException) { }
                throw new IOException("The configured Node executable timed out during --version.");
            }
            if (process.ExitCode != 0 || output == null || error != "" || !Version.IsMatch(output))
                throw new InvalidDataException("The configured executable did not report a valid Node version.");
            return output;
        }
    }

    private static int Remaining(Stopwatch clock)
    {
        return (int)Math.Max(0, ProbeMilliseconds - clock.ElapsedMilliseconds);
    }

    private static Thread Capture(TextReader reader, Action<string> set)
    {
        var thread = new Thread(delegate() {
            try { using (reader) set(ReadBounded(reader, MaxVersionLength)); }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
        }) { IsBackground = true };
        thread.Start();
        return thread;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AttributeTag
    {
        internal FileAttributes Attributes;
        internal uint ReparseTag;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string name, int access, FileShare share, IntPtr security,
        FileMode mode, int flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, out AttributeTag info, int size);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] descriptor,
        int length, out int needed);
}
