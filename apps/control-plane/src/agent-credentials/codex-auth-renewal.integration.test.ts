import {randomBytes,randomUUID} from "node:crypto";
import pg from "pg";
import {afterAll,beforeAll,beforeEach,describe,expect,it,vi} from "vitest";
import {resetMigratedTestDatabase} from "../test-database.js";
import {withSystemTx} from "../db.js";
import {seedCredentialOwner} from "./test-fixtures.js";
import {DatabaseCloudAgentCredentialService} from "./agent-credentials.js";
import {DatabaseCodexAuthRenewal,type CodexCredentialVersion} from "./codex-auth-renewal.js";
import {CodexRenewalError} from "./codex-auth-keeper.js";
import {syntheticCodexCache} from "./codex-auth-test-fixture.js";
import {CODEX_AUTH_RUNTIME_VERSION,openCodexNativeCache,sealCodexNativeCache} from "./codex-auth-cache.js";

const d=process.env.TEST_DATABASE_URL?describe:describe.skip;
d("durable native Codex authentication renewal",()=>{
  let pool:pg.Pool,credentials:DatabaseCloudAgentCredentialService,input:Parameters<DatabaseCloudAgentCredentialService["importCodex"]>[0];
  const keys={keys:{1:randomBytes(32).toString("base64url")},currentKeyVersion:1,refreshFingerprints:{keys:{1:randomBytes(32).toString("base64url")},currentKeyVersion:1}};
  beforeAll(()=>{pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:6});});afterAll(async()=>{await pool.end();});
  beforeEach(async()=>{
    await resetMigratedTestDatabase(pool);
    const f=await seedCredentialOwner(pool);credentials=new DatabaseCloudAgentCredentialService(pool,keys);
    input={ownerUserId:f.userId,credentialId:randomUUID(),operationId:randomUUID(),expectedRevision:0,displayName:"Codex",nativeCache:syntheticCodexCache()};
    await credentials.importCodex(input);
  });
  async function reserve(service:DatabaseCodexAuthRenewal){return withSystemTx(pool,async tx=>{
    const c=(await tx.query<CodexCredentialVersion>("SELECT id,owner_user_id,revision,current_version FROM cloud_agent_credentials WHERE id=$1 FOR UPDATE",[input.credentialId])).rows[0]!;
    return (await service.reserve(tx,c,true))!;
  });}
  const rotated=()=>syntheticCodexCache({refresh:`synthetic-rotated-${randomUUID()}`});
  it("retains an opaque seed fence when account erasure races native dispatch",async()=>{
    const service=new DatabaseCodexAuthRenewal(pool,keys,async(_,dispatch)=>{
      await dispatch();await withSystemTx(pool,tx=>tx.query("DELETE FROM cloud_agent_credentials WHERE owner_user_id=$1",[input.ownerUserId]));
      await expect(credentials.importCodex({...input,credentialId:randomUUID(),operationId:randomUUID()})).rejects.toMatchObject({status:409});
      return rotated();
    });
    await expect(service.complete(await reserve(service))).rejects.toMatchObject({status:409});
    expect((await pool.query("SELECT credential_id FROM cloud_codex_refresh_fingerprints")).rows).toEqual([{credential_id:null}]);
  });
  it("logs once why a login could not be renewed, in fixed words and without whose it is",async()=>{
    const lines:string[]=[],fails=(error:Error)=>new DatabaseCodexAuthRenewal(pool,keys,async(_,dispatch)=>{await dispatch();throw error;},line=>lines.push(line));
    const service=fails(new CodexRenewalError("refused reason=expired"));
    await expect(service.complete(await reserve(service))).rejects.toMatchObject({status:409});
    expect(lines).toEqual(["[agent-credentials] codex login not renewed: refused reason=expired"]);
    await pool.query("UPDATE cloud_codex_auth_caches SET state='ready',attempt_id=NULL,attempt_started_at=NULL");
    const other=fails(new Error("planted-provider-text"));
    await expect(other.complete(await reserve(other))).rejects.toMatchObject({status:409});
    expect(lines.slice(1)).toEqual(["[agent-credentials] codex login not renewed: not saved"]);
  });
  it("rejects the same native seed across credentials and retains old seed rejection after rotation",async()=>{
    await expect(credentials.importCodex({...input,credentialId:randomUUID(),operationId:randomUUID()})).rejects.toMatchObject({status:409});
    const service=new DatabaseCodexAuthRenewal(pool,keys,async(_,dispatch)=>{await dispatch();return rotated();});
    await service.complete(await reserve(service));
    await expect(credentials.importCodex({...input,expectedRevision:1,operationId:randomUUID()})).rejects.toMatchObject({status:409});
    expect(await credentials.importCodex(input)).toMatchObject({replayed:true});
    expect((await pool.query("SELECT current_version FROM cloud_agent_credentials WHERE id=$1",[input.credentialId])).rows[0]!.current_version).toBe(2);
  });
  it("keeps seed tombstones enforceable across encryption rotation and detects missing or replaced fingerprint keys",async()=>{
    await withSystemTx(pool,tx=>tx.query("DELETE FROM cloud_agent_credentials WHERE owner_user_id=$1",[input.ownerUserId]));
    const changed={keys:{2:randomBytes(32).toString("base64url")},currentKeyVersion:2,refreshFingerprints:{keys:{...keys.refreshFingerprints.keys,2:randomBytes(32).toString("base64url")},currentKeyVersion:2}};
    const rotatedStore=new DatabaseCloudAgentCredentialService(pool,changed);
    await expect(rotatedStore.importCodex({...input,credentialId:randomUUID(),operationId:randomUUID()})).rejects.toMatchObject({status:409});
    await rotatedStore.importCodex({...input,credentialId:randomUUID(),operationId:randomUUID(),nativeCache:rotated()});
    for(const fingerprintKeys of [{2:changed.refreshFingerprints.keys[2]},{1:randomBytes(32).toString("base64url"),2:changed.refreshFingerprints.keys[2]}]){
      const broken=new DatabaseCloudAgentCredentialService(pool,{...changed,refreshFingerprints:{keys:fingerprintKeys,currentKeyVersion:2}});
      await expect(broken.importCodex({...input,credentialId:randomUUID(),operationId:randomUUID(),nativeCache:rotated()})).rejects.toThrow("Codex refresh fingerprint keys are unavailable");
    }
    expect((await pool.query("SELECT credential_id FROM cloud_codex_refresh_fingerprints WHERE credential_id IS NULL")).rows).toEqual([{credential_id:null}]);
  });
  it("never retries a dispatched ambiguous token but may retry a reservation before native dispatch",async()=>{
    const renew=vi.fn(async(_cache,dispatch)=>{await dispatch();throw new Error("private-provider-response");});
    const service=new DatabaseCodexAuthRenewal(pool,keys,renew);
    await expect(service.complete(await reserve(service))).rejects.toMatchObject({status:409});
    await expect(reserve(service)).rejects.toMatchObject({status:409});expect(renew).toHaveBeenCalledTimes(1);
    expect((await pool.query("SELECT state FROM cloud_codex_auth_caches")).rows[0]!.state).toBe("uncertain");
    await credentials.importCodex({...input,expectedRevision:1,operationId:randomUUID(),nativeCache:rotated()});
    const before=new DatabaseCodexAuthRenewal(pool,keys,async()=>{throw new Error("not spawned");});
    await expect(before.complete(await reserve(before))).rejects.toMatchObject({status:409});
    expect((await pool.query("SELECT state FROM cloud_codex_auth_caches")).rows[0]!.state).toBe("ready");
    expect(await reserve(before)).toHaveProperty("cache");
  });
  it("allows the exact uncertain attempt to publish a proven late result without reusing its seed",async()=>{
    let release!:()=>void,started!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve;}),ready=new Promise<void>(resolve=>{started=resolve;});
    const renew=vi.fn(async(_cache,dispatch)=>{await dispatch();started();await wait;return rotated();});
    const service=new DatabaseCodexAuthRenewal(pool,keys,renew),reservation=await reserve(service);
    const completion=service.complete(reservation);await ready;
    await pool.query("UPDATE cloud_codex_auth_caches SET attempt_started_at=now()-interval '20 seconds'");
    const observer=await reserve(service);expect(observer.cache).toBeUndefined();
    expect((await pool.query("SELECT state FROM cloud_codex_auth_caches")).rows[0]!.state).toBe("uncertain");
    release();await completion;
    expect((await pool.query("SELECT state,material_version FROM cloud_codex_auth_caches")).rows[0]).toEqual({state:"ready",material_version:2});
    expect(renew).toHaveBeenCalledTimes(1);
  });
  it.each(["revoke","replace","purge"])("lets %s win over a late native refresh",async action=>{
    const service=new DatabaseCodexAuthRenewal(pool,keys,async(_cache,dispatch)=>{
      await dispatch();
      if(action==="revoke")await credentials.revoke(input.ownerUserId,input.credentialId);
      else if(action==="replace")await credentials.importCodex({...input,expectedRevision:1,operationId:randomUUID(),nativeCache:rotated()});
      else await withSystemTx(pool,tx=>tx.query("DELETE FROM cloud_agent_credentials WHERE owner_user_id=$1",[input.ownerUserId]));
      return rotated();
    });
    await expect(service.complete(await reserve(service))).rejects.toMatchObject({status:409});
    const cache=(await pool.query("SELECT credential_revision,material_version FROM cloud_codex_auth_caches")).rows;
    expect(cache).toEqual(action==="replace"?[{credential_revision:"2",material_version:2}]:[]);
    if(action==="purge")expect((await pool.query("SELECT credential_id FROM cloud_codex_refresh_fingerprints")).rows).toEqual([{credential_id:null}]);
  });
  it("recognizes a committed rotation after losing its acknowledgement without another native call",async()=>{
    let publication=false,lost=false;
    const wrapped={connect:async()=>{
      const client=await pool.connect();
      return new Proxy(client,{get(target,key){
        if(key==="query")return async(...args:unknown[])=>{
          const text=typeof args[0]==="string"?args[0]:"";
          if(text.startsWith("UPDATE cloud_agent_credentials SET current_version"))publication=true;
          const result=await (target.query as (...args:unknown[])=>Promise<unknown>).apply(target,args);
          if(text==="COMMIT"&&publication&&!lost){lost=true;throw new Error("synthetic-lost-commit-acknowledgement");}
          return result;
        };
        const value=Reflect.get(target,key);return typeof value==="function"?value.bind(target):value;
      }});
    }} as unknown as pg.Pool;
    const renew=vi.fn(async(_cache,dispatch)=>{await dispatch();return rotated();}),service=new DatabaseCodexAuthRenewal(wrapped,keys,renew);
    await service.complete(await reserve(service));expect(lost).toBe(true);expect(renew).toHaveBeenCalledTimes(1);
    expect((await pool.query("SELECT state,material_version FROM cloud_codex_auth_caches")).rows[0]).toEqual({state:"ready",material_version:2});
  });
  it("coalesces concurrent replicas onto one owned refresh",async()=>{
    let release!:()=>void,started!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve;}),ready=new Promise<void>(resolve=>{started=resolve;});
    const renew=vi.fn(async(_cache,dispatch)=>{await dispatch();started();await wait;return rotated();});
    const service=new DatabaseCodexAuthRenewal(pool,keys,renew),one=service.complete(await reserve(service));await ready;
    const second=await reserve(service);expect(second.cache).toBeUndefined();const two=service.complete(second);
    release();await Promise.all([one,two]);expect(renew).toHaveBeenCalledTimes(1);
  });
  it("retries only publication after a rolled-back transaction, retaining the rotated seed",async()=>{
    let failed=false;
    const wrapped={connect:async()=>{
      const client=await pool.connect();
      return new Proxy(client,{get(target,key){
        if(key==="query")return async(...args:unknown[])=>{
          const text=typeof args[0]==="string"?args[0]:"";
          if(text.startsWith("UPDATE cloud_agent_credentials SET current_version")&&!failed){
            failed=true;throw Object.assign(new Error("synthetic-publication-rollback"),{code:"40001"});
          }
          return (target.query as (...args:unknown[])=>Promise<unknown>).apply(target,args);
        };
        const value=Reflect.get(target,key);return typeof value==="function"?value.bind(target):value;
      }});
    }} as unknown as pg.Pool;
    const fresh=rotated(),renew=vi.fn(async(_cache,dispatch)=>{await dispatch();return fresh;});
    const service=new DatabaseCodexAuthRenewal(wrapped,keys,renew);
    await service.complete(await reserve(service));expect(failed).toBe(true);expect(renew).toHaveBeenCalledTimes(1);
    expect((await pool.query("SELECT state,material_version FROM cloud_codex_auth_caches")).rows[0]).toEqual({state:"ready",material_version:2});
    await expect(credentials.importCodex({...input,credentialId:randomUUID(),operationId:randomUUID(),nativeCache:fresh})).rejects.toMatchObject({status:409});
  });
  it("rejects disjoint fingerprint keyrings racing their first registry entries",async()=>{
    const secondOwner=await seedCredentialOwner(pool);
    await pool.query("TRUNCATE cloud_codex_refresh_fingerprints,cloud_codex_refresh_key_versions");
    let arrived=0,release!:()=>void;
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    const wrapped={connect:async()=>{
      const client=await pool.connect();
      return new Proxy(client,{get(target,key){
        if(key==="query")return async(...args:unknown[])=>{
          const text=typeof args[0]==="string"?args[0]:"";
          if(text.includes("pg_advisory_xact_lock(hashtextextended($1,461205))")){
            if(++arrived===2)release();
            let timer:ReturnType<typeof setTimeout>|undefined;
            try{await Promise.race([barrier,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Fixture barrier timed out")),1500);})]);}
            finally{clearTimeout(timer);}
          }
          return (target.query as (...args:unknown[])=>Promise<unknown>).apply(target,args);
        };
        const value=Reflect.get(target,key);return typeof value==="function"?value.bind(target):value;
      }});
    }} as unknown as pg.Pool;
    const secondKeys={...keys,refreshFingerprints:{keys:{2:randomBytes(32).toString("base64url")},currentKeyVersion:2}};
    const imports=await Promise.allSettled([keys,secondKeys].map((keyring,index)=>new DatabaseCloudAgentCredentialService(wrapped,keyring)
      .importCodex({...input,ownerUserId:index===0?input.ownerUserId:secondOwner.userId,credentialId:randomUUID(),operationId:randomUUID()})));
    expect(arrived).toBe(2);
    expect(imports.filter(result=>result.status==="fulfilled")).toHaveLength(1);
    expect((await pool.query("SELECT * FROM cloud_codex_refresh_fingerprints")).rowCount).toBe(1);
  });
  it("rejects account-changing output and preserves a refresh-only rotation without claiming fresh access",async()=>{
    const changed=new DatabaseCodexAuthRenewal(pool,keys,async(_,dispatch)=>{await dispatch();return syntheticCodexCache({account:"other-account"});});
    await expect(changed.complete(await reserve(changed))).rejects.toMatchObject({status:409});
    await credentials.importCodex({...input,expectedRevision:1,operationId:randomUUID(),nativeCache:rotated()});
    const partial=new DatabaseCodexAuthRenewal(pool,keys,async(cache,dispatch)=>{await dispatch();return {...cache,tokens:{...cache.tokens,refresh_token:`synthetic-partial-${randomUUID()}`}};});
    await partial.complete(await reserve(partial));expect((await pool.query("SELECT state,material_version FROM cloud_codex_auth_caches")).rows[0]).toEqual({state:"ready",material_version:3});
  });
  it("renews a cache stored by an earlier keeper version and stores the result under the current pin",async()=>{
    const row=(await pool.query("SELECT credential_revision,material_version,key_version FROM cloud_codex_auth_caches WHERE credential_id=$1",[input.credentialId])).rows[0]!;
    const binding={credentialId:input.credentialId,ownerUserId:input.ownerUserId,revision:Number(row.credential_revision),version:row.material_version,keyVersion:row.key_version};
    const earlier=sealCodexNativeCache(input.nativeCache,{...binding,runtimeVersion:"0.154.0"},keys.keys[1]);
    await pool.query("UPDATE cloud_codex_auth_caches SET runtime_version='0.154.0',nonce=$2,ciphertext=$3,auth_tag=$4 WHERE credential_id=$1",
      [input.credentialId,earlier.nonce,earlier.ciphertext,earlier.authTag]);
    const next=rotated(),renew=vi.fn(async(_cache,dispatch:()=>Promise<void>)=>{await dispatch();return next;});
    const service=new DatabaseCodexAuthRenewal(pool,keys,renew);
    await service.complete(await reserve(service));
    expect(renew.mock.calls[0]![0]).toEqual(input.nativeCache);
    const stored=(await pool.query("SELECT runtime_version,material_version,nonce,ciphertext,auth_tag FROM cloud_codex_auth_caches WHERE credential_id=$1",[input.credentialId])).rows[0]!;
    expect(stored.runtime_version).toBe(CODEX_AUTH_RUNTIME_VERSION);
    expect(openCodexNativeCache({nonce:stored.nonce,ciphertext:stored.ciphertext,authTag:stored.auth_tag},
      {...binding,version:stored.material_version,runtimeVersion:CODEX_AUTH_RUNTIME_VERSION},keys.keys).cache).toEqual(next);
  });
  it("stores only exact keeper versions",async()=>{
    for(const version of ["latest","0.174","^0.174.0"])
      await expect(pool.query("UPDATE cloud_codex_auth_caches SET runtime_version=$2 WHERE credential_id=$1",[input.credentialId,version])).rejects.toMatchObject({code:"23514"});
    await pool.query("UPDATE cloud_codex_auth_caches SET runtime_version='0.199.3' WHERE credential_id=$1",[input.credentialId]);
  });
});
