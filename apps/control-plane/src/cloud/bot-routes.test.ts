import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { createCloudV2Routes, type CloudV2RouteDeps } from "./routes.js";
import type { CloudBot } from "./bots.js";
import type { CloudProject } from "./projects.js";
import { botAgentChoices, botClaude56Ready } from "./bot-options.js";

const org = randomUUID(), user = randomUUID(), other = randomUUID(), id = randomUUID();
const base = `/v1/cloud-v2/organizations/${org}/bots`;
const project: CloudProject = {
  id: randomUUID(), organizationId: org, ownerUserId: null, level: "organization", name: "Ledger",
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  repositories: ["example/web", "example/api"].map((repository, position) => ({
    repository, repositoryId: String(position + 1), position, defaultBranch: "main", fetchSubmodules: false,
    setup: "private setup", setupScript: null, connectionId: randomUUID(),
  })),
};
const input = {
  name: "Scout", projectId: project.id, instructions: "private instructions", agent: "claude", model: "claude-opus-5-5[1m]",
  effort: "high", fast: true, avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" },
} as const;
const bot: CloudBot = { ...input, lifecycle: "active", activity: "idle", hasRun: false, failureReason: null, id, organizationId: org, ownerUserId: user, revision: 1, repositories: project.repositories,
  createdAt: project.createdAt, updatedAt: project.updatedAt };
const agents = botAgentChoices({ agentLogins: { claude: true, cursor: true },
  agentModels: { claude: [input.model, "claude-sonnet-5-5[1m]"], cursor: ["default", "claude-opus-5-5"] } });

function setup(enabled = true, access: { internalOnly?: boolean; staffRole?: string | null } = {}) {
  const store = { create: vi.fn(async () => bot), list: vi.fn(async () => [bot]), get: vi.fn(async () => bot),
    update: vi.fn(async () => ({ ...bot, revision: 2 })) };
  const getProject = vi.fn(async () => project);
  const authorize = vi.fn(async () => {});
  const options = vi.fn(async () => agents);
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("user", { id: user, staffRole: access.staffRole ?? null } as never); await next(); });
  app.onError((err, c) => err instanceof HttpError ? c.json({ code: err.code }, err.status) : c.json({ error: true }, 500));
  app.route("/", createCloudV2Routes({ store: {}, ...(enabled ? { bots: { store, getProject, authorize, options, ...(access.internalOnly ? { internalOnly: true } : {}) } } : {}) } as unknown as CloudV2RouteDeps));
  const request = (url: string, method = "GET", value?: unknown, key?: string) => app.request(url, {
    method, headers: { "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
    ...(value !== undefined ? { body: JSON.stringify(value) } : {}),
  });
  const choices = () => request(base + "/options?projectId=" + project.id);
  const create = (settings: unknown, key?: string) => request(base, "POST", settings, key);
  return { store, authorize, getProject, options, request, choices, create };
}

describe("private Cloud Bot routes", () => {
  it("leaves out models a machine on the previous runtime doesn't know", () => {
    const [claude] = botAgentChoices({ agentLogins: { claude: true }, agentModels: { claude: ["claude-opus-5-6[1m]", "claude-opus-5-5[1m]"] } });
    expect(claude!.models.map(model => model.id)).toEqual(["claude-opus-5-5[1m]"]);
  });

  it("offers only authorized Claude 5.6 models once every wake pin supports both", async () => {
    const ids = ["claude-opus-5-6[1m]", "claude-sonnet-5-6[1m]"];
    const read = vi.fn(async (_pin: string) => ["bot-claude-56-v1"]);
    const ready = botClaude56Ready({ sha256: "current", previousSha256: "previous" }, read);
    expect(await ready()).toBe(true);
    expect(await ready()).toBe(true);
    expect(read.mock.calls.flat()).toEqual(["current", "previous"]);
    for (const models of [ids, ids.slice(1)]) {
      const [claude] = botAgentChoices({ agentLogins: { claude: true }, agentModels: { claude: models } }, await ready());
      expect(claude?.models.map(model => model.id)).toEqual(models);
    }
    const old = botClaude56Ready({ sha256: "current", previousSha256: "previous" },
      async pin => pin === "current" ? ["bot-claude-56-v1"] : []);
    expect(await old()).toBe(false);
    expect(await botClaude56Ready({ sha256: "current" }, async () => undefined)()).toBeUndefined();
    expect(await botClaude56Ready({ sha256: "current" }, async () => { throw new Error("offline"); })()).toBeUndefined();
  });

  it("exposes no routes without the opt-in Cloud project service", async () => {
    const api = setup(false);
    expect((await api.request(base)).status).toBe(404);
    expect((await api.create(input, "create")).status).toBe(404);
  });

  it("answers like a deployment without Bots unless an internal-only deployment's caller is an engineer", async () => {
    const { projectId: _id, ...settings } = input;
    for (const staffRole of [null, "support_admin"]) {
      const api = setup(true, { internalOnly: true, staffRole });
      const absent = await setup(false).request(base);
      for (const response of [await api.request(base), await api.request(base + "/options"), await api.create(settings, "home"),
        await api.request(base + "/" + id), await api.request(base + "/" + id, "PATCH", { expectedRevision: 1, name: "Atlas" })]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ code: "not_found" });
      }
      expect(absent.status).toBe(404);
      for (const call of [api.store.list, api.store.create, api.store.get, api.store.update, api.options]) expect(call).not.toHaveBeenCalled();
    }
    for (const staffRole of ["developer", "platform_owner"]) {
      const api = setup(true, { internalOnly: true, staffRole });
      expect((await api.request(base)).status).toBe(200);
      expect((await api.create(settings, "home")).status).toBe(201);
    }
    expect((await setup(true, { staffRole: null }).request(base)).status).toBe(200);
  });

  it("offers models and creates without selecting or authorizing a project", async () => {
    const api = setup();
    const { projectId: _id, ...settings } = input;
    const response = await api.request(base + "/options");
    expect(await response.json()).toEqual({ agents });
    expect((await api.create(settings, "home")).status).toBe(201);
    expect(api.store.create).toHaveBeenCalledWith(org, user, "home", settings, undefined);
    expect((await api.create(input, "missing-revision")).status).toBe(400);
    expect((await api.create({ ...settings, projectRevision: "a".repeat(64) }, "missing-project")).status).toBe(400);
    expect(api.getProject).not.toHaveBeenCalled();
    expect(api.authorize).not.toHaveBeenCalled();
    expect(api.store.create).toHaveBeenCalledTimes(1);
  });

  it("offers only connected, pre-session models after checking every project repository", async () => {
    const api = setup();
    const response = await api.choices();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const payload = await response.json();
    expect(payload).toMatchObject({ projectId: project.id, projectRevision: expect.any(String), agents });
    expect(JSON.stringify(payload)).not.toContain("private setup");
    expect(api.getProject).toHaveBeenCalledWith(org, user, project.id);
    expect(api.authorize).toHaveBeenCalledWith(org, user, [
      { repository: "example/web", repositoryId: "1" }, { repository: "example/api", repositoryId: "2" },
    ]);
    expect(api.options).toHaveBeenCalledWith(org, user);
    expect(agents.map(a => a.id)).toEqual(["claude", "cursor"]);
    expect(agents.find(a => a.id === "cursor")?.models.map(m => m.id)).toEqual(["default"]);
    expect(agents[0]?.models.find(m => m.id === input.model)?.supportsFast).toBe(true);
    expect(api.store.create).not.toHaveBeenCalled();
  });

  it("creates the confirmed profile under the authenticated owner without provisioning", async () => {
    const api = setup();
    const { projectRevision } = await (await api.choices()).json();
    const response = await api.create({ ...input, projectRevision }, "new-scout");
    expect(response.status).toBe(201);
    expect(api.authorize).toHaveBeenCalledTimes(2);
    expect(api.store.create).toHaveBeenCalledWith(org, user, "new-scout", input, project);
    expect(await response.json()).toEqual({ bot: expect.objectContaining({ id, revision: 1, instructions: input.instructions }) });
    const list = await api.request(base);
    expect(list.headers.get("Cache-Control")).toBe("no-store");
    expect(api.store.list).toHaveBeenCalledWith(org, user);
    expect(await list.text()).not.toMatch(/private instructions|private setup|example\/web/);
    const detail = await api.request(base + "/" + id);
    expect(api.store.get).toHaveBeenCalledWith(org, user, id);
    expect(await detail.text()).not.toMatch(/private setup|example\/web/);
    const patch = { expectedRevision: 1, instructions: null };
    expect((await api.request(base + "/" + id, "PATCH", patch)).status).toBe(200);
    expect(api.store.update).toHaveBeenCalledWith(org, user, id, patch);
  });

  it("rejects a changed project, including a silent repository addition", async () => {
    const api = setup();
    const { projectRevision } = await (await api.choices()).json();
    api.getProject.mockResolvedValueOnce({ ...project, repositories: project.repositories.slice(0, 1) });
    expect((await api.create({ ...input, projectRevision }, "retry")).status).toBe(409);
    api.authorize.mockRejectedValue(new HttpError(403, "access_denied", "Access denied"));
    expect((await api.create({ ...input, projectRevision }, "retry")).status).toBe(403);
    expect((await api.choices()).status).toBe(403);
    expect(api.store.create).not.toHaveBeenCalled();
  });

  it("fails closed on invalid input or model changes after selection", async () => {
    const api = setup();
    const { projectRevision } = await (await api.choices()).json();
    const valid = { ...input, projectRevision };
    for (const wrong of [{ ownerUserId: other }, { organizationId: other }, { placement: "local" }, { name: " " },
      { avatar: { ...input.avatar, glasses: "round" } }, { projectId: "local" }]) {
      expect((await api.create({ ...valid, ...wrong }, "new")).status).toBe(400);
    }
    expect((await api.create(valid)).status).toBe(400);
    expect((await api.request(base + "/" + id, "PATCH", { expectedRevision: 2, projectId: other })).status).toBe(400);
    expect(api.store.update).not.toHaveBeenCalled();
    for (const wrong of [{ agent: "codex" }, { model: "claude-haiku-5-5" }, { effort: "invalid" },
      { model: "claude-sonnet-5-5[1m]", fast: true }, { agent: "cursor", model: "default", effort: "high", fast: false }]) {
      expect((await api.create({ ...valid, ...wrong }, "new")).status).toBe(422);
    }
    api.options.mockResolvedValue([]);
    expect((await api.create(valid, "new")).status).toBe(422);
    expect(api.store.create).not.toHaveBeenCalled();
  });
});
