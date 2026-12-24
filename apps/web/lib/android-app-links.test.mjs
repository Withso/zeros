import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { androidAppLinks } from "./android-app-links.mjs";

test("Alpha names its Android app with the keys Google Play signs it with", async () => {
  const response = androidAppLinks("alpha");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  const [statement, ...others] = await response.json();
  assert.deepEqual(others, []);
  assert.deepEqual(statement.relation, ["delegate_permission/common.handle_all_urls"]);
  assert.equal(statement.target.namespace, "android_app");
  const build = await readFile(new URL("../../android/app/build.gradle.kts", import.meta.url), "utf8");
  assert.ok(build.includes(`applicationId = "${statement.target.package_name}"`));
  const fingerprints = statement.target.sha256_cert_fingerprints;
  assert.ok(fingerprints.length > 0);
  assert.equal(new Set(fingerprints).size, fingerprints.length);
  for (const fingerprint of fingerprints) assert.match(fingerprint, /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/);
});

test("a deployment without an Android app names none", () => {
  for (const environment of ["production", "dev", "beta", "constructor", "", undefined]) {
    assert.equal(androidAppLinks(environment).status, 404);
  }
});
