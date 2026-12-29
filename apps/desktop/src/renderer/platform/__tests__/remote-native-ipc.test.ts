import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const mocks = vi.hoisted(() => ({ bridge: { request: vi.fn(), send: vi.fn(), executionIdentity: { kind: "local" } } }));
vi.mock("../bridge/active-bridge", () => ({ getActiveBridge: () => mocks.bridge }));
vi.mock("../../state/projects-store", async original => ({
  ...await original<typeof import("../../state/projects-store")>(), isKnownProjectRoot: () => false,
}));
vi.mock("../../features/auth/auth-store", () => ({ getSession: async () => ({ access_token: "synthetic-session", user: { sub: "u" } }) }));
vi.mock("../../features/team/team-store", () => ({ getOrganizationStoreGeneration: () => 0 }));
vi.mock("../../features/team/control-plane", () => ({ CONTROL_PLANE_URL: "https://api.example.test", ControlPlaneError: class extends Error {} }));

import { publishCloudRepositoryLayouts } from "../bridge/cloud-repository-routing";
import { REMOTE_UNAVAILABLE_MESSAGE } from "../bridge/cloud-runtime-wire";
import { createWorkspaceMediaReader, readWorkspaceFile, readWorkspaceImageThumbnail, writeWorkspaceFile } from "../files";
import { listIgnoredEntries, listWorkspaceFiles, workspaceClone, workspaceInitRepo, workspaceInspectFolder } from "../git";
import { canOpenPathLocally, listSkills, loadAgentContextFiles, openInTerminal, revealInFinder } from "../app";
import { openPathWithApp } from "../open-apps";
import { connectThisMac, decideLocalCommand, disconnectMac, listWorkspaceMacs, resetLocalCommandApprovalsForTests } from "../local-commands";
import { cloudPromptApi } from "../cloud-prompt-api";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WS = "22222222-2222-4222-8222-222222222222";
const ORG = "11111111-1111-4111-8111-111111111111";
const remoteKey = remoteWorkspaceKey({ hostId: HOST, workspaceId: WS });
const REMOTE = [remoteKey, `${remoteKey}/src/app.ts`, remoteScopedId({ hostId: HOST, workspaceId: WS }, "chat"), "REMOTE:x"];
/** Values that name another machine even where a workspace-relative file name is expected. */
const REMOTE_FILE_NAMES = [
  remoteKey, `${remoteKey}/src/app.ts`, "remote://not-a-host/x", remoteScopedId({ hostId: HOST, workspaceId: WS }, "chat"),
  `cloud:${ORG}:${WS}:${encodeURIComponent(remoteScopedId({ hostId: HOST, workspaceId: WS }, "chat"))}`,
];
const CLOUD_KEY = `cloud://${ORG}/${WS}`;

let invoke: ReturnType<typeof vi.fn>;
let fetches: ReturnType<typeof vi.fn>;
beforeEach(() => {
  invoke = vi.fn(async () => ({ kind: "text", path: "a", bytes: 0, files: [] }));
  fetches = vi.fn(async () => Response.json({}));
  vi.stubGlobal("window", { __ZEROS_NATIVE__: { invoke, on: () => () => {} }, open: vi.fn() });
  vi.stubGlobal("fetch", fetches);
  mocks.bridge.request.mockReset();
  mocks.bridge.send.mockReset();
  resetLocalCommandApprovalsForTests();
});
afterEach(() => {
  publishCloudRepositoryLayouts(new Map());
  vi.unstubAllGlobals();
});

/** Zero native IPC, zero Local engine or relay frames, zero control-plane calls. */
function untouched() {
  expect(invoke).not.toHaveBeenCalled();
  expect(mocks.bridge.request).not.toHaveBeenCalled();
  expect(mocks.bridge.send).not.toHaveBeenCalled();
  expect(fetches).not.toHaveBeenCalled();
}
const refused = (work: () => unknown) => expect(Promise.resolve().then(work)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);

describe("native file, Git, skill and Finder calls refuse remote values", () => {
  it.each(REMOTE)("%s never reaches native IPC", async value => {
    await refused(() => readWorkspaceFile(value, "a.ts"));
    await refused(() => readWorkspaceImageThumbnail(value, "a.png"));
    await refused(() => writeWorkspaceFile(value, "a.ts", "x"));
    await refused(() => createWorkspaceMediaReader(value));
    await refused(() => listWorkspaceFiles(value));
    await refused(() => listIgnoredEntries(value));
    await refused(() => workspaceInitRepo({ name: "n", parentFolder: value }));
    await refused(() => workspaceClone({ url: "https://github.com/a/b", parentFolder: value }));
    await refused(() => workspaceInspectFolder(value));
    await refused(() => listSkills(value, "codex"));
    await refused(() => loadAgentContextFiles({ cwd: value, agentId: "codex" }));
    await refused(() => revealInFinder(value));
    await refused(() => openInTerminal(value));
    expect(canOpenPathLocally(value)).toBe(false);
    for (const app of ["finder", "terminal", "editor"]) await openPathWithApp(app, value);
    untouched();
  });

  it.each(REMOTE_FILE_NAMES)("refuses the file name %s for Local and Cloud workspaces", async value => {
    for (const cwd of ["/Users/me/web", CLOUD_KEY]) {
      await refused(() => readWorkspaceFile(cwd, value));
      await refused(() => readWorkspaceImageThumbnail(cwd, value));
      await refused(() => writeWorkspaceFile(cwd, value, "x"));
    }
    untouched();
  });

  it.each(REMOTE_FILE_NAMES)("refuses the media range and ignored-directory name %s", async value => {
    const range = { path: value, version: "1:2:3", offset: 0, length: 1 };
    await refused(() => createWorkspaceMediaReader("/Users/me/web")(range));
    await refused(() => listIgnoredEntries("/Users/me/web", value));
    untouched();
  });

  it("reads a media range and expands an ignored directory named remote:logs in a Local workspace", async () => {
    invoke.mockResolvedValue([]);
    await createWorkspaceMediaReader("/Users/me/web")({ path: "remote:clip.mp4", version: "1:2:3", offset: 0, length: 1 });
    expect(invoke).toHaveBeenCalledWith("read_file_range", expect.objectContaining({ path: "remote:clip.mp4" }));
    mocks.bridge.request.mockResolvedValue({ type: "WORKSPACE_RESPONSE", ok: true, result: { entries: [] } });
    await listIgnoredEntries("/Users/me/web", "remote:logs").catch(() => {});
    expect(JSON.stringify(mocks.bridge.request.mock.calls)).toContain("remote:logs");
  });

  it.each(["remote:notes.md", "REMOTE:x", "docs/remote:plan.md"])(
    "treats %s as an ordinary file name in a Local workspace", async name => {
      await readWorkspaceFile("/Users/me/web", name);
      await readWorkspaceImageThumbnail("/Users/me/web", name);
      await writeWorkspaceFile("/Users/me/web", name, "x");
      expect(invoke.mock.calls.map(([cmd, args]) => [cmd, (args as { path?: string }).path])).toEqual([
        ["read_file", name], ["read_image_thumbnail", name], ["write_file", name],
      ]);
    });

  it.each(["remote:notes.md", "REMOTE:x"])("treats %s as an ordinary file name in a Cloud workspace", async name => {
    publishCloudRepositoryLayouts(new Map([[CLOUD_KEY, null]]));
    mocks.bridge.request.mockImplementation(async (message: { op?: string }) => ({
      type: "WORKSPACE_RESPONSE", ok: true,
      result: message.op === "file.write" ? { ok: true } : { kind: "text", path: name, bytes: 1, content: "x" },
    }));
    await readWorkspaceFile(CLOUD_KEY, name);
    await readWorkspaceImageThumbnail(CLOUD_KEY, name);
    await writeWorkspaceFile(CLOUD_KEY, name, "x");
    const sent = mocks.bridge.request.mock.calls.map(([message]) => message as { op?: string; params?: { path?: string } });
    expect(sent.map((message) => [message.op, message.params?.path])).toEqual([
      ["file.read", name], ["file.read", name], ["file.write", name],
    ]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps Local native calls unchanged", async () => {
    await readWorkspaceFile("/Users/me/web", "a.ts");
    await revealInFinder("/Users/me/web/a.ts");
    await listSkills("/Users/me/web", "codex").catch(() => {});
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["read_file", "reveal_in_finder", "skills_list"]);
    expect(canOpenPathLocally("/Users/me/web")).toBe(true);
  });
});

describe("remote values grant no Connect authority", () => {
  it.each(REMOTE)("%s cannot connect, disconnect, list Macs, decide or prompt", async value => {
    await refused(() => connectThisMac(value));
    await refused(() => disconnectMac(value, "7f1f6c1e-3b0a-4f7e-9d43-8a0b2b9c6d11"));
    await refused(() => disconnectMac(WS, value));
    await refused(() => listWorkspaceMacs(value));
    await refused(() => decideLocalCommand(value, "yes"));
    // The prompt route is what makes a Mac the chat's local-command target.
    expect(() => cloudPromptApi({ organizationId: ORG, workspaceId: value }, "chat")).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    expect(() => cloudPromptApi({ organizationId: ORG, workspaceId: WS }, value)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    untouched();
  });

  it("still connects this Mac to a Cloud workspace through main", async () => {
    invoke.mockResolvedValueOnce({ mac: { deviceId: "7f1f6c1e-3b0a-4f7e-9d43-8a0b2b9c6d11", name: "Studio", connected: true, active: true,
      reachable: true, expiresAt: null }, presence: { presenceRequired: false } });
    await connectThisMac(WS).catch(() => {});
    expect(invoke.mock.calls[0]).toEqual(["local_commands_connect", { workspaceId: WS }]);
  });
});
