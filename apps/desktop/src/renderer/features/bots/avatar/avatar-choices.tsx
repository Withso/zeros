import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { RadioGroup as RadioGroupPrimitive } from "radix-ui";

import { cn } from "@/renderer/shared/ui/cn";
import { ChoiceGroup } from "@/renderer/shared/ui/primitives/choice-group";
import { useElementWidth } from "@/renderer/shared/ui/use-element-width";

import {
  AVATAR_COLORS,
  MECH_TYPES,
  PLUSH_TYPES,
  avatarDefaults,
  galleryAvatar,
  type AvatarColor,
  type AvatarType,
  type BotAvatarConfig,
} from "./avatar-config";
import { colorName, shapeName } from "./avatar-labels";
import type { AvatarMotion, AvatarMotionSource } from "./avatar-runtime";
import { BotAvatar } from "./bot-avatar";

/** Plush and cog shapes alternate so neither kind reads as the default. */
export const AVATAR_SHAPE_ORDER: readonly AvatarType[] = MECH_TYPES.flatMap((mech, i) => {
  const plush = PLUSH_TYPES[i];
  return plush ? [plush, mech] : [mech];
});

/** Sizes snap to 4px so a resizing column does not re-render every tile. */
const snap = (px: number) => Math.max(16, Math.round(px / 4) * 4);
const FALLBACK_WIDTH = 360;

/** A portrait, optionally enlarged around a point and cropped to its box.
 * Still unless it is given a gallery `motion`. */
export function AvatarCrop({ avatar, box, zoom = 1, focus, motion, link }: {
  avatar: BotAvatarConfig;
  box: number;
  zoom?: number;
  focus?: readonly [number, number];
  motion?: AvatarMotion;
  link?: { source: AvatarMotionSource; key: string };
}) {
  const size = snap(box * zoom);
  // Body units to CSS pixels: the renderer fits 100 units into 88% of the canvas.
  const unit = size * 0.0088;
  const dx = focus ? (focus[0] - 50) * unit : 0, dy = focus ? size * 0.02 + (focus[1] - 50) * unit : 0;
  return (
    <span aria-hidden className="relative block size-full overflow-hidden">
      <span className="absolute top-1/2 left-1/2" style={{ transform: `translate(${-size / 2 - dx}px, ${-size / 2 - dy}px)` }}>
        {motion ? <BotAvatar avatar={avatar} size={size} motion={motion} ambient link={link} /> : <BotAvatar avatar={avatar} size={size} />}
      </span>
    </span>
  );
}

/** Arrow keys move by row as well as along it; the choice follows focus. */
function useGridKeys(columns: number, onPick: (value: string) => void) {
  return useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
    const edge = event.key === "Home" || event.key === "End";
    if ((!move && !edge) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
    const index = items.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    // Handled before the radio group's own roving focus, which only moves along the row.
    event.preventDefault();
    // Past the first or last row the focus stays put.
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : index + move!;
    const target = items[next];
    if (!target || next === index) return;
    target.focus();
    const value = target.dataset.value;
    if (value !== undefined) onPick(value);
  }, [columns, onPick]);
}

const GRID_COLUMNS = { 4: "grid-cols-4", 5: "grid-cols-5", 6: "grid-cols-6" } as const;

/** Gallery tiles sit unboxed in the owner's scrolling box; option tiles are
 * filled cells on the Customize column. Either way the selected tile is the
 * fill plus a doubled fg1 edge, and focus is the accent outline outside it. */
const TILE = {
  gallery: "rounded-xl not-data-[state=checked]:hover:bg-bg2 data-[state=checked]:bg-selected-bg",
  option: "bg-bg1 rounded-lg not-data-[state=checked]:hover:border-border2 not-data-[state=checked]:hover:bg-bg1-hover",
} as const;
const TILE_BASE = cn(
  "relative block aspect-square min-w-0 cursor-pointer overflow-hidden border border-transparent p-0",
  "transition-colors duration-fast ease-out focus-visible:outline-accent focus-visible:outline-1 focus-visible:outline-offset-2",
  "data-[state=checked]:border-fg1 data-[state=checked]:inset-ring data-[state=checked]:inset-ring-fg1",
  "disabled:cursor-not-allowed disabled:opacity-50",
);
/** The gallery's padding and gap in CSS pixels, matching `p-1.5` and `gap-1`. */
const GALLERY_PAD = 6, GALLERY_GAP = 4, OPTION_GAP = 6;
/** A gallery portrait fills this share of its tile. */
const GALLERY_FILL = 0.84;

export interface AvatarOption {
  value: string;
  label: string;
  avatar: BotAvatarConfig;
  /** A gallery tile's starting state; option tiles are still. */
  motion?: AvatarMotion;
  /** Where a gallery tile leads its motion, for a preview to follow. */
  link?: { source: AvatarMotionSource; key: string };
}

/** One picture choice per option, laid out as a grid with row-wise arrows.
 * Portraits size to the measured column, so the grid keeps its columns as
 * the owner narrows. */
export function AvatarOptionGrid({ label, labelledBy, value, options, columns, variant = "option", zoom = 1, focus, onPick, className }: {
  label?: string;
  labelledBy?: string;
  value: string;
  options: readonly AvatarOption[];
  columns: 4 | 5 | 6;
  variant?: keyof typeof TILE;
  zoom?: number;
  focus?: readonly [number, number];
  onPick(value: string): void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useElementWidth(ref);
  const gallery = variant === "gallery";
  const inner = (width || FALLBACK_WIDTH) - (gallery ? GALLERY_PAD * 2 : 0);
  const cell = (inner - (gallery ? GALLERY_GAP : OPTION_GAP) * (columns - 1)) / columns;
  const box = gallery ? snap(cell * GALLERY_FILL) : snap(cell * (zoom === 1 ? 1.05 : 0.88));
  const onKeyDownCapture = useGridKeys(columns, onPick);
  return (
    <div ref={ref} className={cn("min-w-0", className)}>
      <ChoiceGroup
        aria-label={label}
        aria-labelledby={labelledBy}
        value={value}
        onValueChange={onPick}
        onKeyDownCapture={onKeyDownCapture}
        className={cn("grid content-start", GRID_COLUMNS[columns], gallery ? "gap-1 p-1.5" : "gap-1.5")}
      >
        {options.map((option) => (
          <RadioGroupPrimitive.Item
            key={option.value}
            value={option.value}
            data-value={option.value}
            data-slot="avatar-tile"
            aria-label={option.label}
            className={cn(TILE_BASE, TILE[variant])}
          >
            {width !== null && <AvatarCrop avatar={option.avatar} box={box} zoom={zoom} focus={focus} motion={option.motion} link={option.link} />}
          </RadioGroupPrimitive.Item>
        ))}
      </ChoiceGroup>
    </div>
  );
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every shape once in a seeded order, each in a palette colour that differs
 * from its left and upper neighbours. */
export function shuffledShapes(seed: number, columns = 6): { type: AvatarType; color: AvatarColor }[] {
  const random = mulberry32(seed + 7);
  const mix = <T,>(list: T[]): T[] => {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [list[i], list[j]] = [list[j]!, list[i]!];
    }
    return list;
  };
  const types = mix([...AVATAR_SHAPE_ORDER]);
  const out: { type: AvatarType; color: AvatarColor }[] = [];
  let bag: AvatarColor[] = [];
  for (let i = 0; i < types.length; i++) {
    if (!bag.length) bag = mix([...AVATAR_COLORS]);
    const k = bag.findIndex((c) => c !== out[i - 1]?.color && c !== out[i - columns]?.color);
    out.push({ type: types[i]!, color: bag.splice(Math.max(0, k), 1)[0]! });
  }
  return out;
}

/** Gallery tiles start lively; the runtime's rotation adds the rare, brief resting poses. */
const GALLERY_MOTIONS: readonly AvatarMotion[] = ["idle", "working"];

export interface GalleryTile {
  type: AvatarType;
  avatar: BotAvatarConfig;
  motion: AvatarMotion;
}

/** The seeded order and colours of `shuffledShapes`, each shape with its own
 * gallery look and a lively starting state. */
export function shuffledTiles(seed: number, columns = 6): GalleryTile[] {
  const random = mulberry32(seed + 101);
  return shuffledShapes(seed, columns).map(({ type, color }) => ({
    type,
    avatar: galleryAvatar(type, color, random),
    motion: GALLERY_MOTIONS[Math.floor(random() * GALLERY_MOTIONS.length)]!,
  }));
}

export interface AvatarShapeGridProps {
  value: BotAvatarConfig;
  onChange(next: BotAvatarConfig): void;
  /** Each tile leads its motion here under its shape, so a preview can follow the selected one. */
  motionSource?: AvatarMotionSource;
  /** Each seed shuffles the order and gives every other shape its own
   * gallery look; without one, shapes keep a fixed order and their defaults
   * in the current colour. */
  seed?: number;
  className?: string;
}

/** Every shape as a moving tile; the current avatar is its own tile. Each
 * shape keeps its own look: an edit changes only the selected shape, and a
 * shape picked again returns with the edits it had. Untouched shapes show
 * their seed's gallery look, so a new seed restyles only them. */
export function AvatarShapeGrid({ value, onChange, seed, motionSource, className }: AvatarShapeGridProps) {
  const ref = useRef<HTMLDivElement>(null);
  // Unseeded tiles take the colour the grid opened with, so later edits never recolour them.
  const [startColor] = useState<AvatarColor>(value.color);
  const tiles = useMemo<GalleryTile[]>(
    () => (seed === undefined
      ? AVATAR_SHAPE_ORDER.map((type, i) => ({ type, avatar: avatarDefaults(type, startColor), motion: GALLERY_MOTIONS[i % GALLERY_MOTIONS.length]! }))
      : shuffledTiles(seed)),
    [seed, startColor],
  );
  // Looks to keep: the opening avatar, every edit, and the current look once a shuffle restyles its tile.
  // A tile picked as shown and left is not kept, so the next shuffle restyles it.
  const [edits, setEdits] = useState<ReadonlyMap<AvatarType, BotAvatarConfig>>(() => new Map([[value.type, value]]));
  const shown = tiles.find((tile) => tile.type === value.type)?.avatar;
  if (value !== shown && edits.get(value.type) !== value) setEdits(new Map(edits).set(value.type, value));
  const links = useMemo(
    () => new Map(AVATAR_SHAPE_ORDER.map((type) => [type, motionSource ? { source: motionSource, key: type } : undefined])),
    [motionSource],
  );
  const options = useMemo<AvatarOption[]>(
    () => tiles.map(({ type, avatar, motion }) => ({
      value: type,
      label: shapeName(type),
      avatar: type === value.type ? value : edits.get(type) ?? avatar,
      motion,
      link: links.get(type),
    })),
    [edits, links, tiles, value],
  );
  const pick = useCallback((type: string) => {
    const option = options.find((o) => o.value === type);
    if (option && type !== value.type) onChange(option.avatar);
  }, [options, value.type, onChange]);
  // After a shuffle the current avatar stays in view.
  useEffect(() => {
    const selected = ref.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
    if (typeof selected?.scrollIntoView === "function") selected.scrollIntoView({ block: "nearest" });
  }, [seed]);
  return (
    <div ref={ref} className={className}>
      <AvatarOptionGrid
        label="Shape"
        value={value.type}
        options={options}
        columns={6}
        variant="gallery"
        onPick={pick}
      />
    </div>
  );
}

/** Dots share the row and shrink with it. The gap ring matches the surface
 * the row sits on: bg1 under the gallery, bg2 in the Customize column. */
const DOT = {
  bg1: "basis-7 min-w-3.5 data-[state=checked]:ring-offset-bg1",
  bg2: "basis-6 min-w-3 data-[state=checked]:ring-offset-bg2",
} as const;

/** A row of colours as radios. */
export function SwatchRow<T extends string>({ label, labelledBy, colors, value, name, disabled, surface = "bg2", onPick }: {
  label?: string;
  labelledBy?: string;
  colors: readonly T[];
  value: T | null;
  name(color: T): string;
  disabled?: boolean;
  surface?: keyof typeof DOT;
  onPick(color: T): void;
}) {
  return (
    <ChoiceGroup
      aria-label={label}
      aria-labelledby={labelledBy}
      value={value ?? ""}
      disabled={disabled}
      onValueChange={(next) => {
        const color = colors.find((c) => c === next);
        if (color) onPick(color);
      }}
      className={cn("min-w-0 flex-nowrap justify-between gap-1", surface === "bg1" ? "px-1 py-0.5" : "px-0.5 py-0.5")}
    >
      {colors.map((color) => (
        <RadioGroupPrimitive.Item
          key={color}
          value={color}
          data-slot="avatar-swatch"
          aria-label={name(color)}
          className={cn(
            "inset-ring-scrim/35 aspect-square shrink grow-0 cursor-pointer rounded-full p-0 inset-ring",
            "transition-[transform,box-shadow] duration-fast ease-out motion-safe:enabled:hover:scale-108",
            "data-[state=checked]:ring-fg1 data-[state=checked]:ring-[1.5px] data-[state=checked]:ring-offset-2",
            "focus-visible:outline-accent focus-visible:outline-1 focus-visible:outline-offset-5",
            "disabled:cursor-not-allowed disabled:opacity-35",
            DOT[surface],
          )}
          style={{ background: color }}
        />
      ))}
    </ChoiceGroup>
  );
}

export interface AvatarColorRowProps {
  value: BotAvatarConfig;
  onChange(next: BotAvatarConfig): void;
}

/** The twelve body colours. */
export function AvatarColorRow({ value, onChange }: AvatarColorRowProps) {
  return (
    <SwatchRow
      label="Colour"
      surface="bg1"
      colors={AVATAR_COLORS}
      value={value.color}
      name={colorName}
      onPick={(color) => {
        if (color !== value.color) onChange({ ...value, color });
      }}
    />
  );
}

export function GroupHeading({ id, label, current }: { id: string; label: string; current: ReactNode }) {
  return (
    <div className="text-fg2 mb-1.5 flex items-center justify-between gap-2 px-0.5 text-xs leading-4.5">
      <span id={id}>{label}</span>
      <span className="text-fg1 font-medium">{current}</span>
    </div>
  );
}
