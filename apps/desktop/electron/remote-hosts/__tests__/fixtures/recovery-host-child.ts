// The real host program, direct or behind Relay, with two test-only changes:
// a write can be paused once its receipt is claimed, or once it ran and before
// that is recorded, and the agent is the host's offline fixture. Everything
// else is what the installed CLI runs.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { RealHostEnginePort } from "../../../../src/engine/host/engine-port";
import { runInternalHost } from "../../../../src/engine/host/internal-launch";
import { HostReceiptLedger } from "../../../../src/engine/host/receipt-ledger";

const dir = process.env.ZEROS_TEST_RECOVERY_DIR!;
const plan = join(dir, "hold");

/** Null unless the test asked for a pause here. Marks the operation as held, then waits for the test to lift it. */
function held(point: "claimed" | "ran", operationId: string): Promise<void> | null {
  if (!existsSync(plan) || readFileSync(plan, "utf8") !== point) return null;
  writeFileSync(join(dir, `${point}-${operationId}`), String(process.pid));
  return (async () => { while (existsSync(plan)) await sleep(10); })();
}

const ledger = HostReceiptLedger.prototype;
const { claim, settle } = ledger;
ledger.claim = function (receipt) {
  const existing = claim.call(this, receipt);
  // The adapter awaits both, as the protocol's ledger allows.
  return existing ?? held("claimed", receipt.operationId)?.then(() => undefined) as undefined;
};
ledger.settle = function (operationId, ...rest) {
  const paused = held("ran", operationId);
  return paused ? paused.then(() => settle.call(this, operationId, ...rest)) as unknown as void : settle.call(this, operationId, ...rest);
};

const port = RealHostEnginePort.prototype;
for (const name of ["startTurn", "upsertChatIfOwnedOrAbsent"] as const) {
  const original = port[name] as (...args: unknown[]) => unknown;
  (port as unknown as Record<string, unknown>)[name] = function (this: object, ...args: unknown[]) {
    Object.assign(this, { sessions: null, textTurns: undefined });
    return original.apply(this, args);
  };
}

const [kind, ...args] = process.argv.slice(2);
// Loaded by name: the program's type check is the engine's, not Electron's.
const relay: string = "../../../../src/engine/host/installed-relay";
const run: Promise<number> = kind === "host" ? import(relay).then((module: { runInstalledRelay(): Promise<number> }) => module.runInstalledRelay())
  : runInternalHost(["start", "--profile", args[0]!, ...(args[1] ? ["--terminal"] : [])], { secret: async () => process.env.ZEROS_TEST_RECOVERY_PHRASE!, bubblewrap: args[1] });
void run.then(code => process.exit(code), error => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
