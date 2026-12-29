import { chromium } from "@playwright/test";
import { mutateDesignNodeDuplicateSource } from "@zeros/design-web/html";
import { mutateDesignComponentStateStyles } from "@zeros/design-web/component-states";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeState, setStateRootForTesting } from "../../git";
import { insertWorkspace } from "../../git/state";
import { WorkspaceService } from "../service";
import { resetWorkspaceDesignApisForTests } from "../../design/design-api";
import { resetDesignComponentRendersForTests } from "../../design/component-last-good";

const FIXTURE = path.join(__dirname, "fixtures/design-components");
const params = { workspaceId: "local-main" };
const options = { hostLocalResources: false };
type Frame = { file: string; sourceVersion: string; srcDoc?: string; instances?: { hosts: Record<string, Record<string, unknown>> } };
type Violation = { ruleId: string; severity: string; file: string; line: number; oid?: string; message: string };

describe("the committed component fixture through WorkspaceService", () => {
  let root: string;
  let service: WorkspaceService;
  const call = (op: string, extra: Record<string, unknown> = {}) => service.handle(op, { ...params, ...extra }, options) as Promise<any>;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const read = (file: string) => readFileSync(path.join(root, "design", file), "utf8");
  const frame = async (file: string, variant?: string) =>
    ((await call("design.frame", { frame: file, ...(variant ? { variant } : {}) })) as { frame: Frame }).frame;
  const apply = async (file: string, id: string, operations: Array<Record<string, unknown>>) => {
    const opened = await call("design.foundation.open", { frame: file });
    const result = await call("design.transaction.apply", {
      frame: file,
      transaction: {
        schemaVersion: 1, transactionId: id, documentId: opened.summary.documentId, baseRevision: opened.summary.revision,
        actor: { kind: "human", id: "desktop" }, intent: id, createdAt: 1,
        operations: operations.map((operation, index) => ({ operationId: `${id}-${index}`, ...operation })),
      },
    });
    expect(result.result.receipt.status).toBe("applied");
    return result;
  };
  const prepare = async (file: string) => {
    const navigation = await service.handle("design.navigation.read", params) as { directoryId: string; catalogRevision: string };
    const prepared = await service.handle("design.frames.prepare", {
      ...params, directoryId: navigation.directoryId, catalogRevision: navigation.catalogRevision, files: [file], componentOptions: true,
    }) as { frames: Array<Frame & { instances?: { components: Record<string, { file: string; frame: boolean; elements: unknown[] }> } }> };
    return prepared.frames[0]!;
  };
  const lint = async () => ((await call("design.lint")) as { report: { violations: Violation[] } }).report.violations;

  beforeEach(async () => {
    resetDesignComponentRendersForTests();
    root = await mkdtemp(path.join(tmpdir(), "zeros-design-components-"));
    await cp(FIXTURE, root, { recursive: true });
    setStateRootForTesting(path.join(root, "state"));
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("add", ".");
    git("commit", "-qm", "Fixture");
    service = new WorkspaceService(root);
    insertWorkspace(service["localMainEntry"]());
    await call("design.initialize");
  });
  afterEach(async () => {
    resetWorkspaceDesignApisForTests();
    closeState();
    await rm(root, { recursive: true, force: true });
  });

  it("paints the copy's hover and pressed colors in a prepared instance", async () => {
    const file = "library/chip.html";
    let source = read(file).replace("</template>",
      '<zd-variant name="hover" zd-state="hover"></zd-variant><zd-variant name="pressed" zd-state="active"></zd-variant></template>');
    for (const [state, color] of [["hover", "teal"], ["active", "navy"]] as const)
      source = mutateDesignComponentStateStyles(source, file, { nodeId: "chip-label", state, styles: [["color", color]] }).source;
    writeFileSync(path.join(root, "design", file), mutateDesignNodeDuplicateSource(source, "chip-label", "second"));
    const shown = (await frame("screens/hosts.html")).srcDoc!;
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(shown);
      const part = page.locator('[data-oid="inst-ignored"] [data-zd-part="second"]');
      expect(await part.count()).toBe(1);
      await part.hover({ timeout: 2500 });
      const matchesColor = (expected: string) => part.evaluate((element, name) => {
        const reference = document.createElement("span");
        reference.style.color = name;
        document.body.append(reference);
        const matches = getComputedStyle(reference).color === getComputedStyle(element).color;
        reference.remove();
        return matches;
      }, expected);
      expect(await matchesColor("teal")).toBe(true);
      await page.mouse.down();
      expect(await matchesColor("navy")).toBe(true);
    } finally {
      await browser.close();
    }
  });

  it("prepares the main and its host, and expands each instance with its values or the defaults", async () => {
    // Navigation and preparation run where local resources are hosted.
    const navigation = await service.handle("design.navigation.read", params) as { directoryId: string; catalogRevision: string };
    const prepared = await service.handle("design.frames.prepare", {
      ...params, directoryId: navigation.directoryId, catalogRevision: navigation.catalogRevision,
      files: ["library/chip.html", "screens/hosts.html"], componentOptions: true,
    }) as { frames: Array<Frame & { component?: { reach: Record<string, string> } }>; errors: unknown[] };
    expect(prepared.errors).toEqual([]);
    const [main, host] = prepared.frames;
    expect(main!.component!.reach).toEqual({ width: "css", accent: "css", label: "structure", tone: "structure", motion: "css" });
    expect(host!.instances!.hosts).toEqual({
      "inst-set": { component: "fx-chip", attributes: { label: "Hello", width: "200", tone: "loud" } },
      "inst-ignored": { component: "fx-chip", attributes: {}, ignored: { shape: "round" } },
      "inst-badge": { component: "fx-badge", attributes: { text: "New" } },
    });
    const shown = (await frame("screens/hosts.html")).srcDoc!;
    expect(shown).toContain('<b data-zd-part="chip-label" data-oid="chip-label">Hello</b>');
    expect(shown).toContain('data-tone="loud"');
    expect(shown).toContain('<b data-zd-part="chip-label" data-oid="chip-label">Chip</b>');
    // The derived pad follows each instance's width.
    expect(shown).toMatch(/--zd-width: 200px;[^}]*--zd-pad: 20px;/);
    expect(shown).toMatch(/--zd-width: 160px;[^}]*--zd-pad: 16px;/);
    // The legacy components/ definition expands too, as an instance with its attribute slot.
    expect(shown).toContain('<zd-fx-badge data-oid="inst-badge" text="New" data-zd-instance="1"><span data-zd-part="badge" class="badge">New</span></zd-fx-badge>');
    // The ignored attribute is reported at the instance that carries it.
    expect(await lint()).toEqual([expect.objectContaining({
      ruleId: "component-value-invalid", severity: "warning", file: "screens/hosts.html", line: 11, oid: "inst-ignored",
    })]);
  });

  it("shows each variant of the main under the main's own source version", async () => {
    const plain = await frame("library/chip.html");
    const compact = await frame("library/chip.html", "compact");
    expect(compact.sourceVersion).toBe(plain.sourceVersion);
    expect(compact.srcDoc).toContain("--zd-width: 96px");
    expect(compact.srcDoc).toContain(">Small</b>");
    expect((await frame("library/chip.html", "loud")).srcDoc).toContain('data-tone="loud"');
    expect(plain.srcDoc).toContain("--zd-width: 160px");
  });

  it("writes an instance value and a main default as one line each; undo and redo return the exact bytes and source versions", async () => {
    const host0 = read("screens/hosts.html");
    const main0 = read("library/chip.html");
    const canvas0 = read("meta/canvas.json");
    const hostVersion0 = (await frame("screens/hosts.html")).sourceVersion;
    const mainVersion0 = (await frame("library/chip.html")).sourceVersion;

    await apply("screens/hosts.html", "instance-width", [{ type: "node.set-attribute", nodeId: "inst-set", attribute: "width", value: "240" }]);
    const host1 = read("screens/hosts.html");
    expect(host1).toBe(host0.replace('width="200"', 'width="240"'));
    const hostVersion1 = (await frame("screens/hosts.html")).sourceVersion;
    expect(hostVersion1).not.toBe(hostVersion0);
    expect((await frame("screens/hosts.html")).srcDoc).toMatch(/--zd-width: 240px;[^}]*--zd-pad: 24px;/);

    await apply("library/chip.html", "main-width", [{ type: "component.set-option", file: "library/chip.html", option: "width", variant: null, value: 120 }]);
    expect(read("library/chip.html")).toBe(main0.replace('default="160"', 'default="120"'));
    expect((await frame("screens/hosts.html")).srcDoc).toMatch(/--zd-width: 120px;[^}]*--zd-pad: 12px;/);

    // The legacy components/ definition is still read from its file, so the
    // edits leave meta/canvas.json byte for byte.
    expect(read("meta/canvas.json")).toBe(canvas0);

    await call("design.history.undo");
    expect(read("library/chip.html")).toBe(main0);
    expect((await frame("library/chip.html")).sourceVersion).toBe(mainVersion0);
    await call("design.history.undo");
    expect(read("screens/hosts.html")).toBe(host0);
    expect((await frame("screens/hosts.html")).sourceVersion).toBe(hostVersion0);
    await call("design.history.redo");
    expect(read("screens/hosts.html")).toBe(host1);
    expect((await frame("screens/hosts.html")).sourceVersion).toBe(hostVersion1);
  });

  it("deletes and reorders layers alone on their lines without leaving blank or shared lines", async () => {
    const host0 = read("screens/hosts.html");
    await apply("screens/hosts.html", "delete", [{ type: "node.delete", nodeId: "inst-badge" }]);
    expect(read("screens/hosts.html")).toBe(host0.replace('      <zd-fx-badge data-oid="inst-badge" text="New"></zd-fx-badge>\n', ""));
    await call("design.history.undo");
    expect(read("screens/hosts.html")).toBe(host0);

    await apply("screens/hosts.html", "move", [{ type: "node.move", nodeId: "hosts-title", parentId: "hosts-root", beforeId: null }]);
    const title = '      <h1 data-oid="hosts-title">Instances</h1>\n';
    expect(read("screens/hosts.html")).toBe(host0.replace(title, "").replace("    </main>", `${title}    </main>`));
    await call("design.history.undo");
    expect(read("screens/hosts.html")).toBe(host0);
  });

  it("refuses to delete a placed main when asked only if unused, and reports instances of a main whose file is gone", async () => {
    const refused = await call("design.frame.delete", { frame: "library/chip.html", ifUnused: true });
    expect(refused.inUse).toEqual({ component: "fx-chip", title: "Chip \u2014 main", instances: 2, frames: 1 });
    expect(read("library/chip.html")).toContain("data-zd-options");

    await rm(path.join(root, "design/library/chip.html"));
    const missing = (await lint()).filter((violation) => violation.ruleId === "component-undefined");
    expect(missing.map((violation) => [violation.oid, violation.severity])).toEqual([["inst-set", "error"], ["inst-ignored", "error"]]);
    expect(missing[0]!.message).toContain("library/chip.html, which is missing");
    const host = await frame("screens/hosts.html");
    expect(host.srcDoc).toContain('<h1 data-oid="hosts-title">Instances</h1>');
    expect(host.srcDoc).not.toContain("chip-label");
  });

  it("puts and deletes canvas items, writing only those entries, and undo returns meta/canvas.json byte for byte", async () => {
    const canvas0 = read("meta/canvas.json");
    const put = await call("design.canvas.item.put", { pageId: "page_library", item: { kind: "note", x: 0, y: 300, width: 200, height: 80, text: "Added" } });
    const canvas1 = read("meta/canvas.json");
    // The new entry follows its neighbors, laid out on one line as they are.
    const { id, ...fields } = put.item;
    const entry = Object.entries({ ...fields, id }).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(", ");
    expect(canvas1).toBe(canvas0.replace('"target": "design/brief.md" }', `"target": "design/brief.md" },\n        { ${entry} }`));
    await call("design.canvas.item.delete", { pageId: "page_library", itemId: "item_section" });
    const canvas2 = read("meta/canvas.json");
    expect(canvas2).toBe(canvas1.replace(/\{ "id": "item_section"[^}]*\},\n {8}/, ""));
    await call("design.history.undo");
    expect(read("meta/canvas.json")).toBe(canvas1);
    await call("design.history.undo");
    expect(read("meta/canvas.json")).toBe(canvas0);
  });

  it("moves a frame by writing only its coordinate, and undo returns the coordinate", async () => {
    const canvas0 = read("meta/canvas.json");
    await call("design.canvas.update", { frame: "screens/hosts.html", x: 50, y: 0, w: 800, h: 600, z: 0 });
    const moved = read("meta/canvas.json");
    const at = '"source": "screens/hosts.html",\n      "title": "Hosts",\n      "x": ';
    expect(moved).toBe(canvas0.replace(`${at}0`, `${at}50`));
    await call("design.history.undo");
    expect(read("meta/canvas.json")).toBe(canvas0);
  });

  it("moves a components/ definition onto the canvas as its registered main in one undo step", async () => {
    const canvas0 = read("meta/canvas.json");
    const badge0 = read("components/fx-badge.html");
    const exists = (file: string) => existsSync(path.join(root, "design", file));
    expect((await prepare("screens/hosts.html")).instances!.components["fx-badge"]).toMatchObject({ file: "components/fx-badge.html", frame: false });
    const moved = await call("design.component.move", { component: "fx-badge", pageId: "page_library" });
    expect(moved.frame).toMatchObject({ file: "library/fx-badge.html", pageId: "page_library", title: "Fx badge" });
    expect(exists("components/fx-badge.html")).toBe(false);
    const main = read("library/fx-badge.html");
    // The attribute slot becomes a text option with its fallback as the
    // default, and the definition's ids name the main's layers.
    expect(main).toBe(badge0.replace("<html>\n", [
      "<html>",
      "  <head>",
      "    <title>Fx badge</title>",
      "    <template data-zd-options>",
      '<zd-option name="text" type="text" default="Badge"></zd-option>',
      "    </template>",
      "  </head>\n",
    ].join("\n")).replace('data-zid="badge"', 'data-oid="badge"').replace('<slot data-zd-attr="text">Badge</slot>', "{{ text }}"));
    const canvas = JSON.parse(read("meta/canvas.json"));
    expect(canvas.pages[0].frames).toHaveLength(2);
    expect(Object.values(canvas.frames)).toContainEqual(expect.objectContaining({ source: "library/fx-badge.html", component: "fx-badge" }));
    // The instance keeps its value, now through the main's option, and is the
    // main's root layer.
    expect((await frame("screens/hosts.html")).srcDoc).toContain('<span data-zd-part="badge" data-oid="badge" class="badge" data-zd-root="">New</span>');
    // Its Options now come from the main, and Edit main opens it.
    expect((await prepare("screens/hosts.html")).instances!.components["fx-badge"]).toMatchObject({
      file: "library/fx-badge.html", frame: true,
      elements: [{ tag: "zd-option", attributes: [{ name: "name", value: "text" }, { name: "type", value: "text" }, { name: "default", value: "Badge" }] }],
    });
    // Only the fixture's own findings: the badge's class has no stylesheet here either.
    expect((await lint()).map((violation) => [violation.file, violation.ruleId])).toEqual([
      ["library/fx-badge.html", "unknown-class"], ["screens/hosts.html", "component-value-invalid"],
    ]);

    await call("design.history.undo");
    expect(read("components/fx-badge.html")).toBe(badge0);
    expect(read("meta/canvas.json")).toBe(canvas0);
    expect(exists("library/fx-badge.html")).toBe(false);
    expect((await frame("screens/hosts.html")).srcDoc).toContain('<span data-zd-part="badge" class="badge">New</span>');
    await call("design.history.redo");
    expect(read("library/fx-badge.html")).toBe(main);
    expect(exists("components/fx-badge.html")).toBe(false);
  });

  it("moves a main that foundation registers, then edits its instance and the main, and an instance override outlives main edits", async () => {
    const write = (file: string, body: string) => writeFileSync(path.join(root, "design", file), body);
    const canvas0 = JSON.parse(read("meta/canvas.json"));
    canvas0.foundation = {
      schemaVersion: 1, parameters: [], variants: [],
      components: [{ id: "fx-badge", name: "Fx badge", file: "components/fx-badge.html", props: [], slots: [] }],
    };
    write("meta/canvas.json", `${JSON.stringify(canvas0, null, 2)}\n`);
    await call("design.component.move", { component: "fx-badge", pageId: "page_library" });
    expect(JSON.parse(read("meta/canvas.json")).foundation?.components ?? []).toEqual([]);
    const part = "::zeros-part:inst-badge:badge";
    const badge = async () => /<span data-zd-part="badge"[^>]*>/.exec((await frame("screens/hosts.html")).srcDoc!)![0];

    // Absolute position, and any other Style edit, on the instance.
    await apply("screens/hosts.html", "absolute", [{ type: "node.set-styles", nodeId: "inst-badge", styles: { position: "absolute" } }]);
    expect(read("screens/hosts.html")).toContain('<zd-fx-badge data-oid="inst-badge" text="New" style="position:absolute;">');
    // An edit on the main reaches the instance.
    await apply("library/fx-badge.html", "main-color", [{ type: "node.set-styles", nodeId: "badge", styles: { color: "rgb(1, 2, 3)" } }]); // check:ui ignore-line -- authored frame colour fixture.
    expect(await badge()).toContain("color:rgb(1, 2, 3)"); // check:ui ignore-line -- authored frame colour fixture.
    // The instance overrides the part; a later main edit leaves the override.
    await apply("screens/hosts.html", "override", [{ type: "node.set-styles", nodeId: part, styles: { color: "rgb(4, 5, 6)" } }]); // check:ui ignore-line -- authored frame colour fixture.
    await apply("library/fx-badge.html", "main-color-2", [{ type: "node.set-styles", nodeId: "badge", styles: { color: "rgb(7, 8, 9)" } }]); // check:ui ignore-line -- authored frame colour fixture.
    expect(await badge()).toMatch(/color:rgb\(7, 8, 9\);?\s*color:\s*rgb\(4, 5, 6\)/); // check:ui ignore-line -- authored frame colour fixture.
    // Removing the override shows the main's newest value.
    await apply("screens/hosts.html", "reset", [{ type: "node.set-styles", nodeId: part, styles: { color: null } }]);
    expect(read("screens/hosts.html")).not.toContain("zd-style-badge");
    const shown = await badge();
    expect(shown).toContain("color:rgb(7, 8, 9)"); // check:ui ignore-line -- authored frame colour fixture.
    expect(shown).not.toContain("rgb(4, 5, 6)"); // check:ui ignore-line -- authored frame colour fixture.
  });

  it("edits a folder whose foundation still lists a moved main's old components/ file, and drops that entry", async () => {
    await call("design.component.move", { component: "fx-badge", pageId: "page_library" });
    // An earlier build moved the main but left its foundation entry behind.
    const canvas = JSON.parse(read("meta/canvas.json"));
    canvas.foundation = {
      schemaVersion: 1, parameters: [], variants: [],
      components: [{ id: "fx-badge", name: "Fx badge", file: "components/fx-badge.html", props: [], slots: [] }],
    };
    writeFileSync(path.join(root, "design/meta/canvas.json"), `${JSON.stringify(canvas, null, 2)}\n`);
    await apply("screens/hosts.html", "stale", [{ type: "node.set-styles", nodeId: "hosts-title", styles: { color: "red" } }]); // check:ui ignore-line -- authored frame colour fixture.
    await apply("library/fx-badge.html", "main", [{ type: "node.set-styles", nodeId: "badge", styles: { opacity: "0.5" } }]);
    expect(JSON.parse(read("meta/canvas.json")).foundation?.components ?? []).toEqual([]);
    expect((await frame("screens/hosts.html")).srcDoc).toMatch(/<span data-zd-part="badge"[^>]*opacity:0\.5/);
  });
  it("refuses to move a component that is already a main or has no components/ file", async () => {
    await expect(call("design.component.move", { component: "fx-chip" })).rejects.toThrow(/already a main/);
    await expect(call("design.component.move", { component: "fx-none" })).rejects.toThrow(/components\/fx-none\.html/);
  });
});
