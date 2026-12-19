import { useEffect, useMemo, useRef } from "react";

import { cn } from "@/renderer/shared/ui/cn";
import { useThemeVariant } from "@/renderer/shared/theme/use-theme-variant";

import { normalizeAvatar, type BotAvatarConfig, type LooseBotAvatar } from "./avatar-config";
import { lookFor } from "./avatar-paint";
import { mountAvatarSlot, type AvatarMotion, type AvatarMotionSource, type AvatarSlotHandle } from "./avatar-runtime";

export interface BotAvatarProps {
  /** A saved avatar; unknown or missing fields fall back to defaults. */
  avatar: BotAvatarConfig | LooseBotAvatar;
  /** CSS pixels, 14 to 112 in product surfaces. */
  size: number;
  /** Only `idle`, `waking` and `working` move, and never with reduced motion; every other portrait is still unless `ambient` or following a `link`. */
  motion?: AvatarMotion;
  /** A gallery portrait: moves in its `motion` state, which the gallery changes over time, within a shared budget. */
  ambient?: boolean;
  /** With `ambient`, leads under `key` in `source`; without it, mirrors that portrait's motion. */
  link?: { source: AvatarMotionSource; key: string };
  /** Names the portrait; without it the avatar is decorative. */
  label?: string;
  className?: string;
}

export function BotAvatar({ avatar, size, motion = "still", ambient = false, link, label, className }: BotAvatarProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const handle = useRef<AvatarSlotHandle | null>(null);
  const theme = useThemeVariant();
  const config = useMemo(() => normalizeAvatar(avatar), [avatar]);
  const look = useMemo(() => lookFor(config, theme), [config, theme]);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const slot = mountAvatarSlot(canvas);
    handle.current = slot;
    return () => {
      slot?.destroy();
      handle.current = null;
    };
  }, []);

  useEffect(() => {
    handle.current?.update(look, size, motion, { gallery: ambient, link });
  }, [look, size, motion, ambient, link]);

  return (
    <canvas
      ref={ref}
      data-slot="bot-avatar"
      data-motion={motion}
      data-ambient={ambient ? "" : undefined}
      data-follow={link && !ambient ? link.key : undefined}
      className={cn("block shrink-0", className)}
      style={{ width: size, height: size }}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    />
  );
}
