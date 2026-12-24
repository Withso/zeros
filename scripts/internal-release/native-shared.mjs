import { runNative } from "./native-runner.mjs";
import { resultFor } from "./shared-checks.mjs";

await runNative("scripts/internal-release/native-shared.config.mjs", resultFor);
