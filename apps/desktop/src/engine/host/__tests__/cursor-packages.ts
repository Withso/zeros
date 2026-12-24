import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { vi } from "vitest";
import { installAgent } from "../agent-install";
import { agentReleases, type AgentDownload, type AgentRelease } from "../agent-releases";

type Entry = { name: string; body?: string; mode?: number; link?: string; hard?: boolean };

/** An archive with exactly these entries, also those no archiver would write. */
export function archiveOf(entries: readonly Entry[]): Buffer {
  const blocks = entries.flatMap(({ name, body = "", mode = 0o644, link = "", hard }) => {
    const head = Buffer.alloc(512), data = Buffer.from(link ? "" : body), octal = (value: number, length: number) => value.toString(8).padStart(length - 1, "0") + "\0";
    for (const [at, text] of [[0, name], [100, octal(mode, 8)], [108, octal(0, 8)], [116, octal(0, 8)], [124, octal(data.length, 12)], [136, octal(0, 12)], [148, " ".repeat(8)],
      [156, link ? hard ? "1" : "2" : "0"], [157, link], [257, "ustar\0" + "00"]] as const) head.write(text, at, "latin1");
    head.write(octal(head.reduce((sum, byte) => sum + byte, 0), 7) + " ", 148, "latin1");
    return [head, data, Buffer.alloc((512 - data.length % 512) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

export const served = (download: AgentDownload, archive: Buffer): AgentDownload =>
  ({ ...download, bytes: archive.length, digest: ["sha512", createHash("sha512").update(archive).digest("hex")] });

let packed: { release: AgentRelease; archives: Map<string, Buffer> } | undefined;
/** Zeros' release of Cursor for this system, with the packages this repository has installed in place of npm's downloads: their files are the same. Undefined where it has none. */
export function cursorPackages() {
  const [release] = agentReleases("cursor");
  if (packed || !release) return packed;
  const entry = createRequire(__filename).resolve("@cursor/sdk"), beside = createRequire(entry), archives = new Map<string, Buffer>();
  const folders = [join(entry, "../../.."), ...[`@cursor/sdk-${process.platform}-${process.arch}`, "zod"].map(name => dirname(beside.resolve(`${name}/package.json`)))];
  const [sdk, ...also] = [release, ...release.also!].map((download, index) => {
    const folder = mkdtempSync(join(realpathSync(tmpdir()), "zeros-npm-"));
    try {
      cpSync(realpathSync(folders[index]!), join(folder, "package"), { recursive: true, filter: file => !file.slice(folder.length).includes("node_modules/.bin") });
      const archive = execFileSync("/usr/bin/tar", ["-czf", "-", "package"], { cwd: folder, maxBuffer: 256 * 1024 * 1024 });
      archives.set(download.url, archive);
      return served(download, archive);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
  packed = { release: { ...release, ...sdk, also }, archives };
  return packed;
}

/** Installs it into `home`, as "Install" does, from those packages. */
export async function installCursor(home: string): Promise<void> {
  const { release, archives } = cursorPackages()!;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async input => new Response(new Uint8Array(archives.get(String(input))!)));
  try { await installAgent("cursor", { home, releases: [release] }); } finally { fetch.mockRestore(); }
}
