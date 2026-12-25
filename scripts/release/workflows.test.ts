import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { load } from "js-yaml";
import { GATES } from "../agent-runtime/qualification.mjs";
const workflow = (name: string) => readFileSync(`.github/workflows/${name}.yml`, "utf8");
const publicationWorkflow = (name: string) => workflow(name === "release-alpha" ? "alpha-publication" : name);
function job(text: string, name: string) {
  return text.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[a-z][a-z_-]+:\n/)[0] ?? "";
}
describe("release dependency and authority contracts", () => {
  it("skips superseded Alpha publication without cancelling independent preparation", () => {
    const text = workflow("release-alpha");
    expect(job(text, "release-slot")).toBe("");
    expect(job(text, "publication")).toContain("if: github.event.repository.fork == false && needs.ci.outputs.ready == 'true'");
    expect(text).not.toContain("actions: write");
    for (const name of ["release"]) expect(workflow(name)).not.toContain("release-slot");
  });



  it.each([["hosted-promotion", 2], ["controlled-cutover", 1]] as const)("gives every sign-in check of %s each public client", (name, checks) => {
    const jobs = Object.values((load(workflow(name)) as { jobs: Record<string, { env?: Record<string, string> }> }).jobs)
      .filter(({ env }) => env?.AUTH_WEB_CLIENT_ID);
    expect(jobs).toHaveLength(checks);
    for (const { env } of jobs) for (const client of ["DESKTOP", "IOS", "ANDROID"]) {
      expect(env![`AUTH_${client}_CLIENT_ID`]).toBe(`\${{ vars.AUTH_${client}_CLIENT_ID }}`);
    }
  });

  it.each(["release-alpha", "release"])("gates %s mutations on exact-source required CI without delaying the build", name => {
    const text = workflow(name), ci = job(text, "ci");
    expect(ci).toContain("actions: read");
    expect(ci).toContain("contents: read");
    expect(ci).not.toContain("secrets:");
    expect(ci).toContain("ref: ${{ github.sha }}");
    expect(ci).toContain("RELEASE_SHA: ${{ github.sha }}");
    expect(ci).toContain("pnpm exec tsx scripts/release/ci-cli.ts --wait");
    // Production's build waits only for its single human approval.
    expect(job(text, name === "release-alpha" ? "publication" : "hosted")).toContain(name === "release" ? "needs: [approve, ci, runtime-ahead]" : name === "release-alpha" ? "needs: [ci, metadata]" : "needs: ci");
    expect((load(text) as any).jobs.build.needs).toBe(name === "release" ? "approve" : name === "release-alpha" ? "metadata" : undefined);
    expect(job(text, "test")).toBe("");
    expect(text).not.toMatch(/pnpm (?:typecheck|lint|test:git)\b/);
    expect(text).not.toContain("scripts/release/vitest.config.ts");
  });
  it("rechecks required CI inside the callable hosted workflow", () => {
    expect(job(workflow("hosted-promotion"), "guard")).toContain("pnpm exec tsx scripts/release/ci-cli.ts --verify");
  });

  it("routes automatic Alpha readiness to every hosted or publication destination", () => {
    const text = workflow("release-alpha"), ci = job(text, "ci");
    expect(ci).toContain("ready: ${{ steps.barrier.outputs.ready }}");
    expect(ci).toContain("id: barrier");
    expect(ci).toContain("ZEROS_ALPHA_CI_FAST_PATH: ${{ vars.ZEROS_ALPHA_CI_FAST_PATH }}");
    expect(job(text, "publication")).toContain("if: github.event.repository.fork == false && needs.ci.outputs.ready == 'true'");
    expect(job(text, "publication")).toContain("alpha_ci_fast_path: ${{ vars.ZEROS_ALPHA_CI_FAST_PATH }}");
    const called = workflow("alpha-publication");
    expect(job(called, "hosted")).toContain("alpha_ci_fast_path: ${{ inputs.alpha_ci_fast_path }}");
    expect(job(called, "publish")).toContain("ZEROS_ALPHA_CI_FAST_PATH: ${{ inputs.alpha_ci_fast_path }}");
    expect(job(called, "publish")).toContain('name: Publish rolling "alpha" prerelease');
    expect(job(called, "publish")).toContain("name: Publish Alpha feed");
  });

  it("keeps the hosted default DAG independent of Alpha outputs on every channel", () => {
    const parsed = load(workflow("hosted-promotion")) as any;
    expect(parsed.on.workflow_call.inputs.alpha_ci_fast_path).toMatchObject({ type: "string", default: "" });
    expect(parsed.on.workflow_call.inputs.alpha_forward_only).toMatchObject({ type: "string", default: "" });
    expect(parsed.on.workflow_call.outputs).toBeUndefined();
    const { guard, services, promote } = parsed.jobs;
    expect(guard.needs).toBeUndefined();
    expect(services.needs).toBe("guard");
    expect(services.if).toBe("needs.guard.outputs.enabled == 'true'");
    expect(promote.needs).toEqual(["guard", "services"]);
    expect(promote.if).toBe("always() && needs.guard.result == 'success' && needs.guard.outputs.enabled == 'true' && needs.services.result == 'success'");
    for (const stage of [guard, services, promote]) {
      expect(stage.env.ZEROS_ALPHA_CI_FAST_PATH).toBe("${{ inputs.alpha_ci_fast_path }}");
      expect(stage.env.ZEROS_ALPHA_FORWARD_ONLY).toBe("${{ inputs.alpha_forward_only }}");
      expect(stage.if ?? "").not.toMatch(/ready|alpha/);
    }
    expect(services.concurrency).toEqual(promote.concurrency);
    expect(promote.concurrency["cancel-in-progress"]).toBe(false);
  });

  it("keeps the deferred macOS producer identity used by the Alpha security veto", () => {
    const parsed = load(workflow("preflight")) as any;
    expect(parsed.jobs["source-sync-workload"].name).toBe("source-sync workload (macOS)");
  });

  it.each(["release", "controlled-cutover", "staff-owner-bootstrap"])("retains the full/default CI wiring in %s", name => {
    expect(workflow(name)).not.toMatch(/ZEROS_ALPHA_CI_FAST_PATH|alpha_ci_fast_path|ZEROS_ALPHA_FORWARD_ONLY|alpha_forward_only|outputs\.ready/);
  });

  it("passes forward-only only from the automatic Alpha parent and uploads only successful admission", () => {
    const text = workflow("release-alpha"), ci = job(text, "ci"), parsed = load(text) as any;
    expect(ci).toContain("ZEROS_ALPHA_FORWARD_ONLY: ${{ vars.ZEROS_ALPHA_FORWARD_ONLY }}");
    expect(job(text, "publication")).toContain("alpha_forward_only: ${{ vars.ZEROS_ALPHA_FORWARD_ONLY }}");
    for (const name of ["entry", "publish"]) expect(job(workflow("alpha-publication"), name)).toContain("ZEROS_ALPHA_FORWARD_ONLY: ${{ inputs.alpha_forward_only }}");
    expect(job(workflow("alpha-publication"), "hosted")).toContain("alpha_forward_only: ${{ inputs.alpha_forward_only }}");
    const receipt = parsed.jobs.ci.steps.find((step: any) => step.name === "Save Alpha admission receipt");
    expect(receipt.if).toBe("success() && steps.barrier.outputs.admission_issued == 'true'");
    expect(receipt.with).toMatchObject({ name: "alpha-admission-${{ github.sha }}", path: ".context/release/alpha-admission.json",
      "include-hidden-files": true, "if-no-files-found": "error", overwrite: true });
    expect(ci).not.toContain("contents: write");
  });


  it.each(["preflight", "codeql"])("runs %s push checks on main and every release branch", name => {
    expect(workflow(name)).toContain('branches: [main, "release/**"]');
  });
  it("runs services and WorkOS verification before finalizing the release", () => {
    const text = workflow("hosted-promotion"), services = job(text, "services"), promote = job(text, "promote");
    expect(services).toContain("needs: guard");
    expect(services).toContain("cli.ts --services");
    expect(services).toContain("name: hosted-services-");
    expect(promote).toContain("needs: [guard, services]");
    expect(promote).toContain("cli.ts --finalize");
  });


  it.each([["release-alpha", "alpha"], ["release-promote", "production"]])("publishes and anonymously verifies the cumulative ledger in %s", (name, channel) => {
    // Production's ledger moves only when a candidate is promoted to Latest.
    const text = name === "release-promote" ? job(workflow(name), "promote") : job(publicationWorkflow(name), "publish");
    expect(text).toContain("scripts/release/release-ledger-cli.ts --build");
    expect(text).toContain("scripts/release/release-ledger-cli.ts --verify");
    const asset = name === "release-promote" ? "release/release-ledger.json" : `release/${channel}-release-ledger.json`;
    expect(text).toContain(`"${asset}"`);
    expect(text.indexOf("release-ledger-cli.ts --verify")).toBeGreaterThan(text.indexOf('gh release create "$TAG"'));
  });
  it("publishes Production only as an rc candidate, and promotes the same verified files to Latest", () => {
    const publish = job(workflow("release"), "publish"), promote = job(workflow("release-promote"), "promote");
    expect(publish).not.toContain("--latest");
    expect(publish).not.toContain("release-ledger-cli.ts");
    expect(publish).toContain('TAG="rc"');
    expect(publish).toContain("--prerelease");
    expect(publish.indexOf("candidate-cli.ts --write")).toBeLessThan(publish.indexOf('gh release upload "$TAG"'));
    expect(publish).toContain('"release/rc-candidate.json"');
    // The run's own receipt artifact is saved before anything is published.
    expect(publish).toContain("name: release-candidate-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(publish.indexOf("Save release candidate receipt")).toBeGreaterThan(publish.indexOf("candidate-cli.ts --write"));
    expect(publish.indexOf("Save release candidate receipt")).toBeLessThan(publish.indexOf("- name: Publish release candidate"));
    // The feed is uploaded after the files it names, and a newer candidate is never replaced.
    expect(publish.lastIndexOf('"${FEED[@]}"')).toBeGreaterThan(publish.indexOf('--clobber "${FILES[@]}"'));
    expect(publish).toContain("refusing to replace it");
    expect(promote).toContain("needs: approve");
    expect(promote).toContain("environment: production");
    expect(promote.indexOf("candidate-cli.ts --verify")).toBeGreaterThan(promote.indexOf("gh release download rc"));
    expect(promote.indexOf("candidate-cli.ts --verify")).toBeLessThan(promote.indexOf('gh release create "$TAG"'));
    expect(promote).toContain("--latest");
    expect(promote).not.toMatch(/electron-builder|notarytool|hosted-promotion|railway/i);
    const text = workflow("release-promote");
    expect(text).toContain("group: release-production");
    expect(text).toContain("cancel-in-progress: false");
    expect(job(text, "approve")).toContain("environment: production-approval");
  });
  it("retires the Beta pipeline: no Beta workflow, and no workflow input offers Beta", () => {
    expect(() => workflow("release-beta")).toThrow();
    for (const name of ["controlled-cutover", "runtime-release", "staff-owner-bootstrap"]) expect(workflow(name)).not.toMatch(/options: \[[^\]]*\bbeta\b/);
    expect(workflow("runtime-release-run")).not.toContain("inputs.channel == 'beta'");
  });
  it("includes the release controller source in normal Git discovery", () => {
    expect(spawnSync("git", ["check-ignore", "--no-index", "--quiet", "scripts/release/cli.ts"]).status).toBe(1);
  });
  it.each([["release-alpha", "alpha"], ["release", "production"]])("publishes %s only after CI, parallel signing, and hosted success", (name, channel) => {
    const text = workflow(name), mutations = publicationWorkflow(name), parsed = load(text) as any;
    expect(channel === "alpha" ? parsed.jobs.publication.concurrency : parsed.concurrency).toEqual({ group: `release-${channel}`, "cancel-in-progress": false });
    const hosted = job(mutations, "hosted");
    expect(hosted).toContain(channel === "production" ? "needs: [approve, ci, runtime-ahead]" : channel === "alpha" ? "needs: entry" : "needs: ci"); expect(hosted).toContain("uses: ./.github/workflows/hosted-promotion.yml");
    expect(hosted).toContain("source_sha: ${{ github.sha }}");
    expect(hosted).not.toContain("needs: build");
    const build = job(text, "build"), publish = job(mutations, "publish");
    expect(build).toContain(`environment: ${channel}`);
    expect(build).toContain("contents: read");
    expect(parsed.jobs.build.needs).toBe(channel === "production" ? "approve" : channel === "alpha" ? "metadata" : undefined);
    expect(build).toContain("if: github.event.repository.fork == false");
    expect(publish).toContain(channel === "production" ? "needs: [approve, ci, build, hosted, notarize, runtime-resolve, runtime]" : channel === "alpha" ? "needs: [entry, hosted, runtime-resolve, runtime]" : "needs: [ci, build, hosted, runtime-resolve, runtime]");
    expect(publish).toContain("contents: write");
    expect(publish).toContain("actions: read");
    expect(publish).toContain("ref: ${{ github.sha }}");
    expect(publish).toContain(channel === "alpha" ? "VERSION: ${{ steps.metadata.outputs.version }}" : "VERSION: ${{ needs.build.outputs.version }}");
    expect(publish).not.toContain("always()");
    expect(build).not.toContain("contents: write");
    expect(build.replace(/^\s*#.*$/gm, "")).not.toMatch(/(?:gh release|gh api|notarytool|scripts\/release\/(?:cli|publication-cli|release-ledger-cli)\.ts)/);
    const buildSecrets = [...build.matchAll(/secrets\.([A-Z_]+)/g)].map(match => match[1]);
    expect(buildSecrets.length).toBeGreaterThan(0);
    expect(buildSecrets.every(secret => ["CSC_LINK", "CSC_KEY_PASSWORD", "VITE_APP_BASE_URL", "VITE_CONTROL_PLANE_URL", "VITE_POSTHOG_KEY_PROD", "VITE_POSTHOG_HOST"].includes(secret))).toBe(true);
    expect(text.replace(`\n  build:\n${build}`, "")).not.toContain("secrets.CSC_");
  });
  it.each(["release-alpha", "release"])("retains release-only packaged checks and a retryable signed artifact in %s", name => {
    const build = job(workflow(name), "build");
    for (const command of ["pnpm smoke:engine", "pnpm smoke:packaged-pty", "scripts/verify-macos-release-artifacts.mjs"])
      expect(build).toContain(command);
    expect(build).toContain("--publish never");
    expect(build).toContain("version: ${{ steps.version.outputs.version }}");
    expect(build).toContain("uses: actions/upload-artifact@");
    expect(build).toContain("overwrite: true");
    expect(build).toContain("if-no-files-found: error");
    expect(build).toContain(".zip.blockmap");
    expect(build).not.toContain("release/notarization-submission-id.txt");
    expect(job(publicationWorkflow(name), "publish")).toContain("uses: actions/download-artifact@");
  });
  it.each(["release-alpha", "release"])("binds %s publication to the cloud capability its build baked in", name => {
    const text = workflow(name), build = job(text, "build"), publish = job(publicationWorkflow(name), "publish");
    expect(build).toContain("cloud_enabled: ${{ steps.capability.outputs.cloud_enabled }}");
    expect(build).toContain("id: capability");
    expect(publish).toContain(name === "release-alpha" ? "BUILD_CLOUD_ENABLED: ${{ steps.metadata.outputs.cloud_enabled }}" : "BUILD_CLOUD_ENABLED: ${{ needs.build.outputs.cloud_enabled }}");
  });
  it("submits to Apple only after CI and signing, preserving a submission for cheap notarization retries", () => {
    const text = workflow("release"), submit = job(text, "submit"), notarize = job(text, "notarize");
    expect(submit).toContain("needs: [approve, ci, build]");
    expect(submit).toContain("scripts/release/ci-cli.ts --verify");
    expect(submit).toContain("scripts/release/ci-cli.ts --verify --alpha-first");
    expect(submit).toContain("ZEROS_HOSTED_PROMOTION: ${{ vars.ZEROS_HOSTED_PROMOTION }}");
    expect(submit).toContain("notarytool submit");
    expect(submit).toContain("secrets.APPLE_");
    expect(submit).toContain("release/notarization-submission-id.txt");
    expect(submit).toContain("uses: actions/upload-artifact@");
    expect(notarize).toContain("needs: [approve, ci, build, submit]");
    expect(notarize).toContain("notarytool info");
    expect(notarize).not.toContain("notarytool submit");
    expect(notarize).not.toContain("contents: write");
    expect(notarize).toContain("uses: actions/upload-artifact@");
    expect(notarize).toContain("scripts/release/ci-cli.ts --verify");
  });
  it("asks for a Production approval before any job can read Production secrets", () => {
    const release = workflow("release"), approve = job(release, "approve");
    expect(approve).toContain("environment: production-approval");
    expect(approve).toContain("permissions: {}");
    expect(approve).not.toMatch(/secrets\.|uses: /);
    // Every job in the protected environment, and the hosted lane it calls, waits for that approval.
    const gated = [...release.matchAll(/^  ([a-z][a-z_-]*):\n(?:(?!^  [a-z][a-z_-]*:\n)[\s\S])*?^    environment: production$/gm)].map(match => match[1]);
    expect(gated.sort()).toEqual(["build", "notarize", "publish", "runtime-ahead", "runtime-resolve", "submit"]);
    for (const name of [...gated, "hosted"]) expect(job(release, name)).toMatch(/^    needs: (?:approve$|\[approve, )/m);
    // A direct Production cutover needs the same approval; Alpha skips it.
    const cutover = workflow("controlled-cutover");
    expect(job(cutover, "approve")).toContain("environment: production-approval");
    expect(job(cutover, "approve")).toContain("inputs.channel == 'production'");
    expect(job(cutover, "cutover")).toContain("needs: approve");
    expect(job(cutover, "cutover")).toContain("needs.approve.result == 'success' || (inputs.channel != 'production' && needs.approve.result == 'skipped')");
    expect(workflow("hosted-promotion")).not.toContain("workflow_dispatch:");
    // The approval environment never carries secrets.
    for (const name of ["release", "controlled-cutover"])
      expect(job(workflow(name), "approve")).not.toContain("secrets");
  });
  it("reports Apple's reason for a refused submission and retries only transient failures", () => {
    const step = job(workflow("release"), "submit").split("- name: Submit to Apple notary (--no-wait, no poll)\n")[1]?.split(/\n {6}- /)[0] ?? "";
    const script = step.split("run: |\n")[1]?.replace(/^ {10}/gm, "") ?? "";
    expect(script).toContain("notarytool submit");
    const submit = (mode: string, appleId = "person@example.invalid") => {
      const dir = mkdtempSync(path.join(tmpdir(), "zeros-notary-"));
      mkdirSync(path.join(dir, "bin")); mkdirSync(path.join(dir, "release"));
      writeFileSync(path.join(dir, "release", "Zeros-9.9.9-arm64.dmg"), "");
      writeFileSync(path.join(dir, "bin", "sleep"), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(path.join(dir, "bin", "xcrun"), `#!/bin/bash
n=$(( $(cat attempts 2>/dev/null || echo 0) + 1 )); echo "$n" > attempts
case "$MODE" in
  ok) echo '{"id":"submission-1"}' ;;
  refused) echo "Error: HTTP status code: 401. Invalid credentials for $APPLE_ID." >&2; exit 69 ;;
  transient) if [ "$n" -lt 3 ]; then echo "Error: HTTP status code: 500." >&2; exit 1; fi; echo '{"id":"submission-3"}' ;;
  long) printf 'Error: HTTP status code: 401. Unable to authenticate.%0700d\n' 0 >&2; exit 69 ;;
  informational) echo '{"message":"Submission upload starting"}'; echo "Error: HTTP status code: 403. A required agreement is missing or has expired." >&2; exit 1 ;;
  membership) echo "Error: Your team's Apple Developer Program membership has expired." >&2; exit 1 ;;
  stdout) echo "Error: notary service unavailable"; exit 1 ;;
  session) if [ "$n" -lt 2 ]; then echo "Error: HTTP status code: 408. Upload session expired. Retry the upload." >&2; exit 1; fi; echo '{"id":"submission-2"}' ;;
  echoed) if [ "$n" -lt 2 ]; then echo "Error: HTTP status code: 500. Request for $APPLE_ID failed." >&2; exit 1; fi; echo '{"id":"submission-2"}' ;;
esac
`, { mode: 0o755 });
      // Stubs go first after any shell startup that edits PATH.
      const result = spawnSync("bash", ["-e", "-c", `PATH="$STUBS:$PATH"\n${script}`], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, STUBS: path.join(dir, "bin"), MODE: mode,
        APPLE_ID: appleId, APPLE_APP_SPECIFIC_PASSWORD: "fake-app-password", APPLE_TEAM_ID: "FAKETEAM" } });
      const read = (file: string) => { try { return readFileSync(path.join(dir, file), "utf8").trim(); } catch { return ""; } };
      const outcome = { status: result.status, output: `${result.stdout}${result.stderr}`, attempts: read("attempts"), id: read("release/notarization-submission-id.txt") };
      rmSync(dir, { recursive: true, force: true });
      return outcome;
    };
    expect(submit("ok")).toMatchObject({ status: 0, attempts: "1", id: "submission-1" });
    const refused = submit("refused");
    expect(refused).toMatchObject({ status: 1, attempts: "1", id: "" });
    expect(refused.output).toContain("HTTP status code: 401. Invalid credentials for [redacted].");
    expect(refused.output).not.toMatch(/person@example\.invalid|fake-app-password|FAKETEAM/);
    expect(submit("transient")).toMatchObject({ status: 0, attempts: "3", id: "submission-3" });
    // Classification reads the whole response; only the logged excerpt is capped.
    for (const mode of ["long", "informational", "membership"]) expect(submit(mode)).toMatchObject({ status: 1, attempts: "1", id: "" });
    expect(submit("informational").output).toContain("A required agreement is missing or has expired.");
    const stdout = submit("stdout");
    expect(stdout).toMatchObject({ status: 1, attempts: "3" });
    expect(stdout.output).toContain("notary service unavailable");
    // Transport and server errors retry even when their text mentions expiry,
    // and a credential value echoed back is never read as a refusal.
    expect(submit("session")).toMatchObject({ status: 0, attempts: "2", id: "submission-2" });
    expect(submit("echoed", "locked-person@example.invalid")).toMatchObject({ status: 0, attempts: "2", id: "submission-2" });
  });
  it("inherits the exact-source Preflight coverage instead of repeating its secret-free quality checks", () => {
    const preflight = workflow("preflight");
    for (const command of ["typecheck:app", "typecheck:electron", "typecheck:packages", "lint", "test:git", "check:audit", "check:vite-env", "check:electron-hardening", "check:deep-link-schemes"])
      expect(preflight).toContain(`pnpm ${command}`);
    expect(job(preflight, "runtime-qualification")).toContain("uses: ./.github/workflows/agent-runtime-qualification.yml");
    expect(job(preflight, "test")).toContain("- runtime-qualification");
    expect(job(preflight, "test")).toContain('"$RUNTIME_RESULT" != "success"');
    expect(workflow("agent-runtime-qualification")).toContain("node scripts/agent-runtime/cli.mjs qualify");
    for (const command of ["models:verify", "check:cursor-asar", "check:licenses", "check:packaging-paths", "check:codex-pin"])
      expect(GATES).toContain(command);
    expect(preflight).toContain("scripts/release/tsconfig.json");
    expect(preflight).toContain("scripts/release/vitest.config.ts");
  });
  it("has a non-cancelling mutation lock, exact checkout, and success-only receipt", () => {
    const text = workflow("hosted-promotion"), promote = job(text, "promote");
    expect(text).toContain("workflow_call:");
    expect(job(text, "guard")).toContain("GH_TOKEN: ${{ github.token }}");
    expect(promote).toContain("needs.guard.outputs.enabled == 'true'");
    expect(promote).toContain("group: hosted-mutation-${{ inputs.channel }}\n      cancel-in-progress: false");
    expect(promote).toContain("ref: ${{ inputs.source_sha }}");
    expect(job(text, "services")).toContain("cli.ts --plan\n          pnpm exec tsx scripts/release/cli.ts --services");
    expect(promote).toContain("cli.ts --finalize");
    expect(promote.split("- name: Save success receipt")[1]).not.toContain("always()");
    expect(promote).toContain("include-hidden-files: true");
  });
  it("overwrites this run's hosted receipt artifacts on a whole-workflow retry without accepting another run's proof", () => {
    for (const name of ["services", "promote"]) {
      const producer = job(workflow("hosted-promotion"), name);
      expect(producer).toContain("overwrite: true");
      expect(producer).toContain("if-no-files-found: error");
    }
  });

  it("V6: revalidates publication in all desktop writers, including notarization-only retries", () => {
    for (const [name, publish] of [["release-alpha", 'Publish rolling "alpha" prerelease'], ["release", "Publish release candidate"]]) {
      const text = job(publicationWorkflow(name), "publish"), step = text.split(`- name: ${publish}`)[1]?.split(/\n {6}- name:/)[0] ?? "";
      expect(step).toContain("pnpm exec tsx scripts/release/publication-cli.ts");
      expect(text).toContain("actions: read");
    }
    expect(job(workflow("release"), "notarize")).toContain("ref: ${{ github.sha }}");
    expect(job(workflow("hosted-promotion"), "guard")).toContain("fetch-tags: true");
  });
  it.each([["release-alpha", "alpha-mac.yml"], ["release", "rc-mac.yml"]])("%s: uploads the feed only when the files that it names are there", (name, feed) => {
    const text = publicationWorkflow(name).replace(/\\\n\s+/g, "");
    const list = (value: string) => value.replace(/"\$\{(\w+)\[@\]\}"/g, (_, values) => text.match(new RegExp(`${values}=\\(([^)]*)\\)`))![1]!);
    const [files, feeds, ...more] = [...text.matchAll(/gh release upload "\$TAG" --repo "\$GITHUB_REPOSITORY" --clobber (.*)/g)].map(match => list(match[1]!));
    expect(more).toEqual([]);
    expect(files).toMatch(/dmg/i);
    expect(files).not.toMatch(/\.(yml|json)"/);
    expect(feeds).toContain(`release/${feed}`);
  });
  it("V6: advances rolling Git tag refs after their assets are published", () => {
    for (const name of ["release-alpha", "release"]) {
      const text = publicationWorkflow(name);
      expect(text).toContain('git/refs/tags/$TAG');
      expect(text.indexOf('git/refs/tags/$TAG')).toBeGreaterThan(text.indexOf('gh release upload "$TAG"'));
    }
  });
});
