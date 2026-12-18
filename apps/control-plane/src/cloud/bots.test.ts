import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CloudBotAvatarSchema, CloudBotCreateSchema, CloudBotUpdateSchema } from "./bots.js";

const plush = { version: 1, type: "clover", color: "#4ea8f2", shading: "fabric", eyeShape: "cute",
  blush: false, hat: "none", accessory: "#2a2a31", glasses: "none", frame: "#2a2a31" };
const mech = { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" };
const input = { name: " Scout ", avatar: plush, projectId: randomUUID(), agent: "cursor", model: "default" };

describe("private Cloud Bot inputs", () => {
  it("accepts only the creator's versioned family options", () => {
    for (const avatar of [plush, mech, { ...plush, type: "bean", hat: "crown", glasses: "monocle", eyeShape: "button" },
      { ...mech, type: "hexplate", shading: "crisp" }]) expect(CloudBotAvatarSchema.parse(avatar)).toEqual(avatar);
    for (const avatar of [{ ...plush, glowColor: mech.glowColor }, { ...mech, blush: true }, { ...mech, type: "star" },
      { ...plush, type: "other" }, { ...plush, frame: "#123456" }, { ...mech, glowColor: "red" },
      { ...plush, version: 2 }, { ...mech, shading: "custom" }, { ...plush, color: "url(example)" },
      { ...plush, hat: "custom" }, { ...plush, seed: 0 }]) expect(CloudBotAvatarSchema.safeParse(avatar).success).toBe(false);
  });

  it("keeps owner, placement, repository access and credentials outside the request", () => {
    expect(CloudBotCreateSchema.parse(input)).toMatchObject({ name: "Scout", instructions: null, effort: null, fast: false });
    for (const patch of [{ name: " " }, { name: "x".repeat(41) }, { name: "a\nb" }, { instructions: "a\0b" },
      { instructions: "x".repeat(32_769) }, { agent: "local" }, { fast: 1 }, { effort: "" }, { model: "" },
      { ownerUserId: randomUUID() }, { organizationId: randomUUID() }, { placement: "local" }, { token: "x" },
      { projectId: "bad" }, { repositories: [] }]) expect(CloudBotCreateSchema.safeParse({ ...input, ...patch }).success).toBe(false);
  });

  it("permits clearing instructions but refuses empty, unversioned or immutable edits", () => {
    const edit = { expectedRevision: 1, instructions: null };
    expect(CloudBotUpdateSchema.parse(edit)).toEqual(edit);
    for (const value of [{ name: "Scout" }, { expectedRevision: 1 }, { ...edit, expectedRevision: 0 }, { ...edit, model: "other" },
      { ...edit, projectId: randomUUID() }, { ...edit, ownerUserId: randomUUID() }]) expect(CloudBotUpdateSchema.safeParse(value).success).toBe(false);
  });
});
