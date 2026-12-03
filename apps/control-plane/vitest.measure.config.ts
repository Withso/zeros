// The opt-in database cost harness (src/**/*.measure.ts): never part of `vitest run`, so CI's database lane only sees
// suites that must run. Same global database setup as the main configuration.
import { defineConfig } from "vitest/config";
import base from "./vitest.config.js";

export default defineConfig({ ...base, test: { ...base.test, include: ["src/**/*.measure.ts"] } });
