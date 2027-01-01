import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keepEarlierDownload, loadOnlyChanges, type DownloadExecutor } from "../update-changes";

// electron-updater asks for Electron itself, which outside of it is only the path of a program.
const load = createRequire(import.meta.url), electron = load.resolve("electron");
load.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { autoUpdater: { on() {}, once() {}, setFeedURL() {}, removeListener() {}, checkForUpdates() {} } } } as unknown as NodeModule;
const { MacUpdater } = load("electron-updater") as typeof import("electron-updater");

const KB = 1024, checksum = (data: Buffer) => createHash("sha512").update(data).digest("base64");
const blockMap = (blocks: Buffer[]) => gzipSync(JSON.stringify({ version: "2", files: [{
  name: "file", offset: 0, sizes: blocks.map((block) => block.length), checksums: blocks.map((block) => checksum(block).slice(0, 24)),
}] }));
// 30 pieces: three changed next to each other, one a short way behind them, one far away, one new, one gone.
const before = Array.from({ length: 30 }, (_, index) => randomBytes(100 * KB + index));
const after = before.map((block, index) => [4, 5, 6, 8, 20].includes(index) ? randomBytes(block.length + 7) : block);
after.splice(25, 1);
after.push(randomBytes(3 * KB));
const old = Buffer.concat(before), next = Buffer.concat(after);

let root: string, server: Server, base: string, requests: string[], answer: (path: string, range: string | undefined) => { status: number; body?: Buffer; headers?: Record<string, string>; cut?: number } | null;
const log = vi.spyOn(console, "log"), warn = vi.spyOn(console, "warn");

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "zeros-update-"));
  requests = [];
  answer = () => null;
  log.mockReset().mockImplementation(() => {});
  warn.mockReset().mockImplementation(() => {});
  server = createServer((request, response) => {
    const path = request.url!.split("?")[0]!, range = request.headers.range;
    requests.push(range ? `${path} ${range}` : path);
    const file = path.endsWith("new.zip.blockmap") ? blockMap(after) : path.endsWith("old.zip.blockmap") ? blockMap(before) : next;
    const [start, end] = range ? range.slice(6).split("-").map(Number) as [number, number] : [0, file.length - 1];
    const own = answer(path, range);
    const body = own?.body ?? file.subarray(start, end + 1);
    response.writeHead(own?.status ?? (range ? 206 : 200), { "Content-Length": body.length, ...(range ? { "Content-Range": `bytes ${start}-${end}/${file.length}` } : {}), ...own?.headers });
    if (own?.cut !== undefined) response.write(body.subarray(0, own.cut), () => response.destroy());
    else response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => { server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });

/** What the last download left behind, as electron-updater leaves it. */
function downloadedBefore(map = true): void {
  mkdirSync(join(root, "pending"), { recursive: true });
  writeFileSync(join(root, "pending", "old.zip"), old);
  writeFileSync(join(root, "pending", "update-info.json"), JSON.stringify({ fileName: "old.zip", sha512: checksum(old), isAdminRightsRequired: false }));
  if (map) writeFileSync(join(root, "pending", "update.blockmap"), blockMap(before));
}

/** The real updater for macOS, as the app sets it up, with a download of its own that only counts. */
async function download(earlierMapUrl: () => string | null = () => null) {
  const updater = new MacUpdater({ provider: "generic", url: base } as never, {
    version: "1.0.0", name: "zeros", isPackaged: true, appUpdateConfigPath: "", userDataPath: root, baseCachePath: root,
    whenReady: async () => {}, quit() {}, relaunch() {}, onQuit() {},
  } as never);
  updater.logger = null;
  updater.disableDifferentialDownload = true;
  updater.autoInstallOnAppQuit = false;
  const whole = vi.fn(async (url: URL, destination: string) => {
    if (!(await fetch(url)).ok) throw new Error("the download failed");
    writeFileSync(destination, next);
    return destination;
  });
  const executor: DownloadExecutor = { download: whole }, progress: number[] = [];
  const own = updater as unknown as { httpExecutor: DownloadExecutor; downloadedUpdateHelper: unknown; configOnDisk: { value: Promise<unknown> }; doDownloadUpdate(options: unknown): Promise<string[]>; server?: Server };
  own.httpExecutor = executor;
  own.configOnDisk = { value: Promise.resolve({ updaterCacheDirName: "." }) };
  updater.on("download-progress", ({ transferred, total }) => progress.push(transferred, total));
  loadOnlyChanges(executor, { fetch, address: async (url) => url.replace("new.zip", "final/new.zip"), earlierMapUrl });
  const info = { version: "1.0.1", files: [{ url: "new.zip", sha512: checksum(next), size: next.length }] };
  keepEarlierDownload(root, info.files.map((file) => file.sha512));
  try {
    const [file] = await own.doDownloadUpdate({
      updateInfoAndProvider: { info, provider: { resolveFiles: () => [{ url: new URL(`${base}/new.zip?static=1`), info: info.files[0] }] } },
      requestHeaders: {}, cancellationToken: {}, disableDifferentialDownload: true,
    });
    return { file: file!, whole: whole.mock.calls.length, progress };
  } finally {
    own.server?.close();
  }
}

it("loads only the changed parts of a new version, in joined single ranges, and leaves one file behind", async () => {
  downloadedBefore();
  const { file, whole, progress } = await download();
  expect(readFileSync(file).equals(next)).toBe(true);
  expect(whole).toBe(0);
  const start = (index: number) => after.slice(0, index).reduce((sum, block) => sum + block.length, 0);
  // Pieces 4 to 8 with the unchanged 7 between them, 20, and the new end.
  expect(requests.filter((line) => line.includes("bytes=")).sort()).toEqual([
    `/final/new.zip bytes=${start(4)}-${start(9) - 1}`, `/final/new.zip bytes=${start(20)}-${start(21) - 1}`, `/final/new.zip bytes=${start(29)}-${next.length - 1}`,
  ].sort());
  const loaded = start(9) - start(4) + start(21) - start(20) + 3 * KB;
  expect(progress.slice(-2)).toEqual([loaded, loaded]);
  expect(log.mock.calls.flat().join("\n")).toContain(`downloaded ${(loaded / 1e6).toFixed(1)} of ${(next.length / 1e6).toFixed(1)} MB in`);
  expect(readdirSync(root)).toEqual(["pending"]);
  // The pieces of the new file stay with it for the version after.
  expect(readdirSync(join(root, "pending")).sort()).toEqual(["new.zip", "update-info.json", "update.blockmap"]);
});

it("asks the release for the earlier pieces when an older Zeros downloaded it", async () => {
  downloadedBefore(false);
  expect(await download(() => `${base}/v1/old.zip.blockmap`)).toMatchObject({ whole: 0 });
  expect(requests).toContain("/v1/old.zip.blockmap");
});

it("goes on where a lost connection ended", async () => {
  downloadedBefore();
  let cuts = 0;
  answer = (_path, range) => range && cuts++ < 2 ? { status: 206, cut: 1000 } : null;
  const { file, whole } = await download();
  expect(readFileSync(file).equals(next)).toBe(true);
  expect(whole).toBe(0);
  expect(cuts).toBeGreaterThan(3);
});

it.each([
  ["nothing was downloaded before", () => {}],
  ["the earlier pieces are unknown", () => downloadedBefore(false)],
  ["the earlier file was changed", () => { downloadedBefore(); const file = Buffer.from(old); file[10] = file[10]! ^ 1; writeFileSync(join(root, "pending", "old.zip"), file); }],
  ["the earlier file was cut short", () => { downloadedBefore(); writeFileSync(join(root, "pending", "old.zip"), old.subarray(0, 5000)); }],
  ["the release has no block map", () => { downloadedBefore(); answer = (path) => path.endsWith(".blockmap") ? { status: 404 } : null; }],
  ["the block map is damaged", () => { downloadedBefore(); answer = (path) => path.endsWith(".blockmap") ? { status: 200, body: gzipSync("{}") } : null; }],
  ["the server refuses ranges", () => { downloadedBefore(); answer = (_path, range) => range ? { status: 501 } : null; }],
  ["the server sends the whole file for a range", () => { downloadedBefore(); answer = (_path, range) => range ? { status: 200, body: next } : null; }],
])("loads the whole file when %s", async (_why, arrange) => {
  arrange();
  const { file, whole } = await download();
  expect(whole).toBe(1);
  expect(readFileSync(file).equals(next)).toBe(true);
  expect(readdirSync(root)).toEqual(["pending"]);
}, 15_000);

it("keeps the earlier file when the network fails, for the next try", async () => {
  downloadedBefore();
  answer = (path) => path.endsWith("new.zip") ? { status: 503, cut: 0 } : null;
  await expect(download()).rejects.toThrow();
  expect(readdirSync(root).sort()).toEqual(["pending", "update.zip", "update.zip.blockmap"]);
  answer = () => null;
  expect(await download()).toMatchObject({ whole: 0 });
}, 15_000);

it("leaves a download alone that is the wanted version itself", () => {
  downloadedBefore();
  expect(keepEarlierDownload(root, [checksum(old)])).toBeNull();
  expect(existsSync(join(root, "pending", "old.zip"))).toBe(true);
  expect(keepEarlierDownload(root, ["another"])).toBe("old.zip");
  expect(keepEarlierDownload(root, ["another"])).toBeNull();
});
