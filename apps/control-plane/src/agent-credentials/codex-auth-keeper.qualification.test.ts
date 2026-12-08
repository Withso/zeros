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
const state=vi.hoisted(()=>({url:"",directories:[] as string[]}));
vi.mock("node:child_process",async original=>{
  const actual=await original<typeof import("node:child_process")>();
  return {...actual,spawn:((command:string,args:readonly string[],options:import("node:child_process").SpawnOptions)=>{
    state.directories.push(String(options.cwd));
    return actual.spawn(command,args,{...options,env:{...options.env,CODEX_REFRESH_TOKEN_URL_OVERRIDE:state.url,
      HTTPS_PROXY:"http://127.0.0.1:9",HTTP_PROXY:"http://127.0.0.1:9",NO_PROXY:"127.0.0.1"}});
  }) as typeof actual.spawn};
});
import {renewCodexNativeAuth} from "./codex-auth-keeper.js";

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
});
