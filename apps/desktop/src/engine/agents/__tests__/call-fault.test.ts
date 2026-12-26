import { expect, it } from "vitest";
import { logCallFault } from "../call-fault";

const said = (operation: string, error: unknown) => {
  const lines: string[] = [];
  logCallFault(operation, error, line => { lines.push(line); });
  expect(lines).toHaveLength(1);
  return lines[0]!;
};
const missingMethod = () => (({}) as { pluck(): void }).pluck();

it("names the operation, the kind of the fault and where it happened", () => {
  let fault: unknown;
  try { missingMethod(); } catch (error) { fault = error; }
  expect(said("message.send", fault)).toMatch(/^\[Zeros\] A call from an agent failed: operation=message\.send fault=TypeError at=missingMethod:\d+:\d+$/);
  expect(said("session.wait", Object.assign(new Error("no"), { code: "SQLITE_BUSY", stack: undefined }))).toBe("[Zeros] A call from an agent failed: operation=session.wait fault=Error code=SQLITE_BUSY");
});

it("never repeats what the fault says, a path or what isn't a fault", () => {
  const words = "Priya's plan\n    at secretWords (/Users/priya/plan.md:1:2)", fault = new Error(words);
  fault.stack = `Error: ${words}\n    at /Users/priya/My Work/engine.js:10:20\n    at run (/Users/priya/engine.js:3:4)`;
  expect(said("chat.create", fault)).toBe("[Zeros] A call from an agent failed: operation=chat.create fault=Error at=:10:20");
  fault.stack = "secretWords (/Users/priya/plan.md:1:2)";
  fault.name = "Priya's fault";
  expect(said("Priya's operation", Object.assign(fault, { code: "Priya's code" }))).toBe("[Zeros] A call from an agent failed: operation=unknown fault=unknown");
  for (const other of ["Priya's words", { message: "Priya's words", stack: "at x (/Users/priya:1:2)" }, null, undefined]) expect(said("chat.create", other)).toBe("[Zeros] A call from an agent failed: operation=chat.create fault=unknown");
});
