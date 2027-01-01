import { requireCheck, type Channel } from "./contracts";

export const RUNTIME_WORKFLOWS = ["runtime-release.yml", "release-alpha.yml", "release.yml"] as const;
export type RuntimeWorkflow = typeof RUNTIME_WORKFLOWS[number];
type Action = "publish" | "promote" | "rollback";

export function runtimeCaller(file: RuntimeWorkflow, channel: Channel, action: Action) {
  const automatic: Partial<Record<Channel, RuntimeWorkflow>> = { alpha: "release-alpha.yml", production: "release.yml" };
  requireCheck(file === "runtime-release.yml" || file === automatic[channel] && action === (channel === "alpha" ? "publish" : "promote"),
    "Runtime caller does not own this channel and action");
  return { path: `.github/workflows/${file}`, event: file === "release-alpha.yml" ? "push" : "workflow_dispatch" };
}

export function alphaRuntimeWorkflow(path: string, event: string): RuntimeWorkflow | undefined {
  return (["runtime-release.yml", "release-alpha.yml"] as const).find(file => {
    const caller = runtimeCaller(file, "alpha", "publish");
    return caller.path === path && caller.event === event;
  });
}

export function runtimeJobNames(file: RuntimeWorkflow, kind: "build" | "release" | "approval"): readonly string[] {
  const name = { build: "Runtime archive build", release: "Runtime release transaction", approval: "Approve runtime promotion" }[kind];
  const prefix = file === "release-alpha.yml" ? "Alpha publication / Cloud runtime / " : "Cloud runtime / ";
  // Retained dispatch artifacts predate the reusable runner.
  return file === "runtime-release.yml" ? [name, prefix + name] : [prefix + name];
}

/** Where a person approved a Production runtime: release.yml asks once, before it
 *  changes anything, and every other Production run asks for the runtime itself. */
export function runtimeApproval(file: RuntimeWorkflow): { jobs: readonly string[]; step: string } {
  return file === "release.yml" ? { jobs: ["Approve Production release"], step: "Record the approved release" }
    : { jobs: runtimeJobNames(file, "approval"), step: "Record runtime approval" };
}
