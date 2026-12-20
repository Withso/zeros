// Runs one fixture key store operation in its own process, so a test can
// prove an open never blocks: the parent kills this process on a timeout.
import { FixtureFileKeyStore } from "../../device-key-store";

const [dir, tempName, op] = process.argv.slice(2);
const store = new FixtureFileKeyStore(dir, { tempName: () => tempName });
try {
  if (op === "load") store.load();
  else store.create();
  process.stdout.write("ok\n");
} catch (error) {
  process.stdout.write(`refused ${(error as { code?: string }).code ?? (error as Error).message}\n`);
}
