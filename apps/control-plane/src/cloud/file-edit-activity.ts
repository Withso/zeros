import { z } from "zod";

const fileEdit = z.object({ kind: z.literal("file-edit"), ageMs: z.number().int().nonnegative().max(15 * 60_000).default(0) });

/** Older clients send empty focus pings. A delayed edit credits the input time. */
export function fileEditAgeMs(body: unknown): number | undefined {
  const parsed = fileEdit.safeParse(body);
  return parsed.success ? parsed.data.ageMs : undefined;
}
