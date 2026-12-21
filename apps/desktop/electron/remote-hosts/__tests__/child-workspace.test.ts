import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { startInstalledHost } from "../host-install";
import { releaseFixture } from "./installation-fixtures";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { bundle, config } from "../../../../../apps/relay/test/staging-worker";
import { localRuntime } from "../../../../../apps/relay/test/workerd";
import { provision, rehearsal } from "../../../../../apps/relay/test/staging-run";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { RelayChildLink } from "../../../src/engine/transport/relay-child";
import { downloadFile, uploadFile } from "../checkout-transfer";
import { RemoteHostController, type RemoteHostEventView } from "../controller";
import { DevControllerRelay } from "../controller-relay";
import { registerDevRoom, RelayConnector } from "../relay-connector";
import { hostLaunchKeys } from "../host-launch-keys";
import { fixtureSealing, testController } from "./controller-fixtures";
import { resolveClaudeCli } from "../../../src/engine/agents/adapters/claude-sdk/binary-resolver";

type ClaudeEdit = { path: string; old_string: string; new_string: string };

/**
 * A synthetic Anthropic endpoint on loopback: each request that offers tools
 * gets the next scripted edit, in the session's own working directory, and
 * anything else a short reply. No login and no external model request.
 */
async function claudeModel(folder: string) {
  const cli = resolveClaudeCli().path;
  if (!cli) throw new Error("The pinned Claude Code runtime is not installed.");
  const home = join(folder, "claude-home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const edits: ClaudeEdit[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (!req.url?.startsWith("/v1/messages")) return void res.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { tools?: unknown[] };
    // Claude Code names the session's folder in its system prompt.
    const cwd = /Primary working directory: ([^\s"\\]+)/.exec(JSON.stringify(body))?.[1];
    const next = body.tools?.length && cwd ? edits.shift() : undefined;
    const input = next && { file_path: join(cwd!, next.path), old_string: next.old_string, new_string: next.new_string };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type: string, fields: object = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    event("message_start", { message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-haiku-4-5",
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
    event("content_block_start", { index: 0, content_block: input ? { type: "tool_use", id: `toolu_${randomUUID()}`, name: "Edit", input: {} } : { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: input ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: "done" } });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason: input ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    event("message_stop");
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const model = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const supervisor = fileURLToPath(new URL("../../../src/engine/agents/containment/host-process-supervisor.mjs", import.meta.url));
  return { setup: { cli, model, home, supervisor }, edits, close: () => { server.close(); server.closeAllConnections(); } };
}

it("pairs, edits and resumes a workspace on an offline child without a local listener", async () => {
  const hostKey = generateDeviceKey().signer;
  const controllerKey = generateDeviceKey().signer;
  const run = { ...provision("free"), participants: { host: hostKey.publicKey, controller: controllerKey.publicKey } };
  const worker = await bundle(run);
  const settings = config(run, true);
  const runtime = localRuntime(worker.dir, readFileSync(join(worker.dir, settings.main), "utf8"), settings.vars);
  onTestFinished(async () => { await runtime.dispose(); worker.dispose(); });
  const { origin } = await runtime.ready;
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "h-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const profile = { userData: join(folder, "private"), account: "owner", installation: randomUUID(),
    environment: "staging" as const, sealing: fixtureSealing() };
  const keys = await hostLaunchKeys(profile, "provision");
  const roomKey = keys.roomKey;
  const slot = await rehearsal(origin, run).reserveFor(0, roomKey.publicKey);
  const { roomId } = slot;
  const bwrap = process.platform === "linux" ? process.env.ZEROS_TEST_BWRAP : undefined;
  const macShell = process.platform === "darwin" && process.env.ZEROS_TEST_MAC_SHELL === "1";
  const shellEnabled = !!bwrap || macShell;
  // Opt-in: after the restart, a chat runs the pinned Claude Code as a host session against a synthetic loopback model.
  const claudeRun = process.env.ZEROS_TEST_CLAUDE_SDK === "1";
  if (claudeRun && !shellEnabled) throw new Error("A Claude session test requires an isolated shell");
  const claude = claudeRun ? await claudeModel(folder) : undefined;
  if (claude) onTestFinished(() => claude.close());
  const reports: Record<string, unknown> = {};
  let finish: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try { await finish?.(); } finally { expect((await slot.remove()).status).toBe(204); }
  });
  // Sign the bundled engine with a fresh test key. The harness supplies
  // trusted native modules from this checkout separately, as a package would.
  const load = createRequire(import.meta.url);
  const bundleHost = await build({
    entryPoints: [join(__dirname, "../../../src/engine/transport/__tests__/relay-workspace-host.ts")],
    bundle: true, platform: "node", format: "cjs", target: "node22", write: false,
    // As the host package builds its engine: the Cursor SDK isn't bundled, nor jsonc-parser's UMD entry.
    external: ["bun:sqlite", "@cursor/sdk"], alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
    define: { "import.meta.url": "entryUrl" },
    banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
    plugins: [{ name: "host-modules", setup(builder) {
      builder.onResolve({ filter: /^(better-sqlite3|node-pty|@anthropic-ai\/claude-agent-sdk)$/ },
        ({ path }) => ({ path: load.resolve(path), external: true }));
    } }],
  });
  const installer = releaseFixture(bundleHost.outputFiles[0]!.text, 1, "staging");
  const runHost = async (mode: "provision" | "resume", agentOwner?: import("@zeros/protocol/remote-host").RemotePrincipal) => {
    const { roomKey, unlock } = mode === "provision" ? keys : await hostLaunchKeys(profile, mode);
    const token = randomToken(32);
    const stop = new AbortController();
    for (const k of Object.keys(reports)) delete reports[k];
    const initialize = (child: ChildProcess) => {
      child.on("message", message => {
        if (message && typeof message === "object" && !("channel" in message)) Object.assign(reports, message);
      });
      child.send({ claude: agentOwner && claude?.setup, agentOwner, bwrap, macShell, token, roomId, roomKey: roomKey.publicKey, folder, unlock, mode },
        () => unlock.fill(0));
    };
    const host = await startInstalledHost({ ...installer, root: join(folder, "runtime"), environment: "staging",
      signal: stop.signal, current: () => true, initialize });
    const { child } = host;
    const link = new RelayChildLink(child);
    const connection: { current?: RelayConnector } = {};
    finish = async () => {
      stop.abort();
      await connection.current?.ended;
      const code = await host.stop();
      link.close();
      expect(code).toBe(0);
    };
    expect(installer.download).toHaveBeenCalledTimes(1);
    const options = { enabled: true, roomId, token, slot: slot.slot, runtimeDir: "", roomKey, link,
      staging: { origin, signer: hostKey }, signal: stop.signal };
    if (mode === "provision") await registerDevRoom(options, slot.ticket);
    connection.current = await RelayConnector.connect(options);
    child.send({ action: mode === "provision" ? "invite" : "publish" });
    await expect.poll(() => !!(reports.invitation || reports.published)).toBe(true);
    return child;
  };
  const child = await runHost("provision");
  const open = () => { throw new Error("unexpected SSH"); };
  const c = await testController(open);
  const relay = new DevControllerRelay({ enabled: true, staging: { origin, signer: controllerKey },
    keys: c.keys, store: c.store, sealing: c.sealing });
  const client = new RemoteHostController({ ...c, open, relay });
  onTestFinished(() => { client.shutdown(); rmSync(c.dir, { recursive: true, force: true }); });
  let hostId = "";
  const paired = await client.pairRelay({
    invitation: reports.invitation, source: "copied-text", controllerName: "Controller", label: "Worker",
    confirmCode: async view => {
      hostId = view.hostId;
      child.send({ action: "approve", controllerKey: view.controllerKey, code: view.code });
      return true;
    },
  });
  expect(paired.ok).toBe(true);
  const events: RemoteHostEventView[] = [];
  const connect = async () => {
    const result = await client.connect(hostId, { onEvent: e => events.push(e) });
    if (!result.ok) throw new Error(result.reading.cause);
    return result.session;
  };
  const initial = await connect();
  const created = await initial.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" });
  expect(reports.diagnostic).toBeUndefined();
  expect(created.ok).toBe(true);
  const { workspaceId } = created.result as { workspaceId: string };
  const dest = { kind: "workspace" as const, hostId, workspaceId };
  const chatId = randomUUID();
  expect((await initial.operate("chats.upsert", dest, { chat: { chatId } })).ok).toBe(true);
  expect((await initial.operate("AGENT_PROMPT", dest, { chatId, prompt: "Fixture edit" })).ok).toBe(true);
  await expect.poll(() => events.map(e => e.kind), { timeout: 8000 }).toContain("permission");
  const prompt = events.find(e => e.kind === "permission");
  if (!prompt || prompt.kind !== "permission") throw new Error("missing permission");
  initial.close();
  await initial.ended;
  const resumed = await connect();
  expect(resumed.mode).toBe("replayed");
  const { kind, turnId, requestId, resolverEpoch } = prompt;
  expect((await resumed.answer({ destination: { hostId, workspaceId }, kind, turnId, requestId, resolverEpoch },
    { decision: "allow" })).ok).toBe(true);
  await expect.poll(() => events.map(e => e.kind), { timeout: 8000 }).toContain("done");
  expect(await resumed.read("git.diff", dest)).toMatchObject({ ok: true, result: { files: [{ path: "README.md" }] } });
  expect(await resumed.read("checkout.list", dest)).toMatchObject({ ok: true, result: { paths: ["README.md"] } });
  const file = await resumed.read("checkout.read", dest, { path: "README.md" });
  expect(file).toMatchObject({ ok: true, result: { path: "README.md", text: expect.stringContaining("Zeros fixture") } });
  const { digest } = file.result as { digest: string };
  const save = { path: "README.md", text: "Edited from the controller.\n", expectedDigest: digest };
  expect(await resumed.operate("checkout.write", dest, save)).toMatchObject({ ok: true });
  expect(await resumed.operate("checkout.write", dest, { ...save, text: "stale" })).toMatchObject({ ok: false });
  expect(await resumed.read("checkout.read", dest, { path: save.path })).toMatchObject({ result: { text: save.text } });
  const status = async () => {
    const result = await resumed.read("git.status", dest);
    expect(result.ok).toBe(true);
    return result.result as { indexFingerprint: string; files: unknown[] };
  };
  const changed = await status();
  expect(changed.files).toEqual([{ path: save.path, index: " ", worktree: "M" }]);
  const paths = [save.path];
  const stage = async () => resumed.operate("git.stage", dest, { paths });
  expect(await stage()).toMatchObject({ ok: true });
  const staged = await status();
  expect(await resumed.read("git.changeCounts", dest)).toMatchObject({
    result: { all: 1, uncommitted: 1, staged: 1, unstaged: 0 },
  });
  expect(await resumed.read("git.changeLineCounts", dest)).toMatchObject({ result: { additions: 1, deletions: 1 } });
  expect(staged.files).toEqual([{ path: save.path, index: "M", worktree: " " }]);
  expect(await resumed.operate("git.unstage", dest, { paths })).toMatchObject({ ok: true });
  expect((await status()).files).toEqual(changed.files);
  expect(await stage()).toMatchObject({ ok: true });
  const commit = (expectedIndexFingerprint: string) => resumed.operate("git.commit", dest, {
    message: "Save changes", expectedIndexFingerprint,
  });
  expect(await commit(changed.indexFingerprint)).toMatchObject({ ok: false });
  const published = await commit(staged.indexFingerprint);
  expect(published).toMatchObject({ ok: true, result: { sha: expect.any(String) } });
  const { sha } = published.result as { sha: string };
  const selected = { sha, path: save.path };
  expect(await resumed.read("git.show", dest, selected)).toMatchObject({ ok: true, result: { ...selected, text: save.text } });
  expect(await resumed.read("git.show", dest, { ...selected, path: "../README.md" })).toMatchObject({ ok: false });
  expect(await resumed.read("git.blame", dest, selected)).toMatchObject({ ok: true, result: {
    ...selected, lines: [{ line: 1, sha }],
  } });
  for (const operation of ["git.createBranch", "git.tagCreate"]) {
    expect(await resumed.operate(operation, dest, { name: "test..ref", expectedHead: sha })).toMatchObject({ ok: false });
    const ref = { name: operation === "git.createBranch" ? "review/work" : "v1-candidate", expectedHead: sha };
    expect(await resumed.operate(operation, dest, ref)).toMatchObject({ ok: true, result: { name: ref.name, sha } });
    expect(await resumed.operate(operation, dest, { name: "stale", expectedHead: "a".repeat(40) })).toMatchObject({ ok: false });
  }
  expect(await resumed.read("git.listAllBranches", dest)).toMatchObject({ result: { local: { names: expect.arrayContaining(["review/work"]) },
    remote: { names: [] } } });
  expect(await resumed.read("git.remoteBranches", dest)).toMatchObject({ result: { names: [] } });
  expect(await resumed.read("git.tagList", dest)).toMatchObject({ result: { names: ["v1-candidate"] } });
  expect(await resumed.read("git.stashList", dest)).toMatchObject({ ok: true, result: { stashes: [], truncated: false } });
  expect(await resumed.read("git.stashList", dest, { repoRoot: folder })).toMatchObject({ ok: false });
  expect(await resumed.read("git.hasChanges", dest)).toMatchObject({ ok: true, result: { changed: false } });
  expect(await resumed.read("git.log", dest, { limit: 1 })).toMatchObject({ result: { commits: [{ subject: "Save changes" }] } });
  expect(await resumed.read("git.branches", dest)).toMatchObject({ ok: true });
  expect(await resumed.read("git.tagList", dest)).toMatchObject({ ok: true });
  const switchTo = { name: "review/work", expectedHead: sha, expectedTarget: sha };
  const changeBranch = (input: typeof switchTo) => resumed.operate("git.checkoutBranch", dest, input);
  expect(await changeBranch({ ...switchTo, expectedHead: "0".repeat(40) })).toMatchObject({ ok: false });
  expect(await changeBranch({ ...switchTo, expectedTarget: "0".repeat(40) })).toMatchObject({ ok: false });
  expect(await changeBranch(switchTo)).toMatchObject({ ok: true, result: { name: "review/work", sha } });
  expect(await resumed.read("workspace.get", dest)).toMatchObject({ result: { branch: "review/work" } });
  const asset = "fixture.bin";
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0xff);
  bytes[0] = 0;
  const transfer = { path: asset, encoding: "base64", base64: bytes.toString("base64") };
  for (const invalid of [{ ...transfer, text: "also" }, { ...transfer, base64: "/x==" },
    { ...transfer, base64: Buffer.concat([bytes, Buffer.from([1])]).toString("base64") }, { path: asset, base64: "aWQ=" }]) {
    expect((await resumed.operate("checkout.create", dest, invalid)).ok).toBe(false);
  }
  const binaryDigest = createHash("sha256").update(bytes).digest("hex");
  const upload = await resumed.operate("checkout.create", dest, transfer);
  expect(upload).toMatchObject({ ok: true, result: { path: asset, digest: binaryDigest } });
  expect((await resumed.read("checkout.read", dest, { path: asset })).ok).toBe(false);
  const binaryRead = { path: asset, encoding: "base64" };
  for (const maxBytes of [undefined, bytes.length - 1, bytes.length + 1]) {
    const request = maxBytes === undefined ? binaryRead : { ...binaryRead, maxBytes };
    expect((await resumed.read("checkout.read", dest, request)).ok).toBe(false);
  }
  const downloaded = await resumed.read("checkout.read", dest, { ...binaryRead, maxBytes: bytes.length });
  expect(downloaded.ok).toBe(true);
  expect(Buffer.from((downloaded.result as { base64: string }).base64, "base64").equals(bytes)).toBe(true);
  const replacement = { ...transfer, base64: "AAEC", expectedDigest: binaryDigest };
  const replaced = await resumed.operate("checkout.write", dest, replacement);
  expect(replaced.ok).toBe(true);
  expect((await resumed.operate("checkout.write", dest, replacement)).ok).toBe(false);
  const moved = { path: asset, to: "moved.bin", expectedDigest: (replaced.result as { digest: string }).digest };
  expect((await resumed.operate("checkout.rename", dest, moved)).ok).toBe(true);
  expect(await resumed.read("checkout.read", dest, { path: moved.to, encoding: "base64" }))
    .toMatchObject({ result: { base64: "AAEC", digest: moved.expectedDigest } });
  expect((await resumed.operate("checkout.delete", dest, { path: moved.to, expectedDigest: moved.expectedDigest })).ok).toBe(true);
  const extra = { path: "extra file.txt", text: "from the controller ✓" };
  const added = await resumed.operate("checkout.create", dest, extra);
  expect(added).toMatchObject({ ok: true, result: { path: extra.path, digest: expect.any(String) } });
  const expectedDigest = (added.result as { digest: string }).digest;
  expect(await resumed.operate("checkout.create", dest, { ...extra, text: "collision" })).toMatchObject({ ok: false });
  const from = { path: extra.path, expectedDigest };
  expect(await resumed.operate("checkout.rename", dest, { ...from, to: save.path })).toMatchObject({ ok: false });
  expect(await resumed.operate("checkout.delete", dest, { ...from, expectedDigest: "0".repeat(64) })).toMatchObject({ ok: false });
  expect(await resumed.read("checkout.read", dest, { path: extra.path })).toMatchObject({ result: extra });
  const to = "moved.txt";
  expect(await resumed.operate("checkout.rename", dest, { ...from, to })).toMatchObject({ ok: true });
  expect(await resumed.read("checkout.read", dest, { path: extra.path })).toMatchObject({ ok: false });
  expect(await resumed.read("checkout.read", dest, { path: to })).toMatchObject({ result: { text: extra.text } });
  expect(await resumed.operate("checkout.delete", dest, { path: to, expectedDigest })).toMatchObject({ ok: true });
  expect(await resumed.read("checkout.read", dest, { path: to })).toMatchObject({ ok: false });
  expect(await resumed.read("git.hasChanges", dest)).toMatchObject({ ok: true, result: { changed: false } });
  if (shellEnabled) {
    const created = await resumed.operate("PTY_CREATE", dest, { cols: 80, rows: 24 });
    expect(created.ok).toBe(true);
    const { terminalId } = created.result as { terminalId: string };
    const output = async () => {
      const read = await resumed.read("PTY_LIST", dest, { terminalId });
      return (read.result as { output?: string } | undefined)?.output;
    };
    await expect.poll(output).toContain("bash-");
    expect(await resumed.operate("PTY_WRITE", dest, { terminalId, data: "cat README.md\r" })).toMatchObject({ ok: true });
    await expect.poll(output).toContain(save.text.trim());
    expect(await resumed.operate("PTY_RESIZE", dest, { terminalId, cols: 100, rows: 32 })).toMatchObject({ ok: true });
    expect(await resumed.operate("PTY_KILL", dest, { terminalId })).toMatchObject({ ok: true });
    expect(await resumed.read("PTY_LIST", dest)).toMatchObject({ result: { terminals: [] } });
  } else {
    expect(await resumed.operate("PTY_CREATE", dest, { cols: 80, rows: 24 })).toMatchObject({ ok: false });
  }
  child.send({ action: "verify" });
  await expect.poll(() => reports.receipts).toBe(shellEnabled ? 22 : 18);
  expect(reports.completions).toBe(1);
  resumed.close();
  await resumed.ended;
  await finish!();
  if (!paired.ok) throw new Error("pairing failed");
  const { profileId, controllerId, grant } = paired.host;
  const restarted = await runHost("resume", shellEnabled ? { hostId, profileId, controllerId, grantEpoch: grant.grantEpoch } : undefined);
  const restored = await connect();
  expect(restored.mode).toBe("resynced");
  expect(await restored.read("checkout.read", dest, { path: save.path })).toMatchObject({ result: { text: save.text } });
  restarted.send({ action: "verify" });
  await expect.poll(() => reports.receipts).toBe(shellEnabled ? 22 : 18);
  expect(reports.completions).toBe(1);
  if (claude) {
    // The edit Claude asks for reaches the controller through Relay; once allowed, Claude makes it and ends its turn.
    const claudeChat = randomUUID();
    expect(await restored.operate("chats.upsert", dest, { chat: { chatId: claudeChat, agentId: "claude" } })).toMatchObject({ ok: true });
    claude.edits.push({ path: save.path, old_string: save.text.trim(), new_string: "Edited by Claude on the host." });
    expect(await restored.operate("AGENT_PROMPT", dest, { chatId: claudeChat, prompt: "Change README.md." })).toMatchObject({ ok: true });
    await expect.poll(() => events.some(e => e.kind === "permission" && e.chatId === claudeChat), { timeout: 60_000 }).toBe(true);
    const asked = events.find(e => e.kind === "permission" && e.chatId === claudeChat);
    if (!asked || asked.kind !== "permission") throw new Error("missing permission");
    expect(asked.title).toContain("README.md");
    const { kind, turnId, requestId, resolverEpoch } = asked;
    expect((await restored.answer({ destination: { hostId, workspaceId }, kind, turnId, requestId, resolverEpoch },
      { decision: "allow" })).ok).toBe(true);
    await expect.poll(() => events.find(e => e.kind === "done" && e.chatId === claudeChat), { timeout: 60_000 })
      .toMatchObject({ stopReason: "end_turn" });
    expect(await restored.read("checkout.read", dest, { path: save.path })).toMatchObject({ result: { text: "Edited by Claude on the host.\n" } });
  } else if (shellEnabled) {
    const toolChat = randomUUID();
    expect(await restored.operate("chats.upsert", dest, { chat: { chatId: toolChat } })).toMatchObject({ ok: true });
    expect(await restored.operate("AGENT_PROMPT", dest, { chatId: toolChat, prompt: "Exercise the tool" })).toMatchObject({ ok: true });
    await expect.poll(() => events.some(e => e.kind === "done" && e.chatId === toolChat && e.stopReason === "end_turn"),
      { timeout: 8000 }).toBe(true);
    const reply = events.map(e => e.kind === "text" && e.chatId === toolChat ? e.text : "").join("");
    expect(reply).toBe("tool-check\n");
    expect(await restored.read("checkout.read", dest, { path: save.path })).toMatchObject({ result: { text: save.text + "tool-check\n" } });
  }
  expect(await restored.operate("checkout.create", dest, extra)).toMatchObject({ ok: true });
  expect(await restored.operate("git.stage", dest, { paths: [extra.path] })).toMatchObject({ ok: true });
  expect(await restored.operate("checkout.delete", dest, from)).toMatchObject({ ok: true });
  expect(await restored.read("git.status", dest)).toMatchObject({ result: {
    files: expect.arrayContaining([{ path: extra.path, index: "A", worktree: "D" }]),
  } });

  // A resumable upload cut off by a closed connection continues on the next one, then reads back in chunks,
  // paced under the Relay's rate limit, which ends a stream that overspends.
  const MiB = 1024 * 1024;
  const large = Buffer.alloc(3 * MiB + 3);
  for (let i = 0; i < large.length; i++) large[i] = (i * 13 + (i >> 11)) & 0xff;
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const cut = await uploadFile(restored, dest, { path: "large.bin", bytes: large }, {
    chunkBytes: MiB, onProgress: progress => { if (progress.received >= MiB) restored.close(); },
  });
  expect(cut).toMatchObject({ ok: false, checkpoint: { received: MiB } });
  await restored.ended;
  if (cut.ok || !cut.checkpoint) throw new Error("expected a checkpoint");
  const reconnected = await connect();
  expect(await uploadFile(reconnected, dest, { path: "large.bin", bytes: large }, { chunkBytes: MiB, checkpoint: cut.checkpoint }))
    .toEqual({ ok: true, path: "large.bin", digest: sha256(large) });
  const chunked = await downloadFile(reconnected, dest, "large.bin", { chunkBytes: MiB });
  expect(chunked.ok && chunked.bytes.equals(large)).toBe(true);
  const reversed = Buffer.from(large).reverse();
  expect(await uploadFile(reconnected, dest, { path: "large.bin", bytes: reversed, expectedDigest: sha256(large) }, { chunkBytes: MiB }))
    .toEqual({ ok: true, path: "large.bin", digest: sha256(reversed) });
  expect(await uploadFile(reconnected, dest, { path: "large.bin", bytes: Buffer.from("stale"), expectedDigest: sha256(large) }))
    .toMatchObject({ ok: false, reason: "failed" });
  const readBack = await downloadFile(reconnected, dest, "large.bin", { chunkBytes: 2 * MiB });
  expect(readBack.ok && readBack.bytes.equals(reversed)).toBe(true);
  expect(reconnected.closed).toBe(false);
}, 180_000);
