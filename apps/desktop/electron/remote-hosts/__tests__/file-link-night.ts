// A night of file links between two Cloud workspaces of one person, on a real
// preview: a folder and single files linked both ways, changed on both sides
// through each workspace's terminal, while one of them sleeps for 12 hours.
//
//   node --import tsx apps/desktop/electron/remote-hosts/__tests__/file-link-night.ts
//     --preview <slot>/<lease> --folder <private folder> --first <workspace id> --second <workspace id>
//     --usd-per-hour <price of one running workspace> [--clean]
//
// It signs in through `zeros login`: the address and the code are in
// sign-in.json in that folder, for a person to approve. It ends after 14 hours
// or at 5 US dollars, and then removes its links and both workspaces. After a
// crash, the same line with --clean does only that.
//
// One line an hour goes to stderr, one JSON result to stdout and to
// result.json. None of them holds a file's text, a code or an address.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { FileLinkStatusListSchema, FileLinkStatusSchema, type FileLinkStatus } from "@zeros/protocol/cloud-v2-file-links";
import { CliRequestRefused, runCliAccount, type VerifiedCliAccount } from "../../../src/cli-account";
import { accountVault } from "../../../src/cli-vault";
import { handover } from "./relay-journey-handover";

const FOLDER = "night-files", SHARED = `${FOLDER}/shared`, TITLE = "Files night";
type Side = "a" | "b";
const SIDES: Side[] = ["a", "b"], other = (side: Side): Side => side === "a" ? "b" : "a";
interface Document { id: string; title: string | null; name?: string; state: string; organizationId: string; repository: string; creatorUserId: string | null; archivedAt: string | null }
export interface Zeros {
  account: Pick<VerifiedCliAccount, "accountId" | "editor" | "fileLinkRequest" | "sessionEndsAt" | "loginSignal">;
  /** Stop, start and removal, as the app's own buttons send them. */
  press(method: "POST" | "DELETE", path: string): Promise<number>;
}
export interface Plan { ids: Record<Side, string>; usdPerHour: number; usd: number; hour: number; minute: number; hours: number; asleepHours: number; say(line: string): void; stop: AbortSignal }

class Ended extends Error { constructor(readonly why: string) { super(why); } }
/** Fixed words, safe to print. */
class Failed extends Error {}
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const text = (tag: string, lines: number) => Array.from({ length: lines }, (_, index) => `${tag} ${index + 1}\n`).join("");

/** One shell in a workspace, over the app's own connection. */
async function terminal(zeros: Zeros, id: string, limit: number) {
  const target = await zeros.account.editor(id, true) as { url: string; protocols: string[] };
  const socket = new WebSocket(target.url, [...target.protocols, "zeros.cloud.v2.explicit-wake"], { perMessageDeflate: false, followRedirects: false, handshakeTimeout: 15_000 });
  const sessionId = randomUUID(), waiting = new Set<{ look(): boolean; done(): void; fail(error: Error): void }>();
  let shown = "", ready: number | undefined, created = false, ended: Error | undefined;
  const send = (type: string, fields: object) => socket.send(JSON.stringify({ id: randomUUID(), source: "browser", timestamp: Date.now(), type, ...fields }));
  const end = (why: string) => { ended ??= new Failed(why); for (const one of [...waiting]) one.fail(ended); socket.terminate(); };
  const until = (look: () => boolean, why: string) => new Promise<void>((done, fail) => {
    if (ended) return fail(ended);
    if (look()) return done();
    const timer = setTimeout(() => end(why), limit);
    const one = { look, done: () => { clearTimeout(timer); waiting.delete(one); done(); }, fail: (error: Error) => { clearTimeout(timer); waiting.delete(one); fail(error); } };
    waiting.add(one);
  });
  socket.on("error", () => end("The connection to a workspace failed"));
  socket.on("close", () => end("The connection to a workspace closed"));
  socket.on("message", raw => {
    let frame: { type?: string; protocolVersion?: number; sessionId?: string; data?: string };
    try { frame = JSON.parse(String(raw)) as typeof frame; } catch { return; }
    if (frame.type === "ENGINE_READY") ready = frame.protocolVersion;
    if (frame.sessionId === sessionId) {
      if (frame.type === "PTY_CREATED") created = true;
      if (frame.type === "PTY_DATA") shown += frame.data ?? "";
      if (frame.type === "PTY_EXIT") return end("A workspace's terminal ended");
    }
    for (const one of [...waiting]) if (one.look()) one.done();
  });
  try {
    await until(() => ready !== undefined, "A workspace didn't answer");
    send("CONNECTED", { protocolVersion: ready, capabilities: [] });
    send("PTY_CREATE", { sessionId, workspaceId: id, cols: 200, rows: 50, ephemeral: true });
    await until(() => created, "A workspace opened no terminal");
    // Its first words are the prompt. A shell without any is typed into as well.
    for (let waited = 0; !shown && waited < 3_000; waited += 100) await new Promise(done => setTimeout(done, 100));
    await new Promise(done => setTimeout(done, 200));
  } catch (error) { end("closed"); throw error; }
  return {
    /** Types a script and gives what it printed. */
    async run(script: string): Promise<string> {
      const mark = randomBytes(8).toString("hex"), typed = Buffer.from(`echo "@@${mark}<"\n( set -e\ncd "$(git rev-parse --show-toplevel)"\n${script}\n)\necho "@@${mark}:$?>"\n`).toString("base64");
      shown = "";
      const type = (line: string) => send("PTY_WRITE", { sessionId, data: `${line}\r`, inputSource: "user" });
      type("N=$(mktemp)");
      for (const part of typed.match(/.{1,700}/g)!) type(`printf %s '${part}' >>"$N"`);
      type('base64 -d <"$N" | bash; rm -f "$N"');
      const over = new RegExp(`@@${mark}<\\r?\\n([^]*?)@@${mark}:(\\d+)>`);
      await until(() => over.test(shown), "A workspace's terminal didn't finish");
      const [, printed, code] = over.exec(shown)!;
      if (code !== "0") throw new Failed("A command failed in a workspace's terminal");
      return printed!.replaceAll("\r", "");
    },
    close() { if (!ended) { send("PTY_KILL", { sessionId }); setTimeout(() => end("closed"), 200); } },
  };
}

export async function fileLinkNight(zeros: Zeros, plan: Plan) {
  const { ids, hour, minute } = plan, startedAt = Date.now(), over = startedAt + plan.hours * hour;
  const report = {
    ok: false, endedBecause: "failure", step: "check the two workspaces", hours: 0, usd: 0, rounds: 0, changed: 0, arrived: 0, missing: 0, unexpected: 0, writtenAgain: 0,
    conflicts: { made: 0, named: 0 }, leftOut: 0, sleptAlone: null as null | boolean, sleptAfterMinutes: null as null | number, wokenByLink: 0, asleepHours: 0,
    failures: [] as string[], removed: { links: false, workspaces: false },
  };
  const awake: Record<Side, number> = { a: 0, b: 0 }, state: Record<Side, string> = { a: "", b: "" };
  let looked = Date.now(), begun = false, asleepSince = 0, cleaning = false;
  const usd = () => (awake.a + awake.b) / hour * plan.usdPerHour;
  const failed = (what: string) => { if (report.failures.length < 100) report.failures.push(what); };

  async function document(side: Side): Promise<Document | null> {
    try { return (await zeros.account.editor(ids[side], false) as { workspace: Document }).workspace; }
    catch (error) { if (error instanceof CliRequestRefused && error.status === 404) return null; throw error; }
  }
  /** Reads both states, counts what they cost, and ends the night when it has to. */
  async function look() {
    if (!cleaning) {
      if (plan.stop.aborted) throw new Ended("interrupted");
      if (Date.now() >= over) throw new Ended("time");
    }
    for (const side of SIDES) {
      const now = await document(side).catch(() => undefined);
      if (now) state[side] = now.state;
      else if (now === null) { if (!cleaning) throw new Failed("A workspace is gone"); state[side] = "deleted"; }
    }
    const now = Date.now();
    for (const side of SIDES) if (!["stopped", "deleted", ""].includes(state[side])) awake[side] += now - looked;
    looked = now;
    report.usd = Number(usd().toFixed(3));
    report.hours = Number(((now - startedAt) / hour).toFixed(2));
    if (!cleaning && usd() >= plan.usd) throw new Ended("money");
    if (asleepSince && state.b !== "stopped") {
      report.wokenByLink++;
      failed(`hour ${report.hours}: the sleeping workspace was ${state.b}`);
      asleepSince = 0;
    }
  }
  const pause = async (ms: number) => {
    for (const until = Date.now() + ms; Date.now() < until;) {
      await new Promise(done => setTimeout(done, Math.min(minute / 2, Math.max(1, until - Date.now()))));
      await look();
    }
  };
  /** Tries a step again after a lost connection. */
  async function steady<T>(step: () => Promise<T>, times = 6): Promise<T> {
    for (let tried = 1;; tried++) {
      try { return await step(); } catch (error) {
        if (error instanceof Ended || tried >= times) throw error;
        await pause(minute / 2);
      }
    }
  }
  async function become(side: Side, wanted: "running" | "stopped") {
    for (const until = Date.now() + 15 * minute; ; await pause(minute / 6)) {
      await look();
      if (state[side] === wanted) return;
      if (Date.now() > until) throw new Failed(`A workspace didn't become ${wanted}`);
      const from = wanted === "running" ? "stopped" : "running";
      if (state[side] === from) await zeros.press("POST", `/v1/cloud-v2/workspaces/${ids[side]}/${wanted === "running" ? "start" : "stop"}`).catch(() => 0);
    }
  }
  const run = (side: Side, script: string) => steady(async () => {
    const shell = await terminal(zeros, ids[side], Math.max(2 * minute, 20_000));
    try { return await shell.run(script); } finally { shell.close(); }
  });

  const links: Record<Side, string> = { a: "", b: "" };
  async function link<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    const reply = await zeros.account.fileLinkRequest!(method, `/v1/cloud-v2/file-links${path}`, body);
    if (![200, 201, 204].includes(reply.status)) throw new Failed(`Zeros refused a file link request: ${reply.status} ${reply.code ?? ""}`.trim());
    return reply.data as T;
  }

  /** What each side has to hold: path to digest. `held`: the last look, with each file's time. Never its inode: a machine that was stopped has new ones. */
  const want: Record<Side, Map<string, string>> = { a: new Map(), b: new Map() }, held: Record<Side, Map<string, { digest: string; stamp: string }>> = { a: new Map(), b: new Map() };
  const touched: Record<Side, Set<string>> = { a: new Set(), b: new Set() };
  /** Each link's files that have to be named, by the side they come from. */
  const named: Record<Side, Map<string, string>> = { a: new Map(), b: new Map() };
  const script: Record<Side, string[]> = { a: [], b: [] };
  /** Notes one file as this side writes it. `stays`: the other side doesn't get it. */
  function write(side: Side, path: string, tag: string, lines: number, stays = false) {
    script[side].push(`mkdir -p "$(dirname '${path}')"; seq -f '${tag} %.0f' 1 ${lines} >'${path}'`);
    const digest = sha(text(tag, lines));
    want[side].set(path, digest); touched[side].add(path); report.changed++;
    if (!stays) { want[other(side)].set(path, digest); touched[other(side)].add(path); }
  }
  async function type(side: Side) {
    const lines = script[side].splice(0);
    if (lines.length) await run(side, lines.join("\n"));
  }
  async function snapshot(side: Side) {
    const printed = await run(side, `if [ -d ${FOLDER} ]; then find ${FOLDER} -type f | sort | while read -r f; do echo "$(sha256sum <"$f" | cut -c1-64) $(stat -c %.9Y "$f") $f"; done; fi`);
    return new Map(printed.split("\n").filter(Boolean).map(line => { const [digest, stamp, ...path] = line.split(" "); return [path.join(" "), { digest: digest!, stamp: stamp! }] as const; }));
  }
  const wrong = (side: Side, now: Map<string, { digest: string }>) => ({
    missing: [...want[side]].filter(([path, digest]) => now.get(path)?.digest !== digest).map(([path]) => path),
    unexpected: [...now.keys()].filter(path => !want[side].has(path)),
  });
  /** Files a link names, with the reason. */
  const names = (status: FileLinkStatus) => new Map([...status.files.filter(file => file.reason), ...status.skipped].map(file => [file.path, file.reason!] as const));
  const same = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);

  /** Waits until these sides hold what they have to, then counts what isn't right. */
  async function settle(sides: Side[]) {
    const waited: Side[] = sides.length === 2 ? SIDES : [];
    let now: Partial<Record<Side, Awaited<ReturnType<typeof snapshot>>>> = {}, said: Partial<Record<Side, Map<string, string>>> = {};
    for (const until = Date.now() + 13 * minute; ; await pause(minute / 2)) {
      now = {}; said = {};
      for (const side of sides) now[side] = await snapshot(side);
      for (const side of waited) said[side] = names(FileLinkStatusSchema.parse(await steady(() => link("GET", `/${links[side]}`))));
      if (sides.every(side => { const { missing, unexpected } = wrong(side, now[side]!); return !missing.length && !unexpected.length; }) &&
        waited.every(side => same(said[side]!, named[side]))) break;
      if (Date.now() > until) break;
    }
    for (const side of sides) {
      const { missing, unexpected } = wrong(side, now[side]!);
      report.missing += missing.length; report.unexpected += unexpected.length;
      for (const path of missing) failed(`${report.step}: ${path} isn't right in the ${side === "a" ? "first" : "second"} workspace`);
      for (const path of unexpected) failed(`${report.step}: ${path} shouldn't be in the ${side === "a" ? "first" : "second"} workspace`);
      for (const [path, { stamp }] of now[side]!) if (!touched[side].has(path) && held[side].has(path) && held[side].get(path)!.stamp !== stamp) {
        report.writtenAgain++;
        failed(`${report.step}: ${path} was written again in the ${side === "a" ? "first" : "second"} workspace`);
      }
      if (sides.length === 2) report.arrived += [...touched[side]].filter(path => want[side].has(path) && !missing.includes(path) && !own[side].has(path)).length;
      held[side] = now[side]!;
      // Counted once. The next rounds go on from what is there.
      want[side] = new Map([...now[side]!].map(([path, { digest }]) => [path, digest]));
      if (sides.length === 2) { touched[side].clear(); own[side].clear(); }
    }
    for (const side of waited) if (!same(said[side]!, named[side])) {
      failed(`${report.step}: the link from the ${side === "a" ? "first" : "second"} workspace names ${[...said[side]!].map(entry => entry.join(" ")).join(", ") || "nothing"}`);
      named[side] = said[side]!;
    }
    if (waited.length) report.conflicts.named = [...named.a.values()].filter(reason => reason === "conflict").length;
  }
  /** What a side wrote itself since both were last compared. */
  const own: Record<Side, Set<string>> = { a: new Set(), b: new Set() };
  function change(side: Side, round: number) {
    const tag = `${side} round ${round}`, before = report.changed;
    write(side, `${SHARED}/new-${side}-${round}.txt`, tag, 20);
    write(side, `${SHARED}/deep/er/new-${side}-${round}.txt`, tag, 200);
    write(side, `${SHARED}/log-${side}.txt`, `${side} log`, 5 * (round + 1));
    write(side, `${SHARED}/big-${side}.txt`, tag, 20_000);
    write(side, `${FOLDER}/single-${side}.txt`, tag, 3);
    return report.changed - before;
  }
  function conflict(path: string) {
    report.conflicts.made++;
    for (const side of SIDES) named[side].set(path, "conflict");
  }
  const step = (name: string) => { report.step = name; };
  const mine = (side: Side) => { for (const path of touched[side]) if (script[side].some(line => line.endsWith(`>'${path}'`))) own[side].add(path); };
  const commit = async (side: Side) => { mine(side); await type(side); };

  const hourly = setInterval(() => plan.say(`hour ${String(Math.round((Date.now() - startedAt) / hour)).padStart(2, "0")}: ${report.step}; rounds ${report.rounds}, changed ${report.changed}, arrived ${report.arrived}, missing ${report.missing}, ` +
    `unexpected ${report.unexpected}, written again ${report.writtenAgain}, conflicts ${report.conflicts.named}/${report.conflicts.made}, failures ${report.failures.length}, first ${state.a}, second ${state.b}, ${report.usd} USD`), hour);
  try {
    const [first, second] = [await document("a"), await document("b")];
    for (const one of [first, second]) {
      if (!one) throw new Failed("A workspace isn't there");
      if (one.creatorUserId !== zeros.account.accountId || one.archivedAt || !(one.title ?? one.name ?? "").startsWith(TITLE)) throw new Failed(`Both have to be this person's own, unarchived, and named "${TITLE} …"`);
    }
    if (ids.a === ids.b || first!.organizationId !== second!.organizationId || first!.repository !== second!.repository) throw new Failed("They have to be two workspaces of one repository");
    if (zeros.account.sessionEndsAt !== undefined && zeros.account.sessionEndsAt < over + hour / 2) throw new Failed(`The sign-in ends ${((zeros.account.sessionEndsAt - startedAt) / hour).toFixed(1)} hours from now, before the night does`);
    await look();
    await Promise.all([become("a", "running"), become("b", "running")]);
    for (const side of SIDES) if ((await snapshot(side)).size) throw new Failed(`${FOLDER} is there already`);

    step("link a folder and single files both ways");
    change("a", 0); change("b", 0);
    for (const name of ["both-1", "both-2", "gone"]) write("a", `${SHARED}/${name}.txt`, name, 10);
    write("a", `${SHARED}/.hidden.txt`, "hidden", 1, true);
    write("a", `${SHARED}/key.pem`, "no key", 1, true);
    script.a.push(`printf 'a\\0b' >'${SHARED}/picture.bin'`);
    want.a.set(`${SHARED}/picture.bin`, sha("a\0b")); named.a.set(`${SHARED}/picture.bin`, "not_text");
    report.leftOut = 3;
    await Promise.all(SIDES.map(commit));
    for (const side of SIDES) links[side] = (await link<{ id: string }>("POST", "", { source: { workspaceId: ids[side] }, destination: { workspaceId: ids[other(side)] },
      folders: [SHARED], paths: [`${FOLDER}/single-a.txt`, `${FOLDER}/single-b.txt`] })).id;
    await settle(SIDES);
    if (report.failures.length) throw new Failed("The first copy didn't arrive");
    begun = true; report.rounds++;

    step("change both sides, one file at both");
    for (const side of SIDES) await steady(() => link("POST", `/${links[side]}/pause`));
    // A pass that had begun ends first.
    await pause(minute);
    for (const side of SIDES) { change(side, 1); write(side, `${SHARED}/both-1.txt`, `both ${side}`, 12, true); }
    conflict(`${SHARED}/both-1.txt`);
    script.a.push(`rm '${SHARED}/gone.txt'`); want.a.delete(`${SHARED}/gone.txt`);
    await Promise.all(SIDES.map(commit));
    for (const side of SIDES) await steady(() => link("POST", `/${links[side]}/resume`));
    await settle(SIDES);
    report.rounds++;

    step("both fall asleep by themselves");
    const quiet = Date.now();
    for (; Date.now() - quiet < 40 * minute && !(state.a === "stopped" && state.b === "stopped");) await pause(minute);
    report.sleptAlone = state.a === "stopped" && state.b === "stopped";
    report.sleptAfterMinutes = Math.round((Date.now() - quiet) / minute);
    if (!report.sleptAlone) failed("With links between them, the workspaces didn't fall asleep by themselves");
    await Promise.all([become("a", "stopped"), become("b", "stopped")]);

    step("the second one changes files alone, then sleeps");
    await become("b", "running");
    change("b", 2); write("b", `${SHARED}/late.txt`, "late", 30); write("b", `${SHARED}/both-2.txt`, "both b", 11, true);
    conflict(`${SHARED}/both-2.txt`);
    await commit("b");
    await become("b", "stopped");
    const slept = Date.now();
    asleepSince = slept;

    step("the first one changes every hour, the second one sleeps");
    write("a", `${SHARED}/both-2.txt`, "both a", 13, true);
    // The files of the second one are still only there.
    const later = new Map([...want.a].filter(([path]) => own.b.has(path)));
    for (const path of later.keys()) { const before = held.a.get(path)?.digest; if (before && path !== `${SHARED}/both-2.txt`) want.a.set(path, before); else if (path !== `${SHARED}/both-2.txt`) want.a.delete(path); }
    later.delete(`${SHARED}/both-2.txt`);
    for (let round = 3, next = slept; next + hour / 4 < slept + plan.asleepHours * hour; round++, next += hour) {
      if (Date.now() < next) await pause(next - Date.now());
      try {
        await become("a", "running");
        change("a", round);
        await commit("a");
        await pause(2 * minute);
        await settle(["a"]);
        const { waiting } = FileLinkStatusSchema.parse(await steady(() => link("GET", `/${links.a}`)));
        if (waiting !== "waiting_destination") failed(`hour ${report.hours}: the link says ${waiting ?? "it copies"} while the second workspace sleeps`);
        report.rounds++;
      } catch (error) {
        if (error instanceof Ended) throw error;
        failed(`hour ${report.hours}: ${error instanceof Failed ? error.message : "a round failed"}`);
        if (report.failures.filter(what => what.includes("round failed")).length > 3) throw error;
      }
      await become("a", "stopped");
    }
    if (Date.now() < slept + plan.asleepHours * hour) await pause(slept + plan.asleepHours * hour - Date.now());
    asleepSince = 0;
    report.asleepHours = Number(((Date.now() - slept) / hour).toFixed(2));

    step("both awake again, everything arrives");
    for (const [path, digest] of later) want.a.set(path, digest);
    await Promise.all([become("a", "running"), become("b", "running")]);
    await settle(SIDES);
    report.rounds++;

    step("one more change on both sides");
    change("a", 90); change("b", 90);
    await Promise.all(SIDES.map(commit));
    await settle(SIDES);
    // Some passes later nothing has moved.
    await pause(4 * minute);
    await settle(SIDES);
    report.rounds++;
    step("done");
    report.endedBecause = "done";
  } catch (error) {
    report.endedBecause = error instanceof Ended ? error.why : "failure";
    failed(`${report.step}: ${error instanceof Ended ? `ended by ${error.why}` : error instanceof Failed ? error.message : (error as Error).name}`);
  } finally {
    clearInterval(hourly);
    cleaning = true;
    if (begun) await clean(zeros, ids, minute, report.removed, look);
    else {
      report.removed.links = await steady(() => removeLinks(zeros, ids)).then(() => true, () => false);
      plan.say("It didn't begin: both workspaces are still there.");
      for (const side of SIDES) if (links[side] || report.step !== "check the two workspaces") await run(side, `rm -rf ${FOLDER}`).catch(() => "");
    }
  }
  report.ok = report.endedBecause === "done" && !report.failures.length && report.removed.links && report.removed.workspaces;
  return report;
}

async function removeLinks(zeros: Zeros, ids: Record<Side, string>) {
  const reply = await zeros.account.fileLinkRequest!("GET", "/v1/cloud-v2/file-links");
  if (reply.status !== 200) throw new Failed("The links couldn't be read");
  const both = new Set(Object.values(ids));
  for (const link of FileLinkStatusListSchema.parse(reply.data).links) if (both.has(link.source.workspaceId) && both.has(link.destination.workspaceId)) {
    const { status } = await zeros.account.fileLinkRequest!("DELETE", `/v1/cloud-v2/file-links/${link.id}`);
    if (status !== 204 && status !== 404) throw new Failed("A link couldn't be removed");
  }
}
/** Removes the links between the two and both workspaces, and waits until they are gone. */
export async function clean(zeros: Zeros, ids: Record<Side, string>, minute: number, removed: { links: boolean; workspaces: boolean }, look: () => Promise<void> = async () => {}) {
  for (const until = Date.now() + 20 * minute; Date.now() < until && !zeros.account.loginSignal?.aborted && !(removed.links && removed.workspaces); await new Promise(done => setTimeout(done, minute / 4))) {
    await look().catch(() => {});
    if (!removed.links) removed.links = await removeLinks(zeros, ids).then(() => true, () => false);
    const gone = await Promise.all(Object.values(ids).map(async id => {
      try {
        const { workspace } = await zeros.account.editor(id, false) as { workspace: Document };
        if (!(workspace.title ?? workspace.name ?? "").startsWith(TITLE)) return false;
        if (workspace.state !== "deleting") await zeros.press("DELETE", `/v1/cloud-v2/workspaces/${id}`);
        return false;
      } catch (error) { return error instanceof CliRequestRefused && error.status === 404; }
    }));
    removed.workspaces = gone.every(Boolean);
  }
}

async function main() {
  const { values: options } = parseArgs({ options: { preview: { type: "string" }, folder: { type: "string" }, first: { type: "string" }, second: { type: "string" }, "usd-per-hour": { type: "string" }, clean: { type: "boolean", default: false } } });
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, lease = options.preview, price = Number(options["usd-per-hour"]);
  if (!lease || !/^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/.test(lease) || !options.folder || !uuid.test(options.first ?? "") || !uuid.test(options.second ?? "") || !(price > 0)) throw new Failed("Check the arguments");
  const folder = resolve(options.folder), files = handover(folder), say = (line: string) => console.error(`[file-link-night] ${new Date().toISOString().slice(11, 16)} ${line}`);
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop.abort());
  const kept = join(folder, "unlock.txt");
  try { writeFileSync(kept, randomBytes(24).toString("hex"), { flag: "wx", mode: 0o600 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const phrase = readFileSync(kept, "utf8"), secret = async () => phrase, silent = () => {};
  const verified = (onVerified: (account: VerifiedCliAccount) => Promise<number>) => runCliAccount(["whoami", "--preview", lease], { home: folder, secret, out: silent }, onVerified);
  if (await verified(async () => 0) !== 0) {
    const code = await runCliAccount(["login", "--preview", lease], { home: folder, secret, out: line => {
      const asked = /(https:\/\/\S+) on a trusted device and enter ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(line);
      if (!asked) return;
      files.write("sign-in.json", { url: asked[1], code: asked[2] });
      say("sign-in.json is ready: approve it");
    } });
    files.discard("sign-in.json");
    if (code !== 0) throw new Failed("The sign-in didn't succeed");
  }
  return verified(async account => {
    const token = () => {
      const vault = accountVault(folder, lease.replace("/", "-"));
      try { return (vault.open(phrase) as { session: { accessToken: string } }).session.accessToken; } finally { vault.release(); }
    };
    const zeros: Zeros = { account, async press(method, path) {
      // This read renews the sign-in first when it is about to run out.
      await account.editor(options.first!, false).catch(() => {});
      const reply = await fetch(account.base + path, { method, redirect: "error", signal: AbortSignal.timeout(20_000), headers: { authorization: `Bearer ${token()}`, "content-type": "application/json" } });
      await reply.body?.cancel();
      return reply.status;
    } };
    const ids = { a: options.first!, b: options.second! }, hour = 3_600_000, minute = 60_000;
    say("signed in");
    let result: object, ok: boolean;
    if (options.clean) {
      const removed = { links: false, workspaces: false };
      await clean(zeros, ids, minute, removed);
      result = { removed }; ok = removed.links && removed.workspaces;
    } else {
      const night = await fileLinkNight(zeros, { ids, usdPerHour: price, usd: 5, hour, minute, hours: 14, asleepHours: 12, say, stop: stop.signal });
      result = night; ok = night.ok;
    }
    writeFileSync(join(folder, "result.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
    console.log(JSON.stringify(result));
    return ok ? 0 : 1;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().then(code => process.exit(code), error => { console.error(`[file-link-night] ${error instanceof Failed ? error.message : (error as Error).name}`); process.exit(1); });
