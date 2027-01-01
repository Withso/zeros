import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtFiles, publishRelease, recordFiles } from "./production-release";
import { productionReleaseMain } from "./production-release-cli";

const sha = "a".repeat(40), other = "b".repeat(40), repository = "example/project", version = "0.1.36", branch = `release/${version}`, tag = `v${version}`;
const [dmg, zip, blockmap] = builtFiles(version) as [string, string, string, string];
const digest = (bytes: string | Buffer, algorithm = "sha256", encoding: "hex" | "base64" = "hex") => createHash(algorithm).update(bytes).digest(encoding);
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

const feed = (patch: { version?: string; path?: string; sha512?: string; size?: number } = {}) => {
  const bytes = `bytes of ${zip}\n`, row = { version, path: zip, sha512: digest(bytes, "sha512", "base64"), size: bytes.length, ...patch };
  return `version: ${row.version}\nfiles:\n  - url: ${row.path}\n    sha512: ${row.sha512}\n    size: ${row.size}\npath: ${row.path}\nsha512: ${row.sha512}\n`;
};
async function build() {
  const directory = await mkdtemp(join(tmpdir(), "zeros-production-release-")); directories.push(directory);
  for (const name of [dmg, zip, blockmap]) await writeFile(join(directory, name), `bytes of ${name}\n`);
  await writeFile(join(directory, "latest-mac.yml"), feed());
  return directory;
}

type Asset = { name: string; state: string; digest: string; browser_download_url?: string };
type Row = { id: number; tag_name: string; draft: boolean; prerelease: boolean; target_commitish: string; author: { login: string }; assets: Asset[] };
/** GitHub's releases as this code sees them. `stop` ends the job right after that step. */
async function fixture() {
  const directory = await build(), files = await recordFiles(version, directory);
  await writeFile(join(directory, "release-ledger.json"), '{"this":"release"}\n');
  await writeFile(join(directory, "notes.md"), "notes\n");
  const live = { id: 1, tag_name: "v0.1.35", draft: false, prerelease: false, target_commitish: other, author: { login: "github-actions[bot]" }, assets: [] };
  const github = { releases: [live] as Row[], tags: { "v0.1.35": other, rc: other } as Record<string, string>, latest: 1, next: 2, log: [] as string[],
    stop: "" as "" | "upload" | "publish", identity: { channel: "production", sourceSha: sha, ready: true } as Record<string, unknown>, corrupt: "" };
  const deps = {
    read: vi.fn(async (path: string) => {
      if (path === "/releases/latest") return github.releases.find(row => row.id === github.latest);
      if (path.startsWith("/releases/")) return github.releases.find(row => row.id === Number(path.slice("/releases/".length)));
      if (path.startsWith("/git/matching-refs/tags/")) return Object.entries(github.tags).filter(([name]) => name.startsWith(path.slice("/git/matching-refs/tags/".length)))
        .map(([name, object]) => ({ ref: `refs/tags/${name}`, object: { sha: object } }));
      throw new Error(`unexpected ${path}`);
    }),
    releases: vi.fn(async (name: string) => github.releases.filter(row => row.tag_name === name).map(row => row.id)),
    remove: vi.fn(async (id: number) => { github.log.push(`remove ${id}`); github.releases = github.releases.filter(row => row.id !== id); }),
    publish: vi.fn(async (id: number, body: Record<string, unknown>) => {
      expect(body).toEqual({ draft: false, prerelease: false, make_latest: "true" });
      const row = github.releases.find(entry => entry.id === id)!;
      row.draft = false; github.latest = id; github.tags[row.tag_name] ??= row.target_commitish; github.log.push(`publish ${row.tag_name}`);
      if (github.stop === "publish") throw new Error("runner lost");
    }),
    gh: vi.fn(async (args: string[]) => {
      if (args[1] === "download") {
        const target = args[args.indexOf("--dir") + 1]!;
        await writeFile(join(target, "release-ledger.json"), '{"published":"earlier"}\n');
        return "";
      }
      expect(args.slice(0, 3)).toEqual(["release", "create", tag]);
      expect(args).toContain("--draft"); expect(args).not.toContain("--latest");
      const paths = args.filter(value => value.startsWith(directory) && !value.endsWith("notes.md"));
      const assets = await Promise.all(paths.map(async path => ({ name: basename(path), state: "uploaded",
        digest: `sha256:${basename(path) === github.corrupt ? "0".repeat(64) : digest(await readFile(path))}` })));
      github.log.push("draft");
      github.releases.push({ id: github.next++, tag_name: tag, draft: true, prerelease: false, target_commitish: args[args.indexOf("--target") + 1]!,
        author: { login: "github-actions[bot]" }, assets: github.stop === "upload" ? assets.slice(0, 2) : assets });
      if (github.stop === "upload") throw new Error("runner lost");
      return "";
    }),
    identity: vi.fn(async () => github.identity),
    pause: async () => {},
  };
  const input = { version, repository, branch, sourceSha: sha, directory, files, notesFile: join(directory, "notes.md") };
  const release = () => github.releases.filter(row => row.tag_name === tag);
  return { directory, files, github, deps, input, release, live };
}

describe("the files of a release", () => {
  it("records the digest of every built file", async () => {
    const files = await recordFiles(version, await build());
    expect(Object.keys(files)).toEqual([dmg, zip, blockmap, "latest-mac.yml"]);
    expect(files[zip]).toBe(digest(`bytes of ${zip}\n`));
  });
  it.each([
    ["another version", { version: "0.1.35" }], ["another file", { path: "Zeros-0.1.35-arm64-mac.zip" }],
    ["another checksum", { sha512: digest("other", "sha512", "base64") }], ["another size", { size: 1 }],
  ])("refuses a feed that names %s, which an installed app would reject", async (_name, patch) => {
    const directory = await build(); await writeFile(join(directory, "latest-mac.yml"), feed(patch));
    await expect(recordFiles(version, directory)).rejects.toThrow(/feed/i);
  });
  it("refuses a missing file and a version that isn't X.Y.Z", async () => {
    const directory = await build(); await rm(join(directory, blockmap));
    await expect(recordFiles(version, directory)).rejects.toThrow();
    expect(() => builtFiles("0.1.36-rc.1")).toThrow(/X\.Y\.Z/);
  });
});

describe("publishing a Production release", () => {
  it("uploads everything to a draft, checks it, and only then makes it Latest", async () => {
    const f = await fixture();
    await expect(publishRelease(f.input, f.deps)).resolves.toBe("published");
    expect(f.github.log).toEqual(["draft", `publish ${tag}`]);
    expect(f.release()).toMatchObject([{ draft: false, target_commitish: sha }]);
    expect(f.release()[0]!.assets.map(asset => asset.name).sort()).toEqual([dmg, zip, blockmap, "latest-mac.yml", "Zeros-arm64.dmg", "release-ledger.json"].sort());
    expect(f.github.tags[tag]).toBe(sha);
    // The website's download is the same dmg under a constant name.
    expect(await readFile(join(f.directory, "Zeros-arm64.dmg"), "utf8")).toBe(`bytes of ${dmg}\n`);
    // Nothing else on GitHub changes, the retired rc prerelease included.
    expect(f.github.releases[0]).toEqual(f.live); expect(f.github.tags.rc).toBe(other);
  });

  it("refuses files that differ from the ones that were signed, notarized and recorded", async () => {
    const f = await fixture(); await writeFile(join(f.directory, zip), "replaced\n");
    await expect(publishRelease(f.input, f.deps)).rejects.toThrow(/differs/);
    expect(f.github.log).toEqual([]);
  });

  it("refuses a list of other files, another branch, and a tag on another commit", async () => {
    const f = await fixture(), { [blockmap]: _, ...fewer } = f.files;
    await expect(publishRelease({ ...f.input, files: fewer }, f.deps)).rejects.toThrow(/different files/);
    await expect(publishRelease({ ...f.input, branch: "release/0.1.35" }, f.deps)).rejects.toThrow(/branch/);
    f.github.tags[tag] = other;
    await expect(publishRelease(f.input, f.deps)).rejects.toThrow(/tag/);
    expect(f.github.log).toEqual([]);
  });

  it.each([{ sourceSha: other }, { ready: false }, { channel: "alpha" }])("leaves a draft that nobody sees while the server runs %j", async patch => {
    const f = await fixture(); Object.assign(f.github.identity, patch);
    await expect(publishRelease(f.input, f.deps)).rejects.toThrow(/server/);
    expect(f.release()).toMatchObject([{ draft: true }]); expect(f.github.latest).toBe(1); expect(f.github.tags[tag]).toBeUndefined();
  });

  it("refuses an upload that arrived with other bytes", async () => {
    const f = await fixture(); f.github.corrupt = zip;
    await expect(publishRelease(f.input, f.deps)).rejects.toThrow(/differ/);
    expect(f.github.latest).toBe(1); expect(f.github.log).toEqual(["draft"]);
  });

  it("starts over after a try that broke off during the upload", async () => {
    const f = await fixture(); f.github.stop = "upload";
    await expect(publishRelease(f.input, f.deps)).rejects.toThrow();
    expect(f.github.latest).toBe(1);
    f.github.stop = "";
    await expect(publishRelease(f.input, f.deps)).resolves.toBe("published");
    expect(f.github.log).toEqual(["draft", "remove 2", "draft", `publish ${tag}`]);
    expect(f.release()).toHaveLength(1);
  });

  it("never touches a release that is already out: a second try confirms it and keeps its ledger", async () => {
    const f = await fixture(); f.github.stop = "publish";
    await expect(publishRelease(f.input, f.deps)).rejects.toThrow();
    f.github.stop = ""; f.github.log.length = 0;
    const before = structuredClone(f.release());
    await expect(publishRelease(f.input, f.deps)).resolves.toBe("already published");
    expect(f.github.log).toEqual([]); expect(f.release()).toEqual(before);
    expect(await readFile(join(f.directory, "release-ledger.json"), "utf8")).toBe('{"published":"earlier"}\n');
  });

  it("refuses a second try with other files or another commit, and leaves the published release alone", async () => {
    const f = await fixture(); await publishRelease(f.input, f.deps); f.github.log.length = 0;
    const before = structuredClone(f.release());
    await writeFile(join(f.directory, dmg), "stapled again\n");
    const files = { ...f.files, [dmg]: digest("stapled again\n") };
    await expect(publishRelease({ ...f.input, files }, f.deps)).rejects.toThrow(/already published/);
    f.github.tags[tag] = other;
    await expect(publishRelease({ ...f.input, files }, f.deps)).rejects.toThrow(/another commit/);
    expect(f.github.log).toEqual([]); expect(f.release()).toEqual(before);
  });

  it("leaves a person's own draft for this version alone", async () => {
    const f = await fixture();
    f.github.releases.push({ id: 90, tag_name: tag, draft: true, prerelease: false, target_commitish: "main", author: { login: "someone" }, assets: [] });
    await expect(publishRelease(f.input, f.deps)).resolves.toBe("published");
    expect(f.github.releases.find(row => row.id === 90)).toMatchObject({ draft: true });
    expect(f.github.log).toEqual(["draft", `publish ${tag}`]);
  });

  it("reports a release that GitHub doesn't serve as Latest", async () => {
    const f = await fixture(), publish = f.deps.publish.getMockImplementation()!;
    f.deps.publish.mockImplementation(async (id, body) => { await publish(id, body); f.github.latest = 1; });
    await expect(publishRelease(f.input, f.deps)).rejects.toThrow(/Latest/);
  });
});

describe("production release cli", () => {
  const env = { RELEASE_CHANNEL: "production", RELEASE_SHA: sha, GITHUB_SHA: sha, RELEASE_BRANCH: branch, GITHUB_REPOSITORY: repository,
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/release.yml@refs/heads/${branch}` };
  it("records the files as one line for the publishing job", async () => {
    const directory = await build(), output = join(directory, "output");
    await writeFile(output, "");
    await productionReleaseMain(["--record"], { ...env, GITHUB_OUTPUT: output }, { directory });
    const line = (await readFile(output, "utf8")).trimEnd();
    expect(line.startsWith("files={")).toBe(true);
    expect(JSON.parse(line.slice("files=".length))).toEqual(await recordFiles(version, directory));
  });
  it("finds a release past the first page of GitHub's list and only confirms it", async () => {
    const f = await fixture(); await publishRelease(f.input, f.deps);
    const [out] = f.release(), asked: string[] = [], ran: string[][] = [];
    const fetcher: typeof fetch = async (url, init) => {
      asked.push(`${init?.method ?? "GET"} ${String(url)}`);
      if (String(url) === "https://api.github.com/graphql") {
        const { variables } = JSON.parse(String(init!.body));
        expect(variables).toMatchObject({ owner: "example", name: "project" });
        return Response.json({ data: { repository: { releases: variables.after === null
          ? { nodes: [{ databaseId: 1, tagName: "v0.1.35" }], pageInfo: { hasNextPage: true, endCursor: "next" } }
          : { nodes: [{ databaseId: out!.id, tagName: tag }], pageInfo: { hasNextPage: false, endCursor: null } } } } });
      }
      if (String(url).endsWith(`/releases/${out!.id}`)) return Response.json(out);
      if (String(url).endsWith(`/git/matching-refs/tags/${tag}`)) return Response.json([{ ref: `refs/tags/${tag}`, object: { sha } }]);
      throw new Error(`unexpected ${url}`);
    };
    await productionReleaseMain(["--publish", f.input.notesFile], { ...env, RELEASE_FILES: JSON.stringify(f.files) }, { directory: f.directory, fetch: fetcher,
      command: async (file, args) => { ran.push([file, ...args]); return ""; } });
    expect(ran.map(args => args.slice(0, 4))).toEqual([["gh", "release", "download", tag]]);
    expect(asked.filter(line => !line.startsWith("GET ") && !line.endsWith("/graphql"))).toEqual([]);
  });
  it("runs only in release.yml, only for Production, and only with the recorded files", async () => {
    const directory = await build();
    await expect(productionReleaseMain(["--record"], { ...env, GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/${branch}` }, { directory })).rejects.toThrow(/Only release\.yml/);
    await expect(productionReleaseMain(["--record"], { ...env, RELEASE_CHANNEL: "alpha", RELEASE_BRANCH: "main" }, { directory })).rejects.toThrow(/Production/);
    for (const RELEASE_FILES of [undefined, "", "not json", "{}", JSON.stringify({ [zip]: "short" })])
      await expect(productionReleaseMain(["--publish", "notes.md"], { ...env, RELEASE_FILES }, { directory })).rejects.toThrow(/recorded files/);
    await expect(productionReleaseMain(["--publish"], env, { directory })).rejects.toThrow(/Usage/);
  });
});
