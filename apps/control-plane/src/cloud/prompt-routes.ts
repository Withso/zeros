import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { CloudV2PromptIdSchema, CLOUD_PROMPT_STOP_TARGET_FEATURE, CloudV2TargetedStopSchema } from "./prompt-contract.js";
import { HttpError } from "../authz.js";
import { readSend } from "./prompt-wake.js";
import { localDeviceHeaders } from "./local-commands/routes.js";
import type { CloudV2PromptOutbox } from "./prompt-outbox.js";
import { CLOUD_PROMPT_STOPPER_FEATURE, CLOUD_PROMPT_SPEED_FEATURE, CLOUD_V2_MAX_PROMPT_BYTES, CloudV2PromptLastStopSchema, CloudV2PromptSchema, CloudV2PromptStopSchema } from "./prompt-contract.js";
import { promptStatusFields, promptStatusQuery } from "./prompt-status-query.js";

/** Admission precedes durable enqueue; returning a receipt never waits for
 * the worker to connect or execute the message. */
/** executionActive: the request's memoized mode read (routes.ts), shared with the team-sharing middleware, so one
 * request reads it once. */
export function createCloudV2PromptRoutes(outbox: CloudV2PromptOutbox, authorizeSource?: (id: string, userId: string) => Promise<void>,
  executionActive?: (c: Context, workspaceId: string) => Promise<boolean>, promptSpeedReady?: () => Promise<boolean | undefined>): Hono {
  const app = new Hono(), path = "/v1/cloud-v2/workspaces/:id/prompts";
  const body = bodyLimit({ maxSize: CLOUD_V2_MAX_PROMPT_BYTES, onError: c => c.json({ error: { code: "payload_too_large" } }, 413) });
  const id = (input: string) => {
    if (!z.string().uuid().safeParse(input).success) throw new HttpError(404, "not_found", "Cloud workspace not found");
    return input;
  };
  app.use(`${path}*`, async (c, next) => {
    c.header("Cache-Control", "no-store");
    // Stop remains possible after repository access is lost.
    const workspaceId = id(c.req.param("id")!);
    if (!c.req.path.endsWith("/stop") && !await (executionActive ? executionActive(c, workspaceId) : outbox.execution?.active(workspaceId, undefined, c.get("user").id)))
      await authorizeSource?.(workspaceId, c.get("user").id);
    await next();
  });
  app.post(path, body, async c => {
    const { prompt, expectedStopCount } = await readSend(c);
    const parsed = CloudV2PromptSchema.safeParse(prompt), lastStop = CloudV2PromptLastStopSchema.safeParse(c.req.query("lastStop"));
    if (!parsed.success || !lastStop.success || parsed.data.speed !== undefined &&
        (parsed.data.planReview || !promptStatusFields(c.req.header("X-Zeros-Client-Features")).features?.has(CLOUD_PROMPT_SPEED_FEATURE)))
      throw new HttpError(400, "invalid_request", "Invalid cloud prompt");
    // Fetch runtime metadata outside the workspace lock. Only a new send needs a capable boot.
    const speedReady = parsed.data.speed !== undefined && await promptSpeedReady?.() === true;
    const { receipt, replay } = await outbox.enqueue(id(c.req.param("id")), c.get("user").id, parsed.data, c.get("user"), { device: localDeviceHeaders(c, true),
      speedReady, expectedStopCount, lastStop: lastStop.data === "none" ? null : lastStop.data });
    return c.json({ receipt }, replay ? 200 : 201);
  });
  app.get(path, async c => {
    const cache = c.req.header("X-Zeros-Chat-Cache") === "1", query = promptStatusQuery(c.req.query(), cache);
    const workspaceId = id(c.req.param("id")), userId = c.get("user").id;
    if (cache) await authorizeSource?.(workspaceId, userId);
    const fields = promptStatusFields(c.req.header("X-Zeros-Client-Features"));
    const result = await outbox.list(workspaceId, userId, query.chatId, query.after, query.limit, query.includePayload === "true",
      cache ? { queueRevision: query.queueRevision } : undefined, fields);
    if (cache) await authorizeSource?.(workspaceId, userId);
    if (fields.features?.has(CLOUD_PROMPT_STOPPER_FEATURE)) await outbox.confirmStoppers(workspaceId, result.items);
    return c.json(result);
  });
  app.post(`${path}/take-back`, body, async c => {
    const input = z.object({ chatId: CloudV2PromptIdSchema, userMessageId: CloudV2PromptIdSchema }).strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new HttpError(400, "invalid_request", "Invalid message");
    const takenBack = await outbox.takeBack(id(c.req.param("id")), c.get("user"), input.data.chatId, input.data.userMessageId);
    return c.json({ takenBack });
  });
  app.post(`${path}/stop`, body, async c => {
    const input = await c.req.json().catch(() => null);
    const target = CloudV2TargetedStopSchema.safeParse(input);
    if (target.success && c.req.header("X-Zeros-Client-Features")?.split(",").some(value => value.trim() === CLOUD_PROMPT_STOP_TARGET_FEATURE)) {
      const { chatId, throughEpoch } = target.data;
      return c.json(await outbox.stop(id(c.req.param("id")), c.get("user").id, chatId, throughEpoch, c.get("user"), "person", undefined, target.data));
    }
    const parsed = CloudV2PromptStopSchema.safeParse(input);
    if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid conversation Stop");
    return c.json(await outbox.stop(id(c.req.param("id")), c.get("user").id, parsed.data.chatId, parsed.data.throughEpoch, c.get("user")));
  });
  return app;
}
