// Run with the directory of canonical computer recordings. Preserve each example verbatim.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const calls = new Set([
  "session.capabilities", "session.operations", "chats.list", "AGENT_CANCEL", "AGENT_STEER", "answer",
  "chats.queue", "AGENT_UNQUEUE", "AGENT_RESUME_QUEUE", "git.status",
  "event.permission", "event.question", "event.message", "event.text", "event.update",
  "event.done", "event.history", "messages.window", "chats.history", "chats.historyChanges",
]);

function selected({ call, right, sends, gets }) {
  if (call === "checkout.read") return !sends.request.params.encoding && gets[0].result.reason !== "invalid-params";
  if (call === "chats.upsert") return !!sends.params.chat.title;
  if (call === "AGENT_PROMPT") {
    const result = gets.at(-1).result;
    return !sends.params.attachments && (right || result.reason === "failed");
  }
  return calls.has(call);
}

for (const name of ["linux-windows", "paired-mac"]) {
  const source = readFileSync(join(process.argv[2], name + ".json"), "utf8");
  const examples = [...source.matchAll(/^    \{\n[\s\S]*?^    \}/gm)].map(match => match[0]);
  const original = JSON.parse(source).examples;
  if (JSON.stringify(examples.map(raw => JSON.parse(raw))) !== JSON.stringify(original)) {
    throw Error("Unexpected recording format");
  }
  const kept = examples.filter((_, i) => selected(original[i]));
  const text = '{\n  "examples": [\n' + kept.join(",\n") + "\n  ]\n}\n";
  const file = new URL("../Tests/ZerosCoreTests/Fixtures/" + name + ".json", import.meta.url);
  if (process.argv[3] === "--write") writeFileSync(file, text);
  if (readFileSync(file, "utf8") !== text) throw Error("Computer examples differ");
}
