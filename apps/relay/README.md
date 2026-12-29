# Remote workspace Relay

The ordinary entry point runs locally in workerd. The separate staging entry
point accepts disposable synthetic traffic only. A Dev preview control plane
issues tickets to signed-in staff accounts; only a bounded staging run binds its keys.
Alpha has a Worker of its own, which runs the ordinary entry point.
Run `pnpm test:git apps/relay` from the repository root.

## Who owns the room

The machine enabling Relay needs an authenticated Zeros host session.
The issuer derives a stable 32-byte owner reference from the account and
environment with a dedicated HMAC key, kept separate from the ticket and
request signing keys. Replacing it changes owner identities and requires
migration of existing room ownership. The control plane's issuer
(`apps/control-plane/src/remote-hosts/`) derives all three keys from one
deployment secret. `src/host-account.ts` is the reference adapter that tests
compare it with.

Room usage counts against the host owner’s limits. Controller access stays subject to
device pairing and repository grants. SSH works independently. Desktop feature
entitlement is a separate check.

## Registration

1. The private issuer checks the host session and signs a reservation request
   for that owner. The host posts it unchanged to `/issuer/reserve`, which
   reserves a slot in the owner's Durable Object. The host returns the
   reservation, and the issuer checks the session again before signing a
   ticket for it. Ten slots are allowed across all of an owner's profiles
   and thirty reservations per rolling hour, or more with `MANY_DEVICES`.
2. The host posts to `/register` with a ten-minute ticket in the Authorization
   header and a room-key signature in `X-Zeros-Room-Proof`. The Worker requires
   explicit enablement and verifies both signatures before contacting storage.
   A repeat registration can only confirm the same binding. This request grants
   no socket or workspace access.
3. The owner object serializes activation and removal. An unused reservation
   expires after ten minutes. Once binding starts, the slot counts until the
   room confirms a conflict or deletion. Retries carry the original slot ID so
   delayed cleanup cannot erase a newer binding.

## Issuer requests

`/issuer/reserve` and `/issuer/remove` exist only when the Worker binds
`ISSUER_KEY`, the issuer's request public key, distinct from
`TICKET_PUBLIC_KEY`. Each takes a JSON body of at most 1 KiB with the
version, action, environment, time, a random nonce, the owner and room, and
the room key or slot. `X-Zeros-Issuer-Proof` signs the exact body bytes. The
Worker accepts a request for 30 seconds and requires explicit enablement.
Reservation also requires the operator and budget switches; removal does
not. The owner object remembers reservation nonces for two minutes, so a
replay cannot replace the slot the issuer is ticketing. No route accepts an
account identifier.

## Connecting

All endpoints require explicit enablement. No route accepts a query string.
The host keeps its registration slot ID private. A connector supplies a
base64url JSON proof in the Authorization bearer header for each GET.

- `/host` upgrades a signed proof of the room key. The signature covers the
  environment, room, current slot, random nonce and timestamp. The host receives
  the room epoch and publishes signed passes before giving them to devices.
  A new authenticated host replaces the previous connection.
- `/certificate` returns the most recent relay-key certificate to a current
  pass holder. The controller still verifies it against the pinned device key.
- `/stream` accepts a published protocol pass. There is no controller account
  lookup. Both endpoints receive the same stream ID and generation. Only the
  connector can report verified pairing, admission, revocation and end of stream
  for the transport. The room never infers a device grant from a pass.

Each host process generates its own in-memory tunnel key. Before signing a
certificate it commits the next generation and issue time in `host.db`, scoped
to the environment and room. A restart may skip a generation. A clock rollback
or exhausted counter blocks issuance. Keep the host profile across restarts.
Disposable rooms created before schema 11 have no saved counter and may need
reprovisioning if the room already holds a newer or conflicting certificate.

The directory is a private binding within each environment. It maps a room to
its public key and registration slot so invalid requests can be rejected before
opening a room. Its global enable and budget switches invalidate old connections
at the next policy refresh, within 60 seconds of active traffic. A failed
refresh pauses traffic. Fresh production directories start with both the
operator switch and the budget switch off. A valid ticket alone cannot
register a room while either is off. The directory checks again at publication.
A deployment must provision both controls through a trusted private binding.
No operator API or billing integration is exposed.

## Recovery and costs

The room passes encrypted records through unchanged. Room-generated notices are
separate from signed device messages. A client must reconnect after an interruption
and use the host's existing replay, snapshot and receipt mechanisms.

Each room holds up to 256 published passes. The room challenges a new host
connection with a fresh nonce. The connector derives each signed pass ID from
that nonce, an increasing publication number and fresh randomness. The room
retains the last number across hibernation so it can delete revoked passes
immediately and still reject a replay of an old publication.

After device authentication the host retires older pairs of session and
re-entry passes. It keeps the presented pair, pairs in active use and the
latest outstanding reply so a lost welcome can be recovered. If the room
rejects a displaced session pass, the controller can try re-entry once. Only
the host can confirm access and issue a new pair. SSH selection stays explicit.

Hibernation restores flow control and usage from socket attachments. Forwarding
reserves up to 1,000 messages or 1 MiB per block. Normal disconnect reconciles
what was actually spent. If progress is lost, the outstanding reservation counts
in full. The room reduces the next block and tracks the remaining allowance for
overcount across clean reconnects. The daily caps are one million messages and
4 GiB, shared by all streams. The largest bulk record requires 65,559 bytes.

An idle room expires after 30 days or at its last valid re-entry pass expiry,
whichever is later. Recovery passes do not count. Owner deletion closes every connection immediately.
`/host`, `/stream` and `/certificate` answer `410` with
`X-Relay-Notice: room-unknown` for a room the Relay does not know, so hosts and
devices stop retrying it; a refused proof or pass stays `401`. A refused host
proof carries the Relay's `Date`, which lets a host report a skewed clock.
`/issuer/remove` answers `404` when the owner holds no such room, as after
expiry, and `409` when it refuses the removal.
A removed room's ID, by expiry or by its owner, stays reserved for 365 days
for its own room key: `/register` answers `409` for any other key, and the
same key binds it again with a fresh epoch.

`X-Relay-Features` is a comma-separated list, read without case or surrounding
space. Unknown and repeated names are ignored, and a header longer than 128
characters or with more than 8 names is ignored whole. `split-rates` and `many`
count on `/host` and `/stream`, `recovery` on `/host` only; the Worker passes
the room only the names its path honours.

A host that names `recovery` receives `features: ["recovery"]` in its `ready`
notice; an older host never sees the field. Such a host may publish `recovery`
passes, valid for up to 365 days. They introduce a device as re-entry passes do
(six opens an hour, never an admitted session) and do not extend retention.
After the room is registered again, the host sends `{kind: "restore", pass}` for
each recovery pass it still honours, signed under the earlier epoch, and the
room answers `restored`; a repeated restore of the same pass is acknowledged
again. Otherwise the room answers `{kind: "restore-refused", passId, reason}`
and the host stays connected. `reason` is `expired`, `invalid` (a bad
signature, another room, another scope or the current epoch), `conflict` (the
room holds that ID with another epoch, scope or expiry), `revoked` or `limit`
(256 passes). A malformed pass, or a restore from a host that did not name
`recovery`, closes the room as any invalid command does. A revoked recovery pass
stays recorded as revoked until it expires, so it cannot be restored again; the
room keeps at most 256 of those apart from the pass limit and drops the one
that expires first. That record ends with the room, so a host never
restores a pass it has revoked. Only recovery passes cross a registration, and only this
way. A stream on a recovery pass reaches only a host that named the feature.

With `MANY_PASSES` set to `1`, the room keeps up to 4,000 live passes and
separately up to 4,000 revoked recovery passes, evicting the earliest expiry
first. A host asking for `many-passes` gets the live count when it verifies
a pairing. It stops adding devices at 700 active devices or 3,500 live passes.
Known devices can use the remaining places. A full room answers a publication
with `publish-refused`. The host drains revocations and retries once. A device
using a valid session can keep its existing pair until the next connection.
An older host recognizes no refusal. The room closes its connection after
16 unanswered publications, so it can reconnect and drain revocations.
With the switch off, the earlier limits and replies apply.
Before switching off `MANY_PASSES`, make sure no room holds more than
256 live passes, or its computer will lose the connection at every renewal.

A room admits 4 devices, holds 4 more at their handshake and counts 30 attempts
of all devices a minute; one owner has 10 rooms and 30 reservations an hour. With
`MANY_DEVICES` set to `1` an owner has 200 rooms and 400 reservations, and a
host that names `many` receives it in `features`: its room admits 32, holds 16
and counts 120. A host that doesn't name it keeps the smaller numbers, since an
older one loses every connection when too many come. The host may then send five
bulk records a second for each admitted device, at least the usual 50, and four
times as many at once. A device that left still counts for half a minute, until
the host has surely heard of it. Bytes and the daily allowance don't grow. One
device too many is closed and the others stay: it hears `full` if it named
`many`, otherwise `quota`, and the host always hears `quota`.
The deployment defaults to off. Its outer room limit changes from 30 to
120 with the same switch. The control plane also defaults to off. Setting
`REMOTE_MANY_DEVICES=1` there lets a person enroll 200 computers instead of 20.
Turning it off preserves existing registrations.

Restores share the host's control rate (20 messages a second, bursts of 40);
a host that exceeds it is closed with `quota`. A host therefore paces its
restores under that rate, restores only when `ready` carries an epoch other
than the one it last restored under, and skips passes close to expiry.
Never put tickets, proofs or account identifiers in URLs or logs.

## Alpha

`zeros-relay-alpha` runs the ordinary entry point with the public keys of
Alpha's issuer (`deploy/alpha.json`). It has no operator route, keeps no logs
and holds no secret. The workflow **Alpha Relay** deploys it from `main`, by
hand: `on` puts it up as `main` has it, `off` turns everybody away and ends
every connection. Rooms and passes stay, so after `on` nobody has to connect a
computer again. Nothing else deploys it.

The workflow's one secret, `RELAY_ALPHA_API_TOKEN` in the environment `alpha`,
may change that one Worker and create none. `deploy/relay.ts` first checks that
the token belongs to one account and that the Worker is empty or Alpha's Relay,
and then asks it until its answers agree.

On Cloudflare's Free plan a day's limits hold for the whole account. Once one
is used up, connections fail until 00:00 UTC; nothing is billed. The address is
public, so anybody's requests count too.

## Production

`zeros-relay` is the same for Production. The workflow **Production Relay**
deploys it, only from a release branch and only after an approval. Until
`deploy/production.json` has both public keys and the address, it deploys
nothing. Its secret is `RELAY_PRODUCTION_API_TOKEN` in the environment
`production`.

To change the issuer's secret, put both public halves of the new one under
`next` in that place's file and deploy, then let the server sign with it. Ten
minutes after the last older server has ended, as long as a ticket lives, they
may take the place of the first two. Until then the Relay takes both.

It needs the paid plan and a domain of our own. Whoever sets it up makes an
empty Worker of that name and gives it the domain by hand, since the token may
change no domain. A deployment leaves the domain with the Worker. The app and the
packages have the address built in, so it has to stay the same.

Against a flood, one rule in Cloudflare in front of that address may let only
`/host`, `/stream`, `/certificate`, `/register`, `/issuer/reserve` and
`/issuer/remove` through. Whatever it turns away never reaches the Worker and
costs nothing.

## Local recovery checks

Run these at the repository root. Both use disposable loopback fixtures.

- `ZEROS_TEST_LOCAL_WRANGLER=1 pnpm test:git relay-wrangler.test` runs the
  controller journey through a local Worker, including a host restart.
- `ZEROS_TEST_RELAY_OUTAGES=1 pnpm test:git controller-relay.test -t 'connector loss and'`
  holds the connector down for five seconds and two minutes in real time.
  The regular suite advances the host clock instead.

## Disposable staging rehearsal

Run `npm ci --prefix apps/web` to install the pinned Wrangler CLI for the
manual rehearsals. The ordinary test suite uses Relay’s own workerd runtime.
Use the following commands from the repository root. The CLI requires an
explicit mode. No push, test or build deploys this Worker.

- `pnpm exec tsx apps/relay/test/staging-cli.ts --local` runs the synthetic
  workload on loopback. It needs no account or network access.
- `pnpm exec tsx apps/relay/test/staging-cli.ts --dry-run` builds the staged
  Worker with Wrangler offline.
- `pnpm exec tsx apps/relay/test/staging-cli.ts --preflight` checks the
  existing dedicated Worker without changing it.
- `pnpm exec tsx apps/relay/test/staging-cli.ts --live` deploys the rehearsal,
  runs it once, tests immediate redeployment, removes the rooms and deploys
  the disabled configuration even on an ordinary failure. Only run this
  after the operator has approved the run and verified the budget and access.
  Never rerun a failed live test without accounting for the first run.
- `pnpm exec tsx apps/relay/test/staging-cli.ts --account` serves the ordinary
  entry with a Dev preview's issuer keys instead of run proofs. Set
  `RELAY_STAGING_ISSUER_REQUEST_KEY` and `RELAY_STAGING_ISSUER_TICKET_KEY` to the
  public keys a staff session reads from `GET /v1/remote-hosts/relay/issuer`.
  After the same preflight and duration checks it prints the origin and the
  run's deadline, waits for that deadline or Ctrl-C, then deploys the disabled
  configuration. Staging rooms end at the deadline. Free runs last six minutes.
  `ZEROS_TEST_RELAY_ACCOUNT=1 pnpm test:git relay-host.test.ts` runs the host
  CLI and a controller through it with a fresh issuer, then removes the room.

### Operator checks

Use a dedicated, empty `zeros-relay-staging` Worker on workers.dev in the
approved account. No custom domains, routes, triggers, tail consumers, preview
URLs or shared bindings. Use a short-lived token scoped to that Worker. Provide
`RELAY_STAGING_ACCOUNT_ID` and `RELAY_STAGING_API_TOKEN` through the secure
environment. Check analytics access separately before the live test. Never put
keys in command arguments or retain raw headers, addresses or logs.

Check [duration pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
before a live run. Excess duration rounds up to million GB-second units,
so one additional unit ($12.50) would exceed the $10 pilot budget. Record
the account's unused included GB-seconds in `RELAY_STAGING_REMAINING_GBS`
after deducting expected concurrent use and reporting lag. Set
`RELAY_STAGING_MEASURED_AT` to the reading's UTC ISO timestamp. The driver
requires a reading within five minutes and at least 31,104 GB-seconds
(135 objects awake for 15 minutes plus 15 minutes for outstanding I/O).
Stop if usage or the other billable dimensions cannot be verified.

For a verified Workers Free account only, set `RELAY_STAGING_PLAN=free`.
Use the remaining **daily** allowance after deducting other usage and lag.
The driver requires 12,442–13,000 GB-seconds, limits the run to six minutes
with six more minutes reserved for outstanding I/O, and uses the Free CPU
limit. It never changes the account plan. The default paid configuration
keeps its 15-minute deadline and requires the monthly reading above.

The only clients are in the test process. It signs requests with a fresh key
and reserves 100 deterministic room slots across 34 synthetic owners through
the private issuer. The Worker gets only public keys. The origin is fixed to
the dedicated Worker or numeric loopback. The harness sends synthetic frames
through separate Noise sessions, including padded fragments, credits and
reconnects. It simulates the host's admission decision for measuring transport
cost. The real grant and pairing journey runs separately.

The driver checks a conservative planning allowance against half the approved
test budget before deployment. It limits the run to 2,000 HTTP requests
including cleanup, 10,000 outgoing WebSocket messages and 32 MiB of outgoing
data. Rooms enforce the normal quotas and an absolute 15-minute deadline.
These bounds limit the generated load. They cannot cap third-party requests
or the provider invoice. Check account usage before and after the run.

### Shutdown and evidence

The staging gate blocks new connections first. The directory then disables
forwarding at lease expiry or on wake. Finally the live harness requests an
immediate Durable Object update. [Hibernated sockets can survive a code
update](https://developers.cloudflare.com/durable-objects/best-practices/websockets/).
The harness records how many sockets remain, then explicitly wakes and closes
every current slot. The signed close command requires both the freeze and the
pause. The harness waits for every connection to end before reading meters
and removing the slots.

If the process is lost, set the dedicated Worker’s `ENABLED` variable to
`0` and publish the change with immediate updates. Disable its workers.dev
endpoint if necessary. Keep the namespaces until the room alarms have cleaned
up. Each room retains the original run deadline. Verify room deletion and
connection counts before declaring cleanup complete.

The CLI reports aggregate counts and durations in milliseconds. Cold and
reconnect times include the client's full exchange. They are not billed CPU
or duration. Record the UTC interval, compare request counts, rows written
and billed GB-seconds for the three staging namespaces with the cost model,
and verify the absence of content or credentials in observability. Missing
provider data is inconclusive. A local run cannot measure live deployment
drain time or Cloudflare charges.


### Two-Mac staging proof

The source harness accepts a separate staging target for each test Mac. Each
Mac generates a fresh request signer and gives the operator only its public
key. The host also supplies its independent room public key. The operator
sets both participants on the same fresh run and calls `reserveFor(0, roomKey)`.
Only slot zero can be reserved. The operator keeps the issuer, administrative
signer and deployment credentials. Never copy them to the test machines.

The host signs registration and host upgrades. The controller signs certificate
reads and stream upgrades. Both still require normal room proofs and v4
admission. Both use the exact operator-selected staging origin over HTTPS and
WSS. Loopback tests may instead select an explicit numeric loopback port.
Invitations cannot supply a network destination. Disabling the Worker removes
the two test signer bindings. Production and CLI startup are unchanged.

Run `pnpm test:git staging-relay.test apps/relay/test/staging.test.ts` to test
the separate roles, scope, admission and cleanup on local workerd.
