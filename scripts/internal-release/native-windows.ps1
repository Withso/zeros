param([switch]$DisposableWindows, [string]$SessionDriver)
$ErrorActionPreference = 'Stop'
$report = [ordered]@{ platform = 'windows'; ok = $false; step = 'arguments'; updated = $false; rolledBack = $false; resumed = $false; pressed = $false }
$user = $null
$child = $null
$profile = $null
$id = [guid]::NewGuid().ToString()
$name = 'zeros' + $id.Substring(0,8)
$login = "$env:COMPUTERNAME\$name"

function Wait-Batch([scriptblock]$Check, [int]$Seconds = 120) {
  $until = [DateTime]::UtcNow.AddSeconds($Seconds)
  do {
    if (& $Check) { return }
    Start-Sleep -Seconds 1
  } while ([DateTime]::UtcNow -lt $until)
  throw 'timeout'
}
function Get-Desktop {
  @(Get-Process -Name explorer -IncludeUserName -ErrorAction SilentlyContinue |
    Where-Object { $_.UserName -ieq $login } | Select-Object -ExpandProperty SessionId -Unique)
}
function Invoke-Cycle([string]$Action) {
  # Only the lab's interactive driver can establish a desktop. Keep the new credential in memory.
  $null = & $SessionDriver -Action $Action -Credential $credential
  if ($Action -eq 'SignIn') { Wait-Batch { @(Get-Desktop).Count -eq 1 } }
  else { Wait-Batch { @(Get-Desktop).Count -eq 0 } }
}
function Get-TestFailure {
  $report.exitCode = $null
  $report.lastStep = 'test startup'
  if ($child.HasExited) { $report.exitCode = $child.ExitCode }
  # Only copy trusted labels. The test output may contain account names, paths or session data.
  $steps = Get-Content -LiteralPath "$PSScriptRoot\native-steps.json" -Raw | ConvertFrom-Json
  $reasons = Get-Content -LiteralPath "$PSScriptRoot\native-reasons.json" -Raw | ConvertFrom-Json
  foreach ($stream in @($out, $err)) {
    if (!$stream -or !$stream.Wait(3000)) { continue }
    foreach ($line in $stream.Result -split '\r?\n') {
      if ($line -cmatch '^ZEROS_NATIVE_STEP=([a-z ]{1,40})$' -and $steps -ccontains $Matches[1]) {
        $report.lastStep = $Matches[1]
        if ($report.lastStep -eq 'rollback') { $report.updated = $true }
        if ($report.lastStep -eq 'killed rollback') { $report.rolledBack = $true }
        if ($report.lastStep -eq 'update feed') { $report.resumed = $true }
        if ($report.lastStep -in 'console windows','cleanup') { $report.pressed = $true }
      } elseif ($line -cmatch '^ZEROS_NATIVE_WINDOWS=(\{[\x20-\x7e]{1,200}\})$') {
        $report.windows = $Matches[1] | ConvertFrom-Json
      } elseif ($line -cmatch '^ZEROS_NATIVE_DETAIL=([\x20-\x7e]{1,600})$') {
        # The host's own words, already without the account's name, folders or ids.
        $report.detail = $Matches[1]
      } elseif ($line -cmatch '^ZEROS_NATIVE_REASON=([a-z-]{1,48})$' -and $reasons -ccontains $Matches[1]) {
        $report.reason = $Matches[1]
        return
      }
    }
    if ($stream.Result -cmatch '\b(EACCES|EPERM|EROFS|ENOENT|ENOSPC|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ETIMEDOUT)\b') {
      $report.reason = $Matches[1]
    } elseif (!$report.reason -and $stream.Result -match 'timeout|timed out|deadline') {
      $report.reason = 'timeout'
    } elseif (!$report.reason -and $stream.Result -match 'AssertionError') {
      $report.reason = 'assertion'
    }
  }
}
function Owned-Task {
  Get-ScheduledTask -ErrorAction Stop | Where-Object {
    $_.TaskName -match '^build\.zeros\.host\.[a-f0-9-]{36}$' -and
    $_.Principal.UserId -in @($name, $login, $user.SID.Value)
  }
}
try {
  if (!$DisposableWindows -or !$SessionDriver -or ![IO.Path]::IsPathRooted($SessionDriver) -or
      !(Test-Path -LiteralPath $SessionDriver -PathType Leaf) -or ![Environment]::Is64BitProcess) { throw 'driver' }
  $node = (Get-Command node.exe -CommandType Application).Source
  $root = (Resolve-Path "$PSScriptRoot\..\..").Path
  $test = Join-Path $root 'node_modules\vitest\vitest.mjs'
  if (!(Test-Path -LiteralPath $test)) { throw 'checkout' }
  $report.step = 'standard user'
  $bytes = [byte[]]::new(24)
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $password = ConvertTo-SecureString ('Aa2!' + [Convert]::ToBase64String($bytes)) -AsPlainText -Force
  [Array]::Clear($bytes,0,$bytes.Length)
  $user = New-LocalUser -Name $name -Password $password -AccountExpires (Get-Date).AddHours(2)
  $credential = [PSCredential]::new($login, $password)
  $group = Get-LocalGroup -SID 'S-1-5-32-545'
  if (!(Get-LocalGroupMember $group | Where-Object SID -eq $user.SID)) { Add-LocalGroupMember $group -Member $user }
  if (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object SID -eq $user.SID) { throw 'elevated' }
  $report.step = 'first interactive login'
  Invoke-Cycle 'SignIn'
  $profile = (Get-CimInstance Win32_UserProfile | Where-Object SID -eq $user.SID.Value).LocalPath
  if (!$profile -or $profile -eq $env:USERPROFILE) { throw 'wrong profile' }
  $report.step = 'bootstrap, DPAPI, Relay and terminal'
  $signal = Join-Path $profile ".session-$id"
  $start = [Diagnostics.ProcessStartInfo]::new($node, '"'+$test+'" run --configLoader runner --disableConsoleIntercept --no-color --config scripts/internal-release/native.config.mjs')
  $start.WorkingDirectory = $root
  $start.UseShellExecute = $false
  $start.UserName = $name
  $start.Domain = $env:COMPUTERNAME
  $start.Password = $password
  $start.LoadUserProfile = $true
  $start.RedirectStandardOutput = $start.RedirectStandardError = $true
  $start.EnvironmentVariables.Clear()
  foreach ($key in 'SystemRoot','WINDIR','ComSpec','PATHEXT','ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData','PROCESSOR_ARCHITECTURE','COMPUTERNAME','PATH') {
    $value = [Environment]::GetEnvironmentVariable($key, 'Machine')
    if (!$value) { $value = [Environment]::GetEnvironmentVariable($key) }
    if ($value) { $start.EnvironmentVariables[$key] = $value }
  }
  $start.EnvironmentVariables['PATH'] = (Split-Path $node) + ';' + $start.EnvironmentVariables['PATH']
  $start.EnvironmentVariables['USERPROFILE'] = $profile
  $start.EnvironmentVariables['HOME'] = $profile
  $start.EnvironmentVariables['USERNAME'] = $name
  $start.EnvironmentVariables['USERDOMAIN'] = $env:COMPUTERNAME
  $start.EnvironmentVariables['APPDATA'] = "$profile\AppData\Roaming"
  $start.EnvironmentVariables['LOCALAPPDATA'] = "$profile\AppData\Local"
  $start.EnvironmentVariables['TEMP'] = "$profile\AppData\Local\Temp"
  $start.EnvironmentVariables['TMP'] = $start.EnvironmentVariables['TEMP']
  $start.EnvironmentVariables['TSX_DISABLE_CACHE'] = '1'
  $start.EnvironmentVariables['ZEROS_BATCH_ID'] = $id
  $child = [Diagnostics.Process]::Start($start)
  $out = $child.StandardOutput.ReadToEndAsync()
  $err = $child.StandardError.ReadToEndAsync()
  Wait-Batch { $child.HasExited -or [IO.File]::Exists("$signal.ready") } 720
  if ($child.HasExited) { throw 'test exited' }
  $report.step = 'verify logon task'
  if ($child.SessionId -eq (Get-Desktop)) { throw 'session owner' }
  $task = @(Owned-Task)
  if ($task.Count -ne 1 -or $task[0].TaskName -ne [IO.File]::ReadAllText("$signal.ready")) { throw 'task' }
  $last = ($task[0] | Get-ScheduledTaskInfo).LastRunTime
  $report.bootstrap = $report.terminal = $report.standardUser = $true
  $report.step = 'sign out and back in'
  Invoke-Cycle 'SignOut'
  Invoke-Cycle 'SignIn'
  Wait-Batch { ($task[0] | Get-ScheduledTaskInfo).LastRunTime -gt $last }
  $report.logonTask = $true
  $report.step = 'verify restored host'
  [IO.File]::WriteAllText("$signal.returned", 'yes')
  if (!$child.WaitForExit(1800000) -or $child.ExitCode -ne 0) { throw 'relay' }
  $report.relay = $report.updated = $report.rolledBack = $report.resumed = $report.pressed = $true
  $said = [regex]::Match($err.Result, '(?m)^ZEROS_NATIVE_WINDOWS=(\{[\x20-\x7e]{1,200}\})\r?$')
  if ($said.Success) { $report.windows = $said.Groups[1].Value | ConvertFrom-Json }
  $report.step = 'complete'
  $report.ok = $true
} catch { $report.ok = $false }
finally {
  if ($user) {
    $clean = $true
    try {
      if ($child -and !$child.HasExited) {
        if ($signal) { [IO.File]::WriteAllText("$signal.returned", 'cleanup') }
        if (!$child.WaitForExit(120000)) { $child.Kill(); $clean = $false }
      }
      Get-ScheduledTask -TaskName "build.zeros.windows.$id" -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false
      foreach ($task in @(Owned-Task)) {
        $task | Stop-ScheduledTask
        $task | Unregister-ScheduledTask -Confirm:$false
      }
    } catch { $clean = $false }
    try { if (@(Get-Desktop).Count) { Invoke-Cycle 'SignOut' } } catch { $clean = $false }
    try {
      Wait-Batch { !(Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $user.SID.Value -and $_.Loaded }) }
      Get-CimInstance Win32_UserProfile | Where-Object SID -eq $user.SID.Value | Remove-CimInstance
    } catch { $clean = $false }
    try { Remove-LocalUser -SID $user.SID } catch { $clean = $false }
    $report.cleaned = $clean
    if (!$clean) { $report.ok = $false }
  }
  if (!$report.ok -and $child) {
    try { Get-TestFailure } catch { $report.reason = 'diagnostics unavailable' }
  }
  [Console]::WriteLine(($report | ConvertTo-Json -Compress))
}
if (!$report.ok) { exit 1 }
