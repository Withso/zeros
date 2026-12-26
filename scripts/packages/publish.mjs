// Puts signed packages into their GitHub release: `node scripts/packages/publish.mjs <signed folder>`. It has no key, so
// all it can do with a file is upload it. New files go first, then each system's list, which names them.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digest } from "../internal-release/sign.mjs";
import { channelOf, CHANNELS, listName, publicKeys, readList, SYSTEMS } from "./packages.mjs";

const KEEP = 3, DIGEST = /^[a-f0-9]{64}$/;

/** The release over `gh`. `rename` is what replaces a list: its old one is gone for a moment only. */
export function githubRelease(repository, channel, gh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })) {
  const assets = `repos/${repository}/releases/assets`, { tag, title, from } = CHANNELS[channel];
  return {
    // A prerelease is never the repository's latest one, where the app looks for its own newest version.
    create(commit) {
      try { gh("release", "view", tag, "--repo", repository, "--json", "id"); } catch {
        gh("release", "create", tag, "--repo", repository, "--target", commit, "--prerelease", "--title", `${title} for other computers`,
          "--notes", `The packages behind \`install.sh\` and \`install.ps1\`. Each file is named by its checksum. Install with:\n\n\`\`\`sh\ncurl -fsSL ${from}install.sh | sh\n\`\`\`\n\nOn Windows, in PowerShell:\n\n\`\`\`powershell\nirm ${from}install.ps1 | iex\n\`\`\``);
      }
    },
    list() {
      const { id } = JSON.parse(gh("api", `repos/${repository}/releases/tags/${tag}`));
      return JSON.parse(gh("api", "--paginate", "--slurp", `repos/${repository}/releases/${id}/assets?per_page=100`)).flat().map(({ id, name, size, state }) => ({ id, name, size, state }));
    },
    read: id => gh("api", "-H", "Accept: application/octet-stream", `${assets}/${id}`),
    upload(files) { gh("release", "upload", tag, "--repo", repository, ...files); },
    rename(id, name) { gh("api", "--method", "PATCH", `${assets}/${id}`, "-f", `name=${name}`); },
    remove(id) { gh("api", "--method", "DELETE", `${assets}/${id}`); },
  };
}

export function publishPackages(folder, release, keys) {
  const { version, commit } = JSON.parse(readFileSync(join(folder, "version.json"), "utf8"));
  const lists = SYSTEMS.map(system => {
    const text = readFileSync(join(folder, listName(system)), "utf8"), { header, files } = readList(text, keys);
    if (header !== `zeros-host-v1 ${system.replace("-", " ")}`) throw Error(`The list for ${system} is one for another system.`);
    for (const file of files) if (digest(readFileSync(join(folder, file.digest))) !== file.digest) throw Error("A signed file changed on its way.");
    return { system, text, files };
  });
  release.create(commit);
  const versionsOf = assets => assets.flatMap(({ name }) => { const found = /^zeros-[a-z0-9]+-[a-z0-9]+-(\d+)$/.exec(name); return found ? [Number(found[1])] : []; });
  let there = release.list();
  if (versionsOf(there).some(other => other > version)) throw Error("A newer version is out already.");
  // Left over from a run that was cut off.
  for (const { id, name, state } of there) if (state !== "uploaded" || name.endsWith(".next")) release.remove(id);
  there = release.list();
  const known = new Set(there.map(({ name }) => name)), wanted = new Set(lists.flatMap(({ files }) => files.map(file => file.digest)));
  const uploads = [...wanted].filter(name => !known.has(name)).map(name => join(folder, name));
  for (const { system, text } of lists) for (const name of [listName(system, version), listName(system) + ".next"]) {
    if (known.has(name)) continue;
    writeFileSync(join(folder, name), text);
    if (!name.endsWith(".next")) uploads.push(join(folder, name));
  }
  if (uploads.length) release.upload(uploads);
  release.upload(lists.map(({ system }) => join(folder, listName(system) + ".next")));
  there = release.list();
  for (const { system } of lists) {
    const named = name => there.find(asset => asset.name === name), old = named(listName(system));
    if (old) release.remove(old.id);
    release.rename(named(listName(system) + ".next").id, listName(system));
  }
  // The newest three versions stay whole. Anything else in the release that isn't ours stays too.
  there = release.list();
  const kept = [...new Set(versionsOf(there))].sort((a, b) => b - a).slice(0, KEEP), used = new Set(wanted);
  for (const { id, name } of there) if (SYSTEMS.some(system => kept.some(n => name === listName(system, n)))) for (const file of readList(release.read(id), keys).files) used.add(file.digest);
  for (const { id, name } of there) if (DIGEST.test(name) ? !used.has(name) : versionsOf([{ name }]).some(n => !kept.includes(n))) release.remove(id);
  return { version, uploaded: uploads.length, kept };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [folder, extra] = process.argv.slice(2), repository = process.env.GITHUB_REPOSITORY, channel = channelOf();
  if (!folder || extra || !repository) throw Error("Expected <signed folder> and GITHUB_REPOSITORY.");
  if (!readdirSync(resolve(folder)).length) throw Error("Nothing to publish.");
  const { version, uploaded, kept } = publishPackages(resolve(folder), githubRelease(repository, channel), publicKeys(channel));
  console.log(`Published version ${version}: ${uploaded} new files. Versions there: ${kept.join(", ")}`);
}
