---
name: zstack-comments
description: "Keep Zeros comments to the non-obvious why: run a fresh-context comment pass over a diff before review, apply the Zeros keep-list, and prove comment cleanups change nothing else with scripts/zstack/comments.mjs."
disable-model-invocation: true
---

<!-- GENERATED from agents/zstack/skills/zstack-comments/SKILL.md by scripts/design-system/build-design-docs.mjs. Edit it there, then run `pnpm design:docs`. -->

# zstack-comments

Under `RULES.md` §7, keep explanatory prose only for a non-obvious reason:
a security or trust boundary, a compatibility contract, an ordering,
concurrency or lifecycle requirement, an external platform, provider, protocol
or browser quirk, or the concrete constraint behind a deliberate surprise.
For example, explain which older reader still requires a persisted spelling.

## Pass over a diff

Run this after implementing and before `zstack-review`, with fresh eyes. An
author defends its own comments: in single-session mode, re-read the diff cold
as a separate pass; with co-masters or subagents, the agent that did not write
the code runs it.

Touch it, clean it. Correct or delete stale and narrative comments attached
to the code you edit. Keep cleanup within that scope. For each added or
changed explanation:

- Delete narration of what the code does, restated names or types, dividers,
  history and ticket narratives (the PR records them), change logs and
  commented-out code.
- Keep the reason once, where the decision is made. Default to one sentence
  within two lines. Use explanatory JSDoc only for an exported API whose type
  omits part of its contract. In tests, put the intent in the test name.
- Delete an explanation that fits none of the five reasons.
- If a rename, type or small refactor can express the reason, use it. When a
  workaround is necessary, say what would break without it.
- A constraint comment ("do not remove", "must run before X") becomes a test,
  type or lint where one can hold it (principle 18), then goes.
- Keep everything on the keep-list.

## Keep-list

Never edit or remove these as cleanup:

- **Functional comments.** SQL migrations and their `-- zeros-migration:`
  headers (checksummed and immutable), `@generated` markers and GENERATED or
  DO NOT MODIFY headers, generator markers (`agent-brief`, `workspace-brief`,
  `zeros-agent-runtime-dashboard`, `@generated tokens:`), `lock_purpose` tags,
  workflow `# vX` pins that Renovate reads, and shebangs.
- **Directives.** `eslint-disable*`, `@ts-expect-error`, `@ts-ignore`,
  `@ts-nocheck`, `@ts-check`, `prettier-ignore`, `/// <reference`,
  `/* global */`, `@vitest-environment`, `@vite-ignore`, `#__PURE__`, coverage
  ignores, `@jsx*`, JSDoc types in JavaScript files, and the repository's own
  scanner markers: `check:ui ignore-line` and `ignore-next` (never add or
  remove a line between `ignore-next` and its target), `gitleaks:allow` and
  `check-secrets:allow-*`.
- **Generated and vendored trees.** `codex/generated/**`,
  `engine/design/generated/**` and `third_party/**`.
- **Legal notices.** License, copyright, SPDX and NOTICE headers (§6).
- **Contracts.** Notes that a persisted or externally observable identifier is
  a compatibility contract (`AGENTS.md` requires them), and the public API
  documentation in `packages/protocol` (trim its narration, keep the contract).
- **Invariants.** Security boundaries, ordering and concurrency requirements,
  and external platform or provider quirks.

## Cleaning existing code

For an explicitly requested comment-only cleanup, use a small, area-scoped PR.

1. Pick targets: `node scripts/zstack/comments.mjs report --top 40 <paths>`
   lists comment-only lines per file, densest first.
2. Edit only comments, reading the code around each one first. When a comment
   holds an invariant the code cannot express, keep it as one sentence. Check
   that each doc block still sits on the declaration it describes: inserted
   code often strands one above a neighbour. Move it beside its target, and
   correct any comment that no longer matches the code. Some comments are
   functional without being directives: tests that slice source text can use
   a heading as an anchor (search `readFileSync` consumers of the file), and
   a comment can be all that keeps a `catch {}` legal under `no-empty`.
3. Prove it: `node scripts/zstack/comments.mjs verify --base origin/main` must
   report no problems. It starts at the merge base, like `git diff
   origin/main...`, and compares each file's parsed structure and token text
   with comments and layout removed. JSX text counts too: a comment between two
   text runs separates two children, so removing it fails. Protected comments
   must keep their text, order and the code they attach to, so removing,
   adding, moving or reordering one fails, and so do protected paths, added or
   removed files, mode changes and files other than JavaScript and TypeScript.
4. Run the touched test directories, `pnpm typecheck`, `pnpm lint` and
   `pnpm check:ui`.
5. After the squash merge, the next cleanup PR adds that commit to
   `.git-blame-ignore-revs`.

`agents/zstack/comment-debt.json` records the repository's divider-comment
lines, and `scripts/__tests__/zstack-comments.test.ts` fails when they grow.
Lower the number when a cleanup removes dividers.
