import assert from "node:assert/strict";
import test from "node:test";
import { observeProof } from "./own-mac.mjs";

test("shows only fixed steps and cannot pass a skipped, unfinished or failed run", () => {
  const lines = [];
  const proof = observeProof(text => lines.push(text));
  proof.read("data that must stay private\nzeros-own-mac-step con");
  proof.read("firm\nzeros-own-mac-step waiting\nzeros-own-mac-step waiting\n");
  assert.deepEqual(lines, ["Click Allow in the Zeros question on this Mac.", "ready for Relay"]);
  assert.equal(proof.finish(0).ok, false);
  proof.read("zeros-own-mac-step pair\nzeros-own-mac-step failed other data\n");
  assert.equal(proof.finish(1).step, "pair");
  proof.read("zeros-own-mac-step complete\n");
  assert.equal(proof.finish(1).ok, false);
  assert.equal(JSON.stringify(proof.finish(1)).includes("private"), false);
  assert.equal(observeProof(() => {}).finish(0).ok, false);
});

test("needs every step, including cleanup, and a successful exit", () => {
  const proof = observeProof(() => {});
  for (const name of ["profile", "sign-in", "model", "chat", "confirm", "waiting", "pair", "open", "remote", "local", "kill", "survival", "again", "cleanup", "complete"])
    proof.read("zeros-own-mac-step " + name + "\n");
  assert.equal(proof.finish(0).ok, true);
});
