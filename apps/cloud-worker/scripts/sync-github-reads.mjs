#!/usr/bin/env node
// The control plane's GitHub PR reads, copied into the worker so the runtime packager stages them (it copies only the
// worker's own source and packages/protocol) and the runtime source identity hashes them. The control plane deploys on
// its own and imports no workspace package, so the code cannot live in a shared package both import.
// `node apps/cloud-worker/scripts/sync-github-reads.mjs` rewrites the copy; `--check` fails when it is stale.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPOSITORY = resolve(import.meta.dirname, "../../..");
export const VENDOR_DIRECTORY = "apps/cloud-worker/src/github/vendor";
/** Each copied file, with the only edits made to it: import specifiers that leave the copied set. */
const FILES = [
  ["apps/control-plane/src/github-availability.ts", "github-availability.ts", [["./authz.js", "./http-error.js"]]],
  ["apps/control-plane/src/cloud/github-http.ts", "github-http.ts", [["../authz.js", "./http-error.js"], ["../github-availability.js", "./github-availability.js"]]],
  ["apps/control-plane/src/cloud/github-api.ts", "github-api.ts", [["../authz.js", "./http-error.js"]]],
  ["apps/control-plane/src/cloud/github-review-api.ts", "github-review-api.ts", [["../authz.js", "./http-error.js"]]],
];
/** authz.ts also holds organization checks that type-import the database module; only HttpError is copied. */
const HTTP_ERROR = ["apps/control-plane/src/authz.ts", "http-error.ts"];

const header = source => `// GENERATED from ${source} by apps/cloud-worker/scripts/sync-github-reads.mjs. Do not edit: change the source and\n` +
  "// run `node apps/cloud-worker/scripts/sync-github-reads.mjs`.\n";

function rewrite(text, source, replacements) {
  let result = text;
  for (const [from, to] of replacements) {
    const specifier = new RegExp(`from "${from.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"`, "g");
    if (!specifier.test(result)) throw new Error(`${source} no longer imports ${from}; update sync-github-reads.mjs.`);
    result = result.replace(specifier, `from "${to}"`);
  }
  const escaping = [...result.matchAll(/from "(\.{1,2}\/[^"]+)"/g)].map(match => match[1])
    .filter(specifier => !FILES.some(([, target]) => specifier === `./${target.replace(/\.ts$/, ".js")}`) && specifier !== "./http-error.js");
  if (escaping.length) throw new Error(`${source} imports ${escaping.join(", ")}, outside the copied set; update sync-github-reads.mjs.`);
  return result;
}

function httpError(text) {
  const start = text.indexOf("export class HttpError extends Error {");
  const end = start < 0 ? -1 : text.indexOf("\n}\n", start);
  if (start < 0 || end < 0) throw new Error(`${HTTP_ERROR[0]} no longer declares HttpError as expected; update sync-github-reads.mjs.`);
  return `${text.slice(start, end)}\n}\n`;
}

/** Every copied file's path (repository-relative) and expected content, from the current control-plane source. */
export async function vendoredGithubReads(repository = REPOSITORY) {
  const files = new Map();
  for (const [source, target, replacements] of FILES)
    files.set(`${VENDOR_DIRECTORY}/${target}`, header(source) + rewrite(await readFile(join(repository, source), "utf8"), source, replacements));
  files.set(`${VENDOR_DIRECTORY}/${HTTP_ERROR[1]}`, header(HTTP_ERROR[0]) + httpError(await readFile(join(repository, HTTP_ERROR[0]), "utf8")));
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const check = process.argv.includes("--check"), stale = [];
  for (const [file, content] of await vendoredGithubReads()) {
    const path = join(REPOSITORY, file), current = await readFile(path, "utf8").catch(() => null);
    if (current === content) continue;
    if (check) { stale.push(file); continue; }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  if (stale.length) {
    console.error(`Stale GitHub read copy: ${stale.join(", ")}. Run node apps/cloud-worker/scripts/sync-github-reads.mjs.`);
    process.exit(1);
  }
}
