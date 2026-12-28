import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GitService } from "../git";
import { WorkspaceService } from "../service";
import { repositoryFixture } from "./repository-fixture";

const settings: Record<string, string> = { "diff.noprefix": "true", "diff.mnemonicPrefix": "true", "diff.relative": "true", "diff.renames": "false",
  "diff.renameLimit": "1", "diff.submodule": "log", "status.renames": "false", "status.renameLimit": "1", "status.showUntrackedFiles": "no", "log.showRoot": "false",
  "log.showSignature": "true", "color.ui": "always" };

it.each([...Object.entries(settings).map(([key, value]) => ({ name: `${key}=${value}`, set: { [key]: value } })), { name: "all at once", set: settings }])(
  "reads the same with a repository's own settings: $name", async ({ set }) => {
  const { root, scope, git } = await repositoryFixture(), service = new GitService(scope);
  const first = await git("rev-parse", "HEAD");
  const lines = (name: string, changed = "") => Array.from({ length: 20 }, (_, index) => index ? `${name} ${index}` : `${name}${changed}`).join("\n") + "\n";
  for (const name of ["p", "q"]) await writeFile(join(root, `${name}.txt`), lines(name));
  const module = join(root, "module"), commit = (message: string) => git("-C", module, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", message);
  await git("init", "-q", module); await commit("one");
  await git("-c", "advice.addEmbeddedRepo=false", "add", "."); await git("commit", "-m", "second"); await commit("two");
  for (const name of ["p", "q"]) {
    await rename(join(root, `${name}.txt`), join(root, `${name}2.txt`));
    await writeFile(join(root, `${name}2.txt`), lines(name, " changed"));
  }
  await git("add", ".");
  await writeFile(join(root, "new.txt"), "new\n");
  const read = async () => ({
    diff: await service.handle("git.diff", { mode: "worktree-vs-head", rawPatch: true }), show: await service.handle("git.show", { sha: first }),
    status: await service.handle("git.status", {}), log: await service.handle("git.log", {}),
  });
  const plain = await read();
  expect(plain.diff).toMatchObject({ patch: expect.stringContaining("+Subproject commit ") });
  expect(plain).toMatchObject({ diff: { patch: expect.stringContaining("diff --git a/p.txt b/p2.txt\nsimilarity") }, show: { patch: expect.stringContaining("+initial") },
    status: { untracked: ["new.txt"] } });
  for (const [key, value] of Object.entries(set)) await git("config", key, value);
  expect(await read()).toEqual(plain);
});

it("finds a new file in a submodule whose Git hides it, before an archive", async () => {
  const { root, state, scope, git } = await repositoryFixture(), folder = join(root, "sub");
  await git("init", "-q", folder);
  await git("-C", folder, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "module");
  await git("-c", "advice.addEmbeddedRepo=false", "add", "sub"); await git("commit", "-m", "submodule");
  await git("-C", folder, "config", "status.showUntrackedFiles", "no");
  const service = await WorkspaceService.open(scope, state, { watch: false, lookupPr: async () => ({ prNumber: null, prState: null, prUrl: null }) });
  try {
    expect((await service.archiveStatus()).clean).toBe(true);
    await writeFile(join(folder, "unsaved"), "work\n");
    expect((await service.archiveStatus()).clean).toBe(false);
  } finally { await service.dispose(); }
});
