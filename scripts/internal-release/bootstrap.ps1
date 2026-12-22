param([string]$Release, [string]$Issuer)
$ErrorActionPreference = 'Stop'
$work = $null
$problem = 'Supply a loopback release or absolute folder and the trusted issuer public key file.'
$status = 1
try {
  if (!$Release -or !$Issuer -or $args.Count) { throw 'usage' }
  $online = $Release -cmatch '^http://127\.0\.0\.1:[0-9]{1,5}$'
  if (!$online -and $Release -notmatch '^[A-Z]:[\\/]') { throw 'location' }
  $problem = 'Missing Git. Install Git for Windows and retry.'
  $git = (Get-Command git.exe -CommandType Application).Source
  $problem = 'Missing OpenSSH. Install a current Git for Windows or OpenSSH client.'
  $verifier = Join-Path (Split-Path (Split-Path $git)) 'usr\bin\ssh-keygen.exe'
  if (![IO.File]::Exists($verifier)) { $verifier = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh-keygen.exe' }
  if (![IO.File]::Exists($verifier)) { throw 'verifier' }
  $problem = 'Expected an Ed25519 issuer public key.'
  $key = [IO.File]::ReadAllText($Issuer).Trim()
  if ($key -cnotmatch '^ssh-ed25519 ([a-zA-Z0-9+/=]+)( [^\r\n]*)?\z') { throw 'key' }
  $signer = 'zeros ssh-ed25519 ' + $Matches[1]
  $problem = 'Check writable home and free space on a local NTFS drive.'
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($me)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  $folder = [IO.Path]::Combine($env:USERPROFILE, '.install-zeros.' + [Guid]::NewGuid())
  $null = [IO.Directory]::CreateDirectory($folder, $acl)
  $work = $folder
  [IO.File]::WriteAllText("$work\allowed", "$signer`n", [Text.Encoding]::ASCII)
  function Get-ReleaseFile([string]$name, [long]$limit) {
    $response = $null
    $stream = $null
    $dest = $null
    try {
      if ($online) {
        $request = [Net.HttpWebRequest]::Create("$Release/$name")
        $request.Proxy = $null
        $request.AllowAutoRedirect = $false
        $request.Timeout = 30000
        $request.ReadWriteTimeout = 30000
        $response = $request.GetResponse()
        if ([int]$response.StatusCode -ne 200) { throw 'download' }
        $stream = $response.GetResponseStream()
      } else {
        $file = [IO.Path]::Combine($Release, $name)
        if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
        $stream = [IO.File]::OpenRead($file)
      }
      $dest = [IO.File]::Open("$work\$name", 'CreateNew', 'Write', 'None')
      $buffer = [byte[]]::new(65536)
      while (($n = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        if ($dest.Length + $n -gt $limit) { throw 'size' }
        $dest.Write($buffer, 0, $n)
      }
      $dest.Flush($true)
    } finally {
      if ($dest) { $dest.Dispose() }
      if ($stream) { $stream.Dispose() }
      if ($response) { $response.Dispose() }
    }
  }
  $problem = 'Check the release location and free space.'
  Get-ReleaseFile 'index' 16384
  Get-ReleaseFile 'index.sig' 4096
  $problem = 'Check the release signature, issuer and OpenSSH 8.2 or newer.'
  # PowerShell's text pipeline can change the signed line endings.
  $check = [Diagnostics.ProcessStartInfo]::new($verifier, '-Y verify -f allowed -I zeros -n zeros-host-release -s index.sig')
  $check.WorkingDirectory = $work
  $check.UseShellExecute = $false
  $check.RedirectStandardInput = $check.RedirectStandardOutput = $check.RedirectStandardError = $true
  $child = [Diagnostics.Process]::Start($check)
  $index = [IO.File]::ReadAllBytes("$work\index")
  $child.StandardInput.BaseStream.Write($index, 0, $index.Length)
  $child.StandardInput.Close()
  if (!$child.WaitForExit(15000) -or $child.ExitCode -ne 0) { throw 'signature' }
  $problem = 'Expected a release for this Windows architecture.'
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  $platform = @{AMD64='x64'; ARM64='arm64'}[$arch]
  $lines = [IO.File]::ReadAllLines("$work\index")
  if (!$platform -or $lines[0] -cne "zeros-host-v1 win32 $platform") { throw 'platform' }
  $problem = 'Check download integrity, permissions and free space.'
  foreach ($line in ($lines | Select-Object -Skip 1)) {
    if ($line -cnotmatch '^([0-9a-f]{64}) ([1-9][0-9]{0,8}) ([A-Za-z0-9][A-Za-z0-9.-]+)$') { throw 'entry' }
    $hash = $Matches[1]
    $size = [long]$Matches[2]
    $name = $Matches[3]
    if ($size -gt 536870912) { throw 'size' }
    Get-ReleaseFile $name $size
    if (([IO.FileInfo]::new("$work\$name")).Length -ne $size -or
        (Get-FileHash -LiteralPath "$work\$name" -Algorithm SHA256).Hash -ne $hash) { throw 'hash' }
  }
  $problem = 'Check private folder permissions and free space.'
  $run = [Diagnostics.ProcessStartInfo]::new("$work\node.exe", '--no-global-search-paths manager.cjs install-user')
  $run.WorkingDirectory = $work
  $run.UseShellExecute = $false
  $run.RedirectStandardOutput = $run.RedirectStandardError = $true
  $run.StandardOutputEncoding = [Text.Encoding]::UTF8
  foreach ($option in 'NODE_OPTIONS','NODE_PATH','NODE_COMPILE_CACHE') { $run.EnvironmentVariables.Remove($option) }
  $child = [Diagnostics.Process]::Start($run)
  $message = $child.StandardOutput.ReadToEnd().Trim()
  $errorLine = $child.StandardError.ReadToEnd().Trim()
  $child.WaitForExit()
  if ($child.ExitCode -ne 0) {
    if ($errorLine -like 'Installation in progress*') { $problem = $errorLine }
    throw 'installation'
  }
  [Console]::WriteLine($message)
  $status = 0
} catch {
  [Console]::Error.WriteLine("Zeros install failed. $problem")
} finally {
  if ($work) { [IO.Directory]::Delete($work, $true) }
}
exit $status
