import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { previewControllerBuild } from "../dev-environment/state.mjs";

import {
  PREVIEW_DESKTOP_CLIENT_ID,
  PREVIEW_WEB_CLIENT_ID,
  fetchPreviewAuthEnvironment,
  parsePreviewFixtures,
  parsePreviewTarget,
  previewAuthEnvironmentIssue,
  previewInstanceAuthEnvironment,
  previewInstanceSlugs,
  previewSessionRegistrations,
  writePreviewSessionAssignments,
} from "../dev-preview-profile.mjs";

const target = parsePreviewTarget("zd-2/0123456789ab");
const PREVIEW = {
  AUTH_PROVIDER: "workos",
  AUTH_DESKTOP_CLIENT_ID: "client_01M8NWR2XZFAHM8P6GFB08D96C",
  AUTH_ISSUER: "https://api.workos.com/user_management/client_01M8NWEJ557JGCGSVPW0PBSCK5",
  AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_01M8NWEJ557JGCGSVPW0PBSCK5",
  AUTH_AUDIENCE: "https://dev-api.zeros.build",
  VITE_APP_BASE_URL: "https://dev-app.zeros.build",
  VITE_CONTROL_PLANE_URL: "https://dev-api.zeros.build/p/zd-2/0123456789ab",
};

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("Zeros Dev preview target", () => {
  it.each([
    ["zd-1/0123456789ab", "zd-1"],
    ["zd-42/ffffffffffff", "zd-42"],
    ["zd-ab12cd34/0123456789ab", "zd-ab12cd34"],
  ])("addresses %s through its router base", (raw, slot) => {
    const parsed = parsePreviewTarget(raw);
    expect(parsed.slot).toBe(slot);
    expect(parsed.controlPlaneUrl).toBe(`https://dev-api.zeros.build/p/${raw}`);
  });

  it.each([
    undefined, "", "zd-0/0123456789ab", "zd-100/0123456789ab", "zd-AB12CD34/0123456789ab", "zd-2/0123456789AB",
    "zd-2/0123456789a", "zd-2/0123456789ab/", "/zd-2/0123456789ab", "zd-2/0123456789ab/v1", "zd-2",
    "https://dev-api.zeros.build/p/zd-2/0123456789ab", "zd-2/../0123456789ab",
  ])("refuses %j", (raw) => {
    expect(() => parsePreviewTarget(raw)).toThrow(/<slot>\/<lease>/);
  });

  it("gives each copy its own instance slug", () => {
    expect(previewInstanceSlugs(target, 1)).toEqual(["preview-0123456789ab-a"]);
    expect(previewInstanceSlugs(target, 4)).toEqual([
      "preview-0123456789ab-a", "preview-0123456789ab-b", "preview-0123456789ab-c", "preview-0123456789ab-d",
    ]);
    for (const count of [0, 5, 1.5, Number.NaN]) expect(() => previewInstanceSlugs(target, count)).toThrow(/count/);
  });
});

describe("Zeros Dev preview public sign-in contract", () => {
  it("pins the same WorkOS Dev clients as the Electron policy", () => {
    const policy = readFileSync("apps/desktop/electron/dev-workos-auth-policy.ts", "utf8");
    expect(policy).toContain(`"${PREVIEW_WEB_CLIENT_ID}"`);
    expect(policy).toContain(`"${PREVIEW_DESKTOP_CLIENT_ID}"`);
  });

  it("accepts the exact contract for this preview", () => {
    expect(previewAuthEnvironmentIssue(PREVIEW, target)).toBeNull();
  });

  it.each([
    ["another provider", { AUTH_PROVIDER: "WorkOS" }, "provider"],
    ["another desktop client", { AUTH_DESKTOP_CLIENT_ID: "client_desktop_alpha" }, "desktop_client_id"],
    ["the Alpha app", { VITE_APP_BASE_URL: "https://app-alpha.zeros.build" }, "app_origin"],
    ["an app path", { VITE_APP_BASE_URL: "https://dev-app.zeros.build/p/zd-2/0123456789ab" }, "app_origin"],
    ["another lease of the slot", { VITE_CONTROL_PLANE_URL: "https://dev-api.zeros.build/p/zd-2/ffffffffffff" }, "control_plane_origin"],
    ["another slot", { VITE_CONTROL_PLANE_URL: "https://dev-api.zeros.build/p/zd-3/0123456789ab" }, "control_plane_origin"],
    ["a trailing slash", { VITE_CONTROL_PLANE_URL: `${PREVIEW.VITE_CONTROL_PLANE_URL}/` }, "control_plane_origin"],
    ["the bare router", { VITE_CONTROL_PLANE_URL: "https://dev-api.zeros.build" }, "control_plane_origin"],
    ["another host", { VITE_CONTROL_PLANE_URL: "https://dev-api.example.test/p/zd-2/0123456789ab" }, "control_plane_origin"],
    ["the Alpha audience", { AUTH_AUDIENCE: "https://api-alpha.zeros.build" }, "audience"],
    ["another web client", { AUTH_ISSUER: "https://api.workos.com/user_management/client_web_alpha" }, "token_contract"],
    ["a mismatched JWKS client", { AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_web_alpha" }, "token_contract"],
  ])("rejects %s", (_label, change, issue) => {
    expect(previewAuthEnvironmentIssue({ ...PREVIEW, ...change }, target)).toBe(issue);
  });

  it("fetches one bounded, credential-free document from the preview and keeps only public values", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      version: 1, environment: "preview", env: { ...PREVIEW, WORKOS_API_KEY: "must-not-pass" },
    }));
    await expect(fetchPreviewAuthEnvironment(target, fetchImpl)).resolves.toEqual(PREVIEW);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://dev-api.zeros.build/p/zd-2/0123456789ab/auth/desktop/dev-config",
      expect.objectContaining({ redirect: "error", credentials: "omit", signal: expect.any(AbortSignal) }),
    );
  });

  it.each([
    ["Alpha's document", { version: 1, environment: "alpha", env: PREVIEW }, /Unsupported Zeros Dev preview/],
    ["a newer version", { version: 2, environment: "preview", env: PREVIEW }, /Unsupported Zeros Dev preview/],
    ["another lease's document", { version: 1, environment: "preview", env: { ...PREVIEW, VITE_CONTROL_PLANE_URL: "https://dev-api.zeros.build/p/zd-2/ffffffffffff" } }, /\(control_plane_origin\)/],
    ["Alpha's clients", { version: 1, environment: "preview", env: { ...PREVIEW, AUTH_DESKTOP_CLIENT_ID: "client_desktop_alpha" } }, /\(desktop_client_id\)/],
    ["an oversized body", JSON.stringify({ version: 1, environment: "preview", env: PREVIEW, pad: "x".repeat(9_000) }), /Oversized/],
  ])("refuses %s", async (_label, body, message) => {
    await expect(fetchPreviewAuthEnvironment(target, async () => jsonResponse(body))).rejects.toThrow(message);
  });

  it("reports an unavailable preview without echoing its response", async () => {
    await expect(fetchPreviewAuthEnvironment(target, async () => jsonResponse({ error: "preview_lease_ended" }, { status: 410 })))
      .rejects.toThrow("Could not load Zeros Dev preview sign-in configuration");
    await expect(fetchPreviewAuthEnvironment(target, async () => { throw new Error("offline"); }))
      .rejects.toThrow("Could not load Zeros Dev preview sign-in configuration");
  });
});

describe("Zeros Dev preview desktop instance", () => {
  it("keeps the default build and rejects incompatible internal settings", () => {
    const direct = { ZEROS_INTERNAL_DIRECT_HOSTS: "1" };
    expect(previewControllerBuild({ ZEROS_CHANNEL: "alpha" })).toEqual({});
    for (const channel of [undefined, "alpha", "stable"]) {
      expect(() => previewControllerBuild({ ...direct, ZEROS_CHANNEL: channel })).toThrow();
    }
    expect(() => previewControllerBuild({ ...direct, ZEROS_CHANNEL: "dev", ZEROS_INTERNAL_RELAY_PORT: "8765" })).toThrow();
  });

  const isolated = { ...PREVIEW, ZEROS_INSTANCE: "preview-0123456789ab-a", ZEROS_ISOLATE: "1" };

  it("re-validates the launcher's values and passes on only public ones", () => {
    const result = previewInstanceAuthEnvironment("zd-2/0123456789ab", { ...isolated, WORKOS_API_KEY: "must-not-pass" });
    expect(result.source).toBe("preview");
    expect(result.env).toEqual(PREVIEW);
  });

  it.each([
    ["the primary profile", { ZEROS_INSTANCE: "" }],
    ["the shared secret store", { ZEROS_ISOLATE: undefined }],
  ])("never opens %s", (_label, change) => {
    expect(() => previewInstanceAuthEnvironment("zd-2/0123456789ab", { ...isolated, ...change })).toThrow(/isolated instance/);
  });

  it("refuses values for another preview or Alpha", () => {
    expect(() => previewInstanceAuthEnvironment("zd-3/0123456789ab", isolated)).toThrow(/control_plane_origin/);
    expect(() => previewInstanceAuthEnvironment("zd-2/0123456789ab", {
      ...isolated, VITE_APP_BASE_URL: "https://app-alpha.zeros.build", VITE_CONTROL_PLANE_URL: "https://api-alpha.zeros.build",
    })).toThrow(/app_origin/);
    expect(() => previewInstanceAuthEnvironment(undefined, isolated)).toThrow(/<slot>\/<lease>/);
  });

  it("launches without reading or locking the shared Alpha profile", () => {
    const source = readFileSync("scripts/dev-environment/launcher.mjs", "utf8");
    const preview = source.slice(source.indexOf("async function launchPreviewDesktops"), source.indexOf("async function main"));
    expect(preview).toContain("acquireCheckoutLauncherLock");
    expect(preview).toContain('"--preview"');
    expect(preview).toContain('ZEROS_ISOLATE: "1"');
    expect(preview).not.toMatch(/ensureDevAuthEnvironment|prepareAlphaLaunch|electron-alpha|process\.env/);
  });

  it.each([
    ["default", {}],
    ["direct", { ZEROS_CHANNEL: "dev", ZEROS_INTERNAL_DIRECT_HOSTS: "1" }],
    ["staging", { ZEROS_CHANNEL: "dev", ZEROS_INTERNAL_RELAY_ORIGIN: "https://zeros-relay-staging.example.workers.dev" }],
    ["loopback", { ZEROS_CHANNEL: "dev", ZEROS_INTERNAL_RELAY_PORT: "8765" }],
  ] as const)("uses the %s controller only at build time and isolates both preview copies", (_mode, options) => {
    const checkout = mkdtempSync(join(tmpdir(), "zeros-preview-launcher-"));
    try {
      cpSync("scripts", join(checkout, "scripts"), { recursive: true });
      for (const directory of ["apps", "node_modules"])
        symlinkSync(resolve(directory), join(checkout, directory), "dir");
      const bin = join(checkout, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "pnpm"), `#!${process.execPath}
        if (process.argv.length !== 3 || process.argv[2] !== "electron:dev:prep") process.exit(1);
        const settings = Object.entries(process.env).filter(([name]) => name === "ZEROS_CHANNEL" || name.startsWith("ZEROS_INTERNAL_"));
        require("node:fs").writeFileSync("build.json", JSON.stringify(Object.fromEntries(settings)));
      `, { mode: 0o700 });
      const preload = join(checkout, "preview-config.cjs");
      writeFileSync(preload, `globalThis.fetch = async (url, options) => {
        if (url !== ${JSON.stringify(`${target.controlPlaneUrl}/auth/desktop/dev-config`)} || options.credentials !== "omit")
          throw new Error("Unexpected network request");
        return Response.json(${JSON.stringify({ version: 1, environment: "preview",
          env: { ...PREVIEW, ZEROS_TEST_PRIVATE_VALUE: "config-only", ZEROS_INTERNAL_RELAY_PORT: "9876" } })});
      };`);
      writeFileSync(join(checkout, "scripts/dev-instance.mjs"), `
        import { previewInstanceAuthEnvironment } from "./dev-preview-profile.mjs";
        if (process.argv[2] !== "--run-only" || process.argv[3] !== "--preview") throw new Error("Unexpected launch");
        const { target } = previewInstanceAuthEnvironment(process.argv[4], process.env);
        if (process.env.ZEROS_TEST_PRIVATE_VALUE !== undefined) throw new Error("Unexpected inherited value");
        if (Object.keys(process.env).some(key => key.startsWith("ZEROS_INTERNAL_"))) throw new Error("Leaked build option");
        console.log(JSON.stringify([process.env.ZEROS_INSTANCE, target.value, process.env.ZEROS_DEV_ACCEPTANCE_DIR]));
      `);
      const acceptance = join(checkout, "acceptance");
      mkdirSync(acceptance, { mode: 0o700 });
      const output = execFileSync(process.execPath, ["scripts/electron-cloud.mjs", "--env", target.value, "--instances", "2"], {
        cwd: checkout, encoding: "utf8", timeout: 4000,
        env: { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), HOME: checkout,
          NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, ZEROS_DEV_ACCEPTANCE_DIR: acceptance,
          ZEROS_TEST_PRIVATE_VALUE: "parent-only", ZEROS_INTERNAL_UNRELATED: "omit", ...options },
      });
      expect(JSON.parse(readFileSync(join(checkout, "build.json"), "utf8"))).toEqual(options);
      const copies = output.split("\n").filter(line => line.startsWith('["preview-')).sort().map(line => JSON.parse(line));
      expect(copies).toEqual([
        ["preview-0123456789ab-a", target.value, acceptance],
        ["preview-0123456789ab-b", target.value, acceptance],
      ]);
      expect(existsSync(join(checkout, ".context/zeros-local/launcher.lock"))).toBe(false);
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
});

describe("Zeros Dev preview fixture sessions", () => {
  const onDemand = parsePreviewTarget("zd-ab12cd34/0123456789ab");
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

  it("assigns exactly one fixture per copy, only on an on-demand preview", () => {
    expect(parsePreviewFixtures("a", 1, onDemand)).toEqual(["a"]);
    expect(parsePreviewFixtures("b,a,f", 3, onDemand)).toEqual(["b", "a", "f"]);
    for (const [raw, count] of [["a", 2], ["a,b", 1], ["g", 1], ["A", 1], ["a,,b", 3], ["", 1], [undefined, 1]] as const)
      expect(() => parsePreviewFixtures(raw, count, onDemand)).toThrow(/one fixture from a to f per copy/);
    expect(() => parsePreviewFixtures("a", 1, target)).toThrow(/on-demand preview/);
  });

  it("writes one private proof per copy and exposes only its challenge", () => {
    const directory = mkdtempSync(join(tmpdir(), "zeros-dev-sessions-test-"));
    try {
      chmodSync(directory, 0o700);
      const slugs = previewInstanceSlugs(onDemand, 2);
      const assignments = writePreviewSessionAssignments(onDemand, slugs, ["a", "a"], directory);
      expect(assignments.map(({ slug, fixture }) => [slug, fixture])).toEqual([[slugs[0], "a"], [slugs[1], "a"]]);
      for (const { file, fixture, challenge } of assignments) {
        expect(statSync(file).mode & 0o777).toBe(0o600);
        const written = JSON.parse(readFileSync(file, "utf8"));
        expect(written).toEqual({ kind: "desktop-session", preview: "ab12cd34", lease: "0123456789ab", fixture,
          proof: expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect(challenge).toBe(sha256(written.proof));
      }
      expect(assignments[0]!.challenge).not.toBe(assignments[1]!.challenge);
      const registrations = previewSessionRegistrations(onDemand, assignments);
      expect(registrations).toEqual([{ environment: "dev", preview_id: "ab12cd34", lease_generation: "<full lease generation>",
        fixture: "a", challenges: assignments.map(entry => entry.challenge) }]);
      // Existing assignments are never overwritten, and a shared directory is refused.
      expect(() => writePreviewSessionAssignments(onDemand, slugs, ["a", "a"], directory)).toThrow(/EEXIST/);
      chmodSync(directory, 0o755);
      expect(() => writePreviewSessionAssignments(onDemand, ["other"], ["b"], directory)).toThrow(/private directory/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("hands each copy only its own assignment path and prints challenges, never proofs", () => {
    const checkout = mkdtempSync(join(tmpdir(), "zeros-preview-fixture-launcher-"));
    try {
      cpSync("scripts", join(checkout, "scripts"), { recursive: true });
      for (const directory of ["apps", "node_modules"])
        symlinkSync(resolve(directory), join(checkout, directory), "dir");
      const bin = join(checkout, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "pnpm"), '#!/bin/sh\n[ "$1" = electron:dev:prep ] && [ "$#" -eq 1 ]\n', { mode: 0o700 });
      const env = { ...PREVIEW, VITE_CONTROL_PLANE_URL: onDemand.controlPlaneUrl };
      const preload = join(checkout, "preview-config.cjs");
      writeFileSync(preload, `globalThis.fetch = async (url, options) => {
        if (url !== ${JSON.stringify(`${onDemand.controlPlaneUrl}/auth/desktop/dev-config`)} || options.credentials !== "omit")
          throw new Error("Unexpected network request");
        return Response.json(${JSON.stringify({ version: 1, environment: "preview", env })});
      };`);
      writeFileSync(join(checkout, "scripts/dev-instance.mjs"), `
        import fs from "node:fs";
        const file = process.env.ZEROS_DEV_SESSION_ASSIGNMENT;
        const mode = fs.statSync(file).mode & 0o777;
        const { fixture, proof } = JSON.parse(fs.readFileSync(file, "utf8"));
        const hash = (await import("node:crypto")).createHash("sha256").update(proof).digest("hex");
        console.log(JSON.stringify([process.env.ZEROS_INSTANCE, fixture, mode, hash, file.includes(process.env.ZEROS_INSTANCE)]));
        fs.writeFileSync(${JSON.stringify(join(checkout, "seen-"))} + process.env.ZEROS_INSTANCE, proof);
      `);
      const tmp = join(checkout, "tmp");
      mkdirSync(tmp, { mode: 0o700 });
      const output = execFileSync(process.execPath,
        ["scripts/electron-cloud.mjs", "--env", onDemand.value, "--instances", "2", "--fixture", "b,c"], {
          cwd: checkout, encoding: "utf8", timeout: 4000,
          env: { PATH: [bin, "/usr/bin", "/bin"].join(delimiter), HOME: checkout, TMPDIR: tmp,
            NODE_OPTIONS: `--require ${JSON.stringify(preload)}` },
        });
      const copies = output.split("\n").filter(line => line.startsWith('["preview-')).map(line => JSON.parse(line)).sort();
      expect(copies.map(([slug, fixture, mode, , own]) => [slug, fixture, mode, own])).toEqual([
        ["preview-0123456789ab-a", "b", 0o600, true],
        ["preview-0123456789ab-b", "c", 0o600, true],
      ]);
      const registrations = output.split("\n").filter(line => line.includes('"lease_generation"'))
        .map(line => JSON.parse(line.slice(line.indexOf("{"))));
      expect(registrations).toEqual([
        { environment: "dev", preview_id: "ab12cd34", lease_generation: "<full lease generation>", fixture: "b", challenges: [copies[0][3]] },
        { environment: "dev", preview_id: "ab12cd34", lease_generation: "<full lease generation>", fixture: "c", challenges: [copies[1][3]] },
      ]);
      for (const slug of ["preview-0123456789ab-a", "preview-0123456789ab-b"])
        expect(output).not.toContain(readFileSync(join(checkout, "seen-" + slug), "utf8"));
      // The proofs leave with the launcher.
      expect(execFileSync("ls", ["-A", tmp], { encoding: "utf8" })).toBe("");
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
});
