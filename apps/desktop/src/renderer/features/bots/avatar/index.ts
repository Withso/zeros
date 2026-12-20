// Public surface of the Bot avatar system.
export {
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
  avatarWithShape,
  normalizeAvatar,
  randomAvatar,
  randomBotName,
  type AvatarKind,
  type AvatarType,
  type BotAvatarConfig,
  type LooseBotAvatar,
  type MechAvatarConfig,
  type PlushAvatarConfig,
} from "./avatar-config";
export { AVATAR_SHAPE_ORDER, AvatarColorRow, AvatarShapeGrid, type AvatarColorRowProps, type AvatarShapeGridProps } from "./avatar-choices";
export { AvatarCustomize, type AvatarCustomizeProps } from "./avatar-customize";
export { BotAvatar, type BotAvatarProps } from "./bot-avatar";
export { createAvatarMotionSource, type AvatarMotion, type AvatarMotionSource } from "./avatar-runtime";
