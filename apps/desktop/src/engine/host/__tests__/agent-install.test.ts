import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { constants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { agentExecutable, agentFolder, installAgent, installedReleases, runningPrograms, type InstallOptions } from "../agent-install";
import { agentReleases, INSTALLABLE_AGENTS, installedCursorRipgrep, type AgentRelease } from "../agent-releases";
import { filesDigest } from "../installed-files";
import { archiveOf, cursorPackages, installCursor, served } from "./cursor-packages";

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const program = (version: string, extra = "") => `#!/bin/sh\n[ "$1" = --version ] && { echo "${version} (Claude Code)"; exit 0; }\n${extra}`;

describe.skipIf(process.platform === "win32")("installing an agent on a host", () => {
  function home() {
    const at = mkdtempSync(join(realpathSync(tmpdir()), "zeros-agent-install-"));
    onTestFinished(() => { execFileSync("chmod", ["-R", "u+rwX", at]); rmSync(at, { recursive: true, force: true }); });
    return at;
  }
  const single = (version: string, body = program(version)): AgentRelease => ({ version, system: "here", url: `https://maker.invalid/${version}/claude`, bytes: Buffer.byteLength(body), digest: ["sha256", sha(body)],
    unpackedBytes: 0, executable: "claude", executableSha256: sha(body), hosts: ["maker.invalid", "files.maker.invalid"] });
  /** What each address answers. */
  function maker(answers: Record<string, () => Response | Promise<Response>>) {
    const asked: string[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      asked.push(String(input));
      init?.signal?.throwIfAborted();
      return answers[String(input)]?.() ?? new Response(null, { status: 404 });
    });
    onTestFinished(() => { fetch.mockRestore(); });
    return asked;
  }
  const serves = (...versions: string[]) => maker(Object.fromEntries(versions.map(version => [`https://maker.invalid/${version}/claude`, () => new Response(program(version))])));
  const left = (at: string) => existsSync(join(at, ".zeros-host/agent-runtimes/claude")) ? execFileSync("find", [join(at, ".zeros-host/agent-runtimes"), "-name", ".*"], { encoding: "utf8" }).trim() : "";
  const install = (at: string, releases: AgentRelease[], more: Partial<InstallOptions> = {}) => installAgent("claude", { home: at, releases, ...more });
  const failure = (work: Promise<unknown>) => work.then(() => "installed", (error: { failure?: string }) => error.failure);

  it("downloads once, checks it, and leaves a program nobody can change", async () => {
    const at = home(), release = single("2.0.0"), asked = serves("2.0.0"), percents: (number | null)[] = [];
    expect(await install(at, [release], { progress: percent => percents.push(percent) })).toEqual({ release, replaced: null });
    const file = agentExecutable(at, "claude", release);
    expect(file).toBe(join(at, ".zeros-host/agent-runtimes/claude/2.0.0/here/claude"));
    expect(readFileSync(file, "utf8")).toBe(program("2.0.0"));
    expect([file, dirname(file)].map(path => statSync(path).mode & 0o222)).toEqual([0, 0]);
    expect(percents[0]).toBeTypeOf("number");
    expect(percents.at(-1)).toBeNull();
    await Promise.all([install(at, [release]), install(at, [release])]);
    expect([asked.length, left(at)]).toEqual([1, ""]);
  });

  it("lets the new program write only into a folder that is removed, when it is asked for its version", async () => {
    const at = home(), body = `#!/bin/sh\nfor folder in "$HOME" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR" "$TMPDIR"; do touch "$folder/written" || exit 1; done\necho "$HOME" > "${at}/said"\necho "2.0.0 (Claude Code)"\n`;
    maker({ "https://maker.invalid/2.0.0/claude": () => new Response(body) });
    await install(at, [single("2.0.0", body)]);
    const folder = readFileSync(join(at, "said"), "utf8").trim();
    expect(folder).toMatch(/agent-runtimes\/claude\/2\.0\.0\/\.install-/);
    expect([existsSync(folder), left(at)]).toEqual([false, ""]);
  });

  it("follows the maker's own redirects and no other", async () => {
    const at = home(), release = single("2.0.0"), to = (location: string) => () => new Response(null, { status: 302, headers: { location } });
    const answers = { "https://maker.invalid/2.0.0/claude": to("https://files.maker.invalid/x"), "https://files.maker.invalid/x": () => new Response(program("2.0.0")) };
    maker(answers);
    for (const location of ["https://elsewhere.invalid/x", "http://files.maker.invalid/x", "https://files.maker.invalid:8443/x", "https://a:b@files.maker.invalid/x"])
      expect(await failure((answers["https://maker.invalid/2.0.0/claude"] = to(location), install(at, [release])))).toBe("download-failed");
    answers["https://maker.invalid/2.0.0/claude"] = to("https://files.maker.invalid/x");
    expect(await failure(install(at, [release]))).toBe("installed");
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    ["no network", () => Promise.reject(new TypeError("fetch failed")), "download-failed"],
    ["an error page", () => new Response("no", { status: 503 }), "download-failed"],
    ["other bytes of the same size", () => new Response(program("2.0.1")), "download-failed"],
    ["fewer bytes", () => new Response(program("2.0.0").slice(0, -3)), "download-failed"],
    ["more bytes", () => new Response(program("2.0.0") + "more"), "download-failed"],
    ["a connection cut halfway", () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode("#!/bin")); stream.error(new Error("reset")); } })), "download-failed"],
    ["a connection that says nothing more", () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode("#!/bin")); } })), "download-failed"],
  ])("leaves nothing after %s, and the next one works", async (_, answer, expected) => {
    const at = home(), release = single("2.0.0"), answers = { "https://maker.invalid/2.0.0/claude": answer };
    maker(answers);
    expect(await failure(install(at, [release], { silentMs: 200 }))).toBe(expected);
    expect([left(at), await installedReleases(at, "claude", [release])]).toEqual(["", []]);
    answers["https://maker.invalid/2.0.0/claude"] = () => new Response(program("2.0.0"));
    expect(await failure(install(at, [release]))).toBe("installed");
  });

  it("asks for nothing when the disk has no room", async () => {
    const at = home(), asked = serves("2.0.0");
    expect(await failure(install(at, [single("2.0.0")], { freeBytes: async () => 1_000 }))).toBe("no-space");
    expect([asked, left(at)]).toEqual([[], ""]);
  });

  it("says that there is no space when the disk got full meanwhile, whatever failed for it", async () => {
    const at = home(), source = mkdtempSync(join(realpathSync(tmpdir()), "zeros-agent-archive-")), body = program("2.0.0");
    onTestFinished(() => rmSync(source, { recursive: true, force: true }));
    writeFileSync(join(source, "claude"), body, { mode: 0o755 });
    const archive = execFileSync("tar", ["-czf", "-", "claude"], { cwd: source }), broken = single("2.0.0", "#!/bin/sh\nexit 3\n"), good = single("3.0.0");
    const packed: AgentRelease = { ...single("1.0.0"), url: "https://maker.invalid/p.tgz", bytes: archive.length, digest: ["sha256", sha(archive)], members: ["claude", "not-there"] };
    maker({ [packed.url]: () => new Response(new Uint8Array(archive)), [broken.url]: () => new Response("#!/bin/sh\nexit 3\n"), [good.url]: () => new Response(program("3.0.0")) });
    const room = (...bytes: number[]) => ({ freeBytes: async () => bytes.length > 1 ? bytes.shift()! : bytes[0]! }), plenty = 1e12;
    expect([await failure(install(at, [packed], room(plenty))), await failure(install(at, [packed], room(plenty, 5_000)))]).toEqual(["failed", "no-space"]);
    expect([await failure(install(at, [broken], room(plenty))), await failure(install(at, [broken], room(plenty, 5_000)))]).toEqual(["not-started", "no-space"]);
    // An account with a limit of its own, by its name and as Node says it.
    for (const says of [{ code: "EDQUOT" }, { code: `Unknown system error -${constants.errno.EDQUOT}`, errno: -constants.errno.EDQUOT }])
      expect(await failure(install(at, [good], { check: async () => { throw Object.assign(new Error("full"), says); } }))).toBe("no-space");
    expect(left(at)).toBe("");
  });

  it("stops when it is cancelled, also while it waits for another installation", async () => {
    const at = home(), release = single("2.0.0"), first = new AbortController(), second = new AbortController();
    maker({ "https://maker.invalid/2.0.0/claude": () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode("#!")); } })) });
    const started = new Promise<void>(done => { void failure(install(at, [release], { signal: first.signal, progress: percent => percent !== null && done() })).then(said => { expect(said).toBe("cancelled"); }); });
    await started;
    const waiting = failure(install(at, [release], { signal: second.signal }));
    second.abort();
    expect(await waiting).toBe("cancelled");
    first.abort();
    await vi.waitFor(() => expect(left(at)).toBe(""));
    serves("2.0.0");
    expect(await failure(install(at, [release]))).toBe("installed");
  });

  it("keeps the version before when the new one doesn't start or isn't accepted, and says so again when asked again", async () => {
    const at = home(), old = single("1.0.0"), broken = single("2.0.0", "#!/bin/sh\nexit 3\n");
    maker({ "https://maker.invalid/1.0.0/claude": () => new Response(program("1.0.0")), "https://maker.invalid/2.0.0/claude": () => new Response("#!/bin/sh\nexit 3\n") });
    await install(at, [old]);
    for (let n = 0; n < 2; n++) expect(await failure(install(at, [broken, old]))).toBe("not-started");
    const good = single("3.0.0"), check = vi.fn(async () => false);
    maker({ "https://maker.invalid/3.0.0/claude": () => new Response(program("3.0.0")) });
    expect(await failure(install(at, [good, old], { check }))).toBe("not-started");
    expect(check).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(".install-"), good);
    expect([await installedReleases(at, "claude", [good, broken, old]), left(at)]).toEqual([[old], ""]);
  });

  it("replaces a damaged copy of the same version", async () => {
    const at = home(), release = single("2.0.0"), asked = serves("2.0.0"), file = agentExecutable(at, "claude", release);
    await install(at, [release]);
    chmodSync(dirname(file), 0o700);
    chmodSync(file, 0o700);
    writeFileSync(file, program("2.0.0", "echo changed"));
    await install(at, [release]);
    expect([readFileSync(file, "utf8"), asked.length, left(at)]).toEqual([program("2.0.0"), 2, ""]);
    chmodSync(file, 0o444);
    await install(at, [release]);
    expect([statSync(file).mode & 0o777, asked.length]).toEqual([0o555, 3]);
  });

  it("keeps the last version beside the new one, and an older one only while it runs", async () => {
    const at = home(), [one, two, three] = [single("1.0.0"), single("2.0.0"), single("3.0.0")];
    serves("1.0.0", "2.0.0", "3.0.0");
    const has = () => readdirSync(join(at, ".zeros-host/agent-runtimes/claude")).sort(), running: string[] = [];
    await install(at, [one]);
    expect(await install(at, [two, one], { running: async () => running })).toMatchObject({ replaced: "1.0.0" });
    expect(has()).toEqual(["1.0.0", "2.0.0"]);
    running.push(agentExecutable(at, "claude", one));
    await install(at, [three, two, one], { running: async () => running });
    expect(has()).toEqual(["1.0.0", "2.0.0", "3.0.0"]);
    await install(at, [three, two, one], { running: async () => { throw new Error("unknown"); } });
    expect(has()).toHaveLength(3);
    await install(at, [three, two, one], { running: async () => [] });
    expect(has()).toEqual(["2.0.0", "3.0.0"]);
    // A Zeros that went back finds its own.
    expect(await installedReleases(at, "claude", [two, one])).toEqual([two]);
  });

  it("takes only the members it names out of an archive", async () => {
    const at = home(), source = mkdtempSync(join(realpathSync(tmpdir()), "zeros-agent-archive-")), body = program("5.0.0");
    onTestFinished(() => rmSync(source, { recursive: true, force: true }));
    for (const [name, text] of [["bin/codex", body], ["bin/helper", "h"], ["voice/big", "v"]] as const) { mkdirSync(dirname(join(source, name)), { recursive: true }); writeFileSync(join(source, name), text, { mode: 0o755 }); }
    const archive = execFileSync("tar", ["-czf", "-", "bin", "voice"], { cwd: source });
    const release: AgentRelease = { version: "5.0.0", system: "here", url: "https://maker.invalid/p.tgz", bytes: archive.length, digest: ["sha512", createHash("sha512").update(archive).digest("hex")], members: ["bin/codex", "bin/helper"],
      unpackedBytes: 10, executable: "bin/codex", executableSha256: sha(body), hosts: ["maker.invalid"] };
    maker({ "https://maker.invalid/p.tgz": () => new Response(new Uint8Array(archive)) });
    await installAgent("codex", { home: at, releases: [release] });
    expect(execFileSync("find", [".", "-type", "f"], { cwd: agentFolder(at, "codex", release), encoding: "utf8" }).trim().split("\n").sort()).toEqual(["./bin/codex", "./bin/helper"]);
  });

  /** Cursor's real release, with one small package in place of its three. */
  function npmRelease(entries: Parameters<typeof archiveOf>[0]) {
    const [real] = agentReleases("cursor", "linux-x64", "24.0.0"), archive = archiveOf(entries), body = (name: string) => entries.find(entry => entry.name === `package/${name}`)?.body ?? "";
    const into = "node_modules/@cursor/sdk", taken = ["dist/cjs/index.js", "package.json"].map(name => `${sha(body(name))}  ${into}/${name}\n`).join("");
    maker({ [real!.url]: () => new Response(new Uint8Array(archive)) });
    return { ...real!, ...served(real!, archive), also: [], executableSha256: sha(body("dist/cjs/index.js")), filesSha256: sha(taken) };
  }
  const sdk = [{ name: "package/package.json", body: JSON.stringify({ version: agentReleases("cursor", "linux-x64", "24.0.0")[0]!.version }) }, { name: "package/dist/cjs/index.js", body: "exports.Agent = { create() {} };" }];
  const installNpm = (at: string, release: AgentRelease) => failure(installAgent("cursor", { home: at, releases: [release] }));

  it("takes only the files it names out of an npm package, whatever else is in it", async () => {
    const at = home(), release = npmRelease([...sdk, { name: "package/dist/cjs/index.d.ts", body: "x" }, { name: "package/../../../../../escaped", body: "x" }, { name: "/escaped", body: "x" },
      { name: "package/dist/cjs/../../../../../../escaped/1.js", body: "x" }, { name: "package/dist/link", link: "/etc" }, { name: "other/dist/cjs/2.js", body: "x" }]);
    expect(await installNpm(at, release)).toBe("installed");
    const files = execFileSync("find", [".", "!", "-type", "d"], { cwd: agentFolder(at, "cursor", release), encoding: "utf8" }).trim().split("\n").sort();
    expect(files).toEqual(["./node_modules/@cursor/sdk/dist/cjs/index.js", "./node_modules/@cursor/sdk/package.json"]);
    expect(execFileSync("find", [at, "-name", "escaped"], { encoding: "utf8" })).toBe("");
  });

  it.each([["a link", { link: "../../../../../../outside" }], ["a second name of another file", { link: "package/package.json", hard: true }]])("refuses an npm package in which a file it names is %s", async (_, linked) => {
    const at = home();
    writeFileSync(join(at, "outside"), "x");
    expect(await installNpm(at, npmRelease([...sdk, { name: "package/dist/cjs/1.js", ...linked }]))).toBe("download-failed");
    expect(existsSync(agentFolder(at, "cursor", npmRelease(sdk)))).toBe(false);
  });

  it("refuses an npm package with one file more, less or other than the release has", async () => {
    const at = home(), release = npmRelease(sdk), two = npmRelease([...sdk, { name: "package/dist/cjs/1.js", body: "more" }]);
    expect(await installNpm(at, two)).toBe("download-failed");
    expect(await installNpm(at, npmRelease(sdk.slice(1)))).toBe("download-failed");
    npmRelease(sdk);
    expect(await installNpm(at, release)).toBe("installed");
  });

  it.runIf(cursorPackages())("installs Cursor from its packages: what the release has, of which only its search can be started", async () => {
    const at = home(), { release } = cursorPackages()!, folder = agentFolder(at, "cursor", release);
    await installCursor(at);
    expect(filesDigest(folder)).toBe(agentReleases("cursor")[0]!.filesSha256);
    const find = (...args: string[]) => execFileSync("find", [".", ...args], { cwd: folder, encoding: "utf8" }).trim().split("\n");
    expect(find("-type", "f", "-perm", "-100")).toEqual([`.${installedCursorRipgrep(agentExecutable(at, "cursor", release)).slice(folder.length)}`]);
    expect(find("-perm", "-200")).toEqual([""]);
  });

  it.runIf(cursorPackages())("counts its packages as one download, whose percentage never goes back", async () => {
    const at = home(), { release, archives } = cursorPackages()!, percents: number[] = [];
    maker(Object.fromEntries([...archives].map(([url, archive]) => [url, () => new Response(new ReadableStream({ async start(stream) {
      stream.enqueue(new Uint8Array(archive.subarray(0, 1)));
      await new Promise(done => setTimeout(done, 20));
      stream.enqueue(new Uint8Array(archive.subarray(1)));
      stream.close();
    } }))])));
    await installAgent("cursor", { home: at, releases: [release], progress: percent => { if (percent !== null) percents.push(percent); } });
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect([percents[0], percents.at(-1)]).toEqual([0, 100]);
  });

  it("refuses a folder that others may write to", async () => {
    const at = home(), asked = serves("2.0.0");
    mkdirSync(join(at, ".zeros-host"));
    chmodSync(join(at, ".zeros-host"), 0o777);
    expect(await failure(install(at, [single("2.0.0")]))).toBe("failed");
    expect(asked).toEqual([]);
  });

  it("names the programs that run", async () => { expect(await runningPrograms()).toContain(realpathSync(process.execPath)); });

  it.each(["while it downloads", "while it checks the program"])("leaves nothing half installed when it is killed %s", async when => {
    const at = home(), body = when.includes("downloads") ? program("2.0.0") : `#!/bin/sh\n[ -e "${at}/slow" ] && { touch "${at}/checking"; sleep 20; }\necho "2.0.0 (Claude Code)"\n`;
    const server = createServer((_, response) => {
      response.writeHead(200, { "content-length": String(Buffer.byteLength(body)) });
      if (when.includes("downloads") && existsSync(join(at, "slow"))) { response.write(body.slice(0, 5)); writeFileSync(join(at, "checking"), ""); } else response.end(body);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onTestFinished(() => { server.closeAllConnections(); server.close(); });
    const release = single("2.0.0", body), script = join(at, "run.mts");
    writeFileSync(join(at, "slow"), "");
    writeFileSync(script, `const real = globalThis.fetch;
globalThis.fetch = (url, init) => real("http://127.0.0.1:${(server.address() as AddressInfo).port}/", init);
const { installAgent } = await import(${JSON.stringify(resolve(__dirname, "../agent-install.ts"))});
await installAgent("claude", { home: ${JSON.stringify(at)}, releases: ${JSON.stringify([release])} });
`);
    const go = () => spawn(process.execPath, ["--import", "tsx", script], { cwd: resolve("."), stdio: "ignore" });
    const child = go();
    await vi.waitFor(() => expect(existsSync(join(at, "checking"))).toBe(true), { timeout: 20_000 });
    child.kill("SIGKILL");
    await once(child, "exit");
    expect(await installedReleases(at, "claude", [release])).toEqual([]);
    expect(left(at)).not.toBe("");
    rmSync(join(at, "slow"));
    const [code] = await once(go(), "exit") as [number];
    expect([code, await installedReleases(at, "claude", [release]), left(at)]).toEqual([0, [release], ""]);
  }, 60_000);
});

it("names one exact version of every agent for every system a host runs on", () => {
  for (const system of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "linux-x64-musl", "win32-x64"]) for (const provider of INSTALLABLE_AGENTS) {
    const releases = agentReleases(provider, system, "24.0.0");
    if (provider === "cursor" && system.startsWith("win32")) { expect(releases).toEqual([]); continue; }
    expect(releases.length, `${provider} ${system}`).toBeGreaterThan(0);
    for (const release of releases) {
      expect(release.url).toContain(release.version);
      for (const { url, digest } of [release, ...release.also ?? []]) {
        const { protocol, hostname } = new URL(url);
        expect([protocol, release.hosts.includes(hostname)]).toEqual(["https:", true]);
        expect(digest[1]).toMatch(digest[0] === "sha256" ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{128}$/);
      }
      expect(release.executableSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(release.bytes).toBeGreaterThan(provider === "cursor" ? 5_000_000 : 100_000_000);
      if (release.members) expect(release.members[0]).toBe(release.executable);
    }
  }
  expect(agentReleases("opencode", "win32-arm64")).toEqual([]);
  // Cursor's package asks for Node 22.13, and the host's own runs it.
  expect(["22.12.0", "22.13.0"].map(node => agentReleases("cursor", "linux-x64", node).length > 0)).toEqual([false, true]);
});
