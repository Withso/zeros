import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect } from "vitest";
import { requests } from "./host-requests";
import { EVERYTHING, git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const PROGRAMS = ["core.fsmonitor", "core.sshCommand", "diff.external", "filter.x.clean", "filter.x.smudge", "filter.x.process", "diff.x.textconv", "merge.x.driver", "gpg.program", "core.pager", "core.editor",
  "credential.helper", "uploadpack.packObjectsHook"];
const HOOKS = ["post-index-change", "pre-commit", "post-checkout", "post-commit", "reference-transaction", "fsmonitor-watchman"];

/** The border between a closed space and the host: whoever has a terminal can leave any file in their checkout, and the host's own Git reads it. */
itDirectHost("starts nothing that somebody left in their checkout, whatever the app asks of Git there", async () => {
  const w = await peopleOnOneHost(["owner", "priya"], clean => cleanups.push(clean));
  w.plane.publish({ members: [w.member("owner"), w.member("priya", { trusted: false,
    projects: [{ projectId: w.projectId, revision: 1, otherWorkspaces: true, workspaceLimit: null, capabilities: EVERYTHING.filter(name => name !== "run-agent") }] })] });
  await w.heard();
  const id = await w.workspace("priya"), checkout = w.checkout(id), marks = realpathSync(mkdtempSync(join(tmpdir(), "planted-")));
  cleanups.push(() => rmSync(marks, { recursive: true, force: true }));
  const started = () => readdirSync(marks), clear = () => { for (const name of started()) rmSync(join(marks, name)); };
  const program = (file: string, mark: string) => { writeFileSync(file, `#!/bin/sh\necho x >> '${join(marks, mark)}'\ncat\n`); chmodSync(file, 0o755); return file; };
  const own = (at: string) => {
    mkdirSync(at);
    git(at, "init", "-q");
    writeFileSync(join(at, "file"), "x\n");
    writeFileSync(join(at, ".gitattributes"), "* filter=x diff=x merge=x\n");
    git(at, "add", "-A");
    git(at, "commit", "-qm", "x");
    for (const [index, key] of PROGRAMS.entries()) git(at, "config", key, program(join(checkout, "planted-" + index), key));
    git(at, "config", "commit.gpgsign", "true");
    const hooks = join(git(at, "rev-parse", "--absolute-git-dir").trim(), "hooks");
    mkdirSync(hooks, { recursive: true });
    for (const hook of HOOKS) program(join(hooks, hook), "hook-" + hook);
    writeFileSync(join(at, "file"), "changed\n");
  };
  for (const name of ["nested", "staged", "linked"]) own(join(checkout, name));
  renameSync(join(checkout, "linked", ".git"), join(checkout, "linked-git"));
  writeFileSync(join(checkout, "linked", ".git"), "gitdir: ../linked-git\n");
  writeFileSync(join(checkout, ".gitmodules"), ["nested", "staged"].map(name => `[submodule "${name}"]\n\tpath = ${name}\n\turl = ./${name}\n\tupdate = !${program(join(checkout, "planted-update"), "update")}\n`).join(""));
  writeFileSync(join(checkout, ".gitattributes"), "* filter=x diff=x merge=x\n");
  writeFileSync(join(checkout, ".lfsconfig"), "[lfs]\n\turl = http://127.0.0.1:9/lfs\n");
  writeFileSync(join(checkout, "README.md"), "changed\n");
  symlinkSync("/etc/hostname", join(checkout, "link"));

  // The control: they are real, and ordinary Git starts them.
  execFileSync("git", ["status", "--porcelain"], { cwd: join(checkout, "nested"), stdio: "ignore" });
  expect(started()).not.toEqual([]);
  clear();

  const { reads, operations } = requests({ head: git(checkout, "rev-parse", "HEAD").trim(), chatId: randomUUID(), terminalId: randomUUID() });
  let answered = 0;
  const all = async (kind: "read" | "operate", names: Record<string, unknown>) => {
    for (const [name, params] of Object.entries(names)) {
      if (!/^(git|checkout)\./.test(name)) continue;
      const reply = await (kind === "read" ? w.read : w.operate)("priya", name, id, params);
      if (reply.ok) answered++;
      expect({ name, started: started() }).toEqual({ name, started: [] });
    }
  };
  const status = async () => (await w.must<{ indexFingerprint?: string }>(w.read("priya", "git.status", id, {}))).indexFingerprint;
  await all("read", reads);
  for (const paths of [["staged"], ["README.md", ".gitmodules", ".gitattributes"]]) await w.operate("priya", "git.stage", id, { paths });
  expect(started()).toEqual([]);
  // The others as links to commits of their own, as the host's Git would store them.
  for (const name of ["nested", "staged"]) git(checkout, "-c", "core.fsmonitor=false", "add", name);
  clear();
  await all("read", reads);
  const fingerprint = await status();
  await all("operate", JSON.parse(JSON.stringify(operations).replaceAll(/"expectedIndexFingerprint":"[0-9a-f]+"/g, `"expectedIndexFingerprint":"${fingerprint}"`)) as Record<string, unknown>);
  await all("read", reads);
  expect(answered).toBeGreaterThan(20);
  // A pipe where Git looks for its own files holds nobody up for long.
  mkdirSync(join(checkout, "pipes"));
  execFileSync("mkfifo", [join(checkout, "pipes", ".gitignore"), join(checkout, "pipes", ".gitattributes")]);
  await w.read("priya", "git.status", id, {});
  expect(started()).toEqual([]);
}, 170_000);
