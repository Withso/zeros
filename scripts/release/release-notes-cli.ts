// release-promote.yml: reads the release body on stdin and writes it, fitted to
// what a GitHub release accepts, to the file named by its one argument.
import { readFileSync, writeFileSync } from "node:fs";
import { fitReleaseNotes } from "./release-notes";

const [file, ...rest] = process.argv.slice(2);
if (!file || rest.length) {
  console.error("Usage: release-notes-cli.ts <output file> < notes");
  process.exit(1);
}
const body = readFileSync(0, "utf8").replace(/\n+$/, ""), fitted = fitReleaseNotes(body);
writeFileSync(file, `${fitted}\n`);
if (fitted !== body) console.log(`Release notes fitted from ${Buffer.byteLength(body)} to ${Buffer.byteLength(fitted)} bytes.`);
