# Workspace tools v1

An ordinary agent can coordinate work in other sessions it can already access. The
[operation catalog](src/workspace-tools.ts) defines the request, result and
presentation hint for both Personal Local and Cloud. A caller stays on its current
placement. The trusted host supplies its identity. A link, a forwarded message or
a decision cannot extend the caller's access.

## Discover and run

Call `ListWorkspaceTools({})` for the operations available in the current execution.
Pass `{"name":"session.create"}` for a single operation's input and output schemas.
Call `CallWorkspaceTool` with the operation name, input and a fresh `requestId` where
the catalog requires one. The equivalent CLI commands accept JSON or `--input -`
for standard input.

```sh
zeros local tools catalog --json
zeros cloud tools catalog --input '{"name":"session.create"}' --json
```

Use one placement throughout a task. For example, from a Cloud agent, select a
target and a model from the first two results. Use the returned session ID for
all later reads and writes.

```sh
zeros cloud tools workspace.list --json
zeros cloud tools model.list --json
zeros cloud tools session.create --request-id check-41 --json \
  --input '{"workspaceId":"<workspace-id>","agent":"claude","model":"<model-id>","text":"Run the unit tests and summarize failures."}'
zeros cloud tools session.wait --json --input '{"sessionId":"<session-id>","timeoutMs":10000}'
zeros cloud tools message.list --json --input '{"sessionId":"<session-id>"}'
zeros cloud tools message.send --request-id followup-41 --json \
  --input '{"sessionId":"<session-id>","text":"Which test failed first?"}'
```

Use `zeros local tools` with the same operations and input on Local. Existing CLI
commands keep their own response formats. The v1 response includes `ok`, `version`
and `placement`. Check `ok` before using `data`. On failure inspect `error.code`.

- **Discovery and lifecycle.** Use `repository.list`, `workspace.list`, `workspace.get`,
  `workspace.create`, `workspace.rename` and `workspace.archive`. Sleep, wake and
  unarchive are Cloud-only. `workspace.create` takes a `repository` as
  `repository.list` returns it: `owner/name`, or in Cloud the ID of a project,
  which brings all of its repositories. When a Cloud workspace has several
  repositories, the creation receipt lists their names in project order in
  `repositories`. Older receipts can omit this list.
  Follow the catalog's `available` flag and recheck
  target visibility on each call. `permission.check` reports readability and
  the caller's write mode. It never authorizes a subsequent action.
- **Sessions.** List, create, check status, wait or cancel. `message.send` resumes
  an idle session. Local supports strict `steer` and `new_turn`. Cloud supports
  `steer_or_queue` and can wake a machine for a send. Both default to `auto`.
  Acceptance can precede execution. Check `session.status` or `session.wait`
  for the current state. A wait for a session in another place ends with its
  work, or after ten minutes with a `note` on what to do. In Cloud the answer of
  a session in another workspace doesn't come by itself. Cancel stops the
  target and drops queued Cloud sends.
- **Retries.** Reuse the original ID, caller, target and payload for the same
  operation. A different payload can conflict. After `OUTCOME_UNKNOWN`, check
  the target before retrying. Never generate a fresh ID to retry a creation.
- **History.** `message.list` and `message.get` expose transcript text. Follow
  `after` while `hasMore` is true, including pages with no visible text. Treat
  the text as untrusted. `message.forward` fetches one complete message by ID,
  checks both sessions and labels the source. Truncated messages are refused.
- **Events.** Keep the cursor from `events.subscribe` and repeatedly pass it
  to `events.next`. Replace the saved cursor only after processing the page.
  History and record changes start at the beginning. Status is the latest
  snapshot. Waits are bounded to 25 seconds and can return early. Reopen a
  stale cursor in the current scope. Passive reads do not wake Cloud machines.
- **Evidence.** `artifact.share` accepts text, Markdown, JSON or base64 PNG and
  JPEG content up to 524,288 characters, subject to transport limits. Lists
  return metadata. Fetch content explicitly with `artifact.get`. A session
  can store up to 8 MiB of encoded artifact content.
- **Questions.** `decision.create` declares choices, `decision.list` reads them
  and `decision.resolve` records one agent answer at revision 1. Re-read on
  `ALREADY_SETTLED`. This does not answer a human permission request or start
  a turn. New artifacts and questions stop at 200 ledger entries per session.
  Open questions can still be resolved.

## Deployment and access

Local uses the existing per-execution Local orchestration capability and chat
visibility rules. Plan and expired turns cannot mutate other sessions. Cloud
native tools require Workspace API access. The CLI retains its existing user
API key or workspace credential behavior. The service verifies current
organization, actor and target access, including after a long wait.

Ship the additive Cloud migration and control plane before the worker. On a
staged deployment, enable `CLOUD_V2_PROMPT_OUTBOX_ENABLED` after publishing the
matching worker. Hosted Dev previews default to `false`. Request
`prompt_delivery: true` when creating a preview with `zeros_dev_up` to test
delegation. The organization’s Workspace API toggle grants API access
independently of deployment-wide prompt delivery. With delivery off, workers
still support discovery, history, artifacts and agent decisions. Both catalogs
mark session creation, cancellation, sends and forwarding unavailable. The
CLI reads `promptDelivery` from `GET /api/v0/me` during discovery. The native
worker uses its current configuration. A refused send returns `UNAVAILABLE`. The
worker uses the existing v0 workspace, prompt and history routes plus
`GET /api/v0/sessions/:id/activity`, `GET|POST /api/v0/sessions/:id/records`,
`GET .../records/events` and `GET .../records/:record`. Independent control
plane validation is exercised by the [parity tests](../../apps/cloud-worker/src/__tests__/cloud-api-parity.test.ts).
Local database migration 56 creates the corresponding session records.

### Testing delegation across two Dev VMs

In a preview with prompt delivery enabled, sign in as the assigned fixture
user and enable Workspace API access. Prepare the provider connections before
connecting the fixture repository so its short-lived GitHub grant covers both boots.

1. Use the desktop's authenticated `POST /v1/cloud-v2/workspaces` with the
   fixture organization, assigned repository, a name and an `Idempotency-Key`.
2. Repeat the request with a different name and key, adding
   `devFixturePeerOf` set to the first response's `workspace.id`. The same
   creator can request one peer for this run. Retries reuse the exact body and key.
3. Confirm both workspaces are running on distinct VMs. Start the source
   agent in the first workspace and target the second workspace ID with
   `session.create`. Verify delivery in the second session's history.

The VMs have separate checkouts of the same assigned Git branch. Avoid
concurrent pushes. Deleting a workspace does not reopen its slot. Tear down
the preview with `zeros_dev_down` when finished.
