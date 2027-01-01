import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { checkout } from "./host-checkout-fixture";

/** A computer whose repository names no author; `config` is its account's own ~/.gitconfig. */
async function computer(config: string, publishing = true) {
  const c = await checkout({ publishing });
  c.git(c.repo, "config", "--unset", "user.name");
  c.git(c.repo, "config", "--unset", "user.email");
  const home = join(c.folder, "account");
  mkdirSync(home);
  writeFileSync(join(home, ".gitconfig"), config);
  for (const [name, value] of Object.entries({ HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config") })) vi.stubEnv(name, value);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  return c;
}
type Computer = Awaited<ReturnType<typeof computer>>;
const NAMED = "[user]\n\tname = Ann\n\temail = ann@example.invalid\n";
const people = (c: Computer, sha = "HEAD") => c.git(c.path, "show", "-s", "--format=%an <%ae>, %cn <%ce>", sha);

async function staged(c: Computer) {
  writeFileSync(join(c.path, "README.md"), "changed\n");
  await c.change("git.stage", { paths: ["README.md"] });
  return { message: "Change", expectedIndexFingerprint: (await c.status()).indexFingerprint };
}

it.each([
  ["neither", ""],
  ["no email", "[user]\n\tname = Ann\n"],
  ["no name", "[user]\n\temail = ann@example.invalid\n"],
])("refuses a commit on a computer with %s, and changes nothing", async (_, config) => {
  const c = await computer(config);
  const commit = await staged(c), before = await c.status();
  const refused = c.change("git.commit", commit);
  await expect(refused).rejects.toMatchObject({ code: "git-identity-missing" });
  await expect(refused).rejects.toThrow("Git has no name and email on that computer. Set them there, then try again.");
  expect(c.head()).toBe(c.base);
  expect(await c.status()).toEqual(before);
});

it("refuses an email that Git makes up from the computer", async () => {
  const c = await computer("");
  c.git(c.repo, "config", "user.name", "Ann");
  // Stands in for a computer with a full network name.
  vi.stubEnv("EMAIL", "made-up@example.invalid");
  await expect(c.change("git.commit", await staged(c))).rejects.toMatchObject({ code: "git-identity-missing" });
  expect(c.head()).toBe(c.base);
});

it("logs a new branch without the computer's name, which Git may ask the network for", async () => {
  const c = await computer("");
  const logged = async (name: string) => {
    await c.change("git.createBranch", { name, expectedHead: c.base });
    return c.git(c.repo, "reflog", "show", "--format=%ge", name);
  };
  vi.stubEnv("EMAIL", undefined);
  expect(await logged("one")).toBe("host@zeros.local");
  vi.stubEnv("EMAIL", "ann@example.invalid");
  expect(await logged("two")).toBe("ann@example.invalid");
  c.git(c.repo, "config", "user.email", "work@example.invalid");
  expect(await logged("three")).toBe("work@example.invalid");
});

it("commits under the account's own name and email, which its host's own Git settings don't have", async () => {
  const c = await computer(NAMED);
  await c.change("git.commit", await staged(c));
  expect(people(c)).toBe("Ann <ann@example.invalid>, Ann <ann@example.invalid>");
});

it("prefers what the repository says, and takes only what it leaves out from the account", async () => {
  const c = await computer(NAMED);
  c.git(c.repo, "config", "user.email", "work@example.invalid");
  await c.change("git.commit", await staged(c));
  expect(people(c)).toBe("Ann <work@example.invalid>, Ann <work@example.invalid>");
});

it("takes nothing but the name and email from the account's settings", async () => {
  const c = await computer(NAMED + "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/gpg\n[core]\n\thooksPath = /nonexistent/hooks\n[i18n]\n\tcommitEncoding = ISO-8859-1\n");
  await c.change("git.commit", await staged(c));
  expect(c.git(c.path, "cat-file", "commit", "HEAD")).not.toMatch(/^(gpgsig|encoding)/m);
});

it("never gives a teammate's commit the account's name", async () => {
  const c = await computer(NAMED);
  await c.change("git.commit", await staged(c), { accountId: "a", githubUserId: "1", name: "Ben", email: "ben@example.invalid" });
  expect(people(c)).toBe("Ben <ben@example.invalid>, Ben <ben@example.invalid>");
});

const LISTED = { name: "Cleo", email: "cleo@example.invalid" };
it.each([
  ["nothing there names anybody", "", {}, "Cleo <cleo@example.invalid>"],
  ["there is only half a name", "[user]\n\tname = Ann\n", {}, "Cleo <cleo@example.invalid>"],
  ["the account has one", NAMED, {}, "Ann <ann@example.invalid>"],
  ["the repository has one", "", { "user.name": "Work", "user.email": "work@example.invalid" }, "Work <work@example.invalid>"],
])("commits under the listed name only where %s", async (_, config, repository, author) => {
  const c = await computer(config);
  for (const [name, value] of Object.entries(repository)) c.git(c.repo, "config", name, value);
  await c.change("git.commit", await staged(c), undefined, LISTED);
  expect(people(c)).toBe(`${author}, ${author}`);
});

it("commits everything for a pull request under the listed name", async () => {
  const c = await computer("");
  writeFileSync(join(c.path, "README.md"), "changed\n");
  const commit = async (listed?: typeof LISTED) =>
    c.port.commitEverything(c.nativeWorkspaceId, "web", "Change", (await c.port.publishFacts(c.nativeWorkspaceId, "web"))!, () => true, undefined, listed);
  expect(await commit()).toEqual({ state: "git-identity-missing" });
  expect(await commit(LISTED)).toMatchObject({ state: "committed" });
  expect(people(c)).toBe("Cleo <cleo@example.invalid>, Cleo <cleo@example.invalid>");
});

const commands = async (c: Computer) => {
  writeFileSync(join(c.path, "mine.txt"), "mine\n");
  c.git(c.path, "add", "mine.txt");
  c.git(c.path, "commit", "-q", "-m", "mine");
  const target = c.publish({ "theirs.txt": "theirs\n" }), expectedHead = c.head();
  const params = { expectedHead, expectedTarget: target, expectedIndexFingerprint: (await c.status()).indexFingerprint };
  return {
    "git.merge": { mode: "merge", expectedHead, expectedTarget: target },
    "git.rebase": params,
    "git.cherryPick": params,
    "git.revert": { ...params, expectedTarget: expectedHead },
  };
};

it.each(["git.merge", "git.rebase", "git.cherryPick", "git.revert"] as const)("%s needs a name and email too, and uses the account's", async operation => {
  const without = await computer("", operation === "git.merge");
  const params = (await commands(without))[operation], head = without.head();
  await expect(without.change(operation, params)).rejects.toMatchObject({ code: "git-identity-missing" });
  expect(without.head()).toBe(head);
  expect((await without.status()).operation).toBeNull();
  writeFileSync(join(without.folder, "account", ".gitconfig"), NAMED);
  await without.change(operation, params);
  expect(without.head()).not.toBe(head);
  // Moving a commit keeps who wrote it.
  const writer = operation === "git.merge" || operation === "git.revert" ? "Ann <ann@example.invalid>" : "Fixture <test@example.invalid>";
  expect(people(without)).toBe(writer + ", Ann <ann@example.invalid>");
});

it.each(["git.merge", "git.rebase", "git.cherryPick", "git.revert"] as const)("%s runs under the listed name where nothing there names anybody", async operation => {
  const c = await computer("", operation === "git.merge");
  await c.change(operation, (await commands(c))[operation], undefined, LISTED);
  expect(people(c)).toMatch(/, Cleo <cleo@example\.invalid>$/);
});
