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

Exit 0 means every requested check passed, 1 means a check failed, and 2 means
evidence was unavailable. The current gateway exposes sweeping in operator logs,
so the runner records that receipt as unverified. Use the redacted report's
preview ID to correlate teardown in the authorized gateway. Keep prompts, raw
provider replies, callback data and credentials out of reports.
