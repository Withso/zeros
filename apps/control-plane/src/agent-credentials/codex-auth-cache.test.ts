import {randomBytes,randomUUID} from "node:crypto";
import {describe,it,expect} from "vitest";
import {CODEX_AUTH_RUNTIME_VERSION,codexNativeCacheRejection,parseCodexNativeCache,sealCodexNativeCache,openCodexNativeCache,codexRefreshFingerprint} from "./codex-auth-cache.js";
import {syntheticCodexCache} from "./codex-auth-test-fixture.js";
describe("private native Codex cache",()=>{
  it("projects access only and requires consistent account, subject and provider identity",()=>{
    const cache=syntheticCodexCache(),parsed=parseCodexNativeCache(cache);
    expect(parsed.material).toEqual({kind:"codex-chatgpt",accessToken:cache.tokens.access_token,accountId:"synthetic-account",expiresAt:expect.any(Number)});
    expect(JSON.stringify(parsed.material)).not.toContain("refresh");
    for(const value of [{...cache,auth_mode:"chatgptAuthTokens"},{...cache,OPENAI_API_KEY:"private-sentinel"},{...cache,config:{endpoint:"untrusted"}},
      {...cache,tokens:{...cache.tokens,account_id:"other"}},{...cache,tokens:{...cache.tokens,id_token:syntheticCodexCache({subject:"other"}).tokens.id_token}}])
      expect(()=>parseCodexNativeCache(value)).toThrow("Invalid Codex native authentication cache");
  });
  it("accepts a newer Codex token record and keeps only the fields the cloud runtime reads",()=>{
    // Codex 0.166 and later (the desktop's sign-in) write six token fields; the keeper stores the four it reads.
    const cache=syntheticCodexCache(),newer={...cache,tokens:{...cache.tokens,login_owner_id:"owner-sentinel",chatgpt_plan_type:"pro"}};
    const parsed=parseCodexNativeCache(newer);
    expect(parsed.cache).toEqual(cache);
    expect(JSON.stringify(parsed.cache)).not.toContain("owner-sentinel");
    expect(parseCodexNativeCache({...newer,tokens:{...newer.tokens,claims:{plan:"pro"}}}).cache).toEqual(cache);
    // Codex 0.166's other sign-in kinds, present but empty in a ChatGPT bundle.
    expect(parseCodexNativeCache({...newer,agent_identity:null,personal_access_token:null,bedrock_api_key:null,bedrock_access_keys:null}).cache).toEqual(cache);
    for(const value of [{...cache,agent_identity:{token:"x"}},{...cache,personal_access_token:"x"},
      {...cache,tokens:{...cache.tokens,...Object.fromEntries(Array.from({length:9},(_,index)=>[`field_${index}`,"x"]))}}])
      expect(()=>parseCodexNativeCache(value)).toThrow("Invalid Codex native authentication cache");
  });
  it("names why a bundle was refused with field and check names only, never values",()=>{
    const cache=syntheticCodexCache();
    expect(codexNativeCacheRejection(cache)).toBe("accepted");
    const reason=codexNativeCacheRejection({...cache,config:{endpoint:"value-sentinel"},auth_mode:"chatgptAuthTokens"});
    expect(reason).toContain("root:unrecognized_keys[config]");
    expect(reason).toContain("auth_mode:");
    expect(reason).not.toContain("sentinel");
    expect(codexNativeCacheRejection({...cache,tokens:{...cache.tokens,account_id:"other"}})).toBe("token_claims");
    expect(codexNativeCacheRejection({...cache,"bad-key$":"x"})).toContain("[badkey]");
  });
  it("separately authenticates owner, consent, material epoch and encryption key",()=>{
    const key=randomBytes(32).toString("base64url"),binding={credentialId:randomUUID(),ownerUserId:randomUUID(),revision:1,version:2,keyVersion:1,runtimeVersion:CODEX_AUTH_RUNTIME_VERSION},cache=syntheticCodexCache();
    const envelope=sealCodexNativeCache(cache,binding,key);
    expect(openCodexNativeCache(envelope,binding,{1:key}).cache).toEqual(cache);
    for(const changed of [{revision:2},{version:3},{ownerUserId:randomUUID()},{credentialId:randomUUID()},{runtimeVersion:"0.1.0"}])
      expect(()=>openCodexNativeCache(envelope,{...binding,...changed},{1:key})).toThrow();
    expect(()=>openCodexNativeCache({...envelope,ciphertext:Buffer.alloc(65537)},binding,{1:key})).toThrow();
  });
  it("opens a cache sealed by an earlier keeper version only under that version",()=>{
    const key=randomBytes(32).toString("base64url"),cache=syntheticCodexCache();
    const binding={credentialId:randomUUID(),ownerUserId:randomUUID(),revision:1,version:1,keyVersion:1,runtimeVersion:"0.154.0"};
    const envelope=sealCodexNativeCache(cache,binding,key);
    expect(openCodexNativeCache(envelope,binding,{1:key}).cache).toEqual(cache);
    expect(()=>openCodexNativeCache(envelope,{...binding,runtimeVersion:CODEX_AUTH_RUNTIME_VERSION},{1:key})).toThrow();
    for(const runtimeVersion of ["latest","0.174","^0.174.0",""])
      expect(()=>sealCodexNativeCache(cache,{...binding,runtimeVersion},key)).toThrow("Invalid Codex native authentication cache");
  });
  it("uses purpose-separated keyed fingerprints without exposing the seed",()=>{
    const key=randomBytes(32).toString("base64url"),other=randomBytes(32).toString("base64url"),seed=syntheticCodexCache().tokens.refresh_token;
    expect(codexRefreshFingerprint(seed,key)).toEqual(codexRefreshFingerprint(seed,key));expect(codexRefreshFingerprint(seed,key)).not.toEqual(codexRefreshFingerprint(seed,other));
  });
});
