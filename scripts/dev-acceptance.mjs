import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseArgs } from "node:util";
import { fixtureGateway } from "./dev-acceptance/gateway.mjs";
import { acceptDev, Unverified } from "./dev-acceptance/run.mjs";

const help = "pnpm dev:acceptance [--live] [--cloud-workspace <exact fixture name> [--cloud-organization <exact owner name>] | --full-e2e --cloud-workspace <fixture name> [--allow-paid]] [--report <new JSON file>]";
const { values } = parseArgs({ options: { live: { type: "boolean" }, help: { type: "boolean" },
  "allow-paid": { type: "boolean" }, "full-e2e": { type: "boolean" }, "cloud-workspace": { type: "string" }, "cloud-organization": { type: "string" }, report: { type: "string" } } });
if (values.help) {
  console.log(help);
  console.log("Live full runs require --allow-paid, a clean origin/main revision and an interactive Mac terminal.");
  console.log("Use a Dev-only connection valid through teardown. GitHub tester sign-in, owner approval and creator registration are interactive.");
  process.exit(0);
}
const cloudWorkspace = values["cloud-workspace"]?.trim();
const cloudOrganization = values["cloud-organization"]?.trim();
if (values["cloud-workspace"] !== undefined && (!cloudWorkspace || cloudWorkspace === "Home"))
  throw new Error("Choose a separate cloud workspace fixture");
if (values["cloud-organization"] !== undefined && (!cloudWorkspace || !cloudOrganization))
  throw new Error("--cloud-organization requires --cloud-workspace and an exact owner name");
if (values["full-e2e"] && (!cloudWorkspace || cloudWorkspace.length > 200 || cloudOrganization))
  throw new Error("--full-e2e requires a workspace title and creates its own organization");

if (values["allow-paid"] && (!values.live || !values["full-e2e"]))
  throw new Error("--allow-paid requires --live --full-e2e");

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const revision = { commit: git("rev-parse", "HEAD"), branch: git("branch", "--show-current") };
const paid = values.live && values["full-e2e"] && values["allow-paid"] === true;
function main() {
  try {
    if (git("rev-parse", "HEAD") === revision.commit && git("branch", "--show-current") === revision.branch &&
        !git("status", "--porcelain")) return git("rev-parse", "refs/remotes/origin/main");
  } catch { return undefined; }
}
const controller = new AbortController();
const stop = () => controller.abort(new Error("acceptance_interrupted"));
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, stop);

async function connect() {
  const token = process.env.ZEROS_DEV_ACCEPTANCE_ACCESS_TOKEN;
  // Browser children inherit this environment. Only the Internal client needs the bearer.
  delete process.env.ZEROS_DEV_ACCEPTANCE_ACCESS_TOKEN;
  if (!values.live || process.platform !== "darwin" || !token || !revision.branch || git("status", "--porcelain")) throw new Unverified();
  if (paid && (!process.stdin.isTTY || !process.stderr.isTTY)) throw new Unverified();
  const client = new Client({ name: "zeros-dev-acceptance", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("https://internal.zeros.build/mcp"), {
    requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
    fetch: (url, init) => fetch(url, { ...init, redirect: "error", signal: init?.signal
      ? globalThis.AbortSignal.any([init.signal, globalThis.AbortSignal.timeout(60_000)]) : globalThis.AbortSignal.timeout(60_000) }),
  });
  try { await client.connect(transport, { timeout: 30_000, signal: controller.signal }); }
  catch { await client.close().catch(() => {}); throw new Unverified(); }
  async function call(name, args, signal) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000, signal });
    if (result.isError || !result.structuredContent) throw new Unverified();
    return result.structuredContent;
  }
  return {
    call,
    ...fixtureGateway(call),
    close: () => client.close(),
  };
}

try {
  const report = await acceptDev({
    revision, main, paid, connect, cloudWorkspace, cloudOrganization, full: values["full-e2e"], signal: controller.signal,
    async launch(target, fixture) {
      const { launchDesktops } = await import("./dev-acceptance/native.mjs");
      return launchDesktops(target, fixture, controller.signal);
    },
    async health(target) {
      const response = await fetch(`${target.controlPlaneUrl}/healthz`, {
        redirect: "error", signal: globalThis.AbortSignal.any([controller.signal, globalThis.AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) throw new Error("preview_health_unavailable");
      return response.json();
    },
  });
  if (!values.live) report.steps.whoami.reason = "live_dev_run_not_requested";
  const serialized = JSON.stringify(report, null, 2);
  console.log(serialized);
  process.exitCode = report.status === "passed" ? 0 : report.status === "unverified" ? 2 : 1;
  if (values.report) {
    try { await writeFile(values.report, `${serialized}\n`, { flag: "wx", mode: 0o600 }); }
    catch { console.error("Could not create the requested report file"); process.exitCode = 1; }
  }
} finally {
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(name, stop);
}
