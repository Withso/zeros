import type Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { closeZerosDb, isZerosDbOpen, openZerosDb, zerosDbFile } from "../db/database";
import { acquireHostProfileLock } from "./profile-lock";
import { applyHostProfile, assertHostProfileIsolated, hostProfileEnv, hostProfileLayout, type HostProfileLayout } from "./profile";

export interface OpenHostProfile {
  bootId: string;
  layout: HostProfileLayout;
  db: Database.Database;
  release(): void;
}

type OpenHostProfileDeps = {
  env?: NodeJS.ProcessEnv;
  isolation?: Parameters<typeof assertHostProfileIsolated>[1];
  openDb?: typeof openZerosDb;
};

/**
 * Ownership comes before the profile's roots are applied or its database is
 * opened, so a second launch never touches, migrates or backs up a profile
 * another host owns. A required backup that fails stops startup unmigrated.
 */
export function openHostProfile({ root }: { root: string }, deps: OpenHostProfileDeps = {}): OpenHostProfile {
  const layout = hostProfileLayout(root);
  assertHostProfileIsolated(layout, deps.isolation);
  const ownership = acquireHostProfileLock(layout);
  const env = deps.env ?? process.env;
  const previous = Object.keys(hostProfileEnv(layout)).map(name => [name, env[name]] as const);
  try {
    for (const dir of [layout.dataDir, layout.stateRoot, layout.logDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (isZerosDbOpen()) throw new Error("A database is already open in this process; a host profile needs its own process.");
    applyHostProfile(layout, env);
    if (!deps.openDb && zerosDbFile() !== path.join(layout.dataDir, "zeros.db"))
      throw new Error("The host profile's database path is overridden in this process.");
    const db = (deps.openDb ?? openZerosDb)({ requireMigrationBackup: true });
    let released = false;
    return {
      bootId: ownership.bootId,
      layout,
      db,
      release() {
        if (released) return;
        released = true;
        try {
          closeZerosDb();
        } finally {
          ownership.release();
        }
      },
    };
  } catch (error) {
    for (const [name, value] of previous) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    ownership.release();
    throw error;
  }
}
