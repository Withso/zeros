#!/usr/bin/env node
// ──────────────────────────────────────────────────────────
// check-codex-pin — keep the Codex app-server protocol triple in lockstep
// ──────────────────────────────────────────────────────────
//
// Three values must agree or the app talks a stale protocol to a newer Codex
// binary (a wire mismatch no typecheck/test catches — the committed bindings are
// internally self-consistent):
//   a. the INSTALLED @openai/codex version
//   b. package.json#codexProtocolVersion (the pin)
//   c. apps/desktop/src/engine/agents/adapters/codex/generated/.version (the committed bindings)
// The cloud worker's Codex dependency and the control-plane auth keeper (its
// manifest and CODEX_AUTH_RUNTIME_VERSION) must equal that interactive pin. The
// generated tree must also retain the upstream Apache LICENSE and NOTICE.
//
// The failure mode: Renovate bumps @openai/codex without re-running
// `pnpm codegen:codex`; codegen early-exits because .version still matches the
// (unchanged) pin, so the bindings stay old. `models:verify` gates the Claude SDK
// version; there is no equivalent for the Codex triple — this is it. Pure offline
// compare. Run: `pnpm check:codex-pin`. Exit 0 = in lockstep, 1 = drift.
// ──────────────────────────────────────────────────────────

import { existsSync, readFileSync } from "node:fs";

/** Read a required file, or die naming the file AND the fix.
 *
 *  Every path this gate reads can legitimately be ABSENT, and a bare
 *  readFileSync turns each into an ENOENT stack trace whose top frame is
 *  `node:fs` — a CI failure that names the wrong cause, which is the exact
 *  anti-pattern the exports-map note below is about. The generated/ directory in
 *  particular may be absent after a manually interrupted regeneration. Restore
 *  it from Git or rerun the generator with its required Rust toolchain. */
function readOrDie(path, whatItIs, fix) {
  if (!existsSync(path)) {
    console.error(`✖ check:codex-pin — ${whatItIs} is missing:\n  ${path}\n\nFix: ${fix}`);
    process.exit(1);
  }
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    console.error(
      `✖ check:codex-pin — ${whatItIs} could not be read:\n  ${path}\n  ${e.message}\n\nFix: ${fix}`,
    );
    process.exit(1);
  }
}

// Read the installed manifest BY PATH, not via `require("@openai/codex/package.json")`.
// That form works today only because @openai/codex happens to ship no `exports`
// map — the moment it gains one (as @anthropic-ai/claude-agent-sdk and
// @cursor/sdk already have), Node throws ERR_PACKAGE_PATH_NOT_EXPORTED and this
// gate dies with an unhandled exception instead of reporting drift. A version
// check that crashes on the vendor change it exists to catch is worse than no
// check: the CI failure names the wrong cause.
const installed = JSON.parse(
  readOrDie(
    "node_modules/@openai/codex/package.json",
    "the installed @openai/codex manifest",
    "run `pnpm install` (it is a production dependency).",
  ),
).version;
const pinned = JSON.parse(
  readOrDie("package.json", "the repo manifest", "run this from the repo root."),
).codexProtocolVersion;
const workerDeclared = JSON.parse(
  readOrDie("apps/cloud-worker/package.json", "the cloud worker manifest", "restore the cloud worker package manifest."),
).dependencies?.["@openai/codex"];
const generated = readOrDie(
  "apps/desktop/src/engine/agents/adapters/codex/generated/.version",
  "the generated-bindings version stamp",
  "run `pnpm codegen:codex` (needs a Rust toolchain), or restore the committed " +
    "bindings with `git checkout -- apps/desktop/src/engine/agents/adapters/codex/generated/` " +
    "if a codegen run failed partway and left the directory wiped.",
)
  .split("\n")
  .map((l) => l.trim())
  .find((l) => l && !l.startsWith("//") && !l.startsWith("#"));
const generatedLicense = readOrDie(
  "apps/desktop/src/engine/agents/adapters/codex/generated/LICENSE",
  "the generated-bindings upstream license",
  "run `pnpm codegen:codex` and commit the copied upstream LICENSE file.",
);
const generatedNotice = readOrDie(
  "apps/desktop/src/engine/agents/adapters/codex/generated/NOTICE",
  "the generated-bindings upstream notice",
  "run `pnpm codegen:codex` and commit the copied upstream NOTICE file.",
);

if (!generatedLicense.includes("Apache License") || !generatedNotice.includes("OpenAI Codex")) {
  console.error(
    "✖ check:codex-pin — generated/LICENSE or generated/NOTICE is not the expected upstream legal material.\n\n" +
      "Fix: rerun `pnpm codegen:codex` from the pinned openai/codex tag and commit both files.",
  );
  process.exit(1);
}

const keeperDeclared=JSON.parse(readOrDie("apps/control-plane/package.json","control-plane manifest","restore the control-plane package manifest")).dependencies?.["@openai/codex"];
const keeperPin=/CODEX_AUTH_RUNTIME_VERSION\s*=\s*"([^"]+)"/.exec(readOrDie("apps/control-plane/src/agent-credentials/codex-auth-cache.ts","native auth keeper pin","restore the qualified native auth keeper"))?.[1];
// Stored caches record the keeper version that sealed them, so the keeper can
// follow every Codex bump and still open caches an earlier version wrote.
if(!pinned||!keeperPin||keeperDeclared!==pinned||keeperPin!==pinned){
  console.error("✖ check:codex-pin — control-plane native keeper must exactly match the Local interactive pin");
  console.error("Fix: update apps/control-plane/package.json and CODEX_AUTH_RUNTIME_VERSION with the Local Codex version, then run `pnpm --dir apps/control-plane install --lockfile-only` and regenerate the license inventory.");
  process.exit(1);
}

if (!pinned || workerDeclared !== pinned) {
  console.error("✖ check:codex-pin — cloud worker @openai/codex must exactly match the Local interactive pin");
  console.error("Fix: update apps/cloud-worker/package.json with the Local Codex version, then regenerate the lockfile and license inventory.");
  process.exit(1);
}

if (installed === pinned && pinned === generated) {
  console.log(`✓ check:codex-pin — installed = pin = bindings = cloud worker = control-plane keeper = ${installed}`);
  process.exit(0);
}

console.error("✖ check:codex-pin — the Codex protocol triple is out of sync:");
console.error(`  • installed @openai/codex     : ${installed}`);
console.error(`  • package.json codexProtocol  : ${pinned}`);
console.error(`  • generated/.version          : ${generated}`);
console.error(
  "\nFix: run `pnpm codegen:codex` to regenerate the bindings against the installed Codex, then commit apps/desktop/src/engine/agents/adapters/codex/generated/ + the updated pin.",
);
process.exit(1);
