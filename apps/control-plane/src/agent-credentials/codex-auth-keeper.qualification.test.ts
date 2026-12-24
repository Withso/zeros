import {createServer,type Server} from "node:http";
import {rm} from "node:fs/promises";
import type {AddressInfo} from "node:net";
import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {parseCodexNativeCache} from "./codex-auth-cache.js";
import {syntheticCodexCache} from "./codex-auth-test-fixture.js";

// Runs the real pinned keeper binary through production renewal so a Codex
// bump that changes startup RPCs, refresh behavior or the auth.json shape fails
// here before deploy. The token endpoint is redirected to a local server and
// every other request goes to a closed local proxy, keeping the run offline.
const state=vi.hoisted(()=>({url:"",directories:[] as string[],answer:null as null|"cut"|{status:number;body:unknown}}));
vi.mock("node:child_process",async original=>{
  const actual=await original<typeof import("node:child_process")>();
  return {...actual,spawn:((command:string,args:readonly string[],options:import("node:child_process").SpawnOptions)=>{
    state.directories.push(String(options.cwd));
    return actual.spawn(command,args,{...options,env:{...options.env,CODEX_REFRESH_TOKEN_URL_OVERRIDE:state.url,
      HTTPS_PROXY:"http://127.0.0.1:9",HTTP_PROXY:"http://127.0.0.1:9",NO_PROXY:"127.0.0.1"}});
  }) as typeof actual.spawn};
});
import {CodexRenewalError,renewCodexNativeAuth} from "./codex-auth-keeper.js";

const supported=process.platform==="linux"&&["x64","arm64"].includes(process.arch);
describe.runIf(supported)("pinned native Codex keeper qualification",()=>{
  let server:Server;
  const requests:Array<Record<string,unknown>>=[];
  beforeAll(async()=>{
    server=createServer((request,response)=>{
      let body="";request.setEncoding("utf8");request.on("data",chunk=>{body+=chunk;});
      request.on("end",()=>{
        if(request.method!=="POST"||request.url!=="/oauth/token"){response.writeHead(404).end();return;}
        try{requests.push(JSON.parse(body) as Record<string,unknown>);}catch{requests.push({unparsed:true});}
        if(state.answer==="cut"){response.socket!.destroy();return;}
        if(state.answer){response.writeHead(state.answer.status,{"content-type":"application/json"}).end(JSON.stringify(state.answer.body));return;}
        const next=syntheticCodexCache({refresh:`synthetic-rotated-refresh-token-${requests.length}`});
        response.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({id_token:next.tokens.id_token,
          access_token:next.tokens.access_token,refresh_token:next.tokens.refresh_token}));
      });
    });
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    state.url=`http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/token`;
  });
  afterAll(async()=>{
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    for(const directory of state.directories)await rm(directory,{recursive:true,force:true});
  });
  it("refreshes a ChatGPT login and returns a cache the control plane accepts",async()=>{
    const original=syntheticCodexCache(),dispatch=vi.fn(async()=>{});
    const renewed=await renewCodexNativeAuth(original,dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
    // Exactly one rotation: a second one could be in flight when the keeper
    // retires the process and lose the newest refresh token.
    expect(requests).toEqual([expect.objectContaining({grant_type:"refresh_token",refresh_reason:"forced",refresh_token:original.tokens.refresh_token})]);
    expect(renewed.tokens.refresh_token).toBe("synthetic-rotated-refresh-token-1");
    expect(parseCodexNativeCache(renewed).bindingSha256).toEqual(parseCodexNativeCache(original).bindingSha256);
  },20_000);
  const secret="planted-provider-text";
  const refused=(status:number,code:string)=>({status,body:{error:{code,message:secret}}}),past=Math.floor(Date.now()/1000)-60;
  it.each([
    ["a refusal while the login is still valid",refused(401,"refresh_token_reused"),undefined,"refused status=401"],
    ["another status",refused(400,secret),undefined,"refused status=400"],
    ["the provider's own error",refused(500,secret),undefined,"refused status=500"],
    ["a connection that breaks","cut",undefined,"not reached"],
    ["an expired login that is refused",refused(401,"refresh_token_expired"),past,"refused reason=expired"],
    ["an expired login used up elsewhere",refused(401,"refresh_token_reused"),past,"refused reason=already-used"],
    ["an expired login that was revoked",refused(401,"refresh_token_invalidated"),past,"refused reason=revoked"],
    ["an expired login refused otherwise",refused(401,secret),past,"refused reason=other"],
    ["an expired login and a connection that breaks","cut",past,"not reached"],
  ] as const)("names %s with fixed words only",async(_,answer,expiresAt,failure)=>{
    state.answer=answer;
    try{
      const error=await renewCodexNativeAuth(syntheticCodexCache({expiresAt}),async()=>{}).then(()=>undefined,(reason:unknown)=>reason);
      expect(error).toBeInstanceOf(CodexRenewalError);expect((error as CodexRenewalError).failure).toBe(failure);
      expect(JSON.stringify(error,Object.getOwnPropertyNames(error))).not.toContain(secret);
    }finally{state.answer=null;}
  },20_000);
});
