import {execFileSync} from "node:child_process";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,renameSync,rmSync,symlinkSync,linkSync,utimesSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,dirname} from "node:path";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {driveFolders} from "../drive/folders";
import {openDriveStore} from "../drive/store";
import {projectForRoot,upsertRepoByRoot,prepareGithubRemoteIdentities} from "../db/projects";
import {openZerosDb} from "../db/database";
import {setStateRootForTesting} from "../git/state";
import {publish} from "../drive/folder-io";
import {lstatSync} from "node:fs";

let root:string,a:string,b:string,finder:string;
const folder=(path:string)=>join(path,".context/drive");
const note=(base:string)=>join(base,"note");
const text=(path:string)=>readFileSync(path,"utf8");
const write=(path:string,value:string)=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,value);};
const git=(cwd:string,...args:string[])=>execFileSync("git",args,{cwd,encoding:"utf8"});
const open=(path:string)=>driveFolders()!.open(null,path);
beforeEach(()=>{
 root=mkdtempSync(join(tmpdir(),"drive-folders-"));
 setStateRootForTesting(join(root,"data"));
 mkdirSync(join(root,"data/.appdata"),{recursive:true});
 vi.stubEnv("ZEROS_DRIVE_ENABLED","1");
 a=join(root,"one");b=join(root,"two");
 finder=join(root,"data/drive/one");
 for(const repoRoot of [a,b]){
   mkdirSync(repoRoot);
   upsertRepoByRoot({repoRoot,originUrl:"https://github.com/org/one"});
 }
 git(a,"init","-q");
});
afterEach(()=>{
 vi.restoreAllMocks();vi.unstubAllEnvs();
 setStateRootForTesting(null);
 rmSync(root,{recursive:true,force:true});
});

it("exchanges real files between a Git checkout, plain folder and Finder and ignores the Drive before git add",async()=>{
 write(note(folder(a)),"first");
 await open(a);await open(b);
 expect(text(note(folder(b)))).toBe("first");
 expect(text(note(finder))).toBe("first");
 git(a,"add","-A");
 expect(git(a,"status","--porcelain")).toBe("");
 expect(text(join(a,".git/info/exclude"))).toContain("/.context/drive");
 write(note(finder),"second");
 await driveFolders()!.poll();
 expect(text(note(folder(a)))).toBe("second");
 expect(text(note(folder(b)))).toBe("second");
 renameSync(note(folder(b)),join(folder(b),"new"));
 await driveFolders()!.open(null,b,{end:true});
 expect(existsSync(note(finder))).toBe(false);
 expect(text(join(finder,"new"))).toBe("second");
 expect(text(join(folder(a),"new"))).toBe("second");
});

it("holds replacements through overlapping turns, delivers new paths and records only certain authors",async()=>{
 write(note(folder(a)),"a\nb");await open(a);await open(b);
 const sync=driveFolders()!;
 const finish=await sync.begin(null,a,{chatId:"chat"});
 write(note(folder(b)),"A\nb");
 write(join(folder(b),"new"),"here");
 await open(b);
 expect(text(note(folder(a)))).toBe("a\nb");
 expect(text(join(folder(a),"new"))).toBe("here");
 write(note(folder(a)),"a\nB");
 await sync.poll();
 expect(text(note(folder(a)))).toBe("a\nB");
 expect(text(note(finder))).toBe("A\nB");
 const other=await sync.begin(null,a,{chatId:"other"});
 write(join(folder(a),"new"),"both");
 await other!();
 expect(text(note(folder(a)))).toBe("a\nB");
 await finish!();
 expect(text(note(folder(a)))).toBe("A\nB");
 const store=openDriveStore()!;
 const items=store.list(text(join(folder(a),".zeros-drive")));
 expect(items.find(row=>row.path==="note")?.chat_id).toBe("chat");
 expect(items.find(row=>row.path==="new")?.chat_id).toBeNull();
});
it("restores mass removal and lost roots but confirms a single deletion only after five seconds",async()=>{
 write(note(folder(a)),"a");write(join(folder(a),"second"),"b");await open(a);
 for(const clear of [()=>git(a,"clean","-fdx"),()=>rmSync(join(a,".context"),{recursive:true}),()=>{
   rmSync(note(folder(a)));rmSync(join(folder(a),"second"));
 }]){
   clear();await open(a);
   expect(text(note(folder(a)))).toBe("a");
   expect(text(join(folder(a),"second"))).toBe("b");
 }
 const now=Date.now(),clock=vi.spyOn(Date,"now").mockReturnValue(now);
 rmSync(note(folder(a)));await open(a);
 clock.mockReturnValue(now+4999);await open(a);
 expect(text(note(finder))).toBe("a");
 clock.mockReturnValue(now+5001);await open(a);
 expect(existsSync(note(finder))).toBe(false);
 expect(openZerosDb().prepare("SELECT count(*) FROM drive_copies").pluck().get()).toBe(2);
 rmSync(a,{recursive:true});await open(a);
 expect(text(join(finder,"second"))).toBe("b");
});
it("does not touch tracked, linked, disabled or differently marked places",async()=>{
 write(note(folder(a)),"tracked");git(a,"add","-f",".context/drive/note");
 await open(a);expect(existsSync(join(folder(a),".zeros-drive"))).toBe(false);
 mkdirSync(join(b,".context"));symlinkSync(folder(a),folder(b));
 await open(b);expect(existsSync(join(folder(a),".zeros-drive"))).toBe(false);
 rmSync(folder(b));write(join(folder(b),".zeros-drive"),"other");
 const log=vi.spyOn(console,"warn").mockImplementation(()=>{});
 await open(b);await open(b);
 expect(log).toHaveBeenCalledTimes(1);
 expect(text(join(folder(b),".zeros-drive"))).toBe("other");
 vi.stubEnv("ZEROS_DRIVE_ENABLED","0");
 expect(driveFolders()).toBeNull();
});
it("leaves binary and large files at the source, rejects links and nested repositories and catches late edits",async()=>{
 const dir=folder(a);
 write(note(dir),"first");write(join(dir,"image"),"\0binary");write(join(dir,"large"),"a".repeat(1000001));
 write(join(dir,"key.pem"),"private");
 symlinkSync(note(dir),join(dir,"alias"));
 write(join(dir,"link1"),"linked");linkSync(join(dir,"link1"),join(dir,"link2"));
 write(join(dir,"repo/file"),"outside");git(join(dir,"repo"),"init","-q");
 write(join(dir,"x/".repeat(17),"deep"),"deep");
 execFileSync("mkfifo",[join(dir,"pipe")]);
 await open(a);await open(b);
 expect(text(join(finder,"image"))).toBe("\0binary");
 expect(existsSync(join(folder(b),"image"))).toBe(false);
 expect(existsSync(join(folder(b),"large"))).toBe(false);
 expect(existsSync(join(finder,"repo/file"))).toBe(false);
 const key="main:"+projectForRoot(a)!.canonicalId;
 expect(driveFolders()!.refused(key).map(row=>row.path)).toEqual(expect.arrayContaining(["alias","pipe","key.pem","link1","link2","repo"]));
 const stat=lstatSync(note(dir));
 write(note(dir),"later");utimesSync(note(dir),stat.atime,stat.mtime);
 await expect(publish(dir,"note",Buffer.from("stale"),stat,()=>true)).rejects.toThrow();
 await open(a);
 expect(text(note(finder))).toBe("later");
});

it("recovers a joined Finder folder and sleeping workspace marks after restart",async()=>{
 upsertRepoByRoot({repoRoot:b,originUrl:"https://github.com/org/two"});
 write(note(folder(a)),"one");write(note(folder(b)),"two");
 await open(a);await open(b);
 const old=join(root,"data/drive/two");
 write(join(old,"waiting"),"finder");
 const mark=text(join(folder(a),".zeros-drive"));
 for(const repo of [a,b]){
   const p=projectForRoot(repo)!;
   prepareGithubRemoteIdentities(p,[{remote:"origin",url:p.originUrl!,repositoryId:"123",nodeId:"node",owner:"org",repo:"one"}]);
   await openDriveStore()!.project(p.canonicalId);
 }
 setStateRootForTesting(join(root,"data"));
 mkdirSync(join(root,"data/.appdata"),{recursive:true});
 await open(b);await open(a);
 expect(text(join(folder(b),".zeros-drive"))).toBe(mark);
 expect(text(join(finder,"waiting"))).toBe("finder");
 expect(existsSync(old)).toBe(false);
 const store=openDriveStore()!;
 expect(await Promise.all(store.list(mark).map(async row=>String(await store.read(row.id))))).toEqual(expect.arrayContaining(["one","two","finder"]));
});
