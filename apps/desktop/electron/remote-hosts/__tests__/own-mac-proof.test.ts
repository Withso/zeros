import { expect, it } from "vitest";
import { connectorPid, localModel, waitForInvitation } from "./own-mac-proof";
import { PassThrough } from "node:stream";

it("refuses to kill another parent's process, an ambiguous worker or a similarly named command", () => {
  const engine = "/Applications/Zeros Dev.app/Contents/Resources/zeros-engine";
  const child = "201 80 " + engine + " mac-relay";
  const noise = ["202 80 " + engine + " engine start", "203 80 other mac-relay", "204 80 " + engine + " mac-relay-extra",
    "205 81 " + engine + " mac-relay"].join("\n");
  expect(connectorPid(noise, 80, engine)).toBeNull();
  expect(connectorPid(noise + "\n" + child, 80, engine)).toBe(201);
  expect(connectorPid(child + "\n" + child.replace("201", "202"), 80, engine)).toBeNull();
});

it("reads the invitation from the terminal exactly once and never includes its text in a failure", async () => {
  const out = new PassThrough();
  const first = waitForInvitation(out);
  out.write("Using the Zeros app on this Mac.\r\n{\"name\":\"App\",");
  out.end("\"invitation\":{}}\r\n");
  expect((await first).includes('"name":"App"')).toBe(true);
  const bad = new PassThrough();
  const attempt = waitForInvitation(bad);
  bad.end("private value");
  await expect(attempt).rejects.toThrow(/^Invitation unavailable$/);
});

it("answers only on loopback, counts a single model turn and does not count title requests", async () => {
  const server = await localModel();
  try {
    const cfg = JSON.parse(server.env.OPENCODE_CONFIG_CONTENT);
    const url = cfg.provider.localtest.options.baseURL;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    const send = (tools: object[]) => fetch(url + "/chat/completions", { method: "POST",
      body: JSON.stringify({ model: "qwenlocal", tools, messages: [{ role: "user", content: server.prompt }] }) }).then(r => r.text());
    await send([]);
    expect(server.count()).toBe(0);
    expect((await send([{}])).includes(server.reply)).toBe(true);
    expect(server.count()).toBe(1);
    await send([{}]);
    expect(server.count()).toBe(2);
  } finally { await server.close(); }
});
