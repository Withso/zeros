import { describe, expect, it } from "vitest";
import { ApplicationEnvironment } from "./application-environment";

describe("application secret diagnostics", () => {
  const canary = 'synthetic-app-"value"\nsecond', fileSecret = "synthetic-file-only";
  const environment = () => new ApplicationEnvironment({ variables: { APP_SECRET: canary }, files: [{ path: ".env.local", content: `FILE_SECRET=${fileSecret}\n` }] });
  it("removes literal, JSON-escaped, URI and encoded values without logging replacements twice", () => {
    const app = environment();
    for (const value of [canary, JSON.stringify(canary).slice(1, -1), encodeURIComponent(canary), Buffer.from(canary).toString("base64"), fileSecret]) {
      expect(app.text(`before ${value} after`) === "before [redacted] after").toBe(true);
    }
    expect(new ApplicationEnvironment({ variables: { VALUE: "redacted" }, files: [] }).text("redacted redacted")).toBe("[redacted] [redacted]");
  });
  it("preserves protocol and history identities when a short app value occurs in their spelling", () => {
    const app = new ApplicationEnvironment({ variables: { VALUE: "text" }, files: [] });
    expect(app.value({ type: "text", sessionUpdate: "agent_message_chunk", sessionId: "text-id", content: { type: "text", text: "text" } }))
      .toEqual({ type: "text", sessionUpdate: "agent_message_chunk", sessionId: "text-id", content: { type: "text", text: "[redacted]" } });
    const data = JSON.stringify({ type: "text", text: "text" });
    expect(app.value({ msgId: "text", data })).toEqual({ msgId: "text", data: JSON.stringify({ type: "text", text: "[redacted]" }) });
  });
  it("redacts values split across every stream boundary and UTF-8 fragments", () => {
    const secret = "synthetic-☃-secret";
    for (let index = 1; index < Buffer.byteLength(secret); index++) {
      const app = new ApplicationEnvironment({ variables: { VALUE: secret }, files: [] }), chunks: string[] = [];
      const stream = app.stream(value => chunks.push(value)), bytes = Buffer.from(`before ${secret} after`);
      stream.push(bytes.subarray(0, 7 + index)); stream.push(bytes.subarray(7 + index)); stream.end();
      expect(chunks.join("") === "before [redacted] after").toBe(true);
    }
  });
  it("writes a character whole, wherever the held-back part begins", () => {
    for (let length = 4; length < 12; length++) {
      const app = new ApplicationEnvironment({ variables: { VALUE: "x".repeat(length) }, files: [] }), chunks: string[] = [];
      const stream = app.stream(value => chunks.push(value));
      for (const character of "a🙂b🙂🙂c🙂🙂🙂") stream.push(Buffer.from(character));
      stream.end();
      expect(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString()).toBe("a🙂b🙂🙂c🙂🙂🙂");
    }
  });
  it("redacts trimmed lines when a multiline value is printed one line at a time", () => {
    const line = "synthetic-private-key-line";
    const app = new ApplicationEnvironment({ variables: { VALUE: ` short\r\n  ${line}  \r\nend` }, files: [] });
    expect(app.diagnostic(`short ${line} end`)).toBe("short [redacted] end");
    let output = "";
    const stream = app.stream(text => { output += text; });
    stream.push(Buffer.from(line.slice(0, 12)));
    stream.push(Buffer.from(`${line.slice(12)}\n`));
    stream.end();
    expect(output).toBe("[redacted]\n");
  });
  it("preserves error classification when an app value matches a protocol enum", () => {
    const app = new ApplicationEnvironment({ variables: { VALUE: "error" }, files: [] });
    expect(app.value({ sessionId: "execution", update: { sessionUpdate: "error_notice", severity: "error",
      code: "provider_error", failureKind: "authentication", message: "error", recoverable: false } })).toEqual({
      sessionId: "execution", update: { sessionUpdate: "error_notice", severity: "error", code: "provider_error",
        failureKind: "authentication", message: "[redacted]", recoverable: false },
    });
  });
  it("raw tool data cannot inherit protocol identity exclusions", () => {
    const app = environment();
    expect(app.value({ sessionId: "execution", update: { sessionUpdate: "tool_call", toolCallId: "tool",
      rawOutput: { id: canary, type: canary, data: JSON.stringify({ sessionId: fileSecret }) } } })).toEqual({
      sessionId: "execution", update: { sessionUpdate: "tool_call", toolCallId: "tool",
        rawOutput: { id: "[redacted]", type: "[redacted]", data: JSON.stringify({ sessionId: "[redacted]" }) } },
    });
  });
  it("preserves fallback and mode facts but scrubs an ordinary rationale with the same text", () => {
    const app = new ApplicationEnvironment({ variables: { VALUE: "overloaded", MODE: "plan", MODEL: "fixture-model" }, files: [] });
    const fallback = { provider: "claude", fromModel: "fixture-model", toModel: "fixture-model-next", scope: "session", reason: "overloaded" };
    expect(app.value({ sessionUpdate: "model_fallback", ...fallback })).toEqual({ sessionUpdate: "model_fallback", ...fallback });
    expect(app.value({ data: JSON.stringify({ modelFallback: fallback }) })).toEqual({ data: JSON.stringify({ modelFallback: fallback }) });
    expect(app.value({ sessionUpdate: "mode_switch", from: "plan", to: "bypass", reason: "plan overloaded" }))
      .toEqual({ sessionUpdate: "mode_switch", from: "plan", to: "bypass", reason: "[redacted] [redacted]" });
  });
  it("scrubs arbitrary diagnostic JSON regardless of its property names", () => {
    const app = environment();
    const output = app.diagnostic(JSON.stringify({ id: canary, type: fileSecret, nested: { [fileSecret]: canary } }));
    expect(output.includes(fileSecret) || output.includes(JSON.stringify(canary).slice(1, -1))).toBe(false);
  });
});

describe("worker-delivered secrets", () => {
  it("replaces the child snapshot while old and live streams redact both generations", () => {
    const old = "synthetic-old-value", next = "synthetic-reloaded-value";
    const app = new ApplicationEnvironment({ variables: { VALUE: old, REMOVED: old }, files: [] });
    const before = app.variables;
    let output = "";
    const stream = app.stream(text => { output += text; });
    app.replace({ variables: { VALUE: next }, files: [] });
    stream.push(Buffer.from(`${old} ${next.slice(0, 10)}`));
    stream.push(Buffer.from(next.slice(10)));
    stream.end();
    expect(before === app.variables).toBe(false);
    expect(before.VALUE === old && before.REMOVED === old).toBe(true);
    expect(app.variables.VALUE === next && !("REMOVED" in app.variables)).toBe(true);
    expect(output).toBe("[redacted] [redacted]");
  });

  it("scrubs a protected token from text, values, diagnostics and later streams, and ignores empty or repeated values", () => {
    const token = `zw2a_${"P".repeat(43)}`, environment = new ApplicationEnvironment();
    expect(environment.text(`token ${token}`)).toBe(`token ${token}`);
    environment.protect([undefined, "", token]); environment.protect([token]);
    expect(environment.text(`token ${token}`)).toBe("token [redacted]");
    expect(environment.value({ kind: "agent", text: `x ${JSON.stringify(token)}` })).toEqual({ kind: "agent", text: "x \"[redacted]\"" });
    expect(environment.diagnostic(JSON.stringify({ rawOutput: token }))).not.toContain(token);
    let output = ""; const stream = environment.stream(text => { output += text; });
    stream.push(Buffer.from(token.slice(0, 20))); stream.push(Buffer.from(`${token.slice(20)}\n`)); stream.end();
    expect(output).toBe("[redacted]\n");
  });
});
