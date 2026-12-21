#!/usr/bin/env node
// Static registration inventory for Local, Cloud and paired-host entry points.
// It reads committed git objects only, so any revision can be inventoried
// without a checkout. Patterns are lexical: a row proves a registration exists,
// not that a route is reachable, enabled or authorized at runtime. Control-plane
// paths built from loop variables, parameters or imported constants are marked
// `unresolved`; `app.on` loops keep their expression as `dynamic`; mount
// prefixes are listed separately and not joined to route paths.
//
//   node scripts/__tests__/route-inventory.mjs [--rev <rev>]          rows as JSON
//   node scripts/__tests__/route-inventory.mjs --diff <base> [<head>] added, removed, changed rows and touched owners
//   node scripts/__tests__/route-inventory.mjs --check [--rev <rev>]  fail when an extractor finds nothing

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SOURCE = /\.[cm]?[jt]sx?$/;
function isSource(path) {
  return SOURCE.test(path) && !path.split("/").includes("__tests__") && !/\.(test|spec|measure)\.[cm]?[jt]sx?$/.test(path);
}

const all = (source, pattern) => [...source.matchAll(pattern)];

/** The bracketed list after `anchor`, by bracket depth. Strings in these lists hold no brackets. */
function block(source, anchor) {
  const start = source.indexOf(anchor);
  const open = start < 0 ? -1 : source.indexOf("[", start);
  if (open < 0) return "";
  for (let index = open, depth = 0; index < source.length; index++) {
    if (source[index] === "[") depth++;
    else if (source[index] === "]" && --depth === 0) return source.slice(open, index + 1);
  }
  return "";
}

const squash = text => text.replace(/\s+/g, " ").trim();
const literals = text => new Set(all(text.replace(/\/\/.*$/gm, ""), /["']([^"'\s]+)["']/g).map(m => m[1]));

function constants(source) {
  const raw = new Map();
  const declarators = /(?:\bconst\s+|,\s*)([A-Za-z_$][\w$]*)\s*=\s*(["'`])([^"'`]*)\2(?=\s*[;,\n])/g;
  for (const m of source.matchAll(declarators)) raw.set(m[1], m[3]);
  const values = new Map();
  const resolve = (name, seen = new Set()) => {
    if (values.has(name)) return values.get(name);
    if (seen.has(name)) return `\${${name}}`;
    seen.add(name);
    const value = raw.get(name).replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (whole, inner) => raw.has(inner) ? resolve(inner, seen) : whole);
    values.set(name, value);
    return value;
  };
  for (const name of raw.keys()) resolve(name);
  return values;
}

const TERM = String.raw`(?:["'${"`"}][^"'${"`"}]*["'${"`"}]|[A-Za-z_$][\w$.]*(?:\[[\w$.]+\])?)`;
const PATH_ARGUMENT = `${TERM}(?:\\s*\\+\\s*${TERM})*`;

function routePath(expression, values) {
  return expression.split(/\s*\+\s*/).map(term => {
    const quoted = /^(["'`])([\s\S]*)\1$/.exec(term);
    if (!quoted) return values.get(term) ?? `{${term}}`;
    return quoted[2].replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (whole, part) => values.get(part) ?? whole);
  }).join("");
}

/** Each extractor owns a set of files and returns { key, attrs? } rows per file. */
export const SURFACES = [
  {
    surface: "electron.command",
    owns: path => path.startsWith("apps/desktop/electron/") && isSource(path),
    rows(source, read, path) {
      const router = "apps/desktop/electron/ipc/router.ts";
      const allowlist = read("apps/desktop/electron/preload.ts");
      const preload = allowlist ? literals(block(allowlist, "ALLOWED_COMMANDS")) : null;
      const table = new Set(all(read(router), /^\s+([a-z][a-z0-9_]*): notImpl\(/gm).map(m => m[1]));
      const names = path === router ? [...table] : all(source, /\bsetCommand\(\s*"([^"]+)"/g).map(m => m[1]);
      return names.map(key => ({ key, attrs: { renderer: preload ? preload.has(key) : null, table: table.has(key) } }));
    },
  },
  {
    surface: "electron.ipc",
    owns: path => path.startsWith("apps/desktop/electron/") && isSource(path),
    rows: source => all(source, /ipcMain\.(handle|handleOnce|on|once)\(\s*["'`]([^"'`]+)["'`]/g)
      .map(m => ({ key: m[2], attrs: { kind: m[1] } })),
  },
  {
    surface: "engine.message",
    owns: path => path === "apps/desktop/src/engine/zeros-engine.ts",
    rows: source => all(source, /case "([A-Z][A-Z0-9_]*)":/g).map(m => ({ key: m[1] })),
  },
  {
    surface: "engine.workspace-op",
    owns: path => path === "apps/desktop/src/engine/workspace/service.ts",
    rows(source) {
      const sets = Object.fromEntries(["WRITE_OPS", "REMOTE_READABLE", "REMOTE_METADATA_OPS", "LIFECYCLE_GATED_WORKSPACE_OPS"]
        .map(name => [name, literals(block(source, `const ${name} = new Set`))]));
      const remote = op => sets.WRITE_OPS.has(op) ? "write" : sets.REMOTE_READABLE.has(op) ? "read"
        : sets.REMOTE_METADATA_OPS.has(op) ? "metadata" : "local-only";
      return all(source, /case "([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+)":/g).map(m => ({
        key: m[1], attrs: { remote: remote(m[1]), lifecycleGated: sets.LIFECYCLE_GATED_WORKSPACE_OPS.has(m[1]) },
      }));
    },
  },
  {
    surface: "host.operation",
    owns: path => path === "packages/protocol/src/remote-host.ts",
    rows(source) {
      const start = source.indexOf("const REMOTE_OPERATIONS");
      const body = start < 0 ? "" : source.slice(start, source.indexOf("}", source.indexOf("{", source.indexOf("Object.assign", start) + 1) + 1));
      return all(body.replace(/\/\/.*$/gm, ""), /(?:'([a-z][\w.]*)'|\b([A-Z][A-Z0-9_]*)):\s*'([a-z-]+)'/g)
        .map(m => ({ key: m[1] ?? m[2], attrs: { capability: m[3] } }));
    },
  },
  {
    surface: "host.implemented",
    owns: path => path === "apps/desktop/src/engine/host/operation-params.ts" || path === "apps/desktop/shared/remote-checkout-contract.ts" ||
      path === "apps/desktop/shared/remote-terminal-contract.ts",
    rows(source) {
      const tables = { HOST_OPERATION_PARAMS: "write", HOST_READ_PARAMS: "read", checkoutWrites: "write", checkoutReads: "read", terminalChanges: "write" };
      return Object.entries(tables).flatMap(([name, kind]) => {
        const start = source.indexOf(`const ${name} = {`);
        if (start < 0) return [];
        const body = source.slice(start, source.indexOf("\n}", start));
        return all(body, /^ {2}(?:"([a-zA-Z][\w.]*)"|([A-Z][A-Z0-9_]*)):/gm).map(m => ({ key: m[1] ?? m[2], attrs: { kind } }));
      });
    },
  },
  {
    surface: "host.admin",
    owns: path => path === "apps/desktop/src/engine/host/admin-channel.ts",
    rows: source => all(source, /case "([a-z][\w.-]*)":/g).map(m => ({ key: m[1] })),
  },
  {
    surface: "agent.tool",
    owns: path => /^packages\/protocol\/src\/(browser|computer-use|device)-tools\.ts$/.test(path),
    rows: (source, _read, path) => all(source, /\bname: "([a-z][a-z0-9_]*)"/g)
      .map(m => ({ key: m[1], attrs: { family: /src\/([a-z-]+)-tools/.exec(path)[1] } })),
  },
  {
    surface: "bridge.message",
    owns: path => path === "packages/protocol/src/schemas.ts",
    rows: source => [...literals(block(source, "KNOWN_MESSAGE_TYPES"))].map(key => ({ key })),
  },
  {
    surface: "worker.op",
    owns: path => path.startsWith("apps/cloud-worker/src/") && isSource(path),
    rows: source => all(source, /(?:case |op === |op !== )"([a-z][A-Za-z]*(?:\.[A-Za-z]+)+)"/g).map(m => ({ key: m[1] })),
  },
  {
    surface: "worker.feature",
    owns: path => path === "apps/cloud-worker/src/worker-features.ts",
    rows(source) {
      const list = block(source.replace(/\/\*\*?[\s\S]*?\*\//g, ""), "CLOUD_WORKER_FEATURES");
      return all(list, /"([^"]+)"|\b([A-Z][A-Z0-9_]*_FEATURE)\b/g).map(m => ({ key: m[1] ?? m[2] }));
    },
  },
  {
    surface: "control-plane.route",
    owns: path => path.startsWith("apps/control-plane/src/") && isSource(path),
    rows(source) {
      const values = constants(source);
      const calls = all(source, new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\.(get|post|put|patch|delete|all)\(\s*(${PATH_ARGUMENT})\s*,`, "g"));
      // Map, cache and client lookups share these method names. A receiver counts only
      // when the file declares it as Hono or registers a literal path on it.
      const hono = new Set([
        ...all(source, /\b([A-Za-z_$][\w$]*)\s*(?:=\s*new Hono\b|:\s*Hono\b)/g).map(m => m[1]),
        ...calls.filter(m => /^["'`]\//.test(m[3])).map(m => m[1]),
      ]);
      return calls.filter(m => hono.has(m[1]))
        .map(m => ({ method: m[2].toUpperCase(), path: routePath(m[3], values) }))
        .map(route => ({ key: `${route.method} ${route.path}`, ...(/\{/.test(route.path) ? { attrs: { unresolved: true } } : {}) }))
        // Hono `on(method, path)` registrations are often generated in loops; keep their expressions.
        .concat(all(source, /\b[A-Za-z_$][\w$]*\.on\(\s*(\[[^\]]*\]|(?:[^,()[\]]|\([^()]*\))+),\s*((?:[^,()]|\([^()]*\))+),/g)
          .filter(m => /GET|POST|PUT|PATCH|DELETE/.test(m[1]))
          .map(m => ({
            key: `ON ${squash(m[2]).replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (whole, name) => values.get(name) ?? whole)}`,
            attrs: { dynamic: true, methods: squash(m[1]) },
          })));
    },
  },
  {
    surface: "control-plane.mount",
    owns: path => path === "apps/control-plane/src/app.ts",
    rows: source => all(source, /\.route\(\s*(["'`][^"'`]*["'`])\s*,\s*([A-Za-z_$][\w$]*)/g)
      .map(m => ({ key: `${routePath(m[1], new Map())} ${m[2]}` })),
  },
  {
    surface: "web.function",
    owns: path => path.startsWith("apps/web/functions/") && isSource(path),
    rows: (_source, _read, path) => [{ key: path.slice("apps/web/functions".length).replace(SOURCE, "") }],
  },
];

function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, input, encoding: "utf8", maxBuffer: 1 << 30 });
}

function blobs(cwd, objects) {
  if (!objects.size) return new Map();
  const output = execFileSync("git", ["cat-file", "--batch"], {
    cwd, input: [...objects.values()].join("\n") + "\n", maxBuffer: 1 << 30,
  });
  const files = new Map();
  let offset = 0;
  for (const path of objects.keys()) {
    const end = output.indexOf(10, offset);
    const header = output.subarray(offset, end).toString("utf8");
    offset = end + 1;
    if (header.endsWith(" missing")) continue;
    const size = Number(header.split(" ")[2]);
    files.set(path, output.subarray(offset, offset + size).toString("utf8"));
    offset += size + 1;
  }
  return files;
}

export function inventory({ cwd = process.cwd(), rev = "HEAD" } = {}) {
  const revision = git(cwd, ["rev-parse", "--verify", `${rev}^{commit}`]).trim();
  const objects = new Map();
  for (const entry of git(cwd, ["ls-tree", "-rz", revision]).split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    if (SURFACES.some(spec => spec.owns(path))) objects.set(path, entry.slice(0, tab).split(" ")[2]);
  }
  const files = blobs(cwd, objects);
  const owned = [...objects.keys()];
  const read = path => files.get(path) ?? "";
  const rows = [];
  for (const spec of SURFACES) {
    const seen = new Map();
    for (const path of owned.filter(spec.owns)) {
      for (const row of spec.rows(read(path), read, path)) {
        const id = `${spec.surface}|${row.key}`;
        const existing = seen.get(id);
        if (existing) { if (!existing.files.includes(path)) existing.files.push(path); continue; }
        const entry = { surface: spec.surface, key: row.key, files: [path], ...(row.attrs ? { attrs: row.attrs } : {}) };
        seen.set(id, entry);
        rows.push(entry);
      }
    }
  }
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  rows.sort((a, b) => order(a.surface, b.surface) || order(a.key, b.key));
  return { schema: "zeros.route-inventory/v1", revision, rows };
}

const counts = rows => Object.fromEntries(SURFACES.map(({ surface }) => [surface, rows.filter(row => row.surface === surface).length]));

export function diffInventories(base, head, changedFiles = []) {
  const id = row => `${row.surface}|${row.key}`;
  const before = new Map(base.rows.map(row => [id(row), row]));
  const after = new Map(head.rows.map(row => [id(row), row]));
  const added = head.rows.filter(row => !before.has(id(row)));
  const removed = base.rows.filter(row => !after.has(id(row)));
  const changed = head.rows.filter(row => before.has(id(row)) &&
    JSON.stringify(before.get(id(row)).attrs ?? null) !== JSON.stringify(row.attrs ?? null))
    .map(row => ({ surface: row.surface, key: row.key, before: before.get(id(row)).attrs, after: row.attrs }));
  const touched = new Set(changedFiles);
  const owners = {};
  for (const row of head.rows) for (const file of row.files) if (touched.has(file)) (owners[file] ??= []).push(`${row.surface}|${row.key}`);
  return {
    schema: "zeros.route-inventory-diff/v1", base: base.revision, head: head.revision,
    counts: { base: counts(base.rows), head: counts(head.rows) },
    added, removed, changed,
    touchedOwners: Object.entries(owners).map(([file, keys]) => ({ file, rows: keys.length })).sort((a, b) => b.rows - a.rows),
  };
}

export function diffRevisions({ cwd = process.cwd(), base, head = "HEAD" }) {
  const before = inventory({ cwd, rev: base });
  const after = inventory({ cwd, rev: head });
  const changedFiles = git(cwd, ["diff", "--name-only", "-z", before.revision, after.revision]).split("\0").filter(Boolean);
  return diffInventories(before, after, changedFiles);
}

function main(argv) {
  const value = flag => { const index = argv.indexOf(flag); return index < 0 ? undefined : argv[index + 1]; };
  if (argv.includes("--diff")) {
    const index = argv.indexOf("--diff");
    const head = argv[index + 2] && !argv[index + 2].startsWith("--") ? argv[index + 2] : "HEAD";
    process.stdout.write(JSON.stringify(diffRevisions({ base: argv[index + 1], head }), null, 2) + "\n");
    return 0;
  }
  const result = inventory({ rev: value("--rev") ?? "HEAD" });
  if (argv.includes("--check")) {
    const empty = Object.entries(counts(result.rows)).filter(([, count]) => !count).map(([surface]) => surface);
    if (empty.length) {
      process.stderr.write(`route-inventory: no rows for ${empty.join(", ")} at ${result.revision}\n`);
      return 1;
    }
    process.stdout.write(`route-inventory: ${result.rows.length} rows across ${SURFACES.length} surfaces at ${result.revision}\n`);
    return 0;
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
