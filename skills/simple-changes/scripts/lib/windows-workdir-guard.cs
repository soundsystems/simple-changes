using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class WindowsWorkRootGuard
{
    // Default ordinary local-admin trust boundary, analogous to uid 0.
    private static readonly string SystemSid = "S-1-5-18";
    private static readonly string AdminSid = "S-1-5-32-544";
    private static readonly string TrustedInstallerSid = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
    private static readonly uint READ_CONTROL = 0x00020000;
    private static readonly uint FILE_READ_ATTRIBUTES = 0x00000080;
    private static readonly uint FILE_LIST_DIRECTORY_OR_READ_DATA = 0x00000001;
    private static readonly uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    private static readonly uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    private static readonly uint FILE_ATTRIBUTE_DIRECTORY = 0x10;
    private static readonly uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
    // DELETE, WRITE_DAC, WRITE_OWNER, GENERIC_ALL, GENERIC_WRITE,
    // FILE_DELETE_CHILD, FILE_WRITE_ATTRIBUTES, FILE_WRITE_EA, FILE_ADD_FILE.
    // FILE_ADD_SUBDIRECTORY alone on an ancestor cannot delete or replace
    // an existing secured child; new children are created with explicit DACL.
    private static readonly uint AncestorDanger = 0x00010000 | 0x00040000 | 0x00080000 | 0x10000000 | 0x40000000 | 0x40 | 0x100 | 0x10 | 0x2;
    // Private workspace: forbid untrusted create-child, read/list, generic read
    // and inherited dangerous rights as well. Traverse/attribute metadata is not
    // treated as reading receipt contents.
    private static readonly uint PrivateDanger = AncestorDanger | 0x4 | 0x1 | 0x8 | 0x80000000;

    [StructLayout(LayoutKind.Sequential)]
    private struct TagInfo { public uint Attributes; public uint ReparseTag; }
    [StructLayout(LayoutKind.Sequential)]
    private struct FileIdInfo { public ulong VolumeSerial; public ulong FileIdLow; public ulong FileIdHigh; }
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes { public int Length; public IntPtr Descriptor; [MarshalAs(UnmanagedType.Bool)] public bool Inherit; }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern uint GetDriveTypeW(string rootPath);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern uint QueryDosDeviceW(string deviceName, StringBuilder targetPath, uint maximumLength);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    [return:MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetVolumeInformationW(string rootPath, IntPtr volumeName, uint volumeNameLength, out uint serial, out uint maxComponent, out uint flags, IntPtr fileSystemName, uint fileSystemNameLength);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    [return:MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int type, out TagInfo info, uint size);
    [DllImport("kernel32.dll", EntryPoint="GetFileInformationByHandleEx", SetLastError=true)]
    [return:MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileId(SafeFileHandle handle, int type, out FileIdInfo info, uint size);
    [DllImport("advapi32.dll", SetLastError=true)]
    private static extern uint GetSecurityInfo(SafeFileHandle handle, int objectType, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", SetLastError=true)]
    private static extern uint GetSecurityDescriptorLength(IntPtr securityDescriptor);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    [return:MarshalAs(UnmanagedType.Bool)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr descriptor, out uint size);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    [return:MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);

    private static Exception NativeError(string operation, string path) {
        return new Win32Exception(Marshal.GetLastWin32Error(), operation + ": " + path);
    }
    private static bool Trusted(string sid, string current, bool privateObject) {
        return sid == current || sid == SystemSid || sid == AdminSid ||
            (!privateObject && sid == TrustedInstallerSid);
    }
    private static string CurrentSid() {
        using (var identity = WindowsIdentity.GetCurrent()) {
            if (identity.User == null) throw new InvalidOperationException("Current Windows token has no user SID.");
            return identity.User.Value;
        }
    }
    private static string[] Components(string input) {
        if (String.IsNullOrEmpty(input) || input.Length < 3 || !Char.IsLetter(input[0]) || input[1] != ':' || input[2] != '\\' ||
            input.IndexOf('/') >= 0 || input.IndexOf(':', 2) >= 0)
            throw new InvalidOperationException("Only absolute ordinary local-drive paths are supported.");
        var parts = input.Substring(3).Split(new char[] {'\\'}, StringSplitOptions.RemoveEmptyEntries);
        var result = new List<string>();
        var path = input.Substring(0, 3);
        // A SUBST drive may expose a subdirectory with unchecked physical
        // parents. Only an ordinary volume device mapping proves this is
        // a real volume root, not a DOS-device alias.
        var device = new StringBuilder(32768);
        if (QueryDosDeviceW(path.Substring(0, 2), device, (uint)device.Capacity) == 0)
            throw NativeError("Cannot inspect drive device mapping", path);
        var mapping = device.ToString().Split(new char[] {'\0'})[0];
        if (!System.Text.RegularExpressions.Regex.IsMatch(mapping, @"^\\Device\\HarddiskVolume[0-9]+$", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            throw new InvalidOperationException("Unsupported or redirected drive root: " + path);
        if (GetDriveTypeW(path) != 3)
            throw new InvalidOperationException("Only fixed local volumes are supported: " + path);
        uint serial, maxComponent, flags;
        if (!GetVolumeInformationW(path, IntPtr.Zero, 0, out serial, out maxComponent, out flags, IntPtr.Zero, 0))
            throw NativeError("Cannot inspect filesystem security capabilities", path);
        if ((flags & 8) == 0)
            throw new InvalidOperationException("Volume lacks persistent ACL support: " + path);
        result.Add(path);
        foreach (var part in parts) {
            if (part == "." || part == ".." || part.EndsWith(".") || part.EndsWith(" ") ||
                part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                System.Text.RegularExpressions.Regex.IsMatch(part, "^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])([.]|$)", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
                throw new InvalidOperationException("Ambiguous path component: " + part);
            path = Path.Combine(path, part);
            result.Add(path);
        }
        return result.ToArray();
    }
    private sealed class MissingComponentException : Win32Exception {
        public MissingComponentException(int code, string path) : base(code, "Cannot open missing component: " + path) { }
    }
    private static SafeFileHandle OpenChecked(string path, string current, bool privateObject,
        bool requireDirectory, bool validateAcl) {
        // No share-delete: prevent replacement of checked path components while
        // the entire chain is open. OPEN_REPARSE_POINT checks link itself.
        SafeFileHandle handle = CreateFileW(path, READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY_OR_READ_DATA, 3, IntPtr.Zero, 3,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (handle.IsInvalid) {
            var code = Marshal.GetLastWin32Error();
            handle.Dispose();
            if (code == 2 || code == 3) throw new MissingComponentException(code, path);
            throw new Win32Exception(code, "Cannot inspect directory handle: " + path);
        }
        try {
            TagInfo tag;
            if (!GetFileInformationByHandleEx(handle, 9, out tag, (uint)Marshal.SizeOf(typeof(TagInfo))))
                throw NativeError("Cannot inspect file attributes", path);
            bool isDirectory = (tag.Attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            if (isDirectory != requireDirectory || (tag.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
                throw new InvalidOperationException("Not an ordinary non-reparse " + (requireDirectory ? "directory: " : "file: ") + path);
            if (!validateAcl) return handle;
            IntPtr owner, group, dacl, sacl, descriptor;
            uint result = GetSecurityInfo(handle, 1, 5, out owner, out group, out dacl, out sacl, out descriptor);
            if (result != 0) throw new Win32Exception((int)result, "Cannot inspect security descriptor: " + path);
            try {
                if (descriptor == IntPtr.Zero || dacl == IntPtr.Zero)
                    throw new InvalidOperationException("Null security descriptor or DACL: " + path);
                uint length = GetSecurityDescriptorLength(descriptor);
                if (length == 0 || length > 65536) throw new InvalidOperationException("Unexpected security descriptor length: " + path);
                var bytes = new byte[(int)length];
                Marshal.Copy(descriptor, bytes, 0, bytes.Length);
                var sd = new RawSecurityDescriptor(bytes, 0);
                ValidateDescriptor(sd, current, privateObject, requireDirectory, path);
            } finally { if (descriptor != IntPtr.Zero) LocalFree(descriptor); }
            return handle;
        } catch { handle.Dispose(); throw; }
    }
    // Sound conservative upper bound: every non-trusted allow ACE is evaluated
    // as if its trustee might match an adversary. Deny ACEs never justify
    // acceptance; unsupported/callback/object ACE forms fail closed.
    private static void ValidateDescriptor(RawSecurityDescriptor descriptor, string current, bool privateObject, bool requireInheritable, string path)
    {
        if (descriptor.Owner == null || (privateObject
                ? descriptor.Owner.Value != current
                : !Trusted(descriptor.Owner.Value, current, false)))
            throw new InvalidOperationException("Directory owner is not trusted: " + path);
        if (descriptor.DiscretionaryAcl == null ||
            (descriptor.ControlFlags & ControlFlags.DiscretionaryAclPresent) == 0)
            throw new InvalidOperationException("Absent or null DACL: " + path);
        bool currentOwnerHasInheritableAccess = false;
        foreach (GenericAce rawAce in descriptor.DiscretionaryAcl)
        {
            var ace = rawAce as CommonAce;
            if (ace == null || ace.IsCallback || (ace.AceQualifier != AceQualifier.AccessAllowed && ace.AceQualifier != AceQualifier.AccessDenied))
                throw new InvalidOperationException("Unsupported ACE type: " + path);
            if (ace.AceQualifier == AceQualifier.AccessDenied) continue;
            if (!privateObject && (ace.AceFlags & AceFlags.InheritOnly) != 0) continue;
            uint mask = unchecked((uint)ace.AccessMask);
            if (ace.SecurityIdentifier.Value == current &&
                (ace.AceFlags & (AceFlags.ObjectInherit | AceFlags.ContainerInherit)) == (AceFlags.ObjectInherit | AceFlags.ContainerInherit) &&
                (ace.AceFlags & (AceFlags.InheritOnly | AceFlags.NoPropagateInherit)) == 0 &&
                ((mask & 0x10000000) != 0 || (mask & 0x001f01ff) == 0x001f01ff))
                currentOwnerHasInheritableAccess = true;
            if (Trusted(ace.SecurityIdentifier.Value, current, privateObject)) continue;
            // A private DACL must also prevent inherited dangerous rights on
            // future receipt files; therefore InheritOnly is not skipped here.
            if ((mask & (privateObject ? PrivateDanger : AncestorDanger)) != 0)
                throw new InvalidOperationException("Untrusted ACL may grant write/replace or private-read rights: " + path);
        }
        if (privateObject && requireInheritable && !currentOwnerHasInheritableAccess)
            throw new InvalidOperationException("Private DACL cannot prove safe inheritance for future child files and directories: " + path);
    }
    private static void CreateSecure(string path, string current, bool requireNew)
    {
        IntPtr descriptor; uint size;
        var sddl = "O:" + current + "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + current + ")";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, out size))
            throw NativeError("Cannot create security descriptor", path);
        try {
            var attr = new SecurityAttributes { Length=Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor=descriptor, Inherit=false };
            if (!CreateDirectoryW(path, ref attr)) {
                var code = Marshal.GetLastWin32Error();
                // Existing object may have raced creation. Verify its exact
                // handle and ACL; never trust path existence or chmod result.
                if (code != 183 || requireNew) throw new Win32Exception(code, "Cannot create private directory: " + path);
            }
        } finally { LocalFree(descriptor); }
    }
    public static void Check(string path, string action)
    {
        if (action != "ancestor" && action != "private" && action != "ensure" && action != "prefix" &&
            action != "file" && action != "create" && action != "identity-prefix" && action != "identity")
            throw new ArgumentException("Unsupported action");
        var chain = Components(path); var current = CurrentSid();
        var handles = new List<SafeFileHandle>();
        try {
            for (int i=0; i<chain.Length; i++) {
                bool last = i == chain.Length - 1;
                if (last && (action == "create" || (action == "ensure" && !Directory.Exists(chain[i]))))
                    CreateSecure(chain[i], current, action == "create");
                bool identities = action == "identity-prefix" || action == "identity";
                bool privateObject = last && (action == "private" || action == "ensure" || action == "create" || action == "file");
                try {
                    var handle = OpenChecked(chain[i], current, privateObject, !(last && action == "file"), !identities);
                    handles.Add(handle);
                    if (identities) {
                        FileIdInfo id;
                        if (!GetFileId(handle, 18, out id, (uint)Marshal.SizeOf(typeof(FileIdInfo))))
                            throw NativeError("Cannot inspect physical directory identity", chain[i]);
                        Console.WriteLine(id.VolumeSerial.ToString("x16") + id.FileIdLow.ToString("x16") + id.FileIdHigh.ToString("x16"));
                    }
                } catch (MissingComponentException) {
                    if (action == "prefix" || action == "identity-prefix") break;
                    throw;
                }
            }
            if (action == "prefix" || action == "identity-prefix" || action == "identity")
                Console.WriteLine("proof " + handles.Count + " " + chain.Length);
        } finally { for (int i=handles.Count-1; i>=0; i--) handles[i].Dispose(); }
    }
    // Test-only diagnostic proves the read-data handle participates in
    // share-access checks. Requests DELETE access; never deletes.
    public static void AssertDeleteShareDenied(string path)
    {
        using (var held = OpenChecked(path, CurrentSid(), true, true, true))
        using (var other = CreateFileW(path, 0x00010000, 7, IntPtr.Zero, 3,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero)) {
            int error = Marshal.GetLastWin32Error();
            if (!other.IsInvalid || error != 32)
                throw new InvalidOperationException("Expected sharing violation for DELETE access while proof handle is open.");
        }
    }
    public static int Main(string[] args)
    {
        if (args.Length != 2) return 2;
        try {
            Check(args[1], args[0]);
            Console.WriteLine("ok");
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 5;
        }
    }
}
