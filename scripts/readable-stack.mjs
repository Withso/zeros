#!/usr/bin/env node
// Turns the places in a stack trace from Zeros' log back into source lines. The app ships without source maps; each release
// run keeps them for 90 days as `zeros-source-maps-<version>` or `zeros-alpha-source-maps-<version>`.
//   gh run download <run> --name zeros-source-maps-0.1.37 --dir maps
//   node scripts/readable-stack.mjs maps < stack.txt
import { existsSync, readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function readableStack(text, folder) {
  const maps = new Map();
  const mapOf = (file) => {
    if (!maps.has(file)) {
      const at = path.join(folder, `${file}.map`);
      maps.set(file, existsSync(at) ? new SourceMap(JSON.parse(readFileSync(at, "utf8"))) : null);
    }
    return maps.get(file);
  };
  return text.replace(/(?:file:\/\/)?[^\s()]*?([\w-]+\.cjs):(\d+):(\d+)/g, (place, file, line, column) => {
    const found = mapOf(file)?.findEntry(Number(line) - 1, Number(column) - 1);
    return found?.originalSource ? `${found.originalSource.replace(/^(?:\.\.\/)+/, "")}:${found.originalLine + 1}:${found.originalColumn + 1}` : place;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder] = process.argv.slice(2);
  if (!folder) {
    console.error("usage: node scripts/readable-stack.mjs <folder with the .map files> < stack.txt");
    process.exit(1);
  }
  process.stdout.write(readableStack(readFileSync(0, "utf8"), folder));
}
