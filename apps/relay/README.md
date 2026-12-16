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

The public handler only registers rooms. Private account RPCs, controller
passes, automatic retention, usage metering and forwarding must stay separate.
Never put tickets, proofs or account identifiers in URLs or logs.
