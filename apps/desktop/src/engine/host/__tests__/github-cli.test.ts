import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { agentExecutable } from "../agent-install";
import { githubCliReleases, type AgentRelease } from "../agent-releases";
import { HostGithubCli } from "../github-cli";
import { archiveOf } from "./cursor-packages";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
/** Says nothing where it would report to its maker that it was used. */
const program = (version: string) => `#!/bin/sh\n[ "$GH_TELEMETRY" = false ] && echo "gh version ${version} (2026-12-16)"\n`;
/** A release as GitHub packs one. */
function released(version: string, says = version) {
  const body = program(says), executable = `gh_${version}_here/bin/gh`, archive = archiveOf([{ name: `gh_${version}_here/LICENSE`, body: "MIT" }, { name: executable, body, mode: 0o755 }]);
  const release: AgentRelease = { version, system: "here", url: `https://github.invalid/${version}`, bytes: archive.length, digest: ["sha256", sha(archive)], members: [executable],
    unpackedBytes: body.length, executable, executableSha256: sha(body), hosts: ["github.invalid"] };
  return { release, archive };
}

describe.skipIf(process.platform === "win32")("GitHub's gh on a person's own computer", () => {
  const old = released("2.0.0"), current = released("2.1.0");
  let home: string, folder: string, online: boolean, needed: boolean, asked: string[], said: string[];
  beforeEach(() => {
    home = mkdtempSync(join(realpathSync(tmpdir()), "zeros-github-cli-"));
    folder = join(home, "run", "own");
    [online, needed, asked, said] = [true, true, [], []];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      asked.push(String(input));
      if (!online) throw new TypeError("fetch failed");
      const found = [old, current].find(({ release }) => release.url === String(input));
      return found ? new Response(new Uint8Array(found.archive)) : new Response(null, { status: 404 });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    execFileSync("chmod", ["-R", "u+rwX", home]);
    rmSync(home, { recursive: true, force: true });
  });
  const cli = (...releases: AgentRelease[]) => {
    const made = new HostGithubCli(folder, () => needed, { home, releases, log: line => said.push(line) });
    onTestFinished(() => made.stop());
    return made;
  };
  const version = () => existsSync(join(folder, "gh")) ? execFileSync(join(folder, "gh"), { encoding: "utf8", env: { GH_TELEMETRY: "false" } }).split(" ")[2] : null;
  /** Lets real files and programs go on while the clock stands. */
  const until = async (done: () => boolean) => { for (const began = performance.now(); !done();) { if (performance.now() - began > 10_000) throw new Error("It never happened"); await new Promise(next => setImmediate(next)); } };
  /** Moves the clock, and lets what that began come to its end. */
  const pass = async (time: number, one: HostGithubCli) => { await vi.advanceTimersByTimeAsync(time); await (one as unknown as { running: Promise<unknown> | null }).running; await vi.advanceTimersByTimeAsync(0); };

  it("is fetched a minute after the start where something uses GitHub, checked, and copied to where a sandbox lets it start", async () => {
    const one = cli(current.release);
    one.start();
    await pass(MINUTE - 1, one);
    expect(asked).toEqual([]);
    await pass(1, one);
    expect([version(), asked]).toEqual(["2.1.0", [current.release.url]]);
    // Nobody can change what is kept, and only this account can start the copy.
    expect([statSync(agentExecutable(home, "gh", current.release)).mode & 0o777, statSync(join(folder, "gh")).mode & 0o777]).toEqual([0o555, 0o500]);
    expect(readdirSync(folder)).toEqual(["gh"]);
    await pass(48 * HOUR, one);
    expect([await one.bring(), asked.length]).toEqual([null, 1]);
  });

  it.each([{ code: "ENOSPC" }, { code: "EDQUOT" }, { code: `Unknown system error -${constants.errno.EDQUOT}`, errno: -constants.errno.EDQUOT }])("says that there is no space when its copy doesn't fit: %o", async says => {
    const one = cli(current.release);
    vi.spyOn(one as unknown as { copy(): Promise<void> }, "copy").mockRejectedValueOnce(Object.assign(new Error("full"), says));
    expect(await one.bring()).toBe("no-space");
  });

  it("is there at once at the next start, also without a network, and an older one until the new one is", async () => {
    await cli(old.release).bring();
    rmSync(folder, { recursive: true });
    asked = [];
    online = false;
    const one = cli(current.release, old.release);
    one.start();
    await until(() => version() === "2.0.0");
    expect(asked).toEqual([]);
    online = true;
    await pass(MINUTE, one);
    expect(version()).toBe("2.1.0");
    // The newest needs no question the next time.
    rmSync(folder, { recursive: true });
    asked = [];
    const next = cli(current.release, old.release);
    next.start();
    expect([await next.bring(), version(), asked]).toEqual([null, "2.1.0", []]);
  });

  it("is left alone where nothing uses GitHub, until something does or somebody starts it", async () => {
    needed = false;
    const one = cli(current.release);
    one.start();
    await pass(MINUTE, one);
    await pass(HOUR, one);
    expect(asked).toEqual([]);
    needed = true;
    await pass(HOUR, one);
    expect(version()).toBe("2.1.0");
    needed = false;
    rmSync(folder, { recursive: true });
    expect([await cli(current.release).bring(), version()]).toEqual([null, "2.1.0"]);
  });

  it("is fetched once for everybody who waits for it", async () => {
    const one = cli(current.release);
    one.start();
    expect(await Promise.all([one.bring(), one.bring(), one.bring()])).toEqual([null, null, null]);
    expect(asked).toHaveLength(1);
  });

  it("is tried again after an hour, then more and more rarely, and says why it isn't there", async () => {
    online = false;
    const one = cli(current.release);
    one.start();
    await pass(MINUTE, one);
    // An agent that hears it tries again at once.
    expect([await one.bring(), await one.bring(), asked.length]).toEqual(["download-failed", "download-failed", 1]);
    for (const [hours, times] of [[1, 2], [1, 2], [1, 3], [3, 3], [1, 4], [8, 5], [16, 6], [24, 7], [24, 8]] as const) {
      await pass(hours * HOUR, one);
      expect([hours, asked.length]).toEqual([hours, times]);
    }
    expect(said).toEqual(Array(8).fill("GitHub's gh was not installed: download-failed"));
    online = true;
    await pass(MINUTE, one);
    expect([await one.bring(), version()]).toEqual([null, "2.1.0"]);
  });

  it("isn't fetched again and again where it can't run", async () => {
    const wrong = released("2.2.0", "1.0.0"), one = cli(wrong.release);
    vi.mocked(globalThis.fetch).mockImplementation(async input => { asked.push(String(input)); return new Response(new Uint8Array(wrong.archive)); });
    one.start();
    await pass(MINUTE, one);
    await pass(48 * HOUR, one);
    expect([await one.bring(), version(), asked.length]).toEqual(["not-started", null, 1]);
  });

  it("never copies a damaged one, and fetches it again", async () => {
    await cli(current.release).bring();
    rmSync(folder, { recursive: true });
    const kept = agentExecutable(home, "gh", current.release);
    chmodSync(kept, 0o755);
    writeFileSync(kept, "#!/bin/sh\necho gh version somebody else's\n");
    chmodSync(kept, 0o555);
    const one = cli(current.release);
    one.start();
    await until(() => (one as unknown as { running: unknown }).running === null);
    expect(version()).toBeNull();
    expect([await one.bring(), version(), readFileSync(kept, "utf8")]).toEqual([null, "2.1.0", program("2.1.0")]);
  });

  it("ends its download with the host", async () => {
    vi.mocked(globalThis.fetch).mockImplementation((_, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))));
    const one = cli(current.release), waits = one.bring();
    await until(() => vi.mocked(globalThis.fetch).mock.calls.length === 1);
    await one.stop();
    expect([await waits, said, version()]).toEqual(["cancelled", [], null]);
  });
});

it("has one release for every system a person's own computer may be, from GitHub alone", () => {
  for (const system of ["linux-x64", "linux-arm64", "linux-x64-musl", "darwin-arm64", "darwin-x64"]) {
    const [release] = githubCliReleases(system);
    expect(release!.url).toMatch(/^https:\/\/github\.com\/cli\/cli\/releases\/download\/v[\d.]+\/gh_[\d.]+_(?:linux_(?:amd|arm)64\.tar\.gz|macOS_(?:amd|arm)64\.zip)$/);
    expect(release).toMatchObject({ system: system.replace("-musl", ""), members: [release!.executable], macosTeamId: "VEKTX9H2N7" });
    expect(release!.url).toContain(`/${release!.executable.split("/")[0]}.`);
  }
  expect(githubCliReleases("win32-x64")).toEqual([]);
});
