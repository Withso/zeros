# Zeros development rules

These rules apply to maintainers, contributors, and automation. They protect
runtime compatibility, product quality, user data, and the public repository.

## 1. Preserve behavior and compatibility

- Refactors must keep features, UI, persisted state, wire contracts, release
  behavior, and packaging behavior unchanged unless the task explicitly changes
  them.
- Before moving or renaming code, map imports and every non-import reference:
  tests, scripts, configs, workflows, manifests, generated-code paths, dynamic
  imports, string-based registries, and documentation.
- Never rename a persisted key, database field, IPC method, protocol value,
  environment variable, deep-link scheme, CSS custom property, or DOM hook as a
  cosmetic cleanup. Add an explicit migration and compatibility test when a
  contract must change.
- A target-branch selection updates metadata only. Rebase, merge, autostash, and
  other history mutations require a separate explicit action.
- All, Uncommitted, Staged, and Unstaged Git rows and counts come from their own
  comparisons. Porcelain status may enrich those results but cannot define
  them. The Changes badge uses the All Changes total; an `AD` path contributes
  `0/0/1/1` respectively.
- Never discard, overwrite, or broadly reformat unrelated work in a dirty tree.

## 2. Repository boundaries

For Zeros Dev preview acceptance, use
[`pnpm dev:acceptance`](.agents/skills/zeros-dev-acceptance/SKILL.md). Live runs
require user authorization and a Dev-scoped gateway connection. Keep the report
redacted and mark unavailable provider, chat or sweep evidence unverified.

The top-level layout is intentional:

| Path                    | Responsibility                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `apps/desktop/`         | Cross-platform desktop product (currently macOS): Electron main/preload, local engine, and React renderer |
| `apps/control-plane/`   | Railway-hosted API, feedback delivery, and database migrations                                          |
| `apps/cloud-worker/`    | Standalone Boat VM worker: native agents, chat, files, Git and terminals                                  |
| `apps/web/`             | Cloudflare Pages hub, auth handoff, and edge functions                                                    |
| `apps/marketing/`       | Public marketing site source assembled into the web deployment                                            |
| `apps/ios/`             | Native iPhone app in SwiftUI and its core Swift package                                                   |
| `apps/android/`         | Native Android app in Kotlin and Jetpack Compose                                                          |
| `packages/protocol/`    | Shared transport schemas, messages, validation, and redaction                                             |
| `packages/zeros-logo-particles/` | Shared Zeros logo particle field (canvas). Desktop and marketing import it later; not wired yet |
| `catalogs/`             | Versioned provider/model catalog data and schemas                                                         |
| `scripts/`              | Repository-wide build, release, audit, and maintenance automation                                         |
| `styles/`               | Design tokens, cross-boundary CSS, and design reference artifacts                                         |
| `third_party/`          | Upstream license texts for copied, generated, and adapted source                                          |

Do not create empty future-platform folders. Add `apps/ios`, `apps/android`, or
another deployable only when it contains a real build boundary and owner. Move
code into `packages/` only when a stable contract crosses application, process,
or deployment boundaries and has multiple independent consumers; otherwise keep
it with the app that owns it.

### Desktop boundaries

- `apps/desktop/electron/` owns windows, native OS integration, preload, IPC,
  updater, secrets, and process supervision.
- `apps/desktop/src/engine/` owns agents, Git, workspaces, PTY, local database,
  transport, and headless services.
- `apps/desktop/src/renderer/features/` owns product capabilities.
- `apps/desktop/src/renderer/shell/` composes the app chrome, conversation, and
  workbench surfaces.
- `apps/desktop/src/renderer/platform/` owns native/bridge and browser-platform
  boundaries.
- `apps/desktop/src/renderer/state/` owns cross-feature renderer state and
  lifecycle orchestration.
- `apps/desktop/src/renderer/shared/` owns feature-neutral UI, theme, and
  utilities. Shared code must not import a product feature or shell surface.

Keep feature-specific UI, state, tests, and supporting modules together. Use
lowercase kebab-case filenames that describe domain behavior
(`workbench-pane.tsx`, not a coordinate-based name). Use `index.ts` only as a
deliberate public barrel or where a deployment/runtime convention requires that
entrypoint name (for example Cloudflare Pages Functions). Do not hide ordinary
implementation in it. Prefer direct, explicit imports inside an app.

## 3. UI and styling

Zeros uses dense professional desktop chrome, a restrained accent, three text
tiers, status colours at one lightness with four roles each (-text, -bg,
-on-bg, -solid), a 4px spacing rhythm (half steps inside controls), and tonal
borders.
Existing visual behavior is a contract: structural work must not alter it
without explicit design approval. Use the zeros-ui skill and verify against
the current primitives, token sources, and contrast policy.

### Tokens and cascade

- `styles/tokens/*.tokens.json` owns DTCG 2025.10 primitive values for both
  themes; its resolver defines the appearance overrides. `pnpm design:docs`
  generates the marked declarations in `styles/zeros-tokens.css`; never edit
  their values by hand. The CSS entry keeps authored Tailwind setup and named
  utilities. `styles/semantic-tokens.css` owns feature aliases over those
  primitives. `styles/globals.css` imports the focused modules in
  `styles/global/`; CSS names and import order are compatibility contracts.
- Components consume semantic tokens and shared primitives. Never use raw palette
  steps, color literals, Tailwind's built-in palettes (reset — they do not
  compile), or arbitrary visual values (`text-[14px]`, `z-[1000]`) in feature
  code.
- Every foreground/background pairing is declared in
  `styles/policy/contrast-contract.json` and must meet its role's floor in both
  themes: WCAG AA for text (all three tiers at rest), 3:1 for focus/graphics,
  and owner-reviewed floors for labels over translucent washes and subtle
  control outlines. A token change that fails the contract does not ship.
- A retired token name stays retired: `check:ui` rejects it with its
  replacement, so a rename never half-lands.
- Add a primitive or semantic alias only with its first real caller, then run
  `pnpm design:docs`.
- Do not add feature styling to a global stylesheet. Keep component-owned rules
  with the component or in a focused local stylesheet. A global rule is valid
  only when it must cross ownership boundaries, such as document defaults,
  Electron drag regions, runtime-generated markup, portal/vendor selectors,
  shared keyframes, or scrollbars.

### Component rules

- Reuse primitives from `renderer/shared/ui/` for buttons, inputs, menus, tabs,
  dialogs, tooltips, badges, and other standard controls. Extend a primitive
  when behavior is genuinely shared; do not duplicate it in a feature.
- Raw values are allowed only at real boundaries: runtime user colors,
  canvas/WebGL/library APIs that cannot resolve CSS variables, local stacking
  (`z-1` or `z-2`), one-pixel geometry, and component-specific dimensions.
  Leave a short reason when the exception is not self-evident.
- Use CSS for visual hover and focus behavior. Inline styles are for dynamic
  runtime values, not static design declarations.
- Global overlays use the named layers (`z-panel`, `z-chrome`, `z-dropdown`,
  `z-modal`, `z-toast`) and shared primitives. Never solve a stacking problem
  with an arbitrary high `z-index`.
- Controls are 28px (standard), 24px (compact) or 20px inside a 24px inline
  floating group; same-row controls match heights. Panel headers are 40px.
  Transitions use the named durations (fast 120, base 150, slow 200). Motion is
  brief, purposeful, and tied to state; feedback never gates or delays an
  action. Prefer transform/opacity over layout animation, avoid unnecessary
  motion on frequent or keyboard-driven actions, and honor reduced motion.
  Active run/stream work uses shared activity feedback. A genuine cold content
  read without a usable same-key snapshot may use a quiet, static skeleton
  sized to final geometry; expose the busy region accessibly and hide decorative
  shapes from assistive technology. Revalidation retains confirmed data. Keep
  actionable errors and sign-in steps explicit; don't skeletonize empty, error,
  or auth states, or use a loader to hide a waterfall. Only app startup shows
  the Island Z weave. Avoid repeating shared loading or empty-state messages
  across adjacent panes; show them once at the owning surface. Preserve
  accessible names, an opaque focus indicator,
  keyboard behavior, and inertness of hidden content.

### Enforcement

- `pnpm check:ui` compiles every class against the app's Tailwind entry and
  enforces the design-system policy with a ratchet: findings recorded in
  `styles/policy/ui-debt.json` may only shrink, and new ones fail. Never raise
  the ledger, add an ignore directive, or loosen the contrast contract to get a
  green run; intentional deviations are reviewed `exceptions` with a reason.
- Run `pnpm check:ui` for every UI/style change and `pnpm build:ui` whenever the
  cascade, entrypoint, or renderer build could be affected.

### Agent tool transcripts

- Follow the tool presentation behavior in the agent renderer and its tests when
  changing Claude, Codex, Cursor, transcript rendering, or provider replay.
- Reconcile native event identities and preserve durable tool rows through
  streaming, completion, replay, and history loading. Matching text, names, or
  arguments is not evidence that two calls are duplicates.
- Show known tool rows only when their command/target/name is ready; retain
  provisional native records and always expose terminal errors. Ordinary icons
  stay fg2; live narration is fg1 until the next visible activity.
  Prefer meaningful native command descriptions; unresolved tools stay fully
  readable. Failed Agent groups retain their name/icon in red, and all failed
  tool details and collapsed previews use the error palette.
- Expanded tools use one 320px scroll surface. Keep commands, source, results,
  and failure explanations readable; hide routine transport/status metadata.
  Edit tools share the Changes diff presentation. Thinking opens as plain text.
- Agent groups start collapsed and expand into an unboxed nested feed. Native
  child identity/lifetime owns the loader; launch acknowledgements are not
  completion. Preserve remaining-task waiting and the original elapsed clock
  through Claude background replies. Keep every confirmed report visible in
  chronological order. Stream child checkpoints only with safe native ownership.
  Hover/focus disclosure replaces the Agent status icon in the same slot.
  Smooth only live assistant prose with a bounded presentation buffer; flush on
  corrections, Stop, hidden surfaces and reduced motion. Provider upgrades must
  keep this contract covered by native-event regressions and browser smoke tests.

## 4. Renderer state and interaction performance

- Publish route and destination identity in one state transition. Never render
  an incomplete destination and repair it in a later effect.
- Key every durable selection by its semantic owner (app, repository,
  workspace, or tab). Restore it synchronously on first render; validate it
  against an authoritative exact-key snapshot; bound storage; and prune it when
  its owner is removed. Modal and unsaved-draft state remains ephemeral.
- Owner deletion includes normalized descendant cwd keys but stops at a
  separately registered, more-specific nested owner.
- Treat native, bridge, Git, SQLite, and cloud reads as keyed server state.
  Deduplicate requests and retain the last successful same-key value during
  refresh. Never clear useful data merely because revalidation started.
- Warm likely destinations on pointer/focus intent. An urgent click handler must
  not await I/O, parsing, syntax highlighting, or hydration.
- Reuse aggregates instead of adding per-row requests. Keep Zustand selectors,
  collections, historical rows, and turns referentially stable when unchanged.
- Retain expensive UI only in an explicitly bounded cache. Hidden surfaces must
  be inert and must gate active-only effects, shortcuts, focus, measurement,
  and polling.
- Fix data waterfalls at their source. Do not add a fade, skeleton, spinner, or
  timeout to conceal one; delayed busy indicators are only for genuine cold
  loads.
- Test exact-key isolation, stale-response races, request deduplication,
  reference stability, bounded eviction, and A → B → A restoration across every
  affected owner boundary.

## 5. Security and privacy

- Never commit credentials, tokens, private keys, session material, real user
  data, internal email addresses, private hostnames, or production database
  values. `.env` files remain untracked; `.env.example` contains placeholders
  and clearly labels values that are intentionally public.
- A `VITE_*` value is shipped to the renderer and is never a secret. Put secrets
  in the OS credential store or a server-side environment, with the narrowest
  viable lifetime and scope.
- Validate every IPC and network input at its trust boundary. Keep the preload
  allowlist narrow, do not expose generic filesystem/process execution, and
  normalize and authorize filesystem paths before access.
- Treat repositories, web pages, agent output, deep links, archive contents, and
  generated HTML as untrusted input. Preserve sandboxing, context isolation,
  navigation restrictions, sanitization, and workspace-root trust checks.
- Scrub tokens, credentials, prompts, source snippets, paths, and identity data
  before logs, analytics, feedback, errors, or diagnostics leave the machine.
  New event fields require a data-minimization review.
- Internal features must gate every runtime surface with
  `useInternalFeatureActive(...)` (staff authorization and the feature flag),
  and attach hotkeys only while authorized.
- Never weaken authentication, updater signing, release-channel isolation,
  database row-level authorization, or secret redaction to simplify a refactor.

## 6. Public-repository and legal hygiene

- Zeros code is licensed under the root MIT license. Keep package metadata on a
  valid SPDX identifier and preserve copyright/license notices.
- Record every bundled, copied, or generated third-party work and its applicable
  license in `THIRD-PARTY-NOTICES.md`; regenerate
  `THIRD-PARTY-LICENSES.txt` with `pnpm licenses:generate`. Preserve upstream
  NOTICE files and source headers when their licenses require it. Lockfiles
  identify exact resolved versions; a notice file does not replace license
  compliance.
- Do not copy code, assets, text, or designs from research projects. A public
  URL is not permission. Verify provenance and license before adding material.
- Keep generated or vendored code in an explicit directory with provenance,
  version/pin, regeneration instructions, and generated-file markings.
- Do not add a dependency whose license is missing, ambiguous, incompatible, or
  commercially restricted without maintainer review.
- Public code, comments, tests, docs, commits, releases, and workflow output must
  not expose secrets, personal data, internal operational details, or unrelated
  product comparisons. Product/vendor names are acceptable only where they are
  functionally required for an integration, attribution, compatibility contract,
  or user-facing capability.
- Security reports use the private process in `SECURITY.md`; never disclose an
  unpatched vulnerability in a public issue or log.

## 7. Tests and change discipline

- For a bug, first add a failing regression test (or smoke-harness assertion),
  then fix it, then retain the test.
- After each meaningful edit, run every nearby `__tests__/` suite. Before
  handoff, run the full local baseline: `pnpm typecheck`, `pnpm lint`,
  `pnpm check:ui`, `pnpm test:git`, and `pnpm check:secrets`.
- Run all applicable targeted gates:
  - UI interaction/overlay work: `pnpm test:ui-smoke` and `pnpm build:ui`.
  - Electron IPC/preload: `pnpm check:preload` and Electron tests.
  - Engine lifecycle: `pnpm smoke:engine` on macOS.
  - Control plane: `pnpm test:control-plane` and
    `pnpm --dir apps/control-plane typecheck`.
  - Workflows: `pnpm check:actions`.
  - Database, packaging, protocol, release, deep-link, or web-deploy changes:
    the matching `check:*` command in `package.json`.
  - Runtime dependencies, generated code, or packaged assets:
    `pnpm check:licenses`.
- A platform-specific gate that cannot run in the current environment is a
  documented follow-up, never a claimed pass.
- Update the owning CLI help, configuration, workflow, or tests in the same
  change when a boundary, command, deploy root, environment variable, or
  ownership rule moves.
- Write an explanatory comment only when the code cannot show the reason:
  a security or trust boundary, a compatibility contract, an ordering,
  concurrency or lifecycle requirement, an external platform, provider,
  protocol or browser quirk, or the concrete constraint behind a deliberate
  surprise. State the reason once where the decision is made. When editing
  code, fix or remove stale and narrative comments attached to it. Do not narrate what the code does.
  Omit restated names or types, dividers, history or ticket narratives (the PR records them),
  and commented-out code.
  Preserve the `zstack-comments` keep-list, including functional comments,
  directives, generated and vendored files, legal notices, contracts and
  invariants. Use `node scripts/zstack/comments.mjs verify` for cleanup-only diffs.

## 8. Local and cloud workspaces

Changes to shared paths must preserve all owner and placement combinations.
Use the zeros-workspaces skill, generated from `agents/skills/zeros-workspaces.md`.

## 9. Pull requests

A squash merge copies a PR's title and description into `main`, which is
public and permanent. The `pr rules` check (`scripts/ci/pr-rules.mjs`) checks
the format and the safe-text patterns below on every title, description and
commit message, and runs again when the title or description is edited.

For some days before a release `main` takes only repairs, so that what is
tested is what goes out (`scripts/ci/quiet-days.json`). The same check then
fails for every pull request without the label `release-repair`. Leave yours
open; it goes in right after.

- Title: `type(scope): summary`. Types: `feat` (new capability), `fix` (bug
  fix), `perf` (faster or lighter, same behavior), `refactor` (no behavior
  change), `test`, `docs`, `build`, `ci`, `chore` and `revert`; add `!`
  before the colon for a breaking change. The scope is optional, at most one
  of `chat`, `agents`, `git`, `review`, `files`, `terminal`, `browser`,
  `design`, `sidebar`, `settings`, `ui`, `engine`, `cloud`, `control-plane`,
  `web`, `ios`, `android`, `protocol` or `release`. The summary starts with a
  lowercase imperative verb and says what changes for people, not which file changed.
  No full stop, issue numbers or internal codes; at most 72 characters.
- Description: Markdown headings in this order: Why, What changes,
  Screenshots (only when required), Tests, Rollout, Local workspace impact,
  Cloud workspace impact, then an optional Notes for reviewers. Why gives the
  problem in a short paragraph and links issues (`Closes #123`). What changes
  lists what a person will notice and marks internal-only changes. Tests
  lists the commands actually run with their results, and what was not run
  and why. Keep it readable in about a minute: at most 3,000 characters, with
  no headings other than these sections.
- Screenshots only when a visible change cannot be shown in words: a Before
  and After table, a short recording only for motion or interaction, light
  and dark only when colors change. None for refactors, backend, CI or docs.
  Attach images to the PR on GitHub; never commit them or link them through
  signed URLs, and show no personal, organization or credential data.
- Commit messages on a PR branch follow the title format and carry no
  trailers.
- Safe public text: titles, descriptions, commit messages, review comments
  and PR or issue comments, from people, agents or workflows, never contain
  credentials or signed links; personal or organization data such as email
  addresses, user IDs, internal hostnames or paths with usernames;
  unredacted logs or stack traces; exploit steps, payloads, proof-of-concept
  code or vulnerable snippets; `Co-Authored-By` trailers or agent session
  links; or names of products and brands that Zeros does not integrate or
  use.
- Security fixes use a neutral title and description, without vulnerability,
  exploit or severity wording. Details, reproduction and severity go in a
  private GitHub security advisory (`SECURITY.md`); the description says only
  that details are tracked privately.
- Reviewers, including agents, report security findings privately to the
  owner or in a draft advisory, never in a PR comment. Other comments quote
  only the lines they need. A comment about a credential in a diff gives the
  line and says to rotate it, without repeating the value. Read a comment
  back before posting it; GitHub keeps edit history, so rewrite before
  posting instead of editing after.
- A leaked secret is an incident: rotate it first, then delete the comment or
  rewrite the text, ask GitHub support to purge edit history when needed, and
  tell the owner privately.
- Merging: anyone with merge access, person or agent, merges a conforming PR
  with `gh pr merge <n> --squash` under their own login. GitHub settings are
  the gate: maintainer-only merge access, squash-only merges built from the
  PR title and description, and the required checks.
