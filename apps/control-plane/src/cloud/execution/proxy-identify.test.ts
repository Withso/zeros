import { expect, it, vi } from "vitest";
import { proxyExecution } from "./proxy.js";

it("identifies a verified execution token before its login read or renewal finishes", async () => {
  let renewed!: () => void;
  const renewal = new Promise<void>(resolve => { renewed = resolve; });
  const identify = vi.fn();
  const execution = { proxyAccess: vi.fn(async (_token: string, verified?: (workspaceId: string) => void) => {
    verified?.("workspace-1");
    await renewal;
    throw Object.assign(new Error("stop"), { status: 503 });
  }) };
  const reply = proxyExecution({ execution: execution as never, token: "synthetic", request: new Request("http://proxy.test/v1/responses"),
    rest: "/responses", headers: new Headers(), fetch: vi.fn() as never, models: {} as never, identify }).catch(() => undefined);
  await new Promise(resolve => setImmediate(resolve));
  expect(identify).toHaveBeenCalledExactlyOnceWith("workspace-1");
  renewed();
  await reply;
  expect(identify).toHaveBeenCalledOnce();
});
