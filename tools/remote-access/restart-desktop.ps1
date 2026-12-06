#requires -version 5.1
<#
  Pal remote restart - Windows helper shipped WITH this repo.
  No third-party plugin is required or consulted.

  Why this file exists: killing the DSH Host/renderer with taskkill while the Electron
  shell is still running makes the shell believe it crashed, so it shows
  "app failed to start / Desktop renderer exited: killed" and the relaunched instance
  can fail because the user-data-dir and web port are still held.
  Measured on a real machine (2026-12-06): suspend the shell first, then close DSH,
  wait for the port to be released, then start the app again with its original arguments.

  Contract with the caller (environment variable + status file only, no packages):
    input $env:PAL_RESTART_SPEC = JSON:
      mainPid           Electron main process (the shell to relaunch)
      hostPid           DSH Host process (owns the web port)
      exe               application executable
      port              web port (0 = do not wait for release)
      relaunchArgs      arguments for the relaunch (usually empty: Electron reuses the profile)
      statusFile        progress file the caller polls
      logFile           append-only log
      startDelayMs      grace before suspending, so the page can show its cover
      hostExitTimeoutSec how long the Host may take to exit on its own
      dryRun            verify only; never suspend, stop or start anything

    status file values (plain text, caller matches by prefix):
      verified          structure checks passed
      suspended         shell frozen (no crash report is produced)
      unsuspended       freezing unavailable (elevated target); the shell is terminated
                        first so it cannot observe the host exit (no crash report either)
      port-free         web port released
      started           application launched again
      failed: <reason>  gave up (may mean nothing was changed)

  ASCII ONLY on purpose: Windows PowerShell 5.1 reads BOM-less scripts in the ANSI code
  page, so a UTF-8 source with non-ASCII text fails to compile silently (already hit once
  in this project).
#>

$ErrorActionPreference = 'Stop'

$spec = $env:PAL_RESTART_SPEC | ConvertFrom-Json
# Never leak our own wiring into the relaunched application.
foreach ($name in @('PAL_RESTART_SPEC', 'ELECTRON_RUN_AS_NODE')) {
  Remove-Item -LiteralPath ('Env:' + $name) -ErrorAction SilentlyContinue
}

$MainPid = [int]$spec.mainPid
$HostPid = [int]$spec.hostPid
$Exe = [string]$spec.exe
$Port = [int]$spec.port
$RelaunchArgs = [string]$spec.relaunchArgs
$StatusFile = [string]$spec.statusFile
$LogFile = [string]$spec.logFile
$StartDelayMs = if ($null -ne $spec.startDelayMs) { [int]$spec.startDelayMs } else { 700 }
$HostExitTimeoutSec = if ($null -ne $spec.hostExitTimeoutSec) { [int]$spec.hostExitTimeoutSec } else { 10 }
$DryRun = [bool]$spec.dryRun
$Utf8 = New-Object System.Text.UTF8Encoding($false)

function Write-Log([string]$Message) {
  try {
    $dir = [System.IO.Path]::GetDirectoryName($LogFile)
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
    $line = '[{0}] [pal-restart {1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff'), $PID, $Message
    [System.IO.File]::AppendAllText($LogFile, $line + [Environment]::NewLine, $Utf8)
  } catch {}
}

function Set-Status([string]$Value) {
  try {
    $tmp = '{0}.{1}.tmp' -f $StatusFile, $PID
    [System.IO.File]::WriteAllText($tmp, $Value, $Utf8)
    Move-Item -LiteralPath $tmp -Destination $StatusFile -Force
  } catch {
    Write-Log ('could not write status "{0}": {1}' -f $Value, $_.Exception.Message)
  }
}

function Get-ProcInfo([int]$Id) {
  return Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = {0}' -f $Id) -ErrorAction SilentlyContinue
}

# Elevated (admin) targets hide ExecutablePath from CIM, but the limited-information
# query still returns the image path -- and it works from a normal-privilege caller.
if (-not ("PalRestart.ProcPath" -as [type])) {
  Add-Type -Namespace PalRestart -Name ProcPath -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr h, int flags, System.Text.StringBuilder sb, ref int size);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);
public static string Of(int pid) {
  IntPtr h = OpenProcess(0x1000, false, pid);
  if (h == IntPtr.Zero) return "";
  try {
    var sb = new System.Text.StringBuilder(1024);
    int n = sb.Capacity;
    if (!QueryFullProcessImageName(h, 0, sb, ref n)) return "";
    return sb.ToString(0, n);
  } finally { CloseHandle(h); }
}
'@
}

function Get-ProcImagePath([int]$Id) {
  $info = Get-ProcInfo $Id
  if ($null -ne $info -and -not [string]::IsNullOrWhiteSpace($info.ExecutablePath)) {
    return [string]$info.ExecutablePath
  }
  return [PalRestart.ProcPath]::Of($Id)
}

# Stop-Process (the .NET Process.Kill path) requests extra access that an elevated
# target denies to a normal-privilege caller (PROCESS_QUERY_INFORMATION -> access
# denied). PROCESS_TERMINATE alone is allowed for same-user targets, so use the
# native call first and only fall back to Stop-Process.
function Stop-ProcHard([int]$Id) {
  $rc = [PalRestart.Native]::Kill($Id)
  if ($rc -eq 'TERMINATED') { return $true }
  Write-Log ('native terminate({0}) returned {1}; falling back to Stop-Process' -f $Id, $rc)
  Stop-Process -Id $Id -Force -ErrorAction SilentlyContinue
  return ($null -eq (Get-Process -Id $Id -ErrorAction SilentlyContinue))
}

# Relaunch an elevated DSH through the pre-registered highest-privilege task.
# UAC cannot elevate silently at call time, but a task registered with
# RunLevel=Highest runs with the user's full token when triggered via
# `schtasks /Run` -- no prompt, from a normal-privilege caller.
function Start-ViaElevatedTask([string]$ExePath) {
  $taskName = 'DSH-Pal-Launch-Elevated'
  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($null -eq $task) { return $false }
  $action = @($task.Actions)[0]
  if ($null -eq $action -or -not (Test-SamePath $action.Execute $ExePath)) {
    Write-Log ('elevated task points to "{0}", not "{1}"; skipping' -f $action.Execute, $ExePath)
    return $false
  }
  schtasks.exe /Run /TN $taskName | Out-Null
  return ($LASTEXITCODE -eq 0)
}

function Test-SamePath([string]$A, [string]$B) {
  if ([string]::IsNullOrWhiteSpace($A) -or [string]::IsNullOrWhiteSpace($B)) { return $false }
  return [string]::Equals([System.IO.Path]::GetFullPath($A), [System.IO.Path]::GetFullPath($B), [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-PortListening([int]$P) {
  # The listener table answers immediately; a connect probe to a closed loopback port
  # takes about two seconds on Windows before it is refused.
  try {
    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    return @($listeners | Where-Object { $_.Port -eq $P }).Count -gt 0
  } catch {
    return $false
  }
}

function Wait-ProcessGone([int]$Id, [int]$TimeoutMs) {
  $proc = Get-Process -Id $Id -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return $true }
  try { return $proc.WaitForExit($TimeoutMs) } catch { return ($null -eq (Get-Process -Id $Id -ErrorAction SilentlyContinue)) }
}

# ---------------------------------------------------------------- 1. verify (abort before touching anything)
try {
  Write-Log ('start: main={0} host={1} exe="{2}" port={3} dryRun={4}' -f $MainPid, $HostPid, $Exe, $Port, $DryRun)
  $main = Get-ProcInfo $MainPid
  if ($null -eq $main) { throw ('main process {0} is not running' -f $MainPid) }
  $mainExe = Get-ProcImagePath $MainPid
  if ([string]::IsNullOrWhiteSpace($Exe)) { $Exe = $mainExe }
  if ([string]::IsNullOrWhiteSpace($mainExe) -or -not (Test-SamePath $mainExe $Exe)) { throw ('process {0} runs "{1}", not "{2}"' -f $MainPid, $mainExe, $Exe) }
  $hostInfo = Get-ProcInfo $HostPid
  if ($null -eq $hostInfo) { throw ('host process {0} is not running' -f $HostPid) }
  if ([int]$hostInfo.ParentProcessId -ne $MainPid) { throw ('host {0} has parent {1}, not {2}' -f $HostPid, $hostInfo.ParentProcessId, $MainPid) }
  # Children by parent relation: works for elevated targets where CIM hides
  # ExecutablePath. All direct children of the shell belong to the DSH tree.
  $sameExeChildren = @(Get-CimInstance -ClassName Win32_Process -Filter ('ParentProcessId = {0}' -f $MainPid) -ErrorAction SilentlyContinue |
    Where-Object { [int]$_.ProcessId -ne $HostPid } |
    ForEach-Object { [int]$_.ProcessId })
  Write-Log ('verified: args=[{0}] shell children [{1}]' -f $RelaunchArgs, ($sameExeChildren -join ','))

  Add-Type -Namespace PalRestart -Name Native -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr handle, uint code);
[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr handle);
[DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr handle);
public static string Kill(int pid) {
  IntPtr h = OpenProcess(0x0001, false, pid);
  if (h == IntPtr.Zero) return "OPEN_DENIED err=" + System.Runtime.InteropServices.Marshal.GetLastWin32Error();
  try {
    return TerminateProcess(h, 1) ? "TERMINATED" : "TERMINATE_FAILED err=" + System.Runtime.InteropServices.Marshal.GetLastWin32Error();
  } finally { CloseHandle(h); }
}
'@
} catch {
  $reason = $_.Exception.Message
  Write-Log ('abort before any change: {0}' -f $reason)
  Set-Status ('failed: ' + $reason)
  exit 2
}

if ($DryRun) {
  Write-Log 'dry run: verification passed; nothing was suspended, stopped or started'
  Set-Status 'dryrun-ok'
  exit 0
}

Set-Status 'verified'

# ---------------------------------------------------------------- 2. suspend -> close -> free port -> relaunch
try {
  $wasElevated = $false
  Start-Sleep -Milliseconds $StartDelayMs

  # 2.1 Freeze the shell so it never observes the Host leaving: no crash dialog, no report.
  $suspended = $false
  $handle = [PalRestart.Native]::OpenProcess(0x0800, $false, $MainPid) # PROCESS_SUSPEND_RESUME
  if ($handle -ne [IntPtr]::Zero) {
    $rc = [PalRestart.Native]::NtSuspendProcess($handle)
    [void][PalRestart.Native]::CloseHandle($handle)
    $suspended = ($rc -eq 0)
    Write-Log ('NtSuspendProcess({0}) -> 0x{1:X8}' -f $MainPid, $rc)
  } else {
    Write-Log ('OpenProcess({0}) failed with Win32 error {1}' -f $MainPid, [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  if ($suspended) {
    Set-Status 'suspended'
  } else {
    # Elevated targets deny PROCESS_SUSPEND_RESUME to normal-privilege callers but
    # still allow PROCESS_TERMINATE. Kill the shell FIRST -- the crash dialog needs
    # a living shell to observe the host leaving, so it can never appear that way.
    $wasElevated = $true
    Write-Log 'freeze unavailable; killing the shell first so it cannot observe the host exiting'
    [void](Stop-ProcHard $MainPid)
    if (-not (Wait-ProcessGone $MainPid 8000)) {
      throw ('could not terminate the shell (pid {0}); aborting before touching the host' -f $MainPid)
    }
    Write-Log 'main exited before host shutdown'
    Set-Status 'unsuspended'
  }

  # 2.2 Close the Host (nobody is watching while the shell is frozen).
  if (Wait-ProcessGone $HostPid ($HostExitTimeoutSec * 1000)) {
    Write-Log 'host exited'
  } else {
    Write-Log ('host still running after {0}s; terminating it' -f $HostExitTimeoutSec)
    [void](Stop-ProcHard $HostPid)
    [void](Wait-ProcessGone $HostPid 5000)
  }

  # 2.3 End the frozen shell and any same-exe leftovers.
  [void](Stop-ProcHard $MainPid)
  if (Wait-ProcessGone $MainPid 10000) { Write-Log 'main exited' } else {
    throw ('could not terminate the shell (pid {0}); aborting before relaunch' -f $MainPid)
  }
  foreach ($childPid in $sameExeChildren) {
    if (-not (Wait-ProcessGone $childPid 4000)) {
      Write-Log ('terminating leftover shell child {0}' -f $childPid)
      [void](Stop-ProcHard $childPid)
    }
  }

  # 2.4 Wait for the port: starting earlier makes the new instance fail on a busy
  #     user-data-dir / port, which is what produced "app failed to start".
  if ($Port -gt 0) {
    $deadline = (Get-Date).AddSeconds(20)
    while ((Test-PortListening $Port) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 250 }
    if (Test-PortListening $Port) { Write-Log ('port {0} is still in use; starting anyway' -f $Port) } else { Write-Log ('port {0} is free' -f $Port) }
  }
  Set-Status 'port-free'

  # 2.5 Relaunch with the original arguments (one retry; exit code 0 means an
  #     intentional hand-off, so it is not retried).
  #     Elevated target: start through the pre-registered highest-privilege task
  #     so the new instance keeps admin rights with no UAC prompt.
  $viaTask = $false
  if ($wasElevated) {
    $viaTask = Start-ViaElevatedTask $Exe
    if ($viaTask) { Write-Log 'relaunch requested via elevated scheduled task' }
    else { Write-Log 'elevated launcher task unavailable; falling back to a normal-privilege start' }
  }
  if ($viaTask) {
    Start-Sleep -Seconds 4
  } else {
    $startArgs = @{ FilePath = $Exe; WorkingDirectory = [System.IO.Path]::GetDirectoryName($Exe); PassThru = $true }
    if (-not [string]::IsNullOrWhiteSpace($RelaunchArgs)) { $startArgs.ArgumentList = $RelaunchArgs }
    $started = $null
    for ($attempt = 1; $attempt -le 2; $attempt++) {
      $started = Start-Process @startArgs
      Write-Log ('started "{0}" as pid {1} (attempt {2})' -f $Exe, $started.Id, $attempt)
      Start-Sleep -Seconds 3
      if (-not $started.HasExited) { break }
      Write-Log ('pid {0} exited early with code {1}' -f $started.Id, $started.ExitCode)
      if ($started.ExitCode -eq 0) { break }
      Start-Sleep -Seconds 2
    }
  }
  Set-Status 'started'
  Write-Log 'restart complete'
  Remove-Item -LiteralPath $StatusFile -ErrorAction SilentlyContinue
} catch {
  Write-Log ('restart failed: {0}' -f $_.Exception.Message)
  Set-Status ('failed: ' + $_.Exception.Message)
  # Never leave a frozen shell behind: resume it if it is still there.
  try {
    $h = [PalRestart.Native]::OpenProcess(0x0800, $false, $MainPid)
    if ($h -ne [IntPtr]::Zero) { [void][PalRestart.Native]::NtResumeProcess($h); [void][PalRestart.Native]::CloseHandle($h) }
  } catch {}
  exit 3
}
exit 0
