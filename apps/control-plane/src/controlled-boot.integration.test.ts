import {generateKeyPairSync,randomBytes,randomUUID} from "node:crypto";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:net";
import {fileURLToPath} from "node:url";
import pg from "pg";
import {describe,expect,it} from "vitest";
import {resetMigratedTestDatabase} from "./test-database.js";
import {workosTestEnv} from "./test-workos-env.js";

/** The service itself, with connected computers switched off. */
async function boot(install:boolean,maintenance:boolean,background:boolean){
  const listener=createServer();listener.listen(0,"127.0.0.1");await once(listener,"listening");
  const port=(listener.address() as {port:number}).port;await new Promise<void>(resolve=>listener.close(()=>resolve()));
  const privateKey=generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({type:"pkcs8",format:"pem"}).toString();
  const child=spawn(process.execPath,["--import","tsx","src/index.ts"],{
    cwd:fileURLToPath(new URL("../",import.meta.url)),stdio:["ignore","pipe","pipe"],
    // Do not inherit provider credentials or feature flags from the operator.
    env:{PATH:process.env.PATH,NODE_ENV:"test",PORT:String(port),DATABASE_URL:process.env.TEST_DATABASE_URL,
      DATABASE_MIGRATIONS_ON_BOOT:String(install),
      DATABASE_MAINTENANCE_MODE:String(maintenance),
      ...workosTestEnv(),AUTH_AUDIENCE:"https://api.example.test",
      GITHUB_APP_ID:"123456",GITHUB_APP_CLIENT_ID:"Iv1.test",GITHUB_APP_CLIENT_SECRET:"test-client-secret",
      GITHUB_APP_SLUG:"zeros-test",GITHUB_OAUTH_CALLBACK_URL:"https://api.example.test/v1/github/oauth/callback",GITHUB_APP_PRIVATE_KEY:privateKey,
      CONTROL_PLANE_PROCESS_ROLE:background?"combined":"api",
      CLOUD_WORKSPACE_SECRET_KEY_V1:randomBytes(32).toString("base64url"),RESEND_API_KEY:"not-a-live-key",EMAIL_FROM:"test@example.test"},
  });
  let output="";const exited=once(child,"exit");
  const ready=new Promise<boolean>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error("Service did not become ready")),20_000);timer.unref();
    const consume=(chunk:Buffer)=>{output+=chunk.toString();if(output.includes("[control-plane] listening")){clearTimeout(timer);resolve(true);}};
    child.stdout.on("data",consume);child.stderr.on("data",consume);
    child.once("exit",()=>{clearTimeout(timer);if(!output.includes("[control-plane] listening"))resolve(false);});
  });
  const stop=async()=>{child.kill("SIGTERM");const force=setTimeout(()=>child.kill("SIGKILL"),3000);await exited;clearTimeout(force);};
  return {port,child,ready,read:()=>output,stop};
}

const d=process.env.TEST_DATABASE_URL?describe:describe.skip;
d("controlled migration service boot",()=>{
  it.each([{install:true,maintenance:false,background:true},{install:false,maintenance:false,background:true},{install:true,maintenance:true,background:true},{install:false,maintenance:true,background:true},{install:true,maintenance:false,background:false}])("starts writers only with a complete schema outside maintenance ($install, $maintenance, $background)",async ({install,maintenance,background})=>{
    const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:1});
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");await pool.end();
    const {port,child,ready,read,stop}=await boot(install,maintenance,background);
    try {
      expect(await ready,read().slice(-3000)).toBe(install||maintenance);
      if(maintenance){
        expect(read()).not.toContain("reconciliation enabled");
        expect(read()).not.toContain("WorkOS reconciliation");
        expect((await fetch(`http://127.0.0.1:${port}/v1/auth/snapshot`)).status).toBe(503);
        expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).toEqual({ok:true,maintenance:true});
        const audit=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:1});
        try{expect((await audit.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rowCount).toBe(0);}finally{await audit.end();}
      }else if(install){
        expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).toEqual({ok:true});
        const response=await fetch(`http://127.0.0.1:${port}/v1/auth/snapshot`);
        expect(response.status).toBe(401);
      }else{
        expect(read()).not.toContain("cloud workspace reconciliation enabled");
        expect(child.exitCode).not.toBe(0);
      }
    } finally {
      await stop();
    }
  },30_000);

  it("erases a computer that was removed 30 days ago by itself, also with connected computers switched off",async()=>{
    const pool=new pg.Pool({connectionString:process.env.TEST_DATABASE_URL,max:2});
    await resetMigratedTestDatabase(pool);
    const [user,old,recent]=[randomUUID(),randomUUID(),randomUUID()];
    await pool.query("INSERT INTO users(id,email) VALUES($1,$2)",[user,`${user}@example.test`]);
    for(const [id,days] of [[old,31],[recent,29]])
      await pool.query(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,offline_history,released_at)
        VALUES($1,$2,gen_random_uuid(),gen_random_uuid(),$3,'allowed',now()-make_interval(days=>$4))`,[id,user,"A".repeat(43),days]);
    const {ready,read,stop}=await boot(false,false,true);
    try{
      expect(await ready,read().slice(-3000)).toBe(true);
      await expect.poll(async()=>(await pool.query("SELECT id FROM remote_machines")).rows,{timeout:10_000}).toEqual([{id:recent}]);
    }finally{await stop();await pool.end();}
  },40_000);
});
