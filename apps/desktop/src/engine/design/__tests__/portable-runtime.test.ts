import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { primeDesignDirectoryName, forgetDesignDirectoryName } from "../directory-registry";
import { expect, it } from "vitest";
import { createSnapshotRuntime } from "@zeros/design-runtime";
import { prepareFrameRenderSource } from "../render-preparation";
import { layoutDesignCaptureSheets } from "../capture-sheet";

it("prepares the same component, styles, asset and generation from a host snapshot as Local", async () => {
  const file = "page/card.html";
  const viewport = { width: 480, height: 320 };
  const source = '<html><head><link rel="stylesheet" href="../tokens.css"></head><body><zd-tag></zd-tag><img src="../photo.png"><script>bad()</script></body></html>';
  const sources = { "tokens.css": "strong{color:red}", "components/tag.html": "<!doctype html><html><body><strong>Ready</strong></body></html>" };
  const asset = Buffer.from("image");
  const snapshot = createSnapshotRuntime({ sources, readAsset: async name => name === "photo.png" ? asset : null });
  const result = await snapshot.prepare(file, source, viewport);
  expect(result.sanitized).toContain("Ready");
  expect(result.sanitized).toContain("color:red");
  expect(result.sanitized).toContain(asset.toString("base64"));
  expect(result.sanitized).not.toContain("bad()");
  const local = await prepareFrameRenderSource("/fixture", source, viewport, sources, async () => asset, file);
  expect(result).toEqual(local);
  const items = [{ id: "card", viewport, html: result.sanitized, maxDimension: 128 }];
  expect(snapshot.layout(items)).toEqual(layoutDesignCaptureSheets(items));
});

it("keeps personal and organization Local styles and generations independent of cloud snapshots", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "design-owners-"));
  const owners = ["personal", "organization"].map(name => path.join(root, name));
  const file = "card.html";
  const viewport = { width: 480, height: 320 };
  const html = '<html><head><link rel="stylesheet" href="shared.css"></head><body>Card</body></html>';
  const local = (owner: string) => prepareFrameRenderSource(owner, html, viewport, undefined, undefined, file);
  try {
    for (const owner of owners) {
      primeDesignDirectoryName(owner, "Design");
      await mkdir(path.join(owner, "Design"), { recursive: true });
      await writeFile(path.join(owner, "Design/shared.css"), `body{--owner:${path.basename(owner)}}`);
    }
    const before = await Promise.all(owners.map(local));
    const cloud = await createSnapshotRuntime({ sources: { "shared.css": "body{--owner:cloud}" } }).prepare(file, html, viewport);
    expect(cloud.sanitized).toContain("--owner:cloud");
    expect(before[0]!.sanitized).toContain("--owner:personal");
    expect(before[1]!.sanitized).toContain("--owner:organization");
    expect(new Set([...before, cloud].map(frame => frame.sourceVersion)).size).toBe(3);
    expect(await Promise.all(owners.map(local))).toEqual(before);
  } finally {
    for (const owner of owners) forgetDesignDirectoryName(owner);
    await rm(root, { recursive: true, force: true });
  }
});
