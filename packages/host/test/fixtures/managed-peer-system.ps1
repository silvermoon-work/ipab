param(
  [Parameter(Mandatory)][ValidateSet("Client", "Server")][string]$Mode,
  [Parameter(Mandatory)][ValidatePattern("^ipab-host-[a-f0-9-]+$")][string]$Pipe,
  [Parameter(Mandatory)][ValidatePattern("^S-1-[0-9-]+$")][string]$RunnerSid
)

$ErrorActionPreference = 'Stop'
if ([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne 'S-1-5-18') {
  throw 'Foreign pipe process is not running under LocalSystem.'
}
if ($Mode -eq 'Client') {
  $connection = [System.IO.Pipes.NamedPipeClientStream]::new(
    '.', $Pipe, [System.IO.Pipes.PipeDirection]::InOut,
    [System.IO.Pipes.PipeOptions]::None,
    [System.Security.Principal.TokenImpersonationLevel]::Identification
  )
  try {
    $connection.Connect(20000)
    if ($connection.ReadByte() -ne -1) { throw 'Unexpected bytes from test peer.' }
  } finally { $connection.Dispose() }
} else {
  $permissions = [System.IO.Pipes.PipeSecurity]::new()
  $permissions.SetAccessRuleProtection($true, $false)
  foreach ($value in @('S-1-5-18', $RunnerSid)) {
    $identity = [System.Security.Principal.SecurityIdentifier]::new($value)
    $permissions.AddAccessRule([System.IO.Pipes.PipeAccessRule]::new(
      $identity, [System.IO.Pipes.PipeAccessRights]::FullControl,
      [System.Security.AccessControl.AccessControlType]::Allow
    ))
  }
  $server = [System.IO.Pipes.NamedPipeServerStream]::new(
    $Pipe, [System.IO.Pipes.PipeDirection]::InOut, 1,
    [System.IO.Pipes.PipeTransmissionMode]::Byte, [System.IO.Pipes.PipeOptions]::None,
    8192, 8192, $permissions
  )
  try {
    $server.WaitForConnection()
    if ($server.ReadByte() -ne -1) { throw 'Unexpected bytes from test peer.' }
  } finally { $server.Dispose() }
}
