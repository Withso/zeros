import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import type { QuestionRequest } from "@zeros/protocol/agent-events";
import { CodexDriver } from "../driver";

it("returns the pick and note as separate values to the model through the pinned program", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-question-"));
  const label = "Postgres, managed", note = "only for new tables, please";
  const questions = [{ id: "database", header: "Database", question: "Which database?",
    options: [{ label: "SQLite", description: "Local" }, { label, description: "Shared" }] }];
  const asked: QuestionRequest[] = [], outputs: string[] = [];
  let sent = false;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || !request.url?.startsWith("/v1/responses")) {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { input } = JSON.parse(raw) as { input: { type: string; call_id?: string; output: string }[] };
    for (const item of input) if (item.type === "function_call_output" && item.call_id === "ask") outputs.push(item.output);
    const id = sent ? "done" : "question";
    const item = sent
      ? { id: "msg", type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }
      : { id: "fc", type: "function_call", name: "request_user_input", call_id: "ask", arguments: JSON.stringify({ questions }) };
    sent = true;
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("response.created", { response: { id } });
    event("response.output_item.done", { item });
    event("response.completed", { response: { id, status: "completed", output: [item] } });
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const driver = new CodexDriver({ environment: { HOME: home, PATH: process.env.PATH } });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    await driver.open({ cwd: home, sessionId: "question", model: "gpt-5.4",
      proxy: { baseUrl: `http://127.0.0.1:${address.port}/v1`, token: "offline-placeholder" },
      onQuestion: async request => {
        asked.push(request);
        return { outcome: { outcome: "answered", answers: [{ questionId: "database", selectedOptionIds: [label], freeText: note }] } };
      } });
    await driver.prompt([{ type: "text", text: "Ask which database to use." }]);
    expect(asked).toMatchObject([{ blocking: true, questions: [{ id: "database", allowOther: true }] }]);
    expect(outputs.map(output => JSON.parse(output))).toEqual([{ answers: { database: { answers: [label, note] } } }]);
  } finally {
    server.closeAllConnections();
    server.close();
    await driver.dispose();
    await rm(home, { force: true, recursive: true, maxRetries: 5 });
  }
}, 30_000);
