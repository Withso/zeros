import { RemoteGithubRequestSchema, remoteGithubSigned, type RemoteGithubIntent, RemoteGithubIntentSchema, RemoteGithubStandingSchema, RemoteGithubUseSchema, type RemoteGithubUseReply } from "@zeros/protocol/remote-github";
import { randomBytes } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { z } from "zod";
import { REMOTE_ADDING_CONTEXTS, RemoteAddingAnswerSchema } from "@zeros/protocol/remote-adding";
import { directoryFormatFor, REMOTE_DIRECTORY_CONTEXTS, RemoteDirectoryRequestSchema, type RemoteDirectory, type RemoteSignedText } from "@zeros/protocol/remote-directory";
import { directorySigner } from "../../../../../control-plane/src/remote-hosts/directory-signer";
import { REMOTE_MACHINE_CONTEXTS } from "@zeros/protocol/remote-machines";
import { AGENT_HANDOVER_SERVER_PATHS } from "@zeros/protocol/agent-handover-server";
import { nodeRemoteCrypto } from "../device-keys";

type Facts = Omit<RemoteDirectory, "format" | "audience" | "nonce" | "issuedAt">;

/** A control plane on loopback that answers one host over HTTP, holding a question until it has something newer. */
export async function loopbackDirectory(audience: RemoteDirectory["audience"], facts: Facts, holdMs = 25_000) {
  let current = facts, reachable = true, paused = false, secrets = [{ sequence: 1, secret: randomBytes(32) }], issuer = directorySigner(secrets);
  const github: RemoteGithubIntent[] = [], received: string[] = [], used: string[] = [];
  /** What `git` and `gh` there get for this repository. */
  let use: (project: string) => RemoteGithubUseReply = () => ({ state: "refused", reason: "repository-refused" });
  const asked: Array<{ after: number | null; keySequence: number }> = [];
  /** What it says to a computer that names its Relay room. An older Zeros has no such route; 30 days after a removal the computer is unknown. */
  let rooms: "older" | "kept" | "removed" | "forgotten" = "older";
  const named: unknown[] = [];
  /** Where it serves work that agents hand over. None: it answers as Zeros does without that switch on. */
  let handovers: string | null = null;
  const handoversAsked: number[] = [];
  /** While the computer's setup waits for a device: its number, whom to give a wish, and what it answered. */
  const adding: { listening?: string; give?: (wish: RemoteSignedText) => void; answers: z.infer<typeof RemoteAddingAnswerSchema>[] } = { answers: [] };
  const waiting = new Set<() => void>();
  const signedBy = (key: string, use: Parameters<typeof remoteGithubSigned>[0], text: string, signature: string) => nodeRemoteCrypto.verify(key, remoteGithubSigned(use, text), signature);
  const addingRoutes = new Map<string, (signed: { payload: string; signature: string }, response: http.ServerResponse) => Promise<unknown> | unknown>([
    ["/v1/remote-hosts/adding", async ({ payload, signature }, response) => {
      if (!nodeRemoteCrypto.verify(audience.hostKey, Buffer.from(`${REMOTE_ADDING_CONTEXTS.listen}\0${payload}`), signature)) return response.writeHead(401).end();
      adding.listening = (JSON.parse(payload) as { listening: string }).listening;
      const wish = await new Promise<RemoteSignedText | null>(resolve => { adding.give = resolve; response.once("close", () => resolve(null)); });
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ wish }));
    }],
    ["/v1/remote-hosts/adding/answer", ({ payload, signature }, response) => {
      if (!nodeRemoteCrypto.verify(audience.hostKey, Buffer.from(`${REMOTE_ADDING_CONTEXTS.answer}\0${payload}`), signature)) return response.writeHead(401).end();
      adding.answers.push(RemoteAddingAnswerSchema.parse(JSON.parse(payload)));
      return response.writeHead(204).end();
    }],
  ]);
  const wake = () => { for (const resume of [...waiting]) resume(); };
  const server = http.createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const part of request) text += part;
      received.push(`${request.url} ${JSON.stringify(request.headers)} ${text}`);
      const { payload, signature } = JSON.parse(text) as { payload: string; signature: string };
      if (!reachable) return void response.destroy();
      if (request.url === AGENT_HANDOVER_SERVER_PATHS.request || request.url === AGENT_HANDOVER_SERVER_PATHS.report) {
        if (request.url === AGENT_HANDOVER_SERVER_PATHS.request) handoversAsked.push(Date.now());
        if (!handovers) return void response.writeHead(404).end();
        const passed = await fetch(handovers + request.url, { method: "POST", headers: { "content-type": "application/json" }, body: text });
        return void response.writeHead(passed.status, { "content-type": "application/json" }).end(await passed.text());
      }
      const route = addingRoutes.get(request.url ?? "");
      if (typeof route === "function") return void await route({ payload, signature }, response);
      if (request.url === "/v1/remote-hosts/github-access") {
        const { hostId, profileId, intent } = RemoteGithubRequestSchema.parse(JSON.parse(payload));
        const signed = RemoteGithubIntentSchema.parse(JSON.parse(intent.payload));
        if (hostId !== audience.hostId || profileId !== audience.profileId || signed.hostId !== hostId || signed.profileId !== profileId ||
            !current.members.some(m => m.devices.includes(intent.deviceKey)) ||
            !signedBy(audience.hostKey, "request", payload, signature) ||
            !signedBy(intent.deviceKey, "intent", intent.payload, intent.signature))
          return void response.writeHead(403).end();
        github.push(signed);
        if (signed.use === "fetch") return void response.destroy();
        return void response.writeHead(200).end(JSON.stringify({ state: "refused", reason: "repository-refused" }));
      }
      if (request.url === "/v1/remote-hosts/github-use") {
        const { hostId, profileId, standing } = RemoteGithubUseSchema.parse(JSON.parse(payload)), signed = RemoteGithubStandingSchema.parse(JSON.parse(standing.payload));
        if (hostId !== audience.hostId || profileId !== audience.profileId || signed.hostId !== hostId || signed.profileId !== profileId ||
            !signedBy(audience.hostKey, "use", payload, signature) ||
            !signedBy(standing.deviceKey, "standing", standing.payload, standing.signature))
          return void response.writeHead(403).end();
        used.push(signed.project);
        return void response.writeHead(200).end(JSON.stringify(current.members.some(m => m.devices.includes(standing.deviceKey)) ? use(signed.project) : { state: "refused", reason: "ended" }));
      }
      if (request.url === "/v1/remote-hosts/room") {
        if (rooms === "older") return void response.writeHead(404).end();
        if (!nodeRemoteCrypto.verify(audience.hostKey, Buffer.from(`${REMOTE_MACHINE_CONTEXTS.room}\0${payload}`), signature)) return void response.writeHead(401).end();
        named.push((JSON.parse(payload) as { room: unknown }).room);
        if (rooms === "kept") return void response.writeHead(204).end();
        const [status, code] = rooms === "removed" ? [410, "machine_released"] as const : [403, "machine_proof_invalid"] as const;
        return void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { code } }));
      }
      if (request.url !== "/v1/remote-hosts/directory" || rooms === "forgotten" ||
          !nodeRemoteCrypto.verify(audience.hostKey, Buffer.from(`${REMOTE_DIRECTORY_CONTEXTS.request}\0${payload}`), signature))
        return void response.writeHead(403).end();
      const question = RemoteDirectoryRequestSchema.parse(JSON.parse(payload));
      asked.push({ after: question.after, keySequence: question.keySequence });
      if (!paused && question.after === current.revision)
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); waiting.delete(done); resolve(); };
          const timer = setTimeout(done, holdMs);
          waiting.add(done);
          response.once("close", done);
        });
      if (!reachable) return void response.destroy();
      if (rooms as string === "forgotten") return void response.writeHead(403).end();
      if (paused) return void response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "remote-access-paused" } }));
      const reply = question.after === current.revision ? { state: "unchanged" } : {
        state: "directory", keys: issuer.links(question.keySequence) ?? [],
        directory: issuer.sign({ format: directoryFormatFor(current), audience, nonce: question.nonce, issuedAt: Date.now(), ...current }),
      };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    })().catch(() => response.destroy());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, github, named, used, adding,
    /** Answers `git` and `gh` from here on. */
    githubUse(answer: typeof use) { use = answer; },
    rooms(answer: typeof rooms) { rooms = answer; if (answer === "forgotten") wake(); },
    /** Passes the routes for work that agents hand over to a stand-in at this origin, or answers them with 404. */
    handovers(origin: string | null) { handovers = origin; },
    /** When the computer asked it for such work, whatever answered. */
    handoversAsked,
    /** Every request as it arrived: its path, headers and body. */
    received,
    trust: { sequence: issuer.sequence, key: issuer.publicKey },
    get facts() { return current; },
    /** The next revision, sent to a host that is waiting. */
    publish(change: Partial<Facts>) { current = { ...current, ...change, revision: change.revision ?? current.revision + 1 }; wake(); },
    rotate() { secrets = [...secrets, { sequence: secrets.length + 1, secret: randomBytes(32) }]; issuer = directorySigner(secrets); },
    pause(value: boolean) { paused = value; if (value) wake(); },
    reach(value: boolean) { reachable = value; if (!value) { wake(); server.closeAllConnections(); } },
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); wake(); server.closeAllConnections(); }),
  };
}
