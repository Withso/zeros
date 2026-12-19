# Second-account side of the check in README.md. Run as an account other than the host's.
param(
  [Parameter(Mandatory = $true)][string]$Pipe,
  [Parameter(Mandatory = $true)][string]$Endpoint,
  [Parameter(Mandatory = $true)][string]$Out
)
$ErrorActionPreference = 'Stop'
$name = $Pipe -replace '^\\\\\.\\pipe\\', ''
$result = [ordered]@{}

try { [IO.File]::ReadAllText($Endpoint) | Out-Null; $result.endpoint = 'readable' }
catch [UnauthorizedAccessException] { $result.endpoint = 'denied' }
catch { $result.endpoint = 'error: ' + $_.Exception.GetType().Name }

$profileRoot = Split-Path (Split-Path (Split-Path $Endpoint))
try { [IO.Directory]::GetFileSystemEntries($profileRoot) | Out-Null; $result.profile = 'listable' }
catch [UnauthorizedAccessException] { $result.profile = 'denied' }
catch { $result.profile = 'error: ' + $_.Exception.GetType().Name }

$client = [IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeDirection]::InOut)
try { $client.Connect(3000); $result.readWrite = 'connected' }
catch [UnauthorizedAccessException] { $result.readWrite = 'denied' }
catch { $result.readWrite = 'error: ' + $_.Exception.GetType().Name }
finally { $client.Dispose() }

$reader = [IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeDirection]::In)
try {
  $reader.Connect(3000)
  $buffer = New-Object byte[] 64
  $read = $reader.ReadAsync($buffer, 0, $buffer.Length)
  if (-not $read.Wait(20000)) { $result.readOnly = 'still-open' }
  elseif ($read.Result -eq 0) { $result.readOnly = 'closed-empty' }
  else { $result.readOnly = 'received-data' }
}
catch [UnauthorizedAccessException] { $result.readOnly = 'denied' }
catch [AggregateException] { $result.readOnly = 'closed-empty' }
catch { $result.readOnly = 'error: ' + $_.Exception.GetType().Name }
finally { $reader.Dispose() }

try {
  $server = [IO.Pipes.NamedPipeServerStream]::new($name, [IO.Pipes.PipeDirection]::InOut, 254)
  $server.Dispose()
  $result.newInstance = 'created'
}
catch [UnauthorizedAccessException] { $result.newInstance = 'denied' }
catch [IO.IOException] { $result.newInstance = 'denied' }
catch { $result.newInstance = 'error: ' + $_.Exception.GetType().Name }

$result | ConvertTo-Json -Compress | Set-Content -Path $Out -Encoding UTF8
