import { randomUUID } from "node:crypto";
import { it, expect, vi } from "vitest";
import { DriveControl } from "../drive-control";

function setup() {
  const account = randomUUID(),
    second = randomUUID();
  let session = { accountId: account, sessionId: randomUUID(), accessToken: randomUUID() };
  const lines: string[] = [];
  const request = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ matches: [], ambiguous: [], grant: null }),
  );
  const control = new DriveControl({
    user: () => session,
    session: async () => session,
    base: () => "https://example.invalid",
    fetch: request,
    write: (line) => {
      lines.push(line);
      return true;
    },
  });
  const ask = { type: "drive.request", id: randomUUID(), account, repositories: [{ repository: "123" }] };
  return {
    account,
    control,
    request,
    lines,
    ask,
    change: () => {
      session = { ...session, accountId: second, sessionId: randomUUID() };
    },
    secret: session.accessToken,
  };
}
it("keeps sign-in in main and accepts only the fixed ticket request for this account", async () => {
  const { control, lines, ask, request, secret } = setup();
  await control.receive({ ...ask, url: "https://other.invalid" });
  await control.receive({ ...ask, account: randomUUID() });
  expect(request).not.toHaveBeenCalled();
  await control.receive(ask);
  expect(request).toHaveBeenCalledOnce();
  const [url, init] = request.mock.calls[0];
  expect(url).toBe("https://example.invalid/v1/drive/ticket");
  expect(JSON.parse(String(init.body))).toEqual({ repositories: ask.repositories });
  expect(init.redirect).toBe("error");
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ id: ask.id, data: { grant: null } });
  expect(lines.join("").includes(secret)).toBe(false);
});
it("retires the previous account immediately even when a ticket response arrives late", async () => {
  const { control, lines, ask, request, change } = setup();
  let resolve!: (value: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  request.mockImplementationOnce(() => pending);
  const work = control.receive(ask);
  await vi.waitFor(() => expect(request).toHaveBeenCalled());
  change();
  control.changed();
  expect(request.mock.calls[0][1].signal?.aborted).toBe(true);
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ type: "host.drive.reset" });
  resolve(Response.json({ matches: [], ambiguous: [], grant: null }));
  await work;
  expect(lines.some((l) => JSON.parse(l).data)).toBe(false);
});
it("keeps the same account offline when refresh cannot reach the server", async () => {
  const account = randomUUID(),
    lines: string[] = [];
  const control = new DriveControl({
    user: () => ({ accountId: account, sessionId: "one" }),
    session: async () => null,
    base: () => "",
    fetch: vi.fn(),
    write: (line) => {
      lines.push(line);
      return true;
    },
  });
  await control.receive({ type: "drive.request", id: randomUUID(), account, repositories: [{ repository: "123" }] });
  expect(JSON.parse(lines[0]).error).toBe("offline");
});
