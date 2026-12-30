import { z } from "zod";
import { HttpError } from "../authz.js";
import { CLOUD_MODEL_OVERLOAD_FEATURE, CLOUD_PROMPT_BEGUN_FEATURE, CLOUD_PROMPT_CANCEL_CAUSE_FEATURE, CLOUD_PROMPT_START_FAILED_FEATURE, CloudV2PromptCounterSchema, CloudV2PromptIdSchema } from "./prompt-contract.js";

const base = z.object({ chatId: CloudV2PromptIdSchema, after: CloudV2PromptCounterSchema.default("0"),
  limit: z.coerce.number().int().min(1).max(100).default(100), includePayload: z.enum(["true", "false"]).default("true") }).strict();
const revision = z.string().regex(/^(0|[1-9][0-9]{0,15})$/).refine(value => Number.isSafeInteger(Number(value))).transform(Number);
const own = base.extend({ queueRevision: revision.optional() }).refine(value => value.includePayload === "true" &&
  (value.after === "0" ? value.queueRevision === undefined : value.queueRevision !== undefined));

export function promptStatusQuery(input: unknown, cache: boolean): {
  chatId: string; after: string; limit: number; includePayload: "true" | "false"; queueRevision?: number;
} {
  const parsed = (cache ? own : base).safeParse(input);
  if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid message status request");
  return parsed.data;
}

/** The optional status fields a reader opted in to (X-Zeros-Client-Features); released strict decoders refuse them. */
export type PromptStatusFields = { readerId?: string; startFailed?: boolean; cancelCause?: boolean; begun?: boolean; modelOverloaded?: boolean; features?: ReadonlySet<string> };
export function promptStatusFields(header: string | undefined): PromptStatusFields {
  const features = new Set((header ?? "").split(",").map(value => value.trim()));
  return { features, startFailed: features.has(CLOUD_PROMPT_START_FAILED_FEATURE), cancelCause: features.has(CLOUD_PROMPT_CANCEL_CAUSE_FEATURE),
    begun: features.has(CLOUD_PROMPT_BEGUN_FEATURE), modelOverloaded: features.has(CLOUD_MODEL_OVERLOAD_FEATURE) };
}
