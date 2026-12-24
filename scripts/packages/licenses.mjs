// The licence texts of everything a bundle contains. `inputs`: what esbuild put into it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const TEXT = /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/i;
/** Agent programs belong to their makers. People install them from there. */
const AGENTS = /^(?:@anthropic-ai|@cursor|@openai|@google)\//;

/** Packages whose archive names its licence and leaves the text out. As in the app's own list (generate-third-party-licenses.mjs). */
const DECLARED = { "clean-git-ref": "Apache-2.0", diff3: "MIT" };
function declared(id, license, author) {
  if (DECLARED[id] !== license) return null;
  if (license === "Apache-2.0") return readFileSync(resolve("apps/desktop/src/engine/agents/adapters/codex/generated/LICENSE"), "utf8").trim();
  const holder = typeof author === "string" ? author : author?.name ?? `the ${id} contributors`;
  return readFileSync(resolve("LICENSE"), "utf8").trim().replace(/^Copyright .*$/m, `Copyright (c) ${holder}`);
}

export function bundledPackages(inputs) {
  const found = new Map();
  for (const input of inputs) {
    const at = input.lastIndexOf("node_modules/");
    if (at < 0) continue;
    const [scope, name] = input.slice(at + "node_modules/".length).split("/"), id = scope.startsWith("@") ? `${scope}/${name}` : scope;
    found.set(input.slice(0, at) + "node_modules/" + id, id);
  }
  return [...found].map(([dir, id]) => ({ dir: resolve(dir), id }));
}

/** Folders of our own repository with code of somebody else in the bundle: they have their licence beside it. */
export function bundledFolders(inputs, root = resolve(".")) {
  const found = new Set();
  for (const input of inputs) {
    if (input.includes("node_modules/")) continue;
    for (let dir = dirname(resolve(root, input)); dir.startsWith(root + sep); dir = dirname(dir)) if (existsSync(dir) && readdirSync(dir).some(file => TEXT.test(file))) found.add(dir);
  }
  return [...found].sort();
}

export function licenseTexts(packages, folders = []) {
  const texts = new Map();
  for (const dir of folders) {
    const text = readdirSync(dir).filter(file => TEXT.test(file)).sort().map(file => readFileSync(join(dir, file), "utf8").trim()).join("\n\n");
    texts.set(text, [...texts.get(text) ?? [], `Code in ${relative(resolve("."), dir).split(sep).join("/")}`]);
  }
  for (const { dir, id } of packages) {
    if (AGENTS.test(id)) throw Error(`${id} is an agent's program and can't be in a public package.`);
    const { name, version, license, author } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const files = existsSync(dir) ? readdirSync(dir).filter(file => TEXT.test(file)).sort() : [];
    const missing = files.length ? null : declared(id, license, author);
    if (!files.length && !missing) throw Error(`${name} ${version} has no licence text.`);
    const text = missing ?? files.map(file => readFileSync(join(dir, file), "utf8").trim()).join("\n\n");
    const same = texts.get(text) ?? [];
    same.push(`${name} ${version} (${typeof license === "string" ? license : "see below"})`);
    texts.set(text, same);
  }
  const rule = "=".repeat(72);
  return "Zeros contains the programs below, each under its own licence.\n\n" + [...texts].map(([text, names]) => `${rule}\n${[...new Set(names)].sort().join("\n")}\n${rule}\n\n${text}\n`).sort().join("\n");
}
