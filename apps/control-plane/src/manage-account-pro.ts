import { configureCloudTeamOwnership, readCloudTeamOwnership } from "./db-context.js";
import {constants,openSync,fstatSync,readFileSync,closeSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {createMigrationPool} from "./db.js";
import {manageAccountPro} from "./account-pro.js";

export {manageAccountPro, type AccountProChange} from "./account-pro.js";

async function main(){
  const file=process.env.ACCOUNT_PRO_CHANGE_FILE,databaseUrl=process.env.DATABASE_URL,channel=process.env.RAILWAY_ENVIRONMENT_NAME??process.env.CONTROL_PLANE_ACCOUNT_PRO_CHANNEL;
  if(!file||!databaseUrl||!channel)throw new Error("Individual Pro configuration is incomplete");
  const args=process.argv.slice(2);if(args.some(arg=>arg!=="--execute")||args.length>1)throw new Error("Unsupported operator arguments");
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);let input:unknown;
  try{const stat=fstatSync(fd);if(!stat.isFile()||stat.size>16384)throw new Error("Invalid operator document");input=JSON.parse(readFileSync(fd,"utf8"));}finally{closeSync(fd);}
  const pool=createMigrationPool(databaseUrl);
  configureCloudTeamOwnership(pool,readCloudTeamOwnership(process.env.ZEROS_CLOUD_TEAM_OWNERSHIP));
  try{const result=await manageAccountPro(pool,input,{databaseUrl,channel,execute:args.includes("--execute"),approval:process.env.ACCOUNT_PRO_PLAN_SHA256});console.log(JSON.stringify(result));}
  finally{await pool.end();}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1]))void main().catch(()=>{console.error("[account-pro] request failed; inspect the target, owner, identity, validity and approval");process.exitCode=1;});
