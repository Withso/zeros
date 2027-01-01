import { issueHostTicket, type ReservationResult } from "../src/issuer";
import { encode, registrationMessage, type Environment } from "../src/ticket";
import { ed25519 } from "@noble/curves/ed25519.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import type { Miniflare } from "miniflare";
import { localRuntime } from "./workerd";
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
  remove: (owner: string, roomId: string, slot: string) => Promise<"removed" | "absent" | "refused">;
};
export async function ownerRooms(owner: string) {
  const ns = await mf.getDurableObjectNamespace("OWNERS");
  return ns.get(ns.idFromName(owner)) as unknown as Owner;
}
const root = mkdtempSync(join(tmpdir(), "zeros-room-"));
export async function start(
  enabled = "1",
  environment = "dev",
  bindings: Record<string, string> = {},
) {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
      contents: `
    import {Room as Original} from "./index";
    import {Directory as Routes} from "./index";
    export {default,OwnerRooms} from "./index";
    export class Directory extends Routes {
      pauseAtPublication(id,method) { this.ctx.storage.kv.put("pause:"+id,method); }
      add(id,route) {
        const method=this.ctx.storage.kv.get("pause:"+id);
        if(method){
          this.ctx.storage.kv.delete("pause:"+id);
          this[method](false);
        }
        return super.add(id,route);
      }
    }
    export class Room extends Original{
      now(){return this.clock??Date.now()+(this.ahead??0);}
      fetch(req){
        // Simulate the feature negotiation of a Relay that knows only recovery and split rates.
        if(this.env.TEST_PREVIOUS_FEATURES==="1"){
          req=new Request(req);
          const asked=(req.headers.get("X-Relay-Features")??"").split(",").map(name=>name.trim());
          req.headers.set("X-Relay-Features",asked.filter(name=>name==="split-rates"||name==="recovery").join(","));
        }
        this.ctx.storage.kv.put("features:"+new URL(req.url).pathname,req.headers.get("X-Relay-Features")??"none");
        return super.fetch(req);
      }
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
      extendRun(ms){
        this.ctx.storage.kv.put("binding",{...this.ctx.storage.kv.get("binding"),deadline:Date.now()+ms});
      }
      async age(ms){
        const r=this.ctx.storage.kv.get("binding");
        this.ctx.storage.kv.put("binding",{...r,lastUse:Date.now()-ms});
        await this.ctx.storage.setAlarm(Date.now()+1);
      }
      impair(kind){
        if(kind==="legacy"){
          this.ctx.storage.kv.delete("pass-count");
          this.ctx.storage.kv.delete("many");
          return;
        }
        if(kind==="erase"){
          this.ctx.storage.deleteAll=async()=>{throw new Error("erase interrupted")};
          return;
        }
        if(kind==="lease"){ this.lease=undefined;return; }
        if(kind==="storage"){
          this.ctx.storage.kv.delete("usage");return;
        }
        if(kind==="daily"||kind==="rollover"){
          const u=this.ctx.storage.kv.get("usage");
          this.ctx.storage.kv.put("usage",kind==="daily"?{...u,messages:1000000+u.reservedMessages}:{...u,day:u.day-1});
          return;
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
      freeze(){ this.clock=Date.now(); }
      later(ms){ this.clock=this.now()+ms; }
      run(){ this.ahead=this.now()-Date.now();this.clock=undefined; }
      allPasses(){ this.scans=(this.scans??0)+1; return super.allPasses(); }
      ledger(){ return {...this.ctx.storage.kv.get("pass-count"), scans:this.scans??0}; }
      // A single controller replacing a lost recovery pass as often as its computer allows.
      replaceRecovery(first, replacements, interval){
        let previous=first;
        for(let i=1;i<=replacements;i++){
          const now=this.now()+i*interval;
          const id="replacement"+String(i).padStart(11,"0");
          const next={exp:now+365*86400000,scope:"recovery",epoch:1,opens:0,attempts:[],revoked:false};
          if(!this.addPass(id,next,now)) throw Error("room full");
          this.removePass(previous,now,true);
          previous=id;
        }
        return previous;
      }
      rollback(id){
        try {
          this.ctx.storage.transactionSync(()=>{
            this.removePass(id,this.now(),true);
            throw Error("interrupted");
          });
        } catch(error) { if(error.message!=="interrupted") throw error; }
      }
      miscount(){
        const kv=this.ctx.storage.kv;
        kv.put("pass-count",{...kv.get("pass-count"),live:4000});
      }
      fill(count,revoked){
        this.ctx.storage.kv.delete("pass-count");
        const now=Date.now();
        for(let i=0;i<count;i++)
          this.ctx.storage.kv.put("pass:fill"+(revoked?"R":"L")+String(i).padStart(3,"0")+"A".repeat(14),
            {exp:now+(i+2)*86400000,scope:"recovery",epoch:1,opens:0,attempts:[],revoked});
      }
      passes(){ return Object.fromEntries(Array.from(this.ctx.storage.kv.list({prefix:"pass:"})).map(([k,v])=>[k.slice(5),v.revoked])); }
      async inspect(){
        return {passCount:Array.from(this.ctx.storage.kv.list({prefix:"pass:"})).length,deadline:await this.ctx.storage.getAlarm(),binding:this.ctx.storage.kv.get("binding"),connections:this.ctx.getWebSockets().length,
        usage:this.ctx.storage.kv.get("usage"),
        features:Object.fromEntries(Array.from(this.ctx.storage.kv.list({prefix:"features:"})).map(([k,v])=>[k.slice(9),v])),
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
  mf = localRuntime(root, outputFiles[0].text, {
    ENABLED: enabled,
    ENVIRONMENT: environment,
    TICKET_PUBLIC_KEY: Buffer.from(issuer.publicKey).toString("base64url"),
    ...bindings,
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
  environment: Environment = "dev",
) {
  const ledger = await ownerRooms(owner);
  const roomKey = encode(pair.publicKey);
  const result = await issueHostTicket(
    {
      environment,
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
  return { headers, slot: result.slot, ledger, owner, roomId, roomKey, pair, environment };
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
