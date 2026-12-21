import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimProfile } from "../profile-owner";
import { listenForDesktop, connectProfile, type ServiceEndpoint } from "../profile-service";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

async function fixture(deployment?: string) {
  const root = mkdtempSync(join(tmpdir(), "zeros-service-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const owner = claimProfile(root, "service");
  cleanup.push(owner.release);
  const endpoint: ServiceEndpoint = {
    path: join(root, "owner.sock"), key: randomBytes(32), bootId: owner.bootId,
    profile: "a".repeat(64), root: "b".repeat(64), schema: 56, protocol: 22, deployment,
  };
  const shutdown = vi.fn();
  const prepareShutdown = vi.fn();
  const detach = vi.fn();
  const accept = vi.fn();
  const attach = vi.fn(() => ({ detach, accept }));
  const server = await listenForDesktop(endpoint, owner, { port: 24293, instance: "instance", attach, shutdown, prepareShutdown });
  cleanup.push(server.close);
  return { endpoint, shutdown, prepareShutdown, attach, accept, detach, server };
}

describe.skipIf(process.platform === "win32")("private engine admission", () => {
  it("refuses an attachment across Dev preview leases while allowing same-profile status and stop", async () => {
    const { endpoint, attach, shutdown } = await fixture("c".repeat(64));
    const other = { ...endpoint, deployment: "d".repeat(64) };
    await expect(connectProfile(other, "attach")).rejects.toThrow();
    await expect(connectProfile({ ...endpoint, deployment: undefined }, "attach")).rejects.toThrow();
    expect(attach).not.toHaveBeenCalled();
    const current = await connectProfile(endpoint, "attach");
    cleanup.push(current.close);
    const status = await connectProfile(other, "status");
    status.close();
    const stop = await connectProfile(other, "stop");
    stop.close();
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it("does not publish readiness for a failed desktop attachment", async () => {
    const { endpoint, attach } = await fixture();
    attach.mockImplementationOnce(() => { throw new Error("controller unavailable"); });
    await expect(connectProfile(endpoint, "attach")).rejects.toThrow();
    const next = await connectProfile(endpoint, "attach");
    cleanup.push(next.close);
  });

  it("does not confirm shutdown if the writer could not be sealed", async () => {
    const { endpoint, shutdown } = await fixture();
    const client = await connectProfile(endpoint, "attach");
    cleanup.push(client.close);
    const dropped = client.receive().then(() => false, () => true);
    shutdown.mockImplementationOnce(() => { throw new Error("could not seal"); });
    await expect(connectProfile(endpoint, "stop")).rejects.toThrow();
    expect(await dropped).toBe(true);
  });

  it("keeps the persistence channel open through shutdown and postpones if the flush fails", async () => {
    const { endpoint, shutdown, prepareShutdown, accept, detach } = await fixture();
    const controller = await connectProfile(endpoint, "attach");
    cleanup.push(controller.close);
    prepareShutdown.mockRejectedValueOnce(new Error("write refused"));
    await expect(connectProfile(endpoint, "stop")).rejects.toThrow();
    expect(shutdown).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
    shutdown.mockImplementationOnce(() => new Promise<void>(resolve => {
      accept.mockImplementationOnce(() => resolve());
      controller.send("final acknowledgement");
    }));
    const done = await connectProfile(endpoint, "stop");
    done.close();
    expect(accept).toHaveBeenCalledWith("final acknowledgement");
  });

  it("discards a process signal argument when shutdown is postponed", async () => {
    const { endpoint, server, prepareShutdown } = await fixture();
    prepareShutdown.mockRejectedValueOnce(new Error("secure save pending"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await Reflect.apply(server.shutdown, process, ["SIGTERM"]);
      expect(warn).toHaveBeenCalledOnce();
      const status = await connectProfile(endpoint, "status");
      status.close();
    } finally { warn.mockRestore(); }
  });

  it.each(["profile", "root", "bootId", "schema", "protocol", "key"] as const)("refuses a different %s before attaching", async field => {
    const { endpoint, attach, shutdown } = await fixture();
    const changed = field === "key" ? randomBytes(32) : typeof endpoint[field] === "string" ? "c".repeat(64) : 100;
    await expect(connectProfile({ ...endpoint, [field]: changed }, "attach")).rejects.toThrow();
    expect(attach).not.toHaveBeenCalled();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("admits a single desktop controller, allows status and reconnect, and only stops explicitly", async () => {
    const { endpoint, shutdown, accept, detach } = await fixture();
    const first = await connectProfile(endpoint, "attach");
    cleanup.push(first.close);
    expect(first.ready.port).toBe(24293);
    await expect(connectProfile(endpoint, "attach")).rejects.toThrow();
    const status = await connectProfile(endpoint, "status");
    expect(status.ready.instance).toBe("instance");
    status.close();
    first.send("control");
    await vi.waitFor(() => expect(accept).toHaveBeenCalledWith("control"));
    first.close();
    await vi.waitFor(() => expect(detach).toHaveBeenCalledTimes(1));
    expect(shutdown).not.toHaveBeenCalled();
    const next = await connectProfile(endpoint, "attach");
    cleanup.push(next.close);
    expect(next.ready).toEqual(first.ready);
    const retiring = expect(next.receive().then(line => JSON.parse(line))).resolves.toEqual({ type: "engine.profileStopping" });
    const stop = await connectProfile(endpoint, "stop");
    stop.close();
    await retiring;
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledTimes(1));
  });
});
