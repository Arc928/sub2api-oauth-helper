$ErrorActionPreference = 'Stop'

function Test-Helper {
    param($Client, [string]$Url)

    $response = $null
    try {
        $response = $Client.GetAsync("$Url/api/health").GetAwaiter().GetResult()
        if (-not $response.IsSuccessStatusCode) { return $false }
        $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        if (-not $body.TrimStart().StartsWith('{')) { return $false }
        $health = ConvertFrom-Json -InputObject $body
        return $health.service -is [string] -and $health.service -ceq 'sub2api-oauth-helper' -and $health.ok -is [bool] -and $health.ok
    } catch {
        return $false
    } finally {
        if ($null -ne $response) { $response.Dispose() }
    }
}

$portText = $env:SUB2API_HELPER_PORT
if ([string]::IsNullOrEmpty($portText)) { $portText = '8787' }
$port = 0
if ($portText -notmatch '\A[0-9]+\z' -or -not [int]::TryParse($portText, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
    [Console]::Error.WriteLine('SUB2API_HELPER_PORT 必须是 1 到 65535 之间的整数。')
    exit 1
}

$url = "http://127.0.0.1:$port"
$client = $null
$job = $null
$server = $null
Push-Location -LiteralPath $PSScriptRoot
try {
    Add-Type -AssemblyName System.Net.Http
    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [System.Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(1)

    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
    try {
        $listener.ExclusiveAddressUse = $true
        $listener.Start()
    } catch [System.Net.Sockets.SocketException] {
        if (Test-Helper $client $url) {
            Write-Host "Sub2API OAuth Helper 已在运行，可访问 $url"
            exit 0
        }
        [Console]::Error.WriteLine("端口 $port 已被占用。请停止占用进程，或设置其他端口。")
        [Console]::Error.WriteLine('  PowerShell  $env:SUB2API_HELPER_PORT = "8788"; .\start.ps1')
        [Console]::Error.WriteLine('  CMD         set "SUB2API_HELPER_PORT=8788" && start.bat')
        exit 1
    } finally {
        $listener.Stop()
    }

    $uv = Get-Command uv.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($null -eq $uv) {
        [Console]::Error.WriteLine('找不到 uv。请安装 uv 并将它加入 PATH。')
        exit 1
    }
    # Assign uv to a kill-on-close job before it can start any child process.
    if (-not ('Sub2ApiHelperJob' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class Sub2ApiHelperJob : IDisposable
{
    private const uint KillOnJobClose = 0x2000;
    private const int ExtendedLimitInformation = 9;
    private const uint CreateSuspended = 0x0004;

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        public BasicLimits Basic;
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, ReservedLength;
        public IntPtr ReservedData, StandardInput, StandardOutput, StandardError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, ref JobLimits info, int length);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private readonly SafeFileHandle job;

    public Sub2ApiHelperJob()
    {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job.IsInvalid) throw new Win32Exception();

        var limits = new JobLimits { Basic = new BasicLimits { LimitFlags = KillOnJobClose } };
        if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JobLimits))))
        {
            var error = new Win32Exception();
            job.Dispose();
            throw error;
        }
    }

    public Process Start(string executable, string arguments, string directory)
    {
        var startup = new StartupInfo { Size = (uint)Marshal.SizeOf(typeof(StartupInfo)) };
        var commandLine = new StringBuilder("\"" + executable + "\" " + arguments);
        ProcessInfo native;
        if (!CreateProcess(executable, commandLine, IntPtr.Zero, IntPtr.Zero, true, CreateSuspended,
            IntPtr.Zero, directory, ref startup, out native)) throw new Win32Exception();

        Process process = null;
        try
        {
            if (!AssignProcessToJobObject(job, native.Process)) throw new Win32Exception();
            process = Process.GetProcessById(native.ProcessId);
            // Retain its handle so the exit code remains available even if uv exits immediately.
            if (process.Handle == IntPtr.Zero) throw new InvalidOperationException("Could not retain the uv process handle.");
            if (ResumeThread(native.Thread) == uint.MaxValue) throw new Win32Exception();
            return process;
        }
        catch
        {
            TerminateProcess(native.Process, 1);
            if (process != null) process.Dispose();
            throw;
        }
        finally
        {
            CloseHandle(native.Thread);
            CloseHandle(native.Process);
        }
    }

    public void Dispose() { job.Dispose(); }
}
'@
    }

    $job = [Sub2ApiHelperJob]::new()
    $server = $job.Start($uv.Source, "run --python 3.12 uvicorn app.main:app --host 127.0.0.1 --port $port", $PSScriptRoot)
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    $ready = $false
    while ($timer.Elapsed.TotalSeconds -lt 10 -and -not $server.HasExited) {
        if (Test-Helper $client $url) {
            $ready = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }
    if ($server.HasExited) {
        [Console]::Error.WriteLine("服务启动进程提前退出（退出码 $($server.ExitCode)）。请查看上方日志，检查 uv、Python 3.12 和端口 $port。")
        exit 1
    }
    if (-not $ready) {
        [Console]::Error.WriteLine('服务就绪检查超时。请查看上方日志并重新运行启动脚本。')
        exit 1
    }

    Write-Host "Sub2API OAuth Helper 已启动，可访问 $url"
    try { Start-Process $url -ErrorAction Stop } catch { }
    while (-not $server.WaitForExit(250)) { }
    exit $server.ExitCode
} catch {
    [Console]::Error.WriteLine("启动脚本执行失败。$($_.Exception.Message)")
    exit 1
} finally {
    if ($null -ne $job) { $job.Dispose() }
    if ($null -ne $server) { $server.Dispose() }
    if ($null -ne $client) { $client.Dispose() }
    Pop-Location
}
