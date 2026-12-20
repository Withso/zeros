import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { RemoteAgentProviderSchema, type RemoteAgentProvider } from "@zeros/protocol/remote-agents";

/**
 * The host owner's agent choices, kept in the host account and never set by a
 * controller: an explicit CLI per provider, for an installation the host's
 * search does not find. Written only by `zeros agents use`.
 */
const SettingsSchema = z.strictObject({
  version: z.literal(1),
  executables: z.partialRecord(RemoteAgentProviderSchema, z.string().min(1).max(4096)
    .refine(path => isAbsolute(path) && !path.includes("\0"))).default({}),
});
export type HostAgentSettings = z.infer<typeof SettingsSchema>;
const EMPTY: HostAgentSettings = { version: 1, executables: {} };

export function hostAgentSettingsFile(home: string) {
  return join(home, ".zeros-host", "agents.json");
}

/** Far larger than any saved choice. */
const MAX_SETTINGS_BYTES = 64 * 1024;

/** Owned by this account, and on macOS and Linux writable by nobody else. */
const writableOnlyBySelf = (info: { uid: number; mode: number }) =>
  process.platform === "win32" || (info.uid === process.getuid?.() && !(info.mode & 0o022));

async function privateDirectory(path: string) {
  const info = await lstat(path);
  return info.isDirectory() && writableOnlyBySelf(info);
}

/**
 * The file's text, or null when it doesn't exist. It is checked and read
 * through one descriptor, so what is read is what was checked: a link is
 * refused when opened, anything else by its status.
 */
async function privateFileText(file: string): Promise<string | null> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    if (error.code === "ELOOP") throw new Error("Host agent settings are not private");
    throw error;
  });
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || !writableOnlyBySelf(info)) throw new Error("Host agent settings are not private");
    if (info.size > MAX_SETTINGS_BYTES) throw new Error("Host agent settings are too large");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/** The saved choices. A missing file means none; a file anyone else could have written is refused. */
export async function readHostAgentSettings(home: string): Promise<HostAgentSettings> {
  const file = hostAgentSettingsFile(home);
  const folder = await privateDirectory(dirname(file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (folder === null) return EMPTY;
  const text = await privateFileText(file);
  if (text === null) return EMPTY;
  if (!folder) throw new Error("Host agent settings are not private");
  return SettingsSchema.parse(JSON.parse(text));
}

/** Saves or clears one provider's executable, replacing the file whole. */
export async function setHostAgentExecutable(home: string, provider: RemoteAgentProvider, executable: string | null) {
  const current = await readHostAgentSettings(home);
  const executables = { ...current.executables };
  if (executable === null) delete executables[provider];
  else executables[provider] = executable;
  const file = hostAgentSettingsFile(home);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  if (!await privateDirectory(dirname(file))) throw new Error("Host agent settings are not private");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(SettingsSchema.parse({ version: 1, executables }), null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}
