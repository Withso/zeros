import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JsonRpcStdioClient } from "../jsonrpc";

const clients: JsonRpcStdioClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.close(); });
function process(order: string[] = []) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (line: string) => {
    order.push("stdin_write");
    const frame = JSON.parse(line);
    if (frame.id !== undefined) child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { admitted: true } })}\n`);
  });
  const client = new JsonRpcStdioClient(child as unknown as ChildProcess, { onOutbound: () => order.push("outbound"), defaultTimeoutMs: 20 });
  clients.push(client); return { child, client };
}

describe("trusted per-request native write observation", () => {
  it("keeps the runtime busy until an inbound host request has settled", async () => {
    const { client, child } = process();
    let finish!: () => void;
    client.onRequest("host", () => new Promise<void>(resolve => { finish = resolve; }));
    expect(client.idle).toBe(true);
    child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "host" }) + "\n");
    expect(client.idle).toBe(false);
    finish();
    await Promise.resolve();
    expect(client.idle).toBe(true);
    client.close();
    expect(client.idle).toBe(false);
  });

  it("observes actual write return after the legacy outbound hook and before awaited acknowledgement", async () => {
    const order: string[] = [], { client } = process(order);
    const result = await client.request("turn/start", {}, { onWritten: () => order.push("written") });
    order.push("acknowledged");
    expect(order).toEqual(["outbound", "stdin_write", "written", "acknowledged"]);
    expect(result).toEqual({ admitted: true });
  });

  it("contains observer failure without changing the native request result", async () => {
    const observed = vi.fn(() => { throw new Error("synthetic-observer-error"); }), { client } = process();
    await expect(client.request("turn/start", {}, { onWritten: observed })).resolves.toEqual({ admitted: true });
    expect(observed).toHaveBeenCalledOnce();
  });

  it("records buffered submission even when write returns false, without treating it as native receipt", async () => {
    const observed = vi.fn(), { child, client } = process(), write = child.stdin.write.bind(child.stdin);
    vi.spyOn(child.stdin, "write").mockImplementationOnce(chunk => { write(chunk); return false; });
    await expect(client.request("turn/start", {}, { onWritten: observed })).resolves.toEqual({ admitted: true });
    expect(observed).toHaveBeenCalledOnce();
  });

  it("keeps notifications and old requests unchanged without an observer", async () => {
    const order: string[] = [], { client } = process(order);
    client.notify("initialized", {});
    await expect(client.request("model/list", {})).resolves.toEqual({ admitted: true });
    expect(order).toEqual(["outbound", "stdin_write", "outbound", "stdin_write"]);
  });

  it("does not claim a write on a closed client", async () => {
    const observed = vi.fn(), { client } = process(); client.close();
    await expect(client.request("turn/start", {}, { onWritten: observed })).rejects.toThrow("client is closed");
    expect(observed).not.toHaveBeenCalled();
  });

  it("does not claim a write when stdin throws", async () => {
    const observed = vi.fn(), { child, client } = process();
    vi.spyOn(child.stdin, "write").mockImplementationOnce(() => { throw new Error("synthetic-write-refusal"); });
    await expect(client.request("turn/start", {}, { onWritten: observed })).rejects.toThrow("synthetic-write-refusal");
    expect(observed).not.toHaveBeenCalled();
  });

  it("does not claim a write if the native transport disappeared", async () => {
    const observed = vi.fn(), { child, client } = process(); Object.assign(child, { stdin: null });
    await expect(client.request("turn/start", {}, { onWritten: observed, timeoutMs: 5 })).rejects.toThrow("timed out");
    expect(observed).not.toHaveBeenCalled();
  });
});

describe("JSON-RPC frame handling", () => {
  it.each(['{"id":1,', '{"id": 1, ', '{"id":\t1,\t', '{"jsonrpc":"2.0","id":1,', '{ "jsonrpc" : "2.0", "id" : 1 , '])("rejects only the oversized resume response with prefix %s", async prefix => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const client = new JsonRpcStdioClient(child as unknown as ChildProcess);
    clients.push(client);
    const message = "Codex could not resume this conversation.";
    const resume = client.request("thread/resume", {}, { oversizedResponseMessage: message }).catch(error => error.message);
    const other = client.request("thread/read", {}, { oversizedResponseMessage: message });
    const large = "x".repeat(8 * 1024 * 1024);
    child.stdout.write('{"method":"update","params":{"id":2,"result":"' + large + '"}}\n');
    child.stdout.write(prefix + '"result":{"thread":{"turns":["' + large);
    const result = await Promise.race([resume, new Promise(resolve => setImmediate(resolve))]);
    child.stdout.write('{"id":2,"result":false}\n{"id":2,"result":true}\n');
    await expect(other).resolves.toBe(true);
    expect(result).toBe(message);
    expect(client.idle).toBe(true);
  });

  it.each(["startup banner", "{}", "oversized"])("only strict clients stop on %s", input => {
    const line = input === "oversized" ? "x".repeat(8 * 1024 * 1024) : input;
    for (const strictFrames of [undefined, true]) {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
      const client = new JsonRpcStdioClient(child as unknown as ChildProcess, { strictFrames });
      clients.push(client);
      const update = vi.fn();
      client.onNotification("update", update);
      child.stdout.write(line + "\n");
      child.stdout.write('{"jsonrpc":"2.0","method":"update","params":{}}\n');
      expect(update).toHaveBeenCalledTimes(strictFrames ? 0 : 1);
    }
  });
});
