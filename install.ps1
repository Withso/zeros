# Installs Zeros Alpha for this account: irm https://raw.githubusercontent.com/Withso/zeros/main/install.ps1 | iex
# Everything it loads is checked against the key below before anything of it runs. It needs no administrator, changes no
# file of yours and starts nothing. The program lies in .local-zeros-alpha in your user folder.
function Install-Zeros {
  Set-StrictMode -Off
  $ErrorActionPreference = 'Stop'
  $from = 'https://github.com/Withso/zeros/releases/download/zeros-alpha'
  $key = 'AAAAC3NzaC1lZDI1NTE5AAAAIElJ1+pbNxBP3OdQkhPUfgOUSOOcvF/j+Hdfk1JW1One' # gitleaks:allow
  # A second one that counts as well, for the day when the first one has to go. Alpha has none.
  $spare = ''
  $work = $null
  $because = 'Something went wrong.'
  # It runs in the person's own window: `exit` would close that.
  $global:LASTEXITCODE = 1
  try {
    if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { $because = "This computer's administrator only allows signed programs in PowerShell."; throw 'language' }
    $because = 'There is no package yet.'
    if (!$key) { throw 'key' }
    # Named, so that PowerShell doesn't search all its modules for each command: that can take half a minute.
    Import-Module Microsoft.PowerShell.Utility, Microsoft.PowerShell.Management
    $because = 'It runs on Windows 10 (version 1809), Windows 11 and Windows Server 2019, or newer.'
    if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or [Environment]::OSVersion.Version.Build -lt 17763) { throw 'system' }
    $because = 'This processor is not supported.'
    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    # Windows 11 on ARM runs programs for x64 as they are.
    if ($arch -ne 'AMD64' -and !($arch -eq 'ARM64' -and [Environment]::OSVersion.Version.Build -ge 22000)) { throw 'processor' }
    $because = "Windows' Smart App Control is on. It blocks programs that Microsoft doesn't know, and parts of Zeros are such programs. " +
      'You find it in Windows Security, under App & browser control.'
    $control = Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -Name VerifiedAndReputablePolicyState -ErrorAction SilentlyContinue
    if ($control -and $control.VerifiedAndReputablePolicyState -eq 1) { throw 'smart app control' }
    # Git for Windows brings the program that checks signatures. The one that Windows has can be too old for it.
    $because = 'Install Git for Windows first: winget install --id Git.Git --exact'
    $verifier = $null
    $places = @($env:ProgramFiles, $env:ProgramW6432, [IO.Path]::Combine($env:LOCALAPPDATA, 'Programs')) | Where-Object { $_ } | ForEach-Object { [IO.Path]::Combine($_, 'Git\usr\bin\ssh-keygen.exe') }
    foreach ($file in @($places) + [IO.Path]::Combine($env:SystemRoot, 'System32\OpenSSH\ssh-keygen.exe')) {
      if (![IO.File]::Exists($file)) { continue }
      $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($file)
      if ($file -like '*\System32\OpenSSH\*' -and $info.FileMajorPart * 100 + $info.FileMinorPart -lt 802) { continue }
      $verifier = $file
      break
    }
    if (!$verifier) { throw 'verifier' }

    $because = 'Your user folder is full or not writable.'
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner($me)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($me, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))
    $folder = [IO.Path]::Combine($env:USERPROFILE, '.install-zeros.' + [Guid]::NewGuid())
    if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($folder), $acl) } else { $null = [IO.Directory]::CreateDirectory($folder, $acl) }
    $work = $folder

    # Each download may be sent on: what comes is checked against the key, whoever it comes from.
    function Open-ZerosFile([Uri]$address, [int]$hops) {
      if ($address.Scheme -cne 'https') { throw 'address' }
      $request = [Net.WebRequest]::Create($address)
      $request.AllowAutoRedirect = $false
      $request.UserAgent = 'zeros-install'
      $request.Timeout = $request.ReadWriteTimeout = 60000
      $response = $request.GetResponse()
      if ([int]$response.StatusCode -eq 200) { return $response }
      $next = $response.Headers['Location']
      $response.Dispose()
      if (!$next -or $hops -lt 1) { throw 'redirect' }
      Open-ZerosFile ([Uri]::new($address, $next)) ($hops - 1)
    }
    function Save-ZerosFile([string]$name, [string]$to, [long]$limit) {
      foreach ($wait in 1, 4, 0) {
        $response = $null
        $file = $null
        try {
          $response = Open-ZerosFile "$from/$name" 5
          $stream = $response.GetResponseStream()
          $file = [IO.File]::Open([IO.Path]::Combine($work, $to), 'Create', 'Write', 'None')
          $buffer = New-Object byte[] 65536
          while (($n = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            if ($file.Length + $n -gt $limit) { throw 'size' }
            $file.Write($buffer, 0, $n)
          }
          return
        } catch {
          if ($wait -eq 0) { throw }
        } finally {
          if ($file) { $file.Dispose() }
          if ($response) { $response.Dispose() }
        }
        Start-Sleep -Seconds $wait
      }
    }

    [Console]::Error.WriteLine('Loading Zeros Alpha for Windows...')
    $because = 'Its packages could not be loaded. Check the connection and try again.'
    Save-ZerosFile 'zeros-win32-x64' 'list' 32768
    $because = 'Its signature does not match. Nothing was started.'
    # One letter for each byte, so that what was signed stays exactly as it was.
    $latin = [Text.Encoding]::GetEncoding(28591)
    $list = $latin.GetString([IO.File]::ReadAllBytes("$work\list"))
    $at = $list.IndexOf('-----BEGIN SSH SIGNATURE-----', [StringComparison]::Ordinal)
    if ($at -lt 1) { throw 'signature' }
    $index = $list.Substring(0, $at)
    [IO.File]::WriteAllBytes("$work\index", $latin.GetBytes($index))
    [IO.File]::WriteAllBytes("$work\index.sig", $latin.GetBytes($list.Substring($at)))
    [IO.File]::WriteAllBytes("$work\allowed", $latin.GetBytes((-join ($key, $spare | Where-Object { $_ } | ForEach-Object { "zeros ssh-ed25519 $_`n" }))))
    # From the file itself: PowerShell can put a mark of its own before what it hands to another program.
    $check = New-Object Diagnostics.ProcessStartInfo([IO.Path]::Combine($env:SystemRoot, 'System32\cmd.exe'), "/d /s /c `"`"$verifier`" -Y verify -f allowed -I zeros -n zeros-host-release -s index.sig < index >nul 2>nul`"")
    $check.WorkingDirectory = $work
    $check.UseShellExecute = $false
    $check.CreateNoWindow = $true
    $child = [Diagnostics.Process]::Start($check)
    if (!$child.WaitForExit(30000) -or $child.ExitCode -ne 0) { throw 'signature' }

    $lines = $index.TrimEnd("`n").Split("`n")
    $because = 'That package is not for this computer.'
    if ($lines[0] -cne 'zeros-host-v1 win32 x64') { throw 'system' }
    foreach ($line in ($lines | Select-Object -Skip 1)) {
      $because = 'Its list is damaged.'
      if ($line -cnotmatch '^([0-9a-f]{64}) ([1-9][0-9]{0,8}) ([A-Za-z0-9][A-Za-z0-9.-]*)$') { throw 'list' }
      $hash = $Matches[1]
      $size = [long]$Matches[2]
      $name = $Matches[3]
      if ($size -gt 536870912 -or [IO.File]::Exists("$work\$name")) { throw 'list' }
      $because = 'A file could not be loaded. Check the connection and the free space, then try again.'
      Save-ZerosFile $hash $name $size
      $because = 'A file was damaged on the way. Try again.'
      if ((New-Object IO.FileInfo("$work\$name")).Length -ne $size -or (Get-FileHash -LiteralPath "$work\$name" -Algorithm SHA256).Hash -ne $hash) { throw 'file' }
    }
    foreach ($name in 'list', 'index', 'index.sig', 'allowed') { [IO.File]::Delete("$work\$name") }

    # Its Node speaks to this window itself.
    function Start-ZerosNode([string]$arguments, [bool]$quiet) {
      $run = New-Object Diagnostics.ProcessStartInfo("$work\node.exe", "--no-global-search-paths $arguments")
      $run.WorkingDirectory = $work
      $run.UseShellExecute = $false
      $run.RedirectStandardError = $quiet
      foreach ($option in 'NODE_OPTIONS', 'NODE_PATH', 'NODE_COMPILE_CACHE') { $run.EnvironmentVariables.Remove($option) }
      $child = [Diagnostics.Process]::Start($run)
      if ($quiet) { $null = $child.StandardError.ReadToEnd() }
      $child.WaitForExit()
      $child.ExitCode
    }
    $because = 'Its program does not start on this system.'
    if ((Start-ZerosNode '-e "process.dlopen({ exports: {} }, process.cwd() + ''\\sqlite.node'')"' $true) -ne 0) { throw 'program' }
    # From here on it says itself what is wrong.
    $because = $null
    $global:LASTEXITCODE = Start-ZerosNode 'manager.cjs install-user' $false
  } catch {
    if ($because) { [Console]::Error.WriteLine("Zeros wasn't installed. $because") }
  } finally {
    if ($work) { try { [IO.Directory]::Delete($work, $true) } catch { } }
  }
}
Install-Zeros
