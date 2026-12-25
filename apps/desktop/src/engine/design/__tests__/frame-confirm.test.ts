import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { designPreparedFrameKey } from "@zeros/design-runtime/frame-confirm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { confirmDesignFrames, createDesignFrame, DESIGN_DIRECTORY_NAME, prepareDesignNavigationFrames, readDesignNavigationSnapshot } from "../document";
import { readCanvas, writeCanvas } from "../document-storage";
import { resetDesignIdentityCacheForTests } from "../identity-cache";
import * as shared from "../shared-parse";

const MAIN = `<!doctype html><html><head><title>Chip</title><template data-zd-options>
<zd-option name="width" type="number" default="100" unit="px"></zd-option></template>
<style>.c { width: var(--zd-width); }</style></head><body><div class="c" data-oid="root">Chip</div></body></html>`;
const HOST = `<!doctype html><html><head><title>Host</title></head><body data-oid="body"><zd-chip data-oid="inst" width="80"></zd-chip></body></html>`;

let root: string;
let files: { main: string; host: string; plain: string };
const target = (file: string) => path.join(root, DESIGN_DIRECTORY_NAME, file);
const edit = async (file: string, change: (source: string) => string) => {
  await writeFile(target(file), change(await readFile(target(file), "utf8")));
};
/** What a renderer does: read the navigation, then prepare. */
async function prepare() {
  const { catalogRevision, directoryId } = await readDesignNavigationSnapshot(root);
  const { frames, errors } = await prepareDesignNavigationFrames(root, catalogRevision, Object.values(files), directoryId, { includeComponentIdentity: true });
  expect(errors).toEqual([]);
  return { catalogRevision, directoryId, frames: new Map(frames.map((frame) => [frame.file, frame])),
    held: frames.map((frame) => ({ file: frame.file, key: designPreparedFrameKey(JSON.parse(JSON.stringify(frame))) })) };
}
type Prepared = Awaited<ReturnType<typeof prepare>>;
const confirm = async (prepared: Prepared, held = prepared.held) =>
  (await confirmDesignFrames(root, prepared.directoryId, prepared.catalogRevision, held)).confirmed.sort();
const all = () => Object.values(files).sort();

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "zeros-frame-confirm-"));
  const [main, host, plain] = [await createDesignFrame(root, { title: "Chip" }), await createDesignFrame(root, { title: "Host" }),
    await createDesignFrame(root, { title: "Plain" })];
  files = { main: main.file, host: host.file, plain: plain.file };
  await writeFile(target(main.file), MAIN);
  await writeFile(target(host.file), HOST);
  const canvas = await readCanvas(root);
  canvas.frame_info[main.file] = { ...canvas.frame_info[main.file]!, component: "chip" } as never;
  await writeCanvas(root, canvas);
});
afterEach(async () => {
  vi.restoreAllMocks();
  resetDesignIdentityCacheForTests();
  await rm(root, { recursive: true, force: true });
});

it("confirms unchanged frames without parsing any, and leaves out exactly the frames a change reaches", async () => {
  const before = await prepare();
  const parsed = vi.spyOn(shared, "parseDesignSource");
  expect(await confirm(before)).toEqual(all());
  expect(parsed).not.toHaveBeenCalled();
  await edit(files.plain, (source) => source.replace("</body>", "<p data-oid=\"new\">New</p></body>"));
  expect(await confirm(before)).toEqual([files.main, files.host].sort());
  // The component's own file reaches the frame that places it.
  await edit(files.main, (source) => source.replace(">Chip</div>", ">Renamed</div>"));
  expect(await confirm(before)).toEqual([]);
  // Once prepared again, the new records hold.
  expect(await confirm(await prepare())).toEqual(all());
});

it("leaves out a frame whose record changed under the same source version", async () => {
  const before = await prepare();
  // Another option changes what the panel offers for the instance, not what the frame draws.
  await edit(files.main, (source) => source.replace("</template>", `<zd-option name="label" type="text" default="Send"></zd-option></template>`));
  const after = await prepare();
  expect(after.frames.get(files.host)!.sourceVersion).toBe(before.frames.get(files.host)!.sourceVersion);
  expect(after.frames.get(files.host)!.instances!.key).not.toBe(before.frames.get(files.host)!.instances!.key);
  // Both are remembered now, so only the record tells them apart.
  expect(await confirm(before)).toEqual([files.plain]);
  expect(await confirm(after)).toEqual(all());
});

it("leaves out a frame saved again, removed, unknown or not remembered", async () => {
  const before = await prepare();
  const later = new Date(Date.now() + 5_000);
  await utimes(target(files.host), later, later);
  await rm(target(files.plain));
  const held = [...before.held, { file: "page-1/unknown.html", key: "held" }];
  expect(await confirm(before, held)).toEqual([files.main]);
  resetDesignIdentityCacheForTests();
  expect(await confirm(before, held)).toEqual([]);
});

it("names the files lint reads beside a frame's own sources by one value that changes with each of them", async () => {
  const before = await prepare();
  const inputs = async () => (await confirmDesignFrames(root, before.directoryId, before.catalogRevision, before.held)).lintInputs;
  let last = await inputs();
  expect(await inputs()).toBe(last);
  await writeFile(path.join(root, "app.ts"), "export {};");
  await edit(files.plain, (source) => source.replace("</body>", "<p data-oid=\"new\">New</p></body>"));
  expect(await inputs()).toBe(last);
  const folder = path.posix.dirname(files.plain);
  const css = ":root { --brand: red; }";
  await mkdir(target("components"), { recursive: true });
  for (const change of [
    () => writeFile(target("extra.css"), css),
    () => writeFile(target(`${folder}/page.css`), css),
    () => writeFile(target("components/chip.html"), HOST),
    () => edit(files.main, (source) => source.replace("type=\"number\"", "type=\"nope\"")),
    // Changed and changed back: rows linted in between may be wrong.
    async () => { await writeFile(target("extra.css"), ""); await writeFile(target("extra.css"), css); },
    () => rm(target("extra.css")),
  ]) {
    await change();
    const next = await inputs();
    expect(next).not.toBe(last);
    last = next;
  }
});

it("refuses a catalog or directory that is not the one asked about", async () => {
  const before = await prepare();
  await expect(confirmDesignFrames(root, "design_other", before.catalogRevision, before.held)).rejects.toThrow(/stale/);
  const canvas = await readCanvas(root);
  canvas.frames[files.plain] = { ...canvas.frames[files.plain]!, x: 4321 };
  await writeCanvas(root, canvas);
  await expect(confirm(before)).rejects.toThrow(/stale/);
});

it("gives other work a turn while it confirms many frames", async () => {
  const before = await prepare();
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 20));
  const yielded = vi.spyOn(globalThis, "setImmediate");
  expect(await confirm(before)).toEqual(all());
  expect(yielded).toHaveBeenCalledTimes(3);
});
