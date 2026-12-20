import { useCallback, useId, useMemo, useState, type ReactNode } from "react";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/renderer/shared/ui/primitives/tabs";

import {
  ACCENT_COLORS,
  AVATAR_COLORS,
  AVATAR_SHADINGS,
  EYE_SHAPES,
  GLASSES,
  GLOW_COLORS,
  HATS,
  avatarWithGlasses,
  avatarWithHat,
  hasCheeks,
  isMech,
  type BotAvatarConfig,
  type MechAvatarConfig,
  type PlushAvatarConfig,
} from "./avatar-config";
import { AvatarOptionGrid, GroupHeading, SwatchRow, type AvatarOption } from "./avatar-choices";
import { faceFocus } from "./avatar-families";
import { accentName, colorName, EYE_NAMES, GLASSES_NAMES, glowName, HAT_NAMES, SHADING_NAMES } from "./avatar-labels";

export type AvatarCustomizeTab = "colour" | "eyes" | "extras" | "glasses" | "texture" | "display";

const PLUSH_TABS: readonly (readonly [AvatarCustomizeTab, string])[] = [
  ["colour", "Colour"], ["eyes", "Eyes"], ["extras", "Extras"], ["glasses", "Glasses"], ["texture", "Texture"],
];
const MECH_TABS: readonly (readonly [AvatarCustomizeTab, string])[] = [
  ["colour", "Colour"], ["display", "Display"], ["texture", "Texture"],
];

export interface AvatarCustomizeProps {
  value: BotAvatarConfig;
  onChange(next: BotAvatarConfig): void;
  /** Escape inside the panel returns here, e.g. back to the shape gallery. */
  onDone?(): void;
}

const find = <T extends string>(list: readonly T[], value: string): T | undefined => list.find((item) => item === value);

/** The creator's Customize body: one tab per part, each a grid of still
 * previews of this avatar with that choice. The host owns the header and the
 * large preview. */
export function AvatarCustomize({ value, onChange, onDone }: AvatarCustomizeProps) {
  const mech = isMech(value);
  const tabs = mech ? MECH_TABS : PLUSH_TABS;
  const [chosen, setChosen] = useState<AvatarCustomizeTab>("colour");
  // A shape of the other kind lands on its first tab.
  const tab = tabs.some(([id]) => id === chosen) ? chosen : "colour";
  return (
    <div
      data-slot="avatar-customize"
      className="flex h-full min-h-0 flex-col"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !onDone || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onDone();
      }}
    >
      <Tabs
        value={tab}
        onValueChange={(next) => setChosen(next as AvatarCustomizeTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <TabsList aria-label="Customize" className="shrink-0 self-center">
          {tabs.map(([id, name]) => (
            <TabsTrigger key={id} value={id}>{name}</TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          {mech
            ? <MechPanel tab={tab} value={value} onChange={onChange} />
            : <PlushPanel tab={tab} value={value} onChange={onChange} />}
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Group({ label, current, children }: { label: string; current: string; children(labelId: string): ReactNode }) {
  const id = useId();
  return (
    <div className="mt-3 first:mt-0">
      <GroupHeading id={id} label={label} current={current} />
      {children(id)}
    </div>
  );
}

function ColourGroup({ value, onChange }: { value: BotAvatarConfig; onChange(next: BotAvatarConfig): void }) {
  const options = useMemo<AvatarOption[]>(
    () => AVATAR_COLORS.map((color) => ({ value: color, label: colorName(color), avatar: { ...value, color } })),
    [value],
  );
  const pick = useCallback((next: string) => {
    const color = find(AVATAR_COLORS, next);
    if (color && color !== value.color) onChange({ ...value, color });
  }, [value, onChange]);
  return (
    <Group label="Colour" current={colorName(value.color)}>
      {(id) => <AvatarOptionGrid labelledBy={id} value={value.color} options={options} columns={6} onPick={pick} />}
    </Group>
  );
}

function TextureGroup({ value, onChange }: { value: BotAvatarConfig; onChange(next: BotAvatarConfig): void }) {
  const options = useMemo<AvatarOption[]>(
    () => AVATAR_SHADINGS.map((shading) => ({ value: shading, label: SHADING_NAMES[shading], avatar: { ...value, shading } })),
    [value],
  );
  const pick = useCallback((next: string) => {
    const shading = find(AVATAR_SHADINGS, next);
    if (shading && shading !== value.shading) onChange({ ...value, shading });
  }, [value, onChange]);
  return (
    <Group label="Texture" current={SHADING_NAMES[value.shading]}>
      {(id) => <AvatarOptionGrid labelledBy={id} value={value.shading} options={options} columns={5} onPick={pick} />}
    </Group>
  );
}

function MechPanel({ tab, value, onChange }: { tab: AvatarCustomizeTab; value: MechAvatarConfig; onChange(next: BotAvatarConfig): void }) {
  const options = useMemo<AvatarOption[]>(
    () => GLOW_COLORS.map((glowColor) => ({ value: glowColor, label: `${glowName(glowColor)} display`, avatar: { ...value, glowColor } })),
    [value],
  );
  const pick = useCallback((next: string) => {
    const glowColor = find(GLOW_COLORS, next);
    if (glowColor && glowColor !== value.glowColor) onChange({ ...value, glowColor });
  }, [value, onChange]);
  if (tab === "colour") return <ColourGroup value={value} onChange={onChange} />;
  if (tab === "texture") return <TextureGroup value={value} onChange={onChange} />;
  return (
    <Group label="Display" current={glowName(value.glowColor)}>
      {(id) => <AvatarOptionGrid labelledBy={id} value={value.glowColor} options={options} columns={5} zoom={1.5} focus={faceFocus(value.type)} onPick={pick} />}
    </Group>
  );
}

function PlushPanel({ tab, value, onChange }: { tab: AvatarCustomizeTab; value: PlushAvatarConfig; onChange(next: BotAvatarConfig): void }) {
  if (tab === "colour") return <ColourGroup value={value} onChange={onChange} />;
  if (tab === "texture") return <TextureGroup value={value} onChange={onChange} />;
  if (tab === "eyes") return <EyesGroups value={value} onChange={onChange} />;
  if (tab === "extras") return <ExtrasGroups value={value} onChange={onChange} />;
  return <GlassesGroups value={value} onChange={onChange} />;
}

function EyesGroups({ value, onChange }: { value: PlushAvatarConfig; onChange(next: BotAvatarConfig): void }) {
  const focus = faceFocus(value.type);
  const eyes = useMemo<AvatarOption[]>(
    () => EYE_SHAPES.map((eyeShape) => ({ value: eyeShape, label: `${EYE_NAMES[eyeShape]} eyes`, avatar: { ...value, eyeShape } })),
    [value],
  );
  const cheeks = useMemo<AvatarOption[]>(
    () => [
      { value: "blush", label: "Blush", avatar: { ...value, blush: true } },
      { value: "plain", label: "Plain cheeks", avatar: { ...value, blush: false } },
    ],
    [value],
  );
  const pickEyes = useCallback((next: string) => {
    const eyeShape = find(EYE_SHAPES, next);
    if (eyeShape && eyeShape !== value.eyeShape) onChange({ ...value, eyeShape });
  }, [value, onChange]);
  const pickCheeks = useCallback((next: string) => {
    const blush = next === "blush";
    if (blush !== value.blush) onChange({ ...value, blush });
  }, [value, onChange]);
  return (
    <>
      <Group label="Eyes" current={EYE_NAMES[value.eyeShape]}>
        {(id) => <AvatarOptionGrid labelledBy={id} value={value.eyeShape} options={eyes} columns={4} zoom={2.1} focus={focus} onPick={pickEyes} />}
      </Group>
      {hasCheeks(value.type) && (
        <Group label="Cheeks" current={value.blush ? "Blush" : "Plain"}>
          {(id) => <AvatarOptionGrid labelledBy={id} value={value.blush ? "blush" : "plain"} options={cheeks} columns={4} zoom={1.8} focus={focus} onPick={pickCheeks} />}
        </Group>
      )}
    </>
  );
}

function ExtrasGroups({ value, onChange }: { value: PlushAvatarConfig; onChange(next: BotAvatarConfig): void }) {
  const options = useMemo<AvatarOption[]>(
    () => HATS.map((hat) => ({ value: hat, label: hat === "none" ? "No extra" : HAT_NAMES[hat], avatar: avatarWithHat(value, hat) })),
    [value],
  );
  const pick = useCallback((next: string) => {
    const hat = find(HATS, next);
    if (hat && hat !== value.hat) onChange(avatarWithHat(value, hat));
  }, [value, onChange]);
  const swatchId = useId();
  const off = value.hat === "none";
  return (
    <>
      <Group label="Extra" current={HAT_NAMES[value.hat]}>
        {(id) => <AvatarOptionGrid labelledBy={id} value={value.hat} options={options} columns={5} onPick={pick} />}
      </Group>
      <div className="mt-4">
        <GroupHeading id={swatchId} label="Extra colour" current={off ? "" : accentName(value.accessory)} />
        <SwatchRow
          labelledBy={swatchId}
          colors={ACCENT_COLORS}
          value={off ? null : value.accessory}
          name={accentName}
          disabled={off}
          onPick={(accessory) => onChange({ ...value, accessory })}
        />
      </div>
    </>
  );
}

function GlassesGroups({ value, onChange }: { value: PlushAvatarConfig; onChange(next: BotAvatarConfig): void }) {
  const options = useMemo<AvatarOption[]>(
    () => GLASSES.map((glasses) => ({
      value: glasses,
      label: glasses === "none" ? "No glasses" : `${GLASSES_NAMES[glasses]} glasses`,
      avatar: avatarWithGlasses(value, glasses),
    })),
    [value],
  );
  const pick = useCallback((next: string) => {
    const glasses = find(GLASSES, next);
    if (glasses && glasses !== value.glasses) onChange(avatarWithGlasses(value, glasses));
  }, [value, onChange]);
  const swatchId = useId();
  const off = value.glasses === "none";
  return (
    <>
      <Group label="Glasses" current={GLASSES_NAMES[value.glasses]}>
        {(id) => <AvatarOptionGrid labelledBy={id} value={value.glasses} options={options} columns={6} zoom={2} focus={faceFocus(value.type)} onPick={pick} />}
      </Group>
      <div className="mt-4">
        <GroupHeading id={swatchId} label="Frame colour" current={off ? "" : accentName(value.frame)} />
        <SwatchRow
          labelledBy={swatchId}
          colors={ACCENT_COLORS}
          value={off ? null : value.frame}
          name={accentName}
          disabled={off}
          onPick={(frame) => onChange({ ...value, frame })}
        />
      </div>
    </>
  );
}
