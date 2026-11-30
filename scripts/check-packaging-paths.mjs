#!/usr/bin/env node
// ──────────────────────────────────────────────────────────
// check-packaging-paths — package inputs and updater assets must stay complete
// ──────────────────────────────────────────────────────────
//
// electron-builder does NOT fail when an `extraResources` `from:` matches zero
// files — the filter just yields nothing → a packaged .app that boots into a
// broken engine/PTY/Cursor with no compile error. This statically confirms every
// on-disk SOURCE path electron-builder.yml points at exists, and that the engine
// sidecar's `from:` name byte-matches what `build:sidecar` actually outputs (a
// rename desyncs them silently). `check:cursor-asar` validates the require()
// CLOSURE but never that the host files themselves exist.
//
// The release workflow checks below also prevent generated macOS differential
// blockmaps and channel feeds from being dropped between packaging and the
// GitHub Release that serves them. A missing blockmap does not break updates,
// but silently forces every client to download the complete zip; a missing feed
// means no client ever learns an update exists.
//
// Run: `pnpm check:packaging-paths`. Exit 0 = all invariants hold, 1 = a missing/
// renamed package input or updater asset.
// ──────────────────────────────────────────────────────────

import { readFileSync, existsSync, statSync } from "node:fs";

const yml = readFileSync("electron-builder.yml", "utf8");
const stableReleaseWorkflow = readFileSync(
  ".github/workflows/release.yml",
  "utf8",
);
// release.yml publishes Production to the rolling `rc` candidate; this workflow
// promotes the same files to the Latest release the ordinary updater reads.
const stablePromoteWorkflow = readFileSync(
  ".github/workflows/release-promote.yml",
  "utf8",
);
// The PRE-RELEASE channel workflow: Alpha (every merge to main).
// Alpha gates its writers on explicit CI readiness. Adding a channel
// workflow without adding it here would ship a channel whose differential-update
// blockmap is silently dropped: updates still work, but every client downloads the
// full ~800 MB zip instead of a delta.
const channelReleaseWorkflows = [
  ["alpha release workflow", ".github/workflows/release-alpha.yml"],
].map(([label, file]) => {
  const parent = readFileSync(file, "utf8");
  const publication = file.endsWith("release-alpha.yml") ? readFileSync(".github/workflows/alpha-publication.yml", "utf8") : parent;
  return { label, file, parent, publication, text: publication === parent ? parent : `${parent}\n${publication}` };
});
const unquote = (s) => s.trim().replace(/^["']|["']$/g, "");

// The engine binary is BUILT at pack time (gitignored) — don't fs-stat it; assert
// its `from:` name matches build-sidecar's output for arm64. Keep in sync with
// scripts/build-sidecar.mjs (zeros-engine-<rustTriple>, arm64 → aarch64-apple-darwin).
const ENGINE_BINARY = "binaries/zeros-engine-aarch64-apple-darwin";

// The Claude Code runtime is staged at pack time too (gitignored). Keep in sync
// with scripts/stage-claude-cli.mjs's STAGED_BINARY / STAGED_VERSION_FILE.
const CLAUDE_STAGED = ["binaries/claude", "binaries/claude-cli-version.txt"];
const CODEX_STAGED = [
  "binaries/codex-runtime",
  "binaries/codex-cli-version.txt",
];
const RIPGREP_STAGED = ["binaries/rg"];
const NOTIFICATION_PERMISSION_ADDON = "binaries/notification-permission.node";
// The Cua computer-use driver is staged at pack time by
// scripts/stage-cua-driver.mjs (downloaded + signature-verified, gitignored).
const CUA_STAGED = ["binaries/cua-driver"];
// AXe (iOS Simulator view and input) is staged at pack time by
// scripts/stage-axe.mjs (downloaded + signature-verified, gitignored).
const AXE_STAGED = ["binaries/axe"];
const HOST_PROCESS_SUPERVISOR =
  "apps/desktop/src/engine/agents/containment/host-process-supervisor.mjs";
const LEGAL_RESOURCES = [
  "LICENSE",
  "THIRD-PARTY-NOTICES.md",
  "THIRD-PARTY-LICENSES.txt",
  "third_party",
];
const beforePackSource = readFileSync(
  "scripts/electron-before-pack.cjs",
  "utf8",
);
const ripgrepStageSource = readFileSync("scripts/stage-ripgrep.mjs", "utf8");
const cuaStageSource = readFileSync("scripts/stage-cua-driver.mjs", "utf8");
const axeStageSource = readFileSync("scripts/stage-axe.mjs", "utf8");
const sidecarSource = readFileSync("apps/desktop/electron/sidecar.ts", "utf8");

const froms = [...yml.matchAll(/^\s*-?\s*from:\s*(.+)$/gm)].map((m) =>
  unquote(m[1]),
);
const beforePack = (yml.match(/^beforePack:\s*(.+)$/m) || [])[1];
const afterPack = (yml.match(/^afterPack:\s*(.+)$/m) || [])[1];
const icon = (yml.match(/^\s*icon:\s*(.+)$/m) || [])[1];
// Hardened-runtime signing needs the entitlements plist(s) to exist; a wrong
// path here doesn't fail until the signed pack step in release.yml.
const entitlements = [
  ...yml.matchAll(/^\s*entitlements(?:Inherit)?:\s*(.+)$/gm),
].map((m) => unquote(m[1]));

const errs = [];

const countOccurrences = (source, token) => source.split(token).length - 1;
const requireWorkflowToken = (workflow, label, token, minimum = 1) => {
  const count = countOccurrences(workflow, token);
  if (count < minimum) {
    errs.push(
      `${label} must contain ${JSON.stringify(token)} at least ${minimum} time(s); found ${count}`,
    );
  }
};

// electron-builder emits these alongside the macOS zip. They must survive every
// handoff: build artifact → GitHub Release, which IS the update origin now that
// the repo is public (apps/desktop/electron/updater.ts UPDATER_FEED_BY_CHANNEL).
requireWorkflowToken(
  stableReleaseWorkflow,
  "stable release workflow",
  "release/Zeros-*-arm64-mac.zip.blockmap",
);
// Twice: the emit assertion, and the candidate upload list; once more in the
// promotion's `gh release create`. Dropping any leaves differential updates
// fetching a blockmap that 404s, which silently degrades every update to a full
// ~180 MB download.
requireWorkflowToken(
  stableReleaseWorkflow,
  "stable release workflow",
  '"release/Zeros-${VERSION}-arm64-mac.zip.blockmap"',
  2,
);
requireWorkflowToken(
  stablePromoteWorkflow,
  "stable promote workflow",
  '"release/Zeros-${VERSION}-arm64-mac.zip.blockmap"',
);
// The candidate feed must be ON the rc release, or an opted-in app's
// /releases/download/rc/rc-mac.yml 404s and it stays on Latest
// (apps/desktop/electron/release-candidates.ts). Promotion downloads it back.
requireWorkflowToken(
  stableReleaseWorkflow,
  "stable release workflow",
  '"release/rc-mac.yml"',
  2,
);
requireWorkflowToken(stablePromoteWorkflow, "stable promote workflow", '"rc-mac.yml"');
// The Latest feed must be ON the promoted release, or
// /releases/latest/download/latest-mac.yml 404s and no installed app ever learns
// a new version exists.
requireWorkflowToken(
  stablePromoteWorkflow,
  "stable promote workflow",
  '"release/latest-mac.yml"',
  2,
);
// The constant-named dmg the website Download button points at
// (apps/marketing/src/lib/site.ts DOWNLOAD_URL).
requireWorkflowToken(
  stablePromoteWorkflow,
  "stable promote workflow",
  '"release/Zeros-arm64.dmg"',
  2,
);
// Without the packaged app's minimum macOS in the feed, a Mac below it installs
// an update that cannot launch (scripts/stamp-update-feed-minimum-os.mjs).
requireWorkflowToken(
  stableReleaseWorkflow,
  "stable release workflow",
  "node scripts/stamp-update-feed-minimum-os.mjs --feed release/latest-mac.yml",
);
for (const { label, text, file, parent, publication } of channelReleaseWorkflows) {
  // `alpha` — the rolling release tag AND the artifact basename. They
  // must agree, or the feed references assets that were never uploaded.
  const ch = /release-(\w+)\.yml$/.exec(file)?.[1];
  requireWorkflowToken(text, label, 'ZIP_BLOCKMAP="${ZIP}.blockmap"');
  // Both `gh release` paths — the edit-existing branch and the create branch.
  // The zip and its blockmap ARE the update payload; without them the feed
  // points at nothing.
  requireWorkflowToken(
    text,
    label,
    '"$DMG" "$ZIP" "$ZIP_BLOCKMAP" "$LATEST_DMG"',
    2,
  );
  // The channel's own feed file, at EVERY hand-off: the emit guard, its error
  // message, and both `gh release` upload lists — 4 references. Asserting the
  // COUNT (not just presence) means a single hand-off silently dropping to
  // latest-mac.yml still fails; verified by swapping one line, which a min-1
  // check waved through.
  //
  // This is the #198 guard: that incident removed a channel's uploads while the
  // app kept polling its feed, producing a stale feed and a false "You're up to
  // date!". Since the rolling prerelease is now BOTH the manual-install source
  // and the update origin, these four references are the whole chain.
  requireWorkflowToken(text, label, `release/${ch}-mac.yml`, 4);
  requireWorkflowToken(parent, label, `node scripts/stamp-update-feed-minimum-os.mjs --feed release/${ch}-mac.yml`);
  // The rolling tag the updater's base URL points at
  // (/releases/download/<ch>/). If the workflow ever published under a
  // versioned tag instead, every installed client would 404 forever.
  requireWorkflowToken(text, label, `"${ch}"`);
  // And the job env must pin the channel, or electron-builder-run applies the
  // WRONG appId/feed overrides (or stable's, which are none at all).
  requireWorkflowToken(text, label, `ZEROS_CHANNEL: ${ch}`);
  if (ch === "alpha") {
    // These job/step identities are read by the publication baseline client.
    // A green supersession skips the one callable transaction, including hosted services.
    requireWorkflowToken(text, label, "name: Publish Alpha feed");
    requireWorkflowToken(text, label, 'name: Publish rolling "alpha" prerelease');
    requireWorkflowToken(parent, label, "ready: ${{ steps.barrier.outputs.ready }}");
    requireWorkflowToken(parent, label, "if: github.event.repository.fork == false && needs.ci.outputs.ready == 'true'");
    requireWorkflowToken(parent, label, "uses: ./.github/workflows/alpha-publication.yml");
    requireWorkflowToken(parent, label, "needs: [ci, metadata]");
    requireWorkflowToken(parent, label, "group: release-alpha");
    requireWorkflowToken(parent, label, "cancel-in-progress: false");
    requireWorkflowToken(publication, label, "workflow_call:");
    requireWorkflowToken(publication, label, "needs: entry");
    requireWorkflowToken(publication, label, "needs: [entry, hosted]");
    requireWorkflowToken(parent, label, "ZEROS_ALPHA_CI_FAST_PATH: ${{ vars.ZEROS_ALPHA_CI_FAST_PATH }}");
    requireWorkflowToken(parent, label, "ZEROS_ALPHA_FORWARD_ONLY: ${{ vars.ZEROS_ALPHA_FORWARD_ONLY }}");
    for (const [input, variable] of [["alpha_ci_fast_path", "ZEROS_ALPHA_CI_FAST_PATH"], ["alpha_forward_only", "ZEROS_ALPHA_FORWARD_ONLY"]]) {
      requireWorkflowToken(parent, label, `${input}: \${{ vars.${variable} }}`);
      requireWorkflowToken(publication, label, `${input}: \${{ inputs.${input} }}`);
      requireWorkflowToken(publication, label, `${variable}: \${{ inputs.${input} }}`, 2);
    }
    requireWorkflowToken(parent, label, "alpha_prepared_version: ${{ needs.metadata.outputs.version }}");
    requireWorkflowToken(publication, label, "ALPHA_PREPARED_VERSION: ${{ inputs.alpha_prepared_version }}", 2);
    requireWorkflowToken(publication, label, "alpha-build-cli.ts --wait desktop");
    requireWorkflowToken(publication, label, "alpha-build-cli.ts --verify-metadata");
    requireWorkflowToken(text, label, "name: Save Alpha admission receipt");
    requireWorkflowToken(text, label, "if: success() && steps.barrier.outputs.admission_issued == 'true'");
    requireWorkflowToken(text, label, "name: alpha-admission-${{ github.sha }}");
    requireWorkflowToken(publication, label, "pnpm exec tsx scripts/release/alpha-transaction-cli.ts");
    requireWorkflowToken(text, label, "pnpm exec tsx scripts/release/publication-cli.ts");
  }
}

// Reusable defaults retain full CI and strict freshness. Only the automatic
// Alpha parent supplies these inputs to the hosted publication.
const hostedPromotionWorkflow = readFileSync(".github/workflows/hosted-promotion.yml", "utf8");
requireWorkflowToken(hostedPromotionWorkflow, "hosted promotion workflow", "pnpm exec tsx scripts/release/ci-cli.ts --verify");
for (const [input, variable] of [["alpha_ci_fast_path", "ZEROS_ALPHA_CI_FAST_PATH"], ["alpha_forward_only", "ZEROS_ALPHA_FORWARD_ONLY"], ["alpha_prepared_version", "ALPHA_PREPARED_VERSION"]]) {
  requireWorkflowToken(hostedPromotionWorkflow, "hosted promotion workflow", `      ${input}:`);
  requireWorkflowToken(hostedPromotionWorkflow, "hosted promotion workflow", `      ${variable}: \${{ inputs.${input} }}`, 3);
}

for (const from of froms) {
  if (from.startsWith("binaries/zeros-engine-")) {
    if (from !== ENGINE_BINARY) {
      errs.push(
        `extraResources engine binary from: "${from}" does not match build-sidecar's output "${ENGINE_BINARY}" — they will desync at pack time`,
      );
    }
    continue; // built artifact, gitignored — name-match only
  }
  // Staged at pack time by scripts/stage-claude-cli.mjs (gitignored, like the
  // engine binary) — name-matched against that script's constants below.
  if (
    CLAUDE_STAGED.includes(from) ||
    CODEX_STAGED.includes(from) ||
    RIPGREP_STAGED.includes(from) ||
    from === NOTIFICATION_PERMISSION_ADDON ||
    CUA_STAGED.includes(from) ||
    AXE_STAGED.includes(from)
  )
    continue;
  if (!existsSync(from))
    errs.push(`extraResources from: "${from}" does not exist`);
}

// The Local CLI runs outside asar and locates its engine and skill relatively.
// A directory existing is not enough: the launcher and hidden plugin manifest
// must survive the resource mapping and filters too.
const localCliResources = [
  ["apps/desktop/resources/bin", "bin"],
  ["apps/desktop/resources/zeros-local-cli-skill", "zeros-local-cli-skill"],
];
const resourceBlocks = yml.split(/(?=^  - from:)/m);
for (const [source, destination] of localCliResources) {
  const block = resourceBlocks.find((entry) =>
    unquote(entry.match(/^  - from:\s*(.+)$/m)?.[1] ?? "") === source,
  );
  if (!block || unquote(block.match(/^    to:\s*(.+)$/m)?.[1] ?? "") !== destination) {
    errs.push(`Local CLI resource must map ${source} to ${destination}`);
  }
  if (destination === "zeros-local-cli-skill" && !block?.includes('".claude-plugin/**/*"')) {
    errs.push("Local CLI skill filter must include .claude-plugin/**/*");
  }
}
for (const file of [
  "apps/desktop/resources/bin/zeros",
  "apps/desktop/resources/zeros-local-cli-skill/.claude-plugin/plugin.json",
  "apps/desktop/resources/zeros-local-cli-skill/skills/zeros-local-cli/SKILL.md",
]) {
  if (!existsSync(file) || !statSync(file).isFile()) errs.push(`Local CLI resource file missing: ${file}`);
}
const localLauncher = "apps/desktop/resources/bin/zeros";
if (existsSync(localLauncher) && !(statSync(localLauncher).mode & 0o111)) {
  errs.push("Local CLI bin/zeros must be executable");
}

// ── Bundled agent runtimes must actually ship ─────────────
//
// The packaged engine is a `bun build --compile` single-file binary with NO
// node_modules on disk, so ANY runtime it locates via require.resolve is
// unreachable there — while resolving perfectly in dev (`bun apps/desktop/src/cli.ts`) and in
// vitest. That asymmetry shipped a Claude that threw "Native CLI binary for
// darwin-arm64 not found" on every send in packaged builds while dev was
// flawless (0.0.14), and nothing failed at build time: the app just booted into a
// broken agent. These assertions are the missing build-time failure.
for (const staged of CLAUDE_STAGED) {
  if (!froms.includes(staged)) {
    errs.push(
      `electron-builder.yml has no extraResources \`from: ${staged}\` — the packaged ` +
        `app would ship WITHOUT the Claude Code runtime and every Claude send would ` +
        `fail with "AGENT RESPONSE FAILURE" (the engine cannot require.resolve it: ` +
        `bun-compiled binary, no node_modules). Keep this in sync with ` +
        `scripts/stage-claude-cli.mjs.`,
    );
  }
}
for (const staged of CODEX_STAGED) {
  if (!froms.includes(staged)) {
    errs.push(
      `electron-builder.yml has no extraResources \`from: ${staged}\` — the packaged ` +
        `engine would fall back to an unpinned Codex from PATH. Keep this in sync ` +
        `with scripts/stage-codex-cli.mjs.`,
    );
  }
}
for (const legalResource of LEGAL_RESOURCES) {
  if (!froms.includes(legalResource)) {
    errs.push(
      `electron-builder.yml has no extraResources \`from: ${legalResource}\` — binary releases must include repository and third-party terms`,
    );
  }
}
// beforePack is what actually runs the staging. Without this call the
// extraResources entries above point at files that were never created, and
// electron-builder does NOT fail on a `from:` that matches zero files.
if (!/stage-claude-cli\.mjs/.test(beforePackSource)) {
  errs.push(
    "scripts/electron-before-pack.cjs no longer invokes stage-claude-cli.mjs — " +
      "binaries/claude would never be created and electron-builder silently packs nothing " +
      "for a zero-match extraResources entry",
  );
}
if (!/stage-codex-cli\.mjs/.test(beforePackSource)) {
  errs.push(
    "scripts/electron-before-pack.cjs no longer invokes stage-codex-cli.mjs — " +
      "the packaged engine would silently fall back to an unpinned Codex on PATH",
  );
}
if (!/stage-ripgrep\.mjs/.test(beforePackSource)) {
  errs.push("beforePack must stage pinned ripgrep before packaging");
}
if (!froms.includes(NOTIFICATION_PERMISSION_ADDON) ||
    !/build-notification-permission\.cjs/.test(beforePackSource)) {
  errs.push("beforePack must build the macOS notification permission addon and extraResources must include it");
}
if (!/stage-cua-driver\.mjs/.test(beforePackSource)) {
  errs.push(
    "scripts/electron-before-pack.cjs no longer invokes stage-cua-driver.mjs — " +
      "binaries/cua-driver would never be created and the packaged app would ship " +
      "with Computer use permanently unavailable",
  );
}
for (const staged of CUA_STAGED) {
  if (!froms.includes(staged)) {
    errs.push(
      `electron-builder.yml has no extraResources \`from: ${staged}\` — the packaged ` +
        `app would ship WITHOUT the Cua computer-use driver. Keep this in sync ` +
        `with scripts/stage-cua-driver.mjs.`,
    );
  }
}
// The staging script is the supply-chain boundary for the driver executable:
// it must pin the release SHA-256, thin the universal binary with lipo, and
// re-verify the Developer ID signature afterwards.
if (
  !/52de49b5046df19245ad02ff9aa89ce9caf69e84988e1d0fac677611dd83e48c/.test(
    cuaStageSource,
  ) ||
  !/lipo/.test(cuaStageSource) ||
  !/codesign/.test(cuaStageSource)
) {
  errs.push(
    "stage-cua-driver must pin the release SHA-256, thin with lipo, and verify the Developer ID signature",
  );
}
if (!/stage-axe\.mjs/.test(beforePackSource)) {
  errs.push(
    "scripts/electron-before-pack.cjs no longer invokes stage-axe.mjs — " +
      "binaries/axe would never be created and the packaged Simulator tab could not show devices",
  );
}
for (const staged of AXE_STAGED) {
  if (!froms.includes(staged)) {
    errs.push(
      `electron-builder.yml has no extraResources \`from: ${staged}\` — the packaged ` +
        `app would ship WITHOUT AXe. Keep this in sync with scripts/stage-axe.mjs.`,
    );
  }
}
if (
  !/7b76340b72e90d0f211bc7c4636f15009076eff07acef2f2b632b175debd8834/.test(axeStageSource) ||
  !/lipo/.test(axeStageSource) ||
  !/codesign/.test(axeStageSource)
) {
  errs.push(
    "stage-axe must pin the release SHA-256, thin with lipo, and verify the Developer ID signatures",
  );
}
// The user's simulator input goes through zeros-simulator-hid, built into
// binaries/axe beside the frameworks it links; without it every touch waits
// about a second for an AXe command.
if (
  !/buildSimulatorHid\(/.test(axeStageSource) ||
  !/stage-axe\.mjs"\s*\)?\s*,\s*"--require-simulator-hid"/.test(beforePackSource)
) {
  errs.push(
    "stage-axe must build zeros-simulator-hid, and scripts/electron-before-pack.cjs must pass " +
      "--require-simulator-hid — the packaged app would send each simulator touch through AXe, " +
      "about a second apiece",
  );
}
// The SDK's native .node runtime and dylib are dlopen'd by path; inside the
// asar that path is unreadable and importCuaSdk fails at runtime only.
for (const glob of [
  "**/node_modules/@trycua/**/*",
  "**/node_modules/@ubjs/**/*",
]) {
  if (!yml.includes(`- "${glob}"`)) {
    errs.push(
      `electron-builder.yml asarUnpack must include "${glob}" — the Cua driver's native pieces cannot load from inside app.asar`,
    );
  }
}
// agent-device runs under ELECTRON_RUN_AS_NODE (no asar support) and
// xcodebuild builds its XCTest runner from the project inside the package.
if (!yml.includes(`- "**/node_modules/agent-device/**/*"`)) {
  errs.push(
    'electron-builder.yml asarUnpack must include "**/node_modules/agent-device/**/*" — agents could not use simulators in the packaged app',
  );
}
if (
  !/app\.asar\.unpacked/.test(
    readFileSync("apps/desktop/electron/devices/agent-device.ts", "utf8"),
  )
) {
  errs.push(
    "electron/devices/agent-device.ts must resolve the packaged CLI from app.asar.unpacked",
  );
}
for (const staged of RIPGREP_STAGED) {
  if (!froms.includes(staged)) {
    errs.push(`electron-builder.yml has no extraResources from: ${staged}`);
  }
}
if (
  !/@vscode\/ripgrep/.test(ripgrepStageSource) ||
  !/0o755/.test(ripgrepStageSource)
) {
  errs.push(
    "stage-ripgrep must preserve the pinned executable with owner-write permissions",
  );
}
if (!/ZEROS_RIPGREP_PATH/.test(sidecarSource)) {
  errs.push("the Electron sidecar must pass packaged ripgrep to the engine");
}
if (!froms.includes(HOST_PROCESS_SUPERVISOR)) {
  errs.push(
    `electron-builder.yml has no extraResources \`from: ${HOST_PROCESS_SUPERVISOR}\` — packaged native agents would have no crash-recoverable process owner`,
  );
}
if (!/ZEROS_HOST_SUPERVISOR_SCRIPT/.test(sidecarSource)) {
  errs.push(
    "the Electron sidecar must pass the packaged native host process supervisor to the engine",
  );
}
if (
  /ORBSTACK|zsr-container-worker/i.test(
    `${yml}\n${sidecarSource}\n${ripgrepStageSource}`,
  )
) {
  errs.push(
    "retired local VM/container-worker assets must not be built, staged, or exported",
  );
}
// The npm copy of the ~250 MiB platform package must stay OUT of the asar: it is
// exec'd directly (impossible from inside an archive) and would otherwise double
// the blob's contribution to the download.
if (
  !/!\*\*\/node_modules\/@anthropic-ai\/claude-agent-sdk-\*\/\*\*/.test(yml)
) {
  errs.push(
    "electron-builder.yml `files:` must exclude **/node_modules/@anthropic-ai/claude-agent-sdk-*/** — " +
      "otherwise the ~250 MiB Claude Code binary is ALSO packed inside app.asar, where it " +
      "cannot be executed, doubling the app's size for nothing",
  );
}
if (!/!\*\*\/node_modules\/@openai\/codex-\*\/\*\*/.test(yml)) {
  errs.push(
    "electron-builder.yml `files:` must exclude **/node_modules/@openai/codex-*/** — " +
      "the staged native runtime already ships through extraResources",
  );
}

if (beforePack && !existsSync(unquote(beforePack))) {
  errs.push(`beforePack hook "${unquote(beforePack)}" does not exist`);
}
if (afterPack && !existsSync(unquote(afterPack))) {
  errs.push(`afterPack hook "${unquote(afterPack)}" does not exist`);
}
if (icon && !existsSync(unquote(icon))) {
  errs.push(`mac.icon "${unquote(icon)}" does not exist`);
}

// Per-channel icons come from `-c.mac.icon=` CLI OVERRIDES in
// electron-builder-run.mjs, not from electron-builder.yml — so the `icon:` check
// above never sees them. Without this, a missing or typo'd channel icon is only
// discovered by looking at the Dock of a shipped build, and the channels would be
// visually indistinguishable from Production (the one thing the badge exists to
// prevent).
const builderRun = readFileSync("scripts/electron-builder-run.mjs", "utf8");
const channelIcons = [...builderRun.matchAll(/-c\.mac\.icon=([^"']+)/g)].map(
  (m) => m[1],
);
if (channelIcons.length === 0) {
  errs.push(
    "no `-c.mac.icon=` overrides parsed from scripts/electron-builder-run.mjs — " +
      "parser drift, or the channels lost their distinct icons",
  );
}
for (const p of channelIcons) {
  if (!existsSync(p)) {
    errs.push(`channel icon override "${p}" does not exist`);
  }
}
// Each non-stable channel must have its OWN icon file. Sharing one (e.g. Alpha
// falling back to the β mark) makes two channels indistinguishable in the Dock.
if (new Set(channelIcons).size !== channelIcons.length) {
  errs.push(
    `channel icons are not distinct (${channelIcons.join(", ")}) — each channel needs its own badge`,
  );
}
for (const ent of entitlements) {
  // Skip electron-builder ${env.*} interpolations — only static paths are checkable.
  if (ent.includes("${")) continue;
  if (!existsSync(ent)) errs.push(`mac.entitlements "${ent}" does not exist`);
}
if (froms.length === 0) {
  errs.push(
    "no `from:` entries parsed from electron-builder.yml — parser drift?",
  );
}
// node-pty's Darwin prebuild is deliberate. A blanket source rebuild creates a
// higher-priority build/ override, making the packaged selection cache-dependent.
// Guard the deterministic policy here; the packaged spawn smoke covers the
// separate app.asar.unpacked helper-location failure seen in a shipped build.
if (!/^npmRebuild:\s*false\s*$/m.test(yml)) {
  errs.push(
    "npmRebuild must stay false (beforePack rebuilds only better-sqlite3)",
  );
}
if (/^buildDependenciesFromSource:\s*true\s*$/m.test(yml)) {
  errs.push(
    "blanket buildDependenciesFromSource makes Darwin node-pty cache-dependent",
  );
}

if (errs.length > 0) {
  console.error(
    "✖ check:packaging-paths — electron-builder path(s) don't resolve:",
  );
  for (const e of errs) console.error(`  • ${e}`);
  process.exit(1);
}
console.log(
  `✓ check:packaging-paths — ${froms.length} extraResources + beforePack/afterPack + icon + ` +
    `${entitlements.length} entitlements resolve; engine binary, Claude/Codex runtime staging, and ` +
    `updater assets for stable + ${channelReleaseWorkflows.length} channel workflow(s) ` +
    `(${channelReleaseWorkflows.map((w) => w.label.split(" ")[0]).join(", ")}) are guarded`,
);
