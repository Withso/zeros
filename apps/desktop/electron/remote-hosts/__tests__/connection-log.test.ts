import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { logHungUp } from "../connection-log";
import { isPushed } from "../pushed-frames";

it("says why this app ended a connection, with a short code at most", () => {
  const lines: string[] = [], id = randomUUID(), say = (...input: Parameters<typeof logHungUp> extends [infer A, infer B, ...unknown[]] ? [A, B, unknown?] : never) => logHungUp(input[0], input[1], input[2], line => { lines.push(line); });
  say(id, "relay-frame", "handout"); say(id, "bad-answer", "workspace.get"); say(null, "account-changed");
  for (const secret of ["Priya's MacBook", "wss://relay.example/stream", "x".repeat(49), { body: "words" }, 7, undefined]) say(id, "relay-frame", secret);
  const line = (reason: string) => `[remote-hosts] connection ended here computer=${id.slice(0, 8)} reason=${reason}`;
  expect(lines).toEqual([line("relay-frame detail=handout"), line("bad-answer detail=workspace.get"), "[remote-hosts] connection ended here computer=all reason=account-changed", ...Array(6).fill(line("relay-frame"))]);
});

it("knows every kind of frame that a computer sends by itself", () => {
  expect(["event", "grant", "access", "handout", "result", "access-ended", "later", undefined].filter(isPushed)).toEqual(["event", "grant", "access", "handout"]);
});
