import { z } from "zod";

const repository = z.strictObject({
  repository: z.string().regex(/^[1-9][0-9]{0,19}$/),
  organization: z.uuid().optional(),
  project: z.uuid().optional(),
});
export type Repository = z.infer<typeof repository>;
export const request = z.strictObject({
  type: z.literal("drive.request"),
  id: z.uuid(),
  account: z.uuid(),
  repositories: z.array(repository).min(1).max(100).optional(),
});
const index = z.int().min(0).max(99);
export const discovery = z.strictObject({
  matches: z
    .array(
      z.strictObject({
        index,
        organization: z.uuid(),
        organizationName: z.string(),
        project: z.uuid(),
        projectName: z.string(),
        shared: z.boolean(),
      }),
    )
    .max(100),
  ambiguous: z.array(index).max(100),
  noProjects: z.boolean().optional(),
  grant: z
    .strictObject({
      drives: z
        .array(z.strictObject({ id: z.uuid(), project: z.uuid(), kind: z.enum(["project", "private"]) }))
        .max(200),
      origin: z.url(),
      ticket: z.string().max(32768),
      expires: z.int(),
      refused: z.array(z.uuid()),
    })
    .nullable(),
});
export type Discovery = z.infer<typeof discovery>;
export const answer = z.strictObject({
  type: z.literal("host.drive.reply"),
  id: z.uuid(),
  account: z.uuid(),
  data: discovery.optional(),
  error: z.enum(["denied", "offline", "unconfigured"]).optional(),
});
