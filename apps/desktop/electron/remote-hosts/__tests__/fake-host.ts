import type { PairedHost } from "../paired-hosts";
import { testHostKey } from "./ssh-keys";

/**
 * A paired host record for tests whose controller is a stand-in: the fields
 * the service reads to show a host, with fixture keys and the grant given.
 */
export function fakePairedHost(hostId: string, repositories: Record<string, string[]>): PairedHost {
  return {
    hostId,
    profileId: "00000000-0000-4000-8000-00000000f001",
    hostKey: Buffer.alloc(32, 1).toString("base64url"),
    controllerId: "00000000-0000-4000-8000-00000000f002",
    controllerKey: Buffer.alloc(32, 2).toString("base64url"),
    carrier: "ssh", label: "studio.local", pairingAlias: "zeros-00000000-0000-4000-8000-00000000f003",
    carriers: { ssh: {
      user: "owner", host: "studio.local", port: 22,
      identityFile: "/Users/owner/.ssh/zeros_controller_ed25519.pub",
      sshPin: testHostKey(),
    } },
    grant: { grantEpoch: 1, repositories } as PairedHost["grant"],
    pairedAt: 0,
    lastSeen: null,
  };
}
