import { expect, it, vi } from "vitest";
import { readCloudV2History, readCloudV2SharingHistory, type HistoryStore } from "./history.js";
import type { CloudV2Store } from "./store.js";

const page = { revision: 4, messageCount: 9, fromIndex: 7, toIndex: 9, rows: [] };
function store() {
  return { messageRange: vi.fn(async () => page), messageTail: vi.fn(async () => page), messageSenders: vi.fn() } as unknown as
    HistoryStore & Pick<CloudV2Store, "messageSenders"> & { messageRange: ReturnType<typeof vi.fn>; messageTail: ReturnType<typeof vi.fn> };
}
const tail = (value: unknown, extra: object = {}) => ({ op: "messages.range", params: { chatId: "chat", tail: value, ...extra } });

it("answers messages.range { tail } from one read only when CLOUD_V2_HISTORY_TAIL_RANGE is on", async () => {
  const s = store();
  expect(await readCloudV2History(s, "workspace", tail(200), { tailRange: true })).toBe(page);
  expect(s.messageTail).toHaveBeenCalledExactlyOnceWith("workspace", "chat", 200, false, false);
  expect(await readCloudV2SharingHistory(s, "workspace", tail(2), { tailRange: true })).toBe(page);
  expect(s.messageTail).toHaveBeenLastCalledWith("workspace", "chat", 2, true, false);
  expect(s.messageRange).not.toHaveBeenCalled();
});

it("passes the opt-in for interaction results independently of shared senders", async () => {
  const s = store();
  const options = { tailRange: true, includeResults: true };
  expect(await readCloudV2History(s, "workspace", tail(2), options)).toBe(page);
  expect(s.messageTail).toHaveBeenCalledExactlyOnceWith("workspace", "chat", 2, false, true);
  const range = { op: "messages.range", params: { chatId: "chat", fromIndex: 0, toIndex: 5 } };
  expect(await readCloudV2SharingHistory(s, "workspace", range, options)).toBe(page);
  expect(s.messageRange).toHaveBeenCalledExactlyOnceWith("workspace", "chat", 0, 5, true, true);
});

it("refuses { tail } as an invalid range while the option is off, as an older control plane does", async () => {
  const s = store();
  for (const read of [readCloudV2History(s, "workspace", tail(200)), readCloudV2SharingHistory(s, "workspace", tail(200))])
    await expect(read).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  expect(s.messageTail).not.toHaveBeenCalled(); expect(s.messageRange).not.toHaveBeenCalled();
});

it.each([0, 501, 1.5, -1, "200", null])("refuses an invalid tail %j", async value => {
  const s = store();
  await expect(readCloudV2History(s, "workspace", tail(value), { tailRange: true })).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  expect(s.messageTail).not.toHaveBeenCalled();
});

it("refuses a tail mixed with explicit bounds, and keeps explicit ranges unchanged", async () => {
  const s = store();
  await expect(readCloudV2History(s, "workspace", tail(5, { fromIndex: 0, toIndex: 5 }), { tailRange: true }))
    .rejects.toMatchObject({ status: 400, code: "invalid_request" });
  expect(await readCloudV2History(s, "workspace", { op: "messages.range", params: { chatId: "chat", fromIndex: 0, toIndex: 5 } }, { tailRange: true })).toBe(page);
  expect(s.messageRange).toHaveBeenCalledExactlyOnceWith("workspace", "chat", 0, 5, false, false);
  expect(s.messageTail).not.toHaveBeenCalled();
});
