import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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

/** Owned by this account, and on macOS and Linux writable by nobody else. */
async function privateEntry(path: string, kind: "file" | "directory") {
  const info = await lstat(path);
  if (kind === "file" ? !info.isFile() : !info.isDirectory()) return false;
  return process.platform === "win32" || (info.uid === process.getuid?.() && !(info.mode & 0o022));
}

/** The saved choices. A missing file means none; a file anyone else could have written is refused. */
export async function readHostAgentSettings(home: string): Promise<HostAgentSettings> {
  const file = hostAgentSettingsFile(home);
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (text === null) return EMPTY;
  if (!await privateEntry(dirname(file), "directory") || !await privateEntry(file, "file"))
    throw new Error("Host agent settings are not private");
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
  if (!await privateEntry(dirname(file), "directory")) throw new Error("Host agent settings are not private");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(SettingsSchema.parse({ version: 1, executables }), null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}
