import { issueHostTicket, type ReservationResult } from "../src/issuer";
import { encode, registrationMessage } from "../src/ticket";
import { ed25519 } from "@noble/curves/ed25519.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export const id = () => randomBytes(16).toString("base64url");
export const issuer = ed25519.keygen();
export const key = () =>
  Buffer.from(ed25519.keygen().publicKey).toString("base64url");
export let mf: Miniflare;
type Owner = {
  reserve: (
    owner: string,
    roomId: string,
    roomKey: string,
  ) => Promise<ReservationResult>;
  remove: (owner: string, roomId: string, slot: string) => Promise<boolean>;
};
export async function ownerRooms(owner: string) {
  const ns = await mf.getDurableObjectNamespace("OWNERS");
  return ns.get(ns.idFromName(owner)) as unknown as Owner;
}
const root = mkdtempSync(join(tmpdir(), "zeros-room-"));
export async function start(enabled = "1") {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
      contents: `
    import {Room as Original} from "./index";
    export {default,OwnerRooms,Directory} from "./index";
    export class Room extends Original{
      now(){return this.clock??Date.now();}
      webSocketMessage(ws,data){
        if(data==="simulate-minutes"){
          const first=Date.now();
          this.ctx.storage.kv.put("simulation",first);
          ws.send(JSON.stringify({first}));return;
        }
        const now=this.ctx.storage.kv.get("simulation");
        if(now){
          this.clock=now;
          this.ctx.storage.kv.put("simulation",now+60000);
        }
        return super.webSocketMessage(ws,data);
      }
      async expireRun(){
        const r=this.ctx.storage.kv.get("binding");
        this.ctx.storage.kv.put("binding",{...r,deadline:Date.now()-1});
        await this.ctx.storage.setAlarm(Date.now()+1);
      }
      async age(ms){
        const r=this.ctx.storage.kv.get("binding");
        this.ctx.storage.kv.put("binding",{...r,lastUse:Date.now()-ms});
        await this.ctx.storage.setAlarm(Date.now()+1);
      }
      impair(kind){
        if(kind==="lease"){ this.lease=undefined;return; }
        if(kind==="storage"){
          this.ctx.storage.kv.delete("usage");return;
        }
        const role=kind==="progress"||kind==="stale"?"host":"client";
        const ws=this.ctx.getWebSockets(role)[0];
        const a=ws.deserializeAttachment();
        if(kind==="progress")a.progress.seq++;
        if(kind==="stale")a.since=Date.now()-91000;
        if(kind==="deadline")a.until=Date.now()-1;
        if(kind==="flow")delete a.flow;
        if(kind==="incomplete")delete a.until;
        if(kind==="epoch")a.epoch++;
        if(kind==="scope")a.scope="reentry";
        ws.serializeAttachment(a);
      }
      async inspect(){
        return {passCount:Array.from(this.ctx.storage.kv.list({prefix:"pass:"})).length,deadline:await this.ctx.storage.getAlarm(),binding:this.ctx.storage.kv.get("binding"),connections:this.ctx.getWebSockets().length,
        usage:this.ctx.storage.kv.get("usage"),
        sizes:this.ctx.getWebSockets().map(ws=>JSON.stringify(ws.deserializeAttachment()).length),
        progress:this.ctx.getWebSockets("host")[0]?.deserializeAttachment()?.progress};
      }
    }
    `,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    external: ["cloudflare:workers"],
  });
  mf = new Miniflare({
    resourcePersistencePath: root,
    host: "127.0.0.1",
    unsafeInspectDurableObjects: true,
    logRequests: false,
    telemetry: { enabled: false },
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: "relay",
          compatibilityDate: "2026-10-23",
          manifest: {
            mainModule: "worker.mjs",
            modules: {
              "worker.mjs": { type: "esm", contents: outputFiles[0].text },
            },
          },
          env: {
            ENABLED: { type: "text", value: enabled },
            ENVIRONMENT: { type: "text", value: "dev" },
            TICKET_PUBLIC_KEY: {
              type: "text",
              value: Buffer.from(issuer.publicKey).toString("base64url"),
            },
            DIRECTORY: {
              type: "durable-object",
              worker: "relay",
              exportName: "Directory",
            },
            ROOM_LIMIT: {
              type: "rate-limit",
              namespace: "1",
              simple: { limit: 30, period: 60 },
            },
            PASS_LIMIT: {
              type: "rate-limit",
              namespace: "2",
              simple: { limit: 10, period: 60 },
            },
            OWNERS: {
              type: "durable-object",
              worker: "relay",
              exportName: "OwnerRooms",
            },
            ROOMS: {
              type: "durable-object",
              worker: "relay",
              exportName: "Room",
            },
          },
          exports: {
            Directory: { type: "durable-object", storage: "sqlite" },
            OwnerRooms: { type: "durable-object", storage: "sqlite" },
            Room: { type: "durable-object", storage: "sqlite" },
          },
        },
      },
    ],
  });
  await mf.ready;
}
beforeAll(() => start());
afterAll(async () => {
  try {
    await mf?.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
export async function ticket(
  owner = key(),
  roomId = id(),
  pair = ed25519.keygen(),
) {
  const ledger = await ownerRooms(owner);
  const roomKey = encode(pair.publicKey);
  const result = await issueHostTicket(
    {
      environment: "dev",
      currentHost: () => ({ owner, session: "session" }),
      reserve: (...args) => ledger.reserve(...args),
      sign: (message) => ed25519.sign(message, issuer.secretKey),
    },
    roomId,
    roomKey,
  );
  if (result.status !== "issued") throw new Error(result.status);
  const proof = encode(
    ed25519.sign(registrationMessage(result.ticket), pair.secretKey),
  );
  const headers = {
    Authorization: "Bearer " + result.ticket,
    "X-Zeros-Room-Proof": proof,
  };
  return { headers, slot: result.slot, ledger, owner, roomId, roomKey, pair };
}

export async function register(
  headers: Record<string, string>,
  path = "/register",
) {
  const result = await mf.dispatchFetch("http://relay.invalid" + path, {
    method: "POST",
    headers,
  });
  expect((await result.text()).length).toBe(0);
  return result.status;
}
