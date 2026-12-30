#!/usr/bin/env node
// ──────────────────────────────────────────────────────────
// check-secrets — fail if a high-confidence credential is committed
// ──────────────────────────────────────────────────────────
//
// A deterministic, dependency-free gate for the Preflight CI suite. It scans
// TRACKED files (git ls-files — so node_modules, build output, binaries, and
// gitignored local .env files are excluded). Every rule is anchored on a
// realistic credential body so a bare prefix in prose or in an example file
// does not trip it.
//
// Why markdown is NOT excluded any more: it used to be, on the theory that docs
// legitimately quote token *prefixes*. That exclusion is exactly why real email
// addresses and production user UUIDs survived in prose for months. Every rule
// below is anchored on a realistic body, so documentation that merely names a
// prefix ("keys look like `sk-ant-…`") still cannot match. Prose gets scanned.
//
// Scope notes:
//   • Example files, lockfiles, and workspace-tool configuration are scanned.
//     Placeholder detection and precise credential shapes keep them usable
//     without creating blanket blind spots.
//   • The public-by-design bundled keys are NOT matched: Supabase
//     `sb_publishable_…` and the PostHog `phc_…` project key are
//     write-only/RLS-gated and meant to ship. Only their privileged siblings
//     (`sb_secret_`, `phx_`) are flagged. The LEGACY Supabase anon JWT is
//     flagged even though it is public-by-design: its modern replacement is
//     `sb_publishable_`, so a JWT in a tracked file today is far more likely to
//     be a mis-pasted service_role key than a deliberate anon key.
//
// Intentionally deterministic + high-precision (no entropy heuristics) so it is
// safe to block on. The pinned Gitleaks job in preflight.yml scans every commit
// introduced by a PR; this script supplements it with repository-specific
// shapes and a fast current-tree check.
//
// Run: `pnpm check:secrets`. Exit 0 = clean, 1 = something was found.
// ──────────────────────────────────────────────────────────

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { findSecrets } from "./secret-rules.mjs";

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\n")
  .filter(Boolean);

const secretFindings = [];

for (const file of tracked) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue; // unreadable
  }
  if (text.includes("\0")) continue; // skip binary
  for (const { line, rule } of findSecrets(text))
    secretFindings.push({ file, line, rule });
}

const bullet = (f) => console.error(`  • ${f.file}:${f.line} — ${f.rule}`);

if (secretFindings.length > 0) {
  console.error("✖ check:secrets — possible committed secret(s):");
  secretFindings.forEach(bullet);
  console.error(
    "\nIf this is a false positive, narrow the matching rule without excluding an entire file class.",
  );
}

if (secretFindings.length > 0) process.exit(1);

console.log(
  `✓ check:secrets — scanned ${tracked.length} tracked files, no secrets found`,
);
