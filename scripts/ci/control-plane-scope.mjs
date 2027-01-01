#!/usr/bin/env node
// ──────────────────────────────────────────────────────────
// control-plane-scope — decide whether the control-plane database suites run
// ──────────────────────────────────────────────────────────
//
// The database suites need four Postgres jobs and most of a Preflight run's
// minutes. Main pushes always run them: an earlier failing service change must
// not escape validation on a later docs-only push. Other events skip them when
// a change touches none of their inputs. The typecheck and dependency audit
// still run on every change.
//
// The inputs include the shared protocol parity tests, model catalog and Dev
// provisioning helpers, plus migration operator files.
// scripts/__tests__/control-plane-scope.test.ts derives the actual import
// closure of every control-plane source and test file and fails if a file it
// reaches is missing below, so the list cannot silently fall behind.
//
// Anything uncertain runs the suites: an event without a comparable base, a
// base that is not in the checkout, or a diff that fails. Renames are split
// into a deletion and an addition, so moving a file into or out of an input
// path counts on both sides.
//
// Usage (preflight.yml): node scripts/ci/control-plane-scope.mjs >> "$GITHUB_OUTPUT"
// Prints `database=true|false`; the reason goes to stderr and the step summary.
// ──────────────────────────────────────────────────────────

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Repository paths a database suite reads. A trailing `/` covers a subtree. */
export const CONTROL_PLANE_DATABASE_INPUTS = Object.freeze([
  // The service: source, tests, migrations, lockfile and Vitest config.
  "apps/control-plane/",
  "scripts/migration-expand-exceptions.ts",
  // Contract parity tests and the shared model catalog.
  "packages/protocol/",
  "catalogs/models-v1.json",
  // Dev provisioning modules used by the integration suites.
  "scripts/dev-environment/",
  "scripts/dev-ports.mjs",
  // The launcher's process supervision reuses the Local process-group helper.
  "scripts/electron-local-process-group.mjs",
  // Runtime adoption and mirror parity suites exercise the actual worker.
  "apps/cloud-worker/src/",
  "packages/design-runtime/",
  "packages/drive-machine/",
  // The local-command client suite drives the desktop device client against the real routes.
  "apps/desktop/electron/local-commands/",
  // The remote login test signs a turn with the source host against the vault.
  "apps/desktop/src/engine/host/dev-agent-login.ts",
  "apps/desktop/src/engine/host/device-keys.ts",
  "apps/desktop/src/engine/host/text-turns.ts",
  "apps/desktop/src/engine/host/operation-params.ts",
  // The remote machines suite runs the host's own directory client against the real routes.
  "apps/desktop/src/engine/host/adding.ts",
  "apps/desktop/src/engine/host/directory-age.ts",
  "apps/desktop/src/engine/host/directory-requests.ts",
  "apps/desktop/src/engine/host/directory-store.ts",
  "apps/desktop/src/engine/host/directory-trust.ts",
  "apps/desktop/src/engine/host/host-db.ts",
  "apps/desktop/src/engine/host/host-directory.ts",
  "apps/desktop/electron/cloud-chat-cache/",
  "apps/desktop/shared/cloud-chat-cache.ts",
  // The sync client suite drives the desktop sync connection and the renderer's Macs list against the real routes.
  "apps/desktop/electron/workspace-sync/connection.ts",
  "apps/desktop/src/renderer/platform/local-commands.ts",
  // The sharing and sender client suites drive these renderer clients against the real routes.
  "apps/desktop/shared/client-compatibility.ts",
  "apps/desktop/shared/local-commands.ts",
  "apps/desktop/src/renderer/features/team/control-plane.ts",
  "apps/desktop/src/renderer/features/team/organization-summary.ts",
  "apps/desktop/src/renderer/features/update/control-plane-fetch.ts",
  "apps/desktop/src/renderer/features/update/required-update-state.ts",
  "apps/desktop/src/renderer/platform/bridge/cloud-workspace-key.ts",
  "apps/desktop/src/renderer/platform/cloud-prompt-api.ts",
  "apps/desktop/src/renderer/platform/cloud-prompt-erasure.ts",
  "apps/desktop/src/renderer/platform/cloud-v2.ts",
  "apps/desktop/src/renderer/platform/cloud-workspace-contract.ts",
  "apps/desktop/src/renderer/platform/cloud-workspace-events.ts",
  "apps/desktop/src/renderer/platform/cloud-workspaces.ts",
  "apps/desktop/src/renderer/platform/team-sharing-schema.ts",
  "apps/desktop/src/renderer/platform/team-sharing-state.ts",
  "apps/desktop/src/renderer/platform/team-sharing.ts",
  "apps/desktop/src/renderer/shared/lib/workspace-name.ts",
  "apps/desktop/src/renderer/state/cloud-file-edit-activity.ts",
  "apps/desktop/src/renderer/platform/cloud-workspace-read-only.ts",
  "apps/desktop/src/renderer/platform/team-sharing-registry.ts",
  "apps/desktop/src/renderer/platform/chat-senders-lookup.ts",
  "apps/desktop/src/renderer/platform/chat-senders.ts",
  // The operator publisher invokes the portable runtime packager.
  "apps/cloud-worker/scripts/",
  "apps/cloud-worker/package.json",
  "apps/cloud-worker/tsconfig.json",
  // The root package graph those imports resolve and transform through.
  "package.json",
  "patches/",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "scripts/migration-expand-exceptions.ts",
  // This gate itself.
  ".github/workflows/preflight.yml",
  "scripts/ci/control-plane-results.mjs",
  "scripts/ci/control-plane-scope.mjs",
]);

export function isControlPlaneDatabaseInput(file) {
  return CONTROL_PLANE_DATABASE_INPUTS.some((input) =>
    input.endsWith("/") ? file.startsWith(input) : file === input,
  );
}

const NULL_SHA = /^0{40}$/;

/** The commit an event's changes are measured from, or null when unknown. */
export function comparisonBase(env) {
  const base = {
    pull_request: env.PULL_REQUEST_BASE_SHA,
    merge_group: env.MERGE_GROUP_BASE_SHA,
    push: env.PUSH_BEFORE_SHA,
  }[env.EVENT_NAME];
  return base && !NULL_SHA.test(base) ? base : null;
}

/** Paths changed since `base`, or null when the checkout cannot answer. */
export function changedFilesSince(base, { cwd } = {}) {
  try {
    // Three dots compare from the merge base, so commits that landed on the
    // base branch after this change forked are not attributed to it.
    const output = execFileSync(
      "git",
      ["diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`, "--"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return output.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

export function decideControlPlaneScope({ base, changedFiles, eventName, ref, fullDatabase = false }) {
  if (fullDatabase) {
    return { database: true, reason: "Full CI always runs every database shard." };
  }
  if (eventName === "push" && ref === "refs/heads/main") {
    return {
      database: true,
      reason: "main pushes always run the database suites",
    };
  }
  if (!base) {
    return {
      database: true,
      reason: "No comparable base commit, so every database suite runs.",
    };
  }
  if (changedFiles === null) {
    return {
      database: true,
      reason: `Could not diff against ${base}, so every database suite runs.`,
    };
  }
  const inputs = changedFiles.filter(isControlPlaneDatabaseInput);
  if (inputs.length === 0) {
    return {
      database: false,
      reason: `No control-plane database input changed since ${base.slice(0, 12)}.`,
    };
  }
  const listed = inputs.slice(0, 10).join(", ");
  const more = inputs.length > 10 ? ` and ${inputs.length - 10} more` : "";
  return {
    database: true,
    reason: `Control-plane database inputs changed: ${listed}${more}.`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fullDatabase = process.env.CI_FULL_DATABASE ?? "false";
  if (!["true", "false", ""].includes(fullDatabase)) {
    throw new Error("CI_FULL_DATABASE must be true or false");
  }
  const base = comparisonBase(process.env);
  const decision = decideControlPlaneScope({
    base,
    changedFiles: base ? changedFilesSince(base) : null,
    eventName: process.env.EVENT_NAME,
    ref: process.env.GITHUB_REF,
    fullDatabase: fullDatabase === "true",
  });
  process.stdout.write(`database=${decision.database}\n`);
  console.error(decision.reason);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Control-plane database suites\n\n${decision.database ? "Run" : "Skipped"}. ${decision.reason}\n`,
    );
  }
}
