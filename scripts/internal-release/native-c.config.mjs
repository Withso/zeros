import native from "./native.config.mjs";
export default { ...native, test: { ...native.test, include: ["scripts/internal-release/native-c.test.mjs"],
  testTimeout: 12 * 60_000, hookTimeout: 30_000 } };
