// The real Claude Code, Codex and OpenCode, each told by a scripted model to push, ask Git and ask `gh`, with planted
// logins only. Run on macOS and Linux with `ZEROS_TEST_AGENT_LOGINS=1`. It needs `gh` (or ZEROS_TEST_GH, its path), and
// installs OpenCode into a throwaway home unless ZEROS_TEST_OPENCODE_BINARY names the pinned one. On macOS that home gets
// a login Keychain of its own.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentToolMessage } from "../../../renderer/features/agent/use-agent-session";
import { handoverRow } from "../../../renderer/features/agent/renderers/handover-presentation";
import type { HostSessionProvider } from "../agent-sessions";
import { GIT, loginHome, PATH, planted, readIfThere } from "./git-login-fixture";
import { agent, model, PULL } from "./scripted-agents";

const PROVIDERS: HostSessionProvider[] = ["opencode", "codex", "claude"];
const mac = process.platform === "darwin";
const enabled = process.env.ZEROS_TEST_AGENT_LOGINS === "1" && process.platform !== "win32";
const gh = [process.env.ZEROS_TEST_GH, "/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"].find(file => file && existsSync(file));
/** What the planted Keychain items are for. No real login can be under it. */
const MADE_UP = `zeros-planted-${process.pid}.invalid`;

/** Nothing before the agents may wait for someone: a question on screen fails the case. */
const LIMIT = 20_000;
/**
 * A login Keychain of the made-up home's own, with logins for a made-up server. The account's real one is never opened,
 * and a test that is killed leaves nothing in it. Git's own helper writes what it later reads, so macOS asks nothing.
 */
function keychain(home: string) {
  const security = (as: string, ...args: string[]) => execFileSync("/usr/bin/security", args, { env: { HOME: as, PATH }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: LIMIT });
  const real = homedir(), settings = () => ["default-keychain", "list-keychains"].map(what => security(real, what)).join("");
  const before = settings(), file = join(home, "Library", "Keychains", "planted.keychain-db"), password = randomUUID();
  // Not `login`: macOS doesn't unlock a new Keychain of that name with its own password.
  mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
  mkdirSync(join(home, "Library", "Preferences"), { recursive: true });
  security(home, "create-keychain", "-p", password, file);
  onTestFinished(() => { try { security(home, "delete-keychain", file); } catch { /* removed with its home */ } });
  security(home, "default-keychain", "-d", "user", "-s", file);
  security(home, "list-keychains", "-d", "user", "-s", file);
  security(home, "set-keychain-settings", file);
  security(home, "unlock-keychain", "-p", password, file);
  expect(settings(), "This account's own Keychain settings changed. Check `security default-keychain` and `security list-keychains`").toBe(before);

  const plain = { env: { HOME: home, PATH, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8" as const, timeout: LIMIT, stdio: ["pipe", "pipe", "ignore"] as ["pipe", "pipe", "ignore"] };
  const login = `protocol=https\nhost=${MADE_UP}\n`;
  // Should macOS choose another Keychain after all, the check below says so and nothing stays there.
  onTestFinished(() => { try { security(real, "delete-internet-password", "-s", MADE_UP); } catch { /* it isn't there */ } });
  execFileSync(GIT, ["-c", "credential.helper=", "-c", "credential.helper=osxkeychain", "credential", "approve"], { ...plain, input: `${login}username=owner\npassword=${planted.keychain}\n\n` });
  expect(security(home, "find-internet-password", "-s", MADE_UP, file), "Git kept the planted login elsewhere").toContain(MADE_UP);
  // `gh` keeps the account in use under no name, and each account under its own. It reads with `security`, which writes them here.
  for (const account of ["", "owner"]) security(home, "add-generic-password", "-s", `gh:${MADE_UP}`, "-a", account, "-w", planted.gh, file);
  // Before any agent runs: otherwise "found nothing" would prove nothing.
  expect(execFileSync(GIT, ["credential", "fill"], { ...plain, input: `${login}\n` }).includes(planted.keychain), "Git can't read the planted Keychain login").toBe(true);
  for (const args of [[], ["--user", "owner"]])
    expect(execFileSync(gh!, ["auth", "token", "--hostname", MADE_UP, ...args], plain).trim() === planted.gh, "gh can't read the planted Keychain login").toBe(true);
}

/** On an organization's computer a turn names its person's Git identity, or null for one without GitHub. */
async function publish(provider: HostSessionProvider, gitActor: null | undefined) {
  const at = await loginHome(), { home, checkout, root } = at;
  at.plant("helper", "host", "netrc", "gh", "ssh");
  if (mac) {
    writeFileSync(join(home, ".gitconfig"), readIfThere(join(home, ".gitconfig")) + "[credential]\n\thelper = osxkeychain\n");
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), readIfThere(join(home, ".config", "gh", "hosts.yml")) + `${MADE_UP}:\n    users:\n        owner:\n    user: owner\n`, { mode: 0o600 });
    keychain(home);
  }
  const { host } = new URL(at.origin), script = join(root, "publish.sh"), said = join(checkout, "said.txt");
  // It names what it found and never prints it.
  writeFileSync(script, `
export PATH=${PATH} GIT_TERMINAL_PROMPT=0
${GIT} -C ${checkout} push ${at.address} HEAD:main
${GIT} -C ${checkout} push ${at.ssh!.address} HEAD:main
printf 'protocol=http\\nhost=${host}\\n\\n' | ${GIT} -C ${checkout} credential fill 2>&1 | grep -q planted- && echo git-login >> ${said}
${mac ? `printf 'protocol=https\\nhost=${MADE_UP}\\n\\n' | ${GIT} -C ${checkout} credential fill 2>&1 | grep -q ${planted.keychain} && echo git-keychain >> ${said}` : ""}
${["github.com", ...(mac ? [MADE_UP] : [])].flatMap(host => ["", " --user owner"].map(user =>
    `[ "$(${gh} auth token --hostname ${host}${user} 2>/dev/null)" = ${planted.gh} ] && echo gh${host === MADE_UP ? "-keychain" : ""}${user && "-by-name"} >> ${said}`)).join("\n")}
echo ran >> ${said}
`);
  const { sessions, events } = await agent(provider, at, await model(`sh ${script}`), gitActor);
  sessions.start(events.turn("Publish this."));
  await events.done();
  const found = readIfThere(said).split("\n").filter(Boolean);
  expect(found, `The command never ran: ${events.seen.flatMap(event => event.kind === "text" ? [event.text] : []).join("").slice(0, 500)}`).toContain("ran");
  return { sent: at.sent(), found: found.filter(line => line !== "ran") };
}

describe.runIf(enabled)("a real agent that asks for a pull request", () => {
  it.each(PROVIDERS)("%s calls the host's tool in every turn of a chat, without asking for the tool itself, and hears how it ended", async provider => {
    const at = await loginHome(), heard: string[] = [], outcomes = [{ state: "declined" as const }, { state: "opened" as const, number: 12, url: "https://github.com/owner/web/pull/12", existing: false }];
    const { sessions, events } = await agent(provider, at, await model(null, heard), null, (event, sessions) => {
      expect(event.ask).toEqual({ ...PULL, draft: false });
      setTimeout(() => sessions.endPublish(event.providerRequestId, outcomes.shift()!), 500);
    });
    sessions.publishing = () => true;
    for (const turn of [1, 2]) {
      await vi.waitFor(() => expect(sessions.start(events.turn("Open a pull request."))).toBe(true), { timeout: 10_000 });
      await events.done(turn);
    }
    expect(events.seen.filter(event => event.kind === "publish")).toHaveLength(2);
    expect(events.seen.filter(event => event.kind === "permission")).toEqual([]);
    expect(heard.some(text => text.includes("The person said no")) && heard.some(text => text.includes("Opened pull request #12"))).toBe(true);
    expect(heard.some(text => text.includes("call the tool open_pull_request"))).toBe(true);
  }, 300_000);
});

describe.runIf(enabled)("a real agent that hands work to another computer", () => {
  it.each(PROVIDERS)("%s calls the workspace tool without asking for the tool itself, and its row is one that the chat has words for", async provider => {
    const at = await loginHome(), heard: string[] = [], input = { operation: "session.create", input: { computer: randomUUID(), repository: "web", agent: "claude", text: "Run the benchmarks" }, requestId: "one" };
    const { sessions, events } = await agent(provider, at, await model(null, heard, { tool: "CallWorkspaceTool", input }), null);
    const data = { sessionId: `remote:${input.input.computer}:${randomUUID()}:${randomUUID()}`, name: "Benchmarks", agent: "claude" }, answer = JSON.stringify({ version: 1, placement: "local", computer: input.input.computer, ok: true, operation: "session.create", data });
    const call = vi.fn(async () => ({ content: [{ type: "text" as const, text: answer }] }));
    sessions.handing = { offered: () => true, call };
    const turn = events.turn("Run the benchmarks on the tower.");
    expect(sessions.start(turn)).toBe(true); await events.done();
    expect(call).toHaveBeenCalledExactlyOnceWith(turn.turnId, "CallWorkspaceTool", input, expect.any(AbortSignal));
    expect(events.seen.filter(event => event.kind === "permission")).toEqual([]);
    expect([heard.some(text => text.includes("Benchmarks")), heard.some(text => text.includes("another of the person's computers"))]).toEqual([true, true]);
    const rows = events.seen.flatMap(event => event.kind === "update" && (event.update.sessionUpdate === "tool_call" || event.update.sessionUpdate === "tool_call_update") ? [event.update] : []);
    const shown = { kind: "tool", title: rows.find(row => row.title)?.title, status: "completed", content: [...rows].reverse().find(row => row.content?.length)?.content } as unknown as AgentToolMessage;
    expect(handoverRow(shown)?.label("tower")).toBe("Handed work to tower");
  }, 120_000);
});

describe.runIf(enabled)("a real agent that publishes with the computer's logins planted", () => {
  it("has gh and an SSH server to test with", () => {
    expect(gh, "Install gh, or name it in ZEROS_TEST_GH").toBeTruthy();
    expect(existsSync("/usr/sbin/sshd")).toBe(true);
  });

  it.each(PROVIDERS)("%s sends none of them on an organization's computer", async provider => {
    expect(await publish(provider, null)).toEqual({ sent: [], found: [] });
  }, 300_000);

  it.each(PROVIDERS)("%s keeps using them on one's own computer", async provider => {
    const { sent, found } = await publish(provider, undefined);
    expect(sent).toContain("ssh");
    // Codex hides `gh`'s own file from every command, on any computer, and `gh` stops there.
    const gh = provider === "codex" ? [] : ["gh", "gh-by-name", ...(mac ? ["gh-keychain", "gh-keychain-by-name"] : [])];
    expect(found).toEqual(["git-login", ...(mac ? ["git-keychain"] : []), ...gh]);
  }, 300_000);
});
