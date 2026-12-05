import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentAdapterContext } from "../../../types";

const { create, resume, prewarm, models } = vi.hoisted(() => ({
  create: vi.fn(), resume: vi.fn(), prewarm: vi.fn(), models: vi.fn(),
}));
vi.mock("@cursor/sdk", () => ({
  Agent: { create, resume, list: vi.fn() }, Cursor: { models: { list: models } },
  platform: { prewarm },
}));
vi.mock("../local-store", () => ({
  wrapSdkWithLocalStore: (raw: object) => ({ ...raw, localStore: { open: async () => null } }),
}));
import { CursorSdkAdapter, cursorTeamOption } from "../adapter";

const adapters: CursorSdkAdapter[] = [];
const handle = (agentId: string) => ({ agentId, close: vi.fn(), send: vi.fn() });
beforeEach(() => {
  vi.stubEnv("CURSOR_RIPGREP_PATH", "/usr/bin/rg");
  vi.stubEnv("ZEROS_CURSOR_IN_PROCESS", "1");
  vi.stubEnv("CURSOR_API_KEY", "");
  create.mockReset().mockImplementation(async () => handle("agent-new"));
  resume.mockReset().mockImplementation(async (id: string) => handle(id));
  prewarm.mockReset().mockResolvedValue({ prewarmed: true });
  models.mockReset().mockResolvedValue([]);
});
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.dispose()));
  vi.unstubAllEnvs();
});

function adapter() {
  const ctx: AgentAdapterContext = {
    projectRoot: "/tmp/team", sessionDirRoot: "/tmp/team/sessions", mcpServers: [],
    emit: { onSessionUpdate: vi.fn(), onPermissionRequest: vi.fn(), onQuestionRequest: vi.fn(), onAgentStderr: vi.fn(), onAgentExit: vi.fn() },
  };
  const created = new CursorSdkAdapter(ctx); adapters.push(created);
  return created;
}

it("reads only a positive safe integer team", () => {
  expect(cursorTeamOption({ ZEROS_CURSOR_TEAM_ID: "9" })).toEqual({ teamId: 9 });
  for (const value of ["", "0", "-1", "1.5", "9e3", "99999999999999999", "team"])
    expect(cursorTeamOption({ ZEROS_CURSOR_TEAM_ID: value })).toEqual({});
  expect(cursorTeamOption(undefined)).toEqual({});
});

it("creates, resumes and lists models on the login's chosen team", async () => {
  const cursor = adapter();
  const env = { CURSOR_API_KEY: "synthetic", ZEROS_CURSOR_TEAM_ID: "9" };
  await cursor.newSession({ cwd: "/tmp/team", env, mcpServers: [] });
  await vi.waitFor(() => expect(models).toHaveBeenCalled());
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "synthetic", teamId: 9 }));
  expect(models).toHaveBeenCalledWith({ apiKey: "synthetic", teamId: 9 });
  await cursor.loadSession({ sessionId: "native-agent", cwd: "/tmp/team", env, mcpServers: [] });
  expect(resume).toHaveBeenCalledWith("native-agent", expect.objectContaining({ teamId: 9 }));
});

it("keeps the ambient team when none is chosen", async () => {
  const cursor = adapter();
  await cursor.newSession({ cwd: "/tmp/team", env: { CURSOR_API_KEY: "synthetic" }, mcpServers: [] });
  await vi.waitFor(() => expect(models).toHaveBeenCalled());
  expect(create.mock.calls[0]![0]).not.toHaveProperty("teamId");
  expect(models).toHaveBeenCalledWith({ apiKey: "synthetic" });
});
