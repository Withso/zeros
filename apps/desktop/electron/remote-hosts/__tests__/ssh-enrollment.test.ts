// The SSH steps of Add a Mac (gate 2.6a): the host's keys fetched with
// ssh-keyscan for the owner to compare (only valid keys for that exact host
// and port, each type once), with OpenSSH's own fingerprint.

import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { parseSshKeyscan, sshKeyFingerprint, systemSshHostScanner } from "../ssh-enrollment";
import { testHostKey } from "./ssh-keys";

const ed = testHostKey("ssh-ed25519");
const ec = testHostKey("ecdsa-sha2-nistp256");

describe("ssh-keyscan output", () => {
  it("keeps valid keys for this host and port only, each type once, in a fixed order", () => {
    const other = testHostKey("ssh-ed25519");
    const output = [
      "# studio.local:22 SSH-2.0-OpenSSH_9.6",
      `studio.local ${ec.algorithm} ${ec.key}`,
      `studio.local ${ed.algorithm} ${ed.key}`,
      `studio.local ${other.algorithm} ${other.key}`,
      `elsewhere.local ${ed.algorithm} ${ed.key}`,
      `studio.local ssh-ed25519 ${ed.key.slice(0, 40)}`,
      `studio.local ${ed.algorithm} ${ed.key} trailing`,
    ].join("\n");
    expect(parseSshKeyscan(output, "studio.local", 22)).toEqual([
      { ...ed, fingerprint: sshKeyFingerprint(ed.key) },
      { ...ec, fingerprint: sshKeyFingerprint(ec.key) },
    ]);
    expect(parseSshKeyscan(output, "studio.local", 2222)).toEqual([]);
    expect(parseSshKeyscan(`[studio.local]:2222 ${ed.algorithm} ${ed.key}`, "studio.local", 2222)).toHaveLength(1);
  });

  it("fingerprints a key the way OpenSSH prints it: unpadded Base64 of the record's SHA-256", () => {
    const digest = createHash("sha256").update(Buffer.from(ed.key, "base64")).digest("base64");
    expect(sshKeyFingerprint(ed.key)).toBe(`SHA256:${digest.replace(/=+$/, "")}`);
    expect(sshKeyFingerprint(ed.key)).not.toContain("=");
  });
});

describe("the system scanner", () => {
  it("runs ssh-keyscan once with fixed arguments, no shell and an empty environment", async () => {
    const dir = tempDir("zrc-keyscan-");
    const log = path.join(dir, "args.log");
    const fake = path.join(dir, "ssh-keyscan");
    writeFileSync(fake, [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > '${log}'`,
      `env | grep -c . >> '${log}' || true`,
      `echo 'studio.local ${ed.algorithm} ${ed.key}'`,
    ].join("\n"));
    chmodSync(fake, 0o755);
    const scan = systemSshHostScanner({ keyscanPath: fake, timeoutSeconds: 3 });
    expect(await scan({ host: "studio.local", port: 22 })).toEqual({ ok: true, keys: [{ ...ed, fingerprint: sshKeyFingerprint(ed.key) }] });
    const [args, envCount] = [readFileSync(log, "utf8").trim().split("\n").slice(0, -1), readFileSync(log, "utf8").trim().split("\n").at(-1)];
    expect(args).toEqual(["-T", "3", "-p", "22", "-t", "ed25519,ecdsa", "--", "studio.local"]);
    // /bin/sh itself may set a few variables (PWD and the like); nothing of this process's environment is passed.
    expect(Number(envCount)).toBeLessThan(5);
  });

  it("refuses an option-like or malformed host before running anything, and reports a scan with no keys", async () => {
    const dir = tempDir("zrc-keyscan-");
    const fake = path.join(dir, "ssh-keyscan");
    writeFileSync(fake, "#!/bin/sh\nexit 1\n");
    chmodSync(fake, 0o755);
    const scan = systemSshHostScanner({ keyscanPath: fake });
    expect(await scan({ host: "-oProxyCommand=x", port: 22 })).toEqual({ ok: false, reason: "invalid-host" });
    expect(await scan({ host: "a b", port: 22 })).toEqual({ ok: false, reason: "invalid-host" });
    expect(await scan({ host: "studio.local", port: 0 })).toEqual({ ok: false, reason: "invalid-host" });
    expect(await scan({ host: "studio.local", port: 22 })).toEqual({ ok: false, reason: "scan-failed" });
  });
});
