// A Dev preview and its device sign-in on loopback, for the installed CLI's
// real login, room reservation and removal. The issuer is the control plane's own.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, SignJWT } from "jose";
import { REMOTE_DIRECTORY_CONTEXTS, RemoteDirectoryRequestSchema } from "@zeros/protocol/remote-directory";
import { RemoteMachineEnrollSchema, remoteMachineHostProof } from "@zeros/protocol/remote-machines";
import { directorySigner } from "../../../../../control-plane/src/remote-hosts/directory-signer";
import { nodeRemoteCrypto } from "../../../../src/engine/host/device-keys";
import type { RelayIssuer } from "../../../../../control-plane/src/remote-hosts/relay-issuer";
import { PREVIEW_DESKTOP_CLIENT_ID, PREVIEW_WEB_CLIENT_ID } from "../../../dev-workos-auth-policy";

const CLAIMS = "https://zeros.build/";

/** The host key signs its own questions, so the control plane's own signer answers them here. */
type Machine = { machineId: string; hostId: string; profileId: string; hostKey: string };

export async function previewServer(issuer: RelayIssuer, lease: string) {
  const directories = directorySigner([{ sequence: 1, secret: randomBytes(32) }]);
  let machine: Machine | null = null;
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...await exportJWK(publicKey), kid: "journey", alg: "RS256", use: "sig" };
  const account = randomUUID(), subject = "user_" + randomUUID(), email = "journey@example.invalid";
  const devices = new Map<string, { code: string; approved: boolean }>();
  const tokens = new Set<string>();
  const owner = issuer.owner(account);
  const ended: string[] = [];
  const letters = (length: number) => Array.from(randomBytes(length), byte => "BCDFGHJKLMNPQRSTVWXZ"[byte % 20]).join("");
  async function answer(method: string, path: string, bearer: string | undefined, body: string): Promise<[number, unknown?]> {
    if (path === `/workos/sso/jwks/${PREVIEW_WEB_CLIENT_ID}`) return [200, { keys: [jwk] }];
    if (path === "/workos/user_management/authorize/device") {
      const device = randomBytes(24).toString("base64url"), code = `${letters(4)}-${letters(4)}`;
      devices.set(device, { code, approved: false });
      return [200, { device_code: device, user_code: code, verification_uri: "https://journey.authkit.app/device", expires_in: 600, interval: 1 }];
    }
    if (path === "/workos/user_management/authenticate") {
      const device = devices.get(new URLSearchParams(body).get("device_code") ?? "");
      if (!device?.approved) return [400, { error: "authorization_pending" }];
      const token = await new SignJWT({ sid: "session_" + randomUUID(), client_id: PREVIEW_DESKTOP_CLIENT_ID,
        [CLAIMS + "email"]: email, [CLAIMS + "email_verified"]: true }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setSubject(subject)
        .setJti(randomUUID()).setIssuer(`https://api.workos.com/user_management/${PREVIEW_WEB_CLIENT_ID}`).setAudience("https://dev-api.zeros.build")
        .setIssuedAt().setExpirationTime("30m").sign(privateKey);
      tokens.add(token);
      return [200, { access_token: token, refresh_token: randomBytes(32).toString("base64url"), user: { id: subject, email, email_verified: true } }];
    }
    const at = `/preview/p/${lease}/v1/`;
    if (!path.startsWith(at)) return [404];
    const route = path.slice(at.length);
    if (route === "remote-hosts/directory" && machine) {
      const { payload, signature } = JSON.parse(body) as { payload: string; signature: string };
      if (bearer || !nodeRemoteCrypto.verify(machine.hostKey, Buffer.from(`${REMOTE_DIRECTORY_CONTEXTS.request}\0${payload}`), signature)) return [403, { error: { code: "machine_proof_invalid" } }];
      const { nonce, after } = RemoteDirectoryRequestSchema.parse(JSON.parse(payload));
      if (after === 1) return [200, { state: "unchanged" }];
      const { machineId, ...audience } = machine;
      return [200, { state: "directory", keys: [], directory: directories.sign({
        format: 1, audience, revision: 1, nonce, issuedAt: Date.now(), maxAgeMs: null, projects: [],
        machine: { machineId, kind: "personal", ownerId: account, trustedPeople: false, offlineHistory: "allowed" },
        members: [{ accountId: account, name: "Journey", role: "owner", trusted: false, fullTerminal: false, git: null, devices: [], projects: [] }],
      }) }];
    }
    if (!bearer || !tokens.has(bearer)) return [401, { error: { code: "unauthorized" } }];
    if (route === "remote-hosts/machines" && method === "POST") {
      const input = RemoteMachineEnrollSchema.parse(JSON.parse(body));
      if (!nodeRemoteCrypto.verify(input.hostKey, Buffer.from(remoteMachineHostProof({ ...input, accountId: account })), input.signature)) return [403, { error: { code: "machine_proof_invalid" } }];
      machine ??= { machineId: randomUUID(), hostId: input.hostId, profileId: input.profileId, hostKey: input.hostKey };
      return [201, { machineId: machine.machineId, trust: { sequence: 1, key: directories.publicKey } }];
    }
    if (machine && route === `remote-hosts/machines/${machine.machineId}` && method === "DELETE") { machine = null; return [204]; }
    if (route === "me") return [200, { user: { id: account } }];
    if (route === "auth/sessions/end-current" && method === "POST") {
      tokens.delete(bearer);
      ended.push(bearer);
      return [204];
    }
    const input = JSON.parse(body || "{}") as { roomId: string; roomKey: string; slot: string; issuedAt: number };
    if (route === "remote-hosts/relay/reserve") return [200, { request: issuer.request("reserve", owner, input.roomId, input.roomKey) }];
    if (route === "remote-hosts/relay/ticket") return [200, { ticket: issuer.ticket(owner, input), expiresAt: input.issuedAt + 600_000 }];
    if (route === "remote-hosts/relay/remove") return [200, { request: issuer.request("remove", owner, input.roomId, input.slot) }];
    return [404];
  }
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const [status, value] = await answer(request.method!, request.url!, request.headers.authorization?.slice(7), Buffer.concat(chunks).toString());
      response.writeHead(status, { "content-type": "application/json" }).end(value === undefined ? undefined : JSON.stringify(value));
    })().catch(() => response.writeHead(500).end());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** The staff member enters the code on the sign-in page. */
    approve(code: string) {
      for (const device of devices.values()) if (device.code === code) device.approved = true;
    },
    /** How many sign-ins the CLI ended itself. */
    signedOut: () => ended.length,
    enrolled: () => machine !== null,
    close() { server.close(); server.closeAllConnections(); },
  };
}
