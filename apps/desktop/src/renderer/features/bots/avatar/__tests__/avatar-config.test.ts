import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ACCENT_COLORS,
  AVATAR_COLORS,
  AVATAR_SHADINGS,
  AVATAR_TYPES,
  EYE_SHAPES,
  GLASSES,
  GLOW_COLORS,
  HATS,
  MECH_TYPES,
  PLUSH_TYPES,
  avatarKind,
  avatarWithGlasses,
  avatarWithHat,
  avatarWithShape,
  defaultBlush,
  normalizeAvatar,
  randomAvatar,
  randomBotName,
  type BotAvatarConfig,
  type PlushAvatarConfig,
} from "../avatar-config";

// A copy of CloudBotAvatarSchema (apps/control-plane/src/cloud/bots.ts). The
// renderer suites do not import control-plane source, so the names are
// repeated here on purpose: if the server lists change, this must change too.
// The colour palettes are checked against the server source text instead.
const SERVER_SCHEMA = readFileSync(new URL("../../../../../../../control-plane/src/cloud/bots.ts", import.meta.url), "utf8");
const body = {
  version: z.literal(1),
  color: z.enum(AVATAR_COLORS),
  shading: z.enum(["fabric", "plastic", "crisp", "smooth", "flat"]),
};
const accent = z.enum(ACCENT_COLORS);
const ServerAvatar = z.discriminatedUnion("type", [
  z.strictObject({
    ...body,
    type: z.enum(["clover", "flower", "bloom", "star", "ghost", "circle", "hexagon", "square", "triangle",
      "blob", "drop", "cloud", "pill", "pebble", "cat", "alien", "bean"]),
    eyeShape: z.enum(["cute", "sparkle", "pill", "button"]),
    blush: z.boolean(),
    hat: z.enum(["none", "headphones", "bowtie", "bucket", "beanie", "beret", "cap", "bow", "crown"]),
    accessory: accent,
    glasses: z.enum(["none", "round", "square", "shades", "tea", "monocle"]),
    frame: accent,
  }),
  z.strictObject({
    ...body,
    type: z.enum(["droid", "mech", "bracket", "cog", "keycap", "key", "hexplate", "diamond", "arch", "chip",
      "trigon", "shield", "mushroom", "cloudlet", "slant", "stepped", "blossom", "card", "capsule", "pentagon"]),
    glowColor: z.enum(GLOW_COLORS),
  }),
]);

const valid = (avatar: BotAvatarConfig) => {
  const parsed = ServerAvatar.safeParse(avatar);
  if (!parsed.success) throw new Error(`${JSON.stringify(avatar)}: ${parsed.error.message}`);
};

/** The server's `z.enum([...])` lists exactly these values, in this order. */
const serverEnum = (values: readonly string[]) =>
  new RegExp(String.raw`z\.enum\(\[\s*` + values.map((v) => `"${v}"`).join(String.raw`\s*,\s*`) + String.raw`\s*\]\)`);

const [BODY_BLUE, , , , , BODY_MAGENTA, , BODY_TEAL, BODY_LILAC, , , BODY_FOREST] = AVATAR_COLORS;
const [, CREAM, , GOLD, RED, , , GREEN, BLUE, , VIOLET, BROWN] = ACCENT_COLORS;
const [GLOW_CYAN, , GLOW_PEACH] = GLOW_COLORS;

function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a * 1664525 + 1013904223) >>> 0;
    return a / 4294967296;
  };
}

describe("avatar config", () => {
  it("matches the server lists exactly", () => {
    const [plush, mech] = ServerAvatar.options;
    expect([...PLUSH_TYPES]).toEqual(plush.shape.type.options);
    expect([...MECH_TYPES]).toEqual(mech.shape.type.options);
    expect(SERVER_SCHEMA).toMatch(serverEnum(AVATAR_COLORS));
    expect([...AVATAR_SHADINGS]).toEqual(body.shading.options);
    expect([...EYE_SHAPES]).toEqual(plush.shape.eyeShape.options);
    expect([...HATS]).toEqual(plush.shape.hat.options);
    expect([...GLASSES]).toEqual(plush.shape.glasses.options);
    expect(SERVER_SCHEMA).toMatch(serverEnum(ACCENT_COLORS));
    expect(SERVER_SCHEMA).toMatch(serverEnum(GLOW_COLORS));
    expect(AVATAR_TYPES).toHaveLength(37);
  });

  it("names each family's kind", () => {
    for (const type of PLUSH_TYPES) expect(avatarKind(type)).toBe("plush");
    for (const type of MECH_TYPES) expect(avatarKind(type)).toBe("mech");
    expect(avatarKind("retired-shape")).toBe("plush");
  });

  it("normalizes anything into a schema-valid avatar for every type", () => {
    const junk = [undefined, null, 4, "clover", [], {}, { type: "nope", color: "black", shading: "velvet" }];
    for (const input of junk) valid(normalizeAvatar(input));
    for (const type of AVATAR_TYPES) {
      valid(normalizeAvatar({ type }));
      valid(normalizeAvatar({
        version: 2, type, color: "red", shading: "velvet", eyeShape: "dot", blush: "yes", hat: "tophat",
        accessory: "navy", glasses: "visor", frame: 3, glowColor: "black", extra: true,
      }));
      // Foreign family fields are dropped, so a cog never keeps a hat.
      valid(normalizeAvatar({ type, color: BODY_FOREST, shading: "crisp", hat: "crown", glowColor: GLOW_PEACH, eyeShape: "pill" }));
    }
  });

  it("keeps every valid field and fills defaults", () => {
    const plush = normalizeAvatar({ version: 1, type: "ghost", color: BODY_MAGENTA, shading: "smooth", eyeShape: "sparkle", blush: false, hat: "beanie", accessory: RED, glasses: "round", frame: CREAM });
    expect(plush).toEqual({ version: 1, type: "ghost", color: BODY_MAGENTA, shading: "smooth", eyeShape: "sparkle", blush: false, hat: "beanie", accessory: RED, glasses: "round", frame: CREAM });
    expect(normalizeAvatar({ type: "cog", hat: "crown" })).toEqual({ version: 1, type: "cog", color: BODY_BLUE, shading: "plastic", glowColor: GLOW_CYAN });
    const fresh = normalizeAvatar({ type: "flower", hat: "crown", glasses: "tea" }) as PlushAvatarConfig;
    expect(fresh).toMatchObject({ shading: "fabric", blush: true, accessory: GOLD, frame: BROWN });
    // A loose wire avatar (plain strings) normalizes too.
    valid(normalizeAvatar({ version: 1, type: "keycap", color: BODY_LILAC, shading: "flat" }));
  });

  it("random avatars and names are always valid", () => {
    const rng = seeded(42);
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) {
      const avatar = randomAvatar(rng);
      valid(avatar);
      seen.add(avatar.type);
      expect(randomBotName(rng)).toMatch(/^[A-Z][a-z]+$/);
    }
    expect(seen.size).toBeGreaterThan(30);
    valid(randomAvatar());
    valid(randomAvatar(() => 0.999999999));
    valid(randomAvatar(() => 0));
  });

  it("changing shape keeps colour, adjusts texture and resets the other kind", () => {
    for (const from of AVATAR_TYPES) {
      for (const to of AVATAR_TYPES) {
        const start = normalizeAvatar({ type: from, color: BODY_TEAL, shading: from === "cog" ? "crisp" : undefined, hat: "bow", eyeShape: "pill" });
        const next = avatarWithShape(start, to);
        valid(next);
        expect(next.type).toBe(to);
        expect(next.color).toBe(BODY_TEAL);
      }
    }
    const plush = normalizeAvatar({ type: "clover", eyeShape: "sparkle", hat: "beanie" });
    // A default plush texture becomes the cog default; a chosen one stays.
    expect(avatarWithShape(plush, "cog").shading).toBe("plastic");
    expect(avatarWithShape({ ...plush, shading: "flat" }, "cog").shading).toBe("flat");
    // Plush choices survive another plush; cheeks follow the new family.
    expect(avatarWithShape(plush, "star")).toMatchObject({ eyeShape: "sparkle", hat: "beanie", blush: defaultBlush("star") });
    expect(avatarWithShape(plush, "flower")).toMatchObject({ blush: true });
    const back = avatarWithShape(avatarWithShape(plush, "cog"), "clover");
    expect(back).toMatchObject({ eyeShape: "cute", hat: "none", shading: "fabric" });
    expect(avatarWithShape(plush, "clover")).toBe(plush);
  });

  it("an untouched accent follows a new extra; a chosen one stays", () => {
    const start = normalizeAvatar({ type: "cat" }) as PlushAvatarConfig;
    const beanie = avatarWithHat(start, "beanie");
    expect(beanie.accessory).toBe(BLUE);
    expect(avatarWithHat(beanie, "crown").accessory).toBe(GOLD);
    expect(avatarWithHat({ ...beanie, accessory: VIOLET }, "crown").accessory).toBe(VIOLET);
    expect(avatarWithGlasses(start, "monocle").frame).toBe(GOLD);
    expect(avatarWithGlasses({ ...start, frame: GREEN }, "tea").frame).toBe(GREEN);
  });
});
