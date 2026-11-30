import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { runFile } from "./git-exec";

const ALIAS = /^[-A-Za-z0-9.]{1,253}$/;
const MAX_SSH_CONFIG_BYTES = 128 * 1024;

function matchesHost(pattern: string, host: string): boolean {
  let cursor = 0;
  let index = 0;
  let wildcard = -1;
  let retryAt = 0;
  while (index < host.length) {
    if (pattern[cursor] === "*") {
      wildcard = cursor++;
      retryAt = index;
    } else if (pattern[cursor] === "?" || pattern[cursor] === host[index]) {
      index++;
      cursor++;
    } else if (wildcard !== -1) {
      cursor = wildcard + 1;
      index = ++retryAt;
    } else {
      return false;
    }
  }
  return /^\**$/.test(pattern.slice(cursor));
}

function configuredHostName(config: string, host: string): string | null {
  let active = true;
  for (const line of config.split(/\r?\n/)) {
    const option = line.replace(/#.*$/, "").trim().match(/^(\w+)[\s=]+(.+)$/);
    if (!option) continue;
    const [, key, value] = option;
    switch (key.toLowerCase()) {
      case "include":
      case "match":
        // These can change precedence or execute a command. Resolve only the
        // static Host/HostName subset without invoking the SSH client.
        return null;
      case "host": {
        const patterns = value.toLowerCase().replace(/"/g, "").split(/\s+/);
        active = patterns.some(pattern => !pattern.startsWith("!") && matchesHost(pattern, host)) &&
          !patterns.some(pattern => pattern.startsWith("!") && matchesHost(pattern.slice(1), host));
        break;
      }
      case "hostname":
        if (active) return value.replace(/^"|"$/g, "");
        break;
    }
  }
  return null;
}

/** Resolve a static OpenSSH alias for GitHub identity discovery only. Git
 * commands continue to use their configured remote and SSH transport. */
export async function githubSshAliasUrl(remoteUrl: string, repoRoot: string): Promise<string | null> {
  const input = remoteUrl.trim();
  let host: string;
  let repositoryPath: string;
  if (input.startsWith("ssh://")) {
    const url = URL.parse(input);
    if (!url || url.password) return null;
    host = url.hostname;
    repositoryPath = url.pathname.replace(/^\//, "");
  } else {
    const match = /^(?:[^@/:\s]+@)?([^/:\s]+):([^/].*)$/.exec(input);
    if (!match) return null;
    [, host, repositoryPath] = match;
  }
  if (!ALIAS.test(host) || !repositoryPath || process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) return null;
  try {
    const file = await open(path.join(homedir(), ".ssh", "config"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let config: string;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_SSH_CONFIG_BYTES) return null;
      const { bytesRead, buffer } = await file.read({ buffer: Buffer.alloc(info.size + 1) });
      if (bytesRead !== info.size) return null;
      config = buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
    const hostname = configuredHostName(config, host.toLowerCase())?.toLowerCase().replace(/\.$/, "");
    if (hostname !== "github.com" && hostname !== "ssh.github.com" && hostname !== "www.github.com") return null;
    const customSsh = await runFile("git", ["-C", repoRoot, "config", "--get", "--default", "", "core.sshCommand"], {
      timeoutMs: 2000,
    });
    if (customSsh.stdout.trim()) return null;
    return `ssh://git@${hostname}/${repositoryPath}`;
  } catch {
    return null;
  }
}
