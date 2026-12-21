---
name: zeros-dev-acceptance
description: Run and interpret the Zeros Dev preview acceptance check on macOS, including isolated desktop sign-in, chat sync and teardown.
---

# Zeros Dev acceptance

From a clean checkout on an exact published branch revision, run
`pnpm dev:acceptance` for the offline report. Run
`pnpm dev:acceptance --live --report /path/to/new-report.json` only when the
user authorizes provider operations on Dev.

On a trusted Mac, add `--dev-sign-in` to authorize an interactive Dev-only
connection in the system browser. The runner requests `zeros:dev` only when
Internal explicitly advertises it, keeps credentials in memory, and rotates
the token through teardown. If the connection cannot be narrowed, stop before
allocating a preview. Revoke the test connection in Internal afterwards.
For a separately approved short test, the existing private
`ZEROS_DEV_ACCEPTANCE_ACCESS_TOKEN` input supports a fixed token only.
Never combine these modes or transfer credentials to test guests.

The runner checks `whoami` before admitting a preview. Install the repository dependencies and
Playwright Chromium ahead of time. The preview needs the synthetic WorkOS
fixture and a remote-backed Personal workspace titled `Home` with an
available agent model. Both copies must see the same workspace from the Home
dashboard because device-local workspaces keep history in their own engine.
To exercise a separate provisioned cloud workspace, add
`--cloud-workspace <exact workspace title>`. For an organization-owned
workspace, also pass `--cloud-organization <exact organization name>`.

The runner verifies the reported branch, commit and live lease before starting two
copies through the normal native launcher. Each copy uses a private desktop
profile and browser process. The run creates a fresh chat and waits for generated
replies in both directions, then reloads one renderer and checks history and
delivery again.

For the full scenario, use an interactive Mac terminal at the clean, published
`origin/main` revision. The preview creator needs a Dev-only human connection
with the fixture, Pro, tester assignment and provider registration grants.
Keep access active until teardown and the provider sweep finish. If a
refresh is interrupted, inspect the existing preview in Internal before
starting another run.

Run `pnpm dev:acceptance --live --dev-sign-in --full-e2e --allow-paid --cloud-workspace "<fixture title>" --report /path/to/new-report.json`
only for authorized paid Dev checks. Without paid opt-in the full scenario
stops before starting a preview.
It requests two encrypted Dev users by passing `fixture: "a"` and
`fixture: "b"` to `workos_dev_sign_in_credential`, each with a fresh public key.
The runner grants A Dev Pro after sign-in and verifies organization creation before
creating the organization. B joins through the native dialog using the issued
bare invite token.
The runner assigns one tester and opens the preview's GitHub sign-in in a
separate browser. Complete the sign-in as that tester, then the owner approval
and creator registration described below. Confirm only after both complete.
The runner checks the selected product credentials and allowed models, creates
the workspace through desktop A, and checks that desktop B can open it.
The preview owns tester cleanup. Require a confirmed deletion receipt and a
clear sweep, including GitHub. Desktop A opens and reads a short-lived P0 observation on
the Dev preview control plane using its authenticated session. The observation
is scoped to the lease, workspace, exact native chat, worker boot and access
epoch. It counts committed history frames containing that chat. The P0 check
uses a fresh chat for concurrent title and effort edits before provider prompts,
requires convergence within
five seconds, and allows at most three pushes per desktop and three durable
writes to that chat. Pushes must stay stable through a further read cycle.
The redacted receipt includes thresholds and available measurements. Missing
measurements leave P0 unverified.
The runner records each provider separately and requires
both desktops to receive live text updates before turn completion. Git writes
are limited to `zd-fixture-1` on a branch prefixed `zd-<preview id>-`. The runner
attempts to close its draft fixture PR before tearing down the preview.
Use the same-user command to exercise Home independently.

Outside the runner, `pnpm electron:dev --env zd-<id>/<lease> --instances N
--fixture a[,b...]` opens each copy already signed in as its fixture, with no
browser step. The launcher keeps one random proof per copy in a private 0600
file and prints only `workos_dev_desktop_session_prepare` arguments: fill in the
full lease generation from `zeros_dev_status` and call it within 15 minutes.
Copies wait while signed out and sign in once their challenge is registered.
Proofs are single-use; relaunch for new ones.

A copy launched with `ZEROS_DEV_ACCEPTANCE_DIR` blocks external links. To
connect its cloud GitHub, assign a tester with `zeros_dev_github_assign` and
select Connect under Settings → Integrations → GitHub → Cloud. The hook holds
the preview broker's latest GitHub OAuth start for `github-authorize`. Open it
in a separate browser profile signed in as the tester from
`github_dev_tester_credential`, decrypting only in memory, and choose Continue
on GitHub's account picker. The preview completes the connection itself; its
page then reads "GitHub access updated". A relaunched copy replaces the hook
socket of a killed copy; while that copy may still run, the relaunch exits.
Creating a cloud workspace also needs a connected cloud agent.

Zeros Internal can register its tested Dev keys as fixture A's Claude, Codex
and Cursor connections, with every product model selected, in one
nonpersonal organization that fixture A owns. Registration covers fixture A
only. Creating the cloud workspace also needs Pro: after fixture A signs in,
grant it with `zeros_dev_grant`. An Internal owner turns on the individual
Agent key tools in Access. They appear only on writable MCP connections, and
a client lists them after it reconnects. An owner calls
`zeros_dev_agent_keys_approve` with the preview, the full lease generation,
the full commit SHA, which must be on `main`, and the organization UUID. The
preview's creator then calls `zeros_dev_agent_keys_register` with the
preview and lease. Each tool runs twice from the same connection. The first
call returns fixture A's desktop sign-in (`authorize_url`, `public_key`,
`audience`), valid for five minutes. Sign fixture A in there with its
`workos_dev_sign_in_credential` password, catch the redirect to the callback
before it loads, and encrypt exactly `{state, code, aud, iat, exp}` as a compact
JWE using ECDH-ES and A256GCM. Set `kid` to the sign-in ID, `aud` to the
returned audience, and use integer timestamps in seconds with a lifetime
of at most two minutes. Repeat the identical call with `sign_in: {id, callback}`.
If approval reports `owner_role_missing`, pass `create_owner_role: true` only
with the owner's explicit consent. Key values are never returned, and
teardown disposes of the preview's copies. A redeploy, a new image or
worker, a changed owner or a revoked grant needs a fresh approval. Unless the
user says otherwise, test only Claude Haiku and Cursor Auto first.

Exit 0 means every requested check passed, 1 means a check failed, and 2 means
evidence was unavailable. After confirmed deletion, the runner asks the same
Dev gateway connection for fresh inventory counts for that preview and lease.
Sweep passes when Railway, PlanetScale, Boat, R2, GitHub and WorkOS all verify
zero remaining resources. Any verified remainder fails sweep, and missing or
incomplete inventories stay unverified. The receipt includes the remaining and
orphaned counts for verified sources. Use the redacted report's preview ID to
correlate teardown in the authorized gateway. Keep prompts, raw provider
replies, callback data and credentials out of reports.
