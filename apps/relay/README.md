# Remote workspace Relay

This package runs locally in workerd. It has no deployment target or live
account integration. Run `pnpm test:git apps/relay` from the repository root.

## Who owns the room

The Mac enabling Relay needs an authenticated Zeros host session. The account
service must supply a stable opaque 32-byte owner reference across that owner's
sessions. It keeps the account identifier and signing key private. Tests inject
a synthetic session and an ephemeral signing key.

Room usage counts against the host owner’s limits. Controller access stays subject to
device pairing and repository grants. SSH works independently. Desktop feature
entitlement is a separate check.

## Registration

1. The private issuer checks the host session, reserves a slot in that owner's
   Durable Object, and checks the session again before signing. It allows three
   slots across all of an owner's profiles and ten reservations per rolling hour.
2. The host posts to `/register` with a ten-minute ticket in the Authorization
   header and a room-key signature in `X-Zeros-Room-Proof`. The Worker requires
   explicit enablement and verifies both signatures before contacting storage.
   A repeat registration can only confirm the same binding. This request grants
   no socket or workspace access.
3. The owner object serializes activation and removal. An unused reservation
   expires after ten minutes. Once binding starts, the slot counts until the
   room confirms a conflict or deletion. Retries carry the original slot ID so
   delayed cleanup cannot erase a newer binding.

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

The directory is a private binding within each environment. It maps a room to
its public key and registration slot so invalid requests can be rejected before
opening a room. Its global enable and budget switches invalidate old connections
at the next policy refresh, within 60 seconds of active traffic. A failed
refresh pauses traffic. No operator API or billing integration is exposed.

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
whichever is later. Owner deletion closes every connection immediately.
Never put tickets, proofs or account identifiers in URLs or logs.

## Local recovery checks

Run these at the repository root. Both use disposable loopback fixtures.

- `ZEROS_TEST_LOCAL_WRANGLER=1 pnpm test:git relay-wrangler.test` runs the
  controller journey through a local Worker, including a host restart.
- `ZEROS_TEST_RELAY_OUTAGES=1 pnpm test:git controller-relay.test -t 'connector loss and'`
  holds the connector down for five seconds and two minutes in real time.
  The regular suite advances the host clock instead.
