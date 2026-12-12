import { expect, it, vi } from "vitest";
import { answerCloudV2Offline } from "./composition.js";
import { readCloudV2History, readCloudV2SharingHistory, type HistoryStore } from "./history.js";
import type { CloudV2Store, CloudV2Workspace } from "./store.js";

const index = { prompts: [{ msgId: "u1", text: "first", createdAt: 1 }] };
const store = (promptIndex = true) => ({ messageSenders: vi.fn(), ...(promptIndex ? { promptIndex: vi.fn(async () => index) } : {}) }) as unknown as
  HistoryStore & Pick<CloudV2Store, "messageSenders"> & { promptIndex?: ReturnType<typeof vi.fn> };
const read = (params: object) => ({ op: "messages.prompts", params });

it("answers the prompt index from the mirror for the Creator and for teammates", async () => {
  const s = store();
  expect(await readCloudV2History(s, "workspace", read({ chatId: "chat" }))).toBe(index);
  expect(await readCloudV2SharingHistory(s, "workspace", read({ chatId: "chat" }))).toBe(index);
  expect(s.promptIndex).toHaveBeenCalledTimes(2);
  expect(s.promptIndex).toHaveBeenLastCalledWith("workspace", "chat");
});

it.each([{}, { chatId: "" }, { chatId: 1 }])("refuses a prompt index read without a chat: %j", async params => {
  const s = store();
  await expect(readCloudV2History(s, "workspace", read(params))).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  expect(s.promptIndex).not.toHaveBeenCalled();
});

it("refuses the read as unsupported where the store has no index", async () => {
  await expect(readCloudV2History(store(false), "workspace", read({ chatId: "chat" })))
    .rejects.toMatchObject({ status: 400, code: "invalid_request" });
});

it("answers a stopped workspace's relay read from the mirror", async () => {
  const s = store();
  const reply = await answerCloudV2Offline(s, { id: "workspace" } as CloudV2Workspace,
    { type: "WORKSPACE_REQUEST", id: "r1", op: "messages.prompts", params: { chatId: "chat" } });
  expect(reply).toMatchObject({ type: "WORKSPACE_RESPONSE", requestId: "r1", op: "messages.prompts", result: index });
});
