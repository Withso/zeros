// Publishes a Production release: the files one release.yml run built, signed and
// notarized, as vX.Y.Z marked Latest.
//
// The notarize job records their digests and hands them to the publish job as a job
// output, which no later artifact upload or release edit can change. Everything goes
// into a draft first. Nobody sees it until its uploaded bytes and the live Production
// server have been checked, and one request then publishes it as Latest. A release
// that is already out is only confirmed, never deleted or changed, because installed
// apps download from it.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { z } from "zod";
import { DIGEST, requireCheck, SHA } from "./contracts";
import { poll, sleep } from "./io";

const { load } = createRequire(import.meta.url)("js-yaml") as { load(value: string): unknown };
const FEED = "latest-mac.yml", LEDGER = "release-ledger.json";
/** The website's download link uses this constant name (apps/marketing/src/lib/site.ts). */
const DOWNLOAD = "Zeros-arm64.dmg";
const AUTHOR = "github-actions[bot]";

/** What one build ships, as electron-builder names it. */
export function builtFiles(version: string): string[] {
  requireCheck(/^\d+\.\d+\.\d+$/.test(version), "A Production version must be X.Y.Z");
  return [`Zeros-${version}-arm64.dmg`, `Zeros-${version}-arm64-mac.zip`, `Zeros-${version}-arm64-mac.zip.blockmap`, FEED];
}

export const RecordedFiles = z.record(z.string(), z.string().regex(DIGEST));
export type RecordedFiles = z.infer<typeof RecordedFiles>;

async function hash(path: string, algorithm = "sha256", encoding: "hex" | "base64" = "hex"): Promise<string> {
  const digest = createHash(algorithm);
  for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
  return digest.digest(encoding);
}

const Feed = z.object({ version: z.string(), path: z.string(), sha512: z.string(),
  files: z.array(z.object({ url: z.string(), sha512: z.string(), size: z.number() })) });

/** The digests of the finished files, once the feed describes an update that an installed app accepts. */
export async function recordFiles(version: string, directory: string): Promise<RecordedFiles> {
  const [, zip] = builtFiles(version) as [string, string];
  const feed = Feed.safeParse(load(await readFile(join(directory, FEED), "utf8")));
  requireCheck(feed.success && feed.data.version === version && feed.data.path === zip, "The update feed names another version or file");
  const sha512 = await hash(join(directory, zip), "sha512", "base64"), { size } = await stat(join(directory, zip));
  requireCheck(feed.data.sha512 === sha512 && feed.data.files.some(file => file.url === zip && file.sha512 === sha512 && file.size === size),
    "The update feed's checksum or size differs from the update file");
  return digests(builtFiles(version), directory);
}

async function digests(names: string[], directory: string): Promise<RecordedFiles> {
  const files: RecordedFiles = {};
  for (const name of names) files[name] = await hash(join(directory, name));
  return files;
}

const Release = z.object({ id: z.number().int().positive(), tag_name: z.string(), draft: z.boolean(), prerelease: z.boolean(), target_commitish: z.string(),
  author: z.object({ login: z.string() }).nullable(), assets: z.array(z.object({ name: z.string(), state: z.string(), digest: z.string().nullish() })) });
type Release = z.infer<typeof Release>;

export type PublishInput = { version: string; repository: string; branch: string; sourceSha: string; directory: string; files: RecordedFiles; notesFile: string };
export type PublishDependencies = {
  /** Authenticated GitHub REST read of a repository path. */
  read(path: string): Promise<unknown>;
  /** The ids of all releases of a tag, drafts included. */
  releases(tag: string): Promise<number[]>;
  remove(id: number): Promise<unknown>;
  publish(id: number, body: { draft: false; prerelease: false; make_latest: "true" }): Promise<unknown>;
  gh(args: string[]): Promise<unknown>;
  /** The live Production control plane's `/v1/release-identity`. */
  identity(): Promise<unknown>;
  pause?: typeof sleep;
};

export async function publishRelease(input: PublishInput, deps: PublishDependencies): Promise<"published" | "already published"> {
  const { version, sourceSha, directory, files } = input, tag = `v${version}`, names = builtFiles(version);
  requireCheck(input.branch === `release/${version}` && SHA.test(sourceSha), "The release branch doesn't name this version");
  requireCheck(same(Object.keys(files), names), "The build recorded different files");
  const local = await digests(names, directory);
  for (const name of names) requireCheck(local[name] === files[name], `${name} differs from the file that was signed and notarized`);

  const releases = async () => {
    const rows: Release[] = [];
    for (const id of await deps.releases(tag)) {
      const row = Release.safeParse(await deps.read(`/releases/${id}`));
      requireCheck(row.success && row.data.id === id && row.data.tag_name === tag, "GitHub's releases couldn't be read");
      rows.push(row.data);
    }
    return rows;
  };
  const tagged = async () => {
    const refs = z.array(z.object({ ref: z.string(), object: z.object({ sha: z.string() }) })).safeParse(await deps.read(`/git/matching-refs/tags/${tag}`));
    requireCheck(refs.success, "GitHub's tags couldn't be read");
    return refs.data.find(row => row.ref === `refs/tags/${tag}`)?.object.sha;
  };
  const wait = <T>(read: () => Promise<T | false>) => poll(read, { attempts: 12, sleep: deps.pause }).catch(() => null);

  const existing = await releases(), out = existing.find(row => !row.draft), at = await tagged();
  requireCheck(at === undefined || at === sourceSha, `The tag ${tag} belongs to another commit`);
  const expected: RecordedFiles = { ...files, [DOWNLOAD]: files[names[0]!]! };
  if (out) {
    requireCheck(at === sourceSha && !out.prerelease && holds(out, expected, [LEDGER]), `${tag} is already published with other files; it stays as it is`);
    // The ledger built for this try has a later time than the published one, which stays.
    await deps.gh(["release", "download", tag, "--repo", input.repository, "--pattern", LEDGER, "--dir", directory, "--clobber"]);
    return "already published";
  }

  // An earlier try of this job can leave its draft behind. Nobody has seen it.
  for (const row of existing) if (row.author?.login === AUTHOR) await deps.remove(row.id);
  const kept = new Set(existing.map(row => row.id));
  await copyFile(join(directory, names[0]!), join(directory, DOWNLOAD));
  expected[LEDGER] = await hash(join(directory, LEDGER));
  await deps.gh(["release", "create", tag, "--repo", input.repository, "--draft", "--target", sourceSha, "--title", `Zeros ${tag}`, "--notes-file", input.notesFile,
    ...Object.keys(expected).map(name => join(directory, name))]);
  const draft = await wait(async () => (await releases()).find(row => row.draft && row.author?.login === AUTHOR && !kept.has(row.id)) ?? false);
  requireCheck(draft, "The draft release couldn't be read back");
  requireCheck(draft.target_commitish === sourceSha && holds(draft, expected), "The uploaded files differ from the ones that were signed and notarized");

  const live = z.object({ channel: z.literal("production"), sourceSha: z.literal(sourceSha), ready: z.literal(true) }).safeParse(await deps.identity());
  requireCheck(live.success, "The Production server isn't running this release's commit; nothing was published");
  await deps.publish(draft.id, { draft: false, prerelease: false, make_latest: "true" });

  requireCheck(await wait(async () => await tagged() === sourceSha), `${tag} is published, but its tag isn't at the released commit`);
  requireCheck(await wait(async () => (await deps.read("/releases/latest") as { id?: unknown } | null)?.id === draft.id), `${tag} is published, but GitHub doesn't serve it as Latest`);
  return "published";
}

const same = (left: string[], right: string[]) => [...left].sort().join("\n") === [...right].sort().join("\n");

/** Whether a release carries exactly these bytes, and `also` whatever its bytes. */
function holds(release: Release, files: RecordedFiles, also: string[] = []): boolean {
  return same(release.assets.map(asset => asset.name), [...Object.keys(files), ...also]) &&
    release.assets.every(asset => asset.state === "uploaded" && (also.includes(asset.name) || asset.digest === `sha256:${files[asset.name]}`));
}
