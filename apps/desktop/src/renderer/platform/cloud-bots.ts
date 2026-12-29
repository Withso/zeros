import { z } from "zod";
import { cloudAccountRequest } from "./cloud-workspaces";

const uuid = z.string().uuid();
const revision = z.number().int().positive();
const time = z.string().datetime();
const agent = z.enum(["claude", "cursor"]);
const activity = z.enum(["idle", "waking", "working", "sleeping", "failed"]);
const lifecycle = z.enum(["active", "paused", "archived"]);
const shape = z.string().min(1).max(24).regex(/^[a-z0-9]+$/);
const color = z.string().regex(/^#[a-f0-9]{6}$/);
const avatar = z.object({
  version: z.literal(1), type: shape, color, shading: shape, eyeShape: shape.optional(), blush: z.boolean().optional(),
  hat: shape.optional(), accessory: color.optional(), glasses: shape.optional(), frame: color.optional(), glowColor: color.optional(),
});
// Whether the Bot ever ran, and why it failed to start or wake. An older service sends
// neither, and a reason this version doesn't know must not make the Bot unreadable.
const outcome = { hasRun: z.boolean().optional(), failureReason: z.string().max(64).nullish() };
const summary = z.object({
  id: uuid, name: z.string().min(1).max(40), avatar, revision, updatedAt: time, lifecycle, activity, ...outcome,
});
const profile = summary.extend({
  // A Bot created before project independence keeps its scoped project id; a new Bot has none.
  organizationId: uuid, ownerUserId: uuid, projectId: uuid.nullable(), instructions: z.string().max(32_768).nullable(),
  agent, model: z.string().max(256), effort: z.string().max(64).nullable(), fast: z.boolean(), createdAt: time,
});
const model = z.object({
  id: z.string().max(256), label: z.string().max(256), effortLevels: z.array(z.string().max(64)),
  defaultEffort: z.string().max(64).nullable(), supportsFast: z.boolean(),
});
// The model one message goes out with.
const choice = profile.pick({ agent: true, model: true, effort: true, fast: true });
// An older service names none, and one this version doesn't know must not make the Bot unreadable.
const knownChoice = choice.nullish().catch(null);
const repository = z.string().min(1).max(201);
const options = z.object({
  // A message may name its model, and later also another agent. An older service says neither.
  modelChange: z.boolean().optional(), agentChange: z.boolean().optional(),
  agents: z.array(z.object({ id: agent, defaultModel: z.string(), models: z.array(model) })),
});
const file = z.object({ id: uuid, name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,114}\.md$/) });
const result = z.object({ id: uuid, kind: z.enum(["session", "git"]), title: z.string().min(1).max(256), repository });
const message = z.object({
  id: z.string().min(1).max(128), role: z.enum(["user", "bot"]), text: z.string().max(32_768), createdAt: time,
  status: z.enum(["working", "waking", "answered", "failed", "interrupted", "cancelled"]).optional(),
  failureReason: outcome.failureReason, stopPending: z.boolean().optional(),
  file: file.optional(), results: z.array(result).max(10).optional(), choice: knownChoice,
});
const queueItem = z.object({
  id: uuid, text: z.string().max(32_768), revision, editing: z.boolean(),
  choice: knownChoice, blockedReason: z.string().max(64).nullish(),
});
const history = z.object({
  proRequired: z.boolean().optional(),
  messages: z.array(message).max(100), nextAfter: revision.nullable(), queue: z.array(queueItem), lifecycle, activity,
  recovery: z.enum(["restart", "replace"]).nullable().default(null), ...outcome,
  // The latest try of the owner's last message, when it can be asked for again. An older service doesn't say, which isn't the same as none.
  retryMessageId: uuid.nullish(),
});
const receipt = z.object({ id: uuid, ordinal: revision, sentAt: time });
const accepted = z.object({ receipt: receipt.optional(), queued: queueItem.optional() })
  .refine(r => !!r.receipt !== !!r.queued);
const target = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("session"), workspaceId: uuid, chatId: z.string().min(1).max(256) }),
  z.object({ kind: z.literal("git"), url: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/[0-9a-f]{40}$/) }),
]);
const ok = z.object({ ok: z.literal(true) });
const action = z.enum(["stop", "pause", "resume", "archive", "restore", "recover", "delete"]);
export type CloudBotAvatar = z.infer<typeof avatar>;
export type BotAgent = z.infer<typeof agent>;
export type BotActivity = z.infer<typeof activity>;
export type BotLifecycle = z.infer<typeof lifecycle>;
export type BotSummary = z.infer<typeof summary>;
export type BotProfile = z.infer<typeof profile>;
export type BotModel = z.infer<typeof model>;
export type BotOptions = z.infer<typeof options>;
export type BotMessage = z.infer<typeof message>;
export type BotHistory = z.infer<typeof history>;
export type BotQueueItem = z.infer<typeof queueItem>;
export type BotResult = z.infer<typeof result>;
export type BotAction = z.infer<typeof action>;
export type BotChoice = z.infer<typeof choice>;
export type BotCreate = Pick<BotProfile, "name" | "avatar" | "instructions" | "agent" | "model" | "effort" | "fast">;

const base = (org: string) => `/v1/cloud-v2/organizations/${uuid.parse(org)}/bots`;
const path = (org: string, id: string) => `${base(org)}/${uuid.parse(id)}`;
const profileAt = (org: string, id?: string) => z.object({
  bot: profile.refine(p => p.organizationId === org && (!id || p.id === id)),
});
const write = (body: unknown, method: "POST" | "PATCH" | "DELETE" = "POST", idempotencyKey: string = crypto.randomUUID()) =>
  ({ body, method, idempotencyKey });
/** Exactly what the service takes, and nothing where a request names no model. */
const named = (chosen?: BotChoice) => (chosen ? { choice: choice.parse(chosen) } : {});

export async function listBots(org: string, signal?: AbortSignal) {
  return (await cloudAccountRequest(base(org), z.object({ bots: z.array(summary) }), undefined, { signal })).bots;
}
export async function getBot(org: string, id: string, signal?: AbortSignal) {
  return (await cloudAccountRequest(path(org, id), profileAt(org, id), undefined, { signal })).bot;
}
export async function getBotOptions(org: string, signal?: AbortSignal) {
  return cloudAccountRequest(`${base(org)}/options`, options, undefined, { signal });
}
export async function createBot(org: string, input: BotCreate, key: string, signal?: AbortSignal) {
  const { bot } = await cloudAccountRequest(base(org), profileAt(org), write(input, "POST", key), { signal });
  if (bot.projectId !== null) throw new Error("Unexpected Bot project.");
  return bot;
}
export async function updateBot(org: string, id: string, input: { expectedRevision: number } &
  Partial<Pick<BotProfile, "name" | "instructions" | "avatar">>, signal?: AbortSignal) {
  return (await cloudAccountRequest(path(org, id), profileAt(org, id), write(input, "PATCH"), { signal })).bot;
}
export async function getBotMessages(org: string, id: string, after = 0, signal?: AbortSignal) {
  return cloudAccountRequest(`${path(org, id)}/messages?after=${z.number().int().nonnegative().parse(after)}`,
    history.refine(page => page.nextAfter === null || page.nextAfter > after), undefined, { signal });
}
/** The key belongs to the text and the model: repeated with another one, the service refuses it. */
export async function sendBotMessage(org: string, id: string, text: string, key: string, chosen?: BotChoice, signal?: AbortSignal) {
  return cloudAccountRequest(`${path(org, id)}/messages`, accepted, write({ text, ...named(chosen) }, "POST", key), { signal });
}
/** Asks for the named try again, as it was sent. The service takes it once: repeated, it gives the same receipt. */
export async function retryBotMessage(org: string, id: string, messageId: string) {
  return (await cloudAccountRequest(`${path(org, id)}/messages/${uuid.parse(messageId)}/retry`, z.object({ receipt }), write({}))).receipt;
}
export async function getBotFile(org: string, id: string, fileId: string, signal?: AbortSignal) {
  return cloudAccountRequest(`${path(org, id)}/messages/${uuid.parse(fileId)}/file`,
    z.object({ name: file.shape.name, markdown: z.string().max(65_536) }), undefined, { signal });
}
export async function getBotResult(org: string, id: string, resultId: string, signal?: AbortSignal) {
  return cloudAccountRequest(`${path(org, id)}/results/${uuid.parse(resultId)}`, target, undefined, { signal });
}
export async function updateBotQueue(org: string, id: string, itemId: string,
  patch: { expectedRevision: number; text?: string; editing?: boolean }, signal?: AbortSignal) {
  await cloudAccountRequest(`${path(org, id)}/queue/${uuid.parse(itemId)}`, ok, write(patch, "PATCH"), { signal });
}
export async function removeBotQueueItem(org: string, id: string, itemId: string, expectedRevision: number, signal?: AbortSignal) {
  await cloudAccountRequest(`${path(org, id)}/queue/${uuid.parse(itemId)}`, ok, write({ expectedRevision }, "DELETE"), { signal });
}
/** Only a message held because its model is gone takes another one. */
export async function sendBotQueueItem(org: string, id: string, itemId: string, expectedRevision: number, chosen?: BotChoice, signal?: AbortSignal) {
  await cloudAccountRequest(`${path(org, id)}/queue/${uuid.parse(itemId)}/send`, ok, write({ expectedRevision, ...named(chosen) }), { signal });
}
export async function performBotAction(org: string, id: string, operation: BotAction, expectedRevision: number, signal?: AbortSignal) {
  const url = path(org, id);
  if (operation === "delete") await cloudAccountRequest(url, ok, write({ expectedRevision }, "DELETE"), { signal });
  else await cloudAccountRequest(url + "/" + action.parse(operation), ok, write({ expectedRevision }), { signal });
}
/** Retries the named, unstarted message once on the recovered or newly provisioned machine, with its own model or another.
 * Plain Recover cancels that request; a service that doesn't know this refuses it. */
export async function retryBotWake(org: string, id: string, expectedRevision: number, messageId: string, chosen?: BotChoice) {
  await cloudAccountRequest(path(org, id) + "/recover", ok, write({ expectedRevision, retryMessageId: uuid.parse(messageId), ...named(chosen) }));
}

const activityHint = z.object({ cursor: z.string().regex(/^[a-f0-9]{64}$/) });

// A single outstanding long poll carries only change hints. The owner-keyed
// readers remain authoritative for the transcript and lifecycle.
export function watchBot(org: string, id: string, onChange: () => void) {
  const url = path(org, id) + "/events";
  const controller = new AbortController();
  const { signal } = controller;
  let cursor: string | undefined, retry: ReturnType<typeof setTimeout> | undefined, delay = 1000;
  async function next() {
    if (signal.aborted) return;
    try {
      const hint = await cloudAccountRequest(cursor ? url + "?cursor=" + cursor : url, activityHint, undefined, { signal });
      if (signal.aborted) return;
      delay = 1000;
      if (cursor !== hint.cursor) onChange();
      cursor = hint.cursor;
      if (!signal.aborted) retry = setTimeout(next, 50);
    } catch {
      if (signal.aborted) return;
      onChange();
      if (!signal.aborted) retry = setTimeout(next, delay);
      delay = Math.min(delay * 2, 30_000);
    }
  }
  void next();
  return () => { controller.abort(); clearTimeout(retry); };
}
