import { chmod, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { prepareOpenCodeHostQuestions, prepareOpenCodePermissions } from "../permission-defaults";
import pinned from "./opencode-2.4.4-agents.json";

it("offers Zeros' own tools on a connected computer as they are, and leaves the account's servers alone", async () => {
  const data = await mkdtemp(join(tmpdir(), "zeros-opencode-host-tools-")), dir = fileURLToPath(await prepareOpenCodeHostQuestions(data));
  try {
    const { default: plugin } = await import(pathToFileURL(join(dir, "index.mjs")).href), servers: [string, { type: string; codemode?: boolean }][] = [["zeros", { type: "remote" }], ["other", { type: "local" }], ["third", { type: "local", codemode: true }]];
    const nothing = { transform: () => {} };
    await plugin.setup({ permission: { hook: () => {} }, tool: nothing, mcp: { transform: (apply: (draft: { list(): typeof servers }) => void) => apply({ list: () => servers }) } });
    expect(servers.map(([, server]) => server.codemode)).toEqual([false, undefined, true]);
  } finally {
    await chmod(dir, 0o700);
    await rm(data, { recursive: true, force: true });
  }
});

describe("OpenCode permission defaults", () => {
  type Rule = { action: string; resource: string; effect: string };
  type Agent = { id: string; mode: string; permissions: Rule[] };

  async function transform(agents: Agent[]) {
    const data = await mkdtemp(join(tmpdir(), "zeros-opencode-policy-order-"));
    const dir = fileURLToPath(await prepareOpenCodePermissions(data));
    try {
      const { default: plugin } = await import(pathToFileURL(join(dir, "index.mjs")).href);
      const editor = {
        list: () => agents.map(({ id }) => ({ id })),
        update: (id: string, update: (value: Agent) => void) => update(agents.find(agent => agent.id === id)!),
      };
      await plugin.setup({ agent: { transform: (apply: (value: typeof editor) => void) => apply(editor) } });
      return agents;
    } finally {
      await chmod(dir, 0o700);
      await rm(data, { recursive: true, force: true });
    }
  }

  const asks = ["shell", "edit", "webfetch", "websearch", "external_directory"].map(action => ({ action, resource: "*", effect: "ask" }));

  it("asks first below every native and user rule of a primary agent, and keeps their order", async () => {
    const native: Rule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "rm *", effect: "deny" },
      { action: "edit", resource: "notes.md", effect: "allow" },
      { action: "webfetch", resource: "*", effect: "allow" },
    ];
    const [agent] = await transform([{ id: "build", mode: "primary", permissions: [...native] }]);
    expect(agent!.permissions).toEqual([native[0], ...asks, ...native.slice(1)]);
  });

  it("asks last in a subagent wherever it would otherwise allow, and never loosens a deny", async () => {
    const native: Rule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "*", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "allow" },
      { action: "external_directory", resource: "*", effect: "allow" },
      { action: "shell", resource: "git *", effect: "allow" },
    ];
    const [agent] = await transform([{ id: "explore", mode: "subagent", permissions: [...native] }]);
    expect(agent!.permissions).toEqual([native[0], ...asks, ...native.slice(1),
      { action: "shell", resource: "*", effect: "ask" }, { action: "external_directory", resource: "*", effect: "ask" }]);
  });

  // `opencode debug agents` for the pinned 2.4.4, without and with these defaults. OpenCode adds
  // its browser denies after plugins run.
  it("produces OpenCode 2.4.4's own agent rules with these defaults, for every native agent", async () => {
    const browser = (rule: Rule) => rule.action === "browser" || (rule.action === "skill" && rule.resource === "browser");
    const agents = pinned.native.map(agent => ({ ...agent, permissions: agent.permissions.filter(rule => !browser(rule)) }));
    const transformed = await transform(agents);
    expect(transformed.map(agent => ({ ...agent, permissions: [...agent.permissions,
      ...pinned.native.find(native => native.id === agent.id)!.permissions.filter(browser)] }))).toEqual(pinned.withDefaults);
    const last = (id: string, action: string) => [...transformed.find(agent => agent.id === id)!.permissions].reverse()
      .find(rule => rule.resource === "*" && (rule.action === action || rule.action === "*"))?.effect;
    for (const action of ["shell", "webfetch", "websearch", "external_directory"]) expect(last("explore", action)).toBe("ask");
    expect(last("explore", "edit")).toBe("deny");
    expect(last("plan", "edit")).toBe("deny");
  });

  it("refuses a modified entry even when its length and read-only mode match", async () => {
    const data = await mkdtemp(join(tmpdir(), "zeros-opencode-changed-"));
    const dir = fileURLToPath(await prepareOpenCodePermissions(data));
    const file = join(dir, "index.mjs");
    try {
      const source = await readFile(file, "utf8");
      await chmod(file, 0o600);
      await writeFile(file, source.replace("shell", "other"));
      await chmod(file, 0o444);
      await expect(prepareOpenCodePermissions(data)).rejects.toThrow(/OpenCode permission defaults/);
    } finally {
      await chmod(dir, 0o700);
      await rm(data, { recursive: true, force: true });
    }
  });

  it("refuses a redirected app-data installation directory", async () => {
    const data = await mkdtemp(join(tmpdir(), "zeros-opencode-redirect-"));
    const other = await mkdtemp(join(tmpdir(), "zeros-opencode-project-"));
    try {
      await symlink(other, join(data, "agent-runtimes"));
      await expect(prepareOpenCodePermissions(data)).rejects.toThrow(/OpenCode permission defaults/);
      await expect(stat(join(other, "opencode"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Promise.all([data, other].map(path => rm(path, { recursive: true, force: true })));
    }
  });

  it("installs verified read-only bytes and refuses a missing entry on the next launch", async () => {
    const data = await mkdtemp(join(tmpdir(), "zeros-permission-defaults-"));
    try {
      const [first, competing] = await Promise.all([prepareOpenCodePermissions(data), prepareOpenCodePermissions(data)]);
      expect(competing).toBe(first);
      const dir = fileURLToPath(first);
      expect(dir.startsWith(data + "/")).toBe(true);
      expect((await stat(join(dir, "index.mjs"))).mode & 0o222).toBe(0);
      expect(JSON.parse(await readFile(join(dir, "package.json"), "utf8")).exports["./server"]).toBe("./index.mjs");
      await chmod(dir, 0o700);
      await unlink(join(dir, "index.mjs"));
      await chmod(dir, 0o555);
      await expect(prepareOpenCodePermissions(data)).rejects.toThrow(/OpenCode permission defaults/);
      await chmod(dir, 0o700);
    } finally {
      await rm(data, { recursive: true, force: true });
    }
  });
});
