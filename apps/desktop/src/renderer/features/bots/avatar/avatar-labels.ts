import {
  ACCENT_COLORS,
  AVATAR_COLORS,
  GLOW_COLORS,
  type AccentColor,
  type AvatarColor,
  type AvatarGlasses,
  type AvatarHat,
  type AvatarShading,
  type AvatarType,
  type EyeShape,
  type GlowColor,
} from "./avatar-config";

const SHAPE_NAMES: Partial<Record<AvatarType, string>> = {
  triangle: "Soft triangle", hexplate: "Hex plate", mech: "Mech plate",
};
export const shapeName = (type: AvatarType) => SHAPE_NAMES[type] ?? type[0]!.toUpperCase() + type.slice(1);

const COLOR_NAMES = ["Blue", "Green", "Yellow", "Orange", "Pink", "Magenta", "Violet", "Teal", "White", "Sand", "Graphite", "Pine"] as const;
const ACCENT_NAMES = ["Black", "Cream", "Silver", "Gold", "Red", "Pink", "Amber", "Green", "Sky", "Blue", "Purple", "Brown"] as const;
const GLOW_NAMES = ["Ice", "Mint", "Amber", "Rose", "White"] as const;

export const colorName = (color: AvatarColor) => COLOR_NAMES[AVATAR_COLORS.indexOf(color)]!;
export const accentName = (color: AccentColor) => ACCENT_NAMES[ACCENT_COLORS.indexOf(color)]!;
export const glowName = (color: GlowColor) => GLOW_NAMES[GLOW_COLORS.indexOf(color)]!;

export const SHADING_NAMES: Record<AvatarShading, string> = { fabric: "Plush", plastic: "Plastic", crisp: "Crisp", smooth: "Smooth", flat: "Flat" };
export const EYE_NAMES: Record<EyeShape, string> = { cute: "Cute", sparkle: "Sparkle", pill: "Pill", button: "Round" };
export const HAT_NAMES: Record<AvatarHat, string> = {
  none: "None", headphones: "Headphones", bowtie: "Bow tie", bucket: "Bucket hat", beanie: "Beanie",
  beret: "Beret", cap: "Cap", bow: "Bow", crown: "Crown",
};
export const GLASSES_NAMES: Record<AvatarGlasses, string> = {
  none: "None", round: "Round", square: "Square", shades: "Shades", tea: "Tea", monocle: "Monocle",
};
