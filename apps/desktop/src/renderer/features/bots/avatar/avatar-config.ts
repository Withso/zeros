// Persisted Bot appearance (avatar version 1). The lists mirror
// `CloudBotAvatarSchema` in apps/control-plane/src/cloud/bots.ts, which owns
// the stored shape: changing a value here without the server rejects saves.
// Only appearance is stored; motion follows live activity.

export const PLUSH_TYPES = [
  "clover", "flower", "bloom", "star", "ghost", "circle", "hexagon", "square", "triangle",
  "blob", "drop", "cloud", "pill", "pebble", "cat", "alien", "bean",
] as const;
export const MECH_TYPES = [
  "droid", "mech", "bracket", "cog", "keycap", "key", "hexplate", "diamond", "arch", "chip",
  "trigon", "shield", "mushroom", "cloudlet", "slant", "stepped", "blossom", "card", "capsule", "pentagon",
] as const;
export const AVATAR_COLORS = ["#4ea8f2", "#4cd37c", "#f3c43f", "#ff8b5e", "#ff6f95", "#e86fd8", "#8f7df2", "#59d2c4", "#ece9f4", "#bfa98e", "#5c6068", "#2f6e5c"] as const;
export const AVATAR_SHADINGS = ["fabric", "plastic", "crisp", "smooth", "flat"] as const;
export const EYE_SHAPES = ["cute", "sparkle", "pill", "button"] as const;
export const HATS = ["none", "headphones", "bowtie", "bucket", "beanie", "beret", "cap", "bow", "crown"] as const;
export const GLASSES = ["none", "round", "square", "shades", "tea", "monocle"] as const;
export const ACCENT_COLORS = ["#2a2a31", "#f4f1ea", "#c9ccd3", "#e8b84a", "#e05a6a", "#ff7aa8", "#e8a23a", "#5cbf7a", "#4ea8f2", "#3f5fd6", "#9b6bf0", "#8a5a3c"] as const;
export const GLOW_COLORS = ["#9fe8ff", "#b7ffcf", "#ffd59a", "#ff9fd1", "#ffffff"] as const;
const [INK, , , GOLD, RED, PINK, , GREEN, BLUE, COBALT, , BROWN] = ACCENT_COLORS;

export type PlushType = (typeof PLUSH_TYPES)[number];
export type MechType = (typeof MECH_TYPES)[number];
export type AvatarType = PlushType | MechType;
export type AvatarColor = (typeof AVATAR_COLORS)[number];
export type AvatarShading = (typeof AVATAR_SHADINGS)[number];
export type EyeShape = (typeof EYE_SHAPES)[number];
export type AvatarHat = (typeof HATS)[number];
export type AvatarGlasses = (typeof GLASSES)[number];
export type AccentColor = (typeof ACCENT_COLORS)[number];
export type GlowColor = (typeof GLOW_COLORS)[number];
export type AvatarKind = "plush" | "mech";

interface AvatarBody {
  version: 1;
  color: AvatarColor;
  shading: AvatarShading;
}
export interface PlushAvatarConfig extends AvatarBody {
  type: PlushType;
  eyeShape: EyeShape;
  blush: boolean;
  hat: AvatarHat;
  accessory: AccentColor;
  glasses: AvatarGlasses;
  frame: AccentColor;
}
export interface MechAvatarConfig extends AvatarBody {
  type: MechType;
  glowColor: GlowColor;
}
export type BotAvatarConfig = PlushAvatarConfig | MechAvatarConfig;

/** The renderer client's looser wire shape (plain strings, optional family
 * fields). Structural, so `CloudBotAvatar` from the bots client fits it. */
export interface LooseBotAvatar {
  version: 1;
  type: string;
  color: string;
  shading: string;
  eyeShape?: string;
  blush?: boolean;
  hat?: string;
  accessory?: string;
  glasses?: string;
  frame?: string;
  glowColor?: string;
}

export const AVATAR_TYPES: readonly AvatarType[] = [...PLUSH_TYPES, ...MECH_TYPES];

/** Families with cheeks: blush is on by default for `on`, offered for `opt`. */
const CHEEKS: Partial<Record<PlushType, "on" | "opt">> = {
  clover: "opt", flower: "on", bloom: "on", ghost: "on", circle: "opt", blob: "on", drop: "opt",
  cloud: "on", pill: "opt", pebble: "opt", cat: "on", bean: "on",
};
/** Each extra and glasses style starts in its own colour until one is chosen. */
const HAT_ACCENT: Record<Exclude<AvatarHat, "none">, AccentColor> = {
  headphones: INK, bowtie: RED, bucket: GREEN, beanie: BLUE, beret: RED, cap: COBALT, bow: PINK, crown: GOLD,
};
const GLASSES_FRAME: Record<Exclude<AvatarGlasses, "none">, AccentColor> = {
  round: INK, square: INK, shades: INK, tea: BROWN, monocle: GOLD,
};
const NEUTRAL_ACCENT: AccentColor = INK;

const includes = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

export const isPlushType = (type: unknown): type is PlushType => includes(PLUSH_TYPES, type);
export const isMechType = (type: unknown): type is MechType => includes(MECH_TYPES, type);
export const isAvatarType = (type: unknown): type is AvatarType => isPlushType(type) || isMechType(type);

export const isMech = (avatar: BotAvatarConfig): avatar is MechAvatarConfig => isMechType(avatar.type);

export function avatarKind(type: string): AvatarKind {
  return isMechType(type) ? "mech" : "plush";
}

export function hasCheeks(type: AvatarType): boolean {
  return isPlushType(type) && CHEEKS[type] !== undefined;
}
export function defaultBlush(type: PlushType): boolean {
  return CHEEKS[type] === "on";
}
export function defaultShading(kind: AvatarKind): AvatarShading {
  return kind === "mech" ? "plastic" : "fabric";
}
export function defaultAccessory(hat: AvatarHat): AccentColor {
  return hat === "none" ? NEUTRAL_ACCENT : HAT_ACCENT[hat];
}
export function defaultFrame(glasses: AvatarGlasses): AccentColor {
  return glasses === "none" ? NEUTRAL_ACCENT : GLASSES_FRAME[glasses];
}

type Rng = () => number;
const pick = <T>(list: readonly T[], rng: Rng): T =>
  list[Math.min(list.length - 1, Math.floor(rng() * list.length))]!;

function plushDefaults(type: PlushType, color: AvatarColor, shading: AvatarShading): PlushAvatarConfig {
  return {
    version: 1, type, color, shading, eyeShape: "cute", blush: defaultBlush(type),
    hat: "none", accessory: defaultAccessory("none"), glasses: "none", frame: defaultFrame("none"),
  };
}
function mechDefaults(type: MechType, color: AvatarColor, shading: AvatarShading): MechAvatarConfig {
  return { version: 1, type, color, shading, glowColor: GLOW_COLORS[0] };
}

/** A shape's untouched look in one colour. */
export function avatarDefaults(type: AvatarType, color: AvatarColor): BotAvatarConfig {
  return isMechType(type) ? mechDefaults(type, color, defaultShading("mech")) : plushDefaults(type, color, defaultShading("plush"));
}

/** A gallery tile's look: a plush wears an optional extra and glasses on its
 * default eyes and texture; a cog is its defaults in its colour. */
export function galleryAvatar(type: AvatarType, color: AvatarColor, rng: Rng = Math.random): BotAvatarConfig {
  if (isMechType(type)) return mechDefaults(type, color, defaultShading("mech"));
  const hat: AvatarHat = rng() < 0.5 ? pick(HATS.slice(1), rng) : "none";
  const glasses: AvatarGlasses = rng() < 0.35 ? pick(GLASSES.slice(1), rng) : "none";
  return { ...plushDefaults(type, color, defaultShading("plush")), hat, accessory: defaultAccessory(hat), glasses, frame: defaultFrame(glasses) };
}

/** A schema-valid avatar from anything: unknown or foreign fields are dropped
 * and missing or invalid ones take their defaults. */
export function normalizeAvatar(input: unknown): BotAvatarConfig {
  const raw: Record<string, unknown> = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const type: AvatarType = isAvatarType(raw.type) ? raw.type : PLUSH_TYPES[0];
  const kind = avatarKind(type);
  const color = includes(AVATAR_COLORS, raw.color) ? raw.color : AVATAR_COLORS[0];
  const shading = includes(AVATAR_SHADINGS, raw.shading) ? raw.shading : defaultShading(kind);
  if (isMechType(type)) {
    return { ...mechDefaults(type, color, shading), glowColor: includes(GLOW_COLORS, raw.glowColor) ? raw.glowColor : GLOW_COLORS[0] };
  }
  const hat = includes(HATS, raw.hat) ? raw.hat : "none";
  const glasses = includes(GLASSES, raw.glasses) ? raw.glasses : "none";
  return {
    version: 1,
    type,
    color,
    shading,
    eyeShape: includes(EYE_SHAPES, raw.eyeShape) ? raw.eyeShape : "cute",
    blush: typeof raw.blush === "boolean" ? raw.blush : defaultBlush(type),
    hat,
    accessory: includes(ACCENT_COLORS, raw.accessory) ? raw.accessory : defaultAccessory(hat),
    glasses,
    frame: includes(ACCENT_COLORS, raw.frame) ? raw.frame : defaultFrame(glasses),
  };
}

/** The avatar after choosing another shape. Colour carries over; texture
 * carries over unless it was the old kind's default, so a fresh plush picked
 * as a cog becomes plastic. Plush choices survive a plush-to-plush switch,
 * cheeks follow the new family, and switching kind starts from defaults. */
export function avatarWithShape(current: BotAvatarConfig, type: AvatarType): BotAvatarConfig {
  if (current.type === type) return current;
  const fromKind = avatarKind(current.type), toKind = avatarKind(type);
  const shading = fromKind !== toKind && current.shading === defaultShading(fromKind) ? defaultShading(toKind) : current.shading;
  if (isMechType(type)) {
    return isMech(current) ? { ...current, type, shading } : mechDefaults(type, current.color, shading);
  }
  return isMech(current)
    ? plushDefaults(type, current.color, shading)
    : { ...current, type, shading, blush: defaultBlush(type) };
}

/** A choice that also moves its paired colour while that colour is still the
 * previous choice's default, so an untouched accent follows the new extra. */
export function avatarWithHat(current: PlushAvatarConfig, hat: AvatarHat): PlushAvatarConfig {
  const accessory = current.accessory === defaultAccessory(current.hat) ? defaultAccessory(hat) : current.accessory;
  return { ...current, hat, accessory };
}
export function avatarWithGlasses(current: PlushAvatarConfig, glasses: AvatarGlasses): PlushAvatarConfig {
  const frame = current.frame === defaultFrame(current.glasses) ? defaultFrame(glasses) : current.frame;
  return { ...current, glasses, frame };
}

export function randomAvatar(rng: Rng = Math.random): BotAvatarConfig {
  const type = pick(AVATAR_TYPES, rng), color = pick(AVATAR_COLORS, rng);
  return isMechType(type)
    ? mechDefaults(type, color, defaultShading("mech"))
    : plushDefaults(type, color, defaultShading("plush"));
}

const BOT_NAMES = [
  "Scout", "Herald", "Tidy", "Juniper", "Nova", "Maple", "Echo", "Bramble",
  "Wren", "Orbit", "Pixel", "Pip", "Wisp", "Relay", "Clementine",
] as const;

export function randomBotName(rng: Rng = Math.random): string {
  return pick(BOT_NAMES, rng);
}

/** A stable identity for caches: every persisted field in a fixed order. */
export function avatarKey(avatar: BotAvatarConfig): string {
  if (isMech(avatar)) return [avatar.type, avatar.color, avatar.shading, avatar.glowColor].join("|");
  return [avatar.type, avatar.color, avatar.shading, avatar.eyeShape, avatar.blush ? 1 : 0,
    avatar.hat, avatar.accessory, avatar.glasses, avatar.frame].join("|");
}
