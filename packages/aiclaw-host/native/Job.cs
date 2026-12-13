// Compile once on the Windows build host. No compiler or PowerShell at runtime.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;

static class Job {
    const string Kernel = "kernel32.dll";
    const uint KillOnClose = 0x2000, Suspended = 4, NoWindow = 0x08000000;
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr process, thread;
        public uint pid, tid;
    }
    [DllImport(Kernel, CharSet=CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport(Kernel)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int size);
    [DllImport(Kernel)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] info, int size, IntPtr returned);
    [DllImport(Kernel)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport(Kernel)]
    static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport(Kernel, CharSet=CharSet.Unicode)]
    static extern bool CreateProcess(string application, System.Text.StringBuilder command, IntPtr pa, IntPtr ta,
        bool inherit, uint flags, IntPtr environment, string cwd, byte[] startup, out ProcessInfo info);
    [DllImport(Kernel)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport(Kernel)]
    static extern bool TerminateProcess(IntPtr process, uint status);
    [DllImport(Kernel)]
    static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
    [DllImport(Kernel)]
    static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport(Kernel)]
    static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
    [DllImport(Kernel)]
    static extern bool CloseHandle(IntPtr handle);

    static uint Active(IntPtr job) {
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses
        var info = new byte[48];
        if (!QueryInformationJobObject(job, 1, info, info.Length, IntPtr.Zero)) throw new IOException();
        return BitConverter.ToUInt32(info, 40);
    }

    static int Run(IntPtr job, string node, string script) {
        // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION. No breakaway flags.
        var limits = new byte[144];
        BitConverter.GetBytes(KillOnClose).CopyTo(limits, 16);
        if (!SetInformationJobObject(job, 9, limits, limits.Length)) return 1;
        var startup = new byte[104]; // STARTUPINFOW
        BitConverter.GetBytes(startup.Length).CopyTo(startup, 0);
        var command = new System.Text.StringBuilder("\"" + node + "\" --experimental-import-meta-resolve \"" + script + "\"");
        ProcessInfo pi;
        if (!CreateProcess(node, command, IntPtr.Zero, IntPtr.Zero, false, Suspended | NoWindow,
                           IntPtr.Zero, null, startup, out pi)) return 1;
        bool resumed = false;
        try {
            bool member;
            long created, exit, kernel, user;
            if (!AssignProcessToJobObject(job, pi.process) ||
                !IsProcessInJob(pi.process, job, out member) || !member || Active(job) != 1 ||
                !GetProcessTimes(pi.process, out created, out exit, out kernel, out user)) return 1;
            if (ResumeThread(pi.thread) != 1) return 1;
            resumed = true;
            Console.WriteLine("{0} {1}", pi.pid, created);
            // The writer owns the sole input handle. Losing it closes the unnamed Job.
            var monitor = new Thread(() => {
                try {
                    string line;
                    while ((line = Console.ReadLine()) != null) {
                        long request;
                        if (!line.StartsWith("count ", StringComparison.Ordinal) ||
                            !long.TryParse(line.Substring(6), out request)) break;
                        long count;
                        try { count = Active(job); }
                        catch (IOException) { count = -1; }
                        Console.WriteLine("{0} {1}", request, count);
                    }
                } catch (Exception) {}
                Environment.Exit(2);
            });
            monitor.IsBackground = true;
            monitor.Start();
            uint status;
            if (WaitForSingleObject(pi.process, uint.MaxValue) != 0 ||
                !GetExitCodeProcess(pi.process, out status) || status != 0) return 1;
            for (int i = 0; i < 20; i++) {
                if (Active(job) == 0) return 0;
                Thread.Sleep(10);
            }
            return 1;
        } finally {
            if (!resumed) TerminateProcess(pi.process, 1);
            CloseHandle(pi.thread);
            CloseHandle(pi.process);
        }
    }

    static int Main(string[] args) {
        try {
            if (args.Length == 2 && args[0] == "--private") {
                var dir = new DirectoryInfo(args[1]);
                if ((dir.Attributes & FileAttributes.ReparsePoint) != 0) return 1;
                var acl = new DirectorySecurity();
                acl.SetAccessRuleProtection(true, false);
                acl.AddAccessRule(new FileSystemAccessRule(WindowsIdentity.GetCurrent().User,
                    FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
                dir.SetAccessControl(acl);
                return 0;
            }
            if (IntPtr.Size != 8 || args.Length != 2) return 1;
            var job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return 1;
            try { return Run(job, args[0], args[1]); }
            finally { CloseHandle(job); }
        } catch (Exception) { return 1; }
    }
}
