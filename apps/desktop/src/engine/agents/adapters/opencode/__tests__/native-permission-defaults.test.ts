import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { openCodeLaunchEnvironment } from "../environment";
import { prepareOpenCodePermissions } from "../permission-defaults";

const binary = process.env.ZEROS_TEST_OPENCODE_BINARY;
const execute = promisify(execFile);

// Supply the managed binary to verify its actual configuration loader offline.
it.skipIf(!binary)("places fallback rules below native files, inline rules, plugins and Plan", async () => {
  const root = await mkdtemp(join(tmpdir(), "zeros-native-opencode-policy-"));
  let installed: string | undefined;
  try {
    const cwd = join(root, "project");
    const global = join(root, "config", "opencode");
    const userPlugin = join(root, "user-plugin");
    await Promise.all([cwd, global, userPlugin].map(path => mkdir(path, { recursive: true })));
    await writeFile(join(global, "opencode.json"), JSON.stringify({ permission: { bash: { "rm *": "deny" } } }));
    await writeFile(join(cwd, "opencode.json"), JSON.stringify({ permission: { edit: { "notes.md": "allow" } } }));
    await writeFile(join(userPlugin, "package.json"), JSON.stringify({
      name: "fixture-user-plugin", type: "module", exports: { "./server": "./index.mjs" },
    }));
    await writeFile(join(userPlugin, "index.mjs"), `export default {
      id: "fixture-user-plugin", async setup(ctx) {
        await ctx.agent.transform(editor => editor.update("build", agent =>
          agent.permissions.push({ action: "shell", resource: "fixture-plugin", effect: "allow" })));
      }
    };`);
    installed = await prepareOpenCodePermissions(join(root, "zeros"));
    const env = openCodeLaunchEnvironment({
      HOME: root, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        plugins: [pathToFileURL(userPlugin).href], permission: { bash: { "cat note.txt": "allow" } },
      }),
    }, [installed]);
    const { stdout } = await execute(binary!, ["debug", "agents", "--standalone"], {
      cwd, env, maxBuffer: 1024 * 1024, timeout: 30_000,
    }).catch(() => { throw new Error("The pinned OpenCode agent policy probe failed."); });
    type Rule = { action: string; resource: string; effect: string };
    const agents: Array<{ id: string; permissions: Rule[] }> = JSON.parse(stdout);
    const build = agents.find(agent => agent.id === "build")!.permissions;
    const plan = agents.find(agent => agent.id === "plan")!.permissions;
    const fallback = (rules: Rule[], action: string) => rules.findIndex(rule =>
      rule.action === action && rule.resource === "*" && rule.effect === "ask");
    expect(fallback(build, "shell")).toBe(1);
    expect(fallback(build, "edit")).toBe(2);
    for (const [action, resource, effect] of [
      ["shell", "rm *", "deny"], ["edit", "notes.md", "allow"],
      ["shell", "cat note.txt", "allow"], ["shell", "fixture-plugin", "allow"],
    ]) {
      expect(build.findIndex(rule => rule.action === action && rule.resource === resource && rule.effect === effect))
        .toBeGreaterThan(fallback(build, action));
    }
    expect(plan.findIndex(rule => rule.action === "edit" && rule.resource === "*" && rule.effect === "deny"))
      .toBeGreaterThan(fallback(plan, "edit"));
  } finally {
    if (installed) await chmod(fileURLToPath(installed), 0o700);
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
