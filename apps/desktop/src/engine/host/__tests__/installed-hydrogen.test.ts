import { expect, it, vi } from "vitest";
import { hydrogenCommandTurn, prepareHydrogen } from "../installed-hydrogen";

const selected = [
  { id: "model", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-hydrogen" }] },
  { id: "thought_level", currentValue: "low", options: [{ value: "low" }] },
];

it("confirms Hydrogen and low thought level before any message", async () => {
  const change = vi.fn()
    .mockResolvedValueOnce({ configOptions: [selected[0], { ...selected[1], currentValue: "high" }] })
    .mockResolvedValueOnce({ configOptions: selected });
  await prepareHydrogen(selected.map(option => ({ ...option, currentValue: "other" })), change);
  expect(change.mock.calls).toEqual([["model", "gemini-4-hydrogen"], ["thought_level", "low"]]);
});

it("rejects a missing, ambiguous or substituted ACP selection", async () => {
  const changed = [...selected.slice(0, 1), { ...selected[1], currentValue: "high" }];
  for (const list of [[], [selected[1]], [...selected, selected[0]], changed]) {
    await expect(prepareHydrogen(list, async () => ({ configOptions: changed }))).rejects.toThrow();
  }
  await expect(prepareHydrogen(changed, async () => ({ configOptions: [
    { ...selected[0], currentValue: "other" }, selected[1],
  ] }))).rejects.toThrow();
});

it.runIf(process.platform === "darwin" && !!process.env.ZEROS_TEST_AGY)("checks the host login and selected model without a prompt", async () => {
  const stop = new AbortController();
  const ready = vi.fn(() => stop.abort());
  const command = vi.fn();
  const turn = hydrogenCommandTurn(() => process.env.ZEROS_TEST_AGY!, ready);
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(25_000)]);
  const check = async () => {
    for await (const item of turn({ prompt: "", signal, runCommand: command })) expect.fail(item);
  };
  await expect(check()).rejects.toThrow();
  expect(ready).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
}, 35_000);
