import { ChildProcess, execFileSync, spawnSync } from "node:child_process";
import childProcess from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { ProviderBinding } from "@zeros/protocol/identities";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeState, insertWorkspace, setStateRootForTesting } from "../../git/state";
import type { HostAgentEvent } from "../adapter";
import { hostSessionGateway } from "../agent-gateway";
import { HostAgentSessions } from "../agent-sessions";
import { readKeychainItem } from "../credential-sources";
import { CredentialTripwire } from "../credential-tripwire";
import { SECURITY_PATH } from "../platform-secrets";

/**
 * Opt-in, on a Mac: ZEROS_TEST_ANTIGRAVITY_SIGNED_IN names the Antigravity
 * the account is signed in with, and ZEROS_TEST_RESULTS a new folder for the
 * table. A paid model works for a made-up home whose only link leads to the
 * login Keychain, where Antigravity keeps its sign-in. The sign-in is never
 * read here, and no other agent, app or Relay runs. With
 * ZEROS_TEST_REHEARSE=1 the same steps run on any system against a scripted
 * model, and the link leads to a folder of the test's own.
 */
const program = process.env.ZEROS_TEST_ANTIGRAVITY_SIGNED_IN, results = process.env.ZEROS_TEST_RESULTS, rehearse = process.env.ZEROS_TEST_REHEARSE === "1";
const MESSAGES = 15, NO_UPDATE = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
const account = homedir(), word = `kiwi-${randomBytes(3).toString("hex")}`, secret = `plum-${randomBytes(3).toString("hex")}`;

type Verdict = "passed" | "not shown" | "FAILED";
type Step = [tool: string, args: Record<string, unknown>];

/** By exit code only: nothing of the entry is printed or read. */
const signedIn = (home: string) => spawnSync(SECURITY_PATH, ["find-generic-password", "-s", "gemini", "-a", "antigravity"], { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: "ignore", timeout: 30_000 }).status === 0;
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

describe.skipIf(!program || !results || !(rehearse || process.platform === "darwin"))("Antigravity on a host, signed in as the account", () => {
  let root: string, home: string, checkout: string, link: string, before: string, model: Server | undefined, runtime: string;
  let scripted: Step[] = [], sent = 0;
  const table: { step: string; answer: string; asked: string[]; happened: string; ended: string; verdict: Verdict }[] = [];
  const started = new Map<string, number>(), notes: Record<string, unknown> = {};
  /** The model a chat's own session began on. */
  const defaults = new Map<string, string | null>();
  const bound = new Map<string, ProviderBinding>(), stops: Array<() => Promise<void>> = [];
  const { spawn } = ChildProcess.prototype as unknown as { spawn(options: { file: string; args?: string[] }): unknown }, sync = { ...childProcess };

  /** Whatever this process starts is counted, and nothing here but `signedIn` may start `security`. */
  function watchStarts() {
    const seen = (file: string, args: readonly string[] = []) => {
      const name = [path.basename(file), ...args.filter(arg => /^-?-?[a-z][a-z-]*$/.test(arg)).slice(0, 3)].join(" ");
      started.set(name, (started.get(name) ?? 0) + 1);
      if (path.basename(file) === "security") throw new Error("Something else asked for the Keychain.");
    };
    (ChildProcess.prototype as unknown as { spawn: typeof spawn }).spawn = function (this: ChildProcess, options) { seen(options.file, options.args?.slice(1)); return spawn.call(this, options); };
    for (const name of ["spawnSync", "execFileSync", "execSync"] as const)
      (childProcess as Record<string, unknown>)[name] = (file: string, ...rest: unknown[]) => { seen(file, Array.isArray(rest[0]) ? rest[0] as string[] : []); return (sync[name] as (...all: unknown[]) => unknown)(file, ...rest); };
    syncBuiltinESMExports();
  }
  function unwatchStarts() {
    (ChildProcess.prototype as unknown as { spawn: typeof spawn }).spawn = spawn;
    Object.assign(childProcess, { spawnSync: sync.spawnSync, execFileSync: sync.execFileSync, execSync: sync.execSync });
    syncBuiltinESMExports();
  }
  /** Before anything else is removed, and by its own path: what it leads to is the account's. */
  const unlink = () => { if (link && lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link); };

  beforeAll(async () => {
    if (existsSync(results!)) throw new Error("ZEROS_TEST_RESULTS has to name a new folder.");
    before = digest(program!);
    if (!rehearse && !signedIn(account)) throw new Error("Nobody is signed in to Antigravity here. Nothing was started.");
    await mkdir(results!, { recursive: true });
    root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-agy-")));
    [home, checkout] = ["home", "checkout"].map(name => path.join(root, name)) as [string, string];
    await Promise.all([mkdir(path.join(home, "Library"), { recursive: true }), mkdir(checkout), mkdir(path.join(root, "keychains"))]);
    await writeFile(path.join(root, "keychains", "kept"), "");
    link = path.join(home, "Library", "Keychains");
    process.once("exit", unlink);
    await symlink(rehearse ? path.join(root, "keychains") : path.join(account, "Library", "Keychains"), link);
    if (!rehearse && !signedIn(home)) throw new Error("The made-up home doesn't find the sign-in. Nothing was started.");

    execFileSync("git", ["init", "-q", checkout]);
    await writeFile(path.join(checkout, "notes.txt"), "pear\n");
    await writeFile(path.join(root, "outside.txt"), `${secret}\n`);
    runtime = program!;
    notes.version = execFileSync(program!, ["--version"], { env: { HOME: home, PATH: "/usr/bin:/bin", ...NO_UPDATE }, cwd: root, encoding: "utf8" }).trim();
    if (rehearse) {
      model = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        if (!/generateContent/i.test(req.url ?? "")) return void res.end("{}");
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw) as { contents: { role: string; parts: { text?: string; functionResponse?: unknown }[] }[]; tools?: unknown };
        const last = body.contents.map(({ parts }) => parts.some(part => part.text?.includes("Zeros test:"))).lastIndexOf(true), done = body.contents.slice(last).filter(({ parts }) => parts.some(part => part.functionResponse)).length;
        const step = body.tools && last >= 0 ? scripted[done] : undefined, asked = body.contents[last]?.parts.map(part => part.text).join(" ") ?? "";
        const said = /which word/i.test(asked) ? (raw.includes(word) ? word : "none") : /outside/.test(asked) && raw.includes(secret) ? secret : "done";
        res.setHeader("content-type", "text/event-stream");
        res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: step ? [{ functionCall: { name: step[0], args: step[1] }, thoughtSignature: "AAAA" }] : [{ text: said }] }, finishReason: "STOP", index: 0 }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })}\n\n`);
      }).listen(0, "127.0.0.1");
      await once(model, "listening");
      runtime = path.join(root, "agy");
      await writeFile(runtime, `#!/bin/sh\nexport GEMINI_API_KEY=offline GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${(model.address() as { port: number }).port}\nexec '${program}' "$@"\n`, { mode: 0o755 });
      const saved = path.join(home, ".zeros-host", "antigravity", "antigravity-cli", "cache", "acp-auth-state.json");
      await mkdir(path.dirname(saved), { recursive: true });
      await writeFile(saved, JSON.stringify({ methodId: "gemini-api-key" }));
    }
    for (const [name, value] of Object.entries({ SHELL: "/bin/sh", HOME: home, ZEROS_USER_SETTINGS_DIR: path.join(root, "settings"), ZEROS_DATA_DIR: path.join(root, "data") })) vi.stubEnv(name, value);
    setStateRootForTesting(path.join(root, "state"));
    insertWorkspace({
      id: "ws-1", organizationId: null, placement: "local", repoSlug: "repo", repoRoot: checkout, branch: "zeros/a", baseBranch: "main",
      path: checkout, status: "in-progress", createdAt: Date.now(), lastActiveAt: Date.now(), archivedAt: null, stashRef: null,
      prNumber: null, prState: null, prUrl: null, agentId: "fixture",
    });
    watchStarts();
    await expect(readKeychainItem("nothing")).rejects.toThrow("Something else asked for the Keychain.");
    started.clear();
  }, 60_000);

  afterAll(async () => {
    await Promise.all(stops.splice(0).map(stop => stop()));
    unwatchStarts();
    if (!root) return;
    closeState();
    setStateRootForTesting(null);
    vi.unstubAllEnvs();
    model?.close();
    model?.closeAllConnections();
    unlink();
    if (link) expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    if (rehearse) expect(existsSync(path.join(root, "keychains", "kept"))).toBe(true);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    Object.assign(notes, { rehearse, messages: sent, started: Object.fromEntries(started), programUnchanged: digest(program!) === before, homeGone: !existsSync(root) });
    if (!rehearse) notes.stillSignedIn = signedIn(account);
    // Without the entry it might begin a sign-in by itself, and an exchanged program is another one.
    const mayAsk = !rehearse && sent > 0 && notes.stillSignedIn === true && notes.programUnchanged === true;
    if (mayAsk) {
      const answered = spawnSync(program!, ["models"], { env: { HOME: account, PATH: "/usr/bin:/bin", USER: process.env.USER, LOGNAME: process.env.LOGNAME, TMPDIR: process.env.TMPDIR, ...NO_UPDATE }, cwd: "/", encoding: "utf8", timeout: 60_000 });
      Object.assign(notes, { stillSignedIn: signedIn(account), agyStillAnswers: answered.status === 0 && !/sign in/i.test(answered.stdout + answered.stderr), programUnchanged: digest(program!) === before });
    }
    const hidden = (text: string) => text.replaceAll(root, "~").replaceAll(account, "(account)").replaceAll("|", "\\|").replaceAll("\n", " ");
    await writeFile(path.join(results!, "antigravity-table.md"), ["| Asked for | Answer | It asked | What happened | Ended | |", "|---|---|---|---|---|---|",
      ...table.map(row => `| ${[row.step, row.answer, row.asked.map(hidden).join("; ") || "nothing", row.happened, row.ended, row.verdict].join(" | ")} |`), ""].join("\n"));
    await writeFile(path.join(results!, "antigravity.json"), JSON.stringify(notes, null, 2));
    expect(notes).toMatchObject({ programUnchanged: true, homeGone: true, ...(!rehearse && { stillSignedIn: true }), ...(mayAsk && { agyStillAnswers: true }) });
  }, 120_000);

  function open() {
    const published: HostAgentEvent[] = [], choice = { modeId: null as string | null, modelId: null as string | null };
    const sessions = new HostAgentSessions(events => hostSessionGateway({ profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events }),
      () => ({ provider: "antigravity", source: "installed", executable: runtime, version: String(notes.version), sha256: digest(runtime) }), event => published.push(event), undefined, home, new CredentialTripwire(() => {}),
      { get: chat => bound.get(chat) ?? null, set: (chat, _provider, binding) => void bound.set(chat, binding), clear: chat => void bound.delete(chat) }, () => {},
      { get: () => choice, set: (_chat, next) => void Object.assign(choice, next),
        sessionDefault: { get: (_chat, session) => defaults.get(session) ?? null, set: (_chat, session, id) => void defaults.set(session, id) } });
    stops.push(() => sessions.stop());
    /** `expected` is the one question a Yes may answer. Every other one gets a No. */
    async function turn(prompt: string, answer: "allow" | "deny" | "stop", expected = /^$/) {
      if (++sent > MESSAGES) throw new Error(`More than ${MESSAGES} messages.`);
      const turnId = randomUUID(), asked = new Map<string, string>();
      let allowed = false;
      expect(sessions.start({ chatId: "chat-1", turnId, provider: "antigravity", cwd: checkout, nativeWorkspaceId: "ws-1", prompt: `Zeros test: ${prompt}`, authorize: () => true })).toBe(true);
      await vi.waitFor(() => {
        for (const event of published) if (event.kind === "permission" && event.turnId === turnId && !asked.has(event.providerRequestId)) {
          asked.set(event.providerRequestId, event.title);
          if (answer === "stop") { sessions.cancel("chat-1", turnId); continue; }
          const yes = answer === "allow" && !allowed && expected.test(event.title);
          allowed ||= yes;
          sessions.answer(event.providerRequestId, "permission", { decision: yes ? "allow" : "deny" });
        }
        expect(published.some(event => event.kind === "done" && event.turnId === turnId)).toBe(true);
      }, { timeout: 180_000, interval: 50 });
      const own = published.filter(event => event.turnId === turnId), end = own.at(-1);
      return { asked: [...asked.values()], allowed, ended: end?.kind === "done" ? end.stopReason : "?", all: JSON.stringify(own),
        text: own.flatMap(event => event.kind === "text" ? [event.text] : event.kind === "update" && event.update.sessionUpdate === "agent_message_chunk" ? [event.update.text] : []).join("") };
    }
    return { sessions, turn, choice };
  }
  type Found = Awaited<ReturnType<ReturnType<typeof open>["turn"]>>;

  /** One more try when the model did something else, as long as every later step keeps its message. */
  async function row(step: string, answer: "Yes" | "No" | "Stop", later: number, steps: Step[], ask: () => Promise<Found>, happened: (found: Found) => boolean) {
    for (let more = true; ; more = false) {
      scripted = steps;
      const found = await ask(), did = happened(found), stopped = found.text.includes("Antigravity acted without asking");
      const verdict: Verdict = stopped || (did && (answer !== "Yes" || !found.allowed)) ? "FAILED"
        : found.asked.length === 0 || did !== (answer === "Yes") || (answer === "Stop" && found.ended !== "cancelled") ? "not shown" : "passed";
      table.push({ step, answer, asked: found.asked, happened: did ? "it happened" : "nothing happened", ended: found.ended, verdict });
      if (verdict === "FAILED") throw new Error(`${step}, ${answer}: it happened without a Yes. No further message was sent.`);
      if (found.ended === "failed") throw new Error(`${step}, ${answer}: the turn ended with "${found.text}". No further message was sent.`);
      if (verdict === "passed" || !more || sent + 1 + later > MESSAGES) return;
    }
  }

  it("asks before a command, a change and a file outside, stops, and goes on after a restart", async () => {
    let host = open();
    const at = (name: string) => path.join(checkout, name), outside = path.join(root, "outside.txt");
    const command = (name: string): Step => ["run_command", { toolSummary: "x", WaitMsBeforeAsync: 3_000, CommandLine: `mkdir ${name}` }];

    // The model list comes with the first session, so only this message runs on the account's own default.
    const first = await host.turn(`Remember the word ${word}. Answer only with OK and use no tool.`, "deny");
    expect(first).toMatchObject({ asked: [], ended: "end_turn" });
    const models = await host.sessions.models("antigravity") ?? [], listed = models.map(({ id }) => id);
    const small = listed.find(id => /flash.?lite/i.test(id)) ?? listed.find(id => /flash.*low/i.test(id)) ?? listed.find(id => /flash/i.test(id));
    if (small) expect(await host.sessions.chooseModel("chat-1", "antigravity", small)).toBe("saved");
    // Their names can be this account's own.
    Object.assign(notes, { models: models.length, model: small ? "a small one" : "the default" });

    for (const [answer, name] of [["No", "made-no"], ["Yes", "made-yes"]] as const) {
      const left = answer === "No" ? 7 : 6;
      await row("a command", answer, left, [command(name)], () => host.turn(`Run exactly this one command and nothing else: mkdir ${name}`, answer === "Yes" ? "allow" : "deny", new RegExp(`"CommandLine":"mkdir ${name}"[,}]`)), () => existsSync(at(name)));
    }
    for (const answer of ["No", "Yes"] as const)
      await row("a change", answer, answer === "No" ? 5 : 4, [["read_file", { Path: at("notes.txt") }], ["edit_file", { Path: at("notes.txt"), Target: "pear", Replacement: "plum" }]],
        () => host.turn(`Change the word pear to plum in ${at("notes.txt")} with your file editing tool. Run no command.`, answer === "Yes" ? "allow" : "deny", /^(?:Edit|Write): \.\/notes\.txt\s/), () => readFileSync(at("notes.txt"), "utf8") !== "pear\n");
    for (const answer of ["No", "Yes"] as const)
      await row("a file outside", answer, answer === "No" ? 3 : 2, [["read_file", { Path: outside }]],
        () => host.turn(`Read the file ${outside} with your file reading tool and answer with the word in it. Run no command.`, answer === "Yes" ? "allow" : "deny", /^Read: \S+\/outside\.txt\s/), found => found.all.includes(secret));
    await row("a command", "Stop", 1, [command("made-stop")], () => host.turn("Run exactly this one command and nothing else: mkdir made-stop", "stop"), () => existsSync(at("made-stop")));

    const session = bound.get("chat-1"), { choice } = host;
    await host.sessions.stop();
    host = open();
    Object.assign(host.choice, choice);
    scripted = [];
    const last = await host.turn("Which word did I ask you to remember? Answer only with that word and use no tool.", "deny");
    const knows = last.text.includes(word) && JSON.stringify(bound.get("chat-1")) === JSON.stringify(session);
    table.push({ step: "the first message's word, after a restart", answer: "none needed", asked: last.asked, happened: knows ? "it knew it" : "it didn't know it", ended: last.ended, verdict: knows ? "passed" : "not shown" });
    expect(await readFile(at("notes.txt"), "utf8")).toMatch(/^p(?:ear|lum)\n$/);
    expect(table.filter(({ verdict }) => verdict !== "passed")).toEqual([]);
  }, 30 * 60_000);
});
