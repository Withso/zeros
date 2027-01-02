import { cloudQueuedPrompt } from "../cloud-queued-prompt";
import { CloudV2PromptSchema } from "@zeros/protocol/cloud-v2-prompts";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerDesignFrame } from "../composer-design-frame";
import { composerSendButton, composerSubmitState } from "../composer-submit-action";
import { resetDesignRuntimeStoreForTests, useDesignRuntimeStore } from "../../design-workspace/state/design-runtime-store";
import {
  cloudEditorSelection, presentCloudSelection, presentDesignCanvas, visibleCanvasFrames, visibleDesignCanvas,
} from "../../design-workspace/state/visible-design-canvas";
import type { DesignWorkspaceSnapshotWire } from "../../../platform/git";
import { resetDesignWorkspaceUiForTests, useDesignWorkspaceUiStore } from "../../design-workspace/state/design-workspace-ui";

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  project: { repoSlug: "project" },
  useWorkspaces: vi.fn(),
  peekWorkspaces: vi.fn(),
  repositoryFolders: {} as Record<string, string>,
}));
vi.mock("../../../platform/bridge/direct-design", () => ({
  cloudDesignTarget: () => ({ key: "boot", repositories: ["org/app", "org/web"] }),
  cloudDesignAgentDirectory: (_cwd: string, repository: string, directory: string) =>
    [mocks.repositoryFolders[repository], directory].filter(Boolean).join("/"),
}));
vi.mock("../file-attachment-transfer", () => ({ ensureFileAttachment: mocks.upload }));
vi.mock("../../../state/use-projects", () => ({
  useProjectForFolder: (cwd: string | null) => (cwd ? mocks.project : null),
  useWorkspacesFor: mocks.useWorkspaces,
  peekWorkspacesFor: mocks.peekWorkspaces,
}));

function readContext(options: Parameters<typeof useComposerDesignFrame>[0]) {
  let context: ReturnType<typeof useComposerDesignFrame> | undefined;
  function Probe() {
    context = useComposerDesignFrame(options);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return context!;
}


const options = { cwd: "/work/project/app", active: true };
const workspace = { id: "workspace", path: "/work/project", placement: "local" as const, organizationId: null };
const frames = ["phone", "tablet"].map(name => ({
  file: name + ".html", title: name, frameId: "frame_" + name, sourceVersion: "a".repeat(24),
}));
function present(owner = workspace) {
  return presentDesignCanvas({ workspace: owner, directoryId: "design_directory", frames, pageTitle: "Start here" });
}
function select(frame: string) {
  useDesignWorkspaceUiStore.getState().setSelection("workspace", frame, null, [], { frameSelected: true });
}

describe("composer selection at send", () => {
  beforeEach(() => {
    visibleDesignCanvas.setState({ canvas: null });
    resetDesignWorkspaceUiForTests();
    resetDesignRuntimeStoreForTests();
    mocks.useWorkspaces.mockReturnValue({ workspaces: [workspace] });
    mocks.peekWorkspaces.mockReturnValue([workspace]);
    useDesignWorkspaceUiStore.getState().bindDirectory("workspace", "design_directory");
  });

  it("names the selected frame and page only while Design is active", () => {
    const hide = present();
    expect(readContext(options).pill).toBeNull();
    select("phone.html");
    expect(readContext(options).pill).toMatchObject({ label: "phone", tooltip: "phone · Start here" });
    hide();
    expect(readContext(options).pill).toBeNull();
  });

  it("has no hint or context for cloud, a different directory, or an unlisted frame", () => {
    present();
    select("phone.html");
    const cloud = readContext({ cwd: "cloud://org/workspace/repo", active: true });
    expect(cloud.pill).toBeNull();
    expect(cloud.capture()).toBeNull();
    useDesignWorkspaceUiStore.getState().bindDirectory("workspace", "another-directory");
    expect(readContext(options).capture()).toBeNull();
    useDesignWorkspaceUiStore.getState().bindDirectory("workspace", "design_directory");
    select("removed.html");
    expect(readContext(options).pill).toBeNull();
  });

  it("keeps a newly visible canvas when an older retained surface releases ownership", () => {
    const releaseOld = present();
    const releaseNew = present();
    releaseOld();
    select("phone.html");
    expect(readContext(options).capture()).toMatchObject({ frame: "phone.html" });
    releaseNew();
    expect(readContext(options).capture()).toBeNull();
  });

  it("attaches only while the canvas is visible and selected, including rapid switches before Enter", () => {
    const context = readContext(options);
    const hide = present();
    expect(context.capture()).toBeNull();
    select("phone.html");
    expect(context.capture()).toMatchObject({ frame: "phone.html", intent: "design" });
    hide();
    expect(context.capture()).toBeNull();
  });

  it("freezes the latest selected frames and layers at submit", () => {
    const hide = present();
    select("phone.html");
    const context = readContext(options);
    useDesignWorkspaceUiStore.getState().setSelectedTargets("workspace", [{frame:"tablet.html",nodeId:"heading"},{frame:"phone.html"}]);
    const submitted = context.capture();
    hide();
    expect(submitted).toEqual([expect.objectContaining({frame:"tablet.html",nodeId:"heading"}),expect.objectContaining({frame:"phone.html"})]);
  });

  it("rejects another workspace, changed placement, and a hidden composer", () => {
    const hide = present();
    select("phone.html");
    expect(readContext({...options, active:false}).capture()).toBeNull();
    const context = readContext(options);
    for (const owner of [{...workspace,id:"other"}, {...workspace,placement:"cloud"}, {...workspace,organizationId:"other"}]) {
      mocks.peekWorkspaces.mockReturnValue([owner]);
      expect(context.capture()).toBeNull();
    }
    hide();
  });

  it("allows historical organization-owned Local workspaces", () => {
    const owner = {...workspace, organizationId: "org"};
    mocks.peekWorkspaces.mockReturnValue([owner]);
    mocks.useWorkspaces.mockReturnValue({ workspaces: [owner] });
    const hide = presentDesignCanvas({workspace:owner, directoryId:"design_directory", frames, pageTitle:"Start here"});
    select("phone.html");
    expect(readContext(options).capture()).toMatchObject({organizationId:"org", frame:"phone.html"});
    hide();
  });

  it("attaches a selected frame whose source is still preparing", () => {
    const snapshot = { frames: [frames[0]], preparation: { revision: "a".repeat(64), epoch: 1, current: ["phone.html"], errors: {},
      descriptions: [{ file: "phone.html", frameId: "frame_phone", title: "phone", preparation: "unprepared" },
        { file: "tablet.html", frameId: "frame_tablet", title: "tablet", preparation: "unprepared" }] } } as unknown as DesignWorkspaceSnapshotWire;
    presentDesignCanvas({ workspace, directoryId: "design_directory", frames: visibleCanvasFrames(snapshot), pageTitle: "Start here" });
    select("tablet.html");
    const target = readContext(options).capture();
    expect(target).toMatchObject({ frame: "tablet.html", frameId: "frame_tablet" });
    expect((target as { revision?: string }).revision).toBeUndefined();
  });

  it("skips missing targets in a mixed canvas selection", () => {
    present();
    useDesignWorkspaceUiStore.getState().setSelectedTargets("workspace", [
      { frame: "note.html" }, { frame: "tablet.html" }, { frame: "phone.html" },
    ]);
    const context = readContext(options);
    expect(context.capture()).toMatchObject([{ frame: "tablet.html" }, { frame: "phone.html" }]);
    expect(context.pill).toMatchObject({ label: "2 selected", tooltip: "tablet, phone · Start here" });
  });

  it("uses the current layer's authored name while retaining its oid in the reference", () => {
    present();
    const runtime = useDesignRuntimeStore.getState();
    const node = { oid: "banner-orbit", tag: "h1", name: "Heading", layerName: "Heading", text: null, visible: true, children: [] };
    const sourceVersion = frames[0]!.sourceVersion;
    runtime.publishSnapshot(workspace.id, workspace.path, "phone.html", {
      sourceVersion, revision: 1, tree: [node], warnings: [],
      frame: { ...node, sourceVersion, selector: "h1", breadcrumb: [], styles: {}, rect: { x: 0, y: 0, width: 40, height: 20 } },
      viewport: { width: 100, height: 80, scrollX: 0, scrollY: 0 },
    }, sourceVersion);
    useDesignWorkspaceUiStore.getState().setSelectedTargets("workspace", [{ frame: "phone.html", nodeId: node.oid }]);
    const context = readContext(options);
    expect(context.pill).toMatchObject({ label: "phone / Heading", tooltip: "phone / Heading · Start here" });
    expect(context.capture()).toMatchObject({ frame: "phone.html", nodeId: "banner-orbit" });
  });

  it("omits dismissed context until the message is sent or the selection changes", () => {
    present();
    select("phone.html");
    const context = readContext(options);
    context.dismiss();
    expect(context.capture()).toBeNull();
    context.sent();
    expect(context.capture()).toMatchObject({ frame: "phone.html" });
    context.dismiss();
    select("tablet.html");
    expect(context.capture()).toMatchObject({ frame: "tablet.html" });
    select("phone.html");
    expect(context.capture()).toMatchObject({ frame: "phone.html" });
  });

  it("uses the editor's empty state for Send, and the parked rows, not the composer, for pending first turns", () => {
    const source = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
    const canSend = source.slice(source.indexOf("const canSend ="), source.indexOf("// Attach-time staging"));
    expect(canSend).toContain("!composerEmpty");
    const autoSend = source.slice(source.indexOf("// A dispatcher-seeded or typed first message"), source.indexOf("// Append only targets"));
    expect(autoSend).toContain("parkedTurns?.some(composerDraftHasPayload)");
    expect(autoSend).toContain("drainParkedTurns(false)");
    expect(autoSend).not.toContain("composerEmpty");
    expect(autoSend).not.toContain("submitRef");
  });

  it("keeps Queue-click intent distinct from Enter's saved behavior", () => {
    const source = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
    const box = readFileSync(new URL("../chat-box-card.tsx", import.meta.url), "utf8");
    const clickStart = box.indexOf("onSubmit={(e) => {");
    const clickEnd = box.indexOf("<PromptInputBody", clickStart);
    expect(box.slice(clickStart, clickEnd)).toContain("composerSubmit.followUpBehaviorOverride");

    const enterStart = source.indexOf("submitRef.current =");
    const enterEnd = source.indexOf("// InlineEdit", enterStart);
    expect(source.slice(enterStart, enterEnd)).toContain("submitComposer(undefined, recordActivity)");

    const buttonStart = box.indexOf("<PromptInputSubmit", clickStart);
    expect(box.slice(buttonStart, box.indexOf("/>", buttonStart))).toContain("aria-keyshortcuts={composerSendShortcut}");
    expect(source).toContain("send={composerSendButton(composerSubmit, {");
    const typed = { preparing: false, failed: false, held: false, empty: false, canSend: true, canSave: false };
    const running = (followUpPolicy?: "steer") => composerSubmitState({ streaming: true, hasDraft: true, editingQueuedMessage: false, followUpPolicy });
    expect(composerSendButton(running(), typed).shortcut).toBeUndefined();
    expect(composerSendButton(running("steer"), typed).shortcut).toBe("Enter");
  });

  it("uses the same submitted context for queue and steer, without a manual pin", () => {
    const source = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
    expect(source).not.toContain('label="Attach selected frame"');
    expect(source).not.toContain('Meta+Shift+F');
    const send = source.slice(source.indexOf("const runSend ="), source.indexOf("const submittedDraftUnchanged"));
    expect(send).toContain("prepareDesignFrameAttachments(capabilitiesBridge, submittedDesignFrame)");
    expect(send).toContain("extras?.followUpBehavior ?? getFollowUpBehavior()");
  });
});

it("freezes only registered references from the exact visible cloud owner and supports dismissal", async () => {
  const cwd = "cloud://4e9321a6-0f77-4c61-8a47-adcba781f634/ab0a21ca-f72f-4ec8-9065-39577c029f44";
  const current = { cwd, owner: "boot", repository: "org/app", directory: "Design", revision: "a".repeat(64),
    items: [{ workspaceId: cwd, directoryId: "design_one", pageId: "page", frame: "home/card.html", frameId: "card",
      label: "Card", nodeId: "price" }] };
  const release = presentCloudSelection(current);
  const next = presentCloudSelection({ ...current });
  release();
  try {
    const context = readContext({ cwd, active: true });
    expect(context.pill?.label).toBe("Card");
    expect(context.capture()).toBeNull();
    expect(readContext({ cwd: cwd + "/other", active: true }).captureCloud()).toBeUndefined();
    expect(readContext({ cwd, active: false }).captureCloud()).toBeUndefined();
    const prepare = context.captureCloud()!;
    context.dismiss();
    expect(context.captureCloud()).toBeUndefined();
    next();
    const [reference] = await prepare();
    const text = await reference!.sourceFile!.text();
    expect(text).toContain("Design/home/card.html");
    expect(text).toContain("price");
    expect(text).toContain("org/app");
    const path = ".context/attachments/" + reference!.id + "/" + reference!.name;
    mocks.upload.mockResolvedValue({ relativePath: path, bytes: reference!.size });
    const queued = cloudQueuedPrompt({ cwd, chatId: "chat", text: "Edit it", displayText: "Edit it",
      snapshot: { json: { type: "doc" }, attachments: [], segments: [{ type: "text", text: "Edit it" }], displayText: "Edit it", isEmpty: false },
      prepareAdditional: prepare });
    const payload = await queued.cloudQueue!.prepareDurable!();
    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(payload.segments?.at(-1)).toMatchObject({ type: "attachment", name: "design-selection.md", diskPath: path });
    const prompt = CloudV2PromptSchema.parse({ chatId: "chat", userMessageId: "turn", agentId: "codex", startedAt: 1,
      prompt: [{ type: "text", text: payload.text }, ...payload.attachments!],
      bubble: { attachments: payload.bubbleAttachments, segments: payload.segments } });
    expect(JSON.stringify(prompt)).not.toContain("home/card.html");
    expect(JSON.stringify(prompt)).toContain(path);
    expect(readContext({ cwd, active: true }).pill).toBeNull();
  } finally { next(); }
});

it("attaches the shared editor's frames and layers on a cloud checkout as source in the VM checkout", async () => {
  const cwd = "cloud://4e9321a6-0f77-4c61-8a47-adcba781f634/ab0a21ca-f72f-4ec8-9065-39577c029f44";
  const editor = {
    cwd, owner: "boot", repository: "org/app", directory: "app - Design", directoryId: "design_one", pageId: "page",
    pageTitle: "Home", frames: [{ file: "home/card.html", frameId: "card", title: "Card", sourceVersion: "b".repeat(24) }],
    layerLabel: (frame: string, nodeId: string) => frame === "home/card.html" && nodeId === "price" ? "Price" : undefined,
  };
  expect(cloudEditorSelection({ ...editor, targets: [] })).toBeNull();
  expect(cloudEditorSelection({ ...editor, targets: [{ frame: "gone.html" }] })).toBeNull();
  const selection = cloudEditorSelection({ ...editor, targets: [{ frame: "home/card.html", nodeId: "price" }, { frame: "gone.html" }] });
  expect(selection).toMatchObject({ cwd, owner: "boot", repository: "org/app", directory: "app - Design", items: [{
    workspaceId: cwd, directoryId: "design_one", pageId: "page", frame: "home/card.html", frameId: "card", nodeId: "price",
    label: "Card / Price", pageTitle: "Home" }] });
  const release = presentCloudSelection(selection!);
  try {
    const context = readContext({ cwd, active: true });
    expect(context.pill).not.toBeNull();
    expect(context.capture()).toBeNull();
    const [reference] = await context.captureCloud()!();
    const text = await reference!.sourceFile!.text();
    expect(text).toContain("app - Design/home/card.html");
    expect(text).toContain("price");
    expect(text).toContain("org/app");
  } finally { release(); }
});

it("names a selection's source from the project folder in a workspace of several repositories", async () => {
  const cwd = "cloud://4e9321a6-0f77-4c61-8a47-adcba781f634/ab0a21ca-f72f-4ec8-9065-39577c029f44";
  const attached = async (repository: string) => {
    const release = presentCloudSelection({ cwd, owner: "boot", repository, directory: "Design", revision: "a".repeat(64),
      items: [{ workspaceId: cwd, directoryId: "design_one", pageId: "page", frame: "home/card.html", frameId: "card", label: "Card" }] });
    try {
      const [reference] = await readContext({ cwd, active: true }).captureCloud()!();
      return JSON.parse((await reference!.sourceFile!.text()).split("\n").at(-1)!);
    } finally { release(); }
  };
  mocks.repositoryFolders = { "org/app": "app", "org/web": "web" };
  try {
    expect(await attached("org/web")).toMatchObject({
      repository: "org/web", directory: "web/Design", targets: [{ source: "web/Design/home/card.html" }] });
  } finally { mocks.repositoryFolders = {}; }
  expect(await attached("org/app")).toMatchObject({
    repository: "org/app", directory: "Design", targets: [{ source: "Design/home/card.html" }] });
});
