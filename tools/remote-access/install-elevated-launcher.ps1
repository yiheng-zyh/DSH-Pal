#Requires -Version 5.1
<#
  Register (or refresh) the highest-privilege launcher task for DSH.

  WHY: Windows UAC cannot elevate silently at call time -- Start-Process -Verb RunAs
  always shows a prompt, which is impossible to answer when the user is restarting
  the desktop DSH from their phone. A task registered with RunLevel=Highest runs
  with the user's full token when triggered with `schtasks /Run`, so the restart
  helper (normal privilege) can bring DSH back WITH admin rights, no prompt.

  SECURITY NOTE: the task only starts one fixed executable. Triggering it requires
  the same logged-on user, so this grants no more than that user already has.

  Usage (once): right-click -> Run as administrator, or:
    powershell -NoProfile -ExecutionPolicy Bypass -File install-elevated-launcher.ps1
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'DSH-Pal-Launch-Elevated',
  [string]$Exe = 'D:\deepseek harness\DeepSeek Harness.exe'
)

$ErrorActionPreference = 'Stop'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principalCheck = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'This script must run as administrator (right-click -> Run as administrator).'
}
if (-not (Test-Path -LiteralPath $Exe)) {
  throw ('Executable not found: {0}' -f $Exe)
}

$action = New-ScheduledTaskAction -Execute $Exe -WorkingDirectory (Split-Path -Parent $Exe)
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -DontStopOnIdleEnd -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null

$task = Get-ScheduledTask -TaskName $TaskName
Write-Host ('Registered: {0}' -f $TaskName)
Write-Host ('  execute : {0}' -f $action.Execute)
Write-Host ('  workdir : {0}' -f $action.WorkingDirectory)
Write-Host ('  user    : {0}  run level: {1}' -f $task.Principal.UserId, $task.Principal.RunLevel)
Write-Host ''
Write-Host 'After this, remote restarts of an elevated DSH keep admin rights with no UAC prompt.'
