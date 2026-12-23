import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { quoteSetupArgument } from "@zeros/protocol/run-actions";
import { HostDirectoryStore } from "./directory-store";
import { HostRepositoryError, nativePath, storedPath } from "./stored-path";
import { assertWindowsStorage, localWindowsPath } from "./windows-profile";

export function personalHost(db: Database.Database) {
  return new HostDirectoryStore(db).read()?.directory?.machine.kind === "personal";
}

function check(file: string): void {
  try {
    if (!path.isAbsolute(file) || file.length > 4096 || /[%$"\p{Cc}]/u.test(file) ||
        (process.platform === "win32" ? !localWindowsPath(file) : file.includes("\\"))) throw new Error();
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 1024 * 1024 || realpathSync.native(file) !== file) throw new Error();
    if (process.platform === "win32") assertWindowsStorage(path.dirname(file), [file]);
    else if (stat.uid !== process.getuid?.() || (stat.mode & (file.endsWith(".pub") ? 0o022 : 0o077))) throw new Error();
  } catch {
    throw new HostRepositoryError("Choose a private SSH key file owned by this account, or its public file for an agent.");
  }
}

export function selectedCloneKey(db: Database.Database): string | null {
  const file = db.prepare("SELECT file FROM host_clone_key").pluck().get() as string | undefined;
  if (!file) return null;
  const value = nativePath(file);
  check(value);
  return value;
}

export function manageCloneKey(db: Database.Database, now: number, file?: string | null): boolean {
  if (!personalHost(db)) throw new HostRepositoryError("SSH clone keys are only available on an enrolled personal machine.");
  if (file === null) db.prepare("DELETE FROM host_clone_key").run();
  else if (file !== undefined) {
    check(file);
    db.prepare("INSERT OR REPLACE INTO host_clone_key (singleton, file, chosen_at) VALUES (1, ?, ?)").run(storedPath(file), now);
  }
  return !!db.prepare("SELECT 1 FROM host_clone_key").get();
}

export function cloneSshEnvironment(file: string): NodeJS.ProcessEnv {
  const windows = process.platform === "win32";
  const ssh = windows ? path.join(process.env.SystemRoot!, "System32", "OpenSSH", "ssh.exe") : "/usr/bin/ssh";
  const known = path.join(homedir(), ".ssh", "known_hosts");
  if (/[%$"\p{Cc}]/u.test(known)) throw new HostRepositoryError("The host key file cannot be used.");
  const native = (name: string) => windows ? name.replaceAll("\\", "/") : name;
  // Git passes this through a shell. Only the fixed SSH options and the owner's paths go here.
  const command = [native(ssh), "-F", "none", "-oBatchMode=yes", "-oIdentitiesOnly=yes", "-oStrictHostKeyChecking=yes",
    "-oUpdateHostKeys=no", "-oPreferredAuthentications=publickey", "-oForwardAgent=no", "-oClearAllForwardings=yes",
    '-oUserKnownHostsFile="' + native(known) + '"', '-oIdentityFile="' + native(file) + '"'];
  return {
    GIT_SSH_COMMAND: command.map(quoteSetupArgument).join(" "), GIT_SSH_VARIANT: "ssh",
    GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null",
    ...(windows && process.env.ProgramData && { ProgramData: process.env.ProgramData }),
    ...(process.env.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }),
  };
}
