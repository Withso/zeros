import { randomUUID } from "node:crypto";
import { RemoteOperationReceiptSchema } from "@zeros/protocol/remote-host";
import { openHostStateDb } from "../../host-db";
import { hostProfileLayout } from "../../profile";
import { acquireHostProfileLock } from "../../profile-lock";
import { HostReceiptLedger } from "../../receipt-ledger";
import { openHostProfile } from "../../start";

const [, , action, target, value] = process.argv;

if (action === "lock") {
  try {
    const owner = acquireHostProfileLock(hostProfileLayout(target));
    process.stdout.write(JSON.stringify({ ok: true, bootId: owner.bootId }) + "\n");
    process.stdin.once("data", () => { owner.release(); process.stdin.pause(); });
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, message: (error as Error).message }) + "\n");
  }
} else if (action === "open") {
  try {
    const opened = openHostProfile({ root: target });
    process.stdout.write(JSON.stringify({ ok: true, bootId: opened.bootId }) + "\n");
    process.stdin.once("data", () => { opened.release(); process.stdin.pause(); });
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, message: (error as Error).message }) + "\n");
  }
} else if (action === "claim") {
  const receipt = RemoteOperationReceiptSchema.parse(JSON.parse(value));
  const bootId = randomUUID();
  const db = openHostStateDb(target, { bootId });
  const ledger = new HostReceiptLedger(db, bootId);
  process.stdout.write("ready\n");
  process.stdin.once("data", () => {
    const inserted = ledger.claim(receipt) === undefined;
    db.close();
    process.stdout.write(JSON.stringify({ inserted }) + "\n");
    process.stdin.pause();
  });
} else {
  throw new Error("Unknown host race");
}
