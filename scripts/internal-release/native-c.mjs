import { runNative } from "./native-runner.mjs";
import { report } from "./c-checks.mjs";

await runNative("scripts/internal-release/native-c.config.mjs", report);
