Target: `gotchas.md` (models and runtime updates)

- Symptom: a new provider effort token (Codex 0.179.0 `persistent`) was
  silently missing from the composer. `mapCodexAdvertisedEffort` and every
  renderer validator drop unknown tokens, and no typecheck fails.
- Cause: the effort vocabulary is repeated, not derived. `ChatEffort`, the
  catalog schema, the settings schema and about a dozen validator sets each
  list it separately.
- Rule: to add a tier, grep `"ultracode"` across `apps`, `packages`,
  `scripts` and `catalogs`, and add the token to every list, rank and label
  table. Map it in both Codex adapters (Local and cloud worker). Run
  `pnpm schemas:build`, then confirm the composer ladder through the
  `harness-model-menu.html?speed` smoke. Scope the tier to a model through
  that model's catalog `effortLevels`, not with a model-id check.
- Encoded: `model-catalog.test.ts` (only GPT-6.3 Astra offers it), the
  adapter and worker mapping tests, and `codex-runtime-ui` smoke.
