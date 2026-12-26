// ──────────────────────────────────────────────────────────
// Zeros desktop renderer — entry point (Electron + Vite browser development)
// ──────────────────────────────────────────────────────────
//
// This is loaded by index.html, which Electron opens in app mode
// and which Vite serves in `pnpm dev` for
// browser-based iteration. One entry, one layout.
// ──────────────────────────────────────────────────────────

import { createRoot } from "react-dom/client";
import "../../../../styles/zeros-tokens.css";
import "../../../../styles/semantic-tokens.css";
import "../../../../styles/globals.css";
import "./shared/ui/focus-navigation";
import { AppShell } from "./app-shell";
import { ErrorBoundary } from "./shared/ui/error-boundary";
import { dismissStartupLoader } from "./shared/ui/startup-loader";
import { initRendererLogCapture } from "./platform/observability/logging/renderer-log";
import { bootTimeline } from "./platform/observability/boot-timeline";
import { onActiveBridgeConnected } from "./platform/bridge/active-bridge";
import { applyBootLayoutVars } from "./shell/boot-layout-vars";
import { installResizeGestureFreeze } from "./shell/resize-gesture-freeze";
import { installTrafficLightReserve } from "./shell/traffic-light-reserve";
import { installRendererMemoryReports } from "./shell/renderer-memory-report";
import { installExternalLinkRouter } from "./platform/external-links";
import { isMacPlatform } from "./platform/mac";
import { isElectron } from "./platform/runtime";
import { loadShortcuts } from "./state/shortcuts";
import { localTranscriptPerformance } from "./features/agent/local-transcript-performance";
import { getTranscriptBenchmarkNavigationState } from "./state/workspace-store";

if (window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ === true) {
  localTranscriptPerformance.markRendererBoot();
  const benchmarkWindow = window as Window & {
    __ZEROS_TRANSCRIPT_BENCHMARK_NAVIGATION__?: typeof getTranscriptBenchmarkNavigationState;
  };
  benchmarkWindow.__ZEROS_TRANSCRIPT_BENCHMARK_NAVIGATION__ = getTranscriptBenchmarkNavigationState;
}

// Structured log capture FIRST — everything the renderer logs from here on
// (React warnings, bridge chatter, agent lifecycle) lands in the shared
// app.jsonl store that feedback submissions can attach. No-op outside Electron.
initRendererLogCapture();
// Launch milestone (platform/observability/boot-timeline.ts); reconnects are ignored.
onActiveBridgeConnected(() => bootTimeline.mark("engine-connected"));

// Persisted panel sizes must be on <html> BEFORE the first render, or the
// first style resolution uses the CSS fallbacks and the columns visibly
// resize into place on launch. See apps/desktop/src/renderer/shell/boot-layout-vars.ts.
applyBootLayoutVars();

// While a seam drag is active, pin hidden retained layers + iframes at their
// pre-gesture size so per-frame layout is bounded to the visible surfaces.
// One installation covers every seam via the shared continuous-resize signal.
installResizeGestureFreeze();
installTrafficLightReserve();
// A12: answers main's renderer working-set step requests with counts only.
installRendererMemoryReports();
// The app's web links open in the person's browser through the shell command;
// main opens nothing a window.open asks for (platform/external-links.ts).
if (isElectron()) installExternalLinkRouter({ target: window, mac: isMacPlatform() });
// The standard shortcuts are on until the person's own are read.
void loadShortcuts().catch((error) => console.warn("[shortcuts] could not be read", error));

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("#root element missing from index.html");
}

// Guard: refuse to mount when this document is loaded inside an
// iframe (window.parent !== window). The Mac app's workbench browser
// uses an <iframe>; iframes don't receive the Electron preload, so a
// Zeros copy loaded inside one would lack `window.__ZEROS_NATIVE__`
// and fire the "Native runtime not detected" toast immediately. It
// would also spawn a duplicate WebSocket bridge, session provider,
// and toast layer — invisible to the user but consuming resources
// and racing the parent for engine state. The most common way to hit
// this is the user typing the Vite dev URL (or any URL that resolves
// to it via the omnibox shorthand) into the in-app browser. Render
// a small notice instead so the cause is unambiguous.
if (window.parent !== window) {
  // AuthGate never mounts on this terminal branch. Reveal the embedded-browser
  // notice in the same commit instead of leaving the startup logo over it.
  dismissStartupLoader();
  // Plain innerHTML (not React) because this fires before mounting
  // anything else — keep the path dependency-free. Token CSS is
  // already imported above so semantic classes resolve correctly.
  rootEl.innerHTML = `
    <div class="flex h-screen flex-col items-center justify-center gap-2 bg-bg1 p-6 text-center text-fg1">
      <div class="text-sm font-medium">
        Zeros can't run inside an embedded browser.
      </div>
      <div class="max-w-sm text-xs text-fg3">
        Open Zeros from its Dock icon or main window. Loading the
        dev URL into the workbench browser tab spawns a duplicate
        copy without the native runtime.
      </div>
    </div>
  `;
} else {
  // Wrap the whole app in an error boundary. A runtime throw anywhere
  // in the tree (a half-applied HMR update, a null-deref in a renderer,
  // a bad module after a dependency change) otherwise unmounts React
  // entirely and leaves #root empty — an indistinguishable-from-dead
  // black window. The boundary replaces that void with a recoverable
  // error surface instead.
  //
  // Desktop/Electron is the only target now (the web app + relay were removed).
  // AppShell gates login internally (email-OTP / OAuth).
  const Root = AppShell;
  createRoot(rootEl).render(
    <ErrorBoundary>
      <Root />
    </ErrorBoundary>,
  );
}
