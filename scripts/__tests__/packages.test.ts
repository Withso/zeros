import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { inventory } from "../internal-release/sign.mjs";
import { bundledFolders, bundledPackages, licenseTexts } from "../packages/licenses.mjs";
import { checkNative, sqliteForArm64Linux } from "../packages/native.mjs";
import { formOf, listName, keysIn, publicKeys, readList, SYSTEMS } from "../packages/packages.mjs";
import { githubRelease, publishPackages } from "../packages/publish.mjs";
import { signPackages } from "../packages/sign.mjs";

const commit = "a".repeat(40), run = "4711", sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const folder = () => { const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "zeros-packages-")); onTestFinished(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const trustedOf = (...keys: KeyObject[]) => keys.map(key => ({ kty: "OKP", crv: "Ed25519", x: createPublicKey(key).export({ format: "jwk" }).x! }));
const HOST = ["LICENSES.txt", "host.cjs", "pty.node", "sqlite.node", "zeros.cjs"], KEPT = ["node", "NODE-LICENSE", "zeros"];
/** What the three build jobs hand over. `node` runs `manager.cjs` and says which. */
function builds(version = 7, change: (facts: Record<string, unknown>, system: string) => void = () => {}, place = "alpha") {
  const root = folder();
  for (const system of SYSTEMS) {
    const dir = join(root, system, "files"), [platform, arch] = system.split("-");
    mkdirSync(dir, { recursive: true });
    for (const name of [...HOST, ...KEPT, "manager.cjs"]) writeFileSync(join(dir, name), name === "node" ? `#!/bin/sh\nfor last; do :; done\n[ "$2" != -e ] || exit 0\necho "ran $last with $2" | sed "s|/.*/||"\n` : `${name} of ${name === "host.cjs" ? version : system}`);
    const facts = { platform, arch, commit, run, place, version, name: `0.4.1-alpha.${version}`, compatibility: {}, files: HOST, start: ["pty.node"], standalone: KEPT, inventory: inventory(dir, readdirSync(dir).sort()) };
    change(facts, system);
    writeFileSync(join(root, system, "facts.json"), JSON.stringify(facts));
  }
  return root;
}
const key = () => generateKeyPairSync("ed25519").privateKey;
function signed(signer: KeyObject, version = 7) {
  const to = join(folder(), "signed");
  signPackages(builds(version), to, [signer], { commit, run, channel: "alpha", trusted: trustedOf(signer) });
  return to;
}
/** GitHub's release, in memory. */
function release(assets = new Map<string, string>()) {
  const log: string[] = [];
  let half: string | undefined;
  return { assets, log, half: (name: string) => { half = name; assets.set(name, ""); }, api: {
    create: () => { log.push("create"); },
    list: () => [...assets].map(([name, text]) => ({ id: name as never, name, size: text.length, state: name === half ? "starter" : "uploaded" })),
    read: (name: never) => assets.get(name)!,
    upload: (files: string[]) => { for (const file of files) { const name = file.split("/").at(-1)!; if (assets.has(name)) throw Error("already exists"); assets.set(name, readFileSync(file, "latin1")); log.push("upload " + name); } },
    rename: (from: never, to: string) => { assets.set(to, assets.get(from)!); assets.delete(from); log.push(`rename ${to}`); },
    remove: (name: never) => { assets.delete(name); if (name === half) half = undefined; log.push("remove " + name); },
  } };
}

it("signs only what this run built from this commit, unchanged, with the key that belongs to install.sh", () => {
  const signer = key(), into = () => join(folder(), "signed"), sign = (from: string, by = signer, change = {}) => signPackages(from, into(), [by], { commit, run, channel: "alpha", trusted: trustedOf(signer), ...change });
  expect(sign(builds())).toEqual({ version: 7, name: "0.4.1-alpha.7" });
  expect(() => sign(builds(), key())).toThrow("Put the first key back.");
  expect(() => sign(builds(), generateKeyPairSync("ed448").privateKey as never)).toThrow("isn't an Ed25519 key");
  for (const change of [{ commit: "b".repeat(40) }, { run: "4712" }, { commit: undefined }, { run: "" }]) expect(() => sign(builds(), signer, change)).toThrow("isn't from this run and commit");
  expect(() => sign(builds(7, (facts, system) => { if (system === "linux-arm64") facts.version = 8; }))).toThrow("different versions");
  expect(() => sign(builds(7, (facts, system) => { if (system === "linux-arm64") facts.arch = "x64"; }))).toThrow("another system");
  for (const tamper of [(dir: string) => writeFileSync(join(dir, "host.cjs"), "other"), (dir: string) => writeFileSync(join(dir, "extra"), "more"), (dir: string) => rmSync(join(dir, "LICENSES.txt"))]) {
    const from = builds();
    tamper(join(from, "linux-x64", "files"));
    expect(() => sign(from)).toThrow("changed on its way");
  }
  expect(() => sign(builds(7, (facts, system) => { if (system === "linux-arm64") facts.place = "production"; }))).toThrow("different versions");
  expect(() => sign(builds(7, facts => { delete facts.place; }))).toThrow("aren't for alpha");
  const missing = builds();
  rmSync(join(missing, "darwin-arm64"), { recursive: true });
  expect(() => sign(missing)).toThrow();
});

it("names every file by its checksum and leads to it by one signed list for each system", () => {
  const signer = key(), dir = signed(signer), trusted = trustedOf(signer);
  for (const system of SYSTEMS) {
    const text = readFileSync(join(dir, listName(system)), "utf8"), { header, files } = readList(text, trusted);
    expect(header).toBe(`zeros-host-v1 ${system.replace("-", " ")}`);
    // Everything in one record where nobody has a program that reads only the older ones.
    expect(files.map(file => file.name)).toEqual([...HOST, ...KEPT, "manager.cjs", "release.json", ...(formOf("alpha", system) === 1 ? ["update.json", "version.json"] : []), "bootstrap.json"].sort());
    for (const { digest, bytes } of files) { const data = readFileSync(join(dir, digest)); expect([sha(data), data.length]).toEqual([digest, bytes]); }
    expect(() => readList(text.replace("host.cjs", "hosT.cjs"), trusted)).toThrow("isn't signed");
    expect(() => readList(text, trustedOf(key()))).toThrow("isn't signed");
  }
});

it("signs a release with two keys while one takes over from the other, and with none that the place doesn't have", () => {
  const [first, spare] = [key(), key()], trusted = trustedOf(first, spare), into = join(folder(), "signed");
  const sign = (keys: KeyObject[], to = join(folder(), "signed")) => signPackages(builds(7, () => {}, "production"), to, keys, { commit, run, channel: "production", trusted });
  sign([spare, first], into);
  for (const system of SYSTEMS) {
    const { files } = readList(readFileSync(join(into, listName(system)), "utf8"), trusted), read = (name: string) => JSON.parse(readFileSync(join(into, files.find(file => file.name === name)!.digest), "utf8")) as { payload: string; signatures: { key: string; signature: string }[] };
    expect(files.map(file => file.name)).not.toContain("update.json");
    for (const [name, form] of [["release.json", "zeros.host.release.v2"], ["bootstrap.json", "zeros.host.bootstrap.v2"]] as const) {
      const { payload, signatures } = read(name);
      expect(signatures.map(({ signature }, at) => verify(null, Buffer.from(payload), createPublicKey([spare, first][at]!), Buffer.from(signature, "base64url")))).toEqual([true, true]);
      expect(signatures.map(signature => signature.key)).toEqual([spare, first].map(one => sha(createPublicKey(one).export({ type: "spki", format: "der" })).slice(0, 16)));
      expect(JSON.parse(payload)[0]).toBe(form);
    }
    const [, said] = JSON.parse(read("release.json").payload) as [string, { version: number; title: string; files: { name: string; start?: true }[] }];
    expect([said.version, said.title, said.files.filter(file => file.start).map(file => file.name)]).toEqual([7, "0.4.1-alpha.7", ["pty.node"]]);
    // The first version isn't named, so nobody has to keep it.
    expect(JSON.parse(read("bootstrap.json").payload)[1].files.map((file: { name: string }) => file.name)).toEqual(["zeros.cjs", ...KEPT]);
  }
  expect(() => sign([])).toThrow();
  expect(() => sign([first, key()])).toThrow("Nothing was signed");
  expect(SYSTEMS.map(system => [formOf("alpha", system), formOf("production", system)])).toEqual([[1, 2], [1, 2], [1, 2], [2, 2]]);
});

it("uploads what is new, then the lists, keeps three versions and never goes back", () => {
  const signer = key(), trusted = trustedOf(signer), github = release(new Map([["notes.txt", "somebody's own"]]));
  const publish = (version: number) => publishPackages(signed(signer, version), github.api as never, trusted);
  publish(7);
  const first = github.log.length;
  expect(github.log.slice(-SYSTEMS.length)).toEqual(SYSTEMS.map(system => `rename ${listName(system)}`));
  // Cut off while uploading: what is half there goes, what is there already isn't sent again.
  github.half("f".repeat(64));
  github.assets.set("zeros-linux-x64.next", "old");
  publish(8);
  expect(github.log.slice(first)).toContain("remove " + "f".repeat(64));
  const node = sha(readFileSync(join(builds(8), "linux-x64", "files", "node")));
  expect(github.log.filter(line => line === "upload " + node)).toHaveLength(1);
  publish(9);
  expect(() => publish(8)).toThrow("newer version");
  publish(9);
  expect(publish(10).kept).toEqual([10, 9, 8]);
  const names = [...github.assets.keys()], used = new Set<string>();
  expect(names).toContain("notes.txt");
  expect(names.filter(name => /-7$|\.next$/.test(name))).toEqual([]);
  for (const system of SYSTEMS) {
    expect(github.assets.get(listName(system))).toBe(github.assets.get(listName(system, 10)));
    for (const n of [8, 9, 10]) for (const { digest } of readList(github.assets.get(listName(system, n))!, trusted).files) { used.add(digest); expect(sha(Buffer.from(github.assets.get(digest)!, "latin1"))).toBe(digest); }
  }
  expect(names.filter(name => /^[a-f0-9]{64}$/.test(name)).sort()).toEqual([...used].sort());
});

it("has the same key and address in both install lines, and only plain letters for PowerShell", () => {
  const [sh, ps] = [readFileSync("install.sh", "utf8"), readFileSync("install.ps1", "utf8")];
  expect(/^ {2}\$key = '([A-Za-z0-9+/]{68})'/m.exec(ps)?.[1]).toBe(/^ {2}key=([A-Za-z0-9+/]{68})/m.exec(sh)?.[1]);
  expect(/^ {2}\$spare = '([A-Za-z0-9+/]*)'/m.exec(ps)![1]).toBe(/^ {2}spare=([A-Za-z0-9+/]*)/m.exec(sh)![1]);
  expect(/^ {2}\$from = '(.+)'$/m.exec(ps)?.[1]).toBe(/^ {2}from=(.+)$/m.exec(sh)?.[1]);
  // Windows PowerShell reads anything else in the letters of an old code page. And `exit` would close the person's window.
  expect([/^[\n -~]*$/.test(ps), /\bexit\b(?!`)/.test(ps.replace(/^ *#.*$/gm, "")), ps.trimEnd().endsWith("\nInstall-Zeros")]).toEqual([true, false, true]);
});

it("publishes nothing that isn't signed or that changed", () => {
  const signer = key(), trusted = trustedOf(signer);
  for (const tamper of [(dir: string) => { const file = readdirSync(dir).find(name => name.length === 64)!; writeFileSync(join(dir, file), "other"); },
    (dir: string) => cpSync(join(dir, listName("linux-x64")), join(dir, listName("linux-arm64"))), (dir: string) => writeFileSync(join(dir, listName("linux-x64")), "zeros-host-v1 linux x64\n")]) {
    const dir = signed(signer), github = release();
    tamper(dir);
    expect(() => publishPackages(dir, github.api as never, trusted)).toThrow();
    expect(github.log).toEqual([]);
  }
});

it("speaks to GitHub as its release needs it", () => {
  const calls: string[][] = [], answers: Record<string, string> = { "repos/o/r/releases/tags/zeros-alpha": '{"id":5}' };
  const api = githubRelease("o/r", "alpha", (...args: string[]) => { calls.push(args); return answers[args[1]!] ?? (args.includes("--slurp") ? '[[{"id":1,"name":"a","size":2,"state":"uploaded","extra":1}],[]]' : ""); });
  expect(api.list()).toEqual([{ id: 1, name: "a", size: 2, state: "uploaded" }]);
  api.rename(9, "zeros-linux-x64");
  api.remove(9);
  expect(calls.slice(-2)).toEqual([["api", "--method", "PATCH", "repos/o/r/releases/assets/9", "-f", "name=zeros-linux-x64"], ["api", "--method", "DELETE", "repos/o/r/releases/assets/9"]]);
});

it("reads the texts of what is bundled, and refuses an agent maker's package or one without a text", () => {
  const root = folder(), add = (id: string, files: Record<string, string>) => {
    const dir = join(root, "node_modules", id);
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries({ "package.json": JSON.stringify({ name: id, version: "1.0.0", license: "MIT" }), ...files })) writeFileSync(join(dir, name), text);
    return join(dir, "index.js");
  };
  const [a, b, bare, claude] = [add("a", { "LICENSE.md": "Free A", NOTICE: "Thanks" }), add("@s/b", { LICENSE: "Free A\n\nThanks" }), add("bare", {}), add("@anthropic-ai/claude-agent-sdk", { "LICENSE.md": "©" })];
  expect(bundledPackages([a, a.replace("index", "other"), b, "apps/desktop/src/x.ts"]).map(({ id }) => id)).toEqual(["a", "@s/b"]);
  expect(licenseTexts(bundledPackages([a, b]))).toContain("@s/b 1.0.0 (MIT)\na 1.0.0 (MIT)\n");
  // Code of others that we keep in our own folders has its licence beside it.
  const vendored = bundledFolders(["packages/protocol/src/crypto/noise/vendor/x/y.ts", "packages/protocol/src/crypto/noise/relay-noise.ts", a]);
  expect(vendored).toEqual([join(process.cwd(), "packages/protocol/src/crypto/noise/vendor")]);
  expect(licenseTexts([], vendored)).toContain("Code in packages/protocol/src/crypto/noise/vendor");
  expect(() => licenseTexts(bundledPackages([bare]))).toThrow("bare 1.0.0 has no licence text.");
  expect(() => licenseTexts(bundledPackages([claude]))).toThrow("can't be in a public package");
});

it.runIf(process.platform === "linux")("installs with one command only what the key signed, and leaves nothing behind when it can't", () => {
  const signer = key(), dir = signed(signer), home = folder(), bin = folder(), served = folder();
  cpSync(dir, served, { recursive: true });
  const sshOf = (one: KeyObject) => Buffer.concat([Buffer.from("\0\0\0\x0bssh-ed25519\0\0\0 ", "latin1"), Buffer.from(trustedOf(one)[0]!.x, "base64url")]).toString("base64"), ssh = sshOf(signer);
  // A curl that serves the folder. Wherever it is sent on to, the real one goes there only with HTTPS.
  const curl = (extra = "") => { writeFileSync(join(bin, "curl"), `#!/bin/sh\ncase " $* " in *" --proto =https --max-redirs 5 "*) ;; *) exit 1 ;; esac\nwhile [ $# -gt 0 ]; do case $1 in -o) out=$2; shift ;; --max-filesize) max=$2; shift ;; --proto|--max-redirs|--max-time) shift ;; -*) ;; *) url=$1 ;; esac; shift; done\nname=\${url##*/}\n${extra}\n[ -f "${served}/$name" ] || exit 22\ncp "${served}/$name" "$out"\n`); chmodSync(join(bin, "curl"), 0o700); };
  const script = readFileSync("install.sh", "utf8"), install = (text = script.replace(/^ {2}key=.*$/m, `  key=${ssh}`)) => {
    const done = spawnSync("/bin/sh", [], { input: text, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: home }, timeout: 60_000 });
    return { status: done.status, said: (done.stderr + done.stdout).trim().split("\n").at(-1), home: readdirSync(home) };
  };
  curl();
  expect(install()).toEqual({ status: 0, said: expect.stringMatching(/^ran install-user with .*manager\.cjs$/), home: [] });
  // The spare counts as well, a third one doesn't.
  const other = sshOf(key()), both = (first: string, spare: string) => script.replace(/^ {2}key=.*$/m, `  key=${first}`).replace(/^ {2}spare=.*$/m, `  spare=${spare}`);
  for (const text of [both(other, ssh), both(ssh, other)]) expect(install(text)).toMatchObject({ status: 0, home: [] });
  expect(install(both(other, sshOf(key())))).toMatchObject({ status: 1, said: expect.stringMatching(/signature does not match/), home: [] });
  // Without its last line, as after a broken download, nothing runs.
  expect(install(script.replace(/zeros_install\n$/, ""))).toMatchObject({ status: 0, said: "", home: [] });
  expect(install(script.replace(/^ {2}key=.*$/m, "  key="))).toMatchObject({ status: 1, said: "Zeros wasn't installed. There is no package yet." });
  const refused = (because: RegExp) => expect(install()).toEqual({ status: 1, said: expect.stringMatching(because), home: [] });
  expect(install(script.replace(/^ {2}key=.*$/m, `  key=${ssh}`).replace("--proto =https ", ""))).toMatchObject({ status: 1, said: expect.stringMatching(/could not be loaded/), home: [] });
  const system = `linux-${process.arch}`, list = readFileSync(join(served, listName(system)), "utf8"), host = readList(list, trustedOf(signer)).files.find(file => file.name === "host.cjs")!;
  writeFileSync(join(served, host.digest), "x".repeat(host.bytes));
  refused(/damaged on the way/);
  writeFileSync(join(served, host.digest), "x".repeat(host.bytes + 1));
  refused(/could not be loaded/);
  cpSync(join(dir, host.digest), join(served, host.digest));
  for (const changed of [list.replace("host.cjs", "../../x"), list.replace("zeros-host-v1", "zeros-host-v2"), "", list.slice(0, 200)]) { writeFileSync(join(served, listName(system)), changed); refused(/signature does not match/); }
  writeFileSync(join(served, listName(system)), readFileSync(join(served, listName(system === "linux-x64" ? "linux-arm64" : "linux-x64"))));
  refused(/That package is not for/);
  rmSync(join(served, listName(system)));
  refused(/could not be loaded/);
  // A system on which its Node can't start, such as Alpine: said in words, not by the shell alone.
  // The same where its Node starts, and one of the two native files doesn't load: here with this computer's own Node.
  for (const [version, node] of [[8, "#!/lib/no-such-loader\n"], [9, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`]] as const) {
    const unfit = builds(version), into = join(folder(), "signed");
    for (const name of SYSTEMS) {
      const facts = join(unfit, name, "facts.json"), files = join(unfit, name, "files");
      writeFileSync(join(files, "node"), node);
      writeFileSync(facts, JSON.stringify({ ...JSON.parse(readFileSync(facts, "utf8")), inventory: inventory(files, readdirSync(files).sort()) }));
    }
    signPackages(unfit, into, [signer], { commit, run, channel: "alpha", trusted: trustedOf(signer) });
    cpSync(into, served, { recursive: true });
    refused(/^Zeros wasn't installed\. Its program does not start on this system\. .* glibc 2\.34 such as Ubuntu 22\.04/);
  }
}, 120_000);

it("packs no native file that a Linux we name couldn't load, nor one that doesn't say what it needs", () => {
  const file = (...needs: string[]) => Buffer.from(["\x7fELF", "free", ...needs, "GLIBC_PRIVATE", "end"].join("\0"), "latin1");
  expect(() => checkNative("sqlite.node", file("GLIBC_2.17", "GLIBC_2.34", "GLIBCXX_3.4.29", "CXXABI_1.3.13"))).not.toThrow();
  expect(() => checkNative("sqlite.node", file("GLIBC_2.2.5", "GLIBC_2.38"))).toThrow("sqlite.node needs GLIBC_2.38. Our packages promise GLIBC_2.34.");
  expect(() => checkNative("pty.node", file("GLIBC_2.17", "GLIBCXX_3.4.31"))).toThrow("pty.node needs GLIBCXX_3.4.31.");
  for (const silent of [file(), file("GLIBCXX_3.4.22"), Buffer.alloc(0)]) expect(() => checkNative("pty.node", silent)).toThrow("pty.node doesn't say which glibc it needs.");
  // What the check is for: the file that better-sqlite3 brings.
  const brought = (system: string) => readFileSync(join(dirname(createRequire(import.meta.url).resolve("better-sqlite3/package.json")), "prebuilds", `${system}.node`));
  expect(() => checkNative("sqlite.node", brought("linux-x64"))).not.toThrow();
  expect(() => checkNative("sqlite.node", brought("linux-arm64"))).toThrow("sqlite.node needs GLIBC_2.38.");
  expect([sqliteForArm64Linux("linux", "x64"), sqliteForArm64Linux("darwin", "arm64")]).toEqual([null, null]);
});

it("says the same protocol number as every installed program of Alpha, whatever the app's own becomes", () => {
  const said = execFileSync(process.execPath, ["--import", "tsx", "scripts/internal-release/compatibility.ts"], { encoding: "utf8" });
  expect(JSON.parse(said)).toMatchObject({ protocol: 22 });
  expect(readFileSync("scripts/internal-release/compatibility.ts", "utf8")).not.toContain("PROTOCOL_VERSION");
});

it("has one address for the packages in install.sh and in the program", async () => {
  const { PACKAGES } = await import("../internal-release/place.mjs") as unknown as { PACKAGES: { alpha: string } };
  expect(/^ {2}from=(.*)$/m.exec(readFileSync("install.sh", "utf8"))![1] + "/").toBe(PACKAGES.alpha);
  expect(existsSync("install.sh") && execFileSync("sh", ["-n", "install.sh"], { encoding: "utf8" })).toBe("");
  const own = /^ {2}key=\S/m.test(readFileSync("install.sh", "utf8"));
  if (own) expect(publicKeys("alpha").map(({ x }) => x.length)).toEqual([43]); else expect(() => publicKeys("alpha")).toThrow("no public key");
  const line = /^ {2}key=(\S+)/m.exec(readFileSync("install.sh", "utf8"))![1]!;
  expect(keysIn(`  key=${line} # gitleaks:allow\n  spare=${line}\n`)).toHaveLength(2);
  for (const text of ["", "  key=\n", "  key=AAAA\n", `  key=${line}\n  spare=AAAA\n`]) expect(() => keysIn(text)).toThrow("no public key");
});

it.each([["alpha", "install.sh", "https:\\/\\/zeros-relay-alpha\\.[a-z0-9-]+\\.workers\\.dev"], ["production", "apps/web/public/install.sh", "https:\\/\\/relay\\.zeros\\.build"]])("is only on in %s once its install.sh has the key and its Relay has an address", (channel, script, relay) => {
  const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>, { enabled, ...rest } = json(`scripts/packages/${channel}.json`);
  expect([typeof enabled, rest]).toEqual(["boolean", {}]);
  const { origin } = json(`apps/relay/deploy/${channel}.json`);
  expect(origin).toMatch(new RegExp(enabled ? `^${relay}$` : `^(?:${relay})?$`));
  expect(readFileSync(script, "utf8")).toMatch(enabled ? /^ {2}key=AAAAC3NzaC1lZDI1NTE5\S+ # gitleaks:allow$/m : /^ {2}key=/m);
});

it("puts no other letter right behind a variable: a Mac's own shell would take its first byte as part of the name", () => {
  const trap = /\$[A-Za-z_][A-Za-z0-9_]*[^\t -~]/;
  expect(['for $os $arch…', 'for $os ${arch}…'].map(line => trap.test(line))).toEqual([true, false]);
  const files = execFileSync("git", ["ls-files", "*.sh", ".github/workflows/*.yml", ".github/actions/**/*.yml"], { encoding: "utf8" }).split("\n").filter(file => file && existsSync(file));
  expect(files).toEqual(expect.arrayContaining(["install.sh", "scripts/packages/try.sh", ".github/workflows/packages.yml", "apps/web/public/install.sh"]));
  expect(files.flatMap(file => readFileSync(file, "utf8").split("\n").flatMap((line, at) => trap.test(line) && !/^\s*#/.test(line) ? [`${file}:${at + 1}`] : []))).toEqual([]);
});
