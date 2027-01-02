// Offline only. Run with node --import tsx and the host and protocol source directories.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const [, , host, protocol, mode] = process.argv;
const { HostTranscript } = await import(resolve(host, "transcript.ts"));
const { projectHistoryRow } = await import(resolve(host, "stored-history-row.ts"));
const { RemoteHistoryResultSchema, RemoteHistoryChangesResultSchema } = await import(resolve(protocol, "remote-history.ts"));
const fixture = new URL("../Tests/ZerosCoreTests/Fixtures/remote-history.json", import.meta.url);
const chatId = "00000000-0000-4000-8000-000000000003";
const turnId = "00000000-0000-4000-8000-000000000004";

// host-adapter.test.ts reads the initial two entries, including the exclusive before cut.
const table = [["user", "go"], ["text", "Looking at the workspace."], ["text", "go"], ["text", "go"],
  ["gap", "1"], ["update", { sessionUpdate: "tool_call", toolCallId: "a", kind: "read", title: "Read",
    content: [{ type: "text", text: "part" }] }], ["update", { sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" }]];
const reader = table => new HostTranscript({ prepare: () => ({
  all: (_workspace, _chat, _generation, before, count) => table.map(([kind, value], i) => ({
    seq: i + 1, recorded_at: 100 + i, turn_id: turnId, kind, body: typeof value === "string" ? value : JSON.stringify(value),
  })).filter(row => row.seq < before).reverse().slice(0, count),
}) });
const transcript = reader(table);
const wide = [100_000, 100_000, 62_144].map(size => ["text", "é".repeat(size / 2)]);
const boundary = reader([["text", "x"], ...wide]).window({ chatId, limit: 200, whole: true });
const windowBytes = boundary.entries.map(entry => Buffer.byteLength(entry.text));
if (!boundary.hasOlder || windowBytes.length !== 3 || windowBytes.reduce((sum, n) => sum + n) !== 262_144) {
  throw new Error("Window budget changed");
}
const window = (limit, before) => ({ chatId, ...transcript.window({ chatId, before, limit }) });

// stored-history.test.ts, including the unreadable opening. mac-workspaces.test.ts adds a running turn.
const row = (msgId, ord, fields, running) => projectHistoryRow({
  msgId, ord, createdAt: 100, kind: "text",
  payload: JSON.stringify({ id: msgId, kind: "text", role: "agent", text: msgId, createdAt: 100, ...fields }),
}, { running }, { scan: () => false });
const prompt = row("prompt", 1, { role: "user" });
const answer = row("answer", 2, { turnId: "prompt", text: "updated" });
const page = turnOpening => RemoteHistoryResultSchema.parse({
  chatId, cursor: "a".repeat(32), rows: [answer], turnOpening, hasOlder: true,
});
const changes = (cursor, rows, more) => RemoteHistoryChangesResultSchema.parse({ chatId, cursor: cursor.repeat(32), rows, more });
const running = { operation: "prompt", turnId };
const data = JSON.stringify({
  windowBytes, start: window(2, 3), tail: window(5), all: window(200), middle: window(1, 3),
  page: page(prompt), omitted: page(row("prompt", 1, { role: "user", text: 7 })),
  older: RemoteHistoryResultSchema.parse({ chatId, rows: [prompt], hasOlder: false }),
  running: changes("b", [row("prompt", 1, { role: "user" }, running)], true),
  changed: changes("c", [row("steer", 3, { role: "user", steeredTurnId: "prompt" }, running),
    row("answer", 2, { turnId: "prompt" })], false),
  reset: RemoteHistoryResultSchema.parse({ chatId, reset: true }),
}, null, 2) + "\n";
if (mode === "--write") writeFileSync(fixture, data);
else if (readFileSync(fixture, "utf8") !== data) throw new Error("History fixtures changed");
