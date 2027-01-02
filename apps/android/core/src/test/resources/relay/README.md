Public Noise NK initiator examples from Snow 043f45f2 (Apache-2.0) and
Cacophony 8ee9d41e (Unlicense). See THIRD-PARTY-NOTICES.md and the licenses
in third_party/noise-snow and third_party/noise-cacophony.

The two v4 digests cover the certificate and device access proof.
Run `node tools/check-relay-vectors.mjs <repository root>` from the Android directory.

With the repository dependencies installed, run
`./gradlew :core:relayInterop -PrelayRoot=<absolute repository root>`
for the offline TypeScript host exchange.
