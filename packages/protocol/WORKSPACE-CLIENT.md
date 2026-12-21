# Portable workspace client

The [TypeScript contract](src/workspace-client.ts) describes a single chat on a
single workspace and repository. Import the opt-in entry point
`@zeros/protocol/workspace-client`. No desktop, host, mobile or worker route
sends these frames. Removing the entry point and its fixtures leaves deployed
protocols, access policies, settings and databases unchanged.

## Keep existing clients compatible

| Existing boundary | Behavior to preserve |
| --- | --- |
| Local bridge | [CONNECTED](src/schemas.ts) admits older envelopes without a version. The engine checks a supplied version against [the supported range](src/version.ts). An account-free Personal profile works offline. Keep earlier organization-owned Local records under their original owner. |
| Paired host | [Device admission](src/remote-pairing.ts) and [session capabilities](src/remote-agents.ts) negotiate separately. The [operation catalog](src/remote-host.ts) declares the necessary permission. Only the [host schemas](../../apps/desktop/src/engine/host/operation-params.ts) describe implemented reads and mutations. A missing operation stays unavailable. |
| Managed Cloud | Personal Cloud still uses its actual organization ID. A [direct read](src/cloud-v2-reads.ts) requires an eligible operation variant and an authorized connection. Passive [history reads](../../apps/desktop/src/renderer/platform/bridge/workspace-runtime-client.ts) can use the mirror while the machine sleeps. Keep existing Cloud prompt delivery, iOS history, approvals and notifications on their current routes. |

Version 1 of `zeros.workspace` runs inside a separately authenticated channel.
Adapters must first establish support for the exchange. Keep older peers on
their existing parser. A rejected connection, expired grant or uncertain write
never permits an attempt on a different destination.

## Exchange

1. Resolve the account, device, owner, project, repository, workspace, chat and
   access revision from authoritative state. For Local, use a stable profile and
   map the stored Personal owner to a stable opaque ID. Only Local permits a null
   account. A paired scope also binds host, profile, controller device, pairing,
   grant epoch and workspace binding generation. Use opaque IDs for native
   resources and keep paths and display labels out of the scope.
2. Generate a new connection UUID for every attachment, even after switching
   back to the same destination. Offer versions and capabilities. The server
   calls `negotiateWorkspaceSession` with its independently checked scope and
   available capabilities. Both peers must support status lookup to enable
   prompt delivery or permission answers. Status lookup can remain available
   on its own after a reconnect. The client calls `acceptWorkspaceSession`
   with the **current** offer. Discard the offer and session on suspension or revocation.
3. Give every request a fresh request UUID. Preserve a separate operation UUID
   across receipt lookup and any authorized retry. Check each request with
   `checkWorkspaceRequest` and check the live destination grant before the effect.
   A permission answer also needs the original, still-pending permission ID,
   turn, resolver epoch, scope and deadline in Unix milliseconds. Check all responses with
   `acceptWorkspaceReply` against the current session and outstanding request.
   Retire that request once consumed. Apply the same checks to error replies.
4. Each prompt, offline draft and history message fits the host transcript
   limit of 100,000 UTF-8 bytes. Preserve text exactly. The portable prompt
   and draft require non-whitespace content. Delegated tasks have a separate
   forwarding limit. A history page contains up to 100 messages. A continuation must advance and an empty page ends pagination.
   A replay returns up to 100 consecutive changes after the last
   accepted cursor. Apply changes in order before saving a new cursor. A
   snapshot requires view, history and pending permissions together. Replace
   the old cursor and outstanding asks as one unit. A narrow client must
   refresh only the reads it negotiated. Enforce transport byte limits before
   parsing frames.
5. Notifications contain routing metadata and an optional approval deadline.
   Reconcile pending asks after resume. Notification delivery and cached
   history give no authority. Purge revoked history and discard late reads.
   Keep opted-in encrypted history separate from the sending device's prompt
   queue. Only an unsent draft may be edited or cancelled offline. Claim it
   durably before dispatch, with both ends online and access revalidated.

## Existing transcripts

Peers can negotiate `transcript` independently from compact text `history`.
Use this read for Local and managed Cloud conversations that carry persisted
message IDs, kinds, serialized payloads, timestamps and optional replacement
or live feed metadata. Keep each payload intact. If the peer lacks this
capability, retain the existing route without converting the rows to text.
Shared Cloud windows can include a sender for each returned message or
opening. A null sender means attribution is unknown. An absent entry
provides no evidence of who sent that message.

A latest window can extend back to the beginning of a turn, up to 1,000
contiguous rows. A separate `turnOpening` can sit before a gap. To read
older messages, use the first contiguous row's `msgId` as `beforeMsgId`.
Older pages cannot exceed the requested limit, repeat the cursor or return
a separate opening or live feed. An empty page ends pagination. The combined
UTF-8 payload budget is 16 MiB, including the opening. The managed mirror
keeps its existing per-row limit. The transport still enforces its frame
limits before decoding.

For a paired host, `transcript` requires the repository's read grant and
a connection that negotiated agent sessions. Older connections retain
their original history route. Each payload is the complete serialized
host entry, including its turn ID and
sequence. Provider updates, refusals and recorded gaps keep their original
kinds. The host returns up to 200 entries per request. Pass the first
message ID back as `beforeMsgId` until the page is empty. Treat that ID as
opaque and keep it with the host, workspace binding and chat that issued it.
Unrecorded activity requires a resync. Reading a transcript grants no access
to pending approvals, agent setup or prompt delivery.

## Failure examples

| Input or observation | Required handling |
| --- | --- |
| No shared version | Return `version-mismatch`. End this exchange. |
| Identical workspace name and ID, different owner, repository, device, pairing or grant | Return `scope-changed`. Discard the reply. |
| An old attachment replies after A → B → A | Return `stale-connection`, including for a failed read. |
| Operation ID mismatch or a replaced permission | Return `stale-request`. Never answer a later turn. |
| A replay skips, repeats or changes streams | Return `resync-required`. Obtain a fresh authorized view. |
| A prompt or permission answer response is lost | Query `status` using the original operation ID. Only `unconfirmed` allows an explicit retry with the exact same ID and payload. `unknown` may already have had an effect. |
| A provider advertises a login or setup option | Require separate authorization. Keep reusable keys in the credential service. Retain the selected payer and the initiating person's Git identity independently. |

Browser tabs, previews, port access, Browser Use, Computer Use, iOS Simulator,
Android Emulator, Design editing and Design capture are separate descriptors.
Advertising one never enables another or authorizes native input. Missing
hardware, permissions or a host implementation must not redirect work to the
controller.

The [browser fixture](../../scripts/__tests__/workspace-client-browser.test.ts)
exercises a real browser WebSocket against a loopback peer using synthetic
identities. It does not perform account sign-in, host enrollment or Relay
admission.
