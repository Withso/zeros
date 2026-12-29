import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";

// Windows chmod, uid and mode bits do not describe the access list. The
// headless host accepts only a pre-created, private folder on local NTFS.
export function localWindowsPath(file: string): boolean {
  return /^[a-z]:\\/i.test(file) && file.slice(3).split("\\").every(part =>
    part.length > 0 && !/[. ]$/.test(part) && !/[<>:"/|?*]/.test(part) &&
    !Array.from(part).some(c => c.charCodeAt(0) < 32) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

// None of PowerShell's own commands before their module is named: to find one it can search all modules, which took 20 seconds
// for each check on a new Windows installation. A path has no line break in it (localWindowsPath).
const base = String.raw`
$ErrorActionPreference = 'Stop'
$lines = [Console]::In.ReadToEnd().Split([char]10)
$root = $lines[0]
$paths = @(for ($i = 1; $i -lt $lines.Length; $i++) { $lines[$i] })
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw 'unsupported drive' }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$parent = [IO.Directory]::GetParent($root)
while ($null -ne $parent) {
  if (!$parent.Exists -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'indirect parent' }
  $parent = $parent.Parent
}
`;

const create = String.raw`
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($me)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
$temp = $paths[0]
$null = [IO.Directory]::CreateDirectory($temp, $acl)
try { [IO.Directory]::Move($temp, $root) }
catch { [IO.Directory]::Delete($temp, $false); throw }
`;

const inspect = String.raw`
foreach ($item in (@($root) + $paths)) {
  $attributes = [IO.File]::GetAttributes($item)
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'indirect entry' }
  $directory = $attributes -band [IO.FileAttributes]::Directory
  if ($directory) { $acl = [IO.Directory]::GetAccessControl($item) }
  else { $acl = [IO.File]::GetAccessControl($item) }
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($item -eq $root) {
    if (!$directory -or !$acl.AreAccessRulesProtected -or $owner -ne $me.Value) { throw 'unowned root' }
  } elseif ($owner -ne $me.Value -and $owner -ne 'S-1-5-32-544') {
    # Children created with an elevated token can be owned by BUILTIN\Administrators.
    throw 'unowned child'
  }
  $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
  if ($rules.Count -ne 1) { throw 'unexpected ACL' }
  $rule = $rules[0]
  if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -ne $me.Value -or
      $rule.FileSystemRights -ne 'FullControl' -or $rule.PropagationFlags -ne 'None') { throw 'not private' }
  if ($directory -and [int]$rule.InheritanceFlags -ne 3) { throw 'children not protected' }
}
`;

// Node cannot fsync a directory on Windows. Move only within the checked
// private directory, with MOVEFILE_WRITE_THROUGH and without replacing a file.
const publish = String.raw`
Import-Module Microsoft.PowerShell.Utility
Add-Type -Namespace Zeros -Name Publish -MemberDefinition '
  [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
  public static extern bool MoveFileEx(string from, string to, int flags);
'
if (![Zeros.Publish]::MoveFileEx($paths[0], $paths[1], 8)) { throw 'failed to publish' }
`;

type Action = typeof inspect | typeof create | typeof publish;

function command(action: Action, root: string, paths: string[]) {
  const system = process.env.SystemRoot;
  if (process.platform !== "win32" || !system || !/^[a-z]:\\Windows$/i.test(system) ||
      ![root, ...paths].every(localWindowsPath)) throw new Error("Unsupported Windows host location.");
  const bin = path.join(system, "System32");
  const shell = path.join(bin, "WindowsPowerShell", "v1.0");
  const temp = action === publish ? root : bin;
  // Fixed program and script. Paths arrive solely as data on stdin.
  return {
    file: path.join(shell, "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command",
      "[Console]::InputEncoding = [Text.Encoding]::UTF8\n" + base + action + "\n[Console]::Write('OK')"],
    options: {
      env: { SystemRoot: system, WINDIR: system, PATH: bin, PSModulePath: path.join(shell, "Modules"), TEMP: temp, TMP: temp },
      cwd: bin, windowsHide: true, timeout: 60_000, maxBuffer: 4096, encoding: "utf8" as const,
    },
    input: [root, ...paths].join("\n"),
  };
}

const refused = () => new Error("Windows could not verify or provision private host storage.");

function run(action: Action, root: string, paths: string[]) {
  const { file, args, options, input } = command(action, root, paths);
  try {
    if (execFileSync(file, args, { ...options, input, stdio: ["pipe", "pipe", "pipe"] }).trim() === "OK") return;
  } catch { /* Never expose shell diagnostics or profile contents. */ }
  throw refused();
}

// Recheck on every launch without blocking the host on PowerShell.
export async function inspectWindowsStorage(root: string, children: string[], signal?: AbortSignal): Promise<void> {
  const { file, args, options, input } = command(inspect, root, children);
  const output = await new Promise<string | null>(resolve => {
    const child = execFile(file, args, { ...options, signal }, (error, stdout) => resolve(error ? null : stdout));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
  if (output?.trim() !== "OK") throw refused();
}

export function createPrivateWindowsProfile(root: string): void {
  run(create, root, [path.join(path.dirname(root), ".host-" + randomUUID())]);
  assertWindowsStorage(root, []);
}

/**
 * What identifies a checked entry: its volume serial and file ID, its
 * creation time, and its change time, which NTFS moves when the entry's
 * access list or attributes change (and, for a folder, its entries). `null`
 * when it cannot be read or has no file ID, so it is checked every time.
 */
function storageIdentity(file: string): string | null {
  try {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.ino) return null;
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs].join(":");
  } catch { return null; }
}

/** Keep an interruptible inspection valid only for that folder and file, unchanged through the private read. */
export async function inspectWindowsFile(root: string, file: string, signal: AbortSignal, inspect = inspectWindowsStorage) {
  const folder = storageIdentity(root), child = storageIdentity(file);
  if (!folder || !child) throw refused();
  await inspect(root, [file], signal);
  return (dir: string, children: string[]) => {
    if (signal.aborted || dir !== root || children.length !== 1 || children[0] !== file ||
        storageIdentity(root) !== folder || storageIdentity(file) !== child) throw refused();
  };
}

/** Bounds what one process remembers; past it, everything is checked again. */
const VERIFIED_LIMIT = 4096;

export interface WindowsStorageCheck {
  /** Runs the PowerShell inspection for `root` and `children`; throws when they are not private. */
  inspect(root: string, children: string[]): void;
  identity(file: string): string | null;
}

/**
 * The storage check with what it verified kept for the process's lifetime.
 * Every check starts PowerShell, which takes seconds on a busy machine, so
 * an entry is inspected again only once its identity changed: replaced,
 * recreated or given another access list. Only a passed check is kept, and
 * only when the identity was the same before and after it.
 */
export function windowsStorageCheck(check: WindowsStorageCheck): (root: string, children: string[]) => void {
  const verified = new Map<string, string>();
  return (root, children) => {
    // The root and a child pass different rules, so each is remembered in its role.
    const key = (role: string, file: string) => role + "\0" + file.toLowerCase();
    const rootKey = key("root", root), rootBefore = check.identity(root);
    const pending = children.map(file => ({ file, key: key("child", file), before: check.identity(file) }))
      .filter(entry => entry.before === null || verified.get(entry.key) !== entry.before);
    if (rootBefore !== null && verified.get(rootKey) === rootBefore && !pending.length) return;
    // The inspection always covers the root, its parents and its drive.
    check.inspect(root, pending.map(entry => entry.file));
    if (verified.size > VERIFIED_LIMIT) verified.clear();
    for (const entry of [{ key: rootKey, file: root, before: rootBefore }, ...pending]) {
      const after = check.identity(entry.file);
      if (after !== null && after === entry.before) verified.set(entry.key, after);
      else verified.delete(entry.key);
    }
  };
}

const checkStorage = windowsStorageCheck({ inspect: (root, children) => run(inspect, root, children), identity: storageIdentity });

export function assertWindowsStorage(root: string, children: string[]): void {
  checkStorage(root, children);
}

export function publishWindowsLedger(temporary: string, file: string): void {
  if (path.dirname(temporary) !== path.dirname(file)) throw new Error("Invalid host ledger destination.");
  run(publish, path.dirname(file), [temporary, file]);
}
