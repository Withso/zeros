import Database from "better-sqlite3";
import { join } from "node:path";
import fs from "node:fs";
import { lifetimeStore } from "../local-engine-lifetime";
import { claimProfile } from "../../src/engine/profile-owner";
import { openZerosDb, sealZerosDbForRuntimeHandoff } from "../../src/engine/db/database";
import { prepareLifetimeStop } from "../../src/engine/local-lifetime";

async function crash() {
  const [data, root, direction, step] = process.argv.slice(2) as [string, string, string, string];
  if (process.platform !== "linux" || !/^\/tmp\/zl-[a-zA-Z0-9]+\/data$/.test(data) || data !== process.env.ZEROS_DATA_DIR)
    throw new Error("A disposable Linux profile is required");
  const independent = direction === "on";
  const store = lifetimeStore(data, () => "fixture");
  const interrupt = (at: string) => {
    if (step === at) process.kill(process.pid, "SIGKILL");
  };
  const owner = claimProfile(data, independent ? "sidecar" : "service");
  const db = openZerosDb();
  store.commit({ independent: !independent, root });
  interrupt("waiting");
  await prepareLifetimeStop(() => true, async () => {
    db.exec("BEGIN; UPDATE chat_messages SET content = 'uncommitted'");
    interrupt("flush");
    db.exec("ROLLBACK");
  }, () => {}, () => {
    interrupt("shutdown");
    sealZerosDbForRuntimeHandoff();
    interrupt("sealed");
    owner.release();
    interrupt("released");
  });
  const write = fs.writeFileSync;
  fs.writeFileSync = (file, bytes, options) => {
    if (typeof file === "number" && typeof bytes === "string" && step === "partial") {
      write(file, bytes.slice(0, 10));
      interrupt("partial");
    }
    write(file, bytes, options);
  };
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    interrupt("rename");
    rename(from, to);
    interrupt("renamed");
  };
  store.commit({ independent, root });
  interrupt("committed");
  claimProfile(data, independent ? "service" : "sidecar");
  interrupt("launch");
  const reopened = new Database(join(data, "zeros.db"));
  reopened.prepare("SELECT count(*) FROM chats").get();
  interrupt("reconnect");
}

void crash();
