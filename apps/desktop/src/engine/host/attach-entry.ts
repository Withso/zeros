// DEV ONLY: the forced command a host owner puts on a controller's
// restricted SSH key, run through tsx from a source checkout:
//
//   restrict,command="<node> --import tsx <checkout>/apps/desktop/src/engine/host/attach-entry.ts --profile <dir>" ssh-ed25519 …
//
// The profile is fixed here, by the forced command; whatever the controller
// asked to run (SSH_ORIGINAL_COMMAND) is never read. Not part of the shipped
// `zeros` launcher, and no build bundles it.
import { runHostAttach } from "./attach";

void runHostAttach(process.argv.slice(2), { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr })
  .then(code => {
    process.stdout.write("", () => process.exit(code));
  });
