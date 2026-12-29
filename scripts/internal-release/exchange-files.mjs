// The older release format has a fixed set of filenames. Its signed inventory
// already covers the version's zeros.cjs, including this optional last line.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const marker = "\n// zeros-bootstrap-v1 ";
const names = platform => platform === "win32"
  ? ["node.exe", "manager.cjs", "zeros-start.exe", "NODE-LICENSE", "zeros.cmd"]
  : ["node", "manager.cjs", "NODE-LICENSE", "zeros"];

export function addExchangeList(dir, platform, enabled) {
  if (!enabled) return;
  const files = names(platform).map(name => {
    const data = readFileSync(join(dir, name));
    return { name, bytes: data.length, digest: createHash("sha256").update(data).digest("hex") };
  });
  appendFileSync(join(dir, "zeros.cjs"), marker + JSON.stringify(files) + "\n");
}

/** Read only from a version whose signature and file digests were checked. */
export function exchangeList(version, platform) {
  const end = version.subarray(-4096).toString(), at = end.lastIndexOf(marker);
  if (at < 0) return null;
  const files = JSON.parse(end.slice(at + marker.length)), expected = names(platform);
  if (!Array.isArray(files) || files.length !== expected.length ||
      files.some((file, i) => file?.name !== expected[i] || !Number.isSafeInteger(file.bytes) || file.bytes <= 0 ||
        file.bytes > (i === 0 ? 512 : 8) * 1024 * 1024 || typeof file.digest !== "string" || !/^[a-f0-9]{64}$/.test(file.digest)))
    throw new Error("Invalid installation file list.");
  return files;
}

// A name even the first installer accepts and takes away on uninstall.
// The update lock protects these slots. No names from the network become paths.
export function waitingFile(name) {
  const id = createHash("sha256").update("zeros-installation:" + name).digest("hex");
  return "update-" + [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20, 32)].join("-") + ".tmp";
}
