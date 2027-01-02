---
name: zstack-eval
description: "Plant serious past bugs on current source and check that today's tests catch them."
disable-model-invocation: true
---

<!-- GENERATED from agents/zstack/skills/zstack-eval/SKILL.md by scripts/design-system/build-design-docs.mjs. Edit it there, then run `pnpm design:docs`. -->

# zstack-eval

Every fix needs a regression test. Only for lost work, security or money,
also plant the bug on current source in the same change. Follow the example
in `agents/zstack/evals/README.md`. Keep a case while its code and test exist.
Renew moved targets. Retire a case and its seed together when the behavior
and test are gone.

- `node scripts/zstack/check-seeds.mjs` validates cases, exact replacement
  targets and test paths. Use a full fix SHA or `pr:<number>` for `fixedBy`.
  While authoring, `evals.mjs --validate --allow-pending` accepts `pending`.
  Replace it before submission.
- Run the case on a committed revision. A catch requires an assertion to
  pass on that revision and fail with the bug restored. A green mutation is
  a miss. A skip, timeout or setup failure proves nothing. Keep the test
  identical on both sides unless the historical mistake was in the test.
- `node scripts/zstack/eval-corpus.mjs` plans all planted bugs. Add
  `--execute --output <new-directory>` to run. Use `--replays` for historical
  fixes or `eval-replay.mjs --case <id>` for one. Scenarios are written records.
  See `agents/zstack/tools.md` for projection, receipt and cache limits.
