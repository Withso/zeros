// ──────────────────────────────────────────────────────────
// Feature flags — channel-gated (dev | alpha | stable)
// ──────────────────────────────────────────────────────────
//
// The RENDERER's view of the release channel plus a tiny flag registry. The
// channel is baked at BUILD time into the bundle (VITE_ZEROS_CHANNEL, injected
// by the release workflows); under `pnpm dev` it is unset and treated as "dev".
//
// Why channel-gated flags at all: Alpha and Production build from the SAME `main`
// (Production is a promotion of a proven Alpha commit), so you can NOT keep an
// unfinished feature out of Production by "not merging it". Gate it instead —
// ON in dev + alpha, OFF in stable — and flip stable on once it's proven.
//
// The MAIN + ENGINE processes have their own resolver (apps/desktop/src/engine/runtime.ts
// `channel()`, keyed off process.env.ZEROS_CHANNEL). Keep the two conceptually
// in sync; this module is purely for gating renderer UI.

import { CLOUD_WORKSPACE_CHANNELS } from "../../../shared/cloud-workspace-channel";

/** Keep in lockstep with apps/desktop/src/engine/runtime.ts's CHANNELS. Duplicated (not
 *  imported) because this module is renderer-only and must stay free of any
 *  process.env read; the engine module is the authority for main + engine. */
export const CHANNELS = ["dev", "alpha", "stable"] as const;

export type Channel = (typeof CHANNELS)[number];

function isChannel(v: unknown): v is Channel {
  return (CHANNELS as readonly unknown[]).includes(v);
}

/** This build's channel. Build-time constant in packaged apps; "dev" under
 *  `pnpm dev` (VITE_ZEROS_CHANNEL unset → import.meta.env.DEV is true). */
export const CHANNEL: Channel = (() => {
  const c = import.meta.env.VITE_ZEROS_CHANNEL;
  if (isChannel(c)) return c;
  return import.meta.env.DEV ? "dev" : "stable";
})();

/** True in the Alpha channel — the build cut from every merge to main. */
export const isAlphaChannel: boolean = CHANNEL === "alpha";

/** True in any PRE-RELEASE channel (dev, alpha) — i.e. not Production.
 *  Prefer this over `!== "stable"` so adding a future channel can't accidentally
 *  opt Production into something. */
export const isPreReleaseChannel: boolean = CHANNEL !== "stable";

/**
 * Feature → the set of channels where it is ON.
 *
 * Promotion ladder:
 *   `["dev", "alpha"]`            lands in main, dogfooded in Alpha
 *   `+ "stable"`                  shipped to everyone
 * Delete the entry once the feature is permanent and unconditional.
 *
 * A feature NOT listed here is OFF in every channel — a fail-safe so a typo or a
 * forgotten registration can never silently ship to Production.
 */
const FEATURE_CHANNELS: Record<string, readonly Channel[]> = {
  "cloud-workspaces": CLOUD_WORKSPACE_CHANNELS,
  "unified-workspaces": ["dev", "alpha"],
  "customize-redesign": ["dev", "alpha"],
};

/** A UI-smoke harness page can pin a flag off (`?feature-off=<name>`) so the
 * stable path stays covered while dev runs the new one. Only `--mode ui-smoke`
 * honours it; built channels and tests always get false. */
export function smokeFeatureOff(
  feature: string,
  mode: string = import.meta.env.MODE,
  search: string | null = typeof location === "undefined" ? null : location.search,
): boolean {
  return mode === "ui-smoke" && search !== null &&
    new URLSearchParams(search).getAll("feature-off").includes(feature);
}

/** Whether `feature` is enabled in this build's channel. Unregistered → false. */
export function isFeatureEnabled(feature: string): boolean {
  if (smokeFeatureOff(feature)) return false;
  const channels = FEATURE_CHANNELS[feature];
  return channels ? channels.includes(CHANNEL) : false;
}
