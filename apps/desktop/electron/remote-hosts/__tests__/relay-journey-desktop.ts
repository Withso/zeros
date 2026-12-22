// The app's half of the Relay journey, in its window's own commands: every
// host named is paired and worked on at the same time, each on its own, so
// one that never answers costs only itself. relay-journey-host.ts is the
// other half.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { RemoteCallResult } from "../controller";
import type { RemoteHostView, RemoteHostsEvent } from "../service";
import { before, CUES, handover, pause as pauseFor, REPOSITORY, type Confirmed, type Invited } from "./relay-journey-handover";
import { EDITED, promptFor } from "./scripted-opencode-model";

export interface JourneyApp {
  events: RemoteHostsEvent[];
  /** A window command by its native name. */
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  /** Runs {@link relayWire} in the process that holds the Relay connections. */
  wire(input: WireInput): Promise<number>;
}
export interface HostOutcome {
  name: string; ok: boolean; step: string; reason?: string;
  /** Seconds since its invitation arrived, as each step began. */
  seconds: Record<string, number>;
  /** What the device wrote on the host, to compare with the host's own summary. */
  files: Record<string, string>;
  /** Whether the refused workspace was the other host's, or an invented one because that host had none. */
  otherHost?: "real" | "invented";
}
interface Peer { hostId: string; workspaceId: string }
type WireInput = { action: "watch" | "lose" | "lost" | "cut"; roomId?: string };

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
/** Relay limits how often one pass may dial. */
const DIAL_EVERY = 3_000;
/** The app gives up before the host starts closing. */
const CLOSING = 30_000;

/**
 * Loses what a host sends, on the way: the request still leaves, and nothing
 * that arrives on that room's connections reaches the app until they are cut.
 * Self-contained, because Playwright sends its text to the app's main process.
 */
export function relayWire(_electron: unknown, { action, roomId = "" }: WireInput): number {
  type Socket = NodeJS.EventEmitter & { destroy(): void; destroyed: boolean };
  type Room = { sockets: Set<Socket>; losing: boolean; lost: number };
  const scope = globalThis as unknown as { relayJourneyRooms?: Map<string, Room> };
  if (!scope.relayJourneyRooms) {
    const rooms = scope.relayJourneyRooms = new Map<string, Room>();
    for (const name of ["node:http", "node:https"] as const) {
      const transport = process.getBuiltinModule(name) as unknown as { request(...args: unknown[]): NodeJS.EventEmitter & { getHeader(name: string): unknown } };
      const { request } = transport;
      transport.request = (...args) => {
        const sent = request.apply(transport, args);
        sent.once("upgrade", (_response: unknown, socket: Socket) => {
          try {
            const pass = JSON.parse(Buffer.from(String(sent.getHeader("authorization")).slice(7), "base64url").toString()) as { roomId: string };
            const room = rooms.get(pass.roomId) ?? { sockets: new Set(), losing: false, lost: 0 };
            rooms.set(pass.roomId, room);
            room.sockets.add(socket);
            socket.once("close", () => room.sockets.delete(socket));
            const emit = socket.emit.bind(socket);
            socket.emit = (event: string | symbol, ...values: unknown[]) => {
              if (event !== "data" || !room.losing) return emit(event, ...values);
              room.lost += (values[0] as Buffer).length;
              return true;
            };
          } catch { /* not a Relay connection */ }
        });
        return sent;
      };
    }
  }
  const room = scope.relayJourneyRooms.get(roomId);
  if (!room) return 0;
  if (action === "lose") {
    room.losing = true;
    room.lost = 0;
    return room.sockets.size;
  }
  if (action === "cut") {
    for (const socket of [...room.sockets]) socket.destroy();
    room.losing = false;
  }
  return room.lost;
}

class Failed extends Error {}

/** Works on every named host at once and returns how each went. Never throws for a host. */
export async function relayJourney(app: JourneyApp, names: readonly string[], options: {
  handover: string; waitMs: number; say(line: string): void; closing?: number;
}): Promise<{ hosts: HostOutcome[]; secrets: string[] }> {
  const files = handover(options.handover);
  const secrets: string[] = [];
  const waiting = new AbortController();
  const wait = setTimeout(() => waiting.abort(new Failed("No invitation arrived.")), options.waitMs);
  await app.wire({ action: "watch" });
  const peers = new Map(names.map(name => {
    let settle!: (peer: Peer | null) => void;
    return [name, { ready: new Promise<Peer | null>(resolve => { settle = resolve; }), settle }];
  }));

  async function work(name: string): Promise<HostOutcome> {
    const outcome: HostOutcome = { name, ok: false, step: "wait for the invitation", seconds: {}, files: {} };
    let began = 0;
    const step = (label: string) => {
      outcome.step = label;
      outcome.seconds[label] = Math.round((Date.now() - began) / 100) / 10;
      options.say(`${name}: ${label} (${outcome.seconds[label]}s)`);
    };
    const peer = peers.get(name)!;
    try {
      const invited = await files.take<Invited>(`invitation-${name}.json`, waiting.signal, options.say);
      began = Date.now();
      // One host is here, so its window is open: the others' invitations come within it or not at all.
      for (const other of names) if (other !== name) lateBy(invited.until);
      const closed = new AbortController();
      const closing = setTimeout(() => closed.abort(new Failed("The window closed first.")),
        Math.max(0, invited.until - (options.closing ?? CLOSING) - Date.now()));
      try { await before(closed.signal, journey(name, invited, outcome, step, closed.signal)); }
      finally { clearTimeout(closing); }
      step("done");
      outcome.ok = true;
    } catch (error) {
      outcome.reason = error instanceof Failed ? error.message : `Unexpected failure: ${String(error).split("\n")[0]!.slice(0, 200)}`;
      options.say(`${name}: stopped at "${outcome.step}": ${outcome.reason}`);
    } finally {
      peer.settle(null);
      files.discard(`code-${name}.json`);
    }
    return outcome;
  }

  let late: ReturnType<typeof setTimeout> | undefined;
  /** Bounds the wait for hosts that have not invited the app yet. */
  function lateBy(until: number) {
    late ??= setTimeout(() => waiting.abort(new Failed("No invitation arrived within the window.")), Math.max(0, until - CLOSING - Date.now()));
  }

  async function journey(name: string, invited: Invited, outcome: HostOutcome, step: (label: string) => void, signal: AbortSignal) {
    const { invitation, platform } = invited;
    const token = (label: string) => {
      const text = `${label} ${randomUUID()}`;
      secrets.push(text);
      return text;
    };
    const pause = (ms: number) => pauseFor(ms, signal);
    async function until<T>(check: () => T | Promise<T>, ms: number, what: string): Promise<NonNullable<T>> {
      for (const end = Date.now() + ms; ; await pause(200)) {
        const value = await check();
        if (value) return value;
        signal.throwIfAborted();
        if (Date.now() > end) throw new Failed(what);
      }
    }
    const answered = (reply: RemoteCallResult, what: string) => {
      if (!reply.ok) throw new Failed(`${what}: ${reply.reason ?? "refused"}`);
      return reply.result;
    };

    step("pair");
    const { roomId, hostId } = invitation;
    let pairingId: string | undefined;
    const progress = () => app.events.flatMap(event => event.kind === "pairing" && event.pairingId === pairingId ? [event.progress] : []);
    const reached = (wanted: string, ms: number) => until(() => {
      const failed = progress().find(at => at.step === "failed");
      if (failed?.step === "failed") throw new Failed(`Pairing failed: ${failed.reason}`);
      return progress().find(at => at.step === wanted);
    }, ms, `The app never reached "${wanted}".`);
    async function ask() {
      const asked = await app.invoke<RemoteCallResult & { pairingId?: string }>("remote_hosts_pair",
        { carrier: "relay", controllerName: "Relay journey", invitation, source: "copied-text", label: name });
      answered(asked, "The app did not start pairing");
      pairingId = asked.pairingId;
      return reached("confirm-code", 20_000);
    }
    let shown: Awaited<ReturnType<typeof ask>>;
    for (let attempt = 1; ; attempt++) {
      // Nothing was shown or approved yet, so the same invitation is still good.
      try { shown = await ask(); break; } catch (error) {
        signal.throwIfAborted();
        if (attempt === 4) throw error;
        options.say(`${name}: not paired yet`);
        await pause(DIAL_EVERY);
      }
    }
    if (shown.step !== "confirm-code") throw new Failed("The app showed no code.");
    files.write(`code-${name}.json`, { code: shown.code.code } satisfies Confirmed);
    options.say(`code-${name}.json is ready`);
    answered(await app.invoke<RemoteCallResult>("remote_hosts_pair_answer", { pairingId, go: true }), "The app did not confirm the code");
    step("wait for approval");
    // Only the window bounds a person.
    await reached("approved", 10 * 60_000);

    const view = async () => (await app.invoke<{ hosts: RemoteHostView[] }>("remote_hosts_list")).hosts.find(host => host.hostId === hostId);
    async function connect() {
      for (;; await pause(DIAL_EVERY)) {
        if ((await app.invoke<RemoteCallResult>("remote_hosts_connect", { hostId })).ok) return;
        if ((await view())?.state === "access-revoked") throw new Failed("The host revoked this device.");
      }
    }
    const operate = (operation: string, destination: object, params: object = {}) =>
      app.invoke<RemoteCallResult & { operationId?: string }>("remote_hosts_operate", { hostId, operation, destination, params });
    const read = (operation: string, destination: object | undefined, params: object = {}) =>
      app.invoke<RemoteCallResult>("remote_hosts_read", { hostId, operation, ...(destination && { destination }), params });

    step("create a workspace");
    await connect();
    const { workspaceId } = answered(await operate("workspace.create", { kind: "repository", hostId, repositoryId: REPOSITORY }), "No workspace") as { workspaceId: string };
    const dest = { kind: "workspace", hostId, workspaceId };
    const create = async (path: string, text: string) => answered(await operate("checkout.create", dest, { path, text }), `${path} was not written`);

    step("edit and compare");
    const text = token("edited");
    await create("from-app.txt", text);
    outcome.files["from-app.txt"] = digest(text);
    const { patch } = answered(await read("git.diff", dest), "No diff") as { patch: string };
    if (!patch.includes("+" + text)) throw new Failed("The diff does not show the edit.");
    peers.get(name)!.settle({ hostId, workspaceId });

    step("use a terminal");
    const { terminalId } = answered(await operate("PTY_CREATE", dest, { cols: 80, rows: 24 }), "No terminal") as { terminalId: string };
    const show = platform === "win32" ? "type" : "cat";
    const type = async (line: string) => answered(await operate("PTY_WRITE", dest, { terminalId, data: line + "\r" }), "The terminal took no input");
    await type(`${show} from-app.txt`);
    /** Each system's console draws its lines its own way, with cursor moves in between. */
    const displays = async (wanted: string) => {
      const { output = "" } = answered(await read("PTY_LIST", dest, { terminalId }), "No terminal output") as { output?: string };
      // eslint-disable-next-line no-control-regex
      return output.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g, "").includes(wanted);
    };
    await until(() => displays(text), 20_000, "The terminal did not show the file.");
    const [first, second] = [randomBytes(4).toString("hex"), randomBytes(4).toString("hex")];
    // The shell joins the halves, so only the file's own content shows them together.
    await type(`echo ${first}${platform === "win32" ? "^" : '""'}${second} > in-terminal.txt`);
    await type(`${show} in-terminal.txt`);
    await until(() => displays(first + second), 20_000, "The terminal wrote no file.");
    answered(await operate("PTY_KILL", dest, { terminalId }), "The terminal did not end");

    const current = async () => answered(await read("checkout.read", dest, { path: EDITED }), `${EDITED} was not read`) as { text: string; digest: string };
    const original = token("before the agent");
    answered(await operate("checkout.write", dest, { path: EDITED, text: original, expectedDigest: (await current()).digest }), `${EDITED} was not written`);
    const chatId = randomUUID();
    secrets.push(chatId);
    for (const decision of ["deny", "allow"] as const) {
      step(`OpenCode, ${decision}`);
      if (decision === "deny") answered(await operate("chats.upsert", dest, { chat: { chatId, title: "Relay journey", agentId: "opencode" } }), "No chat");
      const { turnId } = answered(await operate("AGENT_PROMPT", dest, { chatId, prompt: promptFor(decision) }), "The prompt was refused") as { turnId: string };
      const activity = () => app.events.flatMap(event => event.kind === "event" && "turnId" in event.event && event.event.turnId === turnId ? [event.event] : []);
      const first = await until(() => activity().find(event => event.kind === "permission" || event.kind === "done"), 60_000, "OpenCode did not ask.");
      if (first.kind !== "permission") throw new Failed("OpenCode finished without asking.");
      const command = /([0-9a-f-]{36}-\d)/.exec(first.title)?.[1];
      if (!command) throw new Failed("The approval does not show the command.");
      secrets.push(command);
      if ((await current()).text !== original) throw new Failed("The agent wrote before it was allowed.");
      const answer = { destination: { hostId, workspaceId }, requestId: first.requestId, resolverEpoch: first.resolverEpoch, turnId, kind: "permission" };
      answered(await app.invoke<RemoteCallResult>("remote_hosts_answer", { hostId, answer, response: { decision } }), "The answer was refused");
      const done = await until(() => activity().find(event => event.kind === "done"), 40_000, "The turn did not end.");
      const wanted = decision === "allow" ? "end_turn" : "cancelled";
      if (done.kind !== "done" || done.stopReason !== wanted) throw new Failed("The turn ended the wrong way.");
      const { text: after } = await current();
      if (decision === "deny" ? after !== original : after.trim() !== command) throw new Failed(`${EDITED} is not what the answer allows.`);
      outcome.files[EDITED] = digest(after);
    }

    step("lose one reply");
    const lost = token("lost");
    if (!await app.wire({ action: "lose", roomId })) throw new Failed("The app holds no connection to this host.");
    const sending = operate("checkout.create", dest, { path: "lost.txt", text: lost });
    sending.catch(() => {});
    await pause(1500);
    await until(async () => await app.wire({ action: "lost", roomId }) > 0, 8_000, "The host sent nothing back.");
    await app.wire({ action: "cut", roomId });
    const unanswered = await before(signal, sending);
    if (unanswered.ok || unanswered.reason !== "uncertain" || !unanswered.operationId) throw new Failed(`A lost reply was shown as ${unanswered.ok ? "done" : unanswered.reason}.`);
    const { operationId } = unanswered;
    const uncertain = async () => (answered(await app.invoke<RemoteCallResult>("remote_hosts_uncertain", { hostId }), "No list of unanswered sends") as
      { sends: { operationId: string }[] }).sends.some(send => send.operationId === operationId);
    if (!await uncertain()) throw new Failed("The app forgot the unanswered send.");
    await connect();
    const settled = answered(await app.invoke<RemoteCallResult>("remote_hosts_uncertain_status", { hostId, operationId }), "The host did not say what became of it") as { state?: string };
    if (settled.state !== "succeeded" || await uncertain()) throw new Failed(`The unanswered send settled as ${settled.state ?? "nothing"}.`);
    if ((answered(await read("checkout.read", dest, { path: "lost.txt" }), "lost.txt was not read") as { text: string }).text !== lost) throw new Failed("lost.txt differs.");
    outcome.files["lost.txt"] = digest(lost);

    step("reconnect after a restart");
    await create(CUES.restart, "restart\n");
    outcome.files[CUES.restart] = digest("restart\n");
    await until(async () => (await view())?.connected === false, 25_000, "The host did not restart.");
    await pause(DIAL_EVERY);
    await connect();
    if ((answered(await read("checkout.read", dest, { path: "from-app.txt" }), "from-app.txt was not read") as { text: string }).text !== text) throw new Failed("The edit did not survive.");
    const { entries } = answered(await read("messages.window", dest, { chatId }), "No chat history") as { entries: { kind: string; text?: string }[] };
    if (entries.filter(entry => entry.kind === "user").length !== 2) throw new Failed("The chat did not survive.");

    step("reach the other host's workspace");
    // A host that never pairs must not hold this one up.
    const theirs = await Promise.race([...[...peers].filter(([other]) => other !== name).map(([, peer]) => peer.ready), pause(names.length > 1 ? 20_000 : 0).then(() => null)]);
    outcome.otherHost = theirs ? "real" : "invented";
    const elsewhere = theirs ?? { hostId: randomUUID(), workspaceId: randomUUID() };
    const denied = { path: "denied.txt", text: token("denied") };
    const wrongHost = await operate("checkout.create", { kind: "workspace", ...elsewhere }, denied);
    if (wrongHost.ok || wrongHost.reason !== "wrong-host") throw new Failed("The app sent work to the wrong host.");
    const wrongWorkspace = await operate("checkout.create", { ...dest, workspaceId: elsewhere.workspaceId }, denied);
    if (wrongWorkspace.ok || wrongWorkspace.reason === "uncertain") throw new Failed("This host answered for another host's workspace.");

    step("stay out once revoked");
    await create(CUES.revoke, "revoke\n");
    outcome.files[CUES.revoke] = digest("revoke\n");
    await until(async () => (await view())?.state === "access-revoked", 25_000, "Access was not revoked.");
    if ((await operate("checkout.create", dest, denied)).ok) throw new Failed("A revoked device still wrote.");
    if ((await app.invoke<RemoteCallResult>("remote_hosts_connect", { hostId })).ok) throw new Failed("A revoked device still connects.");
  }

  try { return { hosts: await Promise.all(names.map(work)), secrets }; }
  finally {
    clearTimeout(wait);
    clearTimeout(late);
  }
}

/** The files below `roots` changed since `since` that hold any of `secrets`. What cannot be read is passed over. */
export function filesHolding(roots: readonly string[], since: number, secrets: readonly string[]): string[] {
  const found: string[] = [];
  const needles = secrets.map(secret => Buffer.from(secret));
  const longest = Math.max(1, ...needles.map(needle => needle.length));
  const block = Buffer.alloc(1 << 20);
  const holds = (file: string) => {
    const fd = openSync(file, "r");
    try {
      for (let at = 0; ; ) {
        const length = readSync(fd, block, 0, block.length, at);
        const chunk = block.subarray(0, length);
        if (needles.some(needle => chunk.includes(needle))) return true;
        if (length < block.length) return false;
        at += length - longest;
      }
    } finally { closeSync(fd); }
  };
  const walk = (at: string) => {
    try {
      const stat = lstatSync(at);
      if (stat.isDirectory()) for (const name of readdirSync(at)) walk(join(at, name));
      else if (stat.isFile() && Math.max(stat.mtimeMs, stat.ctimeMs) >= since && holds(at)) found.push(at);
    } catch { /* gone, or not this account's to read */ }
  };
  for (const root of roots) walk(root);
  return found;
}

/** A folder's files by name and content. */
export function contentsOf(root: string): Record<string, string> {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort().map(file => [file, createHash("sha256").update(readFileSync(file)).digest("hex")]));
}

/** What the app's own engine keeps of workspaces and chats on this machine. */
export function engineRows(data: string): { workspaces: string[]; chats: string[] } {
  const db = new Database(join(data, "zeros.db"), { readonly: true });
  try {
    const ids = (sql: string) => db.prepare<[], { id: string }>(sql).all().map(row => row.id);
    return { workspaces: ids("SELECT id FROM workspaces ORDER BY id"), chats: ids("SELECT id FROM chats ORDER BY id") };
  } finally { db.close(); }
}
