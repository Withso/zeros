# Migration numbers are contiguous, and test fixtures trip gitleaks

Target: `gotchas.md` (control plane and CI).

- **Symptom.** A PR renumbered its migration past another open PR's number
  (0286 after #1591's 0285). Every test passed locally, but CI's vitest shard
  failed at `check:control-plane-migrations` with "sequence gap or misorder
  at 0286_* (expected 0285_*)".
- **Cause.** `scripts/check-control-plane-migrations.mjs` requires numbers
  to be contiguous from 0001 against the PR's own tree. A number reserved by
  an unmerged PR leaves a gap until that PR lands.
- **Rule.** Pick the next number after main's last migration. If another open
  PR already holds it, either land that PR first or agree who takes which
  number; don't skip ahead. Run `pnpm check:control-plane-migrations` before
  pushing a migration.
- **Also.** CI's gitleaks (`secret scan (PR commit range)`, `generic-api-key`)
  flags well-known protocol sample values in tests, such as RFC 6455's
  `Sec-WebSocket-Key`. `pnpm check:secrets` does not catch them. Build such
  values at runtime (`Buffer.from("the sample nonce").toString("base64")`).
- **Also.** `pkill -f <script>` run from a shell whose command line names that
  script kills the shell itself (exit 144). Kill by PID from `pgrep`, and
  exclude `$$`.
