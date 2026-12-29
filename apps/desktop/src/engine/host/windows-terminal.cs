// ConPTY helper for a host checkout inside a private host profile on NTFS.
// The separated shell gets a new AppContainer. Only the host's explicit
// account mode inherits the host-supplied terminal environment.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
using P = System.IntPtr;

internal static class WorkspaceTerminal {
    const string Kernel = "kernel32.dll";
    const string Security = "advapi32.dll";
    const string Profile = "userenv.dll";
    [StructLayout(LayoutKind.Sequential)]
    struct Capabilities { public P sid, list; public uint count, reserved; }
    [StructLayout(LayoutKind.Sequential)]
    struct FileInformation { public uint attributes, created, created2, accessed, accessed2, written, written2, volume, sizeHigh, sizeLow, links, indexHigh, indexLow; }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public P process, thread; public uint pid, tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public int cb;
        public P reserved, desktop, title;
        public uint x, y, width, height, charsX, charsY, fill, flags;
        public ushort show, extra;
        public P reserved2, stdin, stdout, stderr, attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr min, max;
        public uint active;
        public UIntPtr affinity;
        public uint priority, scheduling;
        public ulong ro, wo, oo, rb, wb, ob;
        public UIntPtr processMemory, jobMemory, processPeak, jobPeak;
    }
    [DllImport(Profile, CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name, string display, string description, P caps, int count, out P sid);
    [DllImport(Profile, CharSet=CharSet.Unicode)] static extern int DeleteAppContainerProfile(string name);
    [DllImport(Security)] static extern P FreeSid(P sid);
    [DllImport(Security, SetLastError=true)] static extern bool OpenProcessToken(P process, int access, out P token);
    [DllImport(Security, SetLastError=true)] static extern bool GetTokenInformation(P token, int type, P value, int size, out int length);
    [DllImport(Security)] static extern bool EqualSid(P left, P right);
    [DllImport(Kernel, SetLastError=true)] static extern bool CreatePipe(out P read, out P write, P sa, int size);
    [DllImport(Kernel)] static extern int CreatePseudoConsole(int size, P read, P write, int flags, out P console);
    [DllImport(Kernel)] static extern int ResizePseudoConsole(P console, int size);
    [DllImport(Kernel)] static extern void ClosePseudoConsole(P console);
    [DllImport(Kernel, SetLastError=true)] static extern P CreateJobObject(P sa, string name);
    [DllImport(Kernel, SetLastError=true)] static extern bool SetInformationJobObject(P job, int cls, ref Limits limits, int length);
    [DllImport(Kernel, SetLastError=true)] static extern bool InitializeProcThreadAttributeList(P list, int count, int flags, ref P length);
    [DllImport(Kernel, SetLastError=true)] static extern bool UpdateProcThreadAttribute(P list, int flags, P attr, P value, P length, P previous, P returned);
    [DllImport(Kernel)] static extern void DeleteProcThreadAttributeList(P list);
    [DllImport(Kernel, CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcessW(string app, StringBuilder command, P process, P thread, bool inherit, uint flags,
        P env, string cwd, ref Startup startup, out ProcessInfo info);
    [DllImport(Kernel, SetLastError=true)] static extern bool AssignProcessToJobObject(P job, P process);
    [DllImport(Kernel, SetLastError=true)] static extern bool TerminateProcess(P process, uint exitCode);
    [DllImport(Kernel, SetLastError=true)] static extern uint ResumeThread(P thread);
    [DllImport(Kernel)] static extern uint WaitForSingleObject(P handle, uint ms);
    [DllImport(Kernel, CharSet=CharSet.Unicode, SetLastError=true)]
    static extern P FindFirstChangeNotificationW(string path, bool subtree, uint filter);
    [DllImport(Kernel)] static extern bool FindCloseChangeNotification(P handle);
    [DllImport(Kernel)] static extern bool CloseHandle(P handle);
    [DllImport(Kernel, CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string name, int access, int share, P security, int disposition, int flags, P template);
    [DllImport(Kernel, CharSet=CharSet.Unicode, SetLastError=true)]
    static extern int GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, int length, int flags);
    [DllImport(Kernel, SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);
    [DllImport(Security, SetLastError=true)]
    static extern bool GetKernelObjectSecurity(SafeFileHandle file, int information, byte[] descriptor, int length, out int needed);
    [DllImport(Security, SetLastError=true)] static extern bool SetKernelObjectSecurity(SafeFileHandle file, int information, byte[] descriptor);
    [StructLayout(LayoutKind.Sequential)]
    struct Text { public ushort length, maximum; public P buffer; }
    [StructLayout(LayoutKind.Sequential)]
    struct Named { public int length; public P root, name; public uint flags; public P security, quality; }
    [DllImport(Kernel)] static extern bool FreeConsole();
    [DllImport(Kernel, SetLastError=true)] static extern bool AttachConsole(uint pid);
    [DllImport(Kernel, CharSet=CharSet.Unicode, SetLastError=true)] static extern bool AddConsoleAliasW(string name, string text, string program);
    [DllImport("ntdll.dll")] static extern int NtCreateDirectoryObject(out P handle, uint access, ref Named attributes);
    [DllImport("ntdll.dll")] static extern int NtCreateSymbolicLinkObject(out P handle, uint access, ref Named attributes, ref Text target);
    [DllImport("ntdll.dll")] static extern int NtSetInformationProcess(P process, int cls, ref P value, int length);

    static int stage = 0;
    static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static void Close(ref P handle) { if (handle != P.Zero) CloseHandle(handle); handle = P.Zero; }
    static int Size(string x, string y) {
        int cols = Int32.Parse(x), rows = Int32.Parse(y);
        if (cols < 2 || rows < 2 || cols > 500 || rows > 200) throw new InvalidDataException();
        return cols | (rows << 16);
    }
    static void Install(P list, int name, P value, int length) {
        Check(UpdateProcThreadAttribute(list, 0, (P)name, value, (P)length, P.Zero, P.Zero));
    }
    const int DaclInformation = 4;
    const uint Folder = 0x10, Link = 0x400;
    // The entry itself, never what a link names. With `expected`, only when
    // no link on the way moved it elsewhere.
    static SafeFileHandle Open(string path, string expected, out uint attributes, out string final) {
        var file = CreateFileW(path, 0x20000 | 0x40000, 7, P.Zero, 3, 0x02000000 | 0x00200000, P.Zero);
        if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            FileInformation info;
            Check(GetFileInformationByHandle(file, out info));
            var name = new StringBuilder(expected == null ? 32768 : expected.Length + 1);
            int length = GetFinalPathNameByHandleW(file, name, name.Capacity, 0);
            Check(length > 0 && length < name.Capacity);
            final = name.ToString();
            if (expected != null && !String.Equals(final, expected, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
            attributes = info.attributes;
            return file;
        } catch { file.Dispose(); throw; }
    }
    static RawSecurityDescriptor Read(SafeFileHandle file) {
        int needed;
        GetKernelObjectSecurity(file, DaclInformation, null, 0, out needed);
        if (needed <= 0 || needed > 65536) throw new Win32Exception(Marshal.GetLastWin32Error());
        var bytes = new byte[needed];
        Check(GetKernelObjectSecurity(file, DaclInformation, bytes, needed, out needed));
        var descriptor = new RawSecurityDescriptor(bytes, 0);
        if (descriptor.DiscretionaryAcl == null) throw new InvalidDataException();
        return descriptor;
    }
    // Keep automatic inheritance only on entries that already had it.
    static void Write(SafeFileHandle file, RawSecurityDescriptor descriptor) {
        if ((descriptor.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) != 0)
            descriptor.SetFlags(descriptor.ControlFlags | ControlFlags.DiscretionaryAclAutoInheritRequired);
        var bytes = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(bytes, 0);
        Check(SetKernelObjectSecurity(file, DaclInformation, bytes));
    }
    // An explicit entry: a deny first, a grant after the other explicit entries.
    static void Add(RawAcl acl, SecurityIdentifier sid, bool folder, bool deny) {
        int at = 0;
        if (!deny) while (at < acl.Count && (acl[at].AceFlags & AceFlags.Inherited) == 0) at++;
        acl.InsertAce(at, deny
            ? new CommonAce(AceFlags.None, AceQualifier.AccessDenied, (int)FileSystemRights.FullControl, sid, false, null)
            : new CommonAce(folder ? AceFlags.ContainerInherit | AceFlags.ObjectInherit : AceFlags.None,
                AceQualifier.AccessAllowed, (int)(FileSystemRights.Modify | FileSystemRights.Synchronize), sid, false, null));
    }
    // Every entry for `sid`, explicit or inherited from one of its own.
    static bool Remove(RawAcl acl, SecurityIdentifier sid) {
        bool removed = false;
        for (int i = acl.Count - 1; i >= 0; i--) {
            var ace = acl[i] as KnownAce;
            if (ace != null && ace.SecurityIdentifier == sid) { acl.RemoveAce(i); removed = true; }
        }
        return removed;
    }
    static void Grant(SafeFileHandle file, SecurityIdentifier sid, bool folder, bool deny) {
        var descriptor = Read(file);
        Add(descriptor.DiscretionaryAcl, sid, folder, deny);
        Write(file, descriptor);
    }
    static void Revoke(SafeFileHandle file, SecurityIdentifier sid) {
        var descriptor = Read(file);
        if (Remove(descriptor.DiscretionaryAcl, sid)) Write(file, descriptor);
    }
    // Folders before their contents. Cleanup goes on past an entry it cannot
    // change and fails afterwards; setup stops at the first.
    static void Each(string root, bool cleanup, Action<SafeFileHandle, string, uint> visit) {
        Exception failure = null;
        uint attributes;
        string top, seen;
        using (var file = Open(root, null, out attributes, out top)) visit(file, root, attributes);
        var pending = new Stack<Tuple<string, string>>();
        pending.Push(Tuple.Create(root, top));
        while (pending.Count > 0) {
            var folder = pending.Pop();
            try {
                foreach (var entry in new DirectoryInfo(folder.Item1).EnumerateFileSystemInfos()) {
                    try {
                        var final = folder.Item2 + "\\" + entry.Name;
                        using (var file = Open(entry.FullName, final, out attributes, out seen)) {
                            visit(file, entry.FullName, attributes);
                            if ((attributes & (Folder | Link)) == Folder) pending.Push(Tuple.Create(entry.FullName, final));
                        }
                    } catch (Exception error) { if (!cleanup) throw; if (failure == null) failure = error; }
                }
            } catch (Exception error) { if (!cleanup) throw; if (failure == null) failure = error; }
        }
        if (failure != null) throw failure;
    }
    // A sibling shell can move an entry into a folder we already visited.
    // Watch names only, so our own permission edits never trigger a rescan.
    static void StableCleanup(string root, Action sweep) {
        for (int pass = 0; pass < 4; pass++) {
            P changes = FindFirstChangeNotificationW(root, true, 1 | 2);
            if (changes == new P(-1)) {
                var error = new Win32Exception(Marshal.GetLastWin32Error());
                sweep();
                throw error;
            }
            try {
                try { sweep(); }
                catch {
                    if (WaitForSingleObject(changes, 0) == 0) continue;
                    throw;
                }
                uint status = WaitForSingleObject(changes, 0);
                if (status == 258) return;
                Check(status == 0);
            } finally { FindCloseChangeNotification(changes); }
        }
        throw new IOException("Checkout is still changing.");
    }
    // Serialize access changes for one checkout. Remove only this session's package SID.
    static void Access(string root, SecurityIdentifier sid, bool add) {
        uint attributes;
        string top;
        using (Open(root, null, out attributes, out top)) {}
        string key;
        using (var hash = SHA256.Create())
            key = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(top.ToUpperInvariant()))).Replace("-", "");
        var git = Path.Combine(root, ".git");
        using (var turn = new Mutex(false, @"Local\Zeros.Workspace.Access." + key)) {
            try { turn.WaitOne(); } catch (AbandonedMutexException) {}
            try {
                if (!add) {
                    StableCleanup(root, () => Each(root, true, (file, path, found) => Revoke(file, sid)));
                    return;
                }
                Each(root, false, (file, path, found) => {
                    // AppContainer must never reach the Git link, even through an entry inherited later.
                    if (String.Equals(path, git, StringComparison.OrdinalIgnoreCase)) Grant(file, sid, false, true);
                    else if ((found & Link) == 0) Grant(file, sid, (found & Folder) != 0, false);
                });
            } finally { turn.ReleaseMutex(); }
        }
    }
    // cmd asks for the drive's root before it lists or deletes anything, and an AppContainer may not open C:\. So the checkout is also
    // a drive of its own, for this one process: Windows doesn't hand it on to what the process starts, nor shows it to anybody else.
    sealed class Drive : IDisposable {
        public readonly char Letter;
        P folder, link;
        readonly List<P> memory = new List<P>();
        public Drive(P process, string root, SecurityIdentifier package) {
            var free = "WVUTSRQPONMZYXLKJIHGFED".Where(letter => !Directory.GetLogicalDrives().Any(drive => Char.ToUpperInvariant(drive[0]) == letter));
            Letter = free.First();
            try {
                var attributes = Attributes(P.Zero, P.Zero, package, 3);
                Status(NtCreateDirectoryObject(out folder, 0xF000F, ref attributes));
                var name = Words(Letter + ":");
                P named = Keep(Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Text))));
                Marshal.StructureToPtr(name, named, false);
                attributes = Attributes(folder, named, package, 1);
                var target = Words(@"\GLOBAL??\" + root);
                Status(NtCreateSymbolicLinkObject(out link, 0xF0001, ref attributes, ref target));
                P map = folder;
                Status(NtSetInformationProcess(process, 23, ref map, P.Size));
            } catch { Dispose(); throw; }
        }
        P Keep(P at) { memory.Add(at); return at; }
        Text Words(string text) {
            return new Text { length = (ushort)(text.Length * 2), maximum = (ushort)(text.Length * 2 + 2), buffer = Keep(Marshal.StringToHGlobalUni(text)) };
        }
        // This account may do everything with it, the container may only look a name up.
        Named Attributes(P parent, P name, SecurityIdentifier package, int access) {
            var acl = new RawAcl(2, 2);
            acl.InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0xF000F, WindowsIdentity.GetCurrent().User, false, null));
            acl.InsertAce(1, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, access, package, false, null));
            var descriptor = new RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent | ControlFlags.SelfRelative, null, null, null, acl);
            var bytes = new byte[descriptor.BinaryLength];
            descriptor.GetBinaryForm(bytes, 0);
            P security = Keep(Marshal.AllocHGlobal(bytes.Length));
            Marshal.Copy(bytes, 0, security, bytes.Length);
            return new Named { length = Marshal.SizeOf(typeof(Named)), root = parent, name = name, flags = 0x40, security = security };
        }
        static void Status(int status) { if (status < 0) throw new Win32Exception(status); }
        public void Dispose() {
            Close(ref link); Close(ref folder);
            foreach (P at in memory) Marshal.FreeHGlobal(at);
            memory.Clear();
        }
    }
    // The command goes to the same folder on that drive for as long as it runs. The second number cuts the checkout's own path off the
    // current folder. Only inside the checkout: anywhere else the cut names another folder, and `del` would empty that one. `$` is a sign
    // of its own in the line editor. `pushd .` is for the `popd`, which would take a folder of the person's own otherwise.
    static string Line(char letter, string root, string name) {
        return "(if /i \"%CD:~0," + root.Length + "%\"==\"" + root.Replace("$", "$$") + "\" (pushd \"" + letter + ":\\%CD:~" + (root.Length + 1) + "%\")" +
            " else if /i not \"%CD:~0,2%\"==\"" + letter + ":\" pushd .) & " + name + " $* & popd";
    }
    // Names in the shell's line editor. A shell in an AppContainer may not name anything itself, so this program goes to its console for a moment.
    static void Commands(uint shell, char letter, string root) {
        FreeConsole();
        if (!AttachConsole(shell)) return;
        foreach (var name in new[] { "dir", "del", "erase" }) AddConsoleAliasW(name, Line(letter, root, name), "cmd.exe");
        FreeConsole();
    }
    const string Ready = "ZEROS_READY";
    const string Limited = "This terminal is limited to this workspace, without Git and the network.";
    static void Run(string root, int size, bool account) {
        P input = P.Zero, write = P.Zero, output = P.Zero, read = P.Zero, console = P.Zero;
        P job = P.Zero, sid = P.Zero, token = P.Zero, env = P.Zero, cap = P.Zero;
        var name = "Zeros.Workspace." + Guid.NewGuid().ToString("N");
        // Explicit null standard handles keep ConPTY separate from the
        // launcher's private command pipe on Windows Server.
        var startup = new Startup { cb = Marshal.SizeOf(typeof(Startup)), flags = 0x100 };
        var child = new ProcessInfo();
        SecurityIdentifier package = null;
        Drive drive = null;
        string local = null;
        bool attrs = false, granted = false;
        try {
            stage = 1;
            if (!account) {
                // Windows resolves the container from the launcher's local app
                // data. The child receives only its own newly created profile.
                local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (String.IsNullOrEmpty(local)) throw new InvalidDataException();
                Environment.SetEnvironmentVariable("LOCALAPPDATA", local);
                Marshal.ThrowExceptionForHR(CreateAppContainerProfile(name, name, name, P.Zero, 0, out sid));
                package = new SecurityIdentifier(sid);
                stage = 2;
                granted = true;
                Access(root, package, true);
            }
            stage = 3;
            Check(CreatePipe(out input, out write, P.Zero, 0));
            Check(CreatePipe(out read, out output, P.Zero, 0));
            Marshal.ThrowExceptionForHR(CreatePseudoConsole(size, input, output, 0, out console));
            Close(ref input);
            Close(ref output);
            stage = 4;
            job = CreateJobObject(P.Zero, null);
            Check(job != P.Zero);
            var limits = new Limits { flags = 0x2000 | 0x8, active = 32 };
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))));
            P bytes = P.Zero;
            InitializeProcThreadAttributeList(P.Zero, account ? 1 : 2, 0, ref bytes);
            startup.attributes = Marshal.AllocHGlobal(bytes);
            Check(InitializeProcThreadAttributeList(startup.attributes, account ? 1 : 2, 0, ref bytes));
            attrs = true;
            if (!account) {
                var caps = new Capabilities { sid = sid };
                int length = Marshal.SizeOf(caps);
                cap = Marshal.AllocHGlobal(length);
                Marshal.StructureToPtr(caps, cap, false);
                Install(startup.attributes, 0x20009, cap, length);
            }
            Install(startup.attributes, 0x20016, console, P.Size);
            stage = 5;
            string bin = Environment.SystemDirectory;
            string cmd = Path.Combine(bin, "cmd.exe");
            if (!account) {
                // Windows puts the container's own folder behind this account's one, and its Temp in both others.
                string block = "ComSpec=" + cmd + "\0LOCALAPPDATA=" + local + "\0PATH=" + bin +
                    "\0SystemRoot=" + Path.GetDirectoryName(bin) + "\0TEMP=" + local + "\0TMP=" + local + "\0\0";
                env = Marshal.StringToHGlobalUni(block);
            }
            // The window's title shows this line as it is, so the sign is not to be read in it. The shell waits for Enter once it has said
            // it, and clears the screen: Windows paints the whole screen anew at every change of its size. `pause` would drop the key.
            var command = new StringBuilder("cmd.exe /D /Q /K \"set /p ZEROS=" + Ready.Insert(5, "^") + "&ver>nul&" +
                (account ? "cls" : "cls&echo " + Limited) + "\"");
            Check(CreateProcessW(cmd, command, P.Zero, P.Zero, false, 0x80000 | 0x400 | 4, env, root, ref startup, out child));
            stage = 6;
            Check(AssignProcessToJobObject(job, child.process));
            if (!account) {
                Check(OpenProcessToken(child.process, 8, out token));
                int lengthNeeded;
                GetTokenInformation(token, 31, P.Zero, 0, out lengthNeeded);
                Check(lengthNeeded > P.Size && lengthNeeded <= 1024);
                P info = Marshal.AllocHGlobal(lengthNeeded);
                try {
                    int returned;
                    Check(GetTokenInformation(token, 31, info, lengthNeeded, out returned));
                    P actual = Marshal.ReadIntPtr(info);
                    Check(actual != P.Zero && EqualSid(actual, sid));
                } finally { Marshal.FreeHGlobal(info); }
            }
            // Without it these commands stay refused, and everything else works.
            if (!account) try { drive = new Drive(child.process, root, package); } catch (Exception) {}
            stage = 7;
            var source = new FileStream(new SafeFileHandle(read, false), FileAccess.Read);
            var sink = new FileStream(new SafeFileHandle(write, false), FileAccess.Write);
            var to = Console.OpenStandardOutput();
            var from = Console.In;
            var done = new ManualResetEvent(false);
            var reader = new Thread(() => {
                try {
                    var chunk = new byte[4096];
                    var said = new StringBuilder();
                    for (int count; (count = source.Read(chunk, 0, chunk.Length)) > 0;) {
                        if (said != null && said.Append(Encoding.ASCII.GetString(chunk, 0, count)).ToString().Contains(Ready)) {
                            if (drive != null) Commands(child.pid, drive.Letter, root);
                            sink.WriteByte(13);
                            sink.Flush();
                            said = null;
                        }
                        to.Write(chunk, 0, count);
                        to.Flush();
                    }
                } catch (IOException) {}
                finally { done.Set(); }
            }) { IsBackground = true };
            reader.Start();
            var writer = new Thread(() => {
                try {
                    string line;
                    while ((line = from.ReadLine()) != null) {
                        if (line.StartsWith("W ")) {
                            var data = Convert.FromBase64String(line.Substring(2));
                            sink.Write(data, 0, data.Length);
                            sink.Flush();
                        } else {
                            var parts = line.Split(' ');
                            if (parts.Length != 3 || parts[0] != "S") break;
                            Marshal.ThrowExceptionForHR(ResizePseudoConsole(console, Size(parts[1], parts[2])));
                        }
                    }
                } catch (Exception) {} finally { done.Set(); }
            }) { IsBackground = true };
            writer.Start();
            Check(ResumeThread(child.thread) != UInt32.MaxValue);
            while (!done.WaitOne(100) && WaitForSingleObject(child.process, 0) == 258) {}
        } finally {
            if (child.process != P.Zero) TerminateProcess(child.process, 1);
            Close(ref job);
            if (child.process != P.Zero) WaitForSingleObject(child.process, 3000);
            Close(ref token); Close(ref child.process); Close(ref child.thread);
            Close(ref input); Close(ref output); Close(ref write);
            if (console != P.Zero) {
                // Closing ConPTY can wait for the last screen to drain. Wake a paused reader first.
                try { Console.Error.WriteLine("terminal closing"); } catch (IOException) {}
                ClosePseudoConsole(console);
            }
            Close(ref read);
            if (drive != null) drive.Dispose();
            if (attrs) DeleteProcThreadAttributeList(startup.attributes);
            Marshal.FreeHGlobal(startup.attributes); Marshal.FreeHGlobal(env);
            Marshal.FreeHGlobal(cap);
            try {
                if (granted) Access(root, package, false);
            } finally {
                if (sid != P.Zero) { FreeSid(sid); Marshal.ThrowExceptionForHR(DeleteAppContainerProfile(name)); }
            }
        }
    }
    // As the host creates and checks its profile: owned by this account, and
    // one protected, inheritable FullControl rule for this account alone.
    static bool Private(DirectoryInfo folder, SecurityIdentifier me) {
        var acl = folder.GetAccessControl();
        if (!acl.AreAccessRulesProtected || !me.Equals(acl.GetOwner(typeof(SecurityIdentifier)))) return false;
        var rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
        if (rules.Count != 1) return false;
        var rule = (FileSystemAccessRule)rules[0];
        return rule.AccessControlType == AccessControlType.Allow && me.Equals(rule.IdentityReference) &&
            rule.FileSystemRights == FileSystemRights.FullControl && rule.PropagationFlags == PropagationFlags.None &&
            rule.InheritanceFlags == (InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit);
    }
    // What follows the first word of a command line, exactly as it was written.
    static string After(string line) {
        line = line.TrimStart();
        int end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        return end <= 0 ? "" : line.Substring(end).TrimStart();
    }
    // `--script <shell> <arguments>`: a repository's script. Everything it starts ends with this program: once the script is over, and
    // when the host ends this one. Following who started whom isn't enough, since Git's shell lets go of the programs it brings itself.
    static int Script(string shell) {
        string rest = After(After(After(Environment.CommandLine)));
        P job = CreateJobObject(P.Zero, null);
        Check(job != P.Zero);
        var limits = new Limits { flags = 0x2000 };
        Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))));
        Check(AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle));
        using (var script = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(shell, rest) { UseShellExecute = false })) {
            script.WaitForExit();
            return script.ExitCode;
        }
    }
    static int Main(string[] args) {
        try {
            if (args.Length > 1 && args[0] == "--script") return Script(args[1]);
            bool account = args.Length == 4 && args[3] == "--account";
            if ((!account && args.Length != 3) || !Environment.Is64BitProcess) return 2;
            string root = Path.GetFullPath(args[0]);
            if (root != args[0] || root.StartsWith(@"\\") || !File.Exists(Path.Combine(root, ".git"))) return 2;
            var drive = new DriveInfo(Path.GetPathRoot(root));
            if (drive.DriveType != DriveType.Fixed || drive.DriveFormat != "NTFS") return 2;
            if ((File.GetAttributes(Path.Combine(root, ".git")) & FileAttributes.ReparsePoint) != 0) return 2;
            for (var dir = new DirectoryInfo(root); dir != null; dir = dir.Parent)
                if ((dir.Attributes & FileAttributes.ReparsePoint) != 0) return 2;
            // The separated shell changes the checkout's access list. Both modes serve
            // only the host's own checkouts in <profile>\workspaces, never a user's.
            var me = WindowsIdentity.GetCurrent().User;
            DirectoryInfo profile = null;
            for (var dir = new DirectoryInfo(root).Parent; profile == null && dir != null && dir.Parent != null; dir = dir.Parent)
                if (String.Equals(dir.Name, "workspaces", StringComparison.OrdinalIgnoreCase) && Private(dir.Parent, me)) profile = dir.Parent;
            if (profile == null) return 2;
            Run(root, Size(args[1], args[2]), account);
            return 0;
        } catch (Exception error) {
            var win = error as Win32Exception;
            Console.Error.WriteLine("terminal setup {0} ({1:X8})", stage, win == null ? error.HResult : win.NativeErrorCode);
            return 1;
        }
    }
}
