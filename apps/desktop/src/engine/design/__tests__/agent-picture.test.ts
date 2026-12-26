import { designPictureAnswerSchema, DESIGN_TOOL_INPUTS } from "@zeros/design-runtime/agent-tools";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runGit } from "../../git/git-exec";
import { pictureOfDesign } from "../agent-picture";
import { designAgentPlace, type DesignAgentPlace } from "../agent-target";
import { DesignBrowserBusyError, measureDesignFrame, setDesignCaptureConfig } from "../capture-client";
import { startDesignCaptureService, type DesignCaptureService } from "../capture-service";
import { designTestBrowser } from "./design-test-browser";

vi.mock("../capture-client", async original => {
  const client = await original<typeof import("../capture-client")>();
  return { ...client, measureDesignFrame: vi.fn(client.measureDesignFrame) };
});

const { measure, colors } = designTestBrowser();
const red = [255, 0, 0, 255], blue = [0, 0, 255, 255], lime = [0, 255, 0, 255], white = [255, 255, 255, 255];
let service: DesignCaptureService;
let place: DesignAgentPlace;
beforeEach(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "zeros-design-picture-"));
  place = designAgentPlace(root, [{ id: "one", path: root }]);
  const frame = (source: string, title: string, width: number, height: number, more = {}) => ({ kind: "html", source, title, x: 0, y: 0, width, height, ...more });
  const files = {
    "meta/design.toml": 'format = "zeros-design"\nversion = 3\nid = "design_web"\ncanvas = "canvas.json"\n',
    "meta/canvas.json": JSON.stringify({
      version: 2, id: "main", title: "Product", themes: [{ id: "day", label: "Day", base: true }, { id: "night", label: "Night" }],
      pages: [{ id: "p1", title: "Landing", folder: "landing", frames: ["home", "button"], items: [{ id: "note-1", kind: "note", x: 0, y: 0, width: 240, height: 120, text: "Hi" }] }],
      frames: { home: frame("landing/home.html", "Home", 1000, 800), button: frame("landing/button.html", "Button", 100, 40, { component: "button" }) },
    }),
    "landing/home.html": `<!doctype html><html><head><style>*{margin:0}main{height:200px;background:red}[data-zd-theme="night"] main{background:blue}@media(max-width:500px){main{background:lime}}
.low{position:absolute;top:1500px;width:20px;height:20px;background:blue}</style></head>
<body><main data-oid="root"></main><zd-button data-oid="send"></zd-button><p data-oid="off" hidden>Off</p><p data-oid="empty"></p><i data-oid="low" class="low"></i></body></html>`,
    "landing/button.html": '<!doctype html><html><head></head><body><button data-oid="box" style="display:block;border:0;width:100px;height:40px;background:blue"></button></body></html>',
  };
  for (const [file, source] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, "Design", file)), { recursive: true });
    await writeFile(path.join(root, "Design", file), source);
  }
  await runGit(root, ["init", "-q"]);
  await runGit(root, ["add", "."]);
  service = await startDesignCaptureService(async () => { throw new Error("No capture."); }, undefined, undefined, undefined, measure);
  setDesignCaptureConfig({ url: service.url, token: service.token });
});
afterEach(async () => {
  setDesignCaptureConfig(undefined);
  await service.stop();
  await rm(place.workingFolder, { recursive: true, force: true });
});
const HOME = "Design/landing/home.html";
const picture = (input: object, signal?: AbortSignal) => pictureOfDesign(DESIGN_TOOL_INPUTS.design_picture.parse(input), place, signal);
const refusal = (input: object) => picture(input).then(() => null, error => [error.code, error.target, error.message]);

it("shows a frame as the canvas does, in another theme and on a narrow screen", async () => {
  const { answer, png } = await picture({ target: `./${HOME}` });
  expect(answer).toEqual({ target: HOME, theme: "day", width: 1000, height: 800, scale: 1 });
  expect(designPictureAnswerSchema.parse(answer)).toEqual(answer);
  expect(await colors(png, [[500, 100], [50, 220], [500, 500]])).toEqual([red, blue, white]);

  const night = await picture({ target: HOME, theme: "night", maxSize: 300 });
  expect(night.answer).toEqual({ target: HOME, theme: "night", width: 300, height: 240, scale: 0.3 });
  expect(await colors(night.png, [[150, 30]])).toEqual([blue]);

  const phone = await picture({ target: HOME, width: 390, height: 1600 });
  expect(phone.answer).toMatchObject({ width: 312, height: 1280, scale: 0.8 });
  expect(await colors(phone.png, [[150, 30], [8, 1208]])).toEqual([lime, blue]);
});

it("crops to a layer, also to a placed component, and shows small things at twice their size", async () => {
  const send = await picture({ target: `${HOME}#send` });
  expect(send.answer).toEqual({ target: `${HOME}#send`, theme: "day", width: 200, height: 80, scale: 2 });
  expect(await colors(send.png, [[1, 1], [198, 78]])).toEqual([blue, blue]);
  expect((await picture({ target: `${HOME}#root` })).answer).toMatchObject({ width: 1280, height: 256, scale: 1.28 });
  expect((await picture({ target: "Design/landing/button.html" })).answer).toMatchObject({ width: 200, height: 80, scale: 2 });
});

it("says why there is no picture", async () => {
  for (const target of ["Design/landing/", "Design/landing/#note-1"]) expect(await refusal({ target })).toEqual(["invalid", target, "A picture shows a frame or one of its layers."]);
  for (const target of ["Design/landing/gone.html", `${HOME}#gone`, "src/home.html"]) expect((await refusal({ target }))!.slice(0, 2)).toEqual(["not_found", target]);
  expect(await refusal({ target: `${HOME}#off` })).toEqual(["invalid", `${HOME}#off`, "That layer is hidden."]);
  expect((await refusal({ target: `${HOME}#empty` }))![2]).toMatch(/^That layer has no size of its own\./);
  expect((await refusal({ target: `${HOME}#low` }))![2]).toBe("That layer is at 0,1500, outside the frame's 1000x800. A larger width or height shows it, unless it is in a box that scrolls.");
  expect((await picture({ target: `${HOME}#low`, height: 1600 })).answer).toMatchObject({ width: 40, height: 40 });
  expect((await refusal({ target: HOME, theme: "dusk" }))!).toEqual(["invalid", HOME, 'Unknown theme "dusk". Choose one of: day, night.']);

  vi.mocked(measureDesignFrame).mockRejectedValueOnce(new DesignBrowserBusyError());
  expect((await refusal({ target: HOME }))!).toEqual(["busy", HOME, "The browser is busy. Try again."]);
  vi.mocked(measureDesignFrame).mockRejectedValueOnce(new Error("Crashed."));
  expect((await refusal({ target: HOME }))!).toEqual(["unavailable", HOME, "The browser could not draw this frame."]);
  const turn = new AbortController();
  turn.abort(new Error("Turn ended."));
  await expect(picture({ target: HOME }, turn.signal)).rejects.toThrow("Turn ended.");
  setDesignCaptureConfig(undefined);
  expect((await refusal({ target: HOME }))!).toEqual(["unavailable", HOME, "This computer has no browser to take pictures with."]);
  await writeFile(path.join(place.workingFolder, "Design/meta/canvas.json"), "{");
  expect((await refusal({ target: HOME }))!.slice(0, 2)).toEqual(["unavailable", "Design/"]);
});
