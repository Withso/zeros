import native from "./native.config.mjs";
export default { ...native, test: { ...native.test, include: ["scripts/internal-release/native-shared.test.mjs"],
  testTimeout: 12 * 60_000, hookTimeout: 30_000 } };
