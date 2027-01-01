import {readFileSync} from "node:fs";
import {access,mkdtemp,readFile,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {afterEach,describe,expect,it,vi} from "vitest";
import {syntheticCodexCache} from "./codex-auth-test-fixture.js";
const state=vi.hoisted(()=>({directories:[] as string[],listeners:[] as number[],script:""}));
vi.mock("node:child_process",async original=>{
  const actual=await original<typeof import("node:child_process")>();
  return {...actual,spawn:((_command:unknown,_args:unknown,options:import("node:child_process").SpawnOptions)=>{
    if(state.script)return actual.spawn("/bin/sh",["-c",state.script],{...options,env:{PATH:"/usr/bin:/bin"}});
    const child=actual.spawn("/zeros-synthetic-missing-native-executable",[],{...options,env:{}});
    state.directories.push(String(options.cwd));
    // Prevent the intentional regression from crashing Vitest itself while
    // counting whether production installed its own listener before the event.
    child.on("error",()=>{state.listeners.push(child.listenerCount("error")-1);});
    return child;
  })};
});
import {codexRenewalFailure,renewCodexNativeAuth} from "./codex-auth-keeper.js";
afterEach(async()=>{for(const directory of state.directories)await rm(directory,{recursive:true,force:true});});
describe("trusted native Codex keeper launch failure",()=>{
  it("handles failed spawn, erases private cache and frees slots without signalling a nonexistent PID",async()=>{
    const dispatch=vi.fn(async()=>{});
    for(let i=0;i<3;i++)await expect(renewCodexNativeAuth(syntheticCodexCache(),dispatch)).rejects.toThrow("Codex authentication renewal is unavailable");
    expect(dispatch).toHaveBeenCalledTimes(3);expect(state.listeners).toHaveLength(3);expect(state.listeners.every(n=>n>0)).toBe(true);
    for(const directory of state.directories)await expect(access(directory)).rejects.toMatchObject({code:"ENOENT"});
  });
  it("ends what its process left behind, and sends nothing to its number after that",async()=>{
    const directory=await mkdtemp(path.join(os.tmpdir(),"zeros-codex-keeper-")),file=path.join(directory,"left");state.directories.push(directory);
    const kill=process.kill.bind(process),sent:[number,unknown][]=[],running=(pid:number)=>{try{return !/^\d+ \(sleep\) Z/.test(readFileSync(`/proc/${pid}/stat`,"utf8"));}catch{return false;}};
    const spy=vi.spyOn(process,"kill").mockImplementation((pid,signal)=>{sent.push([pid,signal]);return kill(pid,signal);});
    try{
      state.script=`sleep 60 </dev/null >/dev/null 2>&1 & echo $! > ${file}; exit 0`;
      await expect(renewCodexNativeAuth(syntheticCodexCache(),async()=>{})).rejects.toThrow("Codex authentication renewal is unavailable");
      const left=Number(await readFile(file,"utf8"));
      await expect.poll(()=>running(left)).toBe(false);
      // One that ends before the first write to it is asked to end first: Node hasn't reported its end, so the number is still its own.
      const group=sent[0]![0],last=[group,"SIGKILL"];expect(group).toBeLessThan(-1);
      expect([[last],[[group,"SIGTERM"],last]]).toContainEqual(sent);
    }finally{state.script="";spy.mockRestore();}
  });
  it("tells a renewal that changed nothing from one that ended early",()=>{
    expect(codexRenewalFailure("",true)).toBe("unchanged");
    expect(codexRenewalFailure("",false)).toBe("ended early");
    expect(codexRenewalFailure("ERROR codex_login::auth::manager: Failed to refresh token: a sentence of a later version",true)).toBe("refused");
  });
});
