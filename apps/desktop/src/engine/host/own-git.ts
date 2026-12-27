import { execFile } from "node:child_process";
import { SCRUBBED_COMMAND_ENV_NAMES } from "../env/launcher-env";
import { accountGitConnections, engineGitBinary } from "../git/git-exec";
import { parseRepositorySource } from "./repository-source";

/** A server that this computer's person has signed in to with their own Git, and how that Git reaches it. */
export interface OwnSignIn { kind: "own"; url: string; bin: string; env: NodeJS.ProcessEnv }

/** Appended to the person's own command, where SSH takes the first it finds. A new server would ask, and a shared connection would outlive Git. */
const SSH = ["BatchMode=yes", "StrictHostKeyChecking=yes", "UpdateHostKeys=no", "ForwardAgent=no", "ClearAllForwardings=yes", "ControlMaster=no"].map(option => " -o" + option).join("");

/** Portable Git's own default on Windows opens a window each time, to ask which program should keep the sign-in. */
const ASKS = /helper-selector(?:\.exe)?["']?\s*$/i;

/** A Git helper can ask the desktop to unlock a collection even with no
 * display or terminal. Check the current owner without starting a service.
 * A collection can still lock between this check and the fetch. */
async function keyringsUnlocked(env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!env.DBUS_SESSION_BUS_ADDRESS && !env.XDG_RUNTIME_DIR) return false;
  const signal = AbortSignal.timeout(1_000);
  const read = async (type: string, ...args: string[]): Promise<unknown> => {
    const text = await new Promise<string>((resolve, reject) => {
      execFile("/usr/bin/busctl", ["--user", "--auto-start=no", "--timeout=500ms", "--json=short", ...args],
        { env, signal, maxBuffer: 16_384 }, (error, result) => error ? reject(error) : resolve(result));
    });
    const reply = JSON.parse(text);
    return reply.type === type ? reply.data : undefined;
  };
  try {
    const dbus = "org.freedesktop.DBus";
    const owner = await read("s", "call", dbus, "/org/freedesktop/DBus", dbus, "GetNameOwner", "s", "org.freedesktop.secrets");
    if (!Array.isArray(owner) || owner.length !== 1 || typeof owner[0] !== "string" || !owner[0].startsWith(":")) return false;
    const paths = await read("ao", "get-property", owner[0], "/org/freedesktop/secrets", "org.freedesktop.Secret.Service", "Collections");
    if (!Array.isArray(paths) || !paths.length) return false;
    for (const path of paths) {
      if (typeof path !== "string" || !path.startsWith("/")) return false;
      if (await read("b", "get-property", owner[0], path, "org.freedesktop.Secret.Collection", "Locked") !== false) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** `url` is all that comes from the checkout, where an agent can write. The rest is the account's, as its agents have it, and nothing of it may ask. */
export async function ownSignIn(checkout: string, url: string): Promise<OwnSignIn> {
  const settings = (await accountGitConnections(checkout)).filter(([key, value]) => !/^credential\.(?:.*\.)?helper$/i.test(key) || !ASKS.test(value)), ssh = settings.filter(([key]) => key.toLowerCase() === "core.sshcommand").at(-1)?.[1] || "ssh";
  const source = parseRepositorySource(url);
  const session = { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  const blockBus = process.platform === "linux" && !await keyringsUnlocked(session);
  return {
    kind: "own", url, bin: engineGitBinary(),
    env: {
      HOME: undefined, XDG_CONFIG_HOME: undefined,
      ...Object.fromEntries([...SCRUBBED_COMMAND_ENV_NAMES, "SSH_AUTH_SOCK"].flatMap(name => process.env[name] ? [[name, process.env[name]]] : [])),
      ...session,
      // Omitting the address would let the helper rediscover the bus in XDG_RUNTIME_DIR.
      ...(blockBus && { DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/zeros" }),
      LANG: "C", LC_ALL: "C",
      GIT_CONFIG_COUNT: String(settings.length),
      ...Object.fromEntries(settings.flatMap(([key, value], at) => [[`GIT_CONFIG_KEY_${at}`, key], [`GIT_CONFIG_VALUE_${at}`, value]])),
      GIT_SSH_COMMAND: ssh + SSH,
      GIT_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never",
      // Without encryption only on this computer itself. No SSH on Windows, where a key's agent, a security key or another program
      // for it may open a window all the same.
      GIT_ALLOW_PROTOCOL: (process.platform === "win32" ? "https" : "https:ssh") + (source?.kind === "web" && source.scheme === "http" ? ":http" : ""),
    },
  };
}
