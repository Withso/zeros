---
name: zeros-dev-acceptance
description: Run and interpret the Zeros Dev preview acceptance check on macOS, including isolated desktop sign-in, chat sync and teardown.
---

# Zeros Dev acceptance

From a clean checkout on an exact published branch revision, run
`pnpm dev:acceptance` for the offline report. Run
`pnpm dev:acceptance --live --report /path/to/new-report.json` only when the
user authorizes provider operations on Dev.

The live runner uses the caller's approved Zeros Internal MCP connection token
in the private `ZEROS_DEV_ACCEPTANCE_ACCESS_TOKEN` environment variable. Use a
Dev-scoped connection that stays valid through teardown. The runner checks
`whoami` before admitting a preview. Install the repository dependencies and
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

The independent full scenario uses `--full-e2e --cloud-workspace <fixture title>`.
It requests two encrypted Dev users by passing `fixture: "a"` and
`fixture: "b"` to `workos_dev_sign_in_credential`, each with a fresh public key.
The runner checks A's Dev Pro and organization creation capabilities before
creating the organization. B joins through the native dialog using the issued
bare invite token.
Full runs also need gateway support to seed an active shared cloud workspace
in the new organization and supply the cheapest allowed model for Claude,
Codex, and Cursor. Desktop A opens and reads a short-lived P0 observation on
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
page then reads "GitHub access updated". A relaunched copy replaces the socket
a killed copy left behind. Creating a cloud workspace also needs a connected
cloud agent; outside the runner a fixture has none, so Create stays disabled.

Exit 0 means every requested check passed, 1 means a check failed, and 2 means
evidence was unavailable. After confirmed deletion, the runner asks the same
Dev gateway connection for fresh inventory counts for that preview and lease.
Sweep passes when Railway, PlanetScale, Boat, R2, GitHub and WorkOS all verify
zero remaining resources. Any verified remainder fails sweep, and missing or
incomplete inventories stay unverified. The receipt includes the remaining and
orphaned counts for verified sources. Use the redacted report's preview ID to
correlate teardown in the authorized gateway. Keep prompts, raw provider
replies, callback data and credentials out of reports.
