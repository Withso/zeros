import fs, { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { acpRuntimeLocation, resolveAcpRuntime } from "../runtime.ts";

const [providerJson, archive] = process.argv.slice(2);
const provider = JSON.parse(providerJson);
const { executable } = acpRuntimeLocation(provider);

// Report the cold read before either process can publish the executable.
const access = fs.access;
fs.access = async (path, mode) => {
  try {
    await access(path, mode);
  } catch (error) {
    if (path === executable && error.code === "ENOENT") process.send("cache miss");
    throw error;
  }
};
syncBuiltinESMExports();

const serve = new Promise(resolve => process.once("message", resolve));
globalThis.fetch = async () => {
  process.send("download");
  await serve;
  return new globalThis.Response(await readFile(archive));
};

try {
  await resolveAcpRuntime(provider);
} finally {
  process.disconnect();
}
