import { Hono, type Context } from "hono";
import { z } from "zod";
import { HttpError } from "../authz.js";
import type { ExecutionWorker } from "../cloud/execution/store.js";
import { createPrivateRateLimitKey, rateLimit } from "../ratelimit.js";
import { AGENT_HANDOVER_GO_ON_QUERY, AGENT_HANDOVER_RESULTS_QUERY, AGENT_HANDOVER_SERVER_LIMITS, AGENT_HANDOVER_SERVER_PATHS, AgentGoOnAnswerSchema, AgentHandoverAnswerRequestSchema, AgentHandoverQuestionsRequestSchema } from "./handover-contract.js";
import type { AgentHandoverDelivery, AppReads } from "./handover-delivery.js";
import { AgentHandoverChatSchema, AgentHandoverLookupSchema, AgentHandoverTurnSchema, NewAgentHandoverSchema, type AgentHandovers } from "./handovers.js";
import { body, id, refused } from "./machine-routes.js";
import { staffOnly } from "./staff.js";

const { chatId } = AgentHandoverTurnSchema.shape;
const Read = z.strictObject({ chatId, after: z.int().nonnegative().optional(), waitMs: z.int().min(0).max(AGENT_HANDOVER_SERVER_LIMITS.holdMs).default(0) });
const Stop = z.strictObject({ chatId });
/** For what asks a computer or makes a row. An agent in a loop must not hammer either. */
const PER_MINUTE = 60;
const workerKey = createPrivateRateLimitKey();

/** For a Cloud workspace's own worker, which `session` recognizes. */
export function createHandoverWorkerRoutes(path: string, handovers: AgentHandovers, session: (c: Context) => Promise<ExecutionWorker>): Hono {
  const app = new Hono();
  app.onError((error, c) => {
    if (!(error instanceof HttpError)) console.error("[agent-handovers] request_failed");
    return refused(error, c);
  });
  const asked = async <T>(c: Context, schema: z.ZodType<T>, limited = false): Promise<{ worker: ExecutionWorker; input: T }> => {
    c.header("Cache-Control", "no-store");
    const worker = await session(c);
    if (limited) await rateLimit("agent-handovers", PER_MINUTE, 60_000, () => workerKey(worker.token))(c, async () => {});
    return { worker, input: await body(c, schema, 256 * 1024) };
  };
  app.post(`${path}/computers`, async c => {
    const { worker, input } = await asked(c, AgentHandoverTurnSchema, true);
    return c.json(await handovers.computers(worker, input));
  });
  app.post(`${path}/repositories`, async c => {
    const { worker, input } = await asked(c, AgentHandoverLookupSchema, true);
    return c.json(await handovers.repositories(worker, input, c.req.raw.signal));
  });
  app.post(`${path}/chat`, async c => {
    const { worker, input } = await asked(c, AgentHandoverChatSchema);
    return c.json(await handovers.inChat(worker, input));
  });
  app.post(path, async c => {
    const { worker, input } = await asked(c, NewAgentHandoverSchema, true), { receipt, replay } = await handovers.create(worker, input);
    return c.json(receipt, replay ? 200 : 201);
  });
  app.post(`${path}/:handover/read`, async c => {
    const { worker, input } = await asked(c, Read);
    return c.json(await handovers.read(worker, input.chatId, id(c, "handover"), input, c.req.raw.signal));
  });
  app.post(`${path}/:handover/stop`, async c => {
    const { worker, input } = await asked(c, Stop);
    return c.json(await handovers.stop(worker, input.chatId, id(c, "handover")));
  });
  return app;
}

const READS: Readonly<Record<string, AppReads>> = { [`?${AGENT_HANDOVER_RESULTS_QUERY}`]: "results", [`?${AGENT_HANDOVER_GO_ON_QUERY}`]: "go-on" };
/** For a signed-in person: the questions that wait for them, and their app's signed answer to one. */
export function createHandoverAppRoutes(handovers: AgentHandoverDelivery): Hono {
  const app = new Hono(), { questions, answer, goOn } = AGENT_HANDOVER_SERVER_PATHS;
  app.onError(refused);
  for (const path of [questions, answer, goOn]) app.use(path, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.post(questions, rateLimit("agent-handover-questions", 120, 60_000), async c =>
    c.json(await handovers.questions(c.get("user").id, await body(c, AgentHandoverQuestionsRequestSchema, 8192), READS[new URL(c.req.url).search])));
  app.post(answer, rateLimit("agent-handover-answer", 60, 60_000), async c => {
    await handovers.answer(c.get("user").id, await body(c, AgentHandoverAnswerRequestSchema, 4096));
    return c.body(null, 204);
  });
  app.post(goOn, rateLimit("agent-handover-answer", 60, 60_000), async c => {
    await handovers.goOn(c.get("user").id, await body(c, AgentGoOnAnswerSchema, 4096));
    return c.body(null, 204);
  });
  return staffOnly(handovers.pool, app, []);
}
