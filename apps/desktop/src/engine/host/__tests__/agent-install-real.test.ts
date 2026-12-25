// What a person's computer does to an installation: two at the same time, a network that goes in the middle, and a disk that is
// full. With the makers' real downloads (about 1.5 GB), no account, and `ZEROS_TEST_AGENT_INSTALLS=1`. The full disk is a small
// one made for this, which on Linux needs `sudo` without a password and on Windows an administrator.
import { execFileSync, fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { hostAgentInventory } from "../agent-inventory";
import { agentReleases, INSTALLABLE_AGENTS, type AgentRelease, type InstallableAgent } from "../agent-releases";

const MB = 1024 * 1024, linux = process.platform === "linux", windows = process.platform === "win32";
const size = (release: AgentRelease) => [release, ...release.also ?? []].reduce((sum, { bytes }) => sum + bytes, 0);

function folder(): string {
  const root = realpathSync.native(mkdtempSync(join(realpathSync.native(process.env.ZEROS_TEST_HOMES ?? tmpdir()), "agent-install-real-")));
  onTestFinished(() => clear(root));
  return root;
}
/** Installed programs are read-only. */
function clear(root: string) {
  if (!windows) execFileSync("chmod", ["-R", "u+rwX", root]);
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}

/** The way to the makers. `after`: what happens once this many bytes came through, before the next one goes on. */
async function network() {
  const lines = new Set<Socket>(), way = { bytes: 0, state: "there" as "there" | "gone" | "silent", after: undefined as { bytes: number; happens(): void } | undefined, address: "",
    goes() { way.state = "gone"; for (const line of lines) line.destroy(); } };
  const server = createServer().on("connect", (request, near: Socket) => {
    if (way.state === "gone") return near.destroy();
    const [host, port] = request.url!.split(":"), far = connect(Number(port), host, () => near.write("HTTP/1.1 200 OK\r\n\r\n"));
    for (const [line, other] of [[near, far], [far, near]] as const) lines.add(line.on("error", () => line.destroy()).on("close", () => { lines.delete(line); other.destroy(); }));
    near.on("data", chunk => far.write(chunk));
    far.on("data", (chunk: Buffer) => {
      way.bytes += chunk.length;
      if (way.after && way.bytes >= way.after.bytes) { const { happens } = way.after; way.after = undefined; happens(); }
      if (way.state === "there" && !near.write(chunk)) { far.pause(); near.once("drain", () => far.resume()); }
    });
  });
  server.listen(0, "127.0.0.1");
  await vi.waitFor(() => expect(server.listening).toBe(true));
  onTestFinished(() => { for (const line of lines) line.destroy(); server.close(); });
  way.address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return way;
}

const RUN = `const [how, provider, home, silentMs] = process.argv.slice(2);
const { agentCli, installHostAgent } = await import(${JSON.stringify(pathToFileURL(resolve(__dirname, "../agent-cli.ts")).href)});
const { installAgent, runningPrograms } = await import(${JSON.stringify(pathToFileURL(resolve(__dirname, "../agent-install.ts")).href)});
const failure = error => { if (error.failure === "failed") console.error(error.cause ?? error); return error.failure ?? String(error); };
const outcome = how === "command" ? await agentCli(["install", provider], { home, out: () => {}, interactive: false }).then(code => code ? "failed" : "installed", failure)
  : await (how === "app" ? installHostAgent(provider, { home }) : installAgent(provider, { home, running: runningPrograms, silentMs: Number(silentMs) })).then(() => "installed", failure);
process.send({ outcome }, () => process.disconnect());
`;
/** One installation in a process of its own, as a host or the command in a terminal is. */
async function installs(how: "command" | "app" | "alone", provider: InstallableAgent, home: string, way: { address: string }, silentMs = 60_000): Promise<string> {
  const script = join(folder(), "run.mts");
  writeFileSync(script, RUN);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/TOKEN|SECRET|PASSWORD|API_KEY|_proxy$/i.test(name)));
  const child = fork(script, [how, provider, home, String(silentMs)], { cwd: resolve("."), execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"],
    env: { ...env, HOME: home, USERPROFILE: home, NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: way.address, HTTP_PROXY: way.address, NO_PROXY: "", NODE_NO_WARNINGS: "1" } });
  onTestFinished(() => { child.kill("SIGKILL"); });
  return new Promise((done, failed) => { child.on("message", ({ outcome }: { outcome: string }) => done(outcome)).on("error", failed).on("exit", code => failed(new Error(`ended with ${code}`))); });
}

const runtimes = (home: string, provider: InstallableAgent) => join(home, ".zeros-host", "agent-runtimes", provider);
/** What an installation left between its first byte and its end. */
const left = (home: string, provider: InstallableAgent) => {
  const at = runtimes(home, provider);
  return existsSync(at) ? readdirSync(at, { recursive: true, encoding: "utf8" }).filter(name => /(?:^|[\\/])\.(?:install-|download)/.test(name)) : [];
};
async function found(home: string, provider: InstallableAgent) {
  const { runtime, unavailable } = (await hostAgentInventory(() => [], undefined, home).list({ refresh: true })).agents.find(row => row.provider === provider)!;
  return { source: runtime?.source, version: runtime?.version ?? null, unavailable };
}

/** A disk of its own. `fill`: leaves this many bytes free on it. */
function disk(megabytes: number) {
  const quiet = { stdio: "pipe", encoding: "utf8" } as const;
  let home: string, eject: () => void;
  if (linux) {
    home = join(folder(), "disk");
    mkdirSync(home);
    const { uid, gid } = userInfo();
    execFileSync("sudo", ["-n", "mount", "-t", "tmpfs", "-o", `size=${megabytes}m,mode=700,uid=${uid},gid=${gid}`, "tmpfs", home], quiet);
    eject = () => execFileSync("sudo", ["-n", "umount", home], quiet);
  } else if (process.platform === "darwin") {
    const name = `zeros-test-${process.pid}-${megabytes}`, device = execFileSync("hdiutil", ["attach", "-nomount", `ram://${megabytes * 2048}`], quiet).trim();
    execFileSync("diskutil", ["erasevolume", "HFS+", name, device], quiet);
    // Its first folder may be written by a whole group, which is no place for a home.
    execFileSync("chmod", ["755", join("/Volumes", name)], quiet);
    home = join("/Volumes", name, "home");
    mkdirSync(home, { mode: 0o700 });
    eject = () => execFileSync("hdiutil", ["detach", "-force", device], quiet);
  } else {
    // A folder that leads to another disk is no place for a home, so it gets a letter.
    const root = folder(), file = join(root, "disk.vhdx"), script = join(root, "disk.txt"), letter = [..."QRSTUVWXYZ"].find(letter => !existsSync(`${letter}:\\`))!;
    home = `${letter}:\\home`;
    const diskpart = (...lines: string[]) => { writeFileSync(script, lines.join("\r\n") + "\r\n"); execFileSync("diskpart", ["/s", script], quiet); };
    diskpart(`create vdisk file="${file}" maximum=${megabytes} type=expandable`, `select vdisk file="${file}"`, "attach vdisk", "create partition primary", "format fs=ntfs quick", `assign letter=${letter}`);
    mkdirSync(home);
    eject = () => diskpart(`select vdisk file="${file}"`, "detach vdisk");
  }
  onTestFinished(() => eject());
  const free = () => { const { bavail, bsize } = statfsSync(home); return bavail * bsize; }, filler = join(home, "filler");
  return { home, free, empty: () => rmSync(filler, { force: true }), fill: (bytes: number) => {
    writeFileSync(filler, "");
    const block = Buffer.alloc(MB, 1);
    try { while (free() > bytes + MB) writeFileSync(filler, block, { flag: "a" }); if (!bytes) for (;;) writeFileSync(filler, block.subarray(0, 4096), { flag: "a" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOSPC") throw error; }
  } };
}

describe.runIf(process.env.ZEROS_TEST_AGENT_INSTALLS === "1")("installing a real agent", () => {
  it.each(INSTALLABLE_AGENTS.filter(provider => agentReleases(provider).length))("loads %s once when the app and the command ask for it at the same time", async provider => {
    const home = folder(), way = await network(), [release] = agentReleases(provider), whole = size(release!);
    expect(await Promise.all([installs("app", provider, home, way), installs("command", provider, home, way)])).toEqual(["installed", "installed"]);
    // The makers' signatures and addresses come on top, never a second program.
    expect([way.bytes >= whole, way.bytes < whole * 1.1 + MB, left(home, provider)]).toEqual([true, true, []]);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    // On Windows Codex finds the real profile whatever USERPROFILE says.
    mkdirSync(join(home, ".codex"));
    vi.stubEnv("CODEX_HOME", join(home, ".codex"));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    expect(await found(home, provider)).toEqual({ source: "managed", version: release!.version, unavailable: ["signed-out"] });
  }, 10 * 60_000);

  it.each(["gone", "silent"] as const)("says that the download failed when the network is %s in the middle, leaves nothing, and works the next time", async state => {
    const home = folder(), way = await network(), half = size(agentReleases("codex")[0]!) / 2;
    way.after = { bytes: half, happens: () => { if (state === "gone") way.goes(); else way.state = "silent"; } };
    expect(await installs("alone", "codex", home, way, 3_000)).toBe("download-failed");
    expect([way.bytes >= half, left(home, "codex"), existsSync(join(runtimes(home, "codex"), agentReleases("codex")[0]!.version, agentReleases("codex")[0]!.system))]).toEqual([true, [], false]);
    // Still none.
    if (state === "gone") expect(await installs("alone", "codex", home, way, 3_000)).toBe("download-failed");
    way.state = "there";
    expect([await installs("alone", "codex", home, way), left(home, "codex")]).toEqual(["installed", []]);
  }, 10 * 60_000);

  it("loads nothing onto a disk that is too small", async () => {
    const { home } = disk(120), way = await network();
    expect([await installs("alone", "codex", home, way), way.bytes, left(home, "codex")]).toEqual(["no-space", 0, []]);
  }, 60_000);

  // Each installation begins with room enough. Then somebody else writes.
  it.each([
    ["while it is loaded", () => 0],
    ["while it is unpacked", (release: AgentRelease) => size(release) / 2 + 8 * MB],
  ] as const)("says that there is no space when the disk gets full %s, leaves nothing, and works once there is", async (_, leaves) => {
    const release = agentReleases("codex")[0]!, needs = size(release) + release.unpackedBytes + 64 * MB, { home, fill, empty } = disk(Math.ceil(needs / MB) + 40), way = await network();
    way.after = { bytes: size(release) / 2, happens: () => fill(leaves(release)) };
    expect(await installs("alone", "codex", home, way)).toBe("no-space");
    expect(left(home, "codex")).toEqual([]);
    empty();
    expect([await installs("alone", "codex", home, way), left(home, "codex")]).toEqual(["installed", []]);
  }, 10 * 60_000);
});
