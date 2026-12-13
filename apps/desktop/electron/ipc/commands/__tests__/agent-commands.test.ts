import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const homeMock = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const mocked = { ...actual, homedir: () => homeMock.dir };
  return { ...mocked, default: mocked };
});

import { agentCommandsList } from "../agent-commands";

const call = (args: Record<string, unknown>) =>
  (agentCommandsList as unknown as (a: Record<string, unknown>) => Promise<unknown>)(args);
const write = (file: string, body: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
};

let repo = "";
beforeEach(() => {
  vi.stubEnv("CODEX_HOME", "");
  repo = mkdtempSync(path.join(tmpdir(), "zeros-commands-repo-"));
  homeMock.dir = mkdtempSync(path.join(tmpdir(), "zeros-commands-home-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(repo, { recursive: true, force: true });
  rmSync(homeMock.dir, { recursive: true, force: true });
});

it("lists the repository's and the user's custom commands for the chosen agent", async () => {
  write(path.join(repo, ".claude", "commands", "hello.md"), "---\ndescription: Say hello\n---\nHi");
  write(path.join(homeMock.dir, ".claude", "commands", "mine.md"), "Personal");
  write(path.join(repo, ".cursor", "commands", "cursor-only.md"), "Cursor");
  await expect(call({ cwd: repo, agentId: "claude" })).resolves.toEqual([
    { name: "hello", description: "Say hello", kind: "command" },
    { name: "mine", description: "Personal", kind: "command" },
  ]);
  await expect(call({ cwd: repo, agentId: "cursor" })).resolves.toEqual([
    { name: "cursor-only", description: "Cursor", kind: "command" },
  ]);
});

it.each([
  {},
  { agentId: "claude" },
  { cwd: "", agentId: "claude" },
  { cwd: "relative/repo", agentId: "claude" },
  { cwd: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", agentId: "claude" },
])("returns built-ins only without a chosen Local repository: %j", async (args) => {
  write(path.join(homeMock.dir, ".claude", "commands", "mine.md"), "Personal");
  expect(await call(args)).toEqual([]);
});
