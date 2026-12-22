import Database from "better-sqlite3";
import { writeSync } from "node:fs";
import { snapshot, writeSequence } from "./prompt-writes";

const db = new Database(process.argv[2]!);
const killAt = Number(process.argv[3]);
let index = 0, committed = 0;
function boundary() {
  if (++index === killAt) process.kill(process.pid, "SIGKILL");
  if (!killAt) writeSync(1, JSON.stringify({ index, committed }) + "\n");
  return 0;
}
db.function("boundary", boundary);
for (const table of ["host_running", "host_turn_payers", "host_transcript_turns", "host_prompt_queue", "host_prompt_states", "host_prompt_pauses", "host_transcript", "host_transcript_senders"]) {
  for (const when of ["BEFORE", "AFTER"]) for (const action of ["INSERT", "UPDATE", "DELETE"]) {
    db.exec(`CREATE TEMP TRIGGER probe_${table}_${when}_${action} ${when} ${action} ON ${table} BEGIN SELECT boundary(); END`);
  }
}
const exec = db.exec.bind(db);
db.exec = sql => {
  if (sql !== "COMMIT") return exec(sql);
  boundary();
  const result = exec(sql);
  committed++;
  if (!killAt) writeSync(1, JSON.stringify({ snapshot: snapshot(db) }) + "\n");
  boundary();
  return result;
};
writeSequence(db);
db.close();
