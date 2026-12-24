// `zeros host spaces`: whether this computer can keep a closed space for somebody isolated, which names on the internet its
// spaces may reach, and which folders of tools are in them. Only the profile's owner changes that; no controller does.
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { createRunDirectory } from "../env/private-directory";
import { linuxBubblewrap } from "./bubblewrap-setting";
import { readPrivateFile, writePrivateFile } from "./private-file";
import { NAMES } from "./space/door";
import { HostSpaces, spacesProblems, type SpacesSetting } from "./spaces";
import { trustedPath } from "./trusted-executable";
import { checkedProfileRoot } from "./unlock-cli";

const FILE = "spaces.json", BYTES = 64 * 1024;
export const SPACES_USAGE = "Expected host spaces status|allow <name>|disallow <name>|add-tools <folder>|remove-tools <folder> --profile <folder>.";
const name = z.string().max(253).regex(/^(?=.*[a-z])[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/).refine(value => !isIP(value));
const Setting = z.strictObject({ version: z.literal(1), names: z.array(name).max(200), tools: z.array(z.string().max(1024)).max(20) });

/** A damaged file allows nothing more than the usual. */
export function readSpacesSetting(root: string): SpacesSetting & { damaged?: true } {
  try {
    const text = readPrivateFile(root, FILE, BYTES);
    return text === null ? { names: [], tools: [] } : Setting.parse(JSON.parse(text));
  } catch { return { names: [], tools: [], damaged: true }; }
}

const holds = (folder: string, path: string) => { const inside = relative(folder, path); return !inside.startsWith("..") && !isAbsolute(inside); };

/** Why a folder can't be in every space. Null when it can. */
export async function toolsProblem(folder: string, profile: string, home = homedir()): Promise<string | null> {
  if (!isAbsolute(folder)) return "Give the folder's absolute path.";
  const real = await realpath(folder).catch(() => null);
  if (!real || !statSync(real).isDirectory()) return `There is no folder at ${folder}.`;
  if (real !== folder) return `${folder} is reached through a link. Use ${real}.`;
  if (holds(folder, home) || holds(folder, profile) || holds(profile, folder)) return `${folder} holds files of this account or of Zeros. Everybody in a space could read them.`;
  if (["/proc", "/sys", "/dev", "/run", "/etc", "/var"].some(at => holds(at, folder))) return `${folder} belongs to the system.`;
  if (!await trustedPath(folder)) return `${folder} can be changed by another account.`;
  // A sign-in or a key is kept from other accounts, a tool isn't. Next to the tools in ~/.local, for example, lie sign-ins.
  const kept = await promisify(execFile)("/usr/bin/find", [folder, "-xdev", "!", "-type", "l", "!", "-perm", "-o=r", "-print", "-quit"], { timeout: 60_000 }).then(({ stdout }) => stdout.trim().split("\n")[0], () => folder);
  if (kept) return `${kept} is only for this account. Everybody in a space could read it.`;
  return null;
}

export async function manageSpaces(args: readonly string[], io: { out(line: string): void; err(line: string): void }): Promise<number> {
  const at = args.indexOf("--profile"), root = args[at + 1], [verb, value, ...more] = args.filter((_, index) => index !== at && index !== at + 1);
  if (at < 0 || !root || !isAbsolute(root) || more.length || !["status", "allow", "disallow", "add-tools", "remove-tools"].includes(verb ?? "") || (verb === "status") !== (value === undefined)) {
    io.err(SPACES_USAGE);
    return 2;
  }
  if (process.platform !== "linux") {
    io.err("Only Linux computers can keep a space for somebody isolated.");
    return 1;
  }
  try { checkedProfileRoot(root); } catch {
    io.err("Spaces unavailable. Run host init first, and check the profile.");
    return 1;
  }
  const setting = readSpacesSetting(root);
  if (verb === "status") {
    const problems = await problemsHere(root);
    for (const line of problems.length ? problems : ["This computer can keep a space for people you set to Isolated."]) io.out(line);
    if (setting.damaged) io.out("This profile's spaces setting can't be read, so only the usual names are allowed. Allow a name again to replace it.");
    io.out(`Allowed besides the usual ${NAMES.length} names for packages: ${setting.names.join(", ") || "none"}`);
    io.out(`Tools: ${setting.tools.join(", ") || "only what is in /usr"}`);
    return problems.length ? 1 : 0;
  }
  const list = verb === "allow" || verb === "disallow" ? "names" : "tools", adds = verb === "allow" || verb === "add-tools";
  const wanted = list === "names" ? value!.toLowerCase() : value!;
  if (adds) {
    const problem = list === "tools" ? await toolsProblem(wanted, root) : name.safeParse(wanted).success ? null : "Give one full name, such as packages.example.com. A space reaches it with HTTPS only.";
    if (problem) { io.err(problem); return 1; }
  }
  const next = Setting.safeParse({ version: 1, names: setting.names, tools: setting.tools, [list]: [...setting[list].filter(one => one !== wanted), ...(adds ? [wanted] : [])] });
  if (!next.success) { io.err("That is more than this setting holds."); return 1; }
  try { writePrivateFile(root, FILE, JSON.stringify(next.data), { exclusive: false }); } catch {
    io.err("The setting couldn't be saved. Check free space in this profile.");
    return 1;
  }
  io.out(`${wanted} ${adds ? "is in" : "is no longer in"} the spaces of this computer that open from now on.`);
  return 0;
}

/** What this profile's computer lacks, in words for its administrator. */
export async function problemsHere(root: string): Promise<string[]> {
  let bubblewrap = "", said = "";
  try { bubblewrap = (await linuxBubblewrap(root, line => { said = line; })).executable(); } catch { return [said || "This profile's Bubblewrap can't be used. Run: zeros host bubblewrap status"]; }
  return (await spacesProblems(bubblewrap)).map(({ text }) => text);
}

/** The spaces of the host that serves this profile. */
export const profileSpaces = (root: string, bwrap: () => string): HostSpaces =>
  new HostSpaces({ root, bwrap, runtimeDir: () => createRunDirectory("spaces-", "0123456789abcdef.door"), setting: () => readSpacesSetting(root), refusesTools: folder => toolsProblem(folder, root) });
