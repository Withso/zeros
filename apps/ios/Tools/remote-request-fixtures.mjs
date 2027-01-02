// Run offline with node --import tsx and the host and transport source directories.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const [, , host, transport, mode] = process.argv;
const { HOST_OPERATION_PARAMS, HOST_READ_PARAMS } = await import(resolve(host, "operation-params.ts"));
const { requestLane } = await import(resolve(transport, "relay-wire.ts"));
const fixture = new URL("../Tests/ZerosCoreTests/Fixtures/remote-requests.json", import.meta.url);
const chatId = "00000000-0000-4000-8000-000000000003";
const turnId = "00000000-0000-4000-8000-000000000004";
const operationId = "00000000-0000-4000-8000-000000000005";
const attachmentId = "00000000-0000-4000-8000-000000000006";
const requests = {
  "workspace.list": {}, "workspace.get": {}, "chats.list": {}, "chats.queue": { chatId },
  "chats.attachments": { operationIds: [operationId] },
  "chats.attachment": { attachmentId, offset: 0, maxBytes: 100 },
  "git.status": {}, "git.changeCounts": {}, "git.changeLineCounts": {}, "git.diff": {},
  "chats.upsert": { chat: { chatId, title: "First", agentId: "codex" } },
  "chats.attach": { attachmentId, name: "notes.txt", mimeType: "text/plain", size: 1,
    digest: "0".repeat(64), offset: 0, encoding: "base64", base64: "" },
  "chats.detach": { attachmentId },
  AGENT_PROMPT: { chatId, prompt: "Go on" }, AGENT_CANCEL: { chatId, turnId },
  AGENT_UNQUEUE: { chatId, operationId }, AGENT_RESUME_QUEUE: { chatId },
  "messages.window": { chatId, limit: 200 }, "messages.search": { query: "needle" },
  "chats.agent": { chatId }, "agents.list": {}, AGENT_STEER: { chatId, turnId, prompt: "Again" },
  "chats.history": { chatId, limit: 200 }, "chats.historyChanges": { chatId, since: "a".repeat(32) },
};
const rows = Object.entries(requests).map(([operation, value]) => {
  const type = HOST_READ_PARAMS[operation] ? "read" : "operate";
  const schema = HOST_READ_PARAMS[operation] ?? HOST_OPERATION_PARAMS[operation];
  const params = schema.safeParse(value);
  if (!params.success) throw new Error(operation);
  return { operation, type, lane: requestLane({ type, request: { operation } }), params: params.data };
});
const data = JSON.stringify(rows, null, 2) + "\n";
if (mode === "--write") writeFileSync(fixture, data);
else if (readFileSync(fixture, "utf8") !== data) throw new Error("Request fixtures changed");
