---
name: zstack
description: "Start here for Zeros work: trace current source, run the smallest check that proves the claim, and report what actually ran."
---

<!-- GENERATED from agents/zstack/skills/zstack/SKILL.md by scripts/design-system/build-design-docs.mjs. Edit it there, then run `pnpm design:docs`. -->

# zstack

Policy lives in `AGENTS.md` and `RULES.md`. Trace behavior in source, schemas, config and tests. Consult `agents/zstack/principles.md` as needed.

## Route

| Task | Playbook in `agents/zstack/playbooks/` |
|---|---|
| Read-only question or plan | investigation.md |
| Bug / feature / behavior-preserving change / sketch | bug-fix.md / feature.md / refactor.md / prototype.md |
| CI red / integration / live Alpha | ci-red.md / integrate-pr.md / alpha-operator.md |
| UI or performance | ui-design.md / performance.md |
| Pack behavior change | skill-eval.md |
| Multi-agent pause or resume | pause-resume.md |

Read helpers directly at `agents/zstack/skills/<name>/SKILL.md`. Use `zeros-workspaces` for shared Local/cloud paths. Only a user request starts `zstack-reflect` or `zstack-correct`.

## Fit the host

Use `node scripts/zstack/verify.mjs host` (Devin: add `--host devin`). Start single-session; never spawn without approval. Use available host tools. Inherit models unless overridden. Report unsupported overrides. Delegate bounded implementation and at most one risky-work reviewer unless approved otherwise. The primary owns integration and evidence. Review cold when solo.

## Trace, prove, deliver

1. Record the revision. Trace the entry point → caller → owner → downstream consumer → nearest test. Name the outcome and placements. For read-only work, cite the revision, sources and uncertainties.
2. For bugs, show the assertion failing on base. For features, name an acceptance case. Make the smallest compatible change.
3. Use `zstack-verify` and the diff/CI planner. Run adjacent then required checks. Exercise UI interactions with `zstack-drive` where authorized. Linux renderer fixtures are not native macOS or live cloud proof.
4. Use `zstack-eval` for pack or covered work. Comment-check each diff, even without `zstack-comments`, then read `agents/zstack/skills/zstack-review/SKILL.md` and run the full review. Fix findings and recheck.

   - Explain only a non-obvious reason: (1) security or trust boundary, (2) compatibility contract, (3) ordering, concurrency or lifecycle requirement, (4) external platform, provider, protocol or browser quirk, (5) concrete constraint behind a deliberate surprise.
   - State it once where the decision is made. Cut narration, repetition and dividers.
   - Touch it, clean it. Clean only comments attached to code you edit. Preserve the keep-list, including functional/generated/tool/legal comments and type/lint directives.

5. Report the revision, one or two source anchors, check results and skips with reasons. Receipts attest execution only. CI remains the merge authority.
6. PR: Why, What changes, Tests, Rollout, Local workspace impact and Cloud workspace impact. Follow `integrate-pr.md` when authorized to integrate.
7. At the end of every change loop, including refactors, read `agents/zstack/skills/zstack-learn/SKILL.md`. Prefer a regression test, lint, type or replay case over a new lesson fragment.

Never expose credentials, bypass gates, or treat missing tools, authorization, or platform proof as a pass.

## Host adapter

Run `node scripts/zstack/verify.mjs host --host codex` for the execution plan. Use subagents only if the active Codex host exposes them. Add `--can-delegate` only after checking the host and `--delegate` only for an authorized role.
