import Database from "better-sqlite3";
import { expect, it, onTestFinished } from "vitest";
import { HostAutomationChoices } from "../automation";

it("asks for each piece of work when a newer Zeros saved a choice that this one can't read", () => {
  const db = new Database(":memory:"), choices = new HostAutomationChoices(db);
  onTestFinished(() => { db.close(); });
  db.exec("CREATE TABLE host_automation (account_id TEXT PRIMARY KEY, setting TEXT NOT NULL, controller_id TEXT NOT NULL, chosen_at INTEGER NOT NULL)");
  expect(choices.read("a")).toBeNull();
  choices.save("a", "app", { agents: "disabled" }, 1);
  expect(choices.read("a")).toEqual({ setting: { agents: "disabled" }, controllerId: "app" });
  for (const later of [{ agents: "always", cloud: false, computers: false, projects: [{ projectId: "web", revision: null }], hours: 8 }, { agents: "sometimes" }]) {
    db.prepare("UPDATE host_automation SET setting = ?").run(JSON.stringify(later));
    expect(choices.read("a")).toEqual({ setting: { agents: "ask" }, controllerId: "app" });
  }
});
