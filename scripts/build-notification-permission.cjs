const { execFileSync } = require("node:child_process");
const { mkdirSync } = require("node:fs");
const { dirname, resolve } = require("node:path");

if (process.platform === "darwin") {
  const output = resolve(__dirname, "../binaries/notification-permission.node");
  const headers = resolve(dirname(process.execPath), "../include/node");
  mkdirSync(dirname(output), { recursive: true });
  execFileSync("xcrun", [
    "clang++", "-bundle", "-undefined", "dynamic_lookup", "-fobjc-arc",
    "-mmacosx-version-min=11.0", "-I", headers, "-framework", "Foundation", "-framework", "UserNotifications",
    resolve(__dirname, "../apps/desktop/native/notification-permission/main.mm"), "-o", output,
  ], { stdio: "inherit" });
}
