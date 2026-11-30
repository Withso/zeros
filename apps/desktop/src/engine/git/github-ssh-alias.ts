import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { glob } from "tinyglobby";
import { runFile } from "./git-exec";

const ALIAS = /^[-A-Za-z0-9._]{1,253}$/;
const MAX_SSH_CONFIG_BYTES = 128 * 1024;
const MAX_SSH_CONFIG_STEPS = 128;
const MAX_INCLUDE_DEPTH = 16;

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

async function readConfig(filename: string, budget: { bytes: number; steps: number }): Promise<string> {
  if (--budget.steps < 0) throw new Error("SSH config limit exceeded");
  let resolved: string;
  try {
    resolved = await realpath(filename);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "";
    throw error;
  }
  const file = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.size > budget.bytes) {
      throw new Error("Unsafe or oversized SSH config");
    }
    const { bytesRead, buffer } = await file.read({ buffer: Buffer.alloc(info.size + 1) });
    if (bytesRead !== info.size) throw new Error("SSH config changed while reading");
    budget.bytes -= bytesRead;
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

async function includedConfigs(pattern: string, sshDir: string, budget: { steps: number }): Promise<string[]> {
  if (--budget.steps < 0) throw new Error("SSH include limit exceeded");
  if (/[\\%{}]/.test(pattern) || (pattern.startsWith("~") && !pattern.startsWith("~/"))) {
    throw new Error("Unsupported SSH include expansion");
  }
  const absolute = pattern.startsWith("~/")
    ? path.resolve(path.dirname(sshDir), pattern.slice(2))
    : path.resolve(sshDir, pattern);
  if (!/[*?\[]/.test(absolute)) return [absolute];
  const matches = await glob(absolute, {
    absolute: true, onlyFiles: false, expandDirectories: false,
    braceExpansion: false, extglob: false, globstar: false,
  });
  if (matches.length > budget.steps) throw new Error("SSH include limit exceeded");
  return matches.sort();
}

async function configuredHostName(
  filename: string, host: string, sshDir: string,
  budget: { bytes: number; steps: number }, depth = 0,
): Promise<string | null> {
  if (depth > MAX_INCLUDE_DEPTH) throw new Error("SSH include nesting limit exceeded");
  const config = await readConfig(filename, budget);
  let active = true;
  for (const line of config.split(/\r?\n/)) {
    const option = line.replace(/#.*$/, "").trim().match(/^(\w+)[\s=]+(.+)$/);
    if (!option) continue;
    const [, key, value] = option;
    switch (key.toLowerCase()) {
      case "include": {
        if (!active) break;
        if (!/^(?:"[^"]+"|[^\s"]+)(?:\s+(?:"[^"]+"|[^\s"]+))*$/.test(value)) {
          throw new Error("Unsupported SSH include syntax");
        }
        const patterns = value.match(/"[^"]+"|[^\s"]+/g) ?? [];
        for (const pattern of patterns) {
          for (const included of await includedConfigs(pattern.replace(/^"|"$/g, ""), sshDir, budget)) {
            const hostname = await configuredHostName(included, host, sshDir, budget, depth + 1);
            if (hostname !== null) return hostname;
          }
        }
        break;
      }
      case "match":
        // Match can depend on commands or a second pass through the config.
        throw new Error("Unsupported SSH Match directive");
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
    const sshDir = path.join(homedir(), ".ssh");
    const configured = await configuredHostName(path.join(sshDir, "config"), host.toLowerCase(), sshDir, {
      bytes: MAX_SSH_CONFIG_BYTES,
      steps: MAX_SSH_CONFIG_STEPS,
    });
    const hostname = configured?.toLowerCase().replace(/\.$/, "");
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
