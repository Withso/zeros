import { createHash } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { rateLimit } from "../ratelimit.js";
import { BotChoiceSchema, CloudBotCreateSchema, cloudBotRequestKey, CloudBotUpdateSchema, type CloudBot, type CloudBots } from "./bots.js";
import { BotMessageSchema, type CloudBotConversations } from "./bot-conversations.js";
import { requireBotModel, type BotAgent } from "./bot-options.js";
import type { SourceQuery, SourceRepository, readBotSource } from "./bot-source.js";
import type { CloudProject } from "./projects.js";

type Target = { repository: string; repositoryId: string };
export type BotRouteDeps = {
  conversations?: CloudBotConversations;
  agentChange?: boolean;
  store: Pick<CloudBots, "create" | "list" | "get" | "update">;
  listProjects(organizationId: string, userId: string): Promise<CloudProject[]>;
  readSource(bot: CloudBot, target: SourceRepository, query: SourceQuery, revision: string | undefined,
    check: () => Promise<void>): ReturnType<typeof readBotSource>;
  getProject(organizationId: string, userId: string, projectId: string): Promise<CloudProject>;
  authorize(organizationId: string, userId: string, targets: readonly Target[]): Promise<void>;
  options(organizationId: string, userId: string, existing?: Pick<CloudBot, "agent" | "model">): Promise<BotAgent[]>;
  /** Engineers only. Everyone else gets the answer of a deployment without Bots. */
  internalOnly?: boolean;
};

const revision = z.strictObject({ expectedRevision: z.number().int().positive().max(2_147_483_647) });
const edit = revision.extend({ text: BotMessageSchema.shape.text.optional(), editing: z.boolean().optional() })
  .refine(value => value.text !== undefined || value.editing !== undefined);
const uuid = z.uuid().toLowerCase();
const sendQueued = revision.extend({ choice: BotChoiceSchema.optional() });
const recover = sendQueued.extend({ retryMessageId: uuid.optional() }).refine(input => !input.choice || !!input.retryMessageId);
const createSchema = CloudBotCreateSchema.extend({ projectRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() })
  .refine(value => (value.projectId === undefined) === (value.projectRevision === undefined));
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, "invalid_request", "Invalid Bot request");
  return result.data;
}

// Bind the project displayed in the picker to the selection, even when a project is edited before Submit.
function projectRevision(project: CloudProject): string {
  return createHash("sha256").update(JSON.stringify([project.organizationId, project.id, project.updatedAt,
    project.repositories.map(r => [r.repositoryId, r.repository, r.defaultBranch, r.fetchSubmodules])])).digest("hex");
}

function profile(bot: CloudBot) {
  const { repositories: _repositories, ...visible } = bot;
  return visible;
}

export function createBotRoutes(deps: BotRouteDeps): Hono {
  const app = new Hono();
  const conversations = deps.conversations;
  const root = "/v1/cloud-v2/organizations/:org/bots";
  const read = rateLimit("cloud-bots-read", 120, 60_000);
  const write = rateLimit("cloud-bots-write", 30, 60_000);
  const limit = bodyLimit({ maxSize: 256 * 1024 });
  app.use(`${root}/*`, async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });

  async function choices(org: string, user: string, projectId: string, expected?: string) {
    const project = await deps.getProject(org, user, projectId);
    const revision = projectRevision(project);
    if (expected && expected !== revision)
      throw new HttpError(409, "project_changed", "Review the project's current repositories before creating the Bot.");
    const repositories = project.repositories.map(({ repository, repositoryId }) => ({ repository, repositoryId }));
    if (!repositories.length) throw new HttpError(409, "empty_project", "Choose a project with repositories.");
    await deps.authorize(org, user, repositories);
    const agents = await deps.options(org, user);
    return { project, options: { projectId, projectRevision: revision, repositories, agents } };
  }

  app.get(root, read, async c => {
    const bots = await deps.store.list(parse(uuid, c.req.param("org")), c.get("user").id);
    return c.json({ bots: bots.map(({ id, name, avatar, revision, updatedAt, lifecycle, activity, hasRun, failureReason }) => ({ id, name, avatar, revision, updatedAt, lifecycle, activity, hasRun, failureReason })) });
  });

  app.get(`${root}/options`, read, async c => {
    const org = parse(uuid, c.req.param("org")), user = c.get("user").id;
    const id = c.req.query("projectId");
    const options = id === undefined
      ? { agents: await deps.options(org, user) }
      : (await choices(org, user, parse(uuid, id))).options;
    return c.json({ ...options, ...(conversations ? { modelChange: true } : {}),
      ...(conversations && deps.agentChange ? { agentChange: true } : {}) });
  });

  app.post(root, write, limit, async c => {
    const org = parse(uuid, c.req.param("org")), user = c.get("user").id;
    const key = parse(cloudBotRequestKey, c.req.header("Idempotency-Key"));
    const { projectRevision, ...input } = parse(createSchema, await c.req.json().catch(() => null));
    const { project, options } = input.projectId
      ? await choices(org, user, input.projectId, projectRevision)
      : { project: undefined, options: { agents: await deps.options(org, user) } };
    requireBotModel(options.agents, input);
    return c.json({ bot: profile(await deps.store.create(org, user, key, input, project)) }, 201);
  });

  app.get(`${root}/:id`, read, async c => {
    const org = parse(uuid, c.req.param("org")), user = c.get("user").id, id = parse(uuid, c.req.param("id"));
    const bot = deps.conversations ? (await deps.conversations.select(org, user, id)).bot : await deps.store.get(org, user, id);
    return c.json({ bot: profile(bot) });
  });

  app.patch(`${root}/:id`, write, limit, async c => {
    const input = parse(CloudBotUpdateSchema, await c.req.json().catch(() => null));
    const org = parse(uuid, c.req.param("org")), user = c.get("user"), id = parse(uuid, c.req.param("id"));
    const bot = deps.conversations ? await deps.conversations.editProfile(org, user, id, input) : await deps.store.update(org, user.id, id, input);
    return c.json({ bot: profile(bot) });
  });
  if (conversations) {
    const messages = `${root}/:id/messages`;
    app.post(messages, write, limit, async c => {
      const key = parse(cloudBotRequestKey, c.req.header("Idempotency-Key"));
      const { text, choice } = parse(BotMessageSchema, await c.req.json().catch(() => null));
      const accepted = await conversations.send(parse(uuid, c.req.param("org")), c.get("user"), parse(uuid, c.req.param("id")), key, text, choice);
      return c.json(accepted, 202);
    });
    app.post(`${messages}/:turn/retry`, write, limit, async c => {
      parse(z.strictObject({}), await c.req.json().catch(() => null));
      const accepted = await conversations.retryAnswer(parse(uuid, c.req.param("org")), c.get("user"), parse(uuid, c.req.param("id")),
        parse(uuid, c.req.param("turn")));
      return c.json(accepted, 202);
    });
    const queue = `${root}/:id/queue/:itemId`;
    for (const action of ["edit", "remove", "send"] as const) {
      app.on(action === "send" ? "POST" : action === "edit" ? "PATCH" : "DELETE", action === "send" ? queue + "/send" : queue,
        write, limit, async c => {
          const input = parse(action === "edit" ? edit : action === "send" ? sendQueued : revision, await c.req.json().catch(() => null));
          await conversations.queue(parse(uuid, c.req.param("org")), c.get("user"), parse(uuid, c.req.param("id")),
            parse(uuid, c.req.param("itemId")), action, input);
          return c.json({ ok: true });
        });
    }
    for (const action of ["stop", "pause", "resume", "archive", "restore", "recover", "delete"] as const) {
      app.on(action === "delete" ? "DELETE" : "POST", action === "delete" ? `${root}/:id` : `${root}/:id/${action}`,
        write, limit, async c => {
          const input: z.infer<typeof recover> = parse(action === "recover" ? recover : revision, await c.req.json().catch(() => null));
          await conversations.lifecycle(parse(uuid, c.req.param("org")), c.get("user"), parse(uuid, c.req.param("id")),
            action, input.expectedRevision, input.retryMessageId, input.choice);
          return c.json({ ok: true });
        });
    }
    app.get(messages, read, async c => {
      const after = parse(z.coerce.number().int().min(0).max(2_147_483_647), c.req.query("after") ?? 0);
      return c.json(await conversations.history(parse(uuid, c.req.param("org")), c.get("user").id, parse(uuid, c.req.param("id")), after));
    });
    app.get(`${messages}/:turn/file`, read, async c => {
      return c.json(await conversations.file(parse(uuid, c.req.param("org")), c.get("user").id,
        parse(uuid, c.req.param("id")), parse(uuid, c.req.param("turn"))));
    });
  }
  return app;
}
