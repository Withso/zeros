import {spawn,type ChildProcessWithoutNullStreams} from "node:child_process";
import {constants} from "node:fs";
import {lstat,mkdtemp,open,readFile,rm,writeFile} from "node:fs/promises";
import {createRequire} from "node:module";
import os from "node:os";
import path from "node:path";
import {CODEX_AUTH_RUNTIME_VERSION,parseCodexNativeCache,type CodexNativeAuthCache} from "./codex-auth-cache.js";

const require=createRequire(import.meta.url);
let active=0;
function unavailable(){return new Error("Codex authentication renewal is unavailable");}

/** Why a renewal gave no new login, as fixed words only. The provider's own text never leaves the keeper. */
export type CodexRenewalFailure="not started"|"not reached"|"ended early"|"unchanged"|"unusable result"|"refused"|`refused status=${number}`|`refused reason=${"expired"|"already-used"|"revoked"|"other"}`;
export class CodexRenewalError extends Error {
  constructor(readonly failure:CodexRenewalFailure){super("Codex authentication renewal is unavailable");}
}
/** Codex 0.179.0 names the HTTP status while the login is still valid, and one of these fixed sentences once it has expired. */
const REFUSED=[[/because your refresh token has expired/,"expired"],[/because your refresh token was already used/,"already-used"],[/because your refresh token was revoked/,"revoked"]] as const;
export function codexRenewalFailure(diagnostics:string,answered:boolean):CodexRenewalFailure{
  const status=/Failed to refresh token status=([45]\d\d)\b/.exec(diagnostics)?.[1];if(status)return `refused status=${Number(status)}`;
  if(/Your access token could not be refreshed/.test(diagnostics))return `refused reason=${REFUSED.find(([sentence])=>sentence.test(diagnostics))?.[1]??"other"}`;
  if(/failed to refresh token[^\n]*: error sending request/i.test(diagnostics))return "not reached";
  if(/failed to refresh token/i.test(diagnostics))return "refused";
  return answered?"unchanged":"ended early";
}
/** dispatch must commit durably before any provider-side rotation can happen. */
export type CredentialRenewer<Material>=(cache:Material,dispatch:()=>Promise<void>)=>Promise<Material>;
export type CodexAuthRenewer=CredentialRenewer<CodexNativeAuthCache>;

async function binary(){
  if(process.platform!=="linux"||!["x64","arm64"].includes(process.arch))throw unavailable();
  const manifest=require.resolve("@openai/codex/package.json"),main=JSON.parse(await readFile(manifest,"utf8")) as {version?:unknown};
  if(main.version!==CODEX_AUTH_RUNTIME_VERSION)throw unavailable();
  const platformRequire=createRequire(manifest),platform=platformRequire.resolve(`@openai/codex-linux-${process.arch}/package.json`);
  const target=process.arch==="x64"?"x86_64-unknown-linux-musl":"aarch64-unknown-linux-musl";
  const executable=path.join(path.dirname(platform),"vendor",target,"bin","codex"),stat=await lstat(executable);
  if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o022)!==0)throw unavailable();return executable;
}

class AuthRpc {
  private pending:Buffer=Buffer.alloc(0);
  private total=0;
  private id=0;
  private failed=false;
  /** The native log, for its fixed sentences only. It can name an address or an account, so it is never passed on. */
  diagnostics="";
  private readonly requests=new Map<number,{resolve(value:unknown):void;reject(error:Error):void;timer:ReturnType<typeof setTimeout>}>();
  constructor(private readonly child:ChildProcessWithoutNullStreams){
    child.stdin.on("error",()=>this.fail());child.stdout.on("error",()=>this.fail());child.stderr.on("error",()=>this.fail());
    child.once("error",()=>this.fail());child.once("exit",()=>this.fail());
    child.stderr.on("data",chunk=>{this.total+=chunk.length;if(this.diagnostics.length<65536)this.diagnostics+=chunk.toString("utf8");if(this.total>1024*1024)this.fail();});
    child.stdout.on("data",chunk=>{
      this.total+=chunk.length;if(this.failed||this.total>1024*1024){this.fail();return;}
      this.pending=Buffer.concat([this.pending,chunk]);if(this.pending.length>131072){this.fail();return;}
      for(;;){const end=this.pending.indexOf(10);if(end<0)break;const line=this.pending.subarray(0,end);this.pending=this.pending.subarray(end+1);
        try{
          const value:unknown=JSON.parse(line.toString("utf8"));if(!value||typeof value!=="object"||Array.isArray(value))throw unavailable();
          const response=value as Record<string,unknown>;
          // Auth-only keepers have no host capabilities. An unexpected
          // server request is a protocol failure, never a forwarded tool call.
          if("method" in response){if("id" in response)throw unavailable();continue;}
          if(typeof response.id!=="number")throw unavailable();const entry=this.requests.get(response.id);if(!entry)continue;
          if(!("result" in response)||"error" in response)throw unavailable();
          clearTimeout(entry.timer);this.requests.delete(response.id);entry.resolve(response.result);
        }catch{this.fail();return;}
      }
    });
  }
  request(method:"initialize"|"account/read",params:unknown){
    if(this.failed||this.requests.size>=2)return Promise.reject(unavailable());
    const id=++this.id;return new Promise<unknown>((resolve,reject)=>{
      const timer=setTimeout(()=>this.fail(),method==="initialize"?1500:4500);timer.unref();this.requests.set(id,{resolve,reject,timer});
      this.child.stdin.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n",error=>{if(error)this.fail();});
    });
  }
  initialized(){if(this.failed)throw unavailable();this.child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');}
  close(){this.fail();}
  private fail(){if(this.failed)return;this.failed=true;this.pending=Buffer.alloc(0);
    for(const entry of this.requests.values()){clearTimeout(entry.timer);entry.reject(unavailable());}this.requests.clear();}
}

const ended=(child:ChildProcessWithoutNullStreams)=>child.exitCode!==null||child.signalCode!==null;
/** Its process group has its number, which may go to another process once it has ended. So whatever it left behind ends in
 * that moment, and no signal follows. */
function endGroupWith(child:ChildProcessWithoutNullStreams){
  child.once("exit",()=>{try{process.kill(-child.pid!,"SIGKILL");}catch{/* Nothing is left of it. */}});
}
async function retire(child:ChildProcessWithoutNullStreams){
  if(!child.pid||ended(child))return;
  await new Promise<void>((resolve,reject)=>{
    const finish=()=>{clearTimeout(kill);clearTimeout(deadline);resolve();};
    const signal=(value:NodeJS.Signals)=>{if(ended(child))return;try{process.kill(-child.pid!,value);}catch(error){if((error as NodeJS.ErrnoException).code!=="ESRCH")reject(unavailable());}};
    const kill=setTimeout(()=>signal("SIGKILL"),500),deadline=setTimeout(()=>reject(unavailable()),1500);kill.unref();deadline.unref();
    child.once("close",finish);signal("SIGTERM");
  });
}

/** A short-lived trusted auth-only process. No repository, caller config,
 * proxy/endpoint overrides, tools or model RPCs can enter this environment. */
export const renewCodexNativeAuth:CodexAuthRenewer=async(cache,dispatch)=>{
  if(active>=2)throw new CodexRenewalError("not started");active++;
  let directory:string|undefined,child:ChildProcessWithoutNullStreams|undefined,rpc:AuthRpc|undefined;
  let stopped=false,failure:CodexRenewalFailure="not started";
  try{
    const original=parseCodexNativeCache(cache),executable=await binary();
    directory=await mkdtemp(path.join(os.tmpdir(),"zeros-codex-auth-"));
    await writeFile(path.join(directory,"auth.json"),JSON.stringify(original.cache),{mode:0o600,flag:"wx"});
    // Persist dispatch BEFORE native startup: even initialize/load may change
    // native authentication behavior in a future qualified CLI version.
    await dispatch();
    child=spawn(executable,["-c",'cli_auth_credentials_store="file"',"-c",'forced_login_method="chatgpt"',"app-server"],{
      cwd:directory,env:{PATH:"/usr/bin:/bin",HOME:directory,CODEX_HOME:directory,XDG_CONFIG_HOME:directory,XDG_CACHE_HOME:directory,LANG:"C.UTF-8",RUST_LOG:"codex_login=warn,codex_app_server=warn",NO_COLOR:"1"},
      detached:true,stdio:["pipe","pipe","pipe"]});
    // spawn failures emit error asynchronously even when no PID was created.
    // Install handlers before testing the return value.
    endGroupWith(child);rpc=new AuthRpc(child);if(!child.pid)throw unavailable();
    let answered=false;
    try{
      await rpc.request("initialize",{clientInfo:{name:"zeros_auth_keeper",version:"1"},capabilities:{experimentalApi:false}});rpc.initialized();
      await rpc.request("account/read",{refreshToken:true});answered=true;
    }catch{/* A durable native cache can survive an RPC failure; inspect only after retirement. */}
    await retire(child);stopped=true;rpc.close();
    failure=codexRenewalFailure(rpc.diagnostics,answered);
    const handle=await open(path.join(directory,"auth.json"),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    let updated;
    try{const stat=await handle.stat();if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.geteuid?.()||(stat.mode&0o077)!==0||stat.size>65536)throw unavailable();
      const bytes=Buffer.alloc(65537),read=await handle.read(bytes,0,bytes.length,0);if(read.bytesRead>65536)throw unavailable();
      updated=parseCodexNativeCache(JSON.parse(bytes.subarray(0,read.bytesRead).toString("utf8")));bytes.fill(0);
    }finally{await handle.close();}
    if(JSON.stringify(updated.cache)===JSON.stringify(original.cache))throw unavailable();
    failure="unusable result";
    if(!updated.bindingSha256.equals(original.bindingSha256))throw unavailable();
    return updated.cache;
  }catch{throw new CodexRenewalError(failure);}
  finally{
    rpc?.close();
    try{if(child&&!stopped)await retire(child);stopped=true;}
    finally{
      // Erase the on-disk bundle even if process exit cannot be proven. Keep
      // the capacity reservation in that case, so failures cannot spawn an
      // unbounded number of trusted authentication processes.
      if(directory)await rm(directory,{recursive:true,force:true});if(stopped)active--;
    }
  }
};
