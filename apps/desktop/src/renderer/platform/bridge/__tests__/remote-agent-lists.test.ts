import { expect, it, vi } from "vitest";
import type { RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { RemoteAgentLists } from "../remote-agent-lists";

const list = (version: string) => ({ checkedAt: 1, agents: [{ provider: "claude", version }] }) as unknown as RemoteAgentsList;

it("reads a computer's agents once for everyone, keeps them without a connection, and reads again once it is back", async () => {
  let connected = true;
  const read = vi.fn(async (_host: string) => list("1"));
  const lists = new RemoteAgentLists({ connected: () => connected, read });
  const one = vi.fn(), two = vi.fn();
  const leave = lists.subscribe("a", one);
  lists.subscribe("a", two);
  await vi.waitFor(() => expect(lists.view("a")).toEqual(list("1")));
  expect(read).toHaveBeenCalledOnce();
  expect(one).toHaveBeenCalledOnce();
  expect(two).toHaveBeenCalledOnce();

  connected = false;
  lists.changed("a");
  expect(lists.view("a")).toEqual(list("1"));
  expect(read).toHaveBeenCalledOnce();
  connected = true;
  read.mockResolvedValueOnce(list("2"));
  leave();
  lists.changed("a");
  await vi.waitFor(() => expect(lists.view("a")).toEqual(list("2")));
  expect(one).toHaveBeenCalledOnce();

  read.mockRejectedValueOnce(new Error("no answer"));
  await lists.refresh("a");
  expect(lists.view("a")).toEqual(list("2"));
  lists.forget("a");
  expect(lists.view("a")).toBeUndefined();
});

it("reads again when the computer comes back while an earlier read is still open", async () => {
  const answers: { resolve(value: RemoteAgentsList): void; reject(error: Error): void }[] = [];
  const lists = new RemoteAgentLists({ connected: () => true, read: () => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }) });
  lists.subscribe("a", () => {});
  lists.changed("a");
  answers[0]!.reject(new Error("host-changed"));
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[1]!.resolve(list("2"));
  await vi.waitFor(() => expect(lists.view("a")).toEqual(list("2")));
});

it("does not keep an answer that lands after the computer was forgotten", async () => {
  let answer!: (value: RemoteAgentsList) => void;
  const lists = new RemoteAgentLists({ connected: () => true, read: () => new Promise(resolve => { answer = resolve; }) });
  const reading = lists.refresh("a");
  lists.forget("a");
  answer(list("1"));
  await reading;
  expect(lists.view("a")).toBeUndefined();
});
