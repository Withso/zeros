import React from "react";
import { RotateCcw } from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { ChoiceChip, ChoiceGroup, ChoiceSwatch, ChoiceTile } from "@/renderer/shared/ui/primitives/choice-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/renderer/shared/ui/primitives/select";
import { Slider } from "@/renderer/shared/ui/primitives/slider";
import { Tabs, TabsList, TabsTrigger } from "@/renderer/shared/ui/primitives/tabs";
import { codeThemesForVariant } from "../../shared/theme/code-themes";
import { hslCss, oklchToRgb } from "../../shared/theme/color-math";
import { CHAT_WIDTH_OPTIONS, type ChatWidth, type ThemeMode, type ThemeVariant } from "../../shared/theme/prefs";
import { useAppearance, useColorTheme } from "../../shared/theme/provider";
import { flushColorThemeSave, saveColorTheme } from "../../shared/theme/store";
import type { ThemeColorInput } from "../../shared/theme/theme-generator";
import {
  ACCENT_SWATCHES,
  THEME_PRESETS,
  contrastLabel,
  matchPreset,
  presetInput,
} from "../../shared/theme/theme-presets";
import { isDefaultPalette } from "../../shared/theme/theme-schema";
import { useThemeVariant } from "../../shared/theme/use-theme-variant";
import { CodeFontPicker } from "./code-font-picker";
import { CodeThemePreview } from "./code-theme-preview";
import { APP_ZOOM_PERCENT, useAppZoom } from "./app-zoom";
import { SettingsGroup, SettingsList, SettingsRow, SettingsSection } from "./settings-ui";

type Generator = typeof import("../../shared/theme/theme-generator");

/** The generator draws the tiles; it is the store's lazy chunk, so the page
 *  shows plain tiles for the moment it takes to load. */
function useGenerator(): Generator | null {
  const [generator, setGenerator] = React.useState<Generator | null>(null);
  React.useEffect(() => {
    let live = true;
    void import("../../shared/theme/theme-generator").then((g) => {
      if (live) setGenerator(g);
    });
    return () => {
      live = false;
    };
  }, []);
  return generator;
}

const MINI_TOKENS = ["nav-bg", "bg1", "border1", "fg1", "fg3", "accent"] as const;
type MiniColors = Record<(typeof MINI_TOKENS)[number], string>;

function useMiniColors(generator: Generator | null, input: ThemeColorInput, variant: ThemeVariant): MiniColors | null {
  const { base, accent, contrast } = input;
  return React.useMemo(
    () => (generator ? generator.previewColors({ base, accent, contrast }, variant, MINI_TOKENS) : null),
    [generator, base, accent, contrast, variant],
  );
}

/** Each accent as the generator really paints it under this theme, which
 *  can differ from the pick (a light orange on Light is darkened). */
function useSwatchColors(generator: Generator | null, theme: ThemeColorInput, variant: ThemeVariant) {
  const { base, contrast } = theme;
  return React.useMemo(() => {
    if (!generator) return null;
    return Object.fromEntries(
      ACCENT_SWATCHES.map((s) => [s.hex, generator.previewColors({ base, accent: s.hex, contrast }, variant, ["accent"]).accent]),
    ) as Record<string, string>;
  }, [generator, base, contrast, variant]);
}

/** A small picture of the app under a theme: sidebar lines, a pane and an
 *  accent button. Without colours it is the current surface. */
function MiniWindow({ colors }: { colors: MiniColors | null }) {
  const paint = (color: string | undefined): React.CSSProperties | undefined => (color ? { background: color } : undefined);
  const pane: React.CSSProperties | undefined = colors ? { background: colors.bg1, borderColor: colors.border1 } : undefined;
  return (
    <span className="bg-bg2 absolute inset-0 flex gap-1 py-1.5 pr-1.5" style={paint(colors?.["nav-bg"])}>
      <span className="flex w-3/10 flex-col gap-1 px-1.5 pt-1.5">
        {SIDEBAR_LINES.map((width, i) => (
          <span key={width} className={cn("bg-fg3 block h-1 rounded-full", width, i === 0 ? "opacity-55" : "opacity-35")}
            style={paint(colors?.fg3)} />
        ))}
      </span>
      <span className="bg-bg1 border-border1 flex flex-1 flex-col gap-1 rounded-md border p-1.5" style={pane}>
        <span className="bg-fg1 block h-1 w-3/5 rounded-full opacity-75" style={paint(colors?.fg1)} />
        <span className="bg-fg3 block h-1 w-5/6 rounded-full opacity-55" style={paint(colors?.fg3)} />
        <span className="bg-fg3 block h-1 w-7/10 rounded-full opacity-55" style={paint(colors?.fg3)} />
        <span className="bg-accent mt-auto ml-auto block h-2 w-5 rounded-sm" style={paint(colors?.accent)} />
      </span>
    </span>
  );
}

const SIDEBAR_LINES = ["w-4/5", "w-3/5", "w-7/10", "w-1/2"];

/** System shows Dark over the right half of Light, on a slant. */
const SYSTEM_SPLIT: React.CSSProperties = { clipPath: "polygon(55% 0, 100% 0, 100% 100%, 45% 100%)" };

const MODE_OPTIONS: Array<{ value: ThemeMode; label: string }> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

function ModeTiles({ generator, theme }: { generator: Generator | null; theme: ThemeColorInput }) {
  const { prefs, setPrefs } = useAppearance();
  const light = useMiniColors(generator, theme, "light");
  const dark = useMiniColors(generator, theme, "dark");
  return (
    <ChoiceGroup aria-label="Mode" value={prefs.mode} onValueChange={(v) => setPrefs({ mode: v as ThemeMode })}
      orientation="horizontal" className="gap-3">
      {MODE_OPTIONS.map((opt) => (
        <ChoiceTile key={opt.value} value={opt.value} label={opt.label} className="items-center"
          previewClassName="h-16 w-26">
          {opt.value === "system" ? (
            <>
              <MiniWindow colors={light} />
              <span className="absolute inset-0" style={SYSTEM_SPLIT}>
                <MiniWindow colors={dark} />
              </span>
            </>
          ) : (
            <MiniWindow colors={opt.value === "light" ? light : dark} />
          )}
        </ChoiceTile>
      ))}
    </ChoiceGroup>
  );
}

/** The default look for the Custom tile until one has been made. */
const STARTER_CUSTOM: ThemeColorInput = { base: { hue: 285, intensity: 70 }, accent: "auto", contrast: 0.5 };

function PresetTile({ generator, value, label, tag, input, variant }: {
  generator: Generator | null;
  value: string;
  label: string;
  tag?: string;
  input: ThemeColorInput;
  variant: ThemeVariant;
}) {
  const colors = useMiniColors(generator, input, variant);
  return (
    <ChoiceTile value={value} label={label} tag={tag} previewClassName="h-18 w-full">
      <MiniWindow colors={colors} />
    </ChoiceTile>
  );
}

/** Track pictures, built from OKLCH at runtime so they show the hues the
 *  generator works in. */
const hueColor = (hue: number, chroma = 0.13) => hslCss(oklchToRgb({ l: 0.72, c: chroma, h: hue }));
const HUE_TRACK = `linear-gradient(to right, ${Array.from({ length: 13 }, (_, i) => hueColor(i * 30)).join(", ")})`;
const intensityTrack = (hue: number) => `linear-gradient(to right, ${hueColor(hue, 0)}, ${hueColor(hue)})`;

const VALUE_CLS = "text-fg2 w-14 shrink-0 text-right text-xs leading-4.5 tabular-nums";
const SLIDER_CLS = "w-48";

/** Applied on release: zooming while dragging would move the slider under the pointer. */
function ZoomRow() {
  const [zoom, setZoom] = useAppZoom();
  const [draft, setDraft] = React.useState<number | null>(null);
  if (zoom === null) return null;
  const shown = draft ?? zoom;
  return (
    <SettingsRow label="Zoom" hint="Kept after restart.">
      <Slider className={SLIDER_CLS} label="Zoom" {...APP_ZOOM_PERCENT} value={[shown]} marks={[100]} valueText={`${shown}%`}
        onValueChange={([value]) => setDraft(value!)}
        onValueCommit={([value]) => { setDraft(null); setZoom(value!); }} />
      <span className={VALUE_CLS}>{shown}%</span>
    </SettingsRow>
  );
}

export function AppearancePanel() {
  const { prefs, setPrefs } = useAppearance();
  const variant = useThemeVariant();
  const codeThemes = codeThemesForVariant(variant);
  const generator = useGenerator();
  const state = useColorTheme();
  const theme = state.theme;
  const preset = matchPreset(theme);
  const custom = state.custom ?? STARTER_CUSTOM;

  // Every change is shown and cached as it happens, so a drag repaints the
  // app live; the store saves once the drag ends (onValueCommit) or pauses.
  const save = (next: ThemeColorInput) =>
    void saveColorTheme(next, matchPreset(next) ? {} : { custom: next });
  const setBase = (patch: Partial<ThemeColorInput["base"]>) => save({ ...theme, base: { ...theme.base, ...patch } });

  const accentMoved = theme.accent !== "auto" && state.adjusted.includes("accent");
  // Pictures trail a drag by a frame or two so the sliders stay smooth.
  const pictured = React.useDeferredValue(theme);
  const swatchColors = useSwatchColors(generator, pictured, variant);

  return (
    <div className="flex flex-col gap-8">
      <SettingsGroup>
        <SettingsRow label="Mode" hint="System follows macOS.">
          <ModeTiles generator={generator} theme={pictured} />
        </SettingsRow>
      </SettingsGroup>

      <SettingsSection
        title="Theme"
        action={
          isDefaultPalette(theme) ? null : (
            <Button variant="ghost" size="compact" onClick={() => void saveColorTheme(null)}>
              <RotateCcw aria-hidden />
              Reset to Zeros
            </Button>
          )
        }
      >
        <SettingsList>
          <div>
          <ChoiceGroup
            aria-label="Theme"
            value={preset?.id ?? "custom"}
            onValueChange={(id) => {
              const picked = THEME_PRESETS.find((p) => p.id === id);
              save(picked ? { ...presetInput(picked), contrast: theme.contrast } : custom);
            }}
            className="grid grid-cols-4 gap-3 py-1.5"
          >
            {THEME_PRESETS.map((p, i) => (
              <PresetTile key={p.id} generator={generator} value={p.id} label={p.name} tag={i === 0 ? "Default" : undefined}
                input={{ ...presetInput(p), contrast: theme.contrast }} variant={variant} />
            ))}
            <PresetTile generator={generator} value="custom" label="Custom" input={preset ? custom : pictured} variant={variant} />
          </ChoiceGroup>
          </div>
          <SettingsRow label="Hue" hint="Tints surfaces once Intensity is above 0.">
            <Slider className={SLIDER_CLS} label="Hue" min={0} max={360} step={1} value={[theme.base.hue]}
              trackBackground={HUE_TRACK} valueText={`${theme.base.hue} degrees`}
              onValueChange={([hue]) => setBase({ hue: hue % 360 })} onValueCommit={flushColorThemeSave} />
            <span className={VALUE_CLS}>{theme.base.hue}°</span>
          </SettingsRow>
          <SettingsRow label="Intensity">
            <Slider className={SLIDER_CLS} label="Intensity" min={0} max={100} step={1} value={[theme.base.intensity]}
              trackBackground={intensityTrack(theme.base.hue)} onValueChange={([intensity]) => setBase({ intensity })}
              onValueCommit={flushColorThemeSave} />
            <span className={VALUE_CLS}>{theme.base.intensity}</span>
          </SettingsRow>
          <div className="flex flex-col">
            <SettingsRow label="Accent" hint={theme.accent === "auto" ? "Auto follows the hue." : "Links, switches and focus rings."}>
              <ChoiceGroup aria-label="Accent" value={theme.accent} orientation="horizontal" className="items-center gap-1.5"
                onValueChange={(accent) => save({ ...theme, accent: accent as ThemeColorInput["accent"] })}>
                <ChoiceChip value="auto" dot={theme.accent === "auto" ? "var(--accent)" : undefined} className="mr-1">Auto</ChoiceChip>
                {ACCENT_SWATCHES.map((s) => (
                  <ChoiceSwatch key={s.hex} value={s.hex} label={s.label} color={swatchColors?.[s.hex] ?? s.hex} />
                ))}
              </ChoiceGroup>
            </SettingsRow>
            {accentMoved && (
              <p role="status" className="bg-bg2 text-fg2 m-0 mb-1 flex items-center gap-2 rounded-md px-3 py-2 text-3xxs leading-4">
                <span aria-hidden className="bg-accent size-2.5 shrink-0 rounded-full" />
                Adjusted to stay readable and clear of status colours.
              </p>
            )}
          </div>
          <SettingsRow label="Contrast" hint="Text never drops below the default.">
            <Slider className={SLIDER_CLS} label="Contrast" min={0} max={100} step={5} value={[Math.round(theme.contrast * 100)]}
              marks={[50]} valueText={contrastLabel(theme.contrast)}
              onValueChange={([c]) => save({ ...theme, contrast: c / 100 })} onValueCommit={flushColorThemeSave} />
            <span className={VALUE_CLS}>{contrastLabel(theme.contrast)}</span>
          </SettingsRow>
          <ZoomRow />
        </SettingsList>
      </SettingsSection>

      <SettingsGroup title="Chat">
        <SettingsRow label="Chat width" hint="How wide chats grow in a wide pane.">
          <Tabs value={prefs.chatWidth} onValueChange={(v) => setPrefs({ chatWidth: v as ChatWidth })}>
            <TabsList aria-label="Chat width">
              {CHAT_WIDTH_OPTIONS.map((opt) => (
                <TabsTrigger key={opt.value} value={opt.value}>{opt.label}</TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Code">
        <SettingsRow label="Code theme" hint="Code, diffs and the terminal.">
          <Select value={prefs.codeTheme} onValueChange={(v) => setPrefs({ codeTheme: v })}>
            <SelectTrigger width="fixed" aria-label="Code theme">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {codeThemes.map((opt) => (
                <SelectItem key={opt.id} value={opt.id}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        <CodeFontPicker />
        <div>
          <CodeThemePreview />
        </div>
      </SettingsGroup>
    </div>
  );
}
