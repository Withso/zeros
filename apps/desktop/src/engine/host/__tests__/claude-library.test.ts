import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as bundled from "@anthropic-ai/claude-agent-sdk";
import { agentFolder } from "../agent-install";
import { filesDigest } from "../installed-files";

const state = vi.hoisted(() => ({ releases: null as unknown }));
vi.mock("../agent-releases", async original => { const real = await original<typeof import("../agent-releases")>(); return { ...real, get claudeLibraries() { return state.releases ?? real.claudeLibraries; } }; });
import { CLAUDE, claudeLibraries, type AgentRelease } from "../agent-releases";

const FOLDER = "node_modules/@anthropic-ai/claude-agent-sdk", sha = (data: Buffer | string, kind = "sha256") => createHash(kind).update(data).digest("hex");
let home: string, tarball: Buffer, asked: string[], answer: () => Response;
/** A library of npm's shape in place of the real one, and the release that names it. */
function library(version: string, says: string): AgentRelease {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "claude-library-")), files = { "package.json": JSON.stringify({ version }), "LICENSE.md": "©", "sdk.mjs": `export const query = () => ${JSON.stringify(says)};` };
  for (const root of ["package", join("out", FOLDER)]) { mkdirSync(join(dir, root), { recursive: true }); for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, root, name), text); }
  writeFileSync(join(dir, "package", "bridge.mjs"), "not taken");
  execFileSync("tar", ["-czf", "a.tgz", "package"], { cwd: dir });
  tarball = readFileSync(join(dir, "a.tgz"));
  const release = { ...claudeLibraries[0]!, version, bytes: tarball.length, digest: ["sha512", sha(tarball, "sha512")] as const, executableSha256: sha(files["sdk.mjs"]), filesSha256: filesDigest(join(dir, "out"))! };
  rmSync(dir, { recursive: true });
  return release;
}
beforeEach(() => {
  home = mkdtempSync(join(realpathSync.native(tmpdir()), "claude-home-"));
  state.releases = null;
  state.releases = [library("9.9.9", "from npm")];
  asked = [];
  answer = () => new Response(new Uint8Array(tarball));
  vi.stubGlobal("fetch", async (url: string) => { asked.push(url); return answer(); });
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllGlobals();
  execFileSync("chmod", ["-R", "u+w", home]);
  rmSync(home, { recursive: true, force: true });
});
const modules = async () => ({ ...await import("../claude-library"), ...await import("../../agents/adapters/claude-sdk/library") });
const parts = () => dirname(dirname(agentFolder(home, "claude-library", claudeLibraries[0]!)));
const there = () => execFileSync("find", [home, "-type", "f"], { encoding: "utf8" }).split("\n").filter(name => name && !/\.lock$/.test(name));

it("belongs to the release that names Claude's program, and is what npm has under that version", () => {
  state.releases = null;
  const entry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"), { version, claudeCodeVersion } = JSON.parse(readFileSync(join(dirname(entry), "package.json"), "utf8")) as Record<string, string>;
  const [release] = claudeLibraries;
  // Taken over together: this release, the package the app is built with, and the program (agent-releases.ts).
  expect([release!.version, claudeCodeVersion]).toEqual([version, CLAUDE]);
  expect(sha(readFileSync(join(dirname(entry), "sdk.mjs")))).toBe(release!.executableSha256);
  expect(release!.url).toBe(`https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-${version}.tgz`);
});

it("stands in for the library with what Zeros uses of it, and nothing until it is loaded", async () => {
  const { query, LEGACY_TOOL_NAME_ALIASES } = await modules();
  expect(() => query({ prompt: "x" })).toThrow("isn't loaded");
  const agents = (list: object) => Object.entries(list).filter(([, name]) => name === "Agent");
  expect(agents(LEGACY_TOOL_NAME_ALIASES)).toEqual(agents(bundled.LEGACY_TOOL_NAME_ALIASES));
});

it.runIf(process.platform !== "win32")("fetches it once from npm, loads it, and finds it again after a restart", async () => {
  const first = await modules();
  await Promise.all([first.claudeLibrary({ home }, true), first.claudeLibrary({ home }, true)]);
  expect(first.query({ prompt: "x" })).toBe("from npm");
  expect(asked).toEqual([claudeLibraries[0]!.url]);
  expect(there().map(name => name.split("/").at(-1)).sort()).toEqual(["LICENSE.md", "package.json", "sdk.mjs"]);
  vi.resetModules();
  const again = await modules();
  await again.claudeLibrary({ home }, true);
  expect(again.query({ prompt: "x" })).toBe("from npm");
  expect(asked).toHaveLength(1);
  // The next version takes over, and this one stays for whoever goes back.
  state.releases = [library("9.9.10", "newer"), ...state.releases as AgentRelease[]];
  vi.resetModules();
  const next = await modules();
  await next.claudeLibrary({ home }, true);
  expect(next.query({ prompt: "x" })).toBe("newer");
  expect(readdirSync(parts()).sort()).toEqual(["9.9.10", "9.9.9"]);
}, 60_000);

it.runIf(process.platform !== "win32")("says in words why it isn't there, leaves nothing half and tries again", async () => {
  const { claudeLibrary, query } = await modules();
  const good = tarball;
  for (const broken of [() => { throw new TypeError("fetch failed"); }, () => new Response(null, { status: 503 }), () => new Response(new Uint8Array(good.subarray(0, 40))), () => new Response(new Uint8Array(Buffer.alloc(good.length)))]) {
    answer = broken;
    await expect(claudeLibrary({ home }, true)).rejects.toThrow("Claude needs its library from npm, by Anthropic. It couldn't be loaded. Check that this computer reaches registry.npmjs.org.");
    expect(there()).toEqual([]);
  }
  answer = () => new Response(new Uint8Array(good));
  await claudeLibrary({ home }, true);
  expect(query({ prompt: "x" })).toBe("from npm");
}, 60_000);

it.runIf(process.platform !== "win32")("ends the loading with the last chat that waits for it, not with the first one's Stop", async () => {
  const { claudeLibrary, query } = await modules(), [first, second, alone] = [new AbortController(), new AbortController(), new AbortController()];
  const said = (signal: AbortSignal) => claudeLibrary({ home, signal }, true).then(() => "loaded", error => (error as Error).name);
  let send = () => {}, ended = 0;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => new Promise<Response>((done, fail) => {
    asked.push(url);
    send = () => done(answer());
    init.signal!.addEventListener("abort", () => { ended++; fail(init.signal!.reason); });
  }));
  // Nobody else waits, so its Stop ends the loading too, and the next chat starts anew.
  const stopped = said(alone.signal);
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  alone.abort();
  expect([await stopped, await vi.waitFor(() => { expect(ended).toBe(1); return ended; }), there()]).toEqual(["AbortError", 1, []]);
  const one = said(first.signal), two = said(second.signal);
  await vi.waitFor(() => expect(asked).toHaveLength(2));
  first.abort();
  expect(await one).toBe("AbortError");
  send();
  expect(await two).toBe("loaded");
  expect([query({ prompt: "x" }), asked.length, ended]).toEqual(["from npm", 2, 1]);
}, 60_000);

it.runIf(process.platform !== "win32")("uses the version before while npm is out of reach after an update, if it is whole", async () => {
  await (await modules()).claudeLibrary({ home }, true);
  state.releases = [library("9.9.10", "newer"), ...state.releases as AgentRelease[]];
  const newer = tarball, before = join(agentFolder(home, "claude-library", claudeLibraries[1]!), FOLDER, "sdk.mjs");
  answer = () => { throw new TypeError("fetch failed"); };
  vi.resetModules();
  const without = await modules();
  await without.claudeLibrary({ home }, true);
  expect(without.query({ prompt: "x" })).toBe("from npm");
  // From the next start on the newer one, once npm answers.
  answer = () => new Response(new Uint8Array(newer));
  vi.resetModules();
  const again = await modules();
  await again.claudeLibrary({ home }, true);
  expect(again.query({ prompt: "x" })).toBe("newer");
  // Neither a missing nor a changed one is taken for it.
  execFileSync("chmod", ["-R", "u+w", home]);
  writeFileSync(before, "export const query = () => 'changed';");
  rmSync(agentFolder(home, "claude-library", claudeLibraries[0]!), { recursive: true });
  answer = () => { throw new TypeError("fetch failed"); };
  vi.resetModules();
  await expect((await modules()).claudeLibrary({ home }, true)).rejects.toThrow("It couldn't be loaded. Check that this computer reaches registry.npmjs.org.");
}, 60_000);

it("does nothing in a package that holds the library", async () => {
  await (await modules()).claudeLibrary({ home });
  expect([asked, existsSync(parts())]).toEqual([[], false]);
});
