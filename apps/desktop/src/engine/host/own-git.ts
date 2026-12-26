import { SCRUBBED_COMMAND_ENV_NAMES } from "../env/launcher-env";
import { accountGitConnections, engineGitBinary } from "../git/git-exec";
import { parseRepositorySource } from "./repository-source";

/** A server that this computer's person has signed in to with their own Git, and how that Git reaches it. */
export interface OwnSignIn { kind: "own"; url: string; bin: string; env: NodeJS.ProcessEnv }

/** Appended to the person's own command, where SSH takes the first it finds. A new server would ask, and a shared connection would outlive Git. */
const SSH = ["BatchMode=yes", "StrictHostKeyChecking=yes", "UpdateHostKeys=no", "ForwardAgent=no", "ClearAllForwardings=yes", "ControlMaster=no"].map(option => " -o" + option).join("");

/** Portable Git's own default on Windows opens a window each time, to ask which program should keep the sign-in. */
const ASKS = /helper-selector(?:\.exe)?["']?\s*$/i;

/** `url` is all that comes from the checkout, where an agent can write. The rest is the account's, as its agents have it, and nothing of it may ask. */
export async function ownSignIn(checkout: string, url: string): Promise<OwnSignIn> {
  const settings = (await accountGitConnections(checkout)).filter(([key, value]) => !/^credential\.(?:.*\.)?helper$/i.test(key) || !ASKS.test(value)), ssh = settings.filter(([key]) => key.toLowerCase() === "core.sshcommand").at(-1)?.[1] || "ssh";
  const source = parseRepositorySource(url);
  return {
    kind: "own", url, bin: engineGitBinary(),
    env: {
      HOME: undefined, XDG_CONFIG_HOME: undefined,
      ...Object.fromEntries([...SCRUBBED_COMMAND_ENV_NAMES, "SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"].flatMap(name => process.env[name] ? [[name, process.env[name]]] : [])),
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
