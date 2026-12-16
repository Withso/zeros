# Noise NK conformance

The relay uses the two-message NK pattern with X25519, ChaChaPoly and SHA-256.
Only the in-memory tests import this code. The vendored subset has no package
export. The application owns the NK pattern, context encoding and session limits.

Run the protocol tests with `pnpm test:git packages/protocol/src/crypto`.
On Linux x86-64 run `bash scripts/ci/relay-noise.sh` for the source comparison
and 1,000 fresh sessions with the Python peer. The peer exchanges only public
keys, public context, handshake messages, transcript hashes and synthetic
ciphertext over pipes. It never receives the other side's private key.
Network access is needed to fetch the pinned sources and Python wheels.

## Updating the vendored subset

1. Review the upstream release, licensing, notices and advisories. Update
   `packages/protocol/src/crypto/noise/vendor/sources.json` with the exact
   Git commit and SHA-256 of each reviewed input. The raw source URL is
   `https://raw.githubusercontent.com/{repository}/{commit}/{path}`.
2. Run `python3 scripts/noise/vendor.py --write`. The script is the adaptation
   recipe. It extracts only the needed NK primitives, replaces libp2p's
   segmented buffers with Uint8Array and selects the two public test vectors.
   Review changes to both the original files and the generated output. Keep
   test-vector keys confined to tests.
3. Update THIRD-PARTY-NOTICES.md and the copied-source inventory, regenerate
   with `pnpm licenses:generate`, and run both checks above. Run
   `python3 scripts/noise/vendor.py` for read-only byte comparison.
