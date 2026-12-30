$ErrorActionPreference = 'Stop'
$peer = Join-Path $PSScriptRoot 'managed-peer-system.ps1'
$probe = Join-Path $PSScriptRoot 'managed-peer-windows.mjs'
$windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$id = [guid]::NewGuid().ToString()
$clientPipe = "ipab-host-$id-a"
$serverPipe = "ipab-host-$id-b"
$tasks = @()
try {
  foreach ($entry in @(@{Mode = 'Client'; Pipe = $serverPipe}, @{Mode = 'Server'; Pipe = $clientPipe})) {
    $task = "IPAB-H2-$id-$($entry.Mode)"
    $arguments = '-NoLogo -NoProfile -NonInteractive -File "{0}" -Mode {1} -Pipe {2} -RunnerSid {3}' -f $peer, $entry.Mode, $entry.Pipe, $sid
    $action = New-ScheduledTaskAction -Execute $windowsPowerShell -Argument $arguments
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 40)
    Register-ScheduledTask -TaskName $task -Action $action -Settings $settings -User 'NT AUTHORITY\SYSTEM' -RunLevel Highest | Out-Null
    $tasks += $task
    Start-ScheduledTask -TaskName $task
  }
  $arguments = '"{0}" {1} {2} {3}' -f $probe, $serverPipe, $clientPipe, $sid
  $child = Start-Process -FilePath (Get-Command node).Source -ArgumentList $arguments -PassThru -NoNewWindow
  if (!$child.WaitForExit(35000)) {
    Stop-Process -Id $child.Id
    throw 'Native different-user IPC fixture timed out.'
  }
  if ($child.ExitCode -ne 0) { throw 'Native different-user IPC denial did not pass.' }
} finally {
  foreach ($task in $tasks) {
    if ((Get-ScheduledTask -TaskName $task).State -eq 'Running') {
      Stop-ScheduledTask -TaskName $task
    }
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
  }
}
