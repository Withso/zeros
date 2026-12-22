import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MAX_ENTRIES } from "../../../../shared/remote-checkout-contract";
import { HOST_DIFF_LIMITS, type HostDiffView } from "../adapter";
import { gitHost } from "./host-git-fixture";
import { windowsTimeout } from "./profile-fixtures";

async function review() {
  const { c, first, adapter } = await gitHost();
  const destination = { kind: "workspace", hostId: first.hostId, workspaceId: c.workspaceId };
  const read = async (operation: string, params: unknown) => {
    const result = await adapter.read(first, { operation, principal: first, destination, params });
    if (!result.ok) throw new Error(result.reason);
    return result.result;
  };
  return {
    c,
    diff: (path?: string) => read("git.diff", path === undefined ? {} : { path }) as Promise<HostDiffView>,
    status: (offset?: number, limit?: number) => read("git.status", { offset, limit, includeOperation: true }) as
      Promise<{ files: { path: string }[]; indexFingerprint: string; truncated: boolean }>,
  };
}

it("keeps a one-file diff under its own byte limit and never returns siblings or directory contents", async () => {
  const { c, diff } = await review();
  c.commitIn(c.path, { "package-lock.json": "small\n", "src/[ab].ts": "before\n", "src/a.ts": "before\n" }, "base");
  writeFileSync(join(c.path, "package-lock.json"), "large\n".repeat(60000));
  writeFileSync(join(c.path, "src/a.ts"), "sibling\n");
  writeFileSync(join(c.path, "src/[ab].ts"), "exact\n");
  expect(await diff()).toMatchObject({ truncated: true, files: expect.arrayContaining([{ path: "src/a.ts", additions: 1, deletions: 1 }]) });
  const selected = await diff("src/[ab].ts");
  expect(selected).toEqual({ files: [{ path: "src/[ab].ts", additions: 1, deletions: 1 }], patch: expect.stringContaining("+exact"), truncated: false });
  expect(selected.patch).not.toMatch(/sibling|large/);
  for (const path of ["src", "README.md", "absent"]) expect(await diff(path)).toEqual({ files: [], patch: "", truncated: false });
  const large = await diff("package-lock.json");
  expect(large.files).toHaveLength(1);
  expect(large.truncated).toBe(true);
  expect(Buffer.byteLength(large.patch)).toBeLessThanOrEqual(HOST_DIFF_LIMITS.maxBytes);
  await expect(diff("../other")).rejects.toThrow("invalid-params");
}, windowsTimeout(60_000));

it("reaches all 201 tracked changes in stable pages and stops precisely at the end", async () => {
  const { c, status } = await review();
  const names = Array.from({ length: 201 }, (_, i) => "file-" + String(i).padStart(3, "0"));
  c.commitIn(c.path, Object.fromEntries(names.map(name => [name, "base"])), "base");
  for (const name of [...names].reverse()) writeFileSync(join(c.path, name), "changed");
  c.git(c.path, "add", names[55]!);
  const first = await status();
  expect(first.files).toHaveLength(MAX_ENTRIES);
  expect(first.truncated).toBe(true);
  const last = await status(MAX_ENTRIES);
  expect(last).toMatchObject({ files: [{ path: "file-200" }], truncated: false, indexFingerprint: first.indexFingerprint, operation: null });
  expect([...first.files, ...last.files].map(file => file.path)).toEqual(names);
  expect(await status(54, 3)).toMatchObject({ files: first.files.slice(54, 57), truncated: true });
  expect(await status(198, 3)).toMatchObject({ files: [{ path: "file-198" }, { path: "file-199" }, { path: "file-200" }], truncated: false });
  expect(await status(201)).toMatchObject({ files: [], truncated: false });
}, windowsTimeout(60_000));

it("selects the deleted file alone even when the index now has a directory there", async () => {
  const { c, diff } = await review();
  c.git(c.path, "rm", "-q", "doomed.txt");
  mkdirSync(join(c.path, "doomed.txt"));
  writeFileSync(join(c.path, "doomed.txt", "new"), "other");
  c.git(c.path, "add", "doomed.txt");
  const result = await diff("doomed.txt");
  expect(result.files).toEqual([{ path: "doomed.txt", additions: 0, deletions: 1 }]);
  expect(result.patch).toContain("-doomed");
  expect(result.patch).not.toContain("other");
}, windowsTimeout(60_000));
